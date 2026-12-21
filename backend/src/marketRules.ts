// How the keeper resolves the prediction markets it is the resolver of (SnapMarkets, docs/ARCHITECTURE.md 6.3).
// A small, explicit table: each known market id maps to a condition on the PriceFeed (prices with 8 decimals,
// posted by this backend from Hyperliquid). Outcome 0 is "yes", outcome 1 is "no" for every binary market here.
// A market that is not in this table, or whose question on-chain differs from the one written here (a redeploy
// with other markets), is left for a human to resolve.
//
// Which price counts for a moment: the PriceFeed round posted nearest to it, and only if that round is within
// `MAX_GAP_SECONDS` of it. The keeper waits until a round at or after the moment exists, so "nearest" can't change
// later. If the feed has a hole around the moment (the backend was down), the market is left for a human.

/** 8-decimal price, as the PriceFeed stores it. */
export const price = (usd: number) => BigInt(Math.round(usd * 1e8));
const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);

/** The furthest a PriceFeed round may be from the moment it stands for. Prices are posted every minute or so. */
export const MAX_GAP_SECONDS = 3_600;

export type MarketRule =
  /** Yes when the price at `at` is strictly above `threshold`. */
  | { kind: 'above'; question: string; feedMarket: number; at: number; threshold: bigint }
  /** Yes when the price at `to` is strictly higher than the price at `from`. */
  | { kind: 'higher'; question: string; feedMarket: number; from: number; to: number };

/** PriceFeed market ids (backend/src/config.ts `markets`). */
const FEED = { BTC: 0, BNB: 2, NVDA: 3 } as const;

/** By SnapMarkets market id, as created by contracts/scripts/deploy-modules.ts. Times match each market's closesAt. */
export const marketRules: Record<number, MarketRule> = {
  0: {
    kind: 'above',
    question: 'BTC above $100,000 on 31 January 2027?',
    feedMarket: FEED.BTC,
    at: at('2027-01-31T00:00:00Z'),
    threshold: price(100_000),
  },
  1: {
    kind: 'above',
    question: 'BNB above $500 on 15 January 2027?',
    feedMarket: FEED.BNB,
    at: at('2027-01-15T00:00:00Z'),
    threshold: price(500),
  },
  // 21:00 UTC is the US market close. Both dates are Saturdays in 2027; the feed's NVDA price (Hyperliquid's
  // stock perp) still moves then, so the rule simply compares the feed at those two moments.
  2: {
    kind: 'higher',
    question: 'NVDA closes 9 January 2027 higher than on 2 January 2027?',
    feedMarket: FEED.NVDA,
    from: at('2027-01-02T21:00:00Z'),
    to: at('2027-01-09T21:00:00Z'),
  },
};

/** The winning outcome (0 yes, 1 no) from the prices the rule needs. */
export function winnerOf(rule: MarketRule, prices: { at?: bigint; from?: bigint; to?: bigint }): number {
  if (rule.kind === 'above') return prices.at! > rule.threshold ? 0 : 1;
  return prices.to! > prices.from! ? 0 : 1;
}

/** The moments whose price the rule needs, by name. */
export function momentsOf(rule: MarketRule): Record<'at' | 'from' | 'to', number | undefined> {
  return rule.kind === 'above' ? { at: rule.at, from: undefined, to: undefined } : { at: undefined, from: rule.from, to: rule.to };
}

/** A human-readable statement of the rule, for the logs. */
export function describeRule(rule: MarketRule): string {
  return rule.kind === 'above'
    ? `feed market ${rule.feedMarket} above ${Number(rule.threshold) / 1e8} at ${new Date(rule.at * 1000).toISOString()}`
    : `feed market ${rule.feedMarket} higher at ${new Date(rule.to * 1000).toISOString()} than at ${new Date(rule.from * 1000).toISOString()}`;
}
