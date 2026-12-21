"use client";
// The live columns of a price list: a small chart, the price, and the change on a coloured badge, with headers
// that sort by price or change.
import { useState } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";

import { signedPct } from "./data";
import { priceText, type Quote, type Quotes } from "./quotes";

const direction = (change: number) => (change >= 0.005 ? "up" : change <= -0.005 ? "down" : "flat");

function Sparkline({ spark, span, change }: Quote) {
  if (spark.length < 2) return null;
  const low = Math.min(...spark);
  const range = Math.max(...spark) - low || 1;
  const right = span * 100;
  const line = spark
    .map((p, i) => `${((i / (spark.length - 1)) * right).toFixed(2)} ${(30 - ((p - low) / range) * 28).toFixed(2)}`)
    .join("L");
  return (
    <svg className={direction(change)} viewBox="0 0 100 32" preserveAspectRatio="none" aria-hidden>
      <path d={`M${line}L${right} 32L0 32Z`} fill="currentColor" fillOpacity={0.1} />
      <path d={`M${line}`} fill="none" stroke="currentColor" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

/** The chart, price and badge cells. Without a quote they hold their place with a dash. */
export function QuoteCells({ quote, loading }: { quote?: Quote; loading: boolean }) {
  if (!quote)
    return (
      <>
        <span className="lqSpark" />
        <span className="lqPrice none" title={loading ? undefined : "No live price for this market"}>
          {loading ? "…" : "—"}
        </span>
        <span className="lqBadge none" />
      </>
    );
  const side = direction(quote.change);
  const basis = quote.source === "Binance" ? "last 24 hours" : "since the previous close";
  const about = `${quote.source}, ${basis}. Price at ${new Date(quote.time * 1000).toLocaleString("en-US")}`;
  return (
    <>
      <span className="lqSpark">
        <Sparkline {...quote} />
      </span>
      <span className={`lqPrice ${side}`} title={about}>
        {priceText(quote)}
      </span>
      <span className={`lqBadge ${side}`} title={about}>
        {signedPct(quote.change)}
      </span>
    </>
  );
}

type Column = "price" | "change";
type Sort = { by: Column; dir: 1 | -1 } | null;

/** Sorting for a price list: highest first, then lowest first, then back to the list's own order. */
export function useQuoteSort(quotes: Quotes | null) {
  const [sort, setSort] = useState<Sort>(null);
  function sorted<T>(rows: T[], symbolOf: (row: T) => string | undefined) {
    if (!sort) return rows;
    const value = (row: T) => quotes?.[symbolOf(row) ?? ""]?.[sort.by];
    return [...rows].sort((a, b) => {
      const [x, y] = [value(a), value(b)];
      // Rows without a price stay at the end either way.
      if (x === undefined || y === undefined) return Number(x === undefined) - Number(y === undefined);
      return (x - y) * sort.dir;
    });
  }
  const header = (by: Column, label: string, className: string) => {
    const dir = sort?.by === by ? sort.dir : 0;
    const Arrow = dir === 1 ? ChevronUp : ChevronDown;
    return (
      <button
        type="button"
        className={`lqSort ${className}`}
        data-on={dir !== 0}
        aria-label={`Sort by ${by}${dir ? `, now ${dir === 1 ? "lowest" : "highest"} first` : ""}`}
        onClick={() => setSort(dir === 0 ? { by, dir: -1 } : dir === -1 ? { by, dir: 1 } : null)}
      >
        {label}
        <Arrow size={14} />
      </button>
    );
  };
  return {
    sorted,
    headers: (
      <>
        {header("price", "Price", "lqPrice")}
        {header("change", "% Chg", "lqBadge")}
      </>
    ),
  };
}

/** Whether the prices on screen are still updating. */
export function LiveTag({ live, loading }: { live: boolean; loading: boolean }) {
  return (
    <span className="lqLive" data-live={live} role="status">
      {live ? "Live prices" : loading ? "Connecting…" : "Not updating"}
    </span>
  );
}
