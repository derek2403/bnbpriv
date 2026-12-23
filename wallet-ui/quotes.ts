// Live prices for a fixed list of markets. The list never depends on the account, so a request never discloses
// which assets or balances someone holds.
//
// Binance's public market-data server (no key, no sign-in) prices crypto and its own tokenized stocks (NVDAB,
// TSLAB, AAPLB…: every SNAP! stock has one). Everything else, and anything Binance can't answer, comes from Yahoo
// Finance.
const markets: Record<string, { binance?: string; yahoo: string }> = {
  ETH: { binance: "ETHUSDT", yahoo: "ETH-USD" },
  BTC: { binance: "BTCUSDT", yahoo: "BTC-USD" },
  BNB: { binance: "BNBUSDT", yahoo: "BNB-USD" },
  SOL: { binance: "SOLUSDT", yahoo: "SOL-USD" },
  PAXG: { binance: "PAXGUSDT", yahoo: "PAXG-USD" },
  PEPE: { binance: "PEPEUSDT", yahoo: "PEPE24478-USD" },
  SHIB: { binance: "SHIBUSDT", yahoo: "SHIB-USD" },
  NVDA: { binance: "NVDABUSDT", yahoo: "NVDA" },
  TSLA: { binance: "TSLABUSDT", yahoo: "TSLA" },
  AAPL: { binance: "AAPLBUSDT", yahoo: "AAPL" },
  MSFT: { binance: "MSFTBUSDT", yahoo: "MSFT" },
  GOOGL: { binance: "GOOGLBUSDT", yahoo: "GOOGL" },
  AMZN: { binance: "AMZNBUSDT", yahoo: "AMZN" },
  META: { binance: "METABUSDT", yahoo: "META" },
  NFLX: { binance: "NFLXBUSDT", yahoo: "NFLX" },
  AMD: { binance: "AMDBUSDT", yahoo: "AMD" },
  PLTR: { binance: "PLTRBUSDT", yahoo: "PLTR" },
  COIN: { binance: "COINBUSDT", yahoo: "COIN" },
  MSTR: { binance: "MSTRBUSDT", yahoo: "MSTR" },
  // Binance prices stablecoins against each other, not in dollars.
  USDT: { yahoo: "USDT-USD" },
  USDC: { yahoo: "USDC-USD" },
  UUUU: { yahoo: "UUUU" },
};

export interface Quote {
  price: number;
  /** Percent: over the last 24 hours (Binance), or since the previous close (Yahoo Finance). */
  change: number;
  /** When the price was set, in seconds. */
  time: number;
  currency: string;
  source: "Binance" | "Yahoo Finance";
  /** Prices over the last 24 hours, or over the latest trading session. */
  spark: number[];
  /** How much of the chart's width those prices fill: less than 1 while a session is under way. */
  span: number;
  /** Whether the market is trading now. */
  open: boolean;
}
export type Quotes = Record<string, Quote>;

/** A price in its own currency, with more decimals the smaller it is. */
export const priceText = ({ price, currency }: Pick<Quote, "price" | "currency">) =>
  price.toLocaleString("en-US", {
    style: "currency",
    currency,
    currencyDisplay: "narrowSymbol",
    minimumFractionDigits: 2,
    maximumFractionDigits: price < 0.01 ? 9 : price < 2 ? 5 : price < 100 ? 3 : 2,
  });

/** Shares one request between everyone asking within `seconds`, including a failed one. */
function cached<T>(seconds: number, load: () => Promise<T>) {
  let at = 0;
  let result: Promise<T> | undefined;
  return () => {
    if (!result || Date.now() - at > seconds * 1000) {
      at = Date.now();
      result = load();
      result.catch(() => {});
    }
    return result;
  };
}

/**
 * The fetch the price requests use. On the server (the apps' /api/quotes route) the platform's; in the extension the
 * wallet sets its public-route fetch (snap.ts fetchVia("public"): prices name nobody, so direct outside Maximum).
 */
let quotesFetch: typeof fetch | undefined;
export function setQuotesFetch(f: typeof fetch | undefined) {
  quotesFetch = f;
}

async function getJson(url: string) {
  const response = await (quotesFetch ?? fetch)(url, {
    signal: AbortSignal.timeout(7000),
    credentials: "omit",
    referrerPolicy: "no-referrer",
    cache: "no-store",
    headers: typeof window === "undefined" ? { "User-Agent": "Mozilla/5.0" } : {},
  });
  if (!response.ok) throw new Error(`${response.status} from ${new URL(url).host}`);
  return response.json();
}
const valid = (...numbers: number[]) => numbers.every((n) => Number.isFinite(n) && n > 0);

const binanceUrl = "https://data-api.binance.vision/api/v3/";
const pairs = Object.values(markets).flatMap((m) => m.binance ?? []);

const tickers = cached(3, async () => {
  const rows: { symbol: string; lastPrice: string; priceChangePercent: string; closeTime: number }[] = await getJson(
    `${binanceUrl}ticker/24hr?symbols=${encodeURIComponent(JSON.stringify(pairs))}`,
  );
  return new Map(rows.map((r) => [r.symbol, r]));
});

const candles = cached(60, async () => {
  const charts = new Map<string, number[]>();
  await Promise.all(
    pairs.map(async (pair) => {
      try {
        const rows: string[][] = await getJson(`${binanceUrl}klines?symbol=${pair}&interval=15m&limit=96`);
        charts.set(pair, rows.map((r) => Number(r[4])));
      } catch {
        /* The price still shows without its chart. */
      }
    }),
  );
  return charts;
});

async function fromBinance(pair: string): Promise<Quote> {
  const [prices, charts] = await Promise.all([tickers(), candles()]);
  const row = prices.get(pair);
  const price = Number(row?.lastPrice);
  const change = Number(row?.priceChangePercent);
  if (!row || !valid(price) || !Number.isFinite(change)) throw new Error(`No Binance price for ${pair}`);
  return {
    price,
    change,
    time: Math.floor(row.closeTime / 1000),
    currency: "USD",
    source: "Binance",
    spark: [...(charts.get(pair) ?? []), price],
    span: 1,
    open: true,
  };
}

async function fromYahoo(ticker: string): Promise<Quote> {
  const { chart } = await getJson(
    `https://query1.finance.yahoo.com/v8/finance/chart/${ticker}?interval=5m&range=1d`,
  );
  const { meta, timestamp = [], indicators } = chart.result[0];
  const { regularMarketPrice: price, regularMarketTime: time, chartPreviousClose: previous, currency } = meta;
  if (!valid(price, time, previous)) throw new Error(`No Yahoo price for ${ticker}`);
  const session = meta.currentTradingPeriod?.regular;
  const length = session ? session.end - session.start : 0;
  const now = Date.now() / 1000;
  const covered = timestamp.length ? timestamp[timestamp.length - 1] - timestamp[0] : 0;
  return {
    price,
    change: (price / previous - 1) * 100,
    time,
    currency,
    source: "Yahoo Finance",
    spark: [...(indicators.quote[0].close ?? []).filter((n: number | null) => n !== null), price],
    span: length > 0 ? Math.min(1, Math.max(0.05, covered / length)) : 1,
    open: !session || (now >= session.start && now < session.end),
  };
}
const yahoo = new Map(
  Object.values(markets).map((m) => [m.yahoo, cached(30, () => fromYahoo(m.yahoo))] as const),
);

export async function loadQuotes(): Promise<Quotes> {
  const quotes: Quotes = {};
  await Promise.all(
    Object.entries(markets).map(async ([symbol, m]) => {
      const fallback = () => yahoo.get(m.yahoo)!();
      try {
        quotes[symbol] = await (m.binance ? fromBinance(m.binance).catch(fallback) : fallback());
      } catch {
        /* One unavailable market should not hide other quotes. */
      }
    }),
  );
  return quotes;
}
