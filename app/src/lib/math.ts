// The exchange's settlement maths on plain numbers, used to show a trader their own position.
// Must match `_equity` and `_settle` in BlindspotExchange.sol.

export const ONE = 1n << 20n;
export const MAX_U64 = (1n << 64n) - 1n;

type Rates = {
  tradingFeeRate: bigint;
  borrowRatePerSecond: bigint;
  maintenanceRate: bigint;
};

export type OpenPosition = {
  size: bigint;
  collateral: bigint;
  isLong: boolean;
  entryPrice: bigint;
  openedAt: bigint;
};

const clamp = (rate: bigint) => (rate > ONE ? ONE : rate);

function costRate(rates: Rates, elapsed: bigint) {
  const borrow = (rates.borrowRatePerSecond * (elapsed > 0n ? elapsed : 0n)) >> 44n;
  return 2n * rates.tradingFeeRate + borrow;
}

/** What the trader would get back by closing at `price`. */
export function payoutAt(p: OpenPosition, rates: Rates, price: bigint, now: bigint): bigint {
  const up = price >= p.entryPrice;
  const move = clamp(((up ? price - p.entryPrice : p.entryPrice - price) << 20n) / p.entryPrice);
  const change = p.size * move;
  const isProfit = up === p.isLong;
  const credit = (p.collateral << 20n) + (isProfit ? change : 0n);
  const debit = p.size * clamp(costRate(rates, now - p.openedAt)) + (isProfit ? 0n : change);
  return credit > debit ? (credit - debit) >> 20n : 0n;
}

/** Price at which the position falls below its maintenance margin, or null if there is none. */
export function liquidationPrice(p: OpenPosition, rates: Rates, now: bigint): bigint | null {
  if (p.size === 0n) return null;
  const room = (p.collateral << 20n) / p.size - costRate(rates, now - p.openedAt) - rates.maintenanceRate;
  const price = p.isLong ? (p.entryPrice * (ONE - room)) / ONE : (p.entryPrice * (ONE + room)) / ONE;
  return price > 0n ? price : null;
}

/** Opening plus closing fee. */
export function tradingFee(size: bigint, rates: Rates): bigint {
  return (size * 2n * rates.tradingFeeRate) >> 20n;
}

/** Borrow fee per hour as a share of size. */
export const hourlyBorrowRate = (rates: Rates) => Number((rates.borrowRatePerSecond * 3600n * 1_000_000n) >> 64n) / 1e6;
