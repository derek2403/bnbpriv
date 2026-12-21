// This fixed list never discloses which assets or balances belong to the selected account.
const markets: Record<string, string> = {
  ETH: "ETH-USD",
  BTC: "BTC-USD",
  BNB: "BNB-USD",
  SOL: "SOL-USD",
  USDT: "USDT-USD",
  USDC: "USDC-USD",
  NVDA: "NVDA",
  UUUU: "UUUU",
  PAXG: "PAXG-USD",
  PEPE: "PEPE24478-USD",
  SHIB: "SHIB-USD",
};
export type Quotes = Record<
  string,
  { price: number; change: number; time: number }
>;
let cached: { until: number; result: Promise<Quotes> } | undefined;
export function loadQuotes(): Promise<Quotes> {
  if (cached && cached.until > Date.now()) return cached.result;
  const result = fetchMarkets();
  cached = { until: Date.now() + 60000, result };
  return result;
}
async function fetchMarkets() {
  const quotes: Quotes = {};
  await Promise.all(
    Object.entries(markets).map(async ([symbol, ticker]) => {
      try {
        const response = await fetch(
          "https://query1.finance.yahoo.com/v8/finance/chart/" +
            ticker +
            "?interval=1d&range=5d",
          {
            signal: AbortSignal.timeout(7000),
            credentials: "omit",
            referrerPolicy: "no-referrer",
            cache: "no-store",
            headers:
              typeof window === "undefined"
                ? { "User-Agent": "Mozilla/5.0" }
                : {},
          },
        );
        if (!response.ok) return;
        const series = (await response.json()).chart.result[0];
        const {
          regularMarketPrice: price,
          regularMarketTime: time,
          currency,
        } = series.meta;
        const previous = series.indicators.quote[0].close.at(-2);
        if (
          currency === "USD" &&
          [price, time, previous].every((n) => Number.isFinite(n) && n > 0)
        ) {
          quotes[symbol] = {
            price,
            time,
            change: (price / previous - 1) * 100,
          };
        }
      } catch {
        /* One unavailable market should not hide other quotes. */
      }
    }),
  );
  return quotes;
}
