import { erc20Abi, getAddress, isAddress, parseAbi, parseEventLogs, type HDAccount, type PublicClient } from 'viem';

import type {
  ActionOptions,
  ActivityApi,
  ActivityItem,
  Address,
  AssetSymbol,
  Hex,
  KeyValueStore,
  PaymentRequest,
  PaymentsApi,
  ReceiveAddress,
  TxResult,
} from '../api.ts';
import { ASSETS } from '../chain.ts';
import deployment from '../generated/deployment-97.json' with { type: 'json' };
import { confidentialAssetAbi, paymentRequestsAbi } from '../generated/abis.ts';
import type { Session } from '../keys.ts';
import type { Zama } from './zama.ts';

/**
 * Payment requests, private receive addresses and activity, live.
 *
 * - A normal request is on-chain (PaymentRequests): the expected amount is encrypted, payments go straight to
 *   the payee, and only the payee can read whether it was paid in full.
 * - A private-receive request is off-chain: the link carries a one-time address, so nothing on-chain names the
 *   main account. Its status is the one-time address's own balance, which only its key can read.
 * Links look like `snap:pay?r=<base64url JSON>`.
 */

const ZERO_HANDLE = `0x${'0'.repeat(64)}` as Hex;
export const PAYMENT_REQUESTS = getAddress(deployment.paymentRequests);

interface StoredRequest {
  id: Hex;
  asset: AssetSymbol;
  amount: string;
  memo?: string;
  payee: Address;
  privateReceive: boolean;
  receiveIndex?: number;
  createdAt: number;
}
interface StoredReceive {
  index: number;
  label?: string;
  createdAt: number;
}
interface LinkBody {
  v: 1;
  id: Hex;
  asset: AssetSymbol;
  amount: string;
  memo?: string;
  payee: Address;
  p: boolean;
}

const b64 = {
  encode: (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
  decode: (s: string) => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))),
};

export interface RequestsDeps {
  publicClient: PublicClient;
  zama: Zama;
  store: KeyValueStore;
  session: () => Session;
  backendUrl: string;
  fetch: typeof fetch;
  write: (account: HDAccount, call: { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly unknown[]; value?: bigint }, opts?: ActionOptions) => Promise<TxResult>;
  send: PaymentsApi['send'];
}

export function createRequests(d: RequestsDeps) {
  const main = () => d.session().main;
  const key = (what: string) => `snap:${what}:${main().address}`;
  const load = async <T>(what: string, fallback: T): Promise<T> => JSON.parse((await d.store.get(key(what))) ?? JSON.stringify(fallback)) as T;
  const save = (what: string, value: unknown) => d.store.set(key(what), JSON.stringify(value));
  const rate = (asset: AssetSymbol) => 10n ** BigInt(ASSETS[asset].underlyingDecimals - ASSETS[asset].decimals);

  const linkOf = (r: StoredRequest) =>
    `snap:pay?r=${b64.encode(JSON.stringify({ v: 1, id: r.id, asset: r.asset, amount: r.amount, memo: r.memo, payee: r.payee, p: r.privateReceive } satisfies LinkBody))}`;
  const toRequest = (r: StoredRequest): PaymentRequest => ({
    id: r.id, asset: r.asset, amount: BigInt(r.amount), memo: r.memo, payee: r.payee, privateReceive: r.privateReceive, link: linkOf(r), createdAt: r.createdAt,
  });

  /** What a one-time address has received so far: its confidential balance (it decrypts its own) plus public tokens. */
  async function receivedBy(account: HDAccount) {
    const out: { asset: AssetSymbol; amount: bigint }[] = [];
    for (const a of Object.values(ASSETS)) {
      const handle = (await d.publicClient.readContract({ address: a.confidential, abi: confidentialAssetAbi, functionName: 'confidentialBalanceOf', args: [account.address] })) as Hex;
      const confidential = handle === ZERO_HANDLE ? 0n : (await d.zama.decrypt(account, a.confidential, [handle]))[0]!;
      const pub = a.symbol === 'BNB' ? 0n : (await d.publicClient.readContract({ address: a.underlying, abi: erc20Abi, functionName: 'balanceOf', args: [account.address] })) / rate(a.symbol);
      if (confidential + pub > 0n) out.push({ asset: a.symbol, amount: confidential + pub });
    }
    return out;
  }

  async function newReceive(label?: string): Promise<{ record: StoredReceive; account: HDAccount }> {
    const list = await load<StoredReceive[]>('receive', []);
    const index = list.length === 0 ? 0 : Math.max(...list.map((r) => r.index)) + 1;
    const record = { index, label, createdAt: Date.now() };
    await save('receive', [record, ...list]);
    return { record, account: d.session().receive(index) };
  }

  const payments: Pick<PaymentsApi, 'createRequest' | 'requests' | 'requestStatus' | 'parseRequestLink' | 'payRequest' | 'newReceiveAddress' | 'receiveAddresses'> = {
    async createRequest({ asset, amount, memo, privateReceive }, opts) {
      let stored: StoredRequest;
      if (privateReceive) {
        // Off-chain: the one-time address is the request. Nothing on-chain names the main account.
        const { record, account } = await newReceive(memo);
        stored = { id: account.address, asset, amount: amount.toString(), memo, payee: account.address, privateReceive: true, receiveIndex: record.index, createdAt: Date.now() };
      } else {
        const m = main();
        opts?.onProgress?.({ step: 'encrypting', detail: 'Encrypting the requested amount' });
        const { handles, inputProof } = await d.zama.encrypt(PAYMENT_REQUESTS, m.address, [amount]);
        const { hash } = await d.write(m, { address: PAYMENT_REQUESTS, abi: paymentRequestsAbi, functionName: 'create', args: [ASSETS[asset].confidential, handles[0], inputProof] }, opts);
        const receipt = await d.publicClient.getTransactionReceipt({ hash });
        const [ev] = parseEventLogs({ abi: paymentRequestsAbi, eventName: 'RequestCreated', logs: receipt.logs });
        if (!ev) throw new Error('The request was not recorded');
        stored = { id: (ev.args as { id: Hex }).id, asset, amount: amount.toString(), memo, payee: m.address, privateReceive: false, createdAt: Date.now() };
      }
      await save('requests', [stored, ...(await load<StoredRequest[]>('requests', []))]);
      return toRequest(stored);
    },
    async requests() {
      return (await load<StoredRequest[]>('requests', [])).map(toRequest);
    },
    async requestStatus(id) {
      const r = (await load<StoredRequest[]>('requests', [])).find((x) => x.id === id);
      if (!r) throw new Error('Unknown request');
      if (r.privateReceive) {
        const got = (await receivedBy(d.session().receive(r.receiveIndex!))).find((x) => x.asset === r.asset)?.amount ?? 0n;
        return { paid: got, paidInFull: got >= BigInt(r.amount) };
      }
      const req = (await d.publicClient.readContract({ address: PAYMENT_REQUESTS, abi: paymentRequestsAbi, functionName: 'request', args: [id] })) as { paid: Hex; paidInFull: Hex };
      if (req.paid === ZERO_HANDLE) return { paid: 0n, paidInFull: false };
      const [paid, full] = await d.zama.decrypt(main(), PAYMENT_REQUESTS, [req.paid, req.paidInFull]);
      return { paid: paid!, paidInFull: full === 1n };
    },
    async parseRequestLink(link) {
      const m = /^snap:pay\?r=([A-Za-z0-9_-]+)$/.exec(link.trim());
      if (!m) throw new Error('That is not a SNAP! payment link');
      const body = JSON.parse(b64.decode(m[1]!)) as LinkBody;
      if (body.v !== 1 || !(body.asset in ASSETS) || !isAddress(body.payee)) throw new Error('That payment link is not valid');
      return { id: body.id, asset: body.asset, amount: BigInt(body.amount), memo: body.memo, payee: getAddress(body.payee), privateReceive: body.p, link, createdAt: 0 };
    },
    async payRequest(id, amount, opts) {
      // A private-receive request's id is its one-time address: pay it with a plain confidential transfer.
      if (isAddress(id) && id.length === 42) {
        const r = (await load<StoredRequest[]>('requests', [])).find((x) => x.id === id);
        return d.send(r?.asset ?? 'USDC', getAddress(id), amount, opts);
      }
      const m = main();
      const onChain = (await d.publicClient.readContract({ address: PAYMENT_REQUESTS, abi: paymentRequestsAbi, functionName: 'request', args: [id] })) as { token: Address; payee: Address };
      if (onChain.payee === '0x0000000000000000000000000000000000000000') throw new Error('Unknown request');
      opts?.onProgress?.({ step: 'encrypting', detail: 'Encrypting the amount' });
      const { handles, inputProof } = await d.zama.encrypt(onChain.token, m.address, [amount]);
      return d.write(m, {
        address: onChain.token,
        abi: parseAbi(['function confidentialTransferAndCall(address to, bytes32 encryptedAmount, bytes inputProof, bytes data) returns (bytes32)']),
        functionName: 'confidentialTransferAndCall',
        args: [PAYMENT_REQUESTS, handles[0], inputProof, id],
      }, opts);
    },
    async newReceiveAddress(label) {
      const { record, account } = await newReceive(label);
      return { index: record.index, address: account.address, label, createdAt: record.createdAt, status: 'waiting' };
    },
    async receiveAddresses() {
      const list = await load<StoredReceive[]>('receive', []);
      return Promise.all(
        list.map(async (r): Promise<ReceiveAddress> => {
          const account = d.session().receive(r.index);
          const got = await receivedBy(account);
          // Moving into the private balance (the sweep through the relay) is reported once it is built in.
          return {
            index: r.index, address: account.address, label: r.label, createdAt: r.createdAt,
            status: got.length > 0 ? 'paid' : 'waiting',
            received: got.map((g) => ({ asset: g.asset, amount: g.amount, usd: null })),
          };
        }),
      );
    },
  };

  const activity: ActivityApi = {
    async list(options) {
      const address = options?.address ?? main().address;
      const res = await d.fetch(`${d.backendUrl}/activity/${address}?limit=${options?.limit ?? 50}`);
      if (!res.ok) throw new Error(`The activity service answered ${res.status}`);
      const { items } = (await res.json()) as { items: { hash: Hex; at: number; token: AssetSymbol; tokenAddress: Address; from: Address; to: Address; amountHandle: Hex; kind: ActivityItem['kind'] | 'send' | 'receive' }[] };
      // Decrypt the amounts this wallet may read (its own transfers); others stay hidden.
      const mine = address === main().address;
      const amounts = new Map<Hex, bigint | null>();
      if (mine) {
        const byToken = new Map<Address, Hex[]>();
        for (const i of items) byToken.set(i.tokenAddress, [...(byToken.get(i.tokenAddress) ?? []), i.amountHandle]);
        for (const [token, handles] of byToken) {
          try {
            const values = await d.zama.decrypt(main(), token, handles);
            handles.forEach((h, k) => amounts.set(h, values[k] ?? null));
          } catch {
            for (const h of handles) amounts.set(h, null);
          }
        }
      }
      const rows: ActivityItem[] = [];
      items.forEach((i, n) => {
        const outgoing = i.from === address;
        const amount = amounts.get(i.amountHandle) ?? null;
        // A token's transfer-and-call returns any refused part with a second transfer; when it is zero there
        // is nothing to show.
        if (!outgoing && amount === 0n && (i.kind === 'request' || i.kind === 'swap' || i.kind === 'relay')) return;
        const describe: Record<string, string> = {
          shield: `Shielded ${i.token}`,
          unshield: `Unshielded ${i.token}`,
          send: `Sent ${i.token}`,
          receive: `Received ${i.token}`,
          relay: outgoing ? `Moved ${i.token} into the relay` : `${i.token} from the relay`,
          swap: outgoing ? `Swapped ${i.token}` : `Swap output in ${i.token}`,
          request: outgoing ? `Paid a request in ${i.token}` : `Payment received for a request, in ${i.token}`,
        };
        const kind = i.kind ?? 'send';
        rows.push({
          id: `${i.hash}-${n}`, kind, at: i.at, hash: i.hash, counterparty: outgoing ? i.to : i.from, asset: i.token,
          amount, description: describe[kind] ?? 'Transfer',
        });
      });
      return rows;
    },
  };

  return { payments, activity };
}
