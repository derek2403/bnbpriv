import { BaseError, ContractFunctionRevertedError, getAddress, parseEventLogs, type HDAccount } from 'viem';

import type { ActionOptions, Address, Hex, PerpMarket, PerpsApi, Position } from '../api.ts';
import { ASSETS } from '../chain.ts';
import { PLACEHOLDER_HANDLE } from '../confirm.ts';
import deployment from '../generated/deployment-97.json' with { type: 'json' };
import { confidentialAssetAbi, priceFeedAbi, snapPerpsAbi } from '../generated/abis.ts';
import type { LiveModuleDeps } from './deps.ts';

/**
 * Native perps, live (SnapPerps, docs/ARCHITECTURE.md, section 6.2).
 *
 * An order's size, side, margin, limit price, stop-loss and take-profit are encrypted together for the perps
 * contract and the main account, in one input proof, and the margin is pulled from the private cUSDC balance
 * (the perps contract is made an operator once). The keeper on the SNAP! backend fills orders and closes
 * positions through one-bit checks; this module never needs it to be trusted: the trader can settle a requested
 * close alone (see `close`).
 *
 * Stop-loss and take-profit are stored as two neutral triggers so the side stays hidden: close when the price is
 * at or below `lower`, or at or above `upper`. For a long, the stop-loss is `lower` and the take-profit `upper`;
 * for a short, the other way round. An unused trigger is 0 (lower) or the largest uint64 (upper).
 */

export const PERPS = getAddress(deployment.perps);
const FEED = getAddress(deployment.reused.priceFeed);
const CUSDC = getAddress(ASSETS.USDC.confidential);

const ONE = 1n << 20n; // Q20: the contract's 100%
const MAX_U64 = (1n << 64n) - 1n;
const MAX_SIZE = 1n << 42n;
const MIN_MARGIN = 10_000_000n; // 10 USDC
const MAX_CHECK_AGE = 180n;
const MAX_PRICE_AGE = 300n;
const OPERATOR_SECONDS = 365 * 86_400;
const ZERO_HANDLE = `0x${'0'.repeat(64)}` as Hex;
/** Stand-ins for real assets on testnet. */
const TEST_ONLY = new Set(['NVDA', 'TSLA']);
const Status = { None: 0, Resting: 1, Open: 2, Closing: 3, Closed: 4, Cancelled: 5 } as const;

/** A listed market's fixed terms (SnapPerps.Market). Rates are Q20 (`ONE` = 100%) except the borrow rate, Q64. */
export interface PerpTerms {
  symbol: string;
  openingPaused: boolean;
  maxLeverage: number;
  maintenanceRate: bigint;
  tradingFeeRate: bigint;
  borrowRatePerSecond: bigint;
}

/** What the trader can read of a position: public fields plus their own decrypted values. Money 6 decimals, prices 8. */
export interface PerpState {
  isLong: boolean;
  size: bigint;
  margin: bigint;
  entryPrice: bigint;
  openedAt: bigint;
}

// ---------------------------------------------------------------- pure maths (mirrors SnapPerps._equity)

const clamp = (rate: bigint) => (rate > ONE ? ONE : rate);

/**
 * The two sides of a position's value at `price`, in Q20 money, exactly as the contract computes them: `credit`
 * is margin plus profit (capped at 100% of size), `debit` is loss plus both trading fees, borrowing since the
 * open, and `extraRate` of the size. The contract liquidates when `credit < debit` with `extraRate` = the
 * maintenance rate, and pays `credit - debit` (with no extra) on close.
 */
export function equity(p: PerpState, m: PerpTerms, price: bigint, priceTime: bigint, extraRate = 0n) {
  const up = price >= p.entryPrice;
  const moveRate = clamp(((up ? price - p.entryPrice : p.entryPrice - price) << 20n) / p.entryPrice);
  const elapsed = priceTime > p.openedAt ? priceTime - p.openedAt : 0n;
  const costRate = clamp(2n * m.tradingFeeRate + ((m.borrowRatePerSecond * elapsed) >> 44n) + extraRate);
  const change = p.size * moveRate;
  const profit = up === p.isLong;
  return { credit: (p.margin << 20n) + (profit ? change : 0n), debit: p.size * costRate + (profit ? 0n : change) };
}

/** What closing at `price` would pay back, in money units (the contract's `_settle`). */
export function payoutAt(p: PerpState, m: PerpTerms, price: bigint, priceTime: bigint): bigint {
  const { credit, debit } = equity(p, m, price, priceTime);
  return credit > debit ? (credit - debit) >> 20n : 0n;
}

/**
 * The price at which a close check finds the position liquidatable, given the costs owed at `priceTime`
 * (borrowing keeps growing, so this creeps towards the mark over time). From `credit < debit`:
 * margin < size × (moveRate + costRate + maintenanceRate), so the adverse move that liquidates is
 * margin/size − (costRate + maintenanceRate). Null for a position of size zero, which cannot be liquidated.
 */
export function liquidationPrice(p: PerpState, m: PerpTerms, priceTime: bigint): number | null {
  if (p.size === 0n) return null;
  const elapsed = priceTime > p.openedAt ? priceTime - p.openedAt : 0n;
  const cost = Number(clamp(2n * m.tradingFeeRate + ((m.borrowRatePerSecond * elapsed) >> 44n) + m.maintenanceRate)) / Number(ONE);
  const move = Math.max(0, Number(p.margin) / Number(p.size) - cost);
  const entry = Number(p.entryPrice) / 1e8;
  return p.isLong ? entry * (1 - move) : entry * (1 + move);
}

/** 0 at the entry price (or anywhere in profit), 1 at or past the liquidation price, linear in between. */
export function riskOf(entry: number, mark: number, liquidation: number | null): number {
  if (liquidation === null) return 0;
  const room = Math.abs(entry - liquidation);
  if (room === 0) return 1;
  const towards = entry > liquidation ? entry - mark : mark - entry; // how far the mark moved towards liquidation
  return Math.min(1, Math.max(0, towards / room));
}

/** Stop-loss and take-profit as the contract's neutral triggers (unused: 0 lower, max upper). */
export function toTriggers(isLong: boolean, stopLoss: bigint | null, takeProfit: bigint | null) {
  const lowOrNone = (v: bigint | null) => v ?? 0n;
  const highOrNone = (v: bigint | null) => v ?? MAX_U64;
  return isLong
    ? { lower: lowOrNone(stopLoss), upper: highOrNone(takeProfit) }
    : { lower: lowOrNone(takeProfit), upper: highOrNone(stopLoss) };
}

/** The inverse of `toTriggers`: null where a trigger is unused. */
export function fromTriggers(isLong: boolean, lower: bigint, upper: bigint) {
  const low = lower === 0n ? null : lower;
  const high = upper === MAX_U64 ? null : upper;
  return isLong ? { stopLoss: low, takeProfit: high } : { stopLoss: high, takeProfit: low };
}

const toPrice = (n: number, what: string) => {
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${what} must be a positive price`);
  return BigInt(Math.round(n * 1e8));
};
const fromPrice = (p: bigint) => Number(p) / 1e8;
const usd = (amount: bigint) => Number(amount) / 1e6;

/** Accepts the ids `positions()` returns ("perp-12") and bare numbers. */
function parseId(positionId: string): bigint {
  const m = /^(?:perp-)?(\d+)$/.exec(positionId.trim());
  if (!m) throw new Error(`Not a perps position id: ${positionId}`);
  return BigInt(m[1]!);
}

// ---------------------------------------------------------------- the module

/**
 * Zama's encrypt with a boolean among the values (an `ebool`, here the side). Needs `Zama.encrypt` to accept
 * `(bigint | boolean)[]`, encrypting booleans as `ebool` (see live/zama.ts).
 */
type MixedEncrypt = (contract: Address, user: Address, values: (bigint | boolean)[]) => Promise<{ handles: Hex[]; inputProof: Hex }>;

export function createPerps(d: LiveModuleDeps): PerpsApi {
  const perps = { address: PERPS, abi: snapPerpsAbi } as const;
  const feed = { address: FEED, abi: priceFeedAbi } as const;
  const encrypt = d.zama.encrypt.bind(d.zama) as MixedEncrypt;
  const main = () => d.session().main;

  const terms = new Map<number, PerpTerms>(); // fixed once listed, so cached for good
  async function termsOf(marketId: number): Promise<PerpTerms> {
    const cached = terms.get(marketId);
    if (cached) return cached;
    const [symbol, listed, openingPaused, maxLeverage, maintenanceRate, tradingFeeRate, borrowRatePerSecond] =
      await d.publicClient.readContract({ ...perps, functionName: 'markets', args: [BigInt(marketId)] });
    if (!listed) throw new Error(`There is no perps market ${marketId}`);
    const t = { symbol, openingPaused, maxLeverage, maintenanceRate, tradingFeeRate, borrowRatePerSecond };
    if (!openingPaused) terms.set(marketId, t); // pausing can change; the rates can't
    return t;
  }

  const latestPrice = async (marketId: number) => {
    const [round, r] = await d.publicClient.readContract({ ...feed, functionName: 'latest', args: [BigInt(marketId)] });
    return { round, price: r.price, at: r.timestamp };
  };
  const chainNow = async () => (await d.publicClient.getBlock({ blockTag: 'latest' })).timestamp;

  /** 24 h change per market, cached for five minutes (finding the old round takes a few reads). */
  const changes = new Map<number, { value: number; until: number }>();
  async function change24h(marketId: number, latest: { round: bigint; price: bigint; at: bigint }) {
    const cached = changes.get(marketId);
    if (cached && cached.until > Date.now()) return cached.value;
    const target = latest.at - 86_400n;
    // Rounds are numbered from 1 and timestamps only grow: narrow down the last round at or before `target`
    // with 16 probes per read.
    let lo = 1n;
    let hi = latest.round;
    let found: bigint | null = null;
    for (let pass = 0; pass < 4 && hi - lo > 0n; pass++) {
      const step = (hi - lo) / 16n + 1n;
      const probes: bigint[] = [];
      for (let r = lo; r <= hi; r += step) probes.push(r);
      const rounds = await d.publicClient.multicall({
        contracts: probes.map((r) => ({ ...feed, functionName: 'getRound', args: [BigInt(marketId), r] }) as const),
      });
      let below = -1;
      rounds.forEach((x, i) => { if (x.status === 'success' && x.result.timestamp <= target) below = i; });
      if (below < 0) break; // the feed is younger than a day: compare with its first price
      found = probes[below]!;
      lo = found;
      hi = below + 1 < probes.length ? probes[below + 1]! - 1n : hi;
    }
    const old = await d.publicClient.readContract({ ...feed, functionName: 'getRound', args: [BigInt(marketId), found ?? 1n] }).catch(() => null);
    const value = old && old.price > 0n ? Math.round((Number(latest.price) / Number(old.price) - 1) * 10_000) / 100 : 0;
    changes.set(marketId, { value, until: Date.now() + 300_000 });
    return value;
  }

  async function ensureOperator(account: HDAccount, opts?: ActionOptions) {
    const ok = await d.publicClient.readContract({ address: CUSDC, abi: confidentialAssetAbi, functionName: 'isOperator', args: [account.address, PERPS] });
    if (!ok) {
      opts?.onProgress?.({ step: 'signing', detail: 'Allowing the perps contract to move your private USDC (once)' });
      const until = Math.floor(Date.now() / 1000) + OPERATOR_SECONDS;
      await d.write(account, { address: CUSDC, abi: confidentialAssetAbi, functionName: 'setOperator', args: [PERPS, until] }, opts);
    }
  }

  async function ownPosition(id: bigint) {
    const p = await d.publicClient.readContract({ ...perps, functionName: 'getPosition', args: [id] });
    if (p.status === Status.None) throw new Error(`There is no perps position ${id}`);
    if (getAddress(p.trader) !== main().address) throw new Error('This position belongs to another account');
    return p;
  }

  /**
   * The proof that the position's latest check said no, when that check is still open ('0x' when none is).
   * Anyone can produce it, since every answer is publicly decryptable. A yes can't be proven no: the position
   * is about to fill or close at the checked price, and the action has to wait for that.
   */
  async function noProof(lastCheckId: bigint): Promise<Hex> {
    if (lastCheckId === 0n) return '0x';
    const [, , , requestedAt, finalized, answer] = await d.publicClient.readContract({ ...perps, functionName: 'checks', args: [lastCheckId] });
    if (finalized || (await chainNow()) > requestedAt + MAX_CHECK_AGE) return '0x';
    let lastError: unknown;
    for (let i = 0; i < 8; i++) {
      try {
        const { value, proof } = await d.zama.decryptPublic(answer);
        if (value !== 0n) throw new CheckFiredError();
        return proof;
      } catch (error) {
        if (error instanceof CheckFiredError) throw error;
        lastError = error; // the answer may not be computed yet
        await new Promise((r) => setTimeout(r, 3_000));
      }
    }
    throw new Error(`A price check of this position is still being answered; try again in a minute (${(lastError as Error)?.message ?? 'no answer'})`);
  }

  /** Sends a call that needs `noProof`, deriving it again if the keeper starts a newer check in between. */
  async function withNoProof(lastCheckId: () => Promise<bigint>, call: (proof: Hex) => Promise<{ hash: Hex }>) {
    for (let attempt = 0; ; attempt++) {
      const proof = await noProof(await lastCheckId());
      try {
        return await call(proof);
      } catch (error) {
        // The write simulates first, so a refused proof costs nothing.
        if (attempt < 2 && /^(CheckPending|InvalidCheck)$/.test(revertName(error) ?? '')) continue;
        throw error;
      }
    }
  }

  async function decryptHandles(id: bigint) {
    const [size, isLong, margin, , lower, upper] = await d.publicClient.readContract({ ...perps, functionName: 'positionHandles', args: [id] });
    const handles = [size, isLong, margin, lower, upper] as Hex[];
    // A handle is zero only if the position never existed; decrypt just what is set.
    const set = handles.filter((h) => h !== ZERO_HANDLE);
    const values = await d.zama.decrypt(main(), PERPS, set);
    const byHandle = new Map(set.map((h, i) => [h, values[i]!]));
    const get = (h: Hex) => byHandle.get(h) ?? 0n;
    return { size: get(size), isLong: get(isLong) === 1n, margin: get(margin), lower: get(lower), upper: get(upper) };
  }

  return {
    async markets() {
      const [ids, keeperFee] = await Promise.all([
        d.publicClient.readContract({ ...perps, functionName: 'marketIds' }),
        d.publicClient.readContract({ ...perps, functionName: 'keeperFee' }).catch(() => undefined),
      ]);
      return Promise.all(
        ids.map(async (id): Promise<PerpMarket> => {
          const marketId = Number(id);
          const [t, latest] = await Promise.all([termsOf(marketId), latestPrice(marketId)]);
          return {
            id: marketId,
            symbol: t.symbol,
            markPrice: fromPrice(latest.price),
            change24h: await change24h(marketId, latest).catch(() => 0),
            maxLeverage: t.maxLeverage,
            testOnly: TEST_ONLY.has(t.symbol),
            maintenanceRate: Number(t.maintenanceRate) / Number(ONE),
            tradingFeeRate: Number(t.tradingFeeRate) / Number(ONE),
            ...(keeperFee !== undefined ? { keeperFeeWei: 2n * keeperFee } : {}),
          };
        }),
      );
    },

    async open(order, opts) {
      const m = main();
      const t = await termsOf(order.market);
      if (t.openingPaused) throw new Error(`New ${t.symbol} orders are paused`);
      if (!(order.leverage >= 1 && order.leverage <= t.maxLeverage)) throw new Error(`Leverage must be between 1 and ${t.maxLeverage}`);
      if (order.margin < MIN_MARGIN) throw new Error('The margin must be at least 10 USDC');
      // Leverage to two decimals; never above the market's limit, which the contract checks in secret.
      const size = (order.margin * BigInt(Math.round(order.leverage * 100))) / 100n;
      if (size > MAX_SIZE) throw new Error('That position is too large');
      if (size > order.margin * BigInt(t.maxLeverage)) throw new Error(`Leverage must be at most ${t.maxLeverage}`);

      const active = await d.publicClient.readContract({ ...perps, functionName: 'activePositionOf', args: [m.address, BigInt(order.market)] });
      if (active !== 0n) throw new Error(`You already have a ${t.symbol} order or position (perp-${active}); close it first`);
      const [latest, now] = await Promise.all([latestPrice(order.market), chainNow()]);
      if (now > latest.at + MAX_PRICE_AGE) throw new Error(`The ${t.symbol} price is out of date; try again in a minute`);

      const isLong = order.side === 'long';
      const reference = order.limitPrice ?? fromPrice(latest.price);
      const stopLoss = order.stopLoss === undefined ? null : toPrice(order.stopLoss, 'The stop-loss');
      const takeProfit = order.takeProfit === undefined ? null : toPrice(order.takeProfit, 'The take-profit');
      checkRules(isLong, reference, stopLoss, takeProfit);
      // A market order is a limit that is always reached, so the two look the same on-chain.
      const limit = order.limitPrice === undefined ? (isLong ? MAX_U64 : 0n) : toPrice(order.limitPrice, 'The limit price');
      const { lower, upper } = toTriggers(isLong, stopLoss, takeProfit);

      // The contract never reverts on a missing balance (that would leak it): it would open an order of size
      // zero and keep the keeper fees until it is cancelled. Check here instead.
      const balance = await d.publicClient.readContract({ address: CUSDC, abi: confidentialAssetAbi, functionName: 'confidentialBalanceOf', args: [m.address] });
      const have = balance === ZERO_HANDLE ? 0n : (await d.zama.decrypt(m, CUSDC, [balance as Hex]))[0]!;
      if (have < order.margin) throw new Error('Not enough private USDC for this margin');
      const fee = 2n * (await d.publicClient.readContract({ ...perps, functionName: 'keeperFee' }));
      const gas = await d.publicClient.getBalance({ address: m.address });
      if (gas <= fee) throw new Error(`You need a little more than ${Number(fee) / 1e18} BNB for the keeper fees and gas`);

      const place = (h: readonly Hex[], inputProof: Hex) => ({
        ...perps,
        functionName: 'placeOrder',
        args: [BigInt(order.market), h[0], h[1], h[2], h[3], h[4], h[5], inputProof],
        value: fee, // two keeper actions: the fill and the close
      });
      // Asked before the slow encryption (Gate.ahead); the operator approval, if needed, is a step of the same action.
      opts = await d.gate.ahead(m, place(Array(6).fill(PLACEHOLDER_HANDLE), '0x'), opts);
      // Encrypt before the operator approval, so a failure here costs no transaction.
      opts?.onProgress?.({ step: 'encrypting', detail: 'Hiding size, side, margin, limit and triggers' });
      const { handles, inputProof } = await encrypt(PERPS, m.address, [size, isLong, order.margin, limit, lower, upper]);
      // placeOrder takes the side as an ebool; one encrypted as a number would be refused on-chain.
      if (handles.length !== 6 || handleType(handles[1]!) !== 0 || handles.some((h, i) => i !== 1 && handleType(h) !== 5)) {
        throw new Error('This wallet build cannot hide the order side (needs ebool support in live/zama.ts)');
      }
      await ensureOperator(m, opts);
      const { hash } = await d.write(m, place(handles, inputProof), opts);
      const receipt = await d.publicClient.getTransactionReceipt({ hash });
      const [ev] = parseEventLogs({ abi: snapPerpsAbi, eventName: 'OrderPlaced', logs: receipt.logs });
      if (!ev) throw new Error('The order was not recorded');
      opts?.onProgress?.({ step: 'waiting-batch', detail: 'The order fills at the next price that reaches it, usually within a minute' });
      return { positionId: `perp-${ev.args.positionId}`, hash };
    },

    /**
     * An open position closes at the first price after the request; the keeper settles it. An order that hasn't
     * filled is cancelled, with its margin and keeper fees returned. On a position already closing whose price
     * is posted, this settles it directly (and earns the keeper fee), so a trader never depends on the keeper.
     */
    async close(positionId, opts) {
      const id = parseId(positionId);
      const p = await ownPosition(id);
      const lastCheckId = async () => (await d.publicClient.readContract({ ...perps, functionName: 'getPosition', args: [id] })).lastCheckId;
      if (p.status === Status.Open) {
        const r = await d.write(main(), { ...perps, functionName: 'requestClose', args: [id] }, opts);
        opts?.onProgress?.({ step: 'confirming', detail: 'Closes at the next price; the keeper settles it', hash: r.hash });
        return r;
      }
      if (p.status === Status.Resting) {
        return withNoProof(lastCheckId, (proof) => d.write(main(), { ...perps, functionName: 'cancelOrder', args: [id, proof] }, opts));
      }
      if (p.status === Status.Closing) {
        const latest = await latestPrice(p.marketId);
        if (latest.round < p.closeRound) throw new Error('This position is already closing; it settles at the next price');
        return withNoProof(lastCheckId, (proof) => d.write(main(), { ...perps, functionName: 'executeClose', args: [id, proof] }, opts));
      }
      throw new Error('This position is already closed');
    },

    /**
     * Replaces both hidden triggers. A value left out keeps the current one (decrypted first), `null` removes it.
     * The new triggers count from the next price. While the keeper's latest check of an open position is still
     * open, the contract needs the proof that it said no; if it said yes, the position is closing and its
     * triggers can't change.
     */
    async setRules(positionId, rules, opts) {
      const id = parseId(positionId);
      const p = await ownPosition(id);
      if (p.status !== Status.Resting && p.status !== Status.Open) throw new Error('Only an open order or position has a stop-loss and take-profit');
      const current = await decryptHandles(id);
      const now = fromTriggers(current.isLong, current.lower, current.upper);
      const pick = (v: number | null | undefined, keep: bigint | null, what: string) => (v === undefined ? keep : v === null ? null : toPrice(v, what));
      const stopLoss = pick(rules.stopLoss, now.stopLoss, 'The stop-loss');
      const takeProfit = pick(rules.takeProfit, now.takeProfit, 'The take-profit');
      // Against the mark, so a trigger that would fire at once is caught; a resting order's own limit is its
      // business (it may fill far from the mark).
      const mark = fromPrice((await latestPrice(p.marketId)).price);
      checkRules(current.isLong, mark, stopLoss, takeProfit, p.status === Status.Open);
      const { lower, upper } = toTriggers(current.isLong, stopLoss, takeProfit);

      opts = await d.gate.ahead(main(), { ...perps, functionName: 'updateTriggers', args: [id, PLACEHOLDER_HANDLE, PLACEHOLDER_HANDLE, '0x', '0x'] }, opts);
      opts?.onProgress?.({ step: 'encrypting', detail: 'Hiding the stop-loss and take-profit' });
      const { handles, inputProof } = await d.zama.encrypt(PERPS, main().address, [lower, upper]);
      const lastCheckId = async () => {
        const q = await d.publicClient.readContract({ ...perps, functionName: 'getPosition', args: [id] });
        return q.status === Status.Open ? q.lastCheckId : 0n; // the contract asks for a proof only on open positions
      };
      return withNoProof(lastCheckId, (proof) =>
        d.write(main(), { ...perps, functionName: 'updateTriggers', args: [id, handles[0], handles[1], inputProof, proof] }, opts),
      );
    },

    /**
     * The main account's active orders and positions, decrypted (only the trader can read them). PnL is what
     * closing at the mark would return less the margin: both trading fees and borrowing so far included.
     */
    async positions() {
      const m = main();
      // At most one active order or position per market, so this stays a handful of reads however long the history.
      const marketIds = await d.publicClient.readContract({ ...perps, functionName: 'marketIds' });
      const ids = (await Promise.all(marketIds.map((mid) => d.publicClient.readContract({ ...perps, functionName: 'activePositionOf', args: [m.address, mid] })))).filter((id) => id !== 0n);
      const active = await Promise.all(ids.map(async (id) => ({ id, p: await d.publicClient.readContract({ ...perps, functionName: 'getPosition', args: [id] }) })));
      const out = await Promise.all(
        active.map(async ({ id, p }): Promise<Position> => {
          const [t, latest, v] = await Promise.all([termsOf(p.marketId), latestPrice(p.marketId), decryptHandles(id)]);
          const mark = fromPrice(latest.price);
          const rules = fromTriggers(v.isLong, v.lower, v.upper);
          const base: Position = {
            id: `perp-${id}`, venue: 'snap-perps', holder: 'main', kind: 'perp', market: t.symbol, side: v.isLong ? 'long' : 'short',
            sizeUsd: usd(v.size), markPrice: mark, pnlUsd: 0, marginUsd: usd(v.margin), risk: 0,
            stopLoss: rules.stopLoss === null ? undefined : fromPrice(rules.stopLoss),
            takeProfit: rules.takeProfit === null ? undefined : fromPrice(rules.takeProfit),
          };
          if (p.status === Status.Resting) return base; // not filled yet: no entry, no PnL
          const state: PerpState = { isLong: v.isLong, size: v.size, margin: v.margin, entryPrice: p.entryPrice, openedAt: p.openedAt };
          const entry = fromPrice(p.entryPrice);
          const liquidation = liquidationPrice(state, t, latest.at);
          return {
            ...base,
            entryPrice: entry,
            pnlUsd: usd(payoutAt(state, t, latest.price, latest.at)) - usd(v.margin),
            liquidationPrice: liquidation ?? undefined,
            risk: riskOf(entry, mark, liquidation),
          };
        }),
      );
      return out.sort((a, b) => b.risk - a.risk);
    },
  };
}

/** The contract's custom error name in a failed simulation (viem keeps it out of `shortMessage`). */
function revertName(error: unknown): string | undefined {
  if (!(error instanceof BaseError)) return /\b(CheckPending|InvalidCheck)\b/.exec(String(error))?.[1];
  const reverted = error.walk((e) => e instanceof ContractFunctionRevertedError);
  return reverted instanceof ContractFunctionRevertedError ? reverted.data?.errorName : undefined;
}

/** The FHE type of a handle (byte 30): 0 is ebool, 5 euint64. */
const handleType = (handle: Hex) => parseInt(handle.slice(62, 64), 16);

class CheckFiredError extends Error {
  constructor() {
    super('A price check of this position just said yes: it is filling or closing at that price; try again shortly');
    this.name = 'CheckFiredError';
  }
}

/** Plain-language checks that a stop-loss and take-profit sit on the right side of `reference`. */
function checkRules(isLong: boolean, reference: number, stopLoss: bigint | null, takeProfit: bigint | null, strict = true) {
  if (!strict) return;
  const ref = BigInt(Math.round(reference * 1e8));
  if (stopLoss !== null && (isLong ? stopLoss >= ref : stopLoss <= ref)) {
    throw new Error(`A ${isLong ? 'long' : 'short'}'s stop-loss must be ${isLong ? 'below' : 'above'} ${reference}`);
  }
  if (takeProfit !== null && (isLong ? takeProfit <= ref : takeProfit >= ref)) {
    throw new Error(`A ${isLong ? 'long' : 'short'}'s take-profit must be ${isLong ? 'above' : 'below'} ${reference}`);
  }
}
