import {
  createWalletClient,
  encodeFunctionData,
  getAddress,
  hashTypedData,
  isAddressEqual,
  parseEventLogs,
  parseGwei,
  zeroAddress,
  type HDAccount,
  type TransactionReceipt,
} from 'viem';
import { bscTestnet } from 'viem/chains';

import type { Address, BatchResult, FeePlan, Hex, NetworkFee, PaidFee, SignIntent, SponsorInfo } from '../api.ts';
import { NoFeePayerError, noFeePayerText } from '../api.ts';
import { ASSETS, CHAIN_ID } from '../chain.ts';
import type { Draft } from '../confirm.ts';
import { dripNonce, GAS_DOMAIN } from '../gas.ts';
import { snapSubAccountAbi } from '../generated/abis.ts';
import {
  authorizationNote,
  selfAuthorizationNote,
  BATCH_TYPES,
  batchDomain,
  batchGas,
  BUNDLED_SUB_ACCOUNT,
  encodeCall,
  feeFor,
  GAS_SPONSOR_TYPES,
  gasAccountNote,
  networkFee,
  planText,
  PREVIOUS_SUB_ACCOUNTS,
  splitGroups,
  valueOf,
  type BatchCall,
  type EncodedCall,
} from '../sponsor.ts';
import type { LiveModuleDeps, SendCalls, SendCallsOptions, TokenSpend } from './deps.ts';
import { offerGasPrice } from './gasPrice.ts';
import { readBalancesOnce } from './quickList.ts';

/**
 * Sponsored sending for accounts, live (EIP-7702; pure parts in ../sponsor.ts). Every transaction an account sends goes
 * through sendCalls: the action's calls go out as ONE SnapSubAccount.executeSigned batch that the SNAP! backend sends
 * and pays the BNB for (POST /sponsor/execute), so an account never needs BNB. Who pays the backend back, in order:
 * the account's own USDC, then its own WBNB (the backend can't link it to the main account); then the account's own
 * BNB, as one self-sent transaction calling execute(calls) (still unlinked); last the gas account (a GasSponsor
 * signature by the main key, so the server learns whose account it is) when "Cover network fees automatically" is on.
 * Every read naming the account goes alone (soloClient, the account route), and so do POST /sponsor/quote and
 * /sponsor/execute (accountFetch: through Nym in Balanced and Maximum); GET /sponsor/info names nobody (publicFetch).
 *
 * Errors whose outcome isn't known (an answer lost after the batch may have gone out) carry `unsure: true`
 * (isUnsure): callers keep what they recorded for it (relay tickets) instead of saying nothing was sent.
 */

const USDC = getAddress(ASSETS.USDC!.underlying);
const WBNB = getAddress(ASSETS.BNB!.underlying);
/** GET /sponsor/info is kept this long; a failed read only this long. */
const INFO_TTL_MS = 60_000;
const INFO_FAIL_TTL_MS = 15_000;
/** Balances read this recently pick the payer without another read. */
const BALANCE_TTL_MS = 60_000;
/** How long a signed batch stays valid, in seconds: also bounds the wait after a lost answer (the backend asks 30 s at least). */
const DEADLINE_S = 300;
/** Lost answer: how often to look whether the batch ran anyway. */
const POLL_MS = 3_000;
/** How far back to look for the ExecutedSigned event of a batch whose answer was lost. */
const LOG_BLOCKS = 300n;
/** BNB testnet nodes refuse a tip below 0.1 gwei. */
const MIN_TIP = parseGwei('0.2');
const AUTH_GAS = 25_000n;
/** A typical action (an approval and a swap), for an account card's fee plan and a Max's reserve. */
const TYPICAL_GAS = batchGas(
  [
    { address: USDC, data: '0x095ea7b3' },
    { address: WBNB, data: '0x' },
  ],
  true,
) + 110_000n;

const wbnbAbi = [{ type: 'function', name: 'withdraw', stateMutability: 'nonpayable', inputs: [{ name: 'wad', type: 'uint256' }], outputs: [] }] as const;

/** One account's balances in raw units: USDC (6 decimals), WBNB and native BNB (wei). */
export interface AccountBalances {
  usdc: bigint;
  wbnb: bigint;
  native: bigint;
  at: number;
}

export interface SponsorDeps extends Pick<LiveModuleDeps, 'publicClient' | 'soloClient' | 'soloTransport' | 'session' | 'backendUrl' | 'fetch' | 'gate'> {
  /** Route 'public': GET /sponsor/info. */
  publicFetch: typeof fetch;
  /**
   * Route 'account': POST /sponsor/quote and /sponsor/execute (they name the account). Required, with no fallback to
   * `fetch` (route main, direct in Balanced): a missing account fetch must not send an account's request direct.
   */
  accountFetch: typeof fetch;
  /**
   * The gas account's credit when gasBalance() doesn't know it yet (live/gas.ts balanceNow: POST /gas/account, capped
   * at 4 s), for an account card's fee line; undefined when it couldn't be read.
   */
  gasBalanceRead?(): Promise<bigint | undefined>;
  /** SnapConfig.autoGas right now. */
  autoGas(): boolean;
  /** The gas account's last known balance in micro-USD (live/gas.ts); undefined when not read yet (counted as maybe enough). */
  gasBalance?(): bigint | undefined;
  /** The gas account's balance the server answered after charging a batch. */
  onGasBalance?(balance: bigint): void;
  /** Whether the SNAP! gas station is on, as last read (GET /gas/info); undefined when not read yet (counted as maybe). */
  gasStationNow?(): boolean | undefined;
  /** The same, read when not known (cached): for an account card's fee plan. */
  gasStation?(): Promise<boolean | undefined>;
  /** The account's name for the sheet ("Trading"). */
  labelOf(account: { address: Address }): Promise<string>;
  now?(): number;
  sleep?(ms: number): Promise<void>;
  /** Lost-answer polling interval (tests pass a short one). */
  pollMs?: number;
}

/** An error the backend answered, with its status and body. */
export class SponsorHttpError extends Error {
  readonly status: number;
  readonly body: Record<string, unknown>;
  constructor(status: number, body: Record<string, unknown>) {
    super(typeof body.error === 'string' ? body.error : `The SNAP! server answered ${status}`);
    this.name = 'SponsorHttpError';
    this.status = status;
    this.body = body;
  }
}

/**
 * SendCallsOptions with `tightFee` (relay.ts, a move back at Max): the confirmed fee's max is all of that token the
 * batch leaves behind, so a quote above it, or one only another payer could pay, can't be asked again: sendCalls
 * throws this before anything is signed or sent, and the caller redoes it leaving more.
 */
export class FeeRoseError extends Error {
  constructor(message = 'The network fee rose above what this account keeps for it. Nothing was sent.') {
    super(message);
    this.name = 'FeeRoseError';
  }
}
export const isFeeRose = (e: unknown): boolean => e instanceof Error && e.name === 'FeeRoseError';
/** Whether the options ask a tight fee (see FeeRoseError). */
const tightFee = (opts: SendCallsOptions): boolean => opts.tightFee === true;

/** An error after which the batch may or may not have gone out (an answer lost): never "Nothing was sent". */
export const unsure = <E extends Error>(e: E): E & { unsure: true } => Object.assign(e, { unsure: true as const });
export const isUnsure = (e: unknown): boolean => !!e && typeof e === 'object' && (e as { unsure?: unknown }).unsure === true;

/**
 * Whether a failed send may still have reached the node: the request or its answer was lost (a timeout, a mixnet
 * drop), as opposed to the node refusing it (an RPC error with a code).
 */
function lostInTransit(error: unknown): boolean {
  let e: unknown = error;
  for (let depth = 0; e && depth < 8; depth++) {
    const x = e as { name?: string; code?: unknown; message?: string; cause?: unknown };
    if (typeof x.code === 'number' && x.code !== -1) return false;
    if (x.name === 'HttpRequestError' || x.name === 'TimeoutError' || x.name === 'AbortError' || (x.name === 'TypeError' && /fetch/i.test(x.message ?? ''))) return true;
    e = x.cause;
  }
  return /timed? ?out|fetch failed|network|socket|ECONN|EPIPE/i.test(error instanceof Error ? error.message : String(error));
}

/** After a lost answer: how long past a batch's deadline to keep looking (the node may be a few blocks behind). */
const LOST_MARGIN_S = 30n;
/** ...and past that, how long reads may keep failing before saying the outcome is unknown. */
const LOST_GIVE_UP_S = 90n;

/** POST /sponsor/quote, read. */
export interface Quote {
  gas: bigint;
  needsAuthorization: boolean;
  authorizationNonce: number | null;
  fees: { symbol: 'USDC' | 'WBNB'; token: Address; fee: bigint; suggestedMaxFee: bigint }[];
  gasAccountCost: bigint;
  suggestedMaxCost: bigint;
}

/** Who pays, chosen. Amounts as NetworkFee's. */
interface Choice {
  payer: NetworkFee['payer'];
  token?: 'USDC' | 'WBNB';
  amount: bigint;
  max: bigint;
  /** The calls must be rebuilt to leave `max` of the token (SendCallsOptions.leaveFee). */
  leave?: boolean;
}

const json = (v: unknown) => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x));
const big = (v: unknown): bigint | null => {
  if (typeof v === 'bigint') return v;
  if ((typeof v === 'number' && Number.isSafeInteger(v)) || (typeof v === 'string' && /^\d+$/.test(v))) return BigInt(v);
  return null;
};
const randomNonce = () => {
  const b = new Uint32Array(2);
  globalThis.crypto.getRandomValues(b);
  return (BigInt(b[0]!) << 32n) | BigInt(b[1]!);
};

/** Reads GET /sponsor/info's body; null when off or when it names other code than this app bundles. */
export function parseSponsorInfo(body: unknown): SponsorInfo | null {
  const b = (body ?? {}) as Record<string, unknown>;
  if (b.enabled !== true || typeof b.code !== 'string' || typeof b.sponsor !== 'string') return null;
  let code: Address;
  let sponsor: Address;
  try {
    code = getAddress(b.code);
    sponsor = getAddress(b.sponsor);
  } catch {
    return null;
  }
  // Only the code bundled with the app is ever authorized: a server naming other code counts as off.
  if (code !== BUNDLED_SUB_ACCOUNT) return null;
  if (sponsor === zeroAddress) return null;
  const tokens = Array.isArray(b.feeTokens) ? (b.feeTokens as Record<string, unknown>[]) : [];
  const feeTokens = tokens
    .filter((t) => t.symbol === 'USDC' || t.symbol === 'WBNB')
    .map((t) => ({ symbol: t.symbol as 'USDC' | 'WBNB', address: getAddress(String(t.address)), decimals: Number(t.decimals), perMillionGas: big(t.perMillionGas) }))
    .filter((t) => t.address === (t.symbol === 'USDC' ? USDC : WBNB));
  return {
    enabled: true,
    sponsor,
    code,
    maxGas: big(b.maxGas) ?? 3_000_000n,
    maxCalls: Number(b.maxCalls) || 16,
    feeBps: Number(b.feeBps) || 0,
    gasPriceWei: big(b.gasPriceWei),
    feeTokens,
    gasAccountPerMillionGas: big(b.gasAccountPerMillionGas),
  };
}

/** Reads POST /sponsor/quote's body. */
export function parseQuote(body: Record<string, unknown>): Quote {
  const fees = (Array.isArray(body.fees) ? (body.fees as Record<string, unknown>[]) : [])
    .filter((f) => f.symbol === 'USDC' || f.symbol === 'WBNB')
    .map((f) => ({ symbol: f.symbol as 'USDC' | 'WBNB', token: getAddress(String(f.token)), fee: big(f.fee) ?? 0n, suggestedMaxFee: big(f.suggestedMaxFee) ?? 0n }));
  return {
    gas: big(body.gas) ?? 0n,
    needsAuthorization: body.needsAuthorization === true,
    authorizationNonce: typeof body.authorizationNonce === 'number' ? body.authorizationNonce : null,
    fees,
    gasAccountCost: big(body.gasAccountCost) ?? 0n,
    suggestedMaxCost: big(body.suggestedMaxCost) ?? 0n,
  };
}

/** What each token the calls spend comes to: USDC, WBNB, native BNB (the calls' value included). */
function spent(calls: readonly BatchCall[], spends: readonly TokenSpend[] = [], nativeIn = 0n) {
  let usdc = 0n;
  let wbnb = 0n;
  // Native BNB: what the calls send, or what the action says it spends if more (adapters often list the calls'
  // value as a 'native' spend too: counted once).
  let nativeSpends = 0n;
  for (const s of spends) {
    if (s.token === 'native') nativeSpends += s.amount;
    else if (getAddress(s.token) === USDC) usdc += s.amount;
    else if (getAddress(s.token) === WBNB) wbnb += s.amount;
  }
  const value = valueOwn(calls, nativeIn);
  return { usdc, wbnb, native: nativeSpends > value ? nativeSpends : value };
}

/** The BNB the calls send out of the account's own BNB: their value, less what earlier calls deliver (nativeIn). */
const valueOwn = (calls: readonly BatchCall[], nativeIn = 0n) => {
  const v = valueOf(calls);
  return v > nativeIn ? v - nativeIn : 0n;
};

/** The indexes of the groups (sizes `groups`, in order) that the calls at `indexes` belong to. */
export function groupsOf(groups: readonly number[], indexes: readonly number[]): number[] {
  const out: number[] = [];
  let start = 0;
  groups.forEach((size, g) => {
    const end = start + size;
    if (indexes.some((j) => j >= start && j < end)) out.push(g);
    start = end;
  });
  return out;
}

/** Several chunks' quotes as one, for the sheet: gas and every fee added up. */
export function sumQuotes(list: readonly Quote[]): Quote {
  const first = list[0]!;
  const fees = first.fees.map((f) => {
    const all = list.map((q) => q.fees.find((x) => x.symbol === f.symbol));
    return all.every(Boolean)
      ? { ...f, fee: all.reduce((t, x) => t + x!.fee, 0n), suggestedMaxFee: all.reduce((t, x) => t + x!.suggestedMaxFee, 0n) }
      : undefined;
  }).filter((f): f is Quote['fees'][number] => !!f);
  return {
    gas: list.reduce((t, q) => t + q.gas, 0n),
    needsAuthorization: first.needsAuthorization,
    authorizationNonce: first.authorizationNonce,
    fees,
    gasAccountCost: list.reduce((t, q) => t + q.gasAccountCost, 0n),
    suggestedMaxCost: list.reduce((t, q) => t + q.suggestedMaxCost, 0n),
  };
}

/** One chunk's quote scaled to the whole batch by the estimated gas (`whole` over `part`), when the others' quotes failed. */
export function scaleQuote(q: Quote, whole: bigint, part: bigint): Quote {
  if (part <= 0n || whole <= part) return q;
  const x = (v: bigint) => (v * whole + part - 1n) / part;
  return {
    ...q,
    gas: x(q.gas),
    fees: q.fees.map((f) => ({ ...f, fee: x(f.fee), suggestedMaxFee: x(f.suggestedMaxFee) })),
    gasAccountCost: x(q.gasAccountCost),
    suggestedMaxCost: x(q.suggestedMaxCost),
  };
}

/** The fee terms for `gas`, from the cached info (estimate) or a quote. */
interface Terms {
  usdc?: { fee: bigint; max: bigint };
  wbnb?: { fee: bigint; max: bigint };
  gasAccount?: { fee: bigint; max: bigint };
  /** Self-paid: wei. */
  bnb: { fee: bigint; max: bigint };
}

function termsFromInfo(info: SponsorInfo | null, gas: bigint, gasPrice: bigint): Terms {
  const of = (symbol: 'USDC' | 'WBNB') => {
    const per = info?.feeTokens.find((t) => t.symbol === symbol)?.perMillionGas;
    if (per === null || per === undefined) return undefined;
    const fee = feeFor(per, gas);
    return { fee, max: fee * 2n };
  };
  const gasPer = info?.gasAccountPerMillionGas;
  const bnb = gas * gasPrice;
  return {
    usdc: info ? of('USDC') : undefined,
    wbnb: info ? of('WBNB') : undefined,
    gasAccount: info && gasPer !== null && gasPer !== undefined ? { fee: feeFor(gasPer, gas), max: feeFor(gasPer, gas) * 2n } : undefined,
    bnb: { fee: bnb, max: bnb * 2n },
  };
}

function termsFromQuote(q: Quote, gasPrice: bigint): Terms {
  const of = (symbol: 'USDC' | 'WBNB') => {
    const f = q.fees.find((x) => x.symbol === symbol);
    return f ? { fee: f.fee, max: f.suggestedMaxFee > f.fee ? f.suggestedMaxFee : f.fee * 2n } : undefined;
  };
  const bnb = q.gas * gasPrice;
  return {
    usdc: of('USDC'),
    wbnb: of('WBNB'),
    gasAccount: { fee: q.gasAccountCost, max: q.suggestedMaxCost > q.gasAccountCost ? q.suggestedMaxCost : q.gasAccountCost * 2n },
    bnb: { fee: bnb, max: bnb * 2n },
  };
}

/**
 * The payer, first that fits: the account's USDC, its WBNB (both after what the calls spend), the token the action
 * moves at Max when it can leave the fee behind (leaveFee), the account's own BNB (self-paid), and last the gas
 * account (autoGas; an unknown balance counts as maybe), the only payer that links the account to the main account.
 * Undefined when no one can pay.
 */
export function choosePayer(
  terms: Terms,
  bal: Pick<AccountBalances, 'usdc' | 'wbnb' | 'native'>,
  use: { usdc: bigint; wbnb: bigint; native: bigint },
  o: { sponsored: boolean; canLeave: boolean; autoGas: boolean; gasBalance?: bigint },
): Choice | undefined {
  const left = { usdc: bal.usdc - use.usdc, wbnb: bal.wbnb - use.wbnb, native: bal.native - use.native };
  if (o.sponsored) {
    if (terms.usdc && left.usdc >= terms.usdc.max) return { payer: 'account', token: 'USDC', amount: terms.usdc.fee, max: terms.usdc.max };
    if (terms.wbnb && left.wbnb >= terms.wbnb.max) return { payer: 'account', token: 'WBNB', amount: terms.wbnb.fee, max: terms.wbnb.max };
    if (o.canLeave) {
      if (terms.usdc && use.usdc > 0n && bal.usdc >= terms.usdc.max) return { payer: 'account', token: 'USDC', amount: terms.usdc.fee, max: terms.usdc.max, leave: true };
      if (terms.wbnb && use.wbnb > 0n && bal.wbnb >= terms.wbnb.max) return { payer: 'account', token: 'WBNB', amount: terms.wbnb.fee, max: terms.wbnb.max, leave: true };
    }
  }
  // The account's own BNB comes before the gas account: paying for itself keeps it unlinked from the main account
  // (the gas account tells the SNAP! server whose account it is).
  if (left.native >= terms.bnb.max) return { payer: 'account-bnb', amount: terms.bnb.fee, max: terms.bnb.max };
  if (o.sponsored && o.autoGas && terms.gasAccount && (o.gasBalance === undefined || o.gasBalance >= terms.gasAccount.max)) {
    return { payer: 'gas-account', amount: terms.gasAccount.fee, max: terms.gasAccount.max };
  }
  return undefined;
}

/** The value of a payer's fee in USD, for the sheet. */
function usdOf(c: Choice, info: SponsorInfo | null): number | null {
  if (c.payer === 'gas-account' || (c.payer === 'account' && c.token === 'USDC')) return Number(c.amount) / 1e6;
  // BNB in USD from the two tokens' prices per gas (the backend quotes both at the same BNB price).
  const u = info?.feeTokens.find((t) => t.symbol === 'USDC')?.perMillionGas;
  const w = info?.feeTokens.find((t) => t.symbol === 'WBNB')?.perMillionGas;
  if (!u || !w) return null;
  return (Number(c.amount) / 1e18) * ((Number(u) / 1e6) / (Number(w) / 1e18));
}

export interface LiveSponsor {
  info(): Promise<SponsorInfo | null>;
  /** The last info read (sync): undefined before the first answer. */
  infoNow(): SponsorInfo | null | undefined;
  sendCalls: SendCalls;
  feeFor(account: HDAccount, calls: BatchCall[], opts?: { spends?: TokenSpend[]; canLeave?: boolean }): Promise<NetworkFee>;
  /**
   * A live sponsor quote (estimate: false) for `calls` plus `extraGas` (calls that can't be simulated yet, such as a
   * relay deposit before its encrypted inputs exist, scaled in by gas). `max` is the backend's suggested cap. A
   * self-paid fee has no sponsor quote: the estimate comes back. Throws NoFeePayerError when no one can pay.
   */
  quoteLive(account: HDAccount, calls: BatchCall[], opts?: { extraGas?: bigint; spends?: TokenSpend[]; canLeave?: boolean }): Promise<NetworkFee>;
  plan(index: number): Promise<FeePlan>;
  /** True when the account's fees need none of its BNB (sponsorship on; before the first answer, assumed on). */
  gasless(): boolean;
  feeReserve(account: HDAccount, token: Address | 'native'): Promise<bigint>;
  /** A fresh read of an account's balances (live/relay.ts lists them): the payer is picked from it for 60 s. */
  noteBalances(address: Address, b: Omit<AccountBalances, 'at'>): void;
  /** An account's balances, cached 60 s, else one solo read; `fresh` always reads (e.g. a payout just arrived). */
  balancesOf(address: Address, fresh?: boolean): Promise<AccountBalances>;
}

export function createSponsor(d: SponsorDeps): LiveSponsor {
  const now = () => (d.now ? d.now() : Date.now());
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pollMs = d.pollMs ?? POLL_MS;

  // ------------------------------------------------------------ the backend
  /** GET /sponsor/info names nobody (route public); every POST names the account (route account). */
  async function call(path: string, body?: unknown): Promise<Record<string, unknown>> {
    const via = body === undefined ? d.publicFetch : d.accountFetch;
    const res = await via(`${d.backendUrl}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
      body: body === undefined ? undefined : json(body),
    });
    const parsed = ((await res.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    if (!res.ok) throw new SponsorHttpError(res.status, parsed);
    return parsed;
  }

  let infoCache: { at: number; ttl: number; p: Promise<SponsorInfo | null> } | undefined;
  let lastInfo: SponsorInfo | null | undefined;
  function info(): Promise<SponsorInfo | null> {
    if (infoCache && now() - infoCache.at < infoCache.ttl) return infoCache.p;
    const entry = { at: now(), ttl: INFO_TTL_MS, p: Promise.resolve<SponsorInfo | null>(null) };
    entry.p = call('/sponsor/info').then(
      (b) => (lastInfo = parseSponsorInfo(b)),
      () => {
        entry.ttl = INFO_FAIL_TTL_MS;
        return (lastInfo = null);
      },
    );
    infoCache = entry;
    return entry.p;
  }

  async function quote(address: Address, calls: readonly EncodedCall[]): Promise<Quote> {
    return parseQuote(await call('/sponsor/quote', { address, calls }));
  }

  // ------------------------------------------------------------ balances and delegation
  const cached = new Map<Address, AccountBalances>();
  async function balancesOf(address: Address, fresh = false): Promise<AccountBalances> {
    const a = getAddress(address);
    const c = cached.get(a);
    if (!fresh && c && now() - c.at <= BALANCE_TTL_MS) return c;
    // One request naming the account alone: native BNB (Multicall3.getEthBalance), USDC, WBNB.
    const [native, usdc, wbnb] = await readBalancesOnce(d.soloClient, a, [undefined, USDC, WBNB]);
    const b = { native: native ?? 0n, usdc: usdc ?? 0n, wbnb: wbnb ?? 0n, at: now() };
    cached.set(a, b);
    return b;
  }
  /** Whether each address runs the current code, as the quotes and batches showed (unknown: assume it doesn't). */
  const delegated = new Map<Address, boolean>();

  /**
   * Wei per gas for a self-paid transaction: the sponsor's offered price, else the network's recent price with a
   * small margin (gasPrice.ts offerGasPrice, kept 15 s; a public read), at least MIN_TIP. Never twice the quoted price.
   */
  function gasPrice(i: SponsorInfo | null): Promise<bigint> {
    if (i?.gasPriceWei) return Promise.resolve(i.gasPriceWei > MIN_TIP ? i.gasPriceWei : MIN_TIP);
    return offerGasPrice(d.publicClient).then((x) => (x > MIN_TIP ? x : MIN_TIP));
  }

  /** One sendCalls per account at a time (the backend allows one batch in flight per address). */
  const queues = new Map<Address, Promise<unknown>>();
  function serial<T>(address: Address, run: () => Promise<T>): Promise<T> {
    const prev = queues.get(address) ?? Promise.resolve();
    const p = prev.then(run, run);
    const tail = p.catch(() => undefined);
    queues.set(address, tail);
    void tail.then(() => {
      if (queues.get(address) === tail) queues.delete(address);
    });
    return p;
  }

  // ------------------------------------------------------------ planning
  interface Plan {
    calls: BatchCall[];
    chunks: number[][];
    /** Sizes of the indivisible runs of calls (a chunk boundary falls only between them). */
    groups: number[];
    needsAuth: boolean;
    gas: bigint;
    /** What the calls spend of USDC, WBNB and native BNB (the fee is paid from what is left). */
    use: { usdc: bigint; wbnb: bigint; native: bigint };
    choice: Choice | undefined;
    fee: NetworkFee | undefined;
    info: SponsorInfo | null;
    bal: AccountBalances;
    price: bigint;
    /** The gas account may pay (autoGas on, the station not known to be off, and not a follow-up with no sheet: SendCallsOptions.noGasAccount). */
    gasAccountOk: boolean;
    /** SendCallsOptions.nativeIn: BNB earlier calls deliver for later ones' value. */
    nativeIn: bigint;
  }

  /** Native BNB the calls send beyond what the account holds comes from its WBNB first (one withdraw in front). */
  function withShortfall(calls: BatchCall[], bal: AccountBalances, nativeIn: bigint): { calls: BatchCall[]; extraWbnb: bigint } {
    const value = valueOwn(calls, nativeIn);
    if (value <= bal.native) return { calls, extraWbnb: 0n };
    const short = value - bal.native;
    if (bal.wbnb < short) return { calls, extraWbnb: 0n };
    return { calls: [{ address: WBNB, abi: wbnbAbi, functionName: 'withdraw', args: [short] }, ...calls], extraWbnb: short };
  }

  async function planFor(account: HDAccount, input: BatchCall[], opts: Pick<SendCallsOptions, 'spends' | 'leaveFee' | 'groups' | 'noGasAccount' | 'nativeIn' | 'confirmedFee'>, label: string): Promise<Plan> {
    const address = getAddress(account.address);
    const [i, kept] = await Promise.all([info(), balancesOf(address)]);
    const price = await gasPrice(i);
    let bal = kept;
    const needsAuth = delegated.get(address) !== true;
    const nativeIn = opts.nativeIn ?? 0n;
    const build = (list: BatchCall[]) => {
      const s = withShortfall(list, bal, nativeIn);
      const groups = [...(opts.groups ?? [list.length])];
      // A withdraw put in front joins the first group (it pays for that group's value).
      if (s.calls.length > list.length) groups[0] = (groups[0] ?? 0) + 1;
      const gasOf = (from: number, to: number) => batchGas(s.calls.slice(from, to), needsAuth && from === 0);
      const all = gasOf(0, s.calls.length);
      const chunks = i && (all > i.maxGas || s.calls.length > i.maxCalls) ? splitGroups(groups, gasOf, i.maxGas, i.maxCalls) : [s.calls.map((_, k) => k)];
      const gas = chunks.reduce((t, c) => t + gasOf(c[0]!, c.at(-1)! + 1), 0n);
      const use = spent(s.calls, opts.spends, nativeIn);
      use.wbnb += s.extraWbnb;
      return { calls: s.calls, chunks, gas, use, groups };
    };
    let b = build(input);
    const gasAccountOk = d.autoGas() && !opts.noGasAccount && d.gasStationNow?.() !== false;
    /**
     * The payer the sheet confirmed, while what the batch leaves of its token (or of its BNB) still covers the cap the
     * sheet showed: a move back at Max leaves exactly that (relay.ts), below the 2× the estimate would ask.
     */
    const honour = (): Choice | undefined => {
      const c = opts.confirmedFee;
      if (!c) return undefined;
      const t = termsFromInfo(i, b.gas, price);
      if (c.payer === 'account' && c.token && i) {
        const x = c.token === 'USDC' ? t.usdc : t.wbnb;
        const held = c.token === 'USDC' ? bal.usdc - b.use.usdc : bal.wbnb - b.use.wbnb;
        if (x && held >= c.max) return { payer: 'account', token: c.token, amount: x.fee < c.max ? x.fee : c.max, max: c.max };
      }
      if (c.payer === 'account-bnb' && bal.native - b.use.native >= c.max && t.bnb.fee <= c.max) return { payer: 'account-bnb', amount: t.bnb.fee, max: c.max };
      return undefined;
    };
    const pick = () => honour() ?? choosePayer(termsFromInfo(i, b.gas, price), bal, b.use, { sponsored: !!i, canLeave: !!opts.leaveFee, autoGas: gasAccountOk, gasBalance: d.gasBalance?.() });
    let choice = pick();
    if (!choice && now() - bal.at > 2_000) {
      // No payer by a read up to a minute old: funds may have arrived since (a payout), so read once more.
      bal = await balancesOf(address, true);
      b = build(input);
      choice = pick();
    }
    const fee = choice ? networkFee({ payer: choice.payer, ...(choice.token ? { token: choice.token } : {}), amount: choice.amount, max: choice.max, usd: usdOf(choice, i), estimate: true, gas: b.gas, transactions: b.chunks.length }, label) : undefined;
    if (choice?.leave && opts.leaveFee && fee) {
      // "All of it" actions: rebuilt to leave the fee's cap of that token behind; it no longer counts as spent.
      const rebuilt = build(opts.leaveFee(fee));
      const key = choice.token === 'WBNB' ? 'wbnb' : 'usdc';
      rebuilt.use[key] = rebuilt.use[key] > fee.max ? rebuilt.use[key] - fee.max : 0n;
      b = rebuilt;
      choice = { ...choice, leave: false };
    }
    return { calls: b.calls, chunks: b.chunks, groups: b.groups, needsAuth, gas: b.gas, use: b.use, choice, fee, info: i, bal, price, gasAccountOk, nativeIn };
  }

  /** The payer again with the sponsor's quote: the token the plan chose while it still covers the fee, else the same order. */
  function rechoose(p: Plan, q: Quote, label: string): NetworkFee | undefined {
    const gas = q.gas > 0n ? q.gas : p.gas;
    const terms = termsFromQuote({ ...q, gas }, p.price);
    let pick: Choice | undefined;
    if (p.choice?.payer === 'account' && p.choice.token) {
      const t = p.choice.token === 'USDC' ? terms.usdc : terms.wbnb;
      const held = p.choice.token === 'USDC' ? p.bal.usdc - p.use.usdc : p.bal.wbnb - p.use.wbnb;
      if (t && held >= t.fee) pick = { payer: 'account', token: p.choice.token, amount: t.fee, max: t.max < held ? t.max : held };
    }
    pick ??= choosePayer(terms, p.bal, p.use, { sponsored: true, canLeave: false, autoGas: p.gasAccountOk && d.autoGas() && d.gasStationNow?.() !== false, gasBalance: d.gasBalance?.() });
    if (!pick) return undefined;
    return networkFee({ payer: pick.payer, ...(pick.token ? { token: pick.token } : {}), amount: pick.amount, max: pick.max, usd: usdOf(pick, p.info), estimate: false, gas, transactions: p.chunks.length }, label);
  }

  const tooMuchGas = (e: SponsorHttpError) => e.body.code === 'too-much-gas' || /would use about \d+ gas/.test(e.message);

  /** Chunks again, with every call's gas scaled by what the server measured for the first chunk; undefined when no finer split exists. */
  function resplit(p: Plan, e: SponsorHttpError): number[][] | undefined {
    const first = p.chunks[0]!;
    const est = batchGas(first.map((j) => p.calls[j]!), p.needsAuth);
    const measured = big(e.body.gas) ?? (est * 3n) / 2n;
    const maxGas = big(e.body.maxGas) ?? p.info?.maxGas ?? 3_000_000n;
    const gasOf = (from: number, to: number) => (batchGas(p.calls.slice(from, to), p.needsAuth && from === 0) * measured) / (est > 0n ? est : 1n);
    const chunks = splitGroups(p.groups, gasOf, maxGas, p.info?.maxCalls ?? 16);
    return chunks.length > p.chunks.length ? chunks : undefined;
  }

  /** A sheet asked again (the fee went up, or the payer changed): a fresh intent, so it always shows. */
  async function askAgain(account: HDAccount, calls: BatchCall[], opts: SendCallsOptions, title: string, fee: NetworkFee, notes: string[] = []) {
    const intent: SignIntent = { ...(opts.intent ?? { title }), title, steps: undefined, preConfirmed: false };
    await d.gate.batch(account, calls, { ...opts, intent }, { networkFee: fee, notes });
  }

  const sameOrCheaper = (a: NetworkFee, confirmed: NetworkFee) => a.payer === confirmed.payer && a.token === confirmed.token && a.amount <= confirmed.max;

  // ------------------------------------------------------------ sending
  async function sendCalls(account: HDAccount, calls: BatchCall[], opts: SendCallsOptions = {}): Promise<BatchResult> {
    if (calls.length === 0) throw new Error('Nothing to send');
    // The main account never uses EIP-7702: it pays its own fees, with BNB from the gas station when short (live/index.ts write).
    if (isAddressEqual(account.address, d.session().main.address)) throw new Error('The main account pays its own network fees: it is never sent as a sponsored batch');
    return serial(getAddress(account.address), () => run(account, calls, opts));
  }

  /** No one can pay: the words say what can help (the switch off, the station off, or the gas account). */
  const noPayer = (label: string) => new NoFeePayerError(label, noFeePayerText(label, { autoGas: d.autoGas(), station: d.gasStationNow?.() }));

  async function run(account: HDAccount, input: BatchCall[], opts: SendCallsOptions): Promise<BatchResult> {
    const address = getAddress(account.address);
    const label = await d.labelOf(account);
    opts.onProgress?.({ step: 'signing' });
    const p = await planFor(account, input, opts, label);
    if (!p.choice || !p.fee) {
      throw p.info
        ? noPayer(label)
        : new NoFeePayerError(label, `${label} can't pay the network fee: SNAP! can't send for it right now and it holds too little BNB. Try again in a minute.`);
    }
    const sponsored = p.choice.payer === 'account' || p.choice.payer === 'gas-account';
    // Self-paid, several calls (or one to itself) go out as execute() from the account (selfExecute), which turns on
    // the account code when it doesn't run it yet: the sheet says so too.
    const selfAuth = p.choice.payer === 'account-bnb' && !(p.calls.length === 1 && getAddress(p.calls[0]!.address) !== address);
    const notes = [
      ...(sponsored && delegated.get(address) !== true ? [authorizationNote(label)] : []),
      ...(selfAuth && delegated.get(address) !== true ? [selfAuthorizationNote(label)] : []),
      ...(p.choice.payer === 'gas-account' ? [gasAccountNote(label)] : []),
    ];
    // The quote runs while the sheet is open (through the mixnet each answer takes a second or more).
    const chunkCalls = (k: number) => p.chunks[k]!.map((j) => p.calls[j]!);
    // A quote whose answer was lost (a mixnet drop) is asked once more; the server's own refusals are not.
    const quoteOnce = (list: BatchCall[]) =>
      quote(address, list.map(encodeCall))
        .catch((e: unknown) => (e instanceof SponsorHttpError ? Promise.reject(e) : quote(address, list.map(encodeCall))))
        .catch((e: unknown) => (e instanceof Error ? e : new Error(String(e))));
    const firstQuote: Promise<Quote | Error> | undefined = sponsored ? quoteOnce(chunkCalls(0)) : undefined;
    /** Every group's index: a transaction carrying all the calls (self-paid, or one chunk) carries all of them. */
    const allGroups = p.groups.map((_, g) => g);
    let confirmed: NetworkFee;
    /** A split batch's later chunks, quoted while the sheet is open (only when this function shows the sheet). */
    let restQuotes: Promise<Quote | Error>[] = [];
    if (opts.confirmedFee) {
      confirmed = opts.confirmedFee;
      // Asked ahead without the gas account: switching to it now tells the server whose account this is.
      if (p.fee.payer === 'gas-account' && confirmed.payer !== 'gas-account') {
        await askAgain(account, p.calls, opts, 'The network fee comes from your gas account', p.fee, [gasAccountNote(label)]);
        confirmed = p.fee;
      }
    } else if (opts.asked) {
      confirmed = p.fee;
      // Asked ahead with no fee in hand (it may not have shown one): the gas account tells the server whose account
      // this is, so that is never done without a sheet that says so.
      if (p.fee.payer === 'gas-account') await askAgain(account, p.calls, opts, 'The network fee comes from your gas account', p.fee, [gasAccountNote(label)]);
    } else {
      // A batch split in several transactions: the sheet's fee is all of them, from every chunk's quote (asked in
      // parallel), else the first chunk's scaled by the estimated gas.
      restQuotes = sponsored && p.chunks.length > 1 ? p.chunks.slice(1).map((_, k) => quoteOnce(chunkCalls(k + 1))) : [];
      const later = firstQuote
        ?.then(async (q) => {
          if (q instanceof Error) return undefined;
          if (restQuotes.length === 0) return rechoose(p, q, label);
          const rest = await Promise.all(restQuotes);
          const whole = rest.every((x): x is Quote => !(x instanceof Error))
            ? sumQuotes([q, ...rest])
            : scaleQuote(q, p.gas, batchGas(chunkCalls(0), p.needsAuth));
          return rechoose(p, whole, label);
        })
        .catch(() => undefined);
      const shown = await d.gate.batch(account, p.calls, opts, { ...opts.sheet, networkFee: p.fee, ...(later ? { networkFeeLater: later } : {}), notes: [...notes, ...(opts.sheet?.notes ?? [])] });
      confirmed = p.fee;
      // The action's plan was confirmed earlier (a login signature, a sheet asked by the protocol), so no sheet showed
      // this fee: the gas account tells the server whose account this is, so that is never done without one.
      if (!shown && p.fee.payer === 'gas-account') await askAgain(account, p.calls, opts, 'The network fee comes from your gas account', p.fee, [gasAccountNote(label)]);
    }
    if (!sponsored) {
      // Asked ahead with SNAP! paying: the account paying in its own BNB is a different fee, so it asks.
      if (confirmed.payer !== 'account-bnb') await askAgain(account, p.calls, opts, `${label} pays this network fee itself`, p.fee);
      await opts.onChunk?.(allGroups);
      return selfExecute(account, p.calls, opts, p);
    }

    // ---- the quote, after the confirmation
    let q = await firstQuote!;
    for (let tries = 0; q instanceof SponsorHttpError && q.status === 400 && tooMuchGas(q); tries++) {
      // More gas than the sponsor pays for one transaction: split between whole groups by what the server measured.
      const chunks = tries < 3 ? resplit(p, q) : undefined;
      if (!chunks) throw new Error(`This is too big for one sponsored transaction: ${q.message}. Move fewer tokens at once.`);
      p.chunks = chunks;
      restQuotes = []; // quoted for the old chunks
      q = await quoteOnce(chunkCalls(0));
    }
    if (q instanceof SponsorHttpError && q.status === 400) {
      // 'would-fail' (or an older backend's "The batch would fail: ..."): the action itself would fail.
      throw new Error(q.message);
    }
    // A later chunk that would fail already, before anything is sent: stop now rather than leave the first ones done.
    const failing = (await Promise.all(restQuotes)).find((x): x is SponsorHttpError => x instanceof SponsorHttpError && x.status === 400 && !tooMuchGas(x));
    if (failing) throw new Error(failing.message);
    if (q instanceof Error) {
      // Off or paused (503), or the server couldn't be reached: the account's own BNB, if it holds enough.
      return selfPaidFallback(account, p, opts, label, q.message, undefined, allGroups);
    }
    let fee = rechoose(p, q, label);
    // A tight fee (a move back at Max leaving only this much): above it, or another payer, nothing is signed or sent.
    if (tightFee(opts) && (!fee || fee.payer !== confirmed.payer || fee.token !== confirmed.token || fee.amount > confirmed.max)) throw new FeeRoseError();
    // At the quoted fee only the account's own BNB (or no one) can pay: SNAP! can't send it, so it asks again.
    if (!fee || fee.payer === 'account-bnb') return selfPaidFallback(account, p, opts, label, `${label} holds too little ${confirmed.token ?? 'USDC'} for the quoted fee`, undefined, allGroups);
    if (!sameOrCheaper(fee, confirmed)) {
      const title = fee.payer === confirmed.payer && fee.token === confirmed.token ? 'The network fee went up' : 'The network fee changed';
      await askAgain(account, p.calls, opts, title, fee, fee.payer === 'gas-account' ? [gasAccountNote(label)] : []);
      confirmed = fee;
    }

    // ---- sign and send each chunk, in order
    const hashes: Hex[] = [];
    let paid: PaidFee | undefined;
    /** What earlier chunks paid against `confirmed` (its max bounds them all together, not each one). */
    let spent = 0n;
    /** The rest sent self-paid after some chunks went through: its errors say what already went. */
    const selfPaidRest = async (k: number, why: string, otherwise?: string, from: BatchCall[] = []) => {
      const rest = [...from, ...p.chunks.slice(k).flat().map((j) => p.calls[j]!)];
      const restGroups = groupsOf(p.groups, [...(from.length && k > 0 ? p.chunks[k - 1]! : []), ...p.chunks.slice(k).flat()]);
      try {
        const s = await selfPaidFallback(account, { ...p, calls: rest, chunks: [rest.map((_, j) => j)] }, opts, label, why, otherwise, restGroups);
        return { hash: s.hash, hashes: [...hashes, ...s.hashes], fee: s.fee };
      } catch (e) {
        throw afterSome(hashes.length, p.chunks.length, e);
      }
    };
    for (let k = 0; k < p.chunks.length; k++) {
      const list = chunkCalls(k);
      try {
        if (k > 0) {
          try {
            q = await quote(address, list.map(encodeCall));
          } catch (e) {
            if (e instanceof SponsorHttpError && e.status === 400) throw new Error(e.message);
            return await selfPaidRest(k, (e as Error).message);
          }
          // Each chunk keeps the payer the sheet showed: any other one asks first (the gas account is a privacy change).
          const next = rechoose(p, q, label);
          if (!next || next.payer === 'account-bnb') return await selfPaidRest(k, `${label} holds too little ${confirmed.token ?? 'USDC'} for the rest`);
          if (next.payer !== confirmed.payer || next.token !== confirmed.token) {
            await askAgain(account, list, opts, 'The network fee changed', next, next.payer === 'gas-account' ? [gasAccountNote(label)] : []);
            confirmed = next;
            spent = 0n;
          }
          fee = next;
        }
        let budget: NetworkFee = { ...confirmed, max: confirmed.max > spent ? confirmed.max - spent : 0n };
        if (fee.amount > budget.max) {
          await askAgain(account, list, opts, 'The network fee went up', fee);
          budget = confirmed = fee;
          spent = 0n;
        }
        await opts.onChunk?.(groupsOf(p.groups, p.chunks[k]!));
        const r = await executeChunk(account, list, q, fee, budget, opts, label, p);
        if ('selfPaid' in r) return await selfPaidRest(k + 1, r.selfPaid, r.otherwise, list);
        hashes.push(r.hash);
        paid = r.paid;
        if (r.confirmed !== budget) {
          // Asked again inside (a higher cap or another payer): that answer covers what is left.
          confirmed = r.confirmed;
          spent = 0n;
        }
        if (r.paid.payer === confirmed.payer && r.paid.token === confirmed.token) spent += r.paid.amount;
      } catch (e) {
        throw afterSome(hashes.length, p.chunks.length, e);
      }
    }
    cached.delete(address);
    return { hash: hashes.at(-1)!, hashes, ...(paid ? { fee: paid } : {}) };
  }

  /** An error after `done` of `total` transactions went through: it says so (never "Nothing was sent"). */
  function afterSome(done: number, total: number, e: unknown): unknown {
    if (done === 0 || !(e instanceof Error) || (e as { partial?: number }).partial !== undefined) return e;
    const text = e.message.replace(/\s*Nothing (was sent|changed)\.?/g, '').trim();
    return Object.assign(new Error(`${done} of ${total} transactions went through, then: ${text}`), { hash: (e as { hash?: unknown }).hash, unsure: isUnsure(e), reverted: (e as { reverted?: unknown }).reverted === true, partial: done });
  }

  /** Whether the account's own BNB pays for `calls` sent by itself (2x the estimate, after the BNB they send). */
  function canSelfPay(p: Plan, calls: readonly BatchCall[]): boolean {
    return p.bal.native - valueOwn(calls, p.nativeIn) >= batchGas(calls, true) * p.price * 2n;
  }

  /** Sends one chunk through POST /sponsor/execute, with the fallbacks; or says to go self-paid. */
  async function executeChunk(
    account: HDAccount,
    list: BatchCall[],
    q: Quote,
    feeIn: NetworkFee,
    confirmedIn: NetworkFee,
    opts: SendCallsOptions,
    label: string,
    p: Plan,
  ): Promise<{ hash: Hex; paid: PaidFee; confirmed: NetworkFee } | { selfPaid: string; otherwise?: string }> {
    const address = getAddress(account.address);
    const encoded = list.map(encodeCall);
    let fee = feeIn;
    let confirmed = confirmedIn;
    const capOf = (f: NetworkFee) => {
      const suggested = f.payer === 'gas-account' ? q.suggestedMaxCost : (q.fees.find((x) => x.symbol === f.token)?.suggestedMaxFee ?? f.max);
      const top = suggested > 0n ? suggested : f.max;
      return top < confirmed.max ? top : confirmed.max;
    };
    // Only the sponsor's payers sign a batch; the account's own BNB goes self-paid.
    if (fee.payer !== 'account' && fee.payer !== 'gas-account') return { selfPaid: `${label} pays this network fee in BNB` };
    let cap = capOf(fee);
    const tries = { auth: 0, cap: 0, busy: 0, payer: 0 };
    /** The gas account instead of the token (asked again: the server then learns whose account this is). */
    const toGasAccount = async () => {
      const viaGas = networkFee({ payer: 'gas-account', amount: q.gasAccountCost, max: q.suggestedMaxCost || q.gasAccountCost * 2n, usd: Number(q.gasAccountCost) / 1e6, estimate: false, gas: q.gas, transactions: 1 }, label);
      await askAgain(account, list, opts, 'The network fee comes from your gas account', viaGas, [gasAccountNote(label)]);
      fee = viaGas;
      confirmed = viaGas;
      cap = capOf(fee);
    };
    let needsAuth = q.needsAuthorization && delegated.get(address) !== true;
    /** The account's transaction count the authorization must carry: the quote's, read again after a refusal. */
    let authNonce = q.authorizationNonce;
    for (;;) {
      opts.onProgress?.({ step: 'signing' });
      const deadline = BigInt(Math.floor(now() / 1000) + DEADLINE_S);
      const gasAccount = fee.payer === 'gas-account';
      const batch = {
        calls: encoded,
        submitter: p.info!.sponsor,
        feeToken: gasAccount ? zeroAddress : fee.token === 'WBNB' ? WBNB : USDC,
        maxFee: gasAccount ? 0n : cap,
        nonce: randomNonce(),
        deadline,
      };
      const signature = await account.signTypedData({ domain: batchDomain(address), types: BATCH_TYPES, primaryType: 'Batch', message: batch });
      let authorization: unknown;
      if (needsAuth) {
        if (!account.signAuthorization) throw new Error('This account cannot sign EIP-7702 authorizations');
        // The batch sheet covered it ("it also turns on SNAP!'s account code"): no sheet of its own.
        authNonce ??= await d.soloClient.getTransactionCount({ address });
        const nonce = authNonce;
        authorization = await account.signAuthorization({ chainId: CHAIN_ID, contractAddress: BUNDLED_SUB_ACCOUNT, nonce });
      }
      let payment: Record<string, unknown> | undefined;
      if (gasAccount) {
        const main = d.session().main;
        const message = {
          main: main.address,
          account: address,
          batch: hashTypedData({ domain: batchDomain(address), types: BATCH_TYPES, primaryType: 'Batch', message: batch }),
          maxCost: cap,
          nonce: dripNonce(),
          deadline,
        };
        const sig = await main.signTypedData({ domain: GAS_DOMAIN, types: GAS_SPONSOR_TYPES, primaryType: 'GasSponsor', message });
        payment = { main: main.address, maxCost: cap, nonce: message.nonce, deadline, signature: sig };
      }
      // Recorded before it goes: after this deadline a batch whose answer is lost can no longer run (relay.ts settles
      // an unsure move back against it).
      await opts.onSigned?.(deadline);
      opts.onProgress?.({ step: 'sending', detail: 'SNAP! is sending it and paying the BNB' });
      let answer: Record<string, unknown>;
      try {
        answer = await call('/sponsor/execute', { address, batch, signature, ...(authorization ? { authorization } : {}), ...(payment ? { gasAccount: payment } : {}) });
      } catch (error) {
        const e = error instanceof SponsorHttpError ? error : undefined;
        const status = e?.status;
        if (!e || (status! >= 500 && status !== 503)) {
          // The answer was lost (timeout, a mixnet drop): the batch may have run.
          const found = await lostAnswer(address, batch.nonce, deadline, opts);
          if (found) return finish(address, found, fee, confirmed, opts, gasAccount ? undefined : cap);
          throw new Error('Not sent. Nothing changed.');
        }
        const body = e.body;
        if (status === 400 && body.code === 'nonce-used') {
          // This very batch already ran (a request delivered twice): find its transaction, never send it again.
          const found = await lostAnswer(address, batch.nonce, deadline, opts);
          if (found) return finish(address, found, fee, confirmed, opts, gasAccount ? undefined : cap);
          throw new Error('Not sent. Nothing changed.');
        }
        if (status === 400 && body.code === 'would-fail' && body.fee === true && !gasAccount) {
          // The calls run, but then the account can't pay the fee in that token (it held less than last read): its
          // own BNB if it holds enough (unlinked), else the gas account (asked again).
          cached.delete(address);
          if (tightFee(opts)) throw new FeeRoseError();
          if (!canSelfPay(p, list) && p.gasAccountOk && d.autoGas() && tries.payer++ < 1) {
            await toGasAccount();
            continue;
          }
          return { selfPaid: `${label} holds too little ${fee.token ?? 'USDC'} for the fee` };
        }
        if (status === 402 && gasAccount && body.code === 'gas-account-low') {
          // The gas account holds too little: a higher cap wouldn't help.
          return { selfPaid: 'your gas account is too low', otherwise: `${label} can't pay the network fee: top up your gas account or add USDC to ${label}. Nothing was sent.` };
        }
        if (status === 402) {
          const asked = big(gasAccount ? body.cost : body.fee);
          if (asked !== null && tries.cap++ < 2) {
            const want = (asked * 125n) / 100n;
            // Refused before sending: a tight fee can't go above what the account keeps for it.
            if (tightFee(opts) && want > confirmed.max) throw new FeeRoseError();
            if (want > confirmed.max) {
              const up = networkFee({ ...fee, amount: asked, max: want, estimate: false }, label);
              await askAgain(account, list, opts, 'The network fee went up', up);
              confirmed = up;
            }
            cap = want;
            continue;
          }
          if (gasAccount) return { selfPaid: 'your gas account is empty', otherwise: `Top up your gas account or add USDC to ${label}` };
          throw new Error(e.message);
        }
        if (status === 503) {
          // Only a pause of batches paid in tokens (the loss budget) leaves the gas account working; then the
          // account's own BNB first (unlinked), else the gas account (asked again: a privacy change). Off, low on
          // reserve or unable to simulate: the gas account can't help either.
          const tokensPaused = body.code === 'loss-budget' || (body.code === undefined && /paused/i.test(e.message));
          if (!gasAccount && tokensPaused && !canSelfPay(p, list) && p.gasAccountOk && d.autoGas() && tries.payer++ < 1) {
            await toGasAccount();
            continue;
          }
          return { selfPaid: e.message };
        }
        if (status === 429) {
          const at = typeof body.retryAt === 'number' ? body.retryAt : undefined;
          const wait = at === undefined ? 5_000 : at - now();
          if (wait <= 20_000 && tries.busy++ < 1) {
            await sleep(Math.max(0, wait));
            continue;
          }
          return { selfPaid: e.message };
        }
        if (status === 403) return { selfPaid: e.message };
        const authNonceRefused = status === 400 && needsAuth && (body.code === 'authorization-nonce' || /authorization is for nonce/i.test(e.message));
        if ((status === 401 || authNonceRefused) && tries.auth++ < 1) {
          // A deadline too soon, a signature the server couldn't check, or an authorization for a nonce the account
          // has moved past: sign again with a fresh nonce and deadline, and an authorization for its nonce now.
          needsAuth = q.needsAuthorization && delegated.get(address) !== true;
          authNonce = null;
          continue;
        }
        if (status === 409) {
          const hash = typeof body.hash === 'string' ? body.hash : undefined;
          // Mined but reverted (or didn't run): all or nothing, so nothing moved.
          throw Object.assign(new Error(`${e.message}${hash && !e.message.includes(hash) ? ` (${hash})` : ''}`), { hash, reverted: true });
        }
        throw new Error(e.message);
      }
      const hash = answer.hash as Hex;
      if (typeof hash !== 'string') throw new Error('The SNAP! server sent no transaction');
      const left = big(answer.balance);
      if (left !== null) d.onGasBalance?.(left);
      return finish(address, { hash, fee: big(answer.fee), cost: big(answer.cost) }, fee, confirmed, opts, undefined);
    }
  }

  async function finish(
    address: Address,
    r: { hash: Hex; fee?: bigint | null; cost?: bigint | null },
    fee: NetworkFee,
    confirmed: NetworkFee,
    opts: SendCallsOptions,
    cap: bigint | undefined,
  ): Promise<{ hash: Hex; paid: PaidFee; confirmed: NetworkFee }> {
    await opts.onSent?.(r.hash);
    opts.onProgress?.({ step: 'confirming', hash: r.hash });
    const receipt = await waitReceipt(r.hash);
    if (receipt.status !== 'success') throw Object.assign(new Error(`The transaction failed: ${r.hash}`), { hash: r.hash, reverted: true });
    delegated.set(address, true);
    // The fee the contract took (on-chain) or the gas account was charged.
    const ev = parseEventLogs({ abi: snapSubAccountAbi, eventName: 'ExecutedSigned', logs: receipt.logs })[0];
    const amount = fee.payer === 'gas-account' ? (r.cost ?? fee.amount) : (r.fee ?? ev?.args.fee ?? cap ?? fee.amount);
    await opts.onReceipt?.(receipt);
    return { hash: r.hash, paid: { payer: fee.payer, ...(fee.token ? { token: fee.token } : {}), amount }, confirmed };
  }

  /** A sent transaction's receipt; a wait that fails leaves the outcome unknown (unsure), never "not sent". */
  async function waitReceipt(hash: Hex): Promise<TransactionReceipt> {
    try {
      return await d.soloClient.waitForTransactionReceipt({ hash });
    } catch {
      throw unsure(Object.assign(new Error(`Sent (${hash}), but its confirmation hasn't arrived yet. Check your activity in a minute before trying again.`), { hash }));
    }
  }

  /** nonceUsed on the account: an account with no code yet ran no batch (its first one carries the authorization). */
  async function nonceUsed(address: Address, nonce: bigint): Promise<boolean> {
    try {
      return await d.soloClient.readContract({ address, abi: snapSubAccountAbi, functionName: 'nonceUsed', args: [nonce] });
    } catch (error) {
      const code = await d.soloClient.getCode({ address });
      if (!code || code === '0x') return false;
      throw error;
    }
  }

  /**
   * Whether a batch whose answer was lost ran: nonceUsed on the account, then its ExecutedSigned event. Undefined
   * ("not sent") only once a read made after its deadline (plus a margin for a node a few blocks behind) says unused:
   * the contract refuses it from then on. Reads that keep failing, or a used nonce whose event can't be found, end in
   * an unsure error: the outcome isn't known.
   */
  async function lostAnswer(address: Address, nonce: bigint, deadline: bigint, opts: SendCallsOptions): Promise<{ hash: Hex } | undefined> {
    opts.onProgress?.({ step: 'confirming', detail: 'Checking whether it went through' });
    let used = false;
    for (;;) {
      const at = BigInt(Math.floor(now() / 1000));
      try {
        if (!used) used = await nonceUsed(address, nonce);
        if (used) {
          const head = await d.soloClient.getBlockNumber();
          const logs = await d.soloClient.getContractEvents({
            address, abi: snapSubAccountAbi, eventName: 'ExecutedSigned', args: { nonce }, fromBlock: head > LOG_BLOCKS ? head - LOG_BLOCKS : 0n, toBlock: head,
          });
          const hit = logs[0];
          if (hit) return { hash: hit.transactionHash };
        } else if (at > deadline + LOST_MARGIN_S) {
          return undefined;
        }
      } catch {
        // A read lost on the way (the mixnet): ask again.
      }
      if (at > deadline + LOST_MARGIN_S + LOST_GIVE_UP_S) {
        throw unsure(
          new Error(used ? 'It went through, but its transaction could not be found yet. Check your activity in a minute.' : "Couldn't confirm whether it went through. Check your activity in a minute before trying again."),
        );
      }
      await sleep(pollMs);
    }
  }

  /** The sponsor can't send it: the account's own BNB, asked again (the payer changes), else nothing is sent. */
  async function selfPaidFallback(account: HDAccount, p: Plan, opts: SendCallsOptions, label: string, why: string, otherwise?: string, groups?: number[]): Promise<BatchResult> {
    const gas = batchGas(p.calls, true);
    const bnb = gas * p.price;
    const native = p.bal.native - valueOwn(p.calls, p.nativeIn);
    if (native < bnb * 2n) {
      throw new NoFeePayerError(label, otherwise ?? `${label} can't pay the network fee: SNAP! can't send it right now (${why.replace(/\.$/, '')}), and ${label} holds too little BNB. Nothing was sent.`);
    }
    const fee = networkFee({ payer: 'account-bnb', amount: bnb, max: bnb * 2n, usd: null, estimate: true, gas, transactions: 1 }, label);
    await askAgain(account, p.calls, opts, `${label} pays this network fee itself`, fee, [`SNAP! can't send this right now (${why.replace(/\.$/, '')}).`]);
    if (groups) await opts.onChunk?.(groups);
    return selfExecute(account, p.calls, opts, p);
  }

  /** Sends a signed transaction; one lost on the way (no answer from the node) may still have gone out: unsure. */
  async function broadcast(send: () => Promise<Hex>): Promise<Hex> {
    try {
      return await send();
    } catch (error) {
      if (!lostInTransit(error)) throw error;
      throw unsure(new Error("The transaction may have gone out, but the node didn't answer. Check your activity in a minute before trying again."));
    }
  }

  /** The runtime code of the bundled SnapSubAccount, for simulating an account that doesn't run it yet. */
  let delegateCode: Promise<Hex | undefined> | undefined;

  /**
   * Self-paid: one transaction from the account to itself calling execute(calls), all or nothing. Type 4 with an
   * authorization to the bundled code when the account doesn't run it yet.
   */
  async function selfExecute(account: HDAccount, calls: BatchCall[], opts: SendCallsOptions, p: Pick<Plan, 'price'> & Partial<Pick<Plan, 'bal' | 'nativeIn'>>): Promise<BatchResult> {
    const address = getAddress(account.address);
    // One call to another address goes out as a plain transaction: no account code needed, and execute() can't send
    // BNB to an address without code (OpenZeppelin's Address.functionCallWithValue reverts with AddressEmptyCode).
    if (calls.length === 1 && getAddress(calls[0]!.address) !== address) return selfSendOne(account, encodeCall(calls[0]!), opts, p);
    const code = ((await d.soloClient.getCode({ address })) ?? '0x').toLowerCase();
    const current = `0xef0100${BUNDLED_SUB_ACCOUNT.slice(2)}`.toLowerCase();
    const known = [current, ...PREVIOUS_SUB_ACCOUNTS.map((a) => `0xef0100${a.slice(2)}`.toLowerCase())];
    if (code !== '0x' && !known.includes(code)) {
      const label = await d.labelOf(account);
      throw new Error(`${label} runs other code; SNAP! won't replace it`);
    }
    const needsAuth = code !== current;
    const data = encodeFunctionData({ abi: snapSubAccountAbi, functionName: 'execute', args: [calls.map(encodeCall)] });
    const quoted = p.price;
    const maxFeePerGas = quoted > MIN_TIP ? quoted : MIN_TIP;
    let gas: bigint;
    try {
      delegateCode ??= d.publicClient.getCode({ address: BUNDLED_SUB_ACCOUNT });
      const runtime = needsAuth ? await delegateCode : undefined;
      const est = await d.soloClient.estimateGas({ account: address, to: address, data, ...(runtime ? { stateOverride: [{ address, code: runtime }] } : {}) });
      gas = (est * 12n) / 10n + (needsAuth ? AUTH_GAS : 0n);
      // A Max that keeps just its fee (1.2× it, relay.ts): the limit's headroom shrinks to what its BNB can pay, never
      // below the estimate itself (the node checks the limit × price against the balance).
      if (p.bal) {
        const left = p.bal.native - valueOwn(calls, p.nativeIn ?? 0n);
        const afford = left > 0n ? left / maxFeePerGas : 0n;
        const least = est + (needsAuth ? AUTH_GAS : 0n);
        if (afford < gas && afford >= least) gas = afford;
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/revert/i.test(msg)) throw new Error(`The transaction would fail: ${(error as { shortMessage?: string }).shortMessage ?? msg.split('\n')[0]}`);
      gas = (batchGas(calls, needsAuth) * 13n) / 10n;
    }
    const nonce = await d.soloClient.getTransactionCount({ address, blockTag: 'pending' });
    let authorizationList: Awaited<ReturnType<NonNullable<HDAccount["signAuthorization"]>>>[] | undefined;
    if (needsAuth) {
      if (!account.signAuthorization) throw new Error('This account cannot sign EIP-7702 authorizations');
      // The account sends it itself, so its nonce goes up before the authorization is checked.
      authorizationList = [await account.signAuthorization({ chainId: CHAIN_ID, contractAddress: BUNDLED_SUB_ACCOUNT, nonce: nonce + 1 })];
    }
    const wallet = createWalletClient({ chain: bscTestnet, transport: d.soloTransport, account });
    opts.onProgress?.({ step: 'sending' });
    const hash = await broadcast(() => wallet.sendTransaction({ to: address, data, value: 0n, gas, nonce, maxFeePerGas, maxPriorityFeePerGas: MIN_TIP, ...(authorizationList ? { authorizationList } : {}) } as never));
    await opts.onSent?.(hash);
    opts.onProgress?.({ step: 'confirming', hash });
    const receipt: TransactionReceipt = await waitReceipt(hash);
    if (receipt.status !== 'success') throw Object.assign(new Error(`The transaction failed: ${hash}`), { hash, reverted: true });
    delegated.set(address, true);
    cached.delete(address);
    await opts.onReceipt?.(receipt);
    return { hash, hashes: [hash], fee: { payer: 'account-bnb', amount: receipt.gasUsed * receipt.effectiveGasPrice } };
  }

  /** Self-paid, one call: a plain transaction from the account (legacy gas price, as the main account's). */
  async function selfSendOne(account: HDAccount, c: EncodedCall, opts: SendCallsOptions, p: Pick<Plan, 'price'>): Promise<BatchResult> {
    const address = getAddress(account.address);
    const maxFeePerGas = p.price > MIN_TIP ? p.price : MIN_TIP;
    let gas: bigint;
    try {
      gas = ((await d.soloClient.estimateGas({ account: address, to: c.target, data: c.data, value: c.value })) * 12n) / 10n;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`The transaction would fail: ${(error as { shortMessage?: string }).shortMessage ?? msg.split('\n')[0]}`);
    }
    const nonce = await d.soloClient.getTransactionCount({ address, blockTag: 'pending' });
    const wallet = createWalletClient({ chain: bscTestnet, transport: d.soloTransport, account });
    opts.onProgress?.({ step: 'sending' });
    const hash = await broadcast(() => wallet.sendTransaction({ to: c.target, data: c.data, value: c.value, gas, nonce, maxFeePerGas, maxPriorityFeePerGas: MIN_TIP } as never));
    await opts.onSent?.(hash);
    opts.onProgress?.({ step: 'confirming', hash });
    const receipt: TransactionReceipt = await waitReceipt(hash);
    if (receipt.status !== 'success') throw Object.assign(new Error(`The transaction failed: ${hash}`), { hash, reverted: true });
    cached.delete(address);
    await opts.onReceipt?.(receipt);
    return { hash, hashes: [hash], fee: { payer: 'account-bnb', amount: receipt.gasUsed * receipt.effectiveGasPrice } };
  }

  // ------------------------------------------------------------ for screens
  async function quoteLive(account: HDAccount, calls: BatchCall[], opts: { extraGas?: bigint; spends?: TokenSpend[]; canLeave?: boolean } = {}): Promise<NetworkFee> {
    const label = await d.labelOf(account);
    const p = await planFor(account, calls, { spends: opts.spends, ...(opts.canLeave ? { leaveFee: () => calls } : {}) }, label);
    if (!p.choice || !p.fee) throw noPayer(label);
    // Self-paid: no sponsor quote (the account sends it itself).
    if (p.choice.payer === 'account-bnb' || !p.info) return p.fee;
    const address = getAddress(account.address);
    const quotes = await Promise.all(p.chunks.map((c) => quote(address, c.map((j) => encodeCall(p.calls[j]!)))));
    const whole = quotes.length > 1 ? sumQuotes(quotes) : quotes[0]!;
    const extra = opts.extraGas ?? 0n;
    // Calls that can't be simulated yet, quoted by gas: every fee scaled with it.
    const q = extra > 0n && whole.gas > 0n ? scaleQuote(whole, whole.gas + extra, whole.gas) : whole;
    // A Max that can leave the fee behind (canLeave) pays from the token it moves: the whole balance counts, not what
    // the estimate's cap left over (the caller decides how much stays once it knows this quote).
    const key = p.choice.token === 'WBNB' ? 'wbnb' : 'usdc';
    const fee = rechoose(opts.canLeave && p.choice.payer === 'account' ? { ...p, use: { ...p.use, [key]: 0n } } : p, q, label);
    if (!fee) throw noPayer(label);
    // The cap is the backend's suggestion for this quote (2x the fee), not clipped to what the estimate left over: a
    // caller sizes what it keeps from the fee (relay.ts keeps 1.2x it) and may fall back to this cap.
    const suggested = fee.payer === 'gas-account' ? q.suggestedMaxCost : fee.payer === 'account' ? (q.fees.find((x) => x.symbol === fee.token)?.suggestedMaxFee ?? 0n) : 0n;
    const max = suggested > fee.amount ? suggested : fee.amount * 2n;
    const { text: _t, detail: _d, ...rest } = fee;
    return fee.payer === 'account' || fee.payer === 'gas-account' ? networkFee({ ...rest, max }, label) : fee;
  }

  async function feeForCalls(account: HDAccount, calls: BatchCall[], opts: { spends?: TokenSpend[]; canLeave?: boolean } = {}): Promise<NetworkFee> {
    const label = await d.labelOf(account);
    const p = await planFor(account, calls, { spends: opts.spends, ...(opts.canLeave ? { leaveFee: () => calls } : {}) }, label);
    if (!p.fee) throw noPayer(label);
    return p.fee;
  }

  return {
    info,
    infoNow: () => lastInfo,
    sendCalls,
    feeFor: feeForCalls,
    quoteLive,
    async plan(index) {
      const account = d.session().subWallet(index);
      const label = await d.labelOf(account);
      const [i, bal, station] = await Promise.all([info(), balancesOf(account.address), d.gasStation ? d.gasStation().catch(() => undefined) : Promise.resolve(undefined)]);
      const price = await gasPrice(i).catch(() => MIN_TIP);
      const terms = termsFromInfo(i, TYPICAL_GAS, price);
      const autoGas = d.autoGas() && station !== false;
      // Who pays without the gas account first: the account's own USDC, WBNB or BNB.
      const own = choosePayer(terms, bal, { usdc: 0n, wbnb: 0n, native: 0n }, { sponsored: !!i, canLeave: false, autoGas: false });
      if (own) return { payer: own.payer, ...(own.token ? { token: own.token } : {}), text: planText(own.payer, own.token, label) };
      // The gas account only while the station is on, and only with credit known to cover the fee's cap: a card never
      // says it pays with $0.00 in it. Not known yet: read now (4 s at most); unreadable: said as such.
      if (autoGas && terms.gasAccount && i) {
        const credit = d.gasBalance?.() ?? (d.gasBalanceRead ? await d.gasBalanceRead().catch(() => undefined) : undefined);
        if (credit === undefined) return { payer: 'gas-account', uncertain: true, text: planText('gas-account', undefined, label, { uncertain: true }) };
        if (credit >= terms.gasAccount.max) {
          const creditUsd = Number(credit) / 1e6;
          return { payer: 'gas-account', creditUsd, text: planText('gas-account', undefined, label, { creditUsd }) };
        }
      }
      return { payer: 'none', text: planText('none', undefined, label) };
    },
    gasless: () => lastInfo !== null,
    async feeReserve(account, token) {
      const i = await info();
      const bal = await balancesOf(account.address);
      const price = await gasPrice(i).catch(() => MIN_TIP);
      const terms = termsFromInfo(i, TYPICAL_GAS, price);
      if (token === 'native') {
        // Its own BNB keeps the fee back unless its USDC or WBNB pays: spending it all would leave only the gas
        // account, which tells the server whose account this is.
        if (!i) return terms.bnb.max;
        const other = (terms.usdc && bal.usdc >= terms.usdc.max) || (terms.wbnb && bal.wbnb >= terms.wbnb.max);
        return other ? 0n : terms.bnb.max;
      }
      const t = getAddress(token);
      if (!i || (t !== USDC && t !== WBNB)) return 0n;
      // The other token, or its own BNB, pays: nothing to keep. Otherwise the fee's cap stays in this token, so the
      // account still pays for itself rather than through the gas account (which links it to the main account).
      const other = t === USDC ? terms.wbnb : terms.usdc;
      const otherHeld = t === USDC ? bal.wbnb : bal.usdc;
      if (other && otherHeld >= other.max) return 0n;
      if (bal.native >= terms.bnb.max) return 0n;
      return (t === USDC ? terms.usdc?.max : terms.wbnb?.max) ?? 0n;
    },
    noteBalances(address, b) {
      cached.set(getAddress(address), { ...b, at: now() });
    },
    balancesOf,
  };
}

export type { Draft };
