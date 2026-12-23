import { getAddress, type PublicClient } from 'viem';

import type { AccountRef, ActionOptions, Address, EnsureGasResult, GasApi, GasInfo, Hex, PaymentsApi, PlannedSignature } from '../api.ts';
import { GasAccountEmptyError } from '../api.ts';
import { ASSETS } from '../chain.ts';
import { registerContracts, type ContractCall, type Draft } from '../confirm.ts';
import { confidentialAssetAbi } from '../generated/abis.ts';
import {
  advanceOptions,
  ADVANCE_EVERY_MS,
  DEFAULT_MAX_ADVANCE_WEI,
  dripNonce,
  dripOptions,
  gasAccountTyped,
  gasAdvanceTyped,
  gasDripTyped,
  gasJson,
  gasPlanned,
  markPlanned,
  withAdvance,
  MAIN_GAS_MARGIN,
  MAIN_GAS_UNITS,
  NoMainGasError,
  parseGasAccount,
  parseGasInfo,
  planMainGasFrom,
  topUpIntent,
  waitText,
  type LaterGas,
  type MainGasCall,
  type MainGasPlan,
} from '../gas.ts';
import type { LiveModuleDeps } from './deps.ts';
import { offerGasPrice, readGasPrices } from './gasPrice.ts';

/**
 * The prepaid gas account, live (api.ts GasApi; wire format in ../gas.ts). Top-ups are confidential USDC transfers
 * to the station; drips are BNB the station sends one of this wallet's accounts, signed for by the main account.
 */

/** GET /gas/info is cached this long (the BNB price in it moves slowly). */
const INFO_TTL_MS = 60_000;
/** How long a drip or advance request may stay valid. */
const DRIP_DEADLINE_S = 600;
/** The main account's BNB and the gas price, reused this long by the planner (a write clears it). */
const MAIN_READ_TTL_MS = 15_000;
/** Tries to get a top-up credited right after it is mined (the station decrypts the amount first). */
const TOPUP_TRIES = 3;
const TOPUP_RETRY_MS = 5_000;
const ZERO_HANDLE = `0x${'0'.repeat(64)}` as Hex;
/** balanceNow's read of the gas account gives up after this long (a fee line then says it couldn't check). */
const BALANCE_NOW_TIMEOUT_MS = 4_000;
/** GET /gas/info waits at most this long for the network's gas price it carries (GasInfo.gasPriceWei). */
const PRICE_WAIT_MS = 2_000;

/**
 * Which fetch each backend call goes through (the network modes, routing.ts): `fetch` is route 'main' (the main
 * account: /gas/account, /gas/topup, /gas/advance, a drip to the main account), `publicFetch` route 'public'
 * (GET /gas/info names nobody), `accountFetch` route 'account' (a drip to one of the user's accounts: it names that
 * account, so it goes through Nym in Balanced and Maximum). Both are required: no fallback to `fetch`.
 */
type GasRoute = 'public' | 'main' | 'account';

export interface GasDeps extends Pick<LiveModuleDeps, 'publicClient' | 'soloClient' | 'session' | 'records' | 'backendUrl' | 'fetch' | 'gate' | 'zama'> {
  /** Route 'public' (GET /gas/info). */
  publicFetch: typeof fetch;
  /** Route 'account' (a drip to a sub-wallet or a receive address). */
  accountFetch: typeof fetch;
  /** payments.send: the top-up is a confidential transfer like any other. */
  send: PaymentsApi['send'];
  /** Waits between top-up credit tries (tests pass a fast one). */
  sleep?: (ms: number) => Promise<void>;
  /** SnapConfig.autoGas (the planner offers the gas station only with it on). */
  autoGas?: () => boolean;
  /** The private USDC balance (a recent read is fine), for a top-up the planner puts first. */
  privateUsdc?: () => Promise<bigint>;
}


/** What the planner reads first (one batched round trip for the main account). */
export interface MainRead {
  /** The network's quoted gas price (eth_gasPrice). */
  quoted: bigint;
  /** The price a main-account transaction offers (gasPrice.ts offerGasPrice): what plans multiply by. */
  offer: bigint;
  balance: bigint;
}

export interface PlanOptions {
  /** BNB the action sends with its calls. */
  value?: bigint;
  /** Private USDC the action spends (a top-up must leave it). */
  spendUsdc?: bigint;
  /** Planning the gas top-up itself. */
  forTopUp?: boolean;
  /**
   * Use the gas account's balance as last read in this session when there is one (no POST /gas/account): a move back's
   * plan for the main account's later withdrawals, so no main-account request goes out the moment an account acts.
   */
  knownAccount?: boolean;
}

interface GasRecord {
  /** Top-ups sent but not credited yet. */
  pending: Hex[];
}

/** Plans a main-account action's network fee before its sheet (createLive's mainGas). */
export interface MainGas {
  /**
   * Plans the gas for `calls`. Throws NoMainGasError when nothing can pay. Returns the options to ask and send with (the
   * intent with the gas steps first), the sheet's fee lines, and `prepare`, to run once the sheet is confirmed (a
   * top-up first; nothing for the other plans).
   */
  plan(
    calls: readonly MainGasCall[],
    opts: ActionOptions | undefined,
    o: { title: string; own: PlannedSignature[]; value?: bigint; spendUsdc?: bigint; /** What a failed top-up leaves unsent, e.g. "Nothing was sent to the relay." */ nothing?: string },
  ): Promise<{ opts: ActionOptions | undefined; extra?: Partial<Draft>; plan?: MainGasPlan; prepare: (opts?: ActionOptions) => Promise<void> }>;
  /** Gate.ahead with the plan's fee lines instead of the generic estimate. */
  ahead(account: { address: Address }, call: ContractCall, opts: ActionOptions | undefined, extra?: Partial<Draft>): Promise<ActionOptions | undefined>;
  /**
   * The main account's later transactions an action sets going (a move back's withdrawals, one per token), planned
   * before that action's sheet (gas.ts laterGasLines / laterGasOf): the sheet's words and what it confirms, to store
   * with the tickets. Uses the gas account as last read when there is one. Undefined when it couldn't be planned in
   * time: the sheet says nothing more and nothing is pre-confirmed (a background withdrawal then drips or asks).
   */
  later(calls: readonly MainGasCall[]): Promise<{ lines: string[]; confirmed?: LaterGas; plan: MainGasPlan } | undefined>;
  /**
   * Before one of those later transactions, with no sheet: plans its fee again (fresh reads) and runs what the sheet
   * confirmed, a top-up first (at most `confirmed.topUpUsdc`, once per batch: `claim` records it before anything is
   * sent and answers false when it was used already) or a drip. Returns the options to send it with, pre-confirmed for
   * exactly those steps and `o.step`. Throws LaterGasError (plain words, nothing sent) when nothing can pay or it would
   * need more than was confirmed.
   */
  runLater(
    confirmed: LaterGas | undefined,
    calls: readonly MainGasCall[],
    o: { title: string; step: PlannedSignature; claim: () => Promise<boolean>; /** Undoes `claim` when the top-up never went out. */ release?: () => Promise<void>; nothing: string },
  ): Promise<ActionOptions>;
}

export interface LiveGas extends GasApi {
  /**
   * For the write path: a drip for an account whose balance was just read, under options that pre-confirm it.
   * Skips the balance read ensureGas makes.
   */
  drip(ref: AccountRef, wantWei: bigint, balance: bigint, opts?: ActionOptions): Promise<EnsureGasResult>;
  /** The gas account's balance as last read or charged in this session (micro-USD), or undefined. No network. */
  lastBalance(): bigint | undefined;
  /** A balance the station answered elsewhere (a sponsored batch it charged). */
  noteBalance(balance: bigint): void;
  /** Whether the station is on, as GET /gas/info last said; undefined before the first answer. No network. */
  stationOn(): boolean | undefined;
  /**
   * BNB for a main account that has none (and a gas account that can't pay a drip): the station sends `wantWei`
   * (at most GasInfo.maxAdvanceWei) and books it as debt, repaid first from the next top-up. Signed by the main
   * account (GasAdvance): no sheet when the action's plan has the step (ADVANCE_STEP), else its own.
   */
  advance(wantWei: bigint, opts?: ActionOptions): Promise<{ hash: Hex; amount: bigint; debt?: bigint }>;
  /**
   * How a main-account action's network fee gets paid, read before its sheet (gas.ts planMainGasFrom): `wantWei` is
   * the BNB it needs at the main address with margin; `o.minWei` the least it could do with, `o.feeWei` the fees alone.
   */
  planMainGas(wantWei: bigint, o?: PlanOptions & { minWei?: bigint; feeWei?: bigint; read?: MainRead }): Promise<MainGasPlan>;
  /** planMainGas for these calls, sized from their gas (gas.ts MAIN_GAS_UNITS) at the gas price offered now. */
  planFor(calls: readonly MainGasCall[], o?: PlanOptions): Promise<MainGasPlan>;
  /** The main account's BNB and the gas price, kept MAIN_READ_TTL_MS. Starts the read early (a form being filled). */
  mainRead(): Promise<MainRead>;
  /** A main-account transaction went out: the next plan reads its BNB again. */
  forgetMainRead(): void;
  /**
   * The gas account's spendable credit (balance less any advance owed, micro-USD): the one last read or charged in
   * this session, else POST /gas/account (route main) capped at 4 s. Undefined when it couldn't be read. For an
   * account card's fee line, which must never say the gas account pays when it holds nothing (sponsor.ts plan).
   */
  balanceNow(): Promise<bigint | undefined>;
}

export function createGas(d: GasDeps): LiveGas {
  /** The last balance seen, per main account. */
  let known: { main: Address; balance: bigint; debt?: bigint; lastAdvanceAt?: number } | undefined;
  const mainNow = () => {
    try {
      return d.session().main.address;
    } catch {
      return undefined;
    }
  };
  const remember = (balance: bigint | undefined, debt?: bigint, lastAdvanceAt?: number) => {
    const m = mainNow();
    if (!m || balance === undefined) return;
    const was = known?.main === m ? known : undefined;
    const advancedAt = lastAdvanceAt ?? was?.lastAdvanceAt;
    known = {
      main: m,
      balance,
      ...(debt !== undefined ? { debt } : was?.debt !== undefined ? { debt: was.debt } : {}),
      ...(advancedAt !== undefined ? { lastAdvanceAt: advancedAt } : {}),
    };
  };
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const main = () => d.session().main;
  const addressOf = (ref: AccountRef): Address => {
    const s = d.session();
    if (ref.kind === 'main') return s.main.address;
    if (!Number.isInteger(ref.index) || ref.index < 0) throw new Error('No such account');
    return ref.kind === 'subWallet' ? s.subWallet(ref.index).address : s.receive(ref.index).address;
  };
  /** Batched reads for the main account only: anything naming another address goes alone (deps.ts). */
  const clientOf = (ref: AccountRef): PublicClient => (ref.kind === 'main' ? d.publicClient : d.soloClient);

  const fetchOf = (route: GasRoute): typeof fetch =>
    route === 'public' ? d.publicFetch : route === 'account' ? d.accountFetch : d.fetch;

  async function call(path: string, body?: unknown, route: GasRoute = 'main'): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await fetchOf(route)(`${d.backendUrl}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
      body: body === undefined ? undefined : gasJson(body),
    });
    const parsed = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: res.status, body: parsed ?? {} };
  }
  const failure = (r: { status: number; body: Record<string, unknown> }) =>
    typeof r.body.error === 'string' ? r.body.error : `The gas station answered ${r.status}`;

  let cached: { at: number; info: Promise<GasInfo> } | undefined;
  /** The station's on/off as last answered (sponsored batches don't offer the gas account while it is off). */
  let lastEnabled: boolean | undefined;
  function info(): Promise<GasInfo> {
    if (cached && Date.now() - cached.at < INFO_TTL_MS) return cached.info;
    // The network's gas price rides along (public: it names nobody), for "about N transactions"; never waited on long.
    const price = Promise.race([
      offerGasPrice(d.publicClient).catch(() => undefined),
      new Promise<undefined>((resolve) => setTimeout(resolve, PRICE_WAIT_MS, undefined)),
    ]);
    const p = Promise.all([call('/gas/info', undefined, 'public'), price]).then(([r, gasPriceWei]) => {
      if (r.status !== 200) throw new Error(failure(r));
      const i = parseGasInfo(r.body);
      lastEnabled = i.enabled;
      registerContracts([{ address: i.station, name: 'SNAP! gas station' }]);
      return typeof gasPriceWei === 'bigint' ? { ...i, gasPriceWei } : i;
    });
    cached = { at: Date.now(), info: p };
    p.catch(() => (cached = undefined));
    return p;
  }

  /** A GasAccount signature by the main account (moves nothing, so no sheet): proves the wallet asks for its own account. */
  async function accountAuth() {
    const m = main();
    const ts = BigInt(Math.floor(Date.now() / 1000));
    return { main: m.address, ts: Number(ts), signature: await m.signTypedData(gasAccountTyped(m.address, ts)) };
  }
  const uint = (v: unknown) => (typeof v === 'string' && /^\d+$/.test(v)) || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) ? BigInt(v) : undefined;

  /**
   * POST /gas/topup for one sent transfer. The station credits each hash once (`credited` is false when it already
   * had), so asking again is safe; signed, the answer names the amount and the balance.
   */
  async function credit(hash: Hex): Promise<{ ok: boolean; amount?: bigint; balance?: bigint; debt?: bigint; repaid?: bigint }> {
    const r = await call('/gas/topup', { ...(await accountAuth()), hash });
    if (r.status !== 200) return { ok: false };
    return { ok: true, amount: uint(r.body.amount), balance: uint(r.body.balance), debt: uint(r.body.debt), repaid: uint(r.body.repaid) };
  }

  const pendingList = () => d.records.load<GasRecord>('gas', { pending: [] }).then((r) => r.pending);
  const setPending = (change: (list: Hex[]) => Hex[]) => d.records.update<GasRecord>('gas', { pending: [] }, (r) => ({ ...r, pending: change(r.pending) }));

  /** Which of this wallet's accounts an address is, from the local records. */
  async function accountsByAddress() {
    const s = d.session();
    const [subs, receives] = await Promise.all([
      d.records.load<{ index: number; label?: string }[]>('subwallets', []).catch(() => []),
      d.records.load<{ index: number; label?: string }[]>('receive', []).catch(() => []),
    ]);
    const m = new Map<Address, AccountRef & { label?: string }>([[s.main.address, { kind: 'main' }]]);
    for (const r of subs) m.set(s.subWallet(r.index).address, { kind: 'subWallet', index: r.index, label: r.label });
    for (const r of receives) m.set(s.receive(r.index).address, { kind: 'receive', index: r.index, label: r.label });
    return m;
  }

  /** One drip per account at a time: two transactions from the same account at once share it. */
  const dripping = new Map<Address, Promise<EnsureGasResult>>();
  function drip(ref: AccountRef, wantWei: bigint, balance: bigint, opts?: ActionOptions): Promise<EnsureGasResult> {
    if (balance >= wantWei) return Promise.resolve({ toppedUp: false });
    const to = addressOf(ref);
    const running = dripping.get(to);
    if (running) return running;
    const p = dripOnce(ref, to, wantWei, balance, opts).finally(() => dripping.delete(to));
    dripping.set(to, p);
    return p;
  }

  async function dripOnce(ref: AccountRef, to: Address, wantWei: bigint, balance: bigint, opts?: ActionOptions): Promise<EnsureGasResult> {
    const i = await info();
    const want = wantWei > i.maxDripWei ? i.maxDripWei : wantWei;
    if (balance >= want) return { toppedUp: false };
    const m = main();
    const message = { main: m.address, to, wantWei: want, nonce: dripNonce(), deadline: BigInt(Math.floor(Date.now() / 1000) + DRIP_DEADLINE_S) };
    const typed = gasDripTyped(message);
    // A drip asked on its own gets its own sheet; inside an action, a planned GasDrip step (or a follow-up) covers it.
    await d.gate.typedData(m, typed, dripOptions(opts, ref, to, want));
    opts?.onProgress?.({ step: 'sending', detail: 'Getting the network fee from your gas account' });
    const signature = await m.signTypedData(typed);
    // A drip to one of the user's accounts names both it and the main account (the consented exception the sheet
    // states): it goes on the account route, so no RPC or server sees it next to this device's IP in Balanced.
    const r = await call('/gas/drip', { ...message, deadline: Number(message.deadline), signature }, ref.kind === 'main' ? 'main' : 'account');
    // 200 with no hash: the account already held enough, so nothing was sent or charged.
    if (r.status === 200 && r.body.hash === null) return { toppedUp: false, balanceUsd: uint(r.body.balance) === undefined ? undefined : Number(r.body.balance) / 1e6 };
    if (r.status !== 200 || typeof r.body.hash !== 'string') {
      const text = failure(r);
      // The station answers 402 when the gas account can't pay (its message says the same as the error's).
      if (r.status === 402) throw new GasAccountEmptyError();
      throw new Error(`The gas station couldn't send the network fee: ${text}`);
    }
    const hash = r.body.hash as Hex;
    // The station waited for its receipt; this wallet's RPC may lag behind it, and the transaction that follows is
    // simulated against it.
    await clientOf(ref).waitForTransactionReceipt({ hash });
    const cost = r.body.cost;
    const left = r.body.balance;
    return {
      toppedUp: true,
      hash,
      sentWei: typeof r.body.sentWei === 'string' || typeof r.body.sentWei === 'number' ? BigInt(r.body.sentWei) : undefined,
      costUsd: typeof cost === 'string' || typeof cost === 'number' ? Number(cost) / 1e6 : undefined,
      balanceUsd: typeof left === 'string' || typeof left === 'number' ? Number(left) / 1e6 : undefined,
    };
  }

  // ---------------------------------------------------------------- the main account's gas (no EIP-7702)

  let mainCache: { main: Address; at: number; read: Promise<MainRead> } | undefined;
  /**
   * The gas price (quoted and offered: gasPrice.ts) and the main account's BNB: one JSON-RPC batch on the main
   * account's client, kept briefly.
   */
  function mainRead(): Promise<MainRead> {
    const m = main().address;
    if (mainCache && mainCache.main === m && Date.now() - mainCache.at < MAIN_READ_TTL_MS) return mainCache.read;
    const read = Promise.all([readGasPrices(d.publicClient), d.publicClient.getBalance({ address: m })]).then(([prices, balance]) => ({ ...prices, balance }));
    const kept = { main: m, at: Date.now(), read };
    mainCache = kept;
    read.catch(() => {
      if (mainCache === kept) mainCache = undefined;
    });
    return read;
  }
  const forgetMainRead = () => void (mainCache = undefined);

  /** The gas account's balance, debt and last advance alone (POST /gas/account): no pending credits, no names. */
  async function balanceAndDebt(): Promise<{ balance: bigint; debt: bigint; lastAdvanceAt?: number }> {
    // A top-up sent earlier but not credited yet (the station was still reading it) is asked for first, so a plan
    // never puts a second top-up first for money already on its way. Usually none: a local read only.
    for (const hash of await pendingList().catch(() => [] as Hex[])) {
      if ((await credit(hash).catch(() => ({ ok: false }))).ok) await setPending((l) => l.filter((h) => h !== hash));
    }
    const r = await call('/gas/account', await accountAuth());
    if (r.status !== 200) throw new Error(failure(r));
    const { balance, debt, lastAdvanceAt } = parseGasAccount(r.body, () => undefined);
    remember(balance, debt, lastAdvanceAt);
    return { balance, debt, ...(lastAdvanceAt !== undefined ? { lastAdvanceAt } : {}) };
  }

  async function planMainGas(wantWei: bigint, o: PlanOptions & { minWei?: bigint; feeWei?: bigint; read?: MainRead } = {}): Promise<MainGasPlan> {
    const read = o.read ?? (await mainRead());
    // The network's price with a small margin (gasPrice.ts), not twice the quoted one: drips and advances are sized
    // from it, so they no longer drain the gas account ten times faster than the chain charges.
    const gasPriceWei = read.offer;
    const base = { wantWei, minWei: o.minWei ?? wantWei, feeWei: o.feeWei ?? 0n, balance: read.balance, gasPriceWei, autoGas: d.autoGas ? d.autoGas() : true, spendUsdc: o.spendUsdc, forTopUp: o.forTopUp };
    // Enough BNB: nothing more is read (the common case costs the one batched read above).
    if (read.balance >= wantWei) return planMainGasFrom(base);
    if (!base.autoGas) return planMainGasFrom(base);
    // Short: the station's terms, the gas account and the private USDC, at once. A read that fails counts as unknown.
    const kept =
      o.knownAccount && known && known.main === mainNow()
        ? { balance: known.balance, debt: known.debt ?? 0n, ...(known.lastAdvanceAt !== undefined ? { lastAdvanceAt: known.lastAdvanceAt } : {}) }
        : undefined;
    const [i, ga, usdc] = await Promise.all([
      info().catch(() => undefined),
      kept ? Promise.resolve(kept) : balanceAndDebt().catch(() => undefined),
      o.forTopUp || !d.privateUsdc ? Promise.resolve(undefined) : d.privateUsdc().catch(() => undefined),
    ]);
    return planMainGasFrom({ ...base, info: i, gasAccount: ga, privateUsdc: usdc });
  }

  async function planFor(calls: readonly MainGasCall[], o: PlanOptions = {}): Promise<MainGasPlan> {
    const read = await mainRead();
    const units = calls.reduce((t, c) => t + MAIN_GAS_UNITS[c], 0n);
    const feeWei = units * read.offer;
    const value = o.value ?? 0n;
    return planMainGas(value + (feeWei * MAIN_GAS_MARGIN.num) / MAIN_GAS_MARGIN.den, { ...o, minWei: value + feeWei, feeWei, read });
  }

  /** A refusal's retryAt in ms (the station sends ms; seconds are accepted too). */
  const retryAtOf = (r: { body: Record<string, unknown> }) => {
    const at = typeof r.body.retryAt === 'number' ? r.body.retryAt : undefined;
    return at === undefined ? undefined : at < 1e12 ? at * 1000 : at;
  };
  /**
   * When a 429 is the one-advance-per-day limit (backend gasBook admitAdvance: "had an advance in the last 24
   * hours"), the time it ends (ms); undefined for the short waits (one in flight, the hourly cap).
   */
  function dailyRetryAt(r: { status: number; body: Record<string, unknown> }): number | undefined {
    if (r.body.code !== 'rate-limited' && r.status !== 429) return undefined;
    const at = retryAtOf(r);
    const said = typeof r.body.error === 'string' ? r.body.error : '';
    if (/24 hours|last day/i.test(said)) return at ?? Date.now() + ADVANCE_EVERY_MS;
    return at !== undefined && at - Date.now() > 60 * 60_000 ? at : undefined;
  }

  /** The station's answer to an advance it refused, in plain words. */
  function advanceFailure(r: { status: number; body: Record<string, unknown> }): string {
    const code = r.body.code;
    const said = typeof r.body.error === 'string' ? r.body.error : typeof r.body.reason === 'string' ? r.body.reason : undefined;
    if (code === 'nonce-used') return 'The gas station had already seen this request: try again';
    if (code === 'advance-outstanding' || (r.status === 409 && !code)) return "The gas station's last advance to this wallet isn't repaid yet: add BNB to your main account";
    if (code === 'not-eligible' || r.status === 402) return `The gas station can't advance BNB to this wallet${said ? `: ${said}` : ''}`;
    if (code === 'rate-limited' || r.status === 429) {
      // Its usual reason: this wallet had its one advance of the day. Not "busy" then, and not minutes.
      const daily = dailyRetryAt(r);
      if (daily !== undefined) return `The gas station already advanced BNB to this wallet in the last day: add BNB to your main account, or try again in ${waitText(daily)}`;
      const at = retryAtOf(r);
      return `The gas station is busy: try again ${at ? `in ${waitText(at)}` : 'later'}, or add BNB to your main account`;
    }
    if (code === 'off' || r.status === 503) return `The gas station can't advance BNB right now${said ? ` (${said})` : ''}: add BNB to your main account, or try again later`;
    return failure(r);
  }

  async function advance(wantWei: bigint, opts?: ActionOptions): Promise<{ hash: Hex; amount: bigint; debt?: bigint }> {
    const i = await info();
    const max = i.maxAdvanceWei ?? DEFAULT_MAX_ADVANCE_WEI;
    const want = wantWei > max ? max : wantWei;
    const m = main();
    const message = { main: m.address, wantWei: want, nonce: dripNonce(), deadline: BigInt(Math.floor(Date.now() / 1000) + DRIP_DEADLINE_S) };
    const typed = gasAdvanceTyped(message);
    // Planned in the action's sheet (ADVANCE_STEP): no second sheet. Asked on its own: a sheet of its own.
    await d.gate.typedData(m, typed, advanceOptions(opts, want));
    opts?.onProgress?.({ step: 'signing', detail: 'The gas station is advancing the BNB for the network fee' });
    const signature = await m.signTypedData(typed);
    const r = await call('/gas/advance', { ...message, deadline: Number(message.deadline), signature });
    if (r.status !== 200 || typeof r.body.hash !== 'string') {
      // Refused for the daily limit: the next plan doesn't offer an advance again before it ends.
      const again = dailyRetryAt(r);
      if (again !== undefined && known && known.main === m.address) known = { ...known, lastAdvanceAt: again - ADVANCE_EVERY_MS };
      // The code and reason stay on the error: the write path drips instead on 'gas-account-covers' (live/index.ts).
      throw Object.assign(new Error(advanceFailure(r)), {
        ...(typeof r.body.code === 'string' ? { code: r.body.code } : {}),
        ...(typeof r.body.reason === 'string' ? { reason: r.body.reason } : {}),
      });
    }
    const hash = r.body.hash as Hex;
    // The station waited for its receipt; this wallet's RPC may lag, and the top-up that follows is simulated on it.
    await d.publicClient.waitForTransactionReceipt({ hash });
    forgetMainRead();
    const debt = uint(r.body.debt);
    if (known && known.main === m.address) known = { ...known, ...(debt !== undefined ? { debt } : {}), lastAdvanceAt: Date.now() };
    return { hash, amount: uint(r.body.amount) ?? want, ...(debt !== undefined ? { debt } : {}) };
  }

  return {
    info,
    drip,
    advance,
    planMainGas,
    planFor,
    mainRead,
    forgetMainRead,
    lastBalance: () => (known && known.main === mainNow() ? known.balance : undefined),
    async balanceNow() {
      const free = (k: { balance: bigint; debt?: bigint }) => (k.debt && k.debt > 0n ? (k.balance > k.debt ? k.balance - k.debt : 0n) : k.balance);
      if (known && known.main === mainNow()) return free(known);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), BALANCE_NOW_TIMEOUT_MS)));
      const read = (async () => {
        const r = await call('/gas/account', await accountAuth());
        if (r.status !== 200) return undefined;
        const { balance, debt, lastAdvanceAt } = parseGasAccount(r.body, () => undefined);
        remember(balance, debt, lastAdvanceAt);
        return free({ balance, debt });
      })().catch(() => undefined);
      try {
        return await Promise.race([read, timeout]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
    stationOn: () => lastEnabled,
    noteBalance: remember,
    async account() {
      // Top-ups whose credit was missed (closed tab, network) are asked for again first.
      for (const hash of await pendingList()) {
        if ((await credit(hash).catch(() => ({ ok: false }))).ok) await setPending((l) => l.filter((h) => h !== hash));
      }
      const r = await call('/gas/account', await accountAuth());
      if (r.status !== 200) throw new Error(failure(r));
      const accounts = await accountsByAddress();
      const { balance, debt, history, lastAdvanceAt } = parseGasAccount(r.body, (to) => accounts.get(getAddress(to)));
      remember(balance, debt, lastAdvanceAt);
      return { balance, balanceUsd: Number(balance) / 1e6, history, pending: (await pendingList()).length, ...(debt > 0n ? { debt } : {}) };
    },
    async topUp(amount, opts) {
      const i = await info();
      if (amount < i.minTopUp) throw new Error(`Top up at least ${Number(i.minTopUp) / 1e6} USDC`);
      const m = main();
      const token = ASSETS.USDC.confidential;
      // The top-up's own network fee, planned before its sheet: the main account's BNB, a drip from what is left in the
      // gas account, or (no BNB at all) an advance the top-up repays. Inside an action, the action planned it already.
      let o: ActionOptions = { ...opts };
      if (!gasPlanned(opts)) {
        const plan = await planFor(['confidentialTransfer'], { forTopUp: true });
        if (plan.kind === 'none') throw new NoMainGasError(plan.reason);
        const advanceIt = plan.kind === 'topup-first';
        o = { ...o, intent: opts?.intent ?? topUpIntent(amount, i.station, { advance: advanceIt, drip: plan.kind === 'drip' }) };
        if (advanceIt) o = withAdvance(o, plan.advanceWei);
      }
      o = markPlanned(o);
      // Checked first: a confidential transfer above the balance moves zero, and the station would credit nothing.
      opts?.onProgress?.({ step: 'decrypting', detail: 'Checking your private balance' });
      const handle = (await d.publicClient.readContract({ address: token, abi: confidentialAssetAbi, functionName: 'confidentialBalanceOf', args: [m.address] })) as Hex;
      const have = handle === ZERO_HANDLE ? 0n : (await d.zama.decrypt(m, token, [handle]))[0]!;
      if (amount > have) throw new Error(`Not enough private USDC: you have ${Number(have) / 1e6}`);
      const { hash } = await d.send('USDC', i.station, amount, { ...o, intent: o.intent ?? topUpIntent(amount, i.station) });
      await setPending((l) => [...l, hash]);
      opts?.onProgress?.({ step: 'decrypting', detail: 'The gas station is reading the amount' });
      for (let n = 0; n < TOPUP_TRIES; n++) {
        const c = await credit(hash).catch(() => ({ ok: false as const, balance: undefined }));
        if (c.ok) {
          remember(c.balance, c.debt);
          await setPending((l) => l.filter((h) => h !== hash));
          return { hash, credited: true, amount: c.amount, ...(c.repaid !== undefined ? { repaid: c.repaid } : {}), balanceUsd: c.balance === undefined ? undefined : Number(c.balance) / 1e6 };
        }
        if (n < TOPUP_TRIES - 1) await sleep(TOPUP_RETRY_MS);
      }
      return { hash, credited: false };
    },
    async ensureGas(ref, wantWei, opts) {
      const balance = await clientOf(ref).getBalance({ address: addressOf(ref) });
      return drip(ref, wantWei, balance, opts);
    },
  };
}
