import {
  encodeAbiParameters,
  erc20Abi,
  getAddress,
  keccak256,
  maxUint256,
  parseAbi,
  parseEventLogs,
  type HDAccount,
  type PublicClient,
  type Transport,
} from 'viem';

import type { ActionOptions, Address, AssetSymbol, Hex, KeyValueStore, RelayStatus, RelayTicket, SubWallet, SubWalletsApi, TxResult } from '../api.ts';
import { ASSETS, CHAIN_ID } from '../chain.ts';
import deployment from '../generated/deployment-97.json' with { type: 'json' };
import { confidentialAssetAbi, snapRelayAbi } from '../generated/abis.ts';
import type { Session } from '../keys.ts';
import type { Zama } from './zama.ts';

/**
 * Sub-wallets and the relay, live (docs/ARCHITECTURE.md, sections 4 and 5).
 *
 * Funding a sub-wallet: the main account deposits an encrypted amount with a lock bound to the sub-wallet; once
 * the bucket is full and a random delay has passed, the sub-wallet signs a withdrawal and the SNAP! backend
 * sends it; the payout arrives as public tokens, plus a little BNB for gas.
 * Returning funds: the sub-wallet wraps its tokens and deposits them with a lock bound to the main account;
 * later the main account withdraws them itself, still encrypted.
 */

const OPERATOR_SECONDS = 365 * 86_400;
/** Random wait between a bucket filling and the withdrawal, so deposit and withdrawal times don't line up. */
const DEFAULT_DELAY_MS = { min: 30_000, max: 120_000 };
const wrapAbi = parseAbi(['function wrap(address to, uint256 amount) returns (bytes32)']);

interface StoredTicket {
  id: string;
  direction: RelayTicket['direction'];
  subWallet: number;
  asset: AssetSymbol;
  amount: string;
  createdAt: number;
  relay: Address;
  recipient: Address;
  voucher: number;
  depositIndex: string;
  readyAt?: number;
  withdrawHash?: Hex;
  unwrapRequestId?: Hex;
  done?: boolean;
  error?: string;
}

interface StoredSubWallet {
  index: number;
  label: string;
  protocol?: SubWallet['protocol'];
  createdAt: number;
}

export interface RelayDeps {
  publicClient: PublicClient;
  transport: Transport;
  zama: Zama;
  store: KeyValueStore;
  session: () => Session;
  backendUrl: string;
  fetch: typeof fetch;
  delayMs?: { min: number; max: number };
  write: (account: HDAccount, call: { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly unknown[]; value?: bigint }, opts?: ActionOptions) => Promise<TxResult>;
}

export function relayInfo(asset: AssetSymbol) {
  const r = (deployment.relay as Record<string, { address: string; bucketSize: number; submitter: string } | undefined>)[asset];
  if (!r) throw new Error(`Moving ${asset} through the relay is not available yet`);
  return { address: getAddress(r.address), bucketSize: BigInt(r.bucketSize) };
}

/** The public 64-bit binding the relay XORs with a secret: uint64(keccak256(abi.encode(chainid, relay, recipient))). */
export function bindingOf(relay: Address, recipient: Address): bigint {
  const h = keccak256(encodeAbiParameters([{ type: 'uint256' }, { type: 'address' }, { type: 'address' }], [BigInt(CHAIN_ID), relay, recipient]));
  return BigInt(h) & ((1n << 64n) - 1n);
}

export function createRelay(d: RelayDeps): Pick<SubWalletsApi, 'list' | 'create' | 'rename' | 'fund' | 'returnFunds' | 'relayStatus' | 'transfers'> {
  const main = () => d.session().main;
  const key = (what: string) => `snap:${what}:${main().address}`;
  const load = async <T>(what: string, fallback: T): Promise<T> => JSON.parse((await d.store.get(key(what))) ?? JSON.stringify(fallback)) as T;
  const save = (what: string, value: unknown) => d.store.set(key(what), JSON.stringify(value));

  const toTicket = (t: StoredTicket): RelayTicket => ({
    id: t.id, direction: t.direction, subWallet: t.subWallet, asset: t.asset, amount: BigInt(t.amount), createdAt: t.createdAt,
  });
  async function updateTicket(id: string, patch: Partial<StoredTicket>) {
    const all = await load<StoredTicket[]>('relay', []);
    const i = all.findIndex((t) => t.id === id);
    if (i >= 0) all[i] = { ...all[i]!, ...patch };
    await save('relay', all);
    return all[i]!;
  }
  async function nextVoucher() {
    const n = await load<number>('voucher', 0);
    await save('voucher', n + 1);
    return n;
  }

  async function ensureOperator(account: HDAccount, token: Address, relay: Address, opts?: ActionOptions) {
    const ok = await d.publicClient.readContract({ address: token, abi: confidentialAssetAbi, functionName: 'isOperator', args: [account.address, relay] });
    if (!ok) {
      const until = Math.floor(Date.now() / 1000) + OPERATOR_SECONDS;
      await d.write(account, { address: token, abi: confidentialAssetAbi, functionName: 'setOperator', args: [relay, until] }, opts);
    }
  }

  /** Deposits `amount` from `from`, locked to `recipient` under the voucher secret `voucher`. */
  async function deposit(from: HDAccount, asset: AssetSymbol, amount: bigint, recipient: Address, voucher: number, opts?: ActionOptions) {
    const relay = relayInfo(asset);
    await ensureOperator(from, ASSETS[asset].confidential, relay.address, opts);
    const lock = d.session().voucherSecret(voucher) ^ bindingOf(relay.address, recipient);
    opts?.onProgress?.({ step: 'encrypting', detail: 'Encrypting the amount and the voucher' });
    const { handles, inputProof } = await d.zama.encrypt(relay.address, from.address, [amount, lock]);
    const { hash } = await d.write(from, { address: relay.address, abi: snapRelayAbi, functionName: 'deposit', args: [handles[0], handles[1], inputProof] }, opts);
    const receipt = await d.publicClient.getTransactionReceipt({ hash });
    const [ev] = parseEventLogs({ abi: snapRelayAbi, eventName: 'Deposited', logs: receipt.logs });
    if (!ev) throw new Error('The relay did not record the deposit');
    return { hash, index: (ev.args as { index: bigint }).index, relay };
  }

  async function subWalletRecords() {
    return load<StoredSubWallet[]>('subwallets', []);
  }

  async function withdrawToSubWallet(t: StoredTicket) {
    const relay = { address: t.relay, abi: snapRelayAbi } as const;
    const sub = d.session().subWallet(t.subWallet);
    const [submitter, fee] = await Promise.all([
      d.publicClient.readContract({ ...relay, functionName: 'submitter' }),
      d.publicClient.readContract({ ...relay, functionName: 'relayFee' }),
    ]);
    // The secret is encrypted for the submitter, which sends the transaction; the lock binds it to this sub-wallet.
    const { handles, inputProof } = await d.zama.encrypt(t.relay, submitter as Address, [d.session().voucherSecret(t.voucher)]);
    const withdrawal = {
      recipient: sub.address,
      bucket: BigInt(t.depositIndex) / relayInfo(t.asset).bucketSize,
      secret: handles[0]!,
      publicPayout: true,
      maxFee: fee as bigint,
      deadline: BigInt(Math.floor(Date.now() / 1000) + 3_600),
    };
    const signature = await sub.signTypedData({
      domain: { name: 'SnapRelay', version: '1', chainId: CHAIN_ID, verifyingContract: t.relay },
      types: {
        Withdrawal: [
          { name: 'recipient', type: 'address' },
          { name: 'bucket', type: 'uint256' },
          { name: 'secret', type: 'bytes32' },
          { name: 'publicPayout', type: 'bool' },
          { name: 'maxFee', type: 'uint64' },
          { name: 'deadline', type: 'uint256' },
        ],
      },
      primaryType: 'Withdrawal',
      message: withdrawal,
    });
    const res = await d.fetch(`${d.backendUrl}/relay/withdraw`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: t.asset, withdrawal, inputProof, signature }, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)),
    });
    const body = (await res.json()) as { hash?: Hex; error?: string };
    if (!res.ok || !body.hash) throw new Error(body.error ?? `The backend answered ${res.status}`);
    const receipt = await d.publicClient.waitForTransactionReceipt({ hash: body.hash });
    const [ev] = parseEventLogs({ abi: snapRelayAbi, eventName: 'Withdrawn', logs: receipt.logs });
    return { withdrawHash: body.hash, unwrapRequestId: (ev?.args as { unwrapRequestId?: Hex } | undefined)?.unwrapRequestId };
  }

  async function withdrawToMain(t: StoredTicket) {
    const m = main();
    const { handles, inputProof } = await d.zama.encrypt(t.relay, m.address, [d.session().voucherSecret(t.voucher)]);
    const bucket = BigInt(t.depositIndex) / relayInfo(t.asset).bucketSize;
    const { hash } = await d.write(m, { address: t.relay, abi: snapRelayAbi, functionName: 'withdraw', args: [bucket, handles[0], inputProof, false] });
    return { withdrawHash: hash };
  }

  return {
    async list() {
      const records = await subWalletRecords();
      return Promise.all(
        records.map(async (r): Promise<SubWallet> => {
          const address = d.session().subWallet(r.index).address;
          const [usdc, gas] = await Promise.all([
            d.publicClient.readContract({ address: ASSETS.USDC.underlying, abi: erc20Abi, functionName: 'balanceOf', args: [address] }),
            d.publicClient.getBalance({ address }),
          ]);
          return { ...r, address, balances: [{ asset: 'USDC', amount: usdc, usd: Number(usdc) / 1e6 }], gas };
        }),
      );
    },
    async create(label, protocol) {
      const records = await subWalletRecords();
      const index = records.length === 0 ? 0 : Math.max(...records.map((r) => r.index)) + 1;
      const record = { index, label, protocol, createdAt: Date.now() };
      await save('subwallets', [...records, record]);
      return { ...record, address: d.session().subWallet(index).address, balances: [], gas: 0n };
    },
    async rename(index, label) {
      const records = await subWalletRecords();
      const r = records.find((x) => x.index === index);
      if (!r) throw new Error(`No sub-wallet ${index}`);
      r.label = label;
      await save('subwallets', records);
    },
    async fund(index, asset, amount, opts) {
      if (!(await subWalletRecords()).some((r) => r.index === index)) throw new Error(`No sub-wallet ${index}`);
      const recipient = d.session().subWallet(index).address;
      const voucher = await nextVoucher();
      const dep = await deposit(main(), asset, amount, recipient, voucher, opts);
      const t: StoredTicket = {
        id: dep.hash, direction: 'to-sub-wallet', subWallet: index, asset, amount: amount.toString(), createdAt: Date.now(),
        relay: dep.relay.address, recipient, voucher, depositIndex: dep.index.toString(),
      };
      await save('relay', [t, ...(await load<StoredTicket[]>('relay', []))]);
      opts?.onProgress?.({ step: 'waiting-relay', detail: 'Waiting for the bucket to fill and a random delay' });
      return toTicket(t);
    },
    async returnFunds(index, asset, opts) {
      if (asset !== 'USDC') throw new Error('Only USDC can go through the relay so far');
      const sub = d.session().subWallet(index);
      const a = ASSETS[asset];
      const publicAmount = await d.publicClient.readContract({ address: a.underlying, abi: erc20Abi, functionName: 'balanceOf', args: [sub.address] });
      if (publicAmount === 0n) throw new Error('This sub-wallet holds no USDC');
      const allowance = await d.publicClient.readContract({ address: a.underlying, abi: erc20Abi, functionName: 'allowance', args: [sub.address, a.confidential] });
      if (allowance < publicAmount) await d.write(sub, { address: a.underlying, abi: erc20Abi, functionName: 'approve', args: [a.confidential, maxUint256] }, opts);
      await d.write(sub, { address: a.confidential, abi: wrapAbi, functionName: 'wrap', args: [sub.address, publicAmount] }, opts);
      const amount = publicAmount / 10n ** BigInt(a.underlyingDecimals - a.decimals);
      const voucher = await nextVoucher();
      const dep = await deposit(sub, asset, amount, main().address, voucher, opts);
      const t: StoredTicket = {
        id: dep.hash, direction: 'to-main', subWallet: index, asset, amount: amount.toString(), createdAt: Date.now(),
        relay: dep.relay.address, recipient: main().address, voucher, depositIndex: dep.index.toString(),
      };
      await save('relay', [t, ...(await load<StoredTicket[]>('relay', []))]);
      return toTicket(t);
    },
    /** Reports where a transfer is, and takes its next step when it is due (withdraws once the bucket is full and the delay has passed). */
    async relayStatus(ticket) {
      let t = (await load<StoredTicket[]>('relay', [])).find((x) => x.id === ticket.id);
      if (!t) throw new Error('Unknown transfer');
      if (t.done) return { state: 'done' };
      if (t.error) return { state: 'failed' };
      const relay = { address: t.relay, abi: snapRelayAbi } as const;
      const size = relayInfo(t.asset).bucketSize;
      const bucket = BigInt(t.depositIndex) / size;

      if (!t.withdrawHash) {
        const count = await d.publicClient.readContract({ ...relay, functionName: 'depositCount' });
        if (count < (bucket + 1n) * size) {
          return { state: 'waiting-bucket', bucketFill: { have: Number(count - bucket * size), need: Number(size) } } satisfies RelayStatus;
        }
        const delay = d.delayMs ?? DEFAULT_DELAY_MS;
        if (!t.readyAt) t = await updateTicket(t.id, { readyAt: Date.now() + delay.min + Math.random() * (delay.max - delay.min) });
        if (Date.now() < t.readyAt!) return { state: 'waiting-delay', readyAt: t.readyAt };
        try {
          const res = t.direction === 'to-sub-wallet' ? await withdrawToSubWallet(t) : await withdrawToMain(t);
          t = await updateTicket(t.id, res);
        } catch (error) {
          // Not fatal: the next status call tries again.
          return { state: 'withdrawing' };
        }
        if (t.direction === 'to-main') {
          await updateTicket(t.id, { done: true });
          return { state: 'done' };
        }
      }
      // A public payout: done once the backend has finalized the unwrap.
      if (t.unwrapRequestId) {
        const requester = await d.publicClient.readContract({
          address: ASSETS[t.asset].confidential, abi: confidentialAssetAbi, functionName: 'unwrapRequester', args: [t.unwrapRequestId],
        });
        if (requester !== '0x0000000000000000000000000000000000000000') return { state: 'unwrapping' };
      }
      await updateTicket(t.id, { done: true });
      return { state: 'done' };
    },
    async transfers() {
      return (await load<StoredTicket[]>('relay', [])).map(toTicket);
    },
  };
}
