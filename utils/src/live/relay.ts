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
  type PublicClient,
} from 'viem';

import type {
  ActionOptions,
  Address,
  AssetSymbol,
  Balance,
  FundItem,
  FundQuote,
  Hex,
  MultiOptions,
  MultiResult,
  NetworkFee,
  PlannedSignature,
  Protocol,
  RelayStatus,
  RelayTicket,
  ReturnItem,
  SubWallet,
  SubWalletsApi,
} from '../api.ts';
import { ASSETS, CHAIN_ID, assetOf, relayAt, relayOf, type RelayDeployment } from '../chain.ts';
import { followUp, PLACEHOLDER_HANDLE, type Draft } from '../confirm.ts';
import {
  accountName,
  appsOf,
  withSentTicket,
  defaultFundIntent,
  defaultReturnIntent,
  firstProblem,
  fundManySteps,
  fundingAmountText,
  fundingDeposit,
  newBatch,
  plainAmount,
  runMany,
  withTotal,
  type FundingPlan,
} from '../funding.ts';
import { confidentialAssetAbi, snapRelayAbi } from '../generated/abis.ts';
import type { BatchCall, LiveModuleDeps, SendCallsOptions, TokenSpend } from './deps.ts';
import type { LaterGas } from '../gas.ts';
import type { MainGas } from './gas.ts';
import { accountBalances, MULTICALL3, readBalancesOnce } from './quickList.ts';
import { isFeeRose, isUnsure, type AccountBalances } from './sponsor.ts';

/**
 * What a relay deposit sets going, for the confirmation sheet (SignRequest.later). The withdrawal that finishes a
 * transfer is signed without another sheet: it can only pay the recipient the deposit's lock is bound to (this
 * wallet's own sub-wallet or main account), so confirming the deposit is confirming the whole transfer. The relay
 * watcher then finishes it in the background without asking each time.
 */
export function relayLater(
  direction: RelayTicket['direction'],
  o: {
    /** What is moving (to an account): the BNB line only when BNB is among them. */
    assets?: readonly AssetSymbol[];
    /** The sheet's own lines say what pays the main account's withdrawal (laterGasLines): no payer here then. */
    gasSaid?: boolean;
  } = {},
): string[] {
  if (direction === 'to-sub-wallet') {
    return [
      "Once the relay batch is full and a random wait has passed, the account signs its withdrawal and the SNAP! server sends it. You won't be asked again.",
      'The amount the account receives becomes public at its address. The relay keeps its fee.',
      // Only BNB payouts are unwrapped (toNative): from the account's USDC, else out of the WBNB, else it stays WBNB.
      ...(o.assets?.includes('BNB')
        ? ["BNB arrives as WBNB and turns into BNB right away: that small network fee is paid from the account's USDC, else out of the BNB that arrived (with neither, it stays WBNB)."]
        : []),
    ];
  }
  return [
    "Once the relay batch is full and a random wait has passed, your main account takes it out of the relay into your private balance. You won't be asked again.",
    o.gasSaid
      ? 'That withdrawal is a transaction from your main account, and the amount stays hidden.'
      : 'That withdrawal is a transaction from your main account: its small network fee is paid in BNB, or by your gas account if the BNB runs low (with Cover network fees automatically on). The amount stays hidden.',
  ];
}

/**
 * Sub-wallets and the relay, live (docs/ARCHITECTURE.md, sections 4 and 5).
 *
 * Funding a sub-wallet: the main account deposits an encrypted amount with a lock bound to the sub-wallet; once
 * the bucket is full, holds enough people and a random delay has passed, the sub-wallet signs a withdrawal and
 * the SNAP! backend sends it; the payout arrives as public tokens.
 * Returning funds: the sub-wallet wraps its tokens and deposits them with a lock bound to the main account, every
 * token in ONE sponsored batch (live/sponsor.ts); later the main account withdraws them itself, still encrypted.
 *
 * Every ticket is recorded before its deposit is sent, so a deposit whose answer was lost (app closed, network
 * cut) is found again by relayStatus() instead of stranding the funds.
 */

const OPERATOR_SECONDS = 365 * 86_400;
/** A relay's fee and first-payout minimum are kept this long (the owner changes them rarely). */
const TERMS_TTL_MS = 10 * 60_000;
/** Log chunks read to find when a bucket filled (each LOG_CHUNK blocks). */
const MAX_FILL_CHUNKS = 20;
/** Random wait between a bucket filling and the withdrawal, so deposit and withdrawal times don't line up. */
const DEFAULT_DELAY_MS = { min: 30_000, max: 120_000 };
/** Fewest people a bucket must hold before withdrawing from it (SnapConfig.relayMinCrowd). */
export const DEFAULT_MIN_CROWD = 3;
/** A deposit not on-chain this long after its ticket was recorded was never sent. */
const RECOVER_AFTER_MS = 20 * 60_000;
/** Public BNB testnet RPCs refuse large log ranges (the backend uses the same chunk). */
export const LOG_CHUNK = 3_000n;
/** How far past a ticket's first block to look for its deposit: about 45 minutes of blocks (0.45 s each). */
const SEARCH_BLOCKS = 6_000n;
/** A sponsored deposit not found this long after its batch's deadline never ran (a node can be a few blocks behind). */
const SETTLE_MARGIN_MS = 60_000;
/**
 * "Not found" in event logs counts as "never sent" only this close to the head: publicnode prunes logs past about 22k
 * blocks and may answer an old range with nothing instead of an error, so an older search can't prove an absence.
 */
const TRUSTED_LOG_DEPTH = 15_000n;
/** An unsure deposit is looked for on the account route at most this often (through a dead Nym exit each try is slow). */
const ACCOUNT_CHECK_MS = 60_000;
/** Pruned logs and a recorded lock handle: the newest deposits read by handle, at most this many, this many a read. */
const HANDLE_SCAN_MAX = 1_200n;
const HANDLE_SCAN_BATCH = 200n;
/** Most log chunks read to find a bucket's other deposits (they are usually minutes apart). */
const MAX_BUCKET_CHUNKS = 60;
/** A sent withdrawal the RPC doesn't know yet may still be on its way to it; after this it is sent again. */
const WITHDRAW_GRACE_MS = 2 * 60_000;
const ZERO_HANDLE = `0x${'0'.repeat(64)}` as Hex;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const wrapAbi = parseAbi(['function wrap(address to, uint256 amount) returns (bytes32)']);
const wbnbAbi = parseAbi(['function deposit() payable', 'function withdraw(uint256 wad)']);
const operatorAbi = parseAbi(['function isOperator(address holder, address spender) view returns (bool)', 'function confidentialBalanceOf(address account) view returns (bytes32)']);
/**
 * Gas an account's relay deposit takes, quoted on top of a move back's live quote: the deposit can't be simulated
 * before its encrypted inputs exist (on-chain 694k from the main account, plus headroom).
 */
export const ACCOUNT_RELAY_DEPOSIT_GAS = 720_000n;
/** Max holds back this much of the fee (1.2×) when it is paid in a token the move takes at Max, or in its own BNB. */
export const MAX_LEAVE = { num: 6n, den: 5n } as const;
/** quoteReturn waits this long for the live quote before using the estimate. */
const QUOTE_LIVE_WAIT_MS = 4_000;
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
/** A withdrawal held for its network fee is tried again on its own this often (retryWithdrawals goes at once). */
const GAS_RETRY_MS = 2 * 60_000;
/** Other failures in a row before the status says why and offers Retry (it keeps trying on its own meanwhile). */
const BLOCKED_AFTER = 3;
/**
 * Max re-quotes the real batch once its amounts are encrypted and leaves only that fee plus this margin behind (the
 * sponsor charges what it measures then: the margin covers the price moving in the seconds between).
 */
export const REQUOTE_MARGIN = { num: 102n, den: 100n } as const;

/** The network fee couldn't be paid (the gas station, the gas account, or more than was confirmed). */
const isGasFailure = (e: unknown) => e instanceof Error && ['LaterGasError', 'MainGasError', 'NoMainGasError', 'GasAccountEmptyError'].includes(e.name);
/** An error's first line in plain words, without "Nothing was sent." (the status says the funds are safe). */
function plainFailure(e: unknown): string {
  const text = (e instanceof Error ? e.message : String(e)).split('\n')[0]!;
  const out = text.replace(/\s*Nothing was (sent|withdrawn)[^.]*\.?/g, '').trim();
  return out.endsWith('.') ? out.slice(0, -1) : out;
}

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
  /**
   * The encrypted lock's handle, as the deposit stores it (FHE.fromExternal keeps an input's handle): public and naming
   * nobody, so the deposit is recognised by depositHandles(index) when the logs near its send are pruned everywhere.
   */
  lockHandle?: Hex;
  /** A sponsored deposit (a move back): its signed batch's deadline (ms since epoch). It can't run after this. */
  deadline?: number;
  /** Its bucket was seen full (it stays full): no count read is needed. */
  bucketFull?: boolean;
  /** The deposit (or sweep) transaction, once sent. */
  hash?: Hex;
  /** The deposit's index in the relay, once confirmed (its bucket is index / bucketSize). */
  depositIndex?: string;
  /** The block the deposit is in, to find the bucket's other deposits. */
  depositBlock?: string;
  /** People in the full bucket (see crowdOf), once counted. */
  crowd?: number;
  /** When the bucket filled (ms since epoch, the block of its last deposit): the random wait counts from here. */
  filledAt?: number;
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
  /** A move back: what its sheet confirmed for the main account's withdrawals (gas.ts LaterGas; same on each ticket of the batch). */
  laterGas?: LaterGas;
  /** When the batch's confirmed gas top-up was claimed (once per batch: a second one needs the user). */
  gasTopUpAt?: number;
  /** The withdrawal's failures in a row, the last one's words, and when: RelayStatus.blocked after a few (or at once for gas). */
  withdrawFails?: number;
  withdrawError?: string;
  withdrawFailedAt?: number;
  /** The last failure was the network fee (LaterGasError, MainGasError, GasAccountEmptyError): 'top-up'; else 'retry'. */
  blocked?: 'top-up' | 'retry';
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

/**
 * A sub-wallet's balance read in list() gives up after this long (the others don't wait on it beyond that), counted
 * from when the account route can carry it (RelayDeps.networkReady: the Nym tunnel connected, in Balanced and Maximum).
 */
const LIST_READ_TIMEOUT_MS = 60_000;
/** How long a read waits for the account route to open (the tunnel's connect and first answer) before it fails. */
const ROUTE_READY_TIMEOUT_MS = 180_000;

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
  /** A move back to the private balance landed: live/index.ts reads the private balance afresh from now on. */
  onPrivateChanged?: () => void;
  /** A fresh read of an account's USDC, WBNB and BNB, for the sponsor's choice of payer (live/sponsor.ts). */
  noteBalances?: (address: Address, b: Omit<AccountBalances, 'at'>) => void;
  /** An account's USDC, WBNB and BNB, cached 60 s (live/sponsor.ts). */
  sponsorBalances?: (address: Address, fresh?: boolean) => Promise<AccountBalances>;
  /** Plans the main account's network fee before a deposit's sheet (live/index.ts; absent in tests: no plan). */
  mainGas?: MainGas;
  /** Starts the main account's BNB and gas price read while the add-funds form is filled (the plan then needs none). */
  warmMainGas?: () => void;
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
  'list' | 'balancesOf' | 'create' | 'rename' | 'setApp' | 'fund' | 'returnFunds' | 'relayStatus' | 'transfers' | 'quoteFund' | 'fundMany' | 'returnMany' | 'quoteReturn' | 'privateHeld'
> & {
  acceptSmallCrowd: NonNullable<SubWalletsApi['acceptSmallCrowd']>;
  retryWithdrawals: NonNullable<SubWalletsApi['retryWithdrawals']>;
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

  type DepositBase = Pick<StoredTicket, 'direction' | 'subWallet' | 'asset' | 'amount' | 'recipient' | 'batch'>;

  /**
   * A deposit of `base.amount` from `from`, locked to `base.recipient` under a fresh voucher: the ticket (not recorded
   * yet) and the relay call with the encrypted amount and lock.
   */
  async function prepareDeposit(from: HDAccount, base: DepositBase, opts?: ActionOptions, reuse?: number): Promise<{ t: StoredTicket; call: BatchCall & { abi: typeof snapRelayAbi } }> {
    const relay = relayInfo(base.asset);
    // `reuse`: the voucher of a preparation of this same deposit that was dropped before anything was recorded or sent
    // (Max's re-quote encrypts the amounts again): its number isn't burnt, so a restore's voucher counter stays ahead.
    const voucher = reuse ?? (await tickets.nextVoucher());
    const lock = d.session().voucherSecret(voucher) ^ bindingOf(relay.address, base.recipient);
    opts?.onProgress?.({ step: 'encrypting', detail: 'Hiding the amount' });
    const { handles, inputProof } = await d.zama.encrypt(relay.address, from.address, [BigInt(base.amount), lock]);
    const t: StoredTicket = { ...base, id: `relay-${voucher}`, createdAt: Date.now(), relay: relay.address, voucher, depositor: from.address, lockHandle: handles[1]! };
    return { t, call: { address: relay.address, abi: snapRelayAbi, functionName: 'deposit', args: [handles[0]!, handles[1]!, inputProof] } };
  }

  /**
   * Sends a prepared deposit from the main account. The ticket is recorded just before sending and gets the hash as
   * soon as it is known, so relayStatus can finish the job if the answer is lost.
   */
  async function sendDeposit(from: HDAccount, prepared: { t: StoredTicket; call: BatchCall & { abi: typeof snapRelayAbi } }, fromBlock: bigint, opts?: ActionOptions): Promise<StoredTicket> {
    const t: StoredTicket = { ...prepared.t, fromBlock: fromBlock.toString() };
    const c = prepared.call as { address: Address; abi: typeof snapRelayAbi; functionName: string; args: readonly unknown[] };
    await ensureOperator(from, assetOf(t.asset).confidential, t.relay, opts);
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
      ({ hash } = await d.write(from, c, tracked, (h) => tickets.patch(t.id, { hash: h })));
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

  /**
   * Asks the deposit's sheet (unless asked ahead already), with what the transfer sets going and, from the main
   * account, the network fee's plan (`extra`: MainGas.plan).
   */
  async function askDeposit(from: HDAccount, asset: AssetSymbol, direction: RelayTicket['direction'], opts?: ActionOptions, extra?: Partial<Draft>, assets: readonly AssetSymbol[] = [asset]) {
    const relay = relayInfo(asset);
    const placeholder = { address: relay.address, abi: snapRelayAbi, functionName: 'deposit', args: [PLACEHOLDER_HANDLE, PLACEHOLDER_HANDLE, '0x'] };
    if (d.gate.isAhead(opts, from, placeholder)) return opts;
    const lines = { ...extra, later: relayLater(direction, { assets }) };
    return d.mainGas ? d.mainGas.ahead(from, placeholder, opts, lines) : d.gate.ahead(from, placeholder, opts, lines);
  }

  /**
   * The main account's network fee for `items`' deposits, planned before the sheet (each may need setOperator too):
   * nothing can pay throws here, before any sheet. Without a planner (tests), no plan.
   */
  async function planDeposits(items: readonly { asset: AssetSymbol; amount: bigint }[], opts: ActionOptions | undefined, title: string, own: PlannedSignature[]) {
    if (!d.mainGas) return { opts, extra: undefined, prepare: async (_o?: ActionOptions) => {} };
    const calls = items.flatMap(() => ['setOperator', 'relayDeposit'] as const);
    const spendUsdc = items.reduce((t, x) => t + (x.asset === 'USDC' ? x.amount : 0n), 0n);
    return d.mainGas.plan(calls, opts, { title, own, spendUsdc, nothing: 'Nothing was sent to the relay.' });
  }

  /** Deposits from the main account (fund): asked first, before the operator approval and the slow encryption. */
  async function deposit(from: HDAccount, base: DepositBase, opts?: ActionOptions): Promise<StoredTicket> {
    const amount = BigInt(base.amount);
    const g = await planDeposits([{ asset: base.asset, amount }], opts, `Add ${fmt(base.asset, amount)} ${base.asset}`, [
      { label: `Allow the ${base.asset} relay`, functionName: 'setOperator', contract: assetOf(base.asset).confidential, optional: true },
      { label: `Deposit ${base.asset} into the relay`, functionName: 'deposit', contract: relayInfo(base.asset).address },
    ]);
    const o = (await askDeposit(from, base.asset, base.direction, g.opts, g.extra)) ?? g.opts;
    await g.prepare(o);
    const prepared = await prepareDeposit(from, base, o);
    return sendDeposit(from, prepared, await d.publicClient.getBlockNumber(), o);
  }

  /**
   * Each relay's fee, gas allowance and first-payout minimum (public: they name nobody), kept 10 min; recipients a
   * relay has paid its gas allowance (that never changes back).
   */
  const termsKept = new Map<Address, { at: number; p: Promise<readonly [bigint, bigint, bigint]> }>();
  const gasPaid = new Set<string>();
  /**
   * The relay's fee and the least a transfer to `recipient` may move. The relays' one-time gas gift (gasAllowance BNB
   * on an account's first public payout of at least minGasPayout) is off: gasAllowance is 0 on every relay since
   * 2026-12-23 (accounts' network fees are sponsored), so `gift` is false, nothing about the recipient is read (one
   * account read fewer per quote), and the least is fee + 1. A relay that still has an allowance reads gasSent alone
   * (account route) and asks minGasPayout of a first payout, as before.
   */
  async function relayTerms(relay: Address, recipient: Address) {
    const r = getAddress(relay);
    let kept = termsKept.get(r);
    if (!kept || Date.now() - kept.at > TERMS_TTL_MS) {
      const p = Promise.all([
        d.publicClient.readContract({ address: r, abi: snapRelayAbi, functionName: 'relayFee' }),
        d.publicClient.readContract({ address: r, abi: snapRelayAbi, functionName: 'gasAllowance' }),
        d.publicClient.readContract({ address: r, abi: snapRelayAbi, functionName: 'minGasPayout' }),
      ] as const);
      kept = { at: Date.now(), p };
      termsKept.set(r, kept);
      p.catch(() => termsKept.delete(r));
    }
    const [fee, allowance, minGas] = await kept.p;
    const gift = allowance > 0n && minGas > 0n;
    if (!gift) return { fee, minGas, gift, hasGas: true, least: fee + 1n };
    const key = `${r}:${getAddress(recipient)}`;
    // Names the account: never in the same batch as the main account's reads (the account route).
    const hasGas = gasPaid.has(key) || (await d.soloClient.readContract({ address: r, abi: snapRelayAbi, functionName: 'gasSent', args: [recipient] }));
    if (hasGas) gasPaid.add(key);
    return { fee, minGas, gift, hasGas, least: fee + (hasGas ? 1n : minGas) };
  }

  /**
   * The main account's withdrawals one at a time (the page checks every line at once): its transactions share one nonce,
   * and a batch's confirmed top-up is then seen by its next withdrawal instead of both planning a top-up.
   */
  let mainQueue: Promise<unknown> = Promise.resolve();
  function oneAtATime<T>(job: () => Promise<T>): Promise<T> {
    const run = mainQueue.then(job, job);
    mainQueue = run.catch(() => undefined);
    return run;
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

  /**
   * Ticket `t`'s deposit among a relay's Deposited events: the first one by its depositor (in index order) that no other
   * ticket owns, so two lost deposits from the same address into one relay are matched in order. Picked out here, on
   * the device: the read itself named no address.
   */
  async function pickDeposit(t: StoredTicket, logs: Awaited<ReturnType<typeof depositedLogs>>) {
    const others = (await tickets.all()).filter((x) => x.id !== t.id && getAddress(x.relay) === getAddress(t.relay));
    const taken = new Set(others.map((x) => x.depositIndex).filter((x) => x !== undefined));
    return logs
      .filter((l) => getAddress(l.args.depositor!) === getAddress(t.depositor!) && !taken.has(l.args.index!.toString()))
      .sort((a, b) => (a.args.index! < b.args.index! ? -1 : 1))[0];
  }

  /** A search's outcome: the deposit, or nothing in blocks `from`..`to` (the head was `head`). Throws when it couldn't read. */
  type Search = { found: Partial<StoredTicket> } | { from: bigint; to: bigint; head: bigint };

  /** What to record for a deposit found among `logs` (all of the relay's, so a later deposit filling its bucket shows too). */
  function foundDeposit(t: StoredTicket, ev: NonNullable<Awaited<ReturnType<typeof pickDeposit>>>, logs: Awaited<ReturnType<typeof depositedLogs>>): Partial<StoredTicket> {
    const size = ticketRelay(t).bucketSize;
    const last = (ev.args.index! / size + 1n) * size - 1n;
    // The bucket filled inside the window: no count read (account route) is needed, and its random wait counts from now.
    const full = logs.some((l) => l.args.index! >= last);
    return {
      hash: t.hash ?? ev.transactionHash,
      depositIndex: ev.args.index!.toString(),
      depositBlock: ev.blockNumber.toString(),
      ...(full ? { bucketFull: true, ...(t.filledAt ? {} : { filledAt: Date.now() }) } : {}),
    };
  }

  /**
   * Ticket `t`'s deposit among every Deposited event of its relay in a window from the ticket's first block. Two paths:
   * - `public` (direct in Balanced): the relay's public data. Not filtered by depositor, so no read names an address,
   *   and the window starts on a LOG_CHUNK boundary, so it says which 3,000-block stretch, not which block.
   * - `account` (through Nym in Balanced and Maximum): the second path, for when the public reads fail. Its window is
   *   the ticket's own, so it picks out one of the user's deposits.
   * Either way each read goes to the next RPC when one answers "pruned history" or refuses logs (live/transport.ts).
   */
  async function searchWindow(t: StoredTicket, route: 'public' | 'account'): Promise<Search> {
    const first = BigInt(t.fromBlock!);
    const head = await d.publicClient.getBlockNumber();
    const to = first + SEARCH_BLOCKS < head ? first + SEARCH_BLOCKS : head;
    const from = route === 'public' ? (first / LOG_CHUNK) * LOG_CHUNK : first;
    const logs = await depositedLogs({ publicClient: route === 'public' ? d.publicClient : d.soloClient }, t.relay, from, to);
    const ev = await pickDeposit(t, logs);
    return ev ? { found: foundDeposit(t, ev, logs) } : { from, to, head };
  }

  /**
   * The logs near the send pruned everywhere: the relay's newest deposits read by handle (public, naming nobody; whole
   * ranges, never one index), looking for the lock handle the ticket recorded. Undefined when not among them.
   */
  async function handleSearch(t: StoredTicket): Promise<Partial<StoredTicket> | undefined> {
    const count = await d.publicClient.readContract({ address: t.relay, abi: snapRelayAbi, functionName: 'depositCount' });
    const want = t.lockHandle!.toLowerCase();
    const size = ticketRelay(t).bucketSize;
    const others = new Set((await tickets.all()).filter((x) => x.id !== t.id && getAddress(x.relay) === getAddress(t.relay)).map((x) => x.depositIndex));
    const floor = count > HANDLE_SCAN_MAX ? count - HANDLE_SCAN_MAX : 0n;
    for (let hi = count; hi > floor; ) {
      const lo = hi - HANDLE_SCAN_BATCH > floor ? hi - HANDLE_SCAN_BATCH : floor;
      const indices = Array.from({ length: Number(hi - lo) }, (_, i) => lo + BigInt(i));
      const got = (await d.publicClient.multicall({
        allowFailure: true,
        batchSize: 1 << 20,
        contracts: indices.map((i) => ({ address: t.relay, abi: snapRelayAbi, functionName: 'depositHandles', args: [i] }) as const),
      })) as { status: string; result?: readonly [Hex, Hex] }[];
      const k = got.findIndex((r, i) => r.status === 'success' && r.result?.[1]?.toLowerCase() === want && !others.has(indices[i]!.toString()));
      if (k >= 0) {
        const index = indices[k]!;
        const full = count >= (index / size + 1n) * size;
        return { depositIndex: index.toString(), ...(full ? { bucketFull: true, ...(t.filledAt ? {} : { filledAt: Date.now() }) } : {}) };
      }
      hi = lo;
    }
    return undefined;
  }

  /** When an unsure deposit can no longer land: its batch's deadline (plus a margin), else RECOVER_AFTER_MS after it was recorded. */
  const settleBy = (t: StoredTicket) => (t.deadline !== undefined ? t.deadline + SETTLE_MARGIN_MS : t.createdAt + RECOVER_AFTER_MS);

  /**
   * Whether a search that found nothing proves the deposit never landed: past settleBy, its window recent enough to
   * trust an empty answer, and reaching a block made after settleBy (its time read on the public route).
   */
  async function provesAbsent(t: StoredTicket, s: { from: bigint; to: bigint; head: bigint }): Promise<boolean> {
    const by = settleBy(t);
    if (Date.now() <= by || s.head - s.from > TRUSTED_LOG_DEPTH) return false;
    const block = await d.publicClient.getBlock({ blockNumber: s.to }).catch(() => null);
    return !!block && Number(block.timestamp) * 1000 > by;
  }

  /** When each unsure ticket was last looked for on the account route (this session). */
  const accountChecked = new Map<string, number>();

  /** Where an unsent deposit's funds stayed. */
  const stillThere = (t: StoredTicket) =>
    t.direction === 'to-sub-wallet' ? 'still in your private balance' : t.receive !== undefined ? 'still at the receive address' : 'still in the account';

  /**
   * Finishes a ticket whose deposit's answer was lost (recorded before sending): finds the deposit, or marks it failed
   * once it provably never landed. A main-account deposit's transaction first, by its hash (main route); then the relay's
   * public data (searchWindow 'public', or handleSearch when those logs are pruned); then the account route for an
   * account's deposit (its transaction by hash, and searchWindow 'account' only when the public data couldn't be read). Neither able to answer: 'checking' until settleBy, then 'unknown' (the funds are where they came from or
   * safe in the relay); it keeps looking on every check.
   * `force`: Retry asked (the account route's pacing is skipped).
   */
  async function recoverDeposit(t: StoredTicket, force = false): Promise<StoredTicket | RelayStatus> {
    // A deposit from the main account (Add funds) is its own transaction: the main route. One from an account (a move
    // back, a sweep) names that account: the account route, asked after the public data (through a dead Nym exit each
    // read can take minutes).
    const fromMain = !!t.depositor && getAddress(t.depositor) === main().address;
    const byHash = async (client: PublicClient): Promise<StoredTicket | RelayStatus | undefined> => {
      const receipt = await client.getTransactionReceipt({ hash: t.hash! }).catch(() => null);
      if (receipt) {
        const ev = receipt.status === 'success' ? depositIn(receipt.logs, t) : undefined;
        if (!ev) return fail(t, 'The deposit transaction failed, so nothing was moved');
        return tickets.patch(t.id, { depositIndex: ev.args.index.toString(), depositBlock: receipt.blockNumber.toString() });
      }
      const pending = await client.getTransaction({ hash: t.hash! }).then(() => true, () => false);
      return pending ? { state: 'depositing', detail: 'The deposit is waiting to be confirmed' } : undefined;
    };
    if (t.hash && fromMain) {
      const r = await byHash(d.publicClient);
      if (r) return r;
    }
    const searchable = !!(t.depositor && t.fromBlock);
    let absent = false;
    let logsRead = false;
    if (searchable) {
      try {
        const s = await searchWindow(t, 'public');
        if ('found' in s) return tickets.patch(t.id, s.found);
        // An empty answer from deep history may be a pruned range answered with nothing: not an answer then.
        logsRead = s.head - s.from <= TRUSTED_LOG_DEPTH;
        absent = await provesAbsent(t, s);
      } catch {
        // Pruned or refused on every RPC: the lock handle, then the account route.
      }
      if (!logsRead && t.lockHandle) {
        const found = await handleSearch(t).catch(() => undefined);
        if (found) return tickets.patch(t.id, found);
      }
    }
    // The account route, at most once a minute unless Retry asked: the transaction by its hash, and the same window only
    // when the public data couldn't be read (an empty public window already answered, and the account route's window
    // would only point at the user's deposit again).
    const due = force || Date.now() - (accountChecked.get(t.id) ?? 0) >= ACCOUNT_CHECK_MS;
    if (!absent && !fromMain && due && (t.hash || (searchable && !logsRead))) {
      accountChecked.set(t.id, Date.now());
      if (t.hash) {
        const r = await byHash(d.soloClient);
        if (r) return r;
      }
      if (searchable && !logsRead) {
        try {
          const s = await searchWindow(t, 'account');
          if ('found' in s) return tickets.patch(t.id, s.found);
          absent = await provesAbsent(t, s);
        } catch {
          // The account route couldn't answer either (a dead Nym exit): asked again on a later check.
        }
      }
    }
    // The voucher stays used: it is never handed out again, whatever happened.
    if (absent) return fail(t, `It never reached the relay, so nothing moved: the funds are ${stillThere(t)}`);
    // An old ticket with nothing to search by: as before, given up once it can no longer land.
    if (!searchable && Date.now() > settleBy(t)) return fail(t, 'The deposit never reached the chain, so nothing was moved');
    if (Date.now() > settleBy(t)) {
      return {
        state: 'depositing',
        unsure: 'unknown',
        detail: `Couldn't confirm whether it reached the relay yet: the funds are either ${stillThere(t)} or safe in the relay, locked to your wallet`,
      };
    }
    return { state: 'depositing', unsure: 'checking', detail: 'Checking whether it went through' };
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

  /**
   * Who made each deposit of bucket `bucket`: read outwards from this ticket's own deposit block. Filtered to the
   * user's bucket, so on the account route (the head block number is public).
   */
  async function bucketDepositors(t: StoredTicket, bucket: bigint, size: bigint) {
    const mine = BigInt(t.depositIndex!);
    const indices = Array.from({ length: Number(size) }, (_, i) => bucket * size + BigInt(i));
    const found = new Map<bigint, Address>();
    const head = await d.publicClient.getBlockNumber();
    const scan = async (a: bigint, b: bigint) => {
      const logs = await d.soloClient.getContractEvents({ address: t.relay, abi: snapRelayAbi, eventName: 'Deposited', args: { index: indices }, fromBlock: a, toBlock: b });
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
    // Inside an account's withdrawal, which picks out one relay at that moment: the account route.
    const [submitter, fee] = await Promise.all([
      d.soloClient.readContract({ ...relay, functionName: 'submitter' }),
      d.soloClient.readContract({ ...relay, functionName: 'relayFee' }),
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
    await d.gate.typedData(sub, typed, followUp(`Finish moving ${fmt(t.asset, BigInt(t.amount))} ${t.asset} to the account`, { label: 'Withdraw', kind: 'typed-data', functionName: 'Withdrawal', contract: t.relay }));
    const signature = await sub.signTypedData(typed);
    // Names the account (the withdrawal's recipient): the account route, through Nym in Balanced and Maximum.
    const res = await d.accountFetch(`${d.backendUrl}/relay/withdraw`, {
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
    // A withdrawal to the main account is the main account's own transaction (main route); one to an account names it.
    const client = t.direction === 'to-main' ? d.publicClient : d.soloClient;
    const receipt = await client.getTransactionReceipt({ hash }).catch(() => null);
    if (receipt) return confirmed(receipt, t);
    const known = await client.getTransaction({ hash }).then(() => true, () => false);
    if (known || Date.now() - (t.withdrawSentAt ?? 0) < WITHDRAW_GRACE_MS) return 'pending';
    return undefined;
  }

  const withdrawStep = (t: Pick<StoredTicket, 'relay'>, repeat = 1): PlannedSignature => ({ label: 'Withdraw', functionName: 'withdraw', contract: t.relay, ...(repeat > 1 ? { repeat } : {}) });
  const finishTitle = (t: StoredTicket) => `Finish moving ${fmt(t.asset, BigInt(t.amount))} ${t.asset} into your private balance`;

  /** The tickets of `t`'s batch still to be withdrawn to the main account (t included): one later withdrawal each. */
  async function openToMain(t: StoredTicket): Promise<StoredTicket[]> {
    const all = await tickets.all();
    const mine = all.filter((x) => (t.batch ? x.batch === t.batch : x.id === t.id) && x.direction === 'to-main' && !x.withdrawHash && !x.done && !x.error);
    return mine.length ? mine : [t];
  }

  /**
   * Claims the top-up a move back's sheet confirmed for its withdrawals, once for the whole batch (checked and set under
   * the record's lock, before anything is sent): false when another withdrawal of the batch already used it.
   */
  function topUpClaim(t: StoredTicket) {
    const ofBatch = (x: StoredTicket) => (t.batch ? x.batch === t.batch : x.id === t.id);
    return {
      async claim() {
        let ok = false;
        await d.records.update<StoredTicket[]>('relay', [], (l) => {
          if (l.some((x) => ofBatch(x) && x.gasTopUpAt !== undefined)) return l;
          ok = true;
          const at = Date.now();
          return l.map((x) => (ofBatch(x) ? { ...x, gasTopUpAt: at } : x));
        });
        return ok;
      },
      async release() {
        await d.records.update<StoredTicket[]>('relay', [], (l) => l.map((x) => (ofBatch(x) ? { ...x, gasTopUpAt: undefined } : x)));
      },
    };
  }

  /**
   * The main account takes a move back out of the relay. In the background (`opts` undefined): no sheet, only what the
   * move back's sheet confirmed (relayLater, and its LaterGas: the withdrawal, and the top-up or drip that pays it, via
   * MainGas.runLater). With `opts` (retryWithdrawals, after its own sheet): those options.
   */
  async function withdrawToMain(t: StoredTicket, opts?: ActionOptions) {
    const m = main();
    let o = opts;
    if (!o) {
      const open = await openToMain(t);
      o = d.mainGas
        ? await d.mainGas.runLater(t.laterGas, open.map(() => 'relayWithdraw' as const), {
            title: finishTitle(t),
            step: withdrawStep(t),
            ...topUpClaim(t),
            nothing: 'Nothing was withdrawn: the funds are safe in the relay.',
          })
        : // Confirmed when the transfer started (relayLater): only this one withdrawal goes ahead without a sheet.
          followUp(finishTitle(t), withdrawStep(t));
    }
    const { handles, inputProof } = await d.zama.encrypt(t.relay, m.address, [d.session().voucherSecret(t.voucher)]);
    const bucket = BigInt(t.depositIndex!) / ticketRelay(t).bucketSize;
    const { hash } = await d.write(
      m,
      { address: t.relay, abi: snapRelayAbi, functionName: 'withdraw', args: [bucket, handles[0], inputProof, false] },
      o,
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
    // The time limit starts once the account route is open, as each provider's own timeout does (live/transport.ts).
    // Started before it, a Nym tunnel that opens lazily for this very read (Balanced: Home's list goes out a moment
    // after the main balance, when the tunnel starts connecting) spent most of the minute connecting, so every account
    // came back "took too long" at once and showed "Unavailable".
    if (d.networkReady) await withTimeout(d.networkReady('account'), ROUTE_READY_TIMEOUT_MS, "The private connection for your accounts took too long to open");
    const raw = await withTimeout(readBalancesOnce(d.soloClient, address, tokens, multicall), LIST_READ_TIMEOUT_MS, "This account's balances took too long to read");
    const out = accountBalances(raw, assets, { USDC: 1 });
    // The sponsor picks who pays an account's next fee from this read for a minute (no read of its own).
    const usdc = raw[1 + assets.findIndex((a) => a.symbol === 'USDC')];
    const wbnb = raw[1 + assets.findIndex((a) => a.symbol === 'BNB')];
    if (raw[0] != null && usdc != null && wbnb != null) d.noteBalances?.(address, { native: raw[0], usdc, wbnb });
    return out;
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

  /** Account `index`'s record, or throws "No account n". Doesn't wait for a recovery scan. */
  async function recordOf(index: number): Promise<StoredSubWallet> {
    const r = (await d.records.load<StoredSubWallet[]>('subwallets', [])).find((x) => x.index === index);
    if (!r) throw new Error(`No account ${index}`);
    return r;
  }

  /** What's wrong with funding one item as is, in plain words (FundQuote.problem), or undefined. */
  function fundProblem(q: FundQuote, terms: Awaited<ReturnType<typeof relayTerms>> | undefined, spent: bigint): string | undefined {
    const { asset, amount } = q;
    const u = (x: bigint) => `${plainAmount(asset, x)} ${asset}`;
    if (!relayOf(asset)) return `${asset} can't move privately yet`;
    if (amount <= 0n) return 'Enter an amount above zero';
    if (terms && amount < terms.least) {
      // No gas gift: anything above the fee goes ("At least 1.00 USDC" would read as if 1 were enough).
      if (!(terms.gift && !terms.hasGas)) return `More than ${u(terms.fee)}: the relay takes a ${u(terms.fee)} fee`;
      return `At least ${u(terms.least)}: the relay takes a ${u(terms.fee)} fee, and an account's first payout from this relay must be at least ${u(terms.minGas)}`;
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
      const q: FundQuote = { asset, amount, fee, receive, least: t?.least ?? 0n, bringsGas: !!t && t.gift && !t.hasGas && receive >= t.minGas, available, at: Date.now() };
      const problem = fundProblem(q, t, total);
      return problem ? { ...q, problem } : q;
    });
  }

  /** What a move back reads, in ONE request naming the account alone. */
  interface ReturnState {
    native: bigint;
    usdc: bigint;
    wbnb: bigint;
    /** Per item: its public token held, its allowance to the confidential token, whether the relay is its operator, its confidential balance handle. */
    items: { held: bigint; allowance: bigint; operator: boolean; handle: Hex }[];
  }
  async function readReturnState(sub: HDAccount, items: readonly ReturnItem[]): Promise<ReturnState> {
    const per = items.flatMap((x) => {
      const a = assetOf(x.asset);
      const relay = relayInfo(x.asset).address;
      return [
        { address: a.underlying, abi: erc20Abi, functionName: 'balanceOf', args: [sub.address] },
        { address: a.underlying, abi: erc20Abi, functionName: 'allowance', args: [sub.address, a.confidential] },
        { address: a.confidential, abi: operatorAbi, functionName: 'isOperator', args: [sub.address, relay] },
        { address: a.confidential, abi: operatorAbi, functionName: 'confidentialBalanceOf', args: [sub.address] },
      ];
    });
    const multicallAddress = (d.soloClient.chain?.contracts?.multicall3?.address as Address | undefined) ?? MULTICALL3;
    const [base, rest] = await Promise.all([
      readBalancesOnce(d.soloClient, sub.address, [undefined, getAddress(ASSETS.USDC!.underlying), getAddress(ASSETS.BNB!.underlying)], multicallAddress),
      per.length
        ? d.soloClient.multicall({ allowFailure: true, batchSize: 1 << 20, multicallAddress, contracts: per as never })
        : Promise.resolve([] as { status: string; result?: unknown }[]),
    ]);
    const r = rest as { status: string; result?: unknown }[];
    const ok = <T>(i: number, fallback: T): T => (r[i]?.status === 'success' ? (r[i]!.result as T) : fallback);
    if (base[0] === null || base[0] === undefined) throw new Error("Couldn't read this account's balances. Try again.");
    const state: ReturnState = {
      native: base[0], usdc: base[1] ?? 0n, wbnb: base[2] ?? 0n,
      items: items.map((_, i) => ({ held: ok<bigint>(i * 4, 0n), allowance: ok<bigint>(i * 4 + 1, 0n), operator: ok<boolean>(i * 4 + 2, false), handle: ok<Hex>(i * 4 + 3, ZERO_HANDLE) })),
    };
    d.noteBalances?.(sub.address, { native: state.native, usdc: state.usdc, wbnb: state.wbnb });
    return state;
  }

  /**
   * A move back's state from the account's last list read (at most 60 s old), for asking the sheet before any read:
   * allowances and operators count as not given yet (the exact read after the sheet drops what isn't needed).
   */
  function cachedReturnState(index: number, items: readonly ReturnItem[]): ReturnState | undefined {
    if (items.some((x) => x.private)) return undefined;
    let owner: Address;
    try {
      owner = main().address;
    } catch {
      return undefined;
    }
    const kept = lastRead.get(`${owner}:${index}`);
    if (!kept || Date.now() - kept.at > 60_000) return undefined;
    const raw = (asset: AssetSymbol) => {
      const r = (kept.balances.find((b) => b.asset === asset)?.amount ?? 0n) * wrapRate(asset);
      // An account's BNB is native + WBNB: the public token is the WBNB part.
      return asset === 'BNB' ? (r > kept.gas ? r - kept.gas : 0n) : r;
    };
    return { native: kept.gas, usdc: raw('USDC'), wbnb: raw('BNB'), items: items.map((x) => ({ held: raw(x.asset), allowance: 0n, operator: false, handle: ZERO_HANDLE })) };
  }

  /**
   * How much of each item moves (confidential units): Max is everything (BNB: native too), whole wrap units; when
   * the account pays its own fee in BNB, `keepWei` of its BNB stays (sized from the fee: 1.2× it); `leave` keeps that
   * much of one token (raw units) for a fee paid in it. `privateAmounts`: the decrypted confidential balances of
   * private items.
   */
  function returnAmounts(items: readonly ReturnItem[], st: ReturnState, privateAmounts: (bigint | undefined)[], o: { keepWei?: bigint; nativeToo: boolean; leave?: { asset: AssetSymbol; raw: bigint } }) {
    return items.map((item, i): { amount: bigint; problem?: string; wrapFromNative: bigint } => {
      const asset = item.asset;
      if (item.amount !== undefined && item.amount <= 0n) return { amount: 0n, wrapFromNative: 0n, problem: 'Enter an amount above zero' };
      if (item.private) {
        const held = privateAmounts[i] ?? 0n;
        if (held === 0n) return { amount: 0n, wrapFromNative: 0n, problem: `This account holds no private ${asset}` };
        const amount = item.amount ?? held;
        if (amount > held) return { amount: 0n, wrapFromNative: 0n, problem: `This account holds ${plainAmount(asset, held)} private ${asset}` };
        return { amount, wrapFromNative: 0n };
      }
      const rate = wrapRate(asset);
      const held = st.items[i]!.held;
      const bnb = asset === 'BNB' && o.nativeToo;
      const keep = o.keepWei ?? 0n;
      const spareNative = bnb ? (st.native > keep ? st.native - keep : 0n) : 0n;
      // A fee paid in this token at Max stays behind as the token itself (USDC, or WBNB for BNB), so it comes out
      // of what is held as the token, not out of native BNB: the wrap takes native BNB for the rest.
      const leaving = o.leave && o.leave.asset === asset && item.amount === undefined ? o.leave.raw : 0n;
      const usable = held > leaving ? held - leaving : 0n;
      const most = leaving > held ? usable + (spareNative > leaving - held ? spareNative - (leaving - held) : 0n) : usable + spareNative;
      // Wrapping takes whole confidential units: dust below one (an 18-decimal token) stays in the account.
      const want = item.amount === undefined ? (most / rate) * rate : item.amount * rate;
      if (want === 0n) {
        return { amount: 0n, wrapFromNative: 0n, problem: held === 0n && (!bnb || st.native === 0n) ? `This account holds no ${asset}` : `This account holds too little ${asset} to move` };
      }
      if (want > (item.amount === undefined ? most : held + spareNative)) {
        return { amount: 0n, wrapFromNative: 0n, problem: `This account holds ${plainAmount(asset, most / rate)} ${asset} it can move${bnb && keep > 0n ? ` (it keeps ${formatUnits(keep, 18)} BNB for network fees)` : ''}` };
      }
      return { amount: want / rate, wrapFromNative: want > usable ? want - usable : 0n };
    });
  }

  /** The calls one item makes, in order: [WBNB.deposit], [approve exact], wrap, [setOperator], relay.deposit. */
  function returnCalls(sub: HDAccount, item: ReturnItem, amount: bigint, wrapFromNative: bigint, st: ReturnState['items'][number], deposit: BatchCall): BatchCall[] {
    const a = assetOf(item.asset);
    const relay = relayInfo(item.asset).address;
    const raw = amount * wrapRate(item.asset);
    const until = Math.floor(Date.now() / 1000) + OPERATOR_SECONDS;
    const calls: BatchCall[] = [];
    if (!item.private) {
      if (wrapFromNative > 0n) calls.push({ address: a.underlying, abi: wbnbAbi, functionName: 'deposit', value: wrapFromNative });
      if (st.allowance < raw) calls.push({ address: a.underlying, abi: erc20Abi, functionName: 'approve', args: [a.confidential, raw] });
      calls.push({ address: a.confidential, abi: wrapAbi, functionName: 'wrap', args: [sub.address, raw] });
    }
    if (!st.operator) calls.push({ address: a.confidential, abi: confidentialAssetAbi, functionName: 'setOperator', args: [relay, until] });
    calls.push(deposit);
    return calls;
  }

  /** The relay deposit with stand-ins for its encrypted inputs (for the sheet, before they exist). */
  const placeholderDeposit = (asset: AssetSymbol): BatchCall => ({ address: relayInfo(asset).address, abi: snapRelayAbi, functionName: 'deposit', args: [PLACEHOLDER_HANDLE, PLACEHOLDER_HANDLE, '0x'] });

  /** What each item spends of the tokens a fee can be paid in (raw units), for the payer's choice. */
  function returnSpends(items: readonly ReturnItem[], amounts: { amount: bigint; wrapFromNative: bigint }[]): TokenSpend[] {
    return items.flatMap((x, i): TokenSpend[] => {
      if (x.private || (x.asset !== 'USDC' && x.asset !== 'BNB')) return [];
      const raw = amounts[i]!.amount * wrapRate(x.asset);
      // BNB: the WBNB.deposit call's value is counted as native spent; what the wrap takes beyond it is WBNB.
      return [{ token: getAddress(assetOf(x.asset).underlying), amount: raw - amounts[i]!.wrapFromNative }];
    });
  }

  /** Max moving all of its BNB back with nothing else to pay with: the account pays its own fee in BNB instead. */
  function keepsGasToPay(error: unknown, items: readonly ReturnItem[], nativeToo: boolean): boolean {
    return nativeToo && error instanceof Error && error.name === 'NoFeePayerError' && items.some((x) => x.asset === 'BNB' && x.amount === undefined && !x.private);
  }

  /** The placeholder calls of a move back with `amounts` (for estimates and quotes, before the encrypted inputs exist). */
  const plannedOf = (sub: HDAccount, items: readonly ReturnItem[], st: ReturnState, amounts: { amount: bigint; wrapFromNative: bigint }[]) =>
    items.flatMap((x, i) => returnCalls(sub, x, amounts[i]!.amount, amounts[i]!.wrapFromNative, st.items[i]!, placeholderDeposit(x.asset)));

  /** Whether a call is a relay deposit (it can't be simulated before its encrypted inputs exist). */
  const isRelayDeposit = (c: BatchCall) => 'functionName' in c && c.functionName === 'deposit' && !!relayAt(c.address);

  /**
   * The live sponsor quote of a move back (estimate: false): every call but the relay deposits, which can't be
   * simulated before their encrypted inputs exist and are quoted as ACCOUNT_RELAY_DEPOSIT_GAS each on top.
   */
  function quoteLiveOf(sub: HDAccount, items: readonly ReturnItem[], planned: BatchCall[], spends: TokenSpend[]): Promise<NetworkFee> | undefined {
    const quoteLive = d.sponsor?.quoteLive;
    if (!quoteLive) return undefined;
    const p = quoteLive(sub, planned.filter((c) => !isRelayDeposit(c)), { extraGas: ACCOUNT_RELAY_DEPOSIT_GAS * BigInt(items.length), spends, canLeave: true });
    p.catch(() => undefined);
    return p;
  }

  /**
   * The account's own BNB fee for moving `amounts` at Max when nothing else can pay: estimated with the calls' BNB left
   * out (the WBNB.deposit value zeroed), so the payer choice sees its BNB whole. Undefined unless the account itself
   * can pay that way.
   */
  async function selfPaidProbe(sub: HDAccount, items: readonly ReturnItem[], st: ReturnState, amounts: { amount: bigint; wrapFromNative: bigint }[]): Promise<NetworkFee | undefined> {
    if (!d.feeFor) return undefined;
    const planned = plannedOf(sub, items, st, amounts).map((c) => ('value' in c && c.value ? { ...c, value: 0n } : c));
    const f = await d.feeFor(sub, planned, { spends: returnSpends(items, amounts) }).catch(() => undefined);
    return f?.payer === 'account-bnb' ? f : undefined;
  }

  /** A token fee's MAX_LEAVE (1.2×), at least the fee plus one unit of `asset`, rounded up to whole wrap units. */
  function tightLeave(f: NetworkFee, asset: AssetSymbol): bigint {
    const rate = wrapRate(asset);
    let raw = ceilDiv(f.amount * MAX_LEAVE.num, MAX_LEAVE.den);
    if (raw < f.amount + rate) raw = f.amount + rate;
    return ceilDiv(raw, rate) * rate;
  }

  /**
   * What Max really moves once the fee `f` is known. A fee in a token moved at Max leaves `leave` of it behind: 1.2×
   * the fee (`tight`), or the fee's cap (the retry after a fee rose). A fee in the account's own BNB keeps 1.2× it when
   * its BNB moves at Max. `max`: the cap the batch signs, equal to what stays behind (undefined: nothing held back).
   */
  function settle(items: readonly ReturnItem[], st: ReturnState, privates: (bigint | undefined)[], first: ReturnType<typeof returnAmounts>, f: NetworkFee, o: { nativeToo: boolean; tight: boolean }) {
    if (f.payer === 'account-bnb') {
      if (!o.nativeToo || !items.some((x) => x.asset === 'BNB' && x.amount === undefined && !x.private)) return { amounts: first };
      const keepWei = ceilDiv(f.amount * MAX_LEAVE.num, MAX_LEAVE.den);
      return { amounts: returnAmounts(items, st, privates, { keepWei, nativeToo: o.nativeToo }), max: keepWei };
    }
    const feeAsset: AssetSymbol | undefined = f.payer === 'account' ? (f.token === 'WBNB' ? 'BNB' : 'USDC') : undefined;
    if (!feeAsset || !items.some((x) => x.asset === feeAsset && x.amount === undefined && !x.private)) return { amounts: first };
    const feeHeld = feeAsset === 'USDC' ? st.usdc : st.wbnb;
    const underlying = getAddress(assetOf(feeAsset).underlying);
    const feeSpent = returnSpends(items, first).filter((x) => x.token !== 'native' && getAddress(x.token) === underlying).reduce((t, x) => t + x.amount, 0n);
    const raw = o.tight ? tightLeave(f, feeAsset) : ceilDiv(f.max, wrapRate(feeAsset)) * wrapRate(feeAsset);
    if (feeHeld - feeSpent >= raw) return { amounts: first };
    const leave = { asset: feeAsset, raw };
    return { amounts: returnAmounts(items, st, privates, { nativeToo: o.nativeToo, leave }), leave, max: raw < f.max ? raw : f.max };
  }

  /**
   * Max's fee left behind, from a quote of the real batch (encrypted deposits included, so the sponsor simulates all of
   * it): that fee + 2% (REQUOTE_MARGIN), in whole wrap units, with the amounts it leaves. Undefined when the quote
   * can't be had in time, names another payer, or wouldn't leave less than `leave` already does.
   */
  async function requoteLeave(
    sub: HDAccount,
    items: readonly ReturnItem[],
    st: ReturnState,
    privates: (bigint | undefined)[],
    prepared: { call: BatchCall }[],
    amounts: ReturnType<typeof returnAmounts>,
    f: NetworkFee,
    leave: { asset: AssetSymbol; raw: bigint },
    nativeToo = true,
  ) {
    const quoteLive = d.sponsor?.quoteLive;
    if (!quoteLive || f.payer !== 'account') return undefined;
    const calls = items.flatMap((x, i) => returnCalls(sub, x, amounts[i]!.amount, amounts[i]!.wrapFromNative, st.items[i]!, prepared[i]!.call));
    const q = await withTimeout(quoteLive(sub, calls, { spends: returnSpends(items, amounts), canLeave: true }), QUOTE_LIVE_WAIT_MS, 'slow quote');
    if (q.payer !== f.payer || q.token !== f.token) return undefined;
    const rate = wrapRate(leave.asset);
    let raw = ceilDiv(q.amount * REQUOTE_MARGIN.num, REQUOTE_MARGIN.den);
    if (raw <= q.amount) raw = q.amount + 1n;
    raw = ceilDiv(raw, rate) * rate;
    if (raw >= leave.raw) return undefined;
    const next = { asset: leave.asset, raw };
    return { leave: next, amounts: returnAmounts(items, st, privates, { nativeToo, leave: next }) };
  }

  /** A fee in short words: "0.24 USDC", "0.0003 BNB", "$0.02". */
  function feeShort(f: NetworkFee): string {
    const n = (x: bigint, decimals: number) => Number(formatUnits(x, decimals)).toLocaleString('en-US', { maximumSignificantDigits: 2 });
    if (f.payer === 'gas-account') return `$${(Number(f.amount) / 1e6).toFixed(2)}`;
    if (f.payer === 'account' && f.token !== 'WBNB') return `${n(f.amount, 6)} USDC`;
    return `${n(f.amount, 18)} BNB`;
  }

  /**
   * Item `i` holds something but too little to move once the fee is held back: "{Name} holds {x} {asset}, about what
   * moving it costs (network fee about {f})". Undefined when it holds nothing (that problem stays as it is).
   */
  function dustText(name: string, items: readonly ReturnItem[], st: ReturnState, privates: (bigint | undefined)[], f: NetworkFee, i: number): string | undefined {
    const x = items[i]!;
    const rate = wrapRate(x.asset);
    const held = x.private ? (privates[i] ?? 0n) : (st.items[i]!.held + (x.asset === 'BNB' ? st.native : 0n)) / rate;
    const any = x.private ? held > 0n : st.items[i]!.held > 0n || (x.asset === 'BNB' && st.native > 0n);
    if (!any) return undefined;
    const shown = held > 0n ? plainAmount(x.asset, held) : `less than ${plainAmount(x.asset, 1n)}`;
    return `${name} holds ${shown} ${x.asset}, about what moving it costs (network fee about ${feeShort(f)})`;
  }

  /** Each item's problem after the fee, with the dust wording where the item holds something. */
  const withDust = (name: string, items: readonly ReturnItem[], st: ReturnState, privates: (bigint | undefined)[], f: NetworkFee, amounts: ReturnType<typeof returnAmounts>) =>
    amounts.map((a, i) => (a.problem && /too little|it can move/.test(a.problem) ? { ...a, problem: dustText(name, items, st, privates, f, i) ?? a.problem } : a));

  /** The decrypted confidential balances of private items (the account reads its own), one decryption for all. */
  async function privateAmountsOf(sub: HDAccount, items: readonly ReturnItem[], st: ReturnState): Promise<(bigint | undefined)[]> {
    const want = items.map((x, i) => (x.private && st.items[i]!.handle !== ZERO_HANDLE ? i : -1)).filter((i) => i >= 0);
    if (want.length === 0) return items.map((x) => (x.private ? 0n : undefined));
    const got = await d.zama.decryptMany(sub, want.map((i) => ({ contract: assetOf(items[i]!.asset).confidential, handle: st.items[i]!.handle })));
    return items.map((x, i) => (x.private ? (want.includes(i) ? got[want.indexOf(i)]! : 0n) : undefined));
  }

  /**
   * Moves items from account `index` into their relays, locked to the main account, as ONE sponsored batch (one
   * sheet, one transaction, all or nothing). `nativeToo` false (the legacy returnFunds) moves only WBNB for BNB.
   *
   * Max moves everything the fee doesn't need: the sheet opens on the estimate and switches to the sponsor's live
   * quote (networkFeeLater); a fee paid in a token moved at Max then leaves only the real batch's quote + 2% behind
   * (quoted again once encrypted, requoteLeave; 1.2× the live quote without it; it was the fee's 2× cap: 0.37 USDC
   * left for a 0.23 fee), and the batch signs a maxFee equal to what stays. If the fee rose past that before sending,
   * nothing was sent: the tickets go and it is redone once leaving the cap.
   *
   * The same sheet lists the main account's later withdrawals (MainGas.later): their fee, who pays it, and a gas
   * top-up first when the gas account is short. What it confirmed is stored with each ticket (laterGas) for the
   * background withdrawal (withdrawToMain).
   */
  async function returnBatch(index: number, items: readonly ReturnItem[], opts: MultiOptions | undefined, extra: { nativeToo: boolean }): Promise<MultiResult> {
    const r = await recordOf(index);
    if (!items.length) throw new Error('Add at least one token');
    for (const x of items) relayInfo(x.asset);
    if (!d.sendCalls || !d.feeFor) throw new Error('Sponsored sending is not set up');
    const sendCalls = d.sendCalls;
    const sub = d.session().subWallet(index);
    const batch = newBatch();
    const { onItemProgress, ...rest } = opts ?? {};
    const o: ActionOptions = {
      ...rest,
      intent: opts?.intent ?? defaultReturnIntent(r.label, items),
      onProgress: (p) => {
        rest.onProgress?.(p);
        items.forEach((_, i) => onItemProgress?.(i, p));
      },
    };
    // The main account's later withdrawals (one per token), planned meanwhile for the same sheet: their fee, who pays
    // it, and a top-up of the gas account first when it is short. What the sheet confirms is stored with the tickets.
    const laterGas = d.mainGas ? d.mainGas.later(items.map(() => 'relayWithdraw' as const)).catch(() => undefined) : Promise.resolve(undefined);
    // 1. The sheet first: from this account's balances read in the last minute when there is one (no read before the
    //    sheet), else one read naming the account alone (it also feeds the sponsor's choice of payer).
    const cached = cachedReturnState(index, items);
    let st = cached ?? (await readReturnState(sub, items));
    const privates = await privateAmountsOf(sub, items, st);
    let first = returnAmounts(items, st, privates, { nativeToo: extra.nativeToo });
    const problem = first.find((x) => x.problem)?.problem;
    if (problem) throw new Error(problem);
    // 2. The one sheet, with the fee estimated from cached terms (NoFeePayerError here: nothing asked or sent).
    const feeFor = d.feeFor;
    const estimate = (amounts: typeof first) => {
      const planned = plannedOf(sub, items, st, amounts);
      return feeFor(sub, planned, { spends: returnSpends(items, amounts), canLeave: true }).then((fee) => ({ planned, fee }));
    };
    const { planned, fee } = await estimate(first).catch(async (error: unknown) => {
      // All of its BNB and nothing else to pay with: it sends this itself, paying in BNB and keeping 1.2× the fee.
      if (!keepsGasToPay(error, items, extra.nativeToo)) throw error;
      const self = await selfPaidProbe(sub, items, st, first);
      if (!self) throw error;
      const kept = withDust(r.label, items, st, privates, self, returnAmounts(items, st, privates, { keepWei: ceilDiv(self.amount * MAX_LEAVE.num, MAX_LEAVE.den), nativeToo: extra.nativeToo }));
      const left = kept.find((x) => x.problem)?.problem;
      if (left) throw new Error(left);
      first = kept;
      return { planned: plannedOf(sub, items, st, first), fee: self };
    });
    // The live quote, started before the sheet: the sheet switches from the estimate to it, and Max holds back only
    // 1.2× of it. A self-paid fee has no sponsor quote.
    const live = fee.payer === 'account-bnb' ? undefined : quoteLiveOf(sub, items, planned, returnSpends(items, first));
    const lg = await laterGas;
    await d.gate.batch(sub, planned, o, { networkFee: fee, ...(live ? { networkFeeLater: live.catch(() => undefined) } : {}), later: [...relayLater('to-main', { gasSaid: !!lg?.lines.length }), ...(lg?.lines ?? [])] });
    if (cached) {
      // Now the exact state: allowances and operators already given are dropped from the batch.
      st = await readReturnState(sub, items);
      first = returnAmounts(items, st, privates, { nativeToo: extra.nativeToo });
      const changed = first.find((x) => x.problem)?.problem;
      if (changed) throw new Error(changed);
    }
    // 3. The fee the sheet ended on: the live quote when it answered, else the estimate.
    const f = (live ? await live.catch(() => undefined) : undefined) ?? fee;

    /** Steps 4 and 5 with the amounts for the payer: `tight` leaves 1.2× a token fee, else its cap. */
    const attempt = async (tight: boolean): Promise<MultiResult> => {
      const s = settle(items, st, privates, first, f, { nativeToo: extra.nativeToo, tight });
      let amounts = withDust(r.label, items, st, privates, f, s.amounts);
      const late = amounts.find((x) => x.problem)?.problem;
      if (late) throw new Error(late);
      let leave = 'leave' in s ? s.leave : undefined;
      let max = s.max;
      // 4. One voucher per token, every amount encrypted at once, every ticket recorded before sending.
      const encryptAll = (list: typeof amounts, vouchers?: number[]) =>
        Promise.all(items.map((x, i) => prepareDeposit(sub, { direction: 'to-main', subWallet: index, asset: x.asset, amount: list[i]!.amount.toString(), recipient: main().address, batch }, o, vouchers?.[i])));
      let prepared = await encryptAll(amounts);
      // Max with the fee in a token it moves: the real batch (its deposits can be simulated now) is quoted once more and
      // only that fee (+2%) stays behind, re-encrypted for the new amounts under the same vouchers. The live run left
      // 0.37 USDC (0.60 held for a 0.23 fee); 1.2x the earlier quote still left ~0.05.
      if (tight && leave) {
        const tighter = await requoteLeave(sub, items, st, privates, prepared, amounts, f, leave, extra.nativeToo).catch(() => undefined);
        const next = tighter && withDust(r.label, items, st, privates, f, tighter.amounts);
        if (tighter && next && !next.some((x) => x.problem)) {
          leave = tighter.leave;
          max = tighter.leave.raw;
          amounts = next;
          // The same vouchers: the first encryption was never recorded or sent.
          prepared = await encryptAll(amounts, prepared.map((x) => x.t.voucher));
        }
      }
      const confirmedFee: NetworkFee = max !== undefined ? { ...f, max } : f;
      const fromBlock = (await d.publicClient.getBlockNumber()).toString();
      const recorded = prepared.map((x) => ({ ...x.t, fromBlock, ...(lg?.confirmed ? { laterGas: lg.confirmed } : {}) }));
      for (const t of recorded) await tickets.add(t);
      const groups = items.map((x, i) => returnCalls(sub, x, amounts[i]!.amount, amounts[i]!.wrapFromNative, st.items[i]!, prepared[i]!.call));
      const calls = groups.flat();
      const done = new Set<string>();
      /** A transaction sent whose receipt hasn't been read yet (a split batch sends one per chunk). */
      let pendingHash: Hex | undefined;
      /**
       * The items (groups) of the transaction going out now, and of every one tried so far. A batch split in several
       * transactions says so before each one (onChunk); without that, every item counts as in the one transaction.
       */
      let current: Set<number> | undefined;
      const tried = new Set<number>();
      const inFlight = (i: number) => !current || current.has(i);
      /** Transfers whose ticket carries a signed batch's deadline (onSigned). */
      const dated = new Set<string>();
      // A token fee held back to what stays: a quote above it throws FeeRoseError before anything is signed or sent
      // (live/sponsor.ts) instead of asking again for more than the account keeps.
      const sendOpts: SendCallsOptions = {
        ...o,
        confirmedFee,
        ...(leave ? { tightFee: true } : {}),
        groups: groups.map((g) => g.length),
        spends: returnSpends(items, amounts),
        onChunk: async (list) => {
          current = new Set(list);
          for (const i of list) tried.add(i);
          // A transaction about to go: only a signed sponsored batch has a deadline (onSigned sets it). One the account
          // sends itself (the fallback, even after a sponsored try) has none, so an earlier try's deadline goes.
          for (const i of list) {
            const id = recorded[i]?.id;
            if (id && dated.delete(id)) await tickets.patch(id, { deadline: undefined });
          }
        },
        onSigned: async (deadline) => {
          // After this the batch can't run: an unsure deposit not found by then (plus a margin) never landed.
          for (const [i, t] of recorded.entries()) {
            if (done.has(t.id) || !inFlight(i)) continue;
            dated.add(t.id);
            await tickets.patch(t.id, { deadline: Number(deadline) * 1000 });
          }
        },
        onSent: async (hash) => {
          pendingHash = hash;
          // Only the transfers this transaction carries: a later chunk's never went out with it.
          for (const [i, t] of recorded.entries()) if (!done.has(t.id) && inFlight(i)) await tickets.patch(t.id, { hash });
        },
        onReceipt: async (receipt) => {
          pendingHash = undefined;
          // Every deposit in this transaction: by relay and depositor, in order (the same token twice: one each).
          const seen = new Map<string, number>();
          for (const t of recorded) {
            if (done.has(t.id)) continue;
            const key = getAddress(t.relay);
            const k = seen.get(key) ?? 0;
            const ev = parseEventLogs({ abi: snapRelayAbi, eventName: 'Deposited', logs: receipt.logs }).filter(
              (l) => getAddress(l.address) === key && getAddress(l.args.depositor) === getAddress(sub.address),
            )[k];
            if (!ev) continue;
            seen.set(key, k + 1);
            done.add(t.id);
            await tickets.patch(t.id, { hash: receipt.transactionHash, depositIndex: ev.args.index.toString(), depositBlock: receipt.blockNumber.toString() });
          }
        },
      };
      try {
        await sendCalls(sub, calls, sendOpts);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const reverted = /^The transaction failed/.test(message) || (error as { reverted?: boolean }).reverted === true;
        if ((pendingHash || isUnsure(error)) && !reverted) {
          // Maybe sent, its answer lost: every transfer of a transaction that went out (or may have) is kept as under
          // way. relayStatus finds each deposit through the logs (by depositor, from fromBlock), or marks it failed once
          // it never reached the chain. A split batch's later transactions were never tried: those transfers go now.
          const never = recorded.flatMap((t, i) => (!done.has(t.id) && current && !tried.has(i) ? [i] : []));
          for (const i of never) await tickets.remove(recorded[i]!.id);
          const all = await tickets.all();
          const kept = recorded.filter((_, i) => !never.includes(i));
          return {
            batch,
            tickets: kept.map((t) => toTicket(all.find((x) => x.id === t.id) ?? { ...t, ...(pendingHash ? { hash: pendingHash } : {}) })),
            failed: never.map((i) => ({ i, asset: items[i]!.asset, error: "Not sent: the transaction before it couldn't be confirmed yet. Check your activity, then try this one again." })),
          };
        }
        // Not sent, or it reverted (atomic: nothing moved): those tickets go.
        for (const t of recorded) if (!done.has(t.id)) await tickets.remove(t.id);
        if (done.size === 0) throw error;
        // A batch split in several transactions: the first ones went through.
        const all = await tickets.all();
        return {
          batch,
          tickets: recorded.filter((t) => done.has(t.id)).map((t) => toTicket(all.find((x) => x.id === t.id) ?? t)),
          failed: items.flatMap((x, i) => (done.has(recorded[i]!.id) ? [] : [{ i, asset: x.asset, error: message.split('\n')[0]! }])),
        };
      }
      o.onProgress?.({ step: 'waiting-relay', detail: 'Waiting for the batch to fill and a random delay' });
      const all = await tickets.all();
      return { batch, tickets: recorded.map((t) => toTicket(all.find((x) => x.id === t.id) ?? t)), failed: [] };
    };

    try {
      return await attempt(true);
    } catch (error) {
      if (!isFeeRose(error)) throw error;
    }
    // 5. The fee rose past what stays before anything was sent (its tickets are gone): once more, leaving the cap.
    try {
      return await attempt(false);
    } catch (error) {
      if (isFeeRose(error)) throw new Error('The network fee rose while sending: nothing was sent. Try again.');
      throw error;
    }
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
      // Only the next index has to be known unused (read on its own), not the whole recovery scan behind a restore.
      await d.ready({ until: 'subindex' });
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
      if (!found) throw new Error(`No account ${index}`);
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
      if (!found) throw new Error(`No account ${index}`);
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
    quoteFund: (index, items) => {
      // The form is being filled: the main account's BNB and the gas price are read now, so its sheet needs no read.
      d.warmMainGas?.();
      return quoteFund(index, items);
    },
    async fundMany(index, items, opts) {
      const r = await recordOf(index);
      if (!items.length) throw new Error('Add at least one token');
      // The form's own quotes when they are for these items and fresh: no second read of the relays and the balance.
      const given = opts?.quotes;
      const fresh =
        given &&
        given.length === items.length &&
        given.every((q, i) => q.asset === items[i]!.asset && q.amount === items[i]!.amount && Date.now() - (q.at ?? 0) <= 60_000);
      const quotes = fresh ? given : await quoteFund(index, items);
      const problem = firstProblem(quotes);
      if (problem) throw new Error(problem);
      // A deposit above the private balance would move zero: without a balance read, nothing goes.
      if (quotes.some((q) => q.available === null)) throw new Error("Couldn't read your private balance. Try again.");
      const batch = newBatch();
      const recipient = d.session().subWallet(index).address;
      const { quotes: _q, ...rest } = opts ?? {};
      const intent = opts?.intent ?? defaultFundIntent(r.label, items);
      const m = main();
      // The network fee is planned before the sheet (nothing can pay: refused here, nothing asked or sent), and its
      // steps (a gas top-up first, an advance) join the same sheet.
      const g = await planDeposits(items, { ...rest, intent }, intent.title, intent.steps ?? fundManySteps(items));
      // The one sheet first (the first deposit's, asked ahead); the others find their planned slot in the same intent.
      const o = (await askDeposit(m, items[0]!.asset, 'to-sub-wallet', g.opts, g.extra, items.map((x) => x.asset))) ?? g.opts ?? { ...rest, intent };
      // A top-up first, when planned: every row shows its progress; a failure rejects with nothing sent to the relay.
      await g.prepare({
        ...o,
        onProgress: (p) => {
          o.onProgress?.(p);
          items.forEach((_x, i) => rest.onItemProgress?.(i, p));
        },
      });
      // Every amount encrypted at once, then the deposits one after the other (the main account's nonce).
      const prepared = await Promise.all(
        items.map((item) => prepareDeposit(m, { direction: 'to-sub-wallet', subWallet: index, asset: item.asset, amount: item.amount.toString(), recipient, batch }, o)),
      );
      const fromBlock = await d.publicClient.getBlockNumber();
      return runMany(items, batch, o as MultiOptions, async (_item, i, io) => {
        const t = await sendDeposit(m, prepared[i]!, fromBlock, io);
        io.onProgress?.({ step: 'waiting-relay', detail: 'Waiting for the batch to fill and a random delay' });
        return toTicket(t);
      });
    },
    async returnMany(index, items, opts) {
      return returnBatch(index, items, opts, { nativeToo: true });
    },
    async quoteReturn(index, items) {
      const r = await recordOf(index);
      if (!items.length) return { items: [], networkFee: null };
      for (const x of items) relayInfo(x.asset);
      const sub = d.session().subWallet(index);
      const st = await readReturnState(sub, items);
      const privates = await privateAmountsOf(sub, items, st);
      const first = returnAmounts(items, st, privates, { nativeToo: true });
      const out = (a: typeof first) => items.map((x, i) => ({ asset: x.asset, amount: a[i]!.amount, ...(a[i]!.problem ? { problem: a[i]!.problem } : {}) }));
      if (first.some((x) => x.problem) || !d.feeFor) return { items: out(first), networkFee: null };
      const feeFor = d.feeFor;
      const planned = plannedOf(sub, items, st, first);
      const estimate = await feeFor(sub, planned, { spends: returnSpends(items, first), canLeave: true })
        .catch(async (error: unknown) => {
          // All of its BNB and nothing else to pay with: it pays this itself in BNB (as returnMany).
          if (!keepsGasToPay(error, items, true)) throw error;
          const self = await selfPaidProbe(sub, items, st, first);
          if (!self) throw error;
          return self;
        })
        .catch(() => null);
      if (!estimate) return { items: out(first), networkFee: null };
      // The sponsor's live quote, when it answers within QUOTE_LIVE_WAIT_MS: Max then holds back 1.2× it (else 1.2×
      // the estimate), as returnMany will.
      const live = estimate.payer === 'account-bnb' ? undefined : quoteLiveOf(sub, items, planned, returnSpends(items, first));
      const fee = (live ? await withTimeout(live, QUOTE_LIVE_WAIT_MS, 'slow quote').catch(() => undefined) : undefined) ?? estimate;
      const s = settle(items, st, privates, first, fee, { nativeToo: true, tight: true });
      return { items: out(withDust(r.label, items, st, privates, fee, s.amounts)), networkFee: fee };
    },
    async privateHeld(index) {
      await recordOf(index);
      const sub = d.session().subWallet(index);
      const assets = Object.values(ASSETS);
      // One request naming the account alone: every confidential balance handle; zero handles need no decryption.
      const handles = (await d.soloClient.multicall({
        allowFailure: true,
        batchSize: 1 << 20,
        contracts: assets.map((a) => ({ address: a.confidential, abi: operatorAbi, functionName: 'confidentialBalanceOf', args: [sub.address] }) as const),
      })) as { status: string; result?: Hex }[];
      const held = assets.map((a, i) => ({ a, h: handles[i]?.status === 'success' ? handles[i]!.result! : ZERO_HANDLE })).filter((x) => x.h !== ZERO_HANDLE);
      if (held.length === 0) return [];
      // Decrypted with the account's own key: it reads its own balances.
      const amounts = await d.zama.decryptMany(sub, held.map((x) => ({ contract: x.a.confidential, handle: x.h })));
      return held.map((x, i): Balance => ({ asset: x.a.symbol, amount: amounts[i]!, usd: null })).filter((b) => b.amount > 0n);
    },
    async fund(index, asset, amount, opts) {
      if (!(await subWalletRecords()).some((r) => r.index === index)) throw new Error(`No account ${index}`);
      const relay = relayInfo(asset);
      const a = assetOf(asset);
      const m = main();
      const recipient = d.session().subWallet(index).address;
      // Checked before anything is sent: the payout is the amount less the relay fee (and, on a relay that still has a
      // gas allowance, an account's first payout must reach minGasPayout). A deposit above the balance would move zero.
      const [{ fee, minGas, gift, hasGas, least }, handle] = await Promise.all([
        relayTerms(relay.address, recipient),
        d.publicClient.readContract({ address: a.confidential, abi: confidentialAssetAbi, functionName: 'confidentialBalanceOf', args: [m.address] }) as Promise<Hex>,
      ]);
      if (amount < least) {
        throw new Error(
          gift && !hasGas
            ? `Send at least ${fmt(asset, least)} ${asset}: the relay takes a ${fmt(asset, fee)} ${asset} fee, and an account's first payout from this relay must be at least ${fmt(asset, minGas)} ${asset}`
            : `Send more than ${fmt(asset, fee)} ${asset}: the relay takes a ${fmt(asset, fee)} ${asset} fee`,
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
      const r = await returnBatch(index, [{ asset }], opts, { nativeToo: false });
      return r.tickets[0]!;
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
    async retryWithdrawals(list, opts) {
      const all = await tickets.all();
      const held = list.map((x) => all.find((t) => t.id === x.id)).filter((t): t is StoredTicket => !!t);
      // Only withdrawals to the main account can need a fee planned here; the rest are just checked again now.
      const toMain = held.filter((t) => t.direction === 'to-main' && !t.done && !t.error && !t.withdrawHash && t.depositIndex !== undefined);
      let o: ActionOptions | undefined;
      if (toMain.length && d.mainGas) {
        const first = toMain[0]!;
        const title = toMain.length === 1 ? finishTitle(first) : `Finish moving ${toMain.length} transfers into your private balance`;
        // The user asked: planned like any main-account action, in its own sheet (a top-up first when the gas account is
        // short). Nothing can pay: refused here, before any sheet; nothing is sent and the funds stay in the relay.
        const own = toMain.map((t) => withdrawStep(t));
        const intent = opts?.intent ?? { title, steps: own, rows: [{ label: 'To', value: 'Your private balance' }], private: ['The amounts: your main account takes them out of the relay encrypted'] };
        const g = await d.mainGas.plan(toMain.map(() => 'relayWithdraw' as const), { ...opts, intent }, { title, own, nothing: 'Nothing was withdrawn: the funds are safe in the relay.' });
        const placeholder = { address: first.relay, abi: snapRelayAbi, functionName: 'withdraw', args: [0n, PLACEHOLDER_HANDLE, '0x', false] };
        o = (await d.mainGas.ahead(main(), placeholder, g.opts, g.extra)) ?? g.opts;
        await g.prepare(o);
      }
      const out: RelayStatus[] = [];
      for (const x of list) {
        while (statusInFlight.has(x.id)) await statusInFlight.get(x.id)!.catch(() => undefined);
        const t = toMain.find((y) => y.id === x.id);
        const p = relayStatus(x, true, t ? o : undefined).finally(() => statusInFlight.delete(x.id));
        statusInFlight.set(x.id, p);
        out.push(await p);
      }
      return out;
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

  /**
   * When bucket `bucket` filled: the block time of its last deposit (index (bucket+1)*size-1), read from this ticket's
   * deposit block forward. The reads name only the relay, but they pick out the user's bucket: the account route.
   * Undefined when not found in reach.
   */
  async function fillTime(t: StoredTicket, bucket: bigint, size: bigint): Promise<number | undefined> {
    const last = (bucket + 1n) * size - 1n;
    const head = await d.publicClient.getBlockNumber();
    let from = t.depositBlock !== undefined ? BigInt(t.depositBlock) : head > LOG_CHUNK ? head - LOG_CHUNK : 0n;
    for (let i = 0; i < MAX_FILL_CHUNKS && from <= head; i++) {
      const to = from + LOG_CHUNK - 1n < head ? from + LOG_CHUNK - 1n : head;
      const logs = await d.soloClient.getContractEvents({ address: t.relay, abi: snapRelayAbi, eventName: 'Deposited', args: { index: last }, fromBlock: from, toBlock: to });
      const hit = logs[0];
      if (hit) {
        const block = await d.soloClient.getBlock({ blockNumber: hit.blockNumber });
        return Number(block.timestamp) * 1000;
      }
      from = to + 1n;
    }
    return undefined;
  }

  /** A held withdrawal's status: why, in plain words, that the funds are safe, and what the user can do. */
  function blockedStatus(t: StoredTicket): RelayStatus {
    const reason = t.withdrawError ?? "The withdrawal couldn't be sent";
    return { state: 'withdrawing', detail: `Not withdrawn yet: ${reason}`, blocked: { reason, action: t.blocked ?? 'retry' } };
  }

  /**
   * `force`: retryWithdrawals asked (the held-for-gas wait is skipped). `withOpts`: send the withdrawal with these options
   * (its own sheet was confirmed) instead of what the move back's sheet confirmed.
   */
  async function relayStatus(ticket: RelayTicket, force = false, withOpts?: ActionOptions): Promise<RelayStatus> {
    const status = await relayStatusOf(ticket, force, withOpts);
    // The transactions known so far, for the UI's explorer links (the deposit's may be found after the ticket was made).
    const t = (await tickets.all()).find((x) => x.id === ticket.id);
    const hash = t?.hash ?? ticket.hash;
    const withdrawHash = t?.withdrawHash ?? t?.withdrawSent;
    // A BNB payout's unwrap in the account ('failed' and 'skipped' are not transactions).
    const nativeHash = t?.nativeHash && t.nativeHash !== 'failed' && t.nativeHash !== 'skipped' ? t.nativeHash : undefined;
    return { ...status, ...(hash ? { hash } : {}), ...(withdrawHash ? { withdrawHash } : {}), ...(nativeHash ? { nativeHash } : {}) };
  }

  async function relayStatusOf(ticket: RelayTicket, force: boolean, withOpts?: ActionOptions): Promise<RelayStatus> {
    let t = (await tickets.all()).find((x) => x.id === ticket.id);
    if (!t) throw new Error('Unknown transfer');
    if (t.done) return { state: 'done' };
    if (t.error) return { state: 'failed', detail: t.error };
    if (t.depositIndex === undefined) {
      const r = await recoverDeposit(t, force);
      if ('state' in r) return r;
      t = r;
    }
    const relay = { address: t.relay, abi: snapRelayAbi } as const;
    const size = ticketRelay(t).bucketSize;
    const bucket = BigInt(t.depositIndex!) / size;

    // Held for the network fee (its bucket was full and its wait over when it was tried): asked again on its own only
    // every GAS_RETRY_MS, with no read meanwhile (a top-up made elsewhere then lets it go on), or at once by
    // retryWithdrawals.
    if (!t.withdrawHash && t.blocked === 'top-up' && !force && Date.now() - (t.withdrawFailedAt ?? 0) < GAS_RETRY_MS) return blockedStatus(t);
    if (!t.withdrawHash) {
      // Polled for one of the user's tickets: the account route (the count alone names nobody, but its timing does). A
      // bucket seen full stays full: no read then (a deposit settled from public data may already have seen it fill).
      if (!t.bucketFull) {
        const count = await d.soloClient.readContract({ ...relay, functionName: 'depositCount' });
        if (count < (bucket + 1n) * size) {
          return { state: 'waiting-bucket', bucketFill: { have: Number(count - bucket * size), need: Number(size) } } satisfies RelayStatus;
        }
        t = await tickets.patch(t.id, { bucketFull: true });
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
      if (!t.readyAt) {
        // The random wait counts from when the bucket filled (its last deposit's block), not from this check.
        const filledAt = t.filledAt ?? (await fillTime(t, bucket, size).catch(() => undefined)) ?? Date.now();
        t = await tickets.patch(t.id, { filledAt, readyAt: filledAt + delay.min + Math.random() * (delay.max - delay.min) });
      }
      if (Date.now() < t.readyAt!) return { state: 'waiting-delay', readyAt: t.readyAt };
      try {
        // A withdrawal already sent is followed up first: a second one would only move zero.
        const earlier = t.withdrawSent ? await earlierWithdrawal(t) : undefined;
        if (earlier === 'pending') return { state: 'withdrawing', detail: 'The withdrawal is waiting to be confirmed' };
        const due = t;
        const res = earlier ?? (t.direction === 'to-sub-wallet' ? await withdrawToSubWallet(t) : await oneAtATime(() => withdrawToMain(due, withOpts)));
        t = await tickets.patch(t.id, { ...res, withdrawFails: undefined, withdrawError: undefined, withdrawFailedAt: undefined, blocked: undefined });
      } catch (error) {
        // Not fatal: the next status call tries again. The network fee, or a few failures in a row, say why in plain
        // words with what the user can do (RelayStatus.blocked), never just "slower than usual".
        if (withOpts && error instanceof Error && error.name === 'UserRejectedError') throw error;
        const text = plainFailure(error);
        const gasFailure = isGasFailure(error);
        t = await tickets.patch(t.id, {
          withdrawFails: (t.withdrawFails ?? 0) + 1,
          withdrawError: text,
          withdrawFailedAt: Date.now(),
          blocked: gasFailure ? 'top-up' : (t.withdrawFails ?? 0) + 1 >= BLOCKED_AFTER ? 'retry' : undefined,
        });
        if (t.blocked) return blockedStatus(t);
        return { state: 'withdrawing', detail: `Not withdrawn yet, trying again on the next check: ${text}` };
      }
      if (t.direction === 'to-main') {
        await tickets.patch(t.id, { done: true });
        d.onPrivateChanged?.();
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
    return t.nativeHash === 'failed' || t.nativeHash === 'skipped' ? { state: 'done', detail: 'Arrived as WBNB' } : { state: 'done' };
  }

  /**
   * Turns what a BNB payout brought (at most its WBNB) into BNB with WBNB.withdraw, as a sponsored batch. Confirmed
   * with the transfer (relayLater): no sheet. The fee is the account's USDC when it holds enough, else it comes out of
   * the arriving WBNB (withdraw(payout - maxFee)). With no payer at all it stays WBNB ('skipped'; it still counts as
   * BNB everywhere). The hash is recorded once sent, so a reload never sends it twice.
   */
  async function toNative(t: StoredTicket) {
    const sub = d.session().subWallet(t.subWallet!);
    const wbnb = getAddress(assetOf('BNB').underlying);
    const [held, fee] = await Promise.all([
      // Read now, not from a cache: it must see the payout that just arrived.
      d.sponsorBalances ? d.sponsorBalances(sub.address, true).then((b) => b.wbnb) : d.soloClient.readContract({ address: wbnb, abi: erc20Abi, functionName: 'balanceOf', args: [sub.address] }),
      d.publicClient.readContract({ address: t.relay, abi: snapRelayAbi, functionName: 'relayFee' }).catch(() => 0n),
    ]);
    const amount = BigInt(t.amount);
    const payout = (amount > (fee as bigint) ? amount - (fee as bigint) : 0n) * wrapRate('BNB');
    const wei = held < payout ? held : payout;
    if (wei === 0n) {
      await tickets.patch(t.id, { nativeHash: 'skipped' });
      return;
    }
    const withdraw = (x: bigint): BatchCall => ({ address: wbnb, abi: wbnbAbi, functionName: 'withdraw', args: [x] });
    const opts = followUp(`Turn the ${fundingAmountText('BNB', wei / wrapRate('BNB'))} WBNB that arrived into BNB`, { label: 'Unwrap', functionName: 'withdraw', contract: wbnb });
    if (!d.sendCalls) {
      await d.write(sub, withdraw(wei) as never, opts, (h) => tickets.patch(t.id, { nativeHash: h }));
      return;
    }
    try {
      await d.sendCalls(sub, [withdraw(wei)], {
        ...opts,
        spends: [{ token: wbnb, amount: wei }],
        // No sheet asks now: the gas account (which tells the server whose account this is) never pays for it.
        noGasAccount: true,
        // Paid in WBNB: the fee's cap stays behind as WBNB, the rest becomes BNB.
        leaveFee: (f) => (f.payer === 'account' && f.token === 'WBNB' && wei > f.max ? [withdraw(wei - f.max)] : [withdraw(wei)]),
        onSent: (h) => tickets.patch(t.id, { nativeHash: h }),
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'NoFeePayerError') {
        await tickets.patch(t.id, { nativeHash: 'skipped' });
        return;
      }
      throw error;
    }
  }
}
