/** The Apps gallery's categories (Workspace.tsx filters by section; apps/catalog.ts categoryOf): name, section and mark. */
export const categories = [
  {
    name: "Swaps",
    section: "Trade",
    background: "#25262a",
    ink: "#fff",
    mark: "M12 43Q12 21 38 21H49V12L68 28 49 44V35H34Q19 35 12 43ZM68 37Q68 59 42 59H31V68L12 52 31 36V45H46Q61 45 68 37Z",
  },
  {
    name: "Perpetuals",
    section: "Trade",
    background: "#e2eaff",
    ink: "#2c57cc",
    mark: "M9 58 34 20H49L24 58ZM32 58 51 29 71 58Z",
  },
  {
    name: "Prediction markets",
    section: "Predict",
    background: "#ffe4cd",
    ink: "#a84a05",
    mark: "M12 40 35 17 52 34 29 57ZM37 58 55 40 68 53 50 71Z",
  },
  {
    name: "Options",
    section: "Trade",
    background: "#e8e1ff",
    ink: "#6442d8",
    mark: "M11 57H32L51 23H70V32H56L37 66H11ZM11 14H37L45 28 39 38 32 23H11ZM52 46 56 57H70V66H51L46 56Z",
  },
  {
    name: "Tokenized stocks",
    section: "RWA",
    background: "#dff3eb",
    ink: "#0b805d",
    mark: "M11 28 40 12 69 28 40 44ZM11 36 40 52 69 36V44L40 60 11 44ZM11 51 40 67 69 51V56L40 72 11 56Z",
  },
  {
    name: "Treasuries and yield",
    section: "Earn",
    background: "#fbefc5",
    ink: "#775308",
    mark: "M14 19Q39 19 39 46Q14 46 14 19ZM66 11Q66 41 41 41Q41 11 66 11ZM14 41Q39 41 39 68Q14 68 14 41ZM66 36Q66 68 41 68Q41 36 66 36Z",
  },
  {
    name: "Meme coins",
    section: "Trade",
    background: "#ebf6ca",
    ink: "#284707",
    mark: "M14 42 11 16 30 26Q40 23 50 26L69 16 66 42Q66 64 40 64Q14 64 14 42ZM23 37Q23 46 34 46Q34 37 23 37ZM57 37Q57 46 46 46Q46 37 57 37ZM35 51 40 57 45 51Z",
  },
];

export const tokens = [
  {
    name: "Ethereum",
    symbol: "ETH",
    group: "Tokens",
    price: 68.08 / 0.0455,
    network: "Arbitrum",
    change: -3.53,
    color: "#637cee",
  },
  {
    name: "BNB",
    symbol: "BNB",
    group: "Tokens",
    price: 2.05 / 0.00465,
    network: "BNB Chain",
    change: -2.04,
    color: "#f3b900",
  },
  {
    name: "USD Coin",
    symbol: "USDC",
    group: "Stablecoins",
    price: 1,
    network: "Ethereum",
    change: 0,
    color: "#2775ca",
  },
  {
    name: "Tether",
    symbol: "USDT",
    group: "Stablecoins",
    price: 1,
    network: "BNB Chain",
    change: 0.01,
    color: "#249b82",
  },
  {
    name: "Pepe",
    symbol: "PEPE",
    group: "Memecoins",
    price: 0.000009,
    network: "Ethereum",
    change: 4.82,
    color: "#47843e",
  },
  {
    name: "Shiba Inu",
    symbol: "SHIB",
    group: "Memecoins",
    price: 0.0000125,
    network: "Ethereum",
    change: -2.64,
    color: "#ee572a",
  },
  {
    name: "PAX Gold",
    symbol: "PAXG",
    group: "RWA",
    price: 3000,
    network: "Ethereum",
    change: 0.74,
    color: "#bd9029",
  },
  {
    name: "Bitcoin",
    symbol: "BTC",
    group: "Tokens",
    price: 80000,
    network: "Bitcoin",
    change: 2.18,
    color: "#ed9215",
  },
  {
    name: "NVIDIA",
    symbol: "NVDA",
    group: "RWA",
    price: 160,
    network: "Ethereum",
    change: 3.16,
    color: "#609312",
  },
  {
    name: "Energy Fuels",
    symbol: "UUUU",
    group: "RWA",
    price: 10,
    network: "Ethereum",
    change: -1.28,
    color: "#254376",
  },

  // Dollar values on these rows represent posted collateral, never trade notional.
  {
    name: "ETH perpetual",
    symbol: "ETH-PERP",
    group: "Positions",
    price: 68.08 / 0.0455,
    network: "BNB Chain",
    change: -3.53,
    color: "#754188",
  },
  {
    name: "SOL long",
    symbol: "SOL-LONG",
    group: "Positions",
    price: 57,
    network: "BNB Chain",
    change: 2.1,
    color: "#754188",
  },
  {
    name: "Tesla",
    symbol: "TSLA",
    group: "RWA",
    price: 250,
    network: "BNB Chain",
    change: 0,
    color: "#cc2936",
  },
  // The other SNAP! stocks (tokenized on BNB testnet). Prices here are placeholders until live prices load.
  {
    name: "Apple",
    symbol: "AAPL",
    group: "RWA",
    price: 230,
    network: "BNB Chain",
    change: 0,
    color: "#6e6e73",
  },
  {
    name: "Microsoft",
    symbol: "MSFT",
    group: "RWA",
    price: 420,
    network: "BNB Chain",
    change: 0,
    color: "#00a4ef",
  },
  {
    name: "Alphabet",
    symbol: "GOOGL",
    group: "RWA",
    price: 175,
    network: "BNB Chain",
    change: 0,
    color: "#4285f4",
  },
  {
    name: "Amazon",
    symbol: "AMZN",
    group: "RWA",
    price: 200,
    network: "BNB Chain",
    change: 0,
    color: "#e88b00",
  },
  {
    name: "Meta",
    symbol: "META",
    group: "RWA",
    price: 600,
    network: "BNB Chain",
    change: 0,
    color: "#0866ff",
  },
  {
    name: "Netflix",
    symbol: "NFLX",
    group: "RWA",
    price: 90,
    network: "BNB Chain",
    change: 0,
    color: "#e50914",
  },
  {
    name: "AMD",
    symbol: "AMD",
    group: "RWA",
    price: 160,
    network: "BNB Chain",
    change: 0,
    color: "#1d1d1f",
  },
  {
    name: "Palantir",
    symbol: "PLTR",
    group: "RWA",
    price: 150,
    network: "BNB Chain",
    change: 0,
    color: "#3c3f44",
  },
  {
    name: "Coinbase",
    symbol: "COIN",
    group: "RWA",
    price: 250,
    network: "BNB Chain",
    change: 0,
    color: "#0052ff",
  },
  {
    name: "Strategy",
    symbol: "MSTR",
    group: "RWA",
    price: 300,
    network: "BNB Chain",
    change: 0,
    color: "#fa660f",
  },
];

// These deliberately incomplete identifiers cannot receive real transfers.
export const accounts = [
  {
    name: "Account 1",
    address: "0xCCf5c…62e3B",
    values: [35.08, 2.05, 0.12, 6.5, 2.25, 1.25, 6, 0, 3, 1, 8, 5],
  },
  {
    name: "Account 2",
    address: "0x074b2…10b1c",
    values: [0, 2.26, 10, 0, 0, 0, 0, 12],
  },
  {
    name: "Account 3",
    address: "0x58708…76da0",
    values: [0, 0, 0, 0, 0, 0, 0, 0, 3, 2],
  },
];
export type Account = (typeof accounts)[number];
export const total = (a: Account) => a.values.reduce((sum, n) => sum + n, 0);
/** Dollars, with a true minus sign (−) so negative amounts line up with tabular figures. */
export const usd = (n: number) =>
  n.toLocaleString("en-US", { style: "currency", currency: "USD" }).replace("-", "−");
/** A change in percent, always signed: "+3.16%", "−2.04%", "0.00%". */
export const signedPct = (n: number) => {
  const r = Math.round(n * 100) / 100;
  return `${r > 0 ? "+" : r < 0 ? "−" : ""}${Math.abs(r).toFixed(2)}%`;
};
export function holdings(...accounts: Account[]) {
  return tokens
    .map((t, i) => {
      const value = accounts.reduce(
        (sum, account) => sum + (account.values[i] ?? 0),
        0,
      );
      return { ...t, value, amount: Number((value / t.price).toFixed(8)) };
    })
    .filter((t) => t.value > 0);
}

// Reconstruct yesterday's value from each token's 24-hour return, assuming unchanged quantities.
export function performance(assets: ReturnType<typeof holdings>) {
  const balance = assets.reduce((sum, t) => sum + t.value, 0);
  const previous = assets.reduce(
    (sum, t) => sum + t.value / (1 + t.change / 100),
    0,
  );
  const change = balance - previous;
  return { balance, change, percent: previous ? (change / previous) * 100 : 0 };
}

/**
 * Live, today's move from the live quotes (quotes.ts: Binance's 24-hour change, or Yahoo's since the previous close),
 * weighted by what each asset is worth; assets with no quote are left out. Null until the quotes have answered (or
 * when nothing held has one): the screens then show no change rather than the sample numbers above.
 */
export function livePerformance(
  assets: ReturnType<typeof holdings>,
  quotes: Record<string, { change: number }> | null,
): { balance: number; change: number; percent: number } | null {
  const balance = assets.reduce((sum, t) => sum + t.value, 0);
  if (!quotes) return null;
  let now = 0;
  let previous = 0;
  for (const t of assets) {
    const q = quotes[t.symbol.split("-")[0]!];
    if (!q || !Number.isFinite(q.change) || q.change <= -100) continue;
    now += t.value;
    previous += t.value / (1 + q.change / 100);
  }
  if (!previous) return null;
  const change = now - previous;
  return { balance, change, percent: (change / previous) * 100 };
}
