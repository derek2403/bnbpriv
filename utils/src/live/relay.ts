import {
  encodeAbiParameters,
  erc20Abi,
  formatUnits,
  getAddress,
  keccak256,
  maxUint256,
  parseAbi,
  parseEventLogs,
  type HDAccount,
  type Log,
} from 'viem';

import type {
  ActionOptions,
  Address,
  AssetSymbol,
  Balance,
  FundItem,
  FundQuote,
  Hex,
  Protocol,
  RelayStatus,
  RelayTicket,
  ReturnItem,
  SubWallet,
  SubWalletsApi,
} from '../api.ts';
import { BNB_GAS_KEEP } from '../api.ts';
import { ASSETS, CHAIN_ID, assetOf, relayAt, relayOf, type RelayDeployment } from '../chain.ts';
import { followUp, PLACEHOLDER_HANDLE } from '../confirm.ts';
import {
  accountName,
  appsOf,
  withSentTicket,
  defaultFundIntent,
  defaultReturnIntent,
  firstProblem,
  fundingAmountText,
  fundingDeposit,
  newBatch,
  plainAmount,
  runMany,
  withTotal,
  type FundingPlan,
} from '../funding.ts';
import { DRIP_STEP } from '../gas.ts';
import { confidentialAssetAbi, snapRelayAbi } from '../generated/abis.ts';
import type { LiveModuleDeps } from './deps.ts';
import { accountBalances, readBalancesOnce } from './quickList.ts';

/**
 * What a relay deposit sets going, for the confirmation sheet (SignRequest.later). The withdrawal that finishes a
 * transfer is signed without another sheet: it can only pay the recipient the deposit's lock is bound to (this
 * wallet's own sub-wallet or main account), so confirming the deposit is confirming the whole transfer. The relay
 * watcher then finishes it in the background without asking each time.
 */
export function relayLater(direction: RelayTicket['direction']): string[] {
  return direction === 'to-sub-wallet'
    ? [
        "Once the relay batch is full and a random wait has passed, the account signs its withdrawal and the SNAP! server sends it. You won't be asked again.",
        'The amount the account receives becomes public at its address. The relay keeps its fee.',
        'BNB arrives as WBNB and the account turns it into BNB right away.',
      ]
    : [
        "Once the relay batch is full and a random wait has passed, your main account takes it out of the relay into your private balance. You won't be asked again.",
        'That withdrawal is a transaction from your main account: it pays a small network fee in BNB, and the amount stays hidden.',
      ];
}

/**
 * Sub-wallets and the relay, live (docs/ARCHITECTURE.md, sections 4 and 5).
 *
 * Funding a sub-wallet: the main account deposits an encrypted amount with a lock bound to the sub-wallet; once
 * the bucket is full, holds enough people and a random delay has passed, the sub-wallet signs a withdrawal and
 * the SNAP! backend sends it; the payout arrives as public tokens, plus a little BNB for gas.
 * Returning funds: the sub-wallet wraps its tokens and deposits them with a lock bound to the main account;
 * later the main account withdraws them itself, still encrypted.
 *
 * Every ticket is recorded before its deposit is sent, so a deposit whose answer was lost (app closed, network
 * cut) is found again by relayStatus() instead of stranding the funds.
 */

const OPERATOR_SECONDS = 365 * 86_400;
/** Random wait between a bucket filling and the withdrawal, so deposit and withdrawal times don't line up. */
const DEFAULT_DELAY_MS = { min: 30_000, max: 120_000 };
/** Fewest people a bucket must hold before withdrawing from it (SnapConfig.relayMinCrowd). */
export const DEFAULT_MIN_CROWD = 3;
/** A deposit not on-chain this long after its ticket was recorded was never sent. */
const RECOVER_AFTER_MS = 20 * 60_000;
/** Public BNB testnet RPCs refuse large log ranges (the backend uses the same chunk). */
export const LOG_CHUNK = 3_000n;
/** How far past a ticket's first block to look for its deposit: over an hour of blocks. */
const SEARCH_BLOCKS = 6_000n;
/** Most log chunks read to find a bucket's other deposits (they are usually minutes apart). */
const MAX_BUCKET_CHUNKS = 60;
/** A sent withdrawal the RPC doesn't know yet may still be on its way to it; after this it is sent again. */
const WITHDRAW_GRACE_MS = 2 * 60_000;
const ZERO_HANDLE = `0x${'0'.repeat(64)}` as Hex;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const wrapAbi = parseAbi(['function wrap(address to, uint256 amount) returns (bytes32)']);
const wbnbAbi = parseAbi(['function deposit() payable', 'function withdraw(uint256 wad)']);
/** BNB_GAS_KEEP in wei. */
const GAS_KEEP_WEI = BNB_GAS_KEEP * 10n ** 12n;

/**
 * A relay transfer as stored (encrypted) on the device. Sub-wallet transfers and private-receive sweeps
 * (live/receive.ts) share this list and format; a sweep has `receive` where a sub-wallet transfer has `subWallet`.
 */
export interface StoredTicket {
  id: string;
  /** The fundMany / returnMany call it belongs to (RelayTicket.batch). */
  batch?: string;
  direction: RelayTicket['direction'];
  subWallet?: number;
  /** The one-time receive address swept (private receive). */
  receive?: number;
  asset: AssetSymbol;
  amount: string;
  createdAt: number;
  relay: Address;
  recipient: Address;
  voucher: number;
  /** Who makes the deposit on-chain (the Deposited event's depositor). */
  depositor?: Address;
  /** A block just before the deposit was sent: where to look for it if the answer was lost. */
  fromBlock?: string;
  /** The deposit (or sweep) transaction, once sent. */
  hash?: Hex;
  /** The deposit's index in the relay, once confirmed (its bucket is index / bucketSize). */
  depositIndex?: string;
  /** The block the deposit is in, to find the bucket's other deposits. */
  depositBlock?: string;
  /** People in the full bucket (see crowdOf), once counted. */
  crowd?: number;
  /** The user chose to withdraw from a bucket with fewer people than relayMinCrowd (acceptSmallCrowd). */
  acceptSmallCrowd?: boolean;
  readyAt?: number;
  /**
   * A withdrawal sent but not yet seen confirmed, and when: checked before sending another, so a lost answer
   * doesn't make a second (empty) withdrawal from the same bucket.
   */
  withdrawSent?: Hex;
  withdrawSentAt?: number;
  withdrawHash?: Hex;
  unwrapRequestId?: Hex;
  /**
   * A BNB payout: the account's WBNB.withdraw that turned it into native BNB, once sent; 'failed' (it stays WBNB) or
   * 'skipped' (no WBNB left to turn).
   */
  nativeHash?: Hex | 'failed' | 'skipped';
  done?: boolean;
  error?: string;
}

export interface StoredSubWallet {
  index: number;
  label: string;
  /** Legacy: the app an old per-app sub-wallet was made for. */
  protocol?: Protocol;
  /** The apps it acted in, oldest first (recordUse). */
  apps?: Protocol[];
  createdAt: number;
  /** Added by the recovery scan after a restore (recover.ts). */
  recovered?: boolean;
}

/**
 * A sub-wallet as list() returns it (now the same as SubWallet). `balancesError`: this time its balances couldn't be
 * read, so `balances` and `gas` are its last read in this session (from `balancesAt`) or, without one, empty and 0,
 * which the UI must show as unknown rather than as an empty account.
 */
export type ListedSubWallet = SubWallet;

/** A sub-wallet's balance read in list() gives up after this long (the others don't wait on it beyond that). */
const LIST_READ_TIMEOUT_MS = 60_000;

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(message)), ms);
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });
}

export interface RelayDeps extends LiveModuleDeps {
  delayMs?: { min: number; max: number };
  /** SnapConfig.relayMinCrowd. */
  minCrowd?: number;
  /** The main account's private balances (balances.private: one read, the decryption cache), for quoteFund. */
  privateBalances?: () => Promise<Balance[]>;
}

const infoOf = (r: RelayDeployment) => ({ address: getAddress(r.address), bucketSize: r.bucketSize, submitter: getAddress(r.submitter), token: getAddress(r.token) });

/** The current relay of `asset` (chain.ts RELAY_LIST: one per asset). Throws for an asset without one. */
export function relayInfo(asset: AssetSymbol) {
  const r = relayOf(asset);
  if (!r) throw new Error(`${asset} can't move privately yet: it has no relay`);
  return infoOf(r);
}

/**
 * The relay a stored transfer went through: the one at its recorded address, even if a newer relay of the asset
 * has replaced it since (its vouchers are only in that one), else the asset's current relay (an old record).
 */
export function ticketRelay(t: Pick<StoredTicket, 'relay' | 'asset'>) {
  const r = relayAt(t.relay);
  return r ? infoOf(r) : relayInfo(t.asset);
}

/** Underlying (public ERC-20) units per confidential unit: wrap takes whole multiples, unwrap pays them. */
export const wrapRate = (asset: AssetSymbol) => {
  const a = assetOf(asset);
  return 10n ** BigInt(a.underlyingDecimals - a.decimals);
};

/** The public 64-bit binding the relay XORs with a secret: uint64(keccak256(abi.encode(chainid, relay, recipient))). */
export function bindingOf(relay: Address, recipient: Address): bigint {
  const h = keccak256(encodeAbiParameters([{ type: 'uint256' }, { type: 'address' }, { type: 'address' }], [BigInt(CHAIN_ID), relay, recipient]));
  return BigInt(h) & ((1n << 64n) - 1n);
}

/** The relay's Deposited event for ticket `t` among `logs` (a deposit's or a sweep's receipt). */
export function depositIn(logs: Log[], t: Pick<StoredTicket, 'relay' | 'depositor'>) {
  return parseEventLogs({ abi: snapRelayAbi, eventName: 'Deposited', logs }).find(
    (l) => getAddress(l.address) === getAddress(t.relay) && (!t.depositor || getAddress(l.args.depositor) === getAddress(t.depositor)),
  );
}

/**
 * Every Deposited event of `relay` between two blocks, read in chunks the RPC accepts. Not filtered by
 * depositor, so the queries don't name this wallet's addresses to the RPC.
 */
export async function depositedLogs(d: Pick<LiveModuleDeps, 'publicClient'>, relay: Address, from: bigint, to: bigint) {
  const out = [];
  for (let a = from; a <= to; a += LOG_CHUNK) {
    const b = a + LOG_CHUNK - 1n < to ? a + LOG_CHUNK - 1n : to;
    out.push(...(await d.publicClient.getContractEvents({ address: relay, abi: snapRelayAbi, eventName: 'Deposited', fromBlock: a, toBlock: b })));
  }
  return out;
}

/** The ticket list and the voucher counter, each changed under its record's lock (live/records.ts). */
export function relayTickets(d: Pick<LiveModuleDeps, 'records' | 'ready'>) {
  return {
    all: () => d.records.load<StoredTicket[]>('relay', []),
    add: (t: StoredTicket) => d.records.update<StoredTicket[]>('relay', [], (list) => [t, ...list]),
    async patch(id: string, patch: Partial<StoredTicket>): Promise<StoredTicket> {
      const list = await d.records.update<StoredTicket[]>('relay', [], (l) => l.map((x) => (x.id === id ? { ...x, ...patch } : x)));
      const t = list.find((x) => x.id === id);
      if (!t) throw new Error('Unknown transfer');
      return t;
    },
    remove: (id: string) => d.records.update<StoredTicket[]>('relay', [], (l) => l.filter((x) => x.id !== id)),
    /** The next voucher number. Each is used once: its secret locks one deposit. */
    async nextVoucher(): Promise<number> {
      await d.ready();
      return (await d.records.update<number>('voucher', 0, (n) => n + 1)) - 1;
    },
  };
}

export function createRelay(d: RelayDeps): Pick<
  SubWalletsApi,
  'list' | 'balancesOf' | 'create' | 'rename' | 'setApp' | 'fund' | 'returnFunds' | 'relayStatus' | 'transfers' | 'quoteFund' | 'fundMany' | 'returnMany'
> & {
  acceptSmallCrowd: NonNullable<SubWalletsApi['acceptSmallCrowd']>;
  planFunding(index: number, asset: AssetSymbol, need: bigint): Promise<FundingPlan>;
  /** An in-app platform acted as account `index` (protocols/context.ts): adds it to the account's apps, once. */
  recordUse(index: number, app: Protocol): Promise<void>;
} {
  const main = () => d.session().main;
  /** Batched reads for the main account only (deps.ts): a sub-wallet's go one request at a time. */
  const clientFor = (account: HDAccount) => (account.address === main().address ? d.publicClient : d.soloClient);
  const tickets = relayTickets(d);
  const minCrowd = d.minCrowd ?? DEFAULT_MIN_CROWD;
  const fmt = (asset: AssetSymbol, amount: bigint) => formatUnits(amount, assetOf(asset).decimals);

  const toTicket = (t: StoredTicket): RelayTicket => ({
    id: t.id, ...(t.batch ? { batch: t.batch } : {}), direction: t.direction, subWallet: t.subWallet, receive: t.receive, asset: t.asset, amount: BigInt(t.amount), createdAt: t.createdAt,
    // Tickets from before recovery existed used the deposit hash as their id.
    hash: t.hash ?? (t.id.startsWith('0x') ? (t.id as Hex) : undefined),
  });

  async function ensureOperator(account: HDAccount, token: Address, relay: Address, opts?: ActionOptions) {
    const ok = await clientFor(account).readContract({ address: token, abi: confidentialAssetAbi, functionName: 'isOperator', args: [account.address, relay] });
    if (!ok) {
      const until = Math.floor(Date.now() / 1000) + OPERATOR_SECONDS;
      await d.write(account, { address: token, abi: confidentialAssetAbi, functionName: 'setOperator', args: [relay, until] }, opts);
    }
  }

  /**
   * Deposits `base.amount` from `from`, locked to `base.recipient` under a fresh voucher. The ticket is recorded
   * just before sending and gets the hash as soon as it is known, so relayStatus can finish the job if the answer
   * is lost.
   */
  async function deposit(
    from: HDAccount,
    base: Pick<StoredTicket, 'direction' | 'subWallet' | 'asset' | 'amount' | 'recipient' | 'batch'>,
    opts?: ActionOptions,
  ): Promise<StoredTicket> {
    const relay = relayInfo(base.asset);
    const call = (amount: Hex, lock: Hex, inputProof: Hex) => ({ address: relay.address, abi: snapRelayAbi, functionName: 'deposit', args: [amount, lock, inputProof] });
    // Asked first (before the operator approval and the slow encryption), with what the transfer sets going.
    if (!d.gate.isAhead(opts, from, call(PLACEHOLDER_HANDLE, PLACEHOLDER_HANDLE, '0x'))) {
      opts = await d.gate.ahead(from, call(PLACEHOLDER_HANDLE, PLACEHOLDER_HANDLE, '0x'), opts, { later: relayLater(base.direction) });
    }
    await ensureOperator(from, assetOf(base.asset).confidential, relay.address, opts);
    const voucher = await tickets.nextVoucher();
    const lock = d.session().voucherSecret(voucher) ^ bindingOf(relay.address, base.recipient);
    opts?.onProgress?.({ step: 'encrypting', detail: 'Hiding the amount' });
    const { handles, inputProof } = await d.zama.encrypt(relay.address, from.address, [BigInt(base.amount), lock]);
    const fromBlock = await d.publicClient.getBlockNumber();
    const t: StoredTicket = {
      ...base, id: `relay-${voucher}`, createdAt: Date.now(), relay: relay.address, voucher, depositor: from.address, fromBlock: fromBlock.toString(),
    };
    await tickets.add(t);
    let sending = false;
    const tracked: ActionOptions = {
      ...opts,
      onProgress: (p) => {
        if (p.step === 'sending') sending = true;
        opts?.onProgress?.(p);
      },
    };
    let hash: Hex;
    try {
      ({ hash } = await d.write(
        from,
        call(handles[0]!, handles[1]!, inputProof),
        tracked,
        (h) => tickets.patch(t.id, { hash: h }),
      ));
    } catch (error) {
      // Refused before sending (the simulation failed): nothing went out, so the ticket goes. Once sending
      // started, the outcome is unknown and relayStatus finds out: the error carries the ticket (sentTicket).
      if (!sending) await tickets.remove(t.id);
      else throw withSentTicket(error, toTicket(t));
      throw error;
    }
    try {
      const receipt = await clientFor(from).getTransactionReceipt({ hash });
      const ev = depositIn(receipt.logs, t);
      if (!ev) throw new Error('The relay did not record the deposit');
      return await tickets.patch(t.id, { hash, depositIndex: ev.args.index.toString(), depositBlock: receipt.blockNumber.toString() });
    } catch (error) {
      // Sent, but its answer couldn't be read: the ticket stays and relayStatus finds the deposit (or says it failed).
      throw withSentTicket(error, toTicket({ ...t, hash }));
    }
  }

  /** The relay's fee and the least a transfer to `recipient` may move (a first payout must reach minGasPayout to bring gas). */
  async function relayTerms(relay: Address, recipient: Address) {
    const [fee, minGas, hasGas] = await Promise.all([
      d.publicClient.readContract({ address: relay, abi: snapRelayAbi, functionName: 'relayFee' }),
      d.publicClient.readContract({ address: relay, abi: snapRelayAbi, functionName: 'minGasPayout' }),
      // Names the sub-wallet: never in the same batch as the main account's reads.
      d.soloClient.readContract({ address: relay, abi: snapRelayAbi, functionName: 'gasSent', args: [recipient] }),
    ]);
    return { fee, minGas, hasGas, least: fee + (hasGas || minGas === 0n ? 1n : minGas) };
  }

  /** One status check per ticket at a time: fundAndWait and the app's relay watcher may ask together, and each step must run once. */
  const statusInFlight = new Map<string, Promise<RelayStatus>>();
  /** BNB payouts being turned into native BNB (by ticket id). */
  const unwrapping = new Map<string, Promise<unknown>>();

  async function subWalletRecords() {
    await d.ready();
    return d.records.load<StoredSubWallet[]>('subwallets', []);
  }

  async function fail(t: StoredTicket, error: string): Promise<RelayStatus> {
    await tickets.patch(t.id, { error });
    return { state: 'failed', detail: error };
  }

  /** A deposit found among the relay's events from `t.fromBlock`, for a ticket whose answer was lost. */
  async function searchDeposit(t: StoredTicket): Promise<Partial<StoredTicket> | undefined> {
    const from = BigInt(t.fromBlock!);
    const head = await d.publicClient.getBlockNumber();
    const to = from + SEARCH_BLOCKS < head ? from + SEARCH_BLOCKS : head;
    const logs = await depositedLogs(d, t.relay, from, to);
    // Skip deposits other tickets already own. Two lost deposits from the same address are matched in order.
    const others = (await tickets.all()).filter((x) => x.id !== t.id && getAddress(x.relay) === getAddress(t.relay));
    const takenIndex = new Set(others.map((x) => x.depositIndex).filter((x) => x !== undefined));
    const takenHash = new Set(others.map((x) => x.hash?.toLowerCase()).filter((x) => x !== undefined));
    const ev = logs
      .filter((l) => getAddress(l.args.depositor!) === getAddress(t.depositor!))
      .filter((l) => !takenIndex.has(l.args.index!.toString()) && !takenHash.has(l.transactionHash.toLowerCase()))
      .sort((a, b) => (a.args.index! < b.args.index! ? -1 : 1))[0];
    if (!ev) return undefined;
    return { hash: t.hash ?? ev.transactionHash, depositIndex: ev.args.index!.toString(), depositBlock: ev.blockNumber.toString() };
  }

  /** Finishes a ticket recorded before its deposit was sent: finds the deposit, or marks it failed (nothing moved). */
  async function recoverDeposit(t: StoredTicket): Promise<StoredTicket | RelayStatus> {
    if (t.hash) {
      const receipt = await d.soloClient.getTransactionReceipt({ hash: t.hash }).catch(() => null);
      if (receipt) {
        const ev = receipt.status === 'success' ? depositIn(receipt.logs, t) : undefined;
        if (!ev) return fail(t, 'The deposit transaction failed, so nothing was moved');
        return tickets.patch(t.id, { depositIndex: ev.args.index.toString(), depositBlock: receipt.blockNumber.toString() });
      }
      const pending = await d.soloClient.getTransaction({ hash: t.hash }).then(() => true, () => false);
      if (pending) return { state: 'depositing', detail: 'The deposit is waiting to be confirmed' };
    }
    if (t.depositor && t.fromBlock) {
      const found = await searchDeposit(t);
      if (found) return tickets.patch(t.id, found);
    }
    // The voucher stays used: it is never handed out again, whatever happened.
    if (Date.now() - t.createdAt > RECOVER_AFTER_MS) return fail(t, 'The deposit never reached the chain, so nothing was moved');
    return { state: 'depositing', detail: 'Looking for the deposit on-chain' };
  }

  /** This wallet's addresses: the main account and every sub-wallet and receive address it has a record of. */
  async function ownAddresses(t: StoredTicket): Promise<Set<Address>> {
    const s = d.session();
    const subs = await d.records.load<{ index: number }[]>('subwallets', []);
    const receives = await d.records.load<{ index: number }[]>('receive', []);
    const out = new Set<Address>([s.main.address, getAddress(t.recipient)]);
    if (t.depositor) out.add(getAddress(t.depositor));
    for (const r of subs) out.add(s.subWallet(r.index).address);
    for (const r of receives) out.add(s.receive(r.index).address);
    return out;
  }

  /** Who made each deposit of bucket `bucket`: read outwards from this ticket's own deposit block. */
  async function bucketDepositors(t: StoredTicket, bucket: bigint, size: bigint) {
    const mine = BigInt(t.depositIndex!);
    const indices = Array.from({ length: Number(size) }, (_, i) => bucket * size + BigInt(i));
    const found = new Map<bigint, Address>();
    const head = await d.publicClient.getBlockNumber();
    const scan = async (a: bigint, b: bigint) => {
      const logs = await d.publicClient.getContractEvents({ address: t.relay, abi: snapRelayAbi, eventName: 'Deposited', args: { index: indices }, fromBlock: a, toBlock: b });
      for (const l of logs) found.set(l.args.index!, getAddress(l.args.depositor!));
    };
    const missing = (earlier: boolean) => indices.some((i) => !found.has(i) && (earlier ? i <= mine : i > mine));
    // Earlier deposits are at or before this one's block, later ones at or after it (each read keeps every
    // deposit of the bucket it sees, so the shared block is read once, going down). Without the block (an old
    // ticket), read back from the head.
    const known = t.depositBlock !== undefined;
    let down = known ? BigInt(t.depositBlock!) : head;
    let up = down + 1n;
    for (let i = 0; i < MAX_BUCKET_CHUNKS && found.size < indices.length; i++) {
      const goUp = up <= head && missing(false);
      const goDown = down >= 0n && (missing(true) || (!known && missing(false)));
      if (!goUp && !goDown) break;
      if (goUp) {
        const b = up + LOG_CHUNK - 1n < head ? up + LOG_CHUNK - 1n : head;
        await scan(up, b);
        up = b + 1n;
      }
      if (goDown) {
        const a = down - LOG_CHUNK + 1n > 0n ? down - LOG_CHUNK + 1n : 0n;
        await scan(a, down);
        down = a - 1n;
      }
    }
    return { depositors: found, complete: found.size === indices.length };
  }

  /**
   * How many people the full bucket holds: distinct depositors other than the backend (its cover deposits) and
   * this wallet's own addresses, plus this wallet once. The backend knows its cover deposits are empty, so a
   * bucket of covers hides nobody from it.
   */
  async function crowdOf(t: StoredTicket, bucket: bigint, size: bigint) {
    const relay = ticketRelay(t);
    const submitter = getAddress((await d.publicClient.readContract({ address: t.relay, abi: snapRelayAbi, functionName: 'submitter' })) as Address);
    const backend = new Set<Address>([relay.submitter, submitter]);
    const ours = await ownAddresses(t);
    const { depositors, complete } = await bucketDepositors(t, bucket, size);
    const others = new Set([...depositors.values()].filter((a) => !backend.has(a) && !ours.has(a)));
    return { crowd: others.size + 1, complete };
  }

  async function withdrawToSubWallet(t: StoredTicket) {
    const relay = { address: t.relay, abi: snapRelayAbi } as const;
    const sub = d.session().subWallet(t.subWallet!);
    const bucket = BigInt(t.depositIndex!) / ticketRelay(t).bucketSize;
    const [submitter, fee] = await Promise.all([
      d.publicClient.readContract({ ...relay, functionName: 'submitter' }),
      d.publicClient.readContract({ ...relay, functionName: 'relayFee' }),
    ]);
    // The secret is encrypted for the submitter, which sends the transaction; the lock binds it to this sub-wallet.
    const { handles, inputProof } = await d.zama.encrypt(t.relay, submitter as Address, [d.session().voucherSecret(t.voucher)]);
    const withdrawal = {
      recipient: sub.address,
      bucket,
      secret: handles[0]!,
      publicPayout: true,
      maxFee: fee as bigint,
      deadline: BigInt(Math.floor(Date.now() / 1000) + 3_600),
    };
    const typed = {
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
    } as const;
    // Confirmed when the transfer started (relayLater): only this one withdrawal goes ahead without a sheet.
    await d.gate.typedData(sub, typed, followUp(`Finish moving ${fmt(t.asset, BigInt(t.amount))} ${t.asset} to the sub-wallet`, { label: 'Withdraw', kind: 'typed-data', functionName: 'Withdrawal', contract: t.relay }));
    const signature = await sub.signTypedData(typed);
    const res = await d.fetch(`${d.backendUrl}/relay/withdraw`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // Naming the relay too: a retired one (an older voucher) is only reached that way.
      body: JSON.stringify({ token: t.asset, relay: t.relay, withdrawal, inputProof, signature }, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)),
    });
    const body = (await res.json().catch(() => ({}))) as { hash?: Hex; error?: string };
    if (!res.ok || !body.hash) throw new Error(body.error ?? `The backend answered ${res.status}`);
    await tickets.patch(t.id, { withdrawSent: body.hash, withdrawSentAt: Date.now() });
    // Done only once the chain shows this withdrawal: a reverted or unrelated transaction is retried.
    const receipt = await d.soloClient.waitForTransactionReceipt({ hash: body.hash });
    const done = confirmed(receipt, t);
    if (!done) throw new Error(`The withdrawal did not go through: ${body.hash}`);
    return done;
  }

  function withdrawnIn(logs: Log[], t: StoredTicket, recipient: Address, bucket: bigint) {
    return parseEventLogs({ abi: snapRelayAbi, eventName: 'Withdrawn', logs }).find(
      (l) => getAddress(l.address) === getAddress(t.relay) && getAddress(l.args.recipient) === recipient && l.args.bucket === bucket,
    );
  }

  /** What to record for ticket `t` from its withdrawal's receipt, or undefined if it reverted or withdrew something else. */
  function confirmed(receipt: { status: string; transactionHash: Hex; logs: Log[] }, t: StoredTicket): Partial<StoredTicket> | undefined {
    if (receipt.status !== 'success') return undefined;
    const recipient = t.direction === 'to-sub-wallet' ? d.session().subWallet(t.subWallet!).address : main().address;
    const bucket = BigInt(t.depositIndex!) / ticketRelay(t).bucketSize;
    const ev = withdrawnIn(receipt.logs, t, recipient, bucket);
    if (!ev) return undefined;
    return t.direction === 'to-sub-wallet'
      ? { withdrawHash: receipt.transactionHash, unwrapRequestId: ev.args.unwrapRequestId }
      : { withdrawHash: receipt.transactionHash };
  }

  /**
   * A withdrawal sent earlier whose confirmation was not seen: its outcome if known, 'pending' while it may still
   * confirm, or undefined when it failed or vanished (then a new one is sent).
   */
  async function earlierWithdrawal(t: StoredTicket): Promise<Partial<StoredTicket> | 'pending' | undefined> {
    const hash = t.withdrawSent!;
    const receipt = await d.soloClient.getTransactionReceipt({ hash }).catch(() => null);
    if (receipt) return confirmed(receipt, t);
    const known = await d.soloClient.getTransaction({ hash }).then(() => true, () => false);
    if (known || Date.now() - (t.withdrawSentAt ?? 0) < WITHDRAW_GRACE_MS) return 'pending';
    return undefined;
  }

  async function withdrawToMain(t: StoredTicket) {
    const m = main();
    const { handles, inputProof } = await d.zama.encrypt(t.relay, m.address, [d.session().voucherSecret(t.voucher)]);
    const bucket = BigInt(t.depositIndex!) / ticketRelay(t).bucketSize;
    const { hash } = await d.write(
      m,
      { address: t.relay, abi: snapRelayAbi, functionName: 'withdraw', args: [bucket, handles[0], inputProof, false] },
      // Confirmed when the transfer started (relayLater): only this one withdrawal goes ahead without a sheet.
      followUp(`Finish moving ${fmt(t.asset, BigInt(t.amount))} ${t.asset} into your private balance`, { label: 'Withdraw', functionName: 'withdraw', contract: t.relay }),
      (h) => tickets.patch(t.id, { withdrawSent: h, withdrawSentAt: Date.now() }),
    );
    const done = confirmed(await d.publicClient.getTransactionReceipt({ hash }), t);
    if (!done) throw new Error('The relay did not record the withdrawal');
    return done;
  }

  /**
   * One account's BNB and every asset the relays can bring it, in one request naming it alone (unbatched client), so
   * a token funded privately shows up like USDC does. BNB is native + WBNB (quickList.ts accountBalances); only USDC
   * is valued here (live/index.ts prices the rest). Throws when the BNB or USDC read failed.
   */
  async function readSubWallet(address: Address): Promise<Pick<SubWallet, 'balances' | 'gas'>> {
    const assets = Object.values(ASSETS);
    const tokens = [undefined, ...assets.map((a) => getAddress(a.underlying))];
    const multicall = d.soloClient.chain?.contracts?.multicall3?.address as Address | undefined;
    const raw = await withTimeout(readBalancesOnce(d.soloClient, address, tokens, multicall), LIST_READ_TIMEOUT_MS, "This account's balances took too long to read");
    return accountBalances(raw, assets, { USDC: 1 });
  }

  /** Each sub-wallet's last successful read in this session (by wallet and index), shown when a later one fails. */
  const lastRead = new Map<string, Pick<SubWallet, 'balances' | 'gas'> & { at: number }>();
  /** The list being read now: everyone asking meanwhile (Home, protection, Profile) shares it. */
  let listing: { owner: Address; p: Promise<SubWallet[]> } | null = null;

  /** A list() entry: the record, its address and one read (or the last good one, with balancesError). */
  function entryOf(r: StoredSubWallet, address: Address, read: Pick<SubWallet, 'balances' | 'gas'>, extra: Pick<SubWallet, 'balancesError' | 'balancesAt'> = {}): SubWallet {
    const { apps: _apps, ...rest } = r;
    return withTotal({ ...rest, apps: appsOf(r), address, ...read, ...extra });
  }

  /** One account read now. One that can't be read comes back with its last read in this session, or none, and `balancesError`. */
  async function readOne(r: StoredSubWallet, owner: Address): Promise<SubWallet> {
    const address = d.session().subWallet(r.index).address;
    const key = `${owner}:${r.index}`;
    try {
      const read = await readSubWallet(address);
      lastRead.set(key, { ...read, at: Date.now() });
      return entryOf(r, address, read);
    } catch (error) {
      const kept = lastRead.get(key);
      const balancesError = error instanceof Error && error.message ? error.message.split('\n')[0]! : "Couldn't read this account's balances";
      return kept
        ? entryOf(r, address, { balances: kept.balances, gas: kept.gas }, { balancesError, balancesAt: kept.at })
        : entryOf(r, address, { balances: [], gas: 0n }, { balancesError });
    }
  }

  async function readList(): Promise<SubWallet[]> {
    // Not waiting for a recovery scan after a restore (it can take minutes through the mixnet): the list shows the
    // sub-wallets known now and the rest once the scan has added them. Handing out a new one still waits for it.
    const records = await d.records.load<StoredSubWallet[]>('subwallets', []);
    // A scan a restore left to do (or one that failed on a flaky connection) runs again in the background; the
    // next list shows what it found.
    void d.ready().catch(() => undefined);
    const owner = d.session().main.address;
    // Each sub-wallet on its own: one that can't be read (a provider refusing, a timeout) never hides the others.
    return Promise.all(records.map((r) => readOne(r, owner)));
  }

  /** Account `index`'s record, or throws "No sub-wallet n". Doesn't wait for a recovery scan. */
  async function recordOf(index: number): Promise<StoredSubWallet> {
    const r = (await d.records.load<StoredSubWallet[]>('subwallets', [])).find((x) => x.index === index);
    if (!r) throw new Error(`No sub-wallet ${index}`);
    return r;
  }

  /** What's wrong with funding one item as is, in plain words (FundQuote.problem), or undefined. */
  function fundProblem(q: FundQuote, terms: Awaited<ReturnType<typeof relayTerms>> | undefined, spent: bigint): string | undefined {
    const { asset, amount } = q;
    const u = (x: bigint) => `${plainAmount(asset, x)} ${asset}`;
    if (!relayOf(asset)) return `${asset} can't move privately yet`;
    if (amount <= 0n) return 'Enter an amount above zero';
    if (terms && amount < terms.least) {
      const gasPart = !terms.hasGas && terms.minGas > 0n ? `, and the first payout to an account must be at least ${u(terms.minGas)} to bring it BNB for gas` : '';
      return `At least ${u(terms.least)}: the relay takes a ${u(terms.fee)} fee${gasPart}`;
    }
    if (q.available !== null && spent > q.available) return `More than your private ${asset} (${plainAmount(asset, q.available)})`;
    return undefined;
  }

  async function quoteFund(index: number, items: readonly FundItem[]): Promise<FundQuote[]> {
    await recordOf(index);
    const recipient = d.session().subWallet(index).address;
    const relays = [...new Set(items.map((x) => relayOf(x.asset)?.address).filter((a): a is Address => !!a).map((a) => getAddress(a)))];
    const [terms, privateBalances] = await Promise.all([
      Promise.all(relays.map(async (r) => [r, await relayTerms(r, recipient)] as const)).then((l) => new Map(l)),
      d.privateBalances ? d.privateBalances().catch(() => null) : Promise.resolve(null),
    ]);
    // The same asset twice counts against one balance.
    const spent = new Map<AssetSymbol, bigint>();
    return items.map(({ asset, amount }): FundQuote => {
      const relay = relayOf(asset);
      const t = relay ? terms.get(getAddress(relay.address)) : undefined;
      const fee = t?.fee ?? 0n;
      const receive = amount > fee ? amount - fee : 0n;
      const available = privateBalances ? (privateBalances.find((b) => b.asset === asset)?.amount ?? 0n) : null;
      const total = (spent.get(asset) ?? 0n) + (amount > 0n ? amount : 0n);
      spent.set(asset, total);
      const q: FundQuote = { asset, amount, fee, receive, least: t?.least ?? 0n, bringsGas: !!t && !t.hasGas && t.minGas > 0n && receive >= t.minGas, available };
      const problem = fundProblem(q, t, total);
      return problem ? { ...q, problem } : q;
    });
  }

  /**
   * Moves `amount` (undefined: all it holds; BNB: native too, keeping BNB_GAS_KEEP) of the account's public `asset`
   * into the relay, locked to the main account. `nativeToo` false (the legacy returnFunds) moves only WBNB for BNB.
   */
  async function returnOne(index: number, asset: AssetSymbol, amount: bigint | undefined, opts: ActionOptions | undefined, extra: { batch?: string; nativeToo: boolean }): Promise<RelayTicket> {
    const relay = relayInfo(asset).address;
    const sub = d.session().subWallet(index);
    const a = assetOf(asset);
    const rate = wrapRate(asset);
    const bnb = asset === 'BNB' && extra.nativeToo;
    const [held, native] = await Promise.all([
      d.soloClient.readContract({ address: a.underlying, abi: erc20Abi, functionName: 'balanceOf', args: [sub.address] }),
      bnb ? d.soloClient.getBalance({ address: sub.address }) : Promise.resolve(0n),
    ]);
    // Native BNB beyond what the account keeps for fees can be wrapped into WBNB first.
    const spareNative = native > GAS_KEEP_WEI ? native - GAS_KEEP_WEI : 0n;
    const most = held + spareNative;
    // Wrapping takes whole confidential units: dust below one (an 18-decimal token) stays in the account.
    const want = amount === undefined ? (most / rate) * rate : amount * rate;
    if (amount !== undefined && amount <= 0n) throw new Error('Enter an amount above zero');
    if (want === 0n) throw new Error(held === 0n && native === 0n ? `This account holds no ${asset}` : `This account holds too little ${asset} to move`);
    if (want > most) {
      throw new Error(`This account holds ${plainAmount(asset, most / rate)} ${asset} it can move${bnb ? ` (it keeps ${plainAmount('BNB', BNB_GAS_KEEP)} BNB for network fees)` : ''}`);
    }
    // The first sheet is the deposit's, with what the transfer sets going; the approval and wrap before it are
    // steps of the same action (the screen's intent plans them).
    const depositCall = { address: relay, abi: snapRelayAbi, functionName: 'deposit', args: [PLACEHOLDER_HANDLE, PLACEHOLDER_HANDLE, '0x'] } as const;
    opts = d.gate.isAhead(opts, sub, depositCall) ? opts : await d.gate.ahead(sub, depositCall, opts, { later: relayLater('to-main') });
    if (want > held) await d.write(sub, { address: a.underlying, abi: wbnbAbi, functionName: 'deposit', value: want - held }, opts);
    const allowance = await d.soloClient.readContract({ address: a.underlying, abi: erc20Abi, functionName: 'allowance', args: [sub.address, a.confidential] });
    if (allowance < want) await d.write(sub, { address: a.underlying, abi: erc20Abi, functionName: 'approve', args: [a.confidential, maxUint256] }, opts);
    await d.write(sub, { address: a.confidential, abi: wrapAbi, functionName: 'wrap', args: [sub.address, want] }, opts);
    const t = await deposit(sub, { direction: 'to-main', subWallet: index, asset, amount: (want / rate).toString(), recipient: main().address, batch: extra.batch }, opts);
    return toTicket(t);
  }

  /** Records currently being written with an app, so one use writes once. */
  const recorded = new Set<string>();

  return {
    list() {
      const owner = main().address;
      if (listing && listing.owner === owner) return listing.p;
      const p = readList().finally(() => {
        if (listing?.p === p) listing = null;
      });
      listing = { owner, p };
      return p;
    },
    async balancesOf(index) {
      const r = await recordOf(index);
      return readOne(r, main().address);
    },
    async create(label, protocol) {
      const name = accountName(label);
      await d.ready();
      let record: StoredSubWallet | undefined;
      await d.records.update<StoredSubWallet[]>('subwallets', [], (records) => {
        const index = records.length === 0 ? 0 : Math.max(...records.map((r) => r.index)) + 1;
        record = { index, label: name, ...(protocol ? { protocol } : {}), createdAt: Date.now() };
        return [...records, record];
      });
      return entryOf(record!, d.session().subWallet(record!.index).address, { balances: [{ asset: 'USDC', amount: 0n, usd: 0 }], gas: 0n });
    },
    async rename(index, label) {
      const name = accountName(label);
      let found = false;
      await d.records.update<StoredSubWallet[]>('subwallets', [], (records) =>
        records.map((r) => {
          if (r.index !== index) return r;
          found = true;
          return { ...r, label: name };
        }),
      );
      if (!found) throw new Error(`No sub-wallet ${index}`);
    },
    async setApp(index, protocol) {
      let found = false;
      await d.records.update<StoredSubWallet[]>('subwallets', [], (records) =>
        records.map((r) => {
          if (r.index !== index) return r;
          found = true;
          const { protocol: _old, recovered: _found, ...rest } = r;
          return protocol ? { ...rest, protocol } : rest;
        }),
      );
      if (!found) throw new Error(`No sub-wallet ${index}`);
    },
    async recordUse(index, app) {
      if (app === 'other' || !Number.isInteger(index) || index < 0) return;
      let owner: Address;
      try {
        owner = main().address;
      } catch {
        return; // locked
      }
      const key = `${owner}:${index}:${app}`;
      if (recorded.has(key)) return;
      recorded.add(key);
      let found = false;
      try {
        await d.records.update<StoredSubWallet[]>('subwallets', [], (records) =>
          records.map((r) => {
            if (r.index !== index) return r;
            found = true;
            return appsOf(r).includes(app) ? r : { ...r, apps: [...(r.apps ?? []), app] };
          }),
        );
      } catch {
        found = false;
      }
      // Not recorded (no such record yet, or the write failed): tried again on the next use.
      if (!found) recorded.delete(key);
    },
    quoteFund: (index, items) => quoteFund(index, items),
    async fundMany(index, items, opts) {
      const r = await recordOf(index);
      if (!items.length) throw new Error('Add at least one token');
      const quotes = await quoteFund(index, items);
      const problem = firstProblem(quotes);
      if (problem) throw new Error(problem);
      // A deposit above the private balance would move zero: without a balance read, nothing goes.
      if (quotes.some((q) => q.available === null)) throw new Error("Couldn't read your private balance. Try again.");
      const batch = newBatch();
      const recipient = d.session().subWallet(index).address;
      const intent = opts?.intent ?? defaultFundIntent(r.label, items);
      // One after the other (the main account's nonce); the first deposit asks the one sheet (Gate.ahead), the others
      // find their planned slot in the same intent and go ahead.
      return runMany(items, batch, { ...opts, intent }, async (item, _i, o) => {
        const t = await deposit(main(), { direction: 'to-sub-wallet', subWallet: index, asset: item.asset, amount: item.amount.toString(), recipient, batch }, o);
        o.onProgress?.({ step: 'waiting-relay', detail: 'Waiting for the batch to fill and a random delay' });
        return toTicket(t);
      });
    },
    async returnMany(index, items, opts) {
      const r = await recordOf(index);
      if (!items.length) throw new Error('Add at least one token');
      for (const x of items) relayInfo(x.asset);
      const batch = newBatch();
      const intent = opts?.intent ?? defaultReturnIntent(r.label, items);
      return runMany(items as ReturnItem[], batch, { ...opts, intent }, (item, _i, o) => returnOne(index, item.asset, item.amount, o, { batch, nativeToo: true }));
    },
    async fund(index, asset, amount, opts) {
      if (!(await subWalletRecords()).some((r) => r.index === index)) throw new Error(`No sub-wallet ${index}`);
      const relay = relayInfo(asset);
      const a = assetOf(asset);
      const m = main();
      const recipient = d.session().subWallet(index).address;
      // Checked before anything is sent: the payout is the amount less the relay fee, and a sub-wallet's first
      // payout must reach minGasPayout to bring it BNB for gas. A deposit above the balance would move zero.
      const [{ fee, minGas, hasGas, least }, handle] = await Promise.all([
        relayTerms(relay.address, recipient),
        d.publicClient.readContract({ address: a.confidential, abi: confidentialAssetAbi, functionName: 'confidentialBalanceOf', args: [m.address] }) as Promise<Hex>,
      ]);
      if (amount < least) {
        throw new Error(
          `Send at least ${fmt(asset, least)} ${asset}: the relay takes a ${fmt(asset, fee)} ${asset} fee` +
            (hasGas ? '' : `, and a new sub-wallet needs at least ${fmt(asset, minGas)} ${asset} to get BNB for gas`),
        );
      }
      opts?.onProgress?.({ step: 'decrypting', detail: 'Checking your private balance' });
      const balance = handle === ZERO_HANDLE ? 0n : (await d.zama.decrypt(m, a.confidential, [handle]))[0]!;
      if (amount > balance) throw new Error(`Not enough private ${asset}: you have ${fmt(asset, balance)}`);

      const t = await deposit(m, { direction: 'to-sub-wallet', subWallet: index, asset, amount: amount.toString(), recipient }, opts);
      opts?.onProgress?.({ step: 'waiting-relay', detail: 'Waiting for the batch to fill and a random delay' });
      return toTicket(t);
    },
    async returnFunds(index, asset, opts) {
      await recordOf(index);
      return returnOne(index, asset, undefined, opts, { nativeToo: false });
    },
    /**
     * Reports where a transfer is, and takes its next step when it is due: finds a deposit whose answer was lost,
     * and withdraws once the bucket is full, holds enough people, and the random delay has passed.
     */
    relayStatus(ticket) {
      const running = statusInFlight.get(ticket.id);
      if (running) return running;
      const p = relayStatus(ticket).finally(() => statusInFlight.delete(ticket.id));
      statusInFlight.set(ticket.id, p);
      return p;
    },
    /**
     * What topping sub-wallet `index` up to `need` (the asset's units) through the relay would take: the shortfall
     * against its public balance, plus a buffer and the relay fee, rounded up, and at least what the relay accepts.
     */
    async planFunding(index, asset, need) {
      const a = assetOf(asset);
      const relay = relayInfo(asset);
      const recipient = d.session().subWallet(index).address;
      const raw = await d.soloClient.readContract({ address: a.underlying, abi: erc20Abi, functionName: 'balanceOf', args: [recipient] });
      const have = raw / wrapRate(asset);
      const shortfall = need > have ? need - have : 0n;
      if (shortfall === 0n) return { asset, have, need, shortfall, deposit: 0n, fee: 0n };
      const { fee, least } = await relayTerms(relay.address, recipient);
      return { asset, have, need, shortfall, deposit: fundingDeposit(asset, shortfall, fee, least), fee };
    },
    /** The user accepts withdrawing a held transfer from a bucket with fewer people than relayMinCrowd. */
    async acceptSmallCrowd(ticket) {
      await tickets.patch(ticket.id, { acceptSmallCrowd: true });
    },
    async transfers() {
      return (await tickets.all()).map(toTicket);
    },
  };

  async function relayStatus(ticket: RelayTicket): Promise<RelayStatus> {
    let t = (await tickets.all()).find((x) => x.id === ticket.id);
    if (!t) throw new Error('Unknown transfer');
    if (t.done) return { state: 'done' };
    if (t.error) return { state: 'failed', detail: t.error };
    if (t.depositIndex === undefined) {
      const r = await recoverDeposit(t);
      if ('state' in r) return r;
      t = r;
    }
    const relay = { address: t.relay, abi: snapRelayAbi } as const;
    const size = ticketRelay(t).bucketSize;
    const bucket = BigInt(t.depositIndex!) / size;

    if (!t.withdrawHash) {
      const count = await d.publicClient.readContract({ ...relay, functionName: 'depositCount' });
      if (count < (bucket + 1n) * size) {
        return { state: 'waiting-bucket', bucketFill: { have: Number(count - bucket * size), need: Number(size) } } satisfies RelayStatus;
      }
      // A full bucket never changes, so its count is kept once every deposit in it has been read.
      // A minimum of one (tests on a quiet testnet) is always met: no need to read the bucket's deposits.
      let crowd = t.crowd ?? (minCrowd <= 1 ? 1 : undefined);
      if (crowd === undefined) {
        const counted = await crowdOf(t, bucket, size);
        crowd = counted.crowd;
        if (counted.complete) t = await tickets.patch(t.id, { crowd });
      }
      if (crowd < minCrowd && !t.acceptSmallCrowd) {
        return {
          state: 'waiting-bucket',
          bucketFill: { have: Number(size), need: Number(size) },
          crowd: { have: crowd, need: minCrowd },
          detail: `Batch ${bucket} filled up with deposits from only ${crowd} of the ${minCrowd} people needed (the backend's cover deposits and your own addresses don't count). ` +
            'Withdrawing now could link this transfer to you, so SNAP! holds it.',
        } satisfies RelayStatus;
      }
      const delay = d.delayMs ?? DEFAULT_DELAY_MS;
      if (!t.readyAt) t = await tickets.patch(t.id, { readyAt: Date.now() + delay.min + Math.random() * (delay.max - delay.min) });
      if (Date.now() < t.readyAt!) return { state: 'waiting-delay', readyAt: t.readyAt };
      try {
        // A withdrawal already sent is followed up first: a second one would only move zero.
        const earlier = t.withdrawSent ? await earlierWithdrawal(t) : undefined;
        if (earlier === 'pending') return { state: 'withdrawing', detail: 'The withdrawal is waiting to be confirmed' };
        const res = earlier ?? (t.direction === 'to-sub-wallet' ? await withdrawToSubWallet(t) : await withdrawToMain(t));
        t = await tickets.patch(t.id, res);
      } catch (error) {
        // Not fatal: the next status call tries again.
        return { state: 'withdrawing', detail: `Not withdrawn yet, trying again on the next check: ${error instanceof Error ? error.message : String(error)}` };
      }
      if (t.direction === 'to-main') {
        await tickets.patch(t.id, { done: true });
        return { state: 'done' };
      }
    }
    // A public payout: done once the backend has finalized the unwrap.
    if (t.unwrapRequestId) {
      const requester = await d.soloClient.readContract({
        address: assetOf(t.asset).confidential, abi: confidentialAssetAbi, functionName: 'unwrapRequester', args: [t.unwrapRequestId],
      });
      if (requester !== ZERO_ADDRESS) return { state: 'unwrapping' };
    }
    // BNB is paid out as WBNB: the account turns it into BNB (in the background; the next check sees the result).
    if (t.direction === 'to-sub-wallet' && t.asset === 'BNB' && !t.nativeHash) {
      if (!unwrapping.has(t.id)) {
        const job = toNative(t)
          .catch(() => tickets.patch(t.id, { nativeHash: 'failed' }))
          .finally(() => unwrapping.delete(t.id));
        unwrapping.set(t.id, job);
      }
      return { state: 'unwrapping', detail: 'Turning WBNB into BNB' };
    }
    await tickets.patch(t.id, { done: true });
    return t.nativeHash === 'failed' ? { state: 'done', detail: 'Arrived as WBNB' } : { state: 'done' };
  }

  /**
   * Sends WBNB.withdraw from the account for what a BNB payout brought (at most its WBNB), so it holds BNB. Confirmed
   * with the transfer (relayLater): no sheet. The hash is recorded once sent, so a reload never sends it twice.
   */
  async function toNative(t: StoredTicket) {
    const sub = d.session().subWallet(t.subWallet!);
    const wbnb = getAddress(assetOf('BNB').underlying);
    const [held, fee] = await Promise.all([
      d.soloClient.readContract({ address: wbnb, abi: erc20Abi, functionName: 'balanceOf', args: [sub.address] }),
      d.publicClient.readContract({ address: t.relay, abi: snapRelayAbi, functionName: 'relayFee' }).catch(() => 0n),
    ]);
    const amount = BigInt(t.amount);
    const payout = (amount > (fee as bigint) ? amount - (fee as bigint) : 0n) * wrapRate('BNB');
    const wei = held < payout ? held : payout;
    if (wei === 0n) {
      await tickets.patch(t.id, { nativeHash: 'skipped' });
      return;
    }
    const intent = {
      title: `Turn the ${fundingAmountText('BNB', wei / wrapRate('BNB'))} WBNB that arrived into BNB`,
      preConfirmed: true,
      steps: [{ label: 'Unwrap', functionName: 'withdraw', contract: wbnb }, { ...DRIP_STEP, optional: true }],
    };
    await d.write(sub, { address: wbnb, abi: wbnbAbi, functionName: 'withdraw', args: [wei] }, { intent }, (h) => tickets.patch(t.id, { nativeHash: h }));
  }
}
