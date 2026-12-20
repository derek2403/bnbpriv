// Market parameters, shared by the deploy script, the keeper and the app.
const ONE = 1n << 20n; // Q20
const HOUR = 3600n;
const percent = (p: number) => (ONE * BigInt(Math.round(p * 1e4))) / 1_000_000n;
const hourly = (p: number) => ((1n << 64n) * BigInt(Math.round(p * 1e4))) / 1_000_000n / HOUR;

export type MarketConfig = {
  symbol: string;
  name: string;
  kind: 'crypto' | 'stock';
  /** Coin name in Hyperliquid's public price API, used as the testnet price source. */
  source: string;
  maxLeverage: number;
  maintenanceRate: bigint;
  tradingFeeRate: bigint;
  borrowRatePerSecond: bigint;
  maxOpenInterest: bigint;
};

const crypto = {
  kind: 'crypto',
  maxLeverage: 20,
  maintenanceRate: percent(1),
  tradingFeeRate: percent(0.05),
  borrowRatePerSecond: hourly(0.01),
  maxOpenInterest: 500_000_000000n,
} as const;

const stock = {
  kind: 'stock',
  maxLeverage: 10,
  maintenanceRate: percent(2),
  tradingFeeRate: percent(0.08),
  borrowRatePerSecond: hourly(0.01),
  maxOpenInterest: 200_000_000000n,
} as const;

/** Order matters: the index is the on-chain market id. */
export const MARKETS: MarketConfig[] = [
  { symbol: 'BTC', name: 'Bitcoin', source: 'BTC', ...crypto },
  { symbol: 'ETH', name: 'Ethereum', source: 'ETH', ...crypto },
  { symbol: 'BNB', name: 'BNB', source: 'BNB', ...crypto },
  { symbol: 'NVDA', name: 'Nvidia', source: 'xyz:NVDA', ...stock },
  { symbol: 'TSLA', name: 'Tesla', source: 'xyz:TSLA', ...stock },
];
