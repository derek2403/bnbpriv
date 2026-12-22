import type { Alert, PortfolioApi, PortfolioSummary, Position, Protocol } from '../api.ts';
import { PANCAKE_TESTNET_TOKENS } from './pancakeswap-data.ts';
import { MAIN_ACCOUNT, type ProtocolKey, type ProtocolPosition, type ProtocolState, type ProtocolsApi } from './types.ts';

/**
 * Platform positions for Home and the portfolio (both modes): for every account and each integrated platform it acted
 * in (SubWallet.apps, with the legacy SubWallet.protocol), that platform's adapter reads the account's state (adapter.state(i): live, on the unbatched
 * client and the routed fetch, one sub-wallet per request), and each ProtocolPosition becomes a portfolio Position.
 *
 * - The main account too, for each platform it was used with in main-account mode (deps.mainPlatforms, MAIN_ACCOUNT):
 *   those positions have holder 'main', subWallet MAIN_ACCOUNT (-1) and mainAccount true. They are public and linked
 *   to the user, unlike a sub-wallet's.
 * - One read per tagged sub-wallet, `concurrency` at a time (default 2), each with its own timeout. A platform that
 *   fails or times out lands in `errors`; the others still come back.
 * - Wallet holdings (PancakeSwap's token rows, kind 'swap') are left out by default: the sub-wallet's balances
 *   already count them. Open orders (kind 'order') are left out too: they hold no value of their own.
 * - `testOnly` marks a position whose money is the platform's own faucet money (Aster's test USDT, Predict.fun's test
 *   USDT, Flap's testnet coins, Venus's and PancakeSwap's test tokens). The UI shows these but keeps them out of the
 *   totals (see countedTotals).
 * - `valueUsd` is what the position is worth to the user now (margin plus profit for a perp, the supplied amount for
 *   a loan, minus the debt for a borrow), null when unknown. For a Position it is also (marginUsd ?? sizeUsd) + pnlUsd,
 *   which is how Home already values a position.
 */

/** A platform position. Position-shaped, plus what Home needs to show and total it. */
export interface PlatformPosition extends Omit<Position, 'venue' | 'holder'> {
  /** The platform (also its app id). */
  venue: ProtocolKey;
  /** The sub-wallet that holds it, or 'main' for the main account used in main-account mode (public). */
  holder: { subWallet: number } | 'main';
  /** The sub-wallet's index, or MAIN_ACCOUNT (-1) for the main account. */
  subWallet: number;
  /** Held by the main account (main-account mode): public, linked to the user. */
  mainAccount?: true;
  /** The platform's own words, e.g. "BTCUSDT long", "USDC supplied". */
  label: string;
  /** The adapter's kind ('borrow', 'staking', ...): Position.kind is coarser. */
  platformKind: ProtocolPosition['kind'];
  /** What it is worth to the user now, in USD; null when the platform gives no price. Negative for debt. */
  valueUsd: number | null;
  /** The money in it is the platform's own faucet money: show it, but keep it out of the totals. */
  testOnly: boolean;
  /** A debt (a Venus borrow, minted VAI): sizeUsd and valueUsd are negative. */
  debt?: boolean;
  leverage?: number;
  note?: string;
  /** The adapter's id for it, to find it again in the platform's panel. */
  sourceId: string;
}

export interface PlatformReadError {
  venue: ProtocolKey;
  /** The sub-wallet, or MAIN_ACCOUNT (-1) for the main account. */
  subWallet: number;
  /** Plain words for the UI. */
  message: string;
  error: unknown;
}

export interface ProtocolPositionsResult {
  /** Riskiest first. */
  positions: PlatformPosition[];
  errors: PlatformReadError[];
  /** Every sub-wallet read (or tried), in order. */
  read: { venue: ProtocolKey; subWallet: number; ok: boolean; ms: number }[];
  at: number;
}

/** What the reader needs from the core. */
export interface ProtocolPositionsDeps {
  /**
   * The accounts and the platforms each acted in (the legacy `protocol` tag and SubWallet.apps). Cheap is better:
   * live, the 'subwallets' records ({ index, protocol, apps }) rather than subWallets.list(), which also reads every balance.
   */
  subWallets(): Promise<readonly { index: number; protocol?: Protocol | string; apps?: readonly (Protocol | string)[] }[]>;
  /** The platforms the main account was used with (main-account mode): their positions are read for it too. */
  mainPlatforms?(): Promise<readonly string[]>;
  protocols: Pick<ProtocolsApi, 'has' | 'get'>;
}

export interface ProtocolPositionsOptions {
  /** How many sub-wallets to read at once. Default 2 (each read is its own requests; nothing is batched). */
  concurrency?: number;
  /** Per sub-wallet read. Default 90 s (Aster's reads are several requests through the mixnet). */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Also return wallet holdings (kind 'swap') and open orders (kind 'order'). Default false. */
  include?: { holdings?: boolean; orders?: boolean };
  /** Only these platforms. */
  only?: readonly ProtocolKey[];
  /** Called as each sub-wallet's read finishes, so Home can show positions as they arrive. */
  onRead?(r: { venue: ProtocolKey; subWallet: number; positions: PlatformPosition[]; error?: PlatformReadError }): void;
}

// ------------------------------------------------------------------ test money

/** Platforms whose positions are always faucet money on testnet. */
const ALWAYS_TEST: ReadonlySet<ProtocolKey> = new Set<ProtocolKey>(['aster', 'predictfun', 'flap']);
/** Each platform's own test tokens, by symbol (beyond what the state's balances flag). */
const TEST_SYMBOLS: Partial<Record<ProtocolKey, ReadonlySet<string>>> = {
  pancakeswap: new Set(PANCAKE_TESTNET_TOKENS.map((t) => t.symbol)),
};
const TEST_NOTE = /\btest (token|usdt|margin)|worthless|no real value/i;

const symbolsIn = (label: string) => label.split(/[\s\-·()/:,]+/).filter(Boolean);

/** Whether a position's money is the platform's own faucet money. */
export function isTestMoney(venue: ProtocolKey, p: ProtocolPosition, state?: Pick<ProtocolState, 'balances'>): boolean {
  const hint = (p as ProtocolPosition & { testOnly?: boolean }).testOnly;
  if (typeof hint === 'boolean') return hint;
  if (ALWAYS_TEST.has(venue)) return true;
  if (p.note && TEST_NOTE.test(p.note)) return true;
  const test = new Set<string>(TEST_SYMBOLS[venue] ?? []);
  for (const b of state?.balances ?? []) if (b.testOnly) test.add(b.symbol);
  return symbolsIn(p.label).some((s) => test.has(s));
}

// ------------------------------------------------------------------ reading the display rows

/**
 * The first number in a display value: "$1,234.50" → 1234.5, "−3.20 test USDT" → -3.2, "10x cross" → 10,
 * "None at this margin" → null.
 */
export function numberIn(text: string | undefined): number | null {
  if (!text) return null;
  const m = /([-−]?)\s*\$?\s*([0-9][0-9,]*(?:\.[0-9]+)?|\.[0-9]+)/.exec(text);
  if (!m) return null;
  const n = Number(m[2]!.replace(/,/g, ''));
  if (!Number.isFinite(n)) return null;
  return m[1] ? -n : n;
}

const rowOf = (p: ProtocolPosition, ...labels: string[]) => {
  const want = labels.map((l) => l.toLowerCase());
  return p.rows.find((r) => want.includes(r.label.toLowerCase()))?.value;
};
const rowNumber = (p: ProtocolPosition, ...labels: string[]) => numberIn(rowOf(p, ...labels));

/** Structured fields an adapter may add to a ProtocolPosition later; they win over what the rows say. */
interface Hints {
  side?: Position['side'];
  market?: string;
  sizeUsd?: number;
  marginUsd?: number;
  entryPrice?: number;
  markPrice?: number;
  liquidationPrice?: number;
  leverage?: number;
}

const KIND: Record<ProtocolPosition['kind'], Position['kind'] | null> = {
  perp: 'perp',
  prediction: 'prediction',
  lending: 'lending',
  borrow: 'lending',
  staking: 'liquidity',
  unstaking: 'liquidity',
  other: 'liquidity',
  swap: 'liquidity',
  order: null,
};

const clamp01 = (n: number | undefined) => (n === undefined || !Number.isFinite(n) ? 0 : Math.min(1, Math.max(0, n)));
const finite = (n: number | null | undefined): number | undefined => (n == null || !Number.isFinite(n) ? undefined : n);

/**
 * One ProtocolPosition as a portfolio position. Returns null for what the portfolio leaves out (holdings and orders
 * unless `include` asks for them).
 */
export function toPlatformPosition(
  venue: ProtocolKey,
  subWallet: number,
  p: ProtocolPosition,
  state?: Pick<ProtocolState, 'balances'>,
  include: ProtocolPositionsOptions['include'] = {},
): PlatformPosition | null {
  if (p.kind === 'swap' && !include.holdings) return null;
  if (p.kind === 'order' && !include.orders) return null;
  const h = p as ProtocolPosition & Hints;
  const main = subWallet === MAIN_ACCOUNT;
  const base = {
    id: `${venue}:${main ? 'main' : subWallet}:${p.id}`,
    sourceId: p.id,
    venue,
    holder: main ? ('main' as const) : { subWallet },
    subWallet,
    ...(main ? { mainAccount: true as const } : {}),
    label: p.label,
    platformKind: p.kind,
    kind: KIND[p.kind] ?? ('liquidity' as const),
    risk: clamp01(p.risk),
    testOnly: isTestMoney(venue, p, state),
    ...(p.note ? { note: p.note } : {}),
  };

  if (p.kind === 'perp') {
    // Aster: label "BTCUSDT long", rows Size "0.5 BTC", Entry, Mark, Leverage "10x cross", Margin (isolated), Liquidation.
    const words = p.label.trim().split(/\s+/);
    const last = words.at(-1)?.toLowerCase();
    const side = h.side ?? (last === 'long' || last === 'short' ? last : undefined);
    const sizeText = rowOf(p, 'Size');
    const unit = sizeText?.trim().split(/\s+/)[1];
    const market = h.market ?? (unit && /^[A-Za-z0-9.]+$/.test(unit) ? unit : side ? words.slice(0, -1).join(' ') : p.label);
    const sizeUsd = Math.abs(finite(h.sizeUsd) ?? finite(p.valueUsd) ?? 0);
    const leverage = finite(h.leverage) ?? finite(rowNumber(p, 'Leverage'));
    const marginUsd = finite(h.marginUsd) ?? finite(rowNumber(p, 'Margin')) ?? (leverage && leverage > 0 && sizeUsd ? sizeUsd / leverage : undefined);
    const pnlUsd = finite(p.pnlUsd) ?? 0;
    const entryPrice = finite(h.entryPrice) ?? finite(rowNumber(p, 'Entry', 'Entry price'));
    const markPrice = finite(h.markPrice) ?? finite(rowNumber(p, 'Mark', 'Mark price'));
    const liquidationPrice = finite(h.liquidationPrice) ?? finite(rowNumber(p, 'Liquidation', 'Liquidation price'));
    return {
      ...base,
      market,
      ...(side ? { side } : {}),
      sizeUsd,
      pnlUsd,
      ...(marginUsd !== undefined ? { marginUsd } : {}),
      ...(entryPrice !== undefined ? { entryPrice } : {}),
      ...(markPrice !== undefined ? { markPrice } : {}),
      ...(liquidationPrice !== undefined ? { liquidationPrice } : {}),
      ...(leverage !== undefined ? { leverage } : {}),
      valueUsd: marginUsd !== undefined ? marginUsd + pnlUsd : null,
    };
  }

  if (p.kind === 'prediction') {
    // Predict.fun: label "<question>: <outcome>", value and P&L in the rows (test USDT) with valueUsd null.
    const cut = p.label.lastIndexOf(': ');
    const question = cut > 0 ? p.label.slice(0, cut) : p.label;
    const outcome = cut > 0 ? p.label.slice(cut + 2).trim().toLowerCase() : '';
    const side = h.side ?? (outcome === 'yes' || outcome === 'no' ? outcome : undefined);
    const value = finite(p.valueUsd) ?? finite(rowNumber(p, 'Value now', 'Value'));
    const pnlUsd = finite(p.pnlUsd) ?? finite(rowNumber(p, 'Profit and loss', 'PnL', 'P&L')) ?? 0;
    const sizeUsd = finite(h.sizeUsd) ?? (value !== undefined ? value - pnlUsd : 0);
    return { ...base, market: h.market ?? question, ...(side ? { side } : {}), sizeUsd, pnlUsd, valueUsd: value ?? null };
  }

  // Lending, borrowing, liquidity, farms, held coins: worth their value, no leverage.
  const value = finite(p.valueUsd);
  const debt = p.kind === 'borrow' || (value !== undefined && value < 0);
  const pnlUsd = finite(p.pnlUsd) ?? 0;
  const sizeUsd = finite(h.sizeUsd) ?? (value !== undefined ? value - pnlUsd : 0);
  return {
    ...base,
    market: h.market ?? p.label,
    ...(h.side ? { side: h.side } : {}),
    sizeUsd,
    pnlUsd,
    valueUsd: value ?? null,
    ...(debt ? { debt: true } : {}),
  };
}

/** Every position one state holds, as portfolio positions. */
export function positionsOfState(venue: ProtocolKey, state: ProtocolState, include?: ProtocolPositionsOptions['include']): PlatformPosition[] {
  const out: PlatformPosition[] = [];
  for (const p of state.positions) {
    const x = toPlatformPosition(venue, state.subWallet, p, state, include);
    if (x) out.push(x);
  }
  return out;
}

// ------------------------------------------------------------------ the read

/**
 * Plain words for Home: viem's short message (not its full text, which carries the request body and the sub-wallet's
 * address), first line only, at most 160 characters.
 */
/** "main account" or "sub-wallet 3" (1-based, as the app names them). */
const whose = (subWallet: number) => (subWallet === MAIN_ACCOUNT ? 'main account' : `sub-wallet ${subWallet + 1}`);

const errorText = (e: unknown) => {
  const short = (e as { shortMessage?: unknown } | null)?.shortMessage;
  const text = typeof short === 'string' && short ? short : e instanceof Error ? e.message : String(e);
  const line = text.split('\n')[0]!.trim();
  return (line.length > 160 ? `${line.slice(0, 157)}…` : line) || 'Read failed';
};

function withTimeout<T>(p: Promise<T>, ms: number, signal: AbortSignal | undefined, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const timer = setTimeout(() => {
      done();
      reject(new Error(`${what} took longer than ${Math.round(ms / 1000)} s`));
    }, ms);
    const onAbort = () => {
      done();
      reject(signal!.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        done();
        resolve(v);
      },
      (e) => {
        done();
        reject(e);
      },
    );
  });
}

/**
 * Reads every tagged sub-wallet's platform positions. Never rejects for one platform's failure (see `errors`); rejects
 * only when `deps.subWallets()` fails or `signal` aborts.
 */
export async function allProtocolPositions(deps: ProtocolPositionsDeps, opts: ProtocolPositionsOptions = {}): Promise<ProtocolPositionsResult> {
  const { signal, include, only } = opts;
  const concurrency = Math.max(1, Math.floor(opts.concurrency ?? 2));
  const timeoutMs = opts.timeoutMs ?? 90_000;
  signal?.throwIfAborted();

  const [wallets, mainUsed] = await Promise.all([deps.subWallets(), deps.mainPlatforms?.().catch(() => [] as string[]) ?? []]);
  const jobs: { venue: ProtocolKey; subWallet: number }[] = [];
  // The main account first, once per platform it was used with.
  for (const tag of new Set(mainUsed)) {
    if (!deps.protocols.has(tag) || (only && !only.includes(tag))) continue;
    jobs.push({ venue: tag, subWallet: MAIN_ACCOUNT });
  }
  // Each account once per platform it acted in: the legacy tag first, then SubWallet.apps.
  const seen = new Set<string>();
  for (const w of [...wallets].sort((a, b) => a.index - b.index)) {
    if (!Number.isInteger(w.index) || w.index < 0) continue;
    for (const tag of [w.protocol, ...(w.apps ?? [])]) {
      if (!tag || !deps.protocols.has(tag) || seen.has(`${w.index}:${tag}`)) continue;
      if (only && !only.includes(tag)) continue;
      seen.add(`${w.index}:${tag}`);
      jobs.push({ venue: tag, subWallet: w.index });
    }
  }

  const positions: PlatformPosition[] = [];
  const errors: PlatformReadError[] = [];
  const read: ProtocolPositionsResult['read'] = new Array(jobs.length);
  let next = 0;

  async function worker() {
    while (next < jobs.length) {
      signal?.throwIfAborted();
      const slot = next++;
      const { venue, subWallet } = jobs[slot]!;
      const started = Date.now();
      try {
        const adapter = deps.protocols.get(venue);
        const state = await withTimeout(Promise.resolve().then(() => adapter.state(subWallet)), timeoutMs, signal, `${adapter.meta?.name ?? venue} (${whose(subWallet)})`);
        const list = positionsOfState(venue, { ...state, subWallet }, include);
        positions.push(...list);
        read[slot] = { venue, subWallet, ok: true, ms: Date.now() - started };
        opts.onRead?.({ venue, subWallet, positions: list });
      } catch (e) {
        if (signal?.aborted) throw e;
        const err: PlatformReadError = { venue, subWallet, message: errorText(e), error: e };
        errors.push(err);
        read[slot] = { venue, subWallet, ok: false, ms: Date.now() - started };
        opts.onRead?.({ venue, subWallet, positions: [], error: err });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));

  positions.sort((a, b) => b.risk - a.risk || a.subWallet - b.subWallet || a.id.localeCompare(b.id));
  errors.sort((a, b) => a.subWallet - b.subWallet);
  return { positions, errors, read, at: Date.now() };
}

/**
 * The same read, shared: callers asking while a read runs get that read (Home's summary, positions and alerts ask at
 * once), and a finished read is reused for `ttlMs` (default 20 s). `refresh()` drops the kept result.
 */
export function createProtocolPositionsReader(deps: ProtocolPositionsDeps, opts: Omit<ProtocolPositionsOptions, 'signal' | 'onRead'> & { ttlMs?: number } = {}) {
  const ttl = opts.ttlMs ?? 20_000;
  let running: Promise<ProtocolPositionsResult> | undefined;
  let kept: ProtocolPositionsResult | undefined;
  /** Bumped by refresh(): a read started before it neither is shared nor kept after it. */
  let generation = 0;
  const read = (): Promise<ProtocolPositionsResult> => {
    if (kept && Date.now() - kept.at < ttl) return Promise.resolve(kept);
    if (running) return running;
    const mine = generation;
    const p: Promise<ProtocolPositionsResult> = allProtocolPositions(deps, opts)
      .then((r) => {
        if (mine === generation) kept = r;
        return r;
      })
      .finally(() => {
        if (running === p) running = undefined;
      });
    running = p;
    return p;
  };
  return {
    read,
    positions: async () => (await read()).positions,
    errors: async () => (await read()).errors,
    refresh() {
      generation++;
      kept = undefined;
      running = undefined;
    },
  };
}

// ------------------------------------------------------------------ totals

/** Sums for Home: test money is left out of the totals and reported apart. Unknown values count as 0. */
export function countedTotals(positions: readonly Pick<PlatformPosition, 'valueUsd' | 'pnlUsd' | 'testOnly'>[]) {
  let valueUsd = 0;
  let pnlUsd = 0;
  let testValueUsd = 0;
  let testCount = 0;
  for (const p of positions) {
    if (p.testOnly) {
      testValueUsd += p.valueUsd ?? 0;
      testCount++;
      continue;
    }
    valueUsd += p.valueUsd ?? 0;
    pnlUsd += p.pnlUsd;
  }
  return { valueUsd, pnlUsd, testValueUsd, testCount };
}

export type ProtocolPositionsReader = ReturnType<typeof createProtocolPositionsReader>;

/**
 * A portfolio with the platform positions added, for both modes (wrap live's createPortfolio(...) and the mock's
 * areas.portfolio): positions() lists them with the rest, riskiest first; summary() adds what they are worth, leaving
 * test money out of positionsUsd, totalUsd, pnlUsd and exposure; alerts() adds those near liquidation. A failed platform
 * read never fails the base portfolio (it shows in reader.errors()).
 *
 * platformErrors() says which platforms couldn't be read; refreshPlatforms() drops the kept read (after an action).
 */
export function withProtocolPositions(base: PortfolioApi, reader: Pick<ProtocolPositionsReader, 'read'> & Partial<Pick<ProtocolPositionsReader, 'refresh'>>): PortfolioApi {
  const platform = () => reader.read().then((r) => r.positions, () => [] as PlatformPosition[]);
  return {
    async positions() {
      const [mine, theirs] = await Promise.all([base.positions(), platform()]);
      return [...mine, ...theirs].sort((a, b) => b.risk - a.risk);
    },
    async platformErrors() {
      const r = await reader.read().catch(() => undefined);
      return (r?.errors ?? []).map((e) => ({ venue: e.venue, subWallet: e.subWallet, message: e.message }));
    },
    refreshPlatforms() {
      reader.refresh?.();
      base.refreshPlatforms?.();
    },
    async summary(): Promise<PortfolioSummary> {
      const [s, theirs] = await Promise.all([base.summary(), platform()]);
      const t = countedTotals(theirs);
      const exposure = new Map(s.exposure.map((e) => [e.asset, e.usd]));
      for (const p of theirs) {
        if (p.testOnly || p.kind !== 'perp') continue;
        exposure.set(p.market, (exposure.get(p.market) ?? 0) + (p.side === 'short' ? -p.sizeUsd : p.sizeUsd));
      }
      return {
        ...s,
        totalUsd: s.totalUsd + t.valueUsd,
        positionsUsd: s.positionsUsd + t.valueUsd,
        pnlUsd: s.pnlUsd + t.pnlUsd,
        exposure: [...exposure].map(([asset, usd]) => ({ asset, usd })).filter((e) => e.usd !== 0).sort((a, b) => Math.abs(b.usd) - Math.abs(a.usd)),
      };
    },
    async alerts(): Promise<Alert[]> {
      const [mine, theirs] = await Promise.all([base.alerts(), platform()]);
      const more = theirs
        .filter((p) => p.risk >= 0.6)
        .map((p): Alert => ({
          id: `risk-${p.id}`,
          level: p.risk >= 0.85 ? 'danger' : 'warning',
          message: `${p.label} (${whose(p.subWallet)}) is ${Math.round(p.risk * 100)}% of the way to liquidation${p.liquidationPrice ? ` (${p.liquidationPrice.toFixed(2)})` : ''}`,
          positionId: p.id,
          at: Date.now(),
        }));
      return [...mine, ...more];
    },
  };
}
