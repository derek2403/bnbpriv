// The pool keeper's arithmetic (jobs/pools.ts), pure so scripts/guards-dry-run.ts can check it. Amounts are in
// whole tokens (floats): testnet pools, where a rounding error of a few parts per billion doesn't matter.

/** PancakeSwap v2 takes 0.25% of what is sold. */
export const POOL_FEE = 0.0025;
/**
 * The keeper never accepts less than the oracle price minus this share. A re-peg trades from the pool's price
 * toward the oracle's, so its average price is never worse than the oracle's (less the fee): anything worse
 * means the pool moved since it was read (someone traded, or sandwiched the keeper), and the swap reverts
 * instead of pushing the pool the wrong way or giving the keeper's tokens away.
 */
export const ORACLE_SLACK = 0.005;

export interface RepegPlan {
  /** How far the pool's price is from the oracle's (0.05 is 5% dearer in the pool). */
  gap: number;
  /** True: sell the token for USDC (it is dear in the pool). False: buy it with USDC. */
  sellToken: boolean;
  /** What to sell, in whole units of the token sold. */
  amountIn: number;
}

/**
 * The trade that brings a constant-product pool holding `usdc` and `token` to the oracle price (USDC per token),
 * or null when the pool is within `threshold` of it, or can't be re-pegged (empty, or numbers that aren't finite).
 */
export function planRepeg(usdc: number, token: number, oracle: number, threshold: number): RepegPlan | null {
  if (!(usdc > 0 && token > 0 && oracle > 0) || ![usdc, token, oracle].every(Number.isFinite)) return null;
  const pool = usdc / token;
  const gap = pool / oracle - 1;
  if (!Number.isFinite(gap) || Math.abs(gap) < threshold) return null;
  // At the oracle price the reserves are U' = sqrt(k * oracle) and T' = sqrt(k / oracle). The extra 0.25%
  // covers the pool's fee on the amount sold.
  const k = usdc * token;
  const sellToken = pool > oracle;
  const amountIn = (sellToken ? Math.sqrt(k / oracle) - token : Math.sqrt(k * oracle) - usdc) * (1 + POOL_FEE);
  if (!Number.isFinite(amountIn) || amountIn <= 0) return null;
  return { gap, sellToken, amountIn };
}

/** The least the keeper accepts for selling `amountIn` (whole units) at the oracle price (USDC per token). */
export function minOutAtOracle(amountIn: number, sellToken: boolean, oracle: number, slack = ORACLE_SLACK): number {
  return (sellToken ? amountIn * oracle : amountIn / oracle) * (1 - slack);
}

/** What a constant-product pool pays for `amountIn` (after its fee), given the reserves of what is sold and bought. */
export function poolOut(amountIn: number, reserveIn: number, reserveOut: number): number {
  const net = amountIn * (1 - POOL_FEE);
  return (net * reserveOut) / (reserveIn + net);
}
