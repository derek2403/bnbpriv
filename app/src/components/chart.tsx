"use client";

import { useQuery } from "@tanstack/react-query";
import { CandlestickSeries, createChart, LineStyle, type IChartApi, type ISeriesApi, type UTCTimestamp } from "lightweight-charts";
import { useEffect, useRef, useState } from "react";

import type { Market } from "@/lib/deployment";
import { priceDigits } from "@/lib/format";

export type PriceMark = { label: string; price: number; tone: "text" | "long" | "short" | "accent" };

const INTERVALS = { "1m": 60_000, "5m": 300_000, "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000 } as const;
type Interval = keyof typeof INTERVALS;
const COLORS = { text: "#e7e9ec", long: "#22b07d", short: "#ee4f58", accent: "#f0c94a" };

async function fetchCandles(coin: string, interval: Interval) {
  const endTime = Date.now();
  const response = await fetch("https://api.hyperliquid.xyz/info", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "candleSnapshot", req: { coin, interval, startTime: endTime - 400 * INTERVALS[interval], endTime } }),
  });
  if (!response.ok) throw new Error(`Chart data: ${response.status}`);
  return ((await response.json()) as { t: number; o: string; h: string; l: string; c: string }[]).map((c) => ({
    time: (c.t / 1000) as UTCTimestamp, open: Number(c.o), high: Number(c.h), low: Number(c.l), close: Number(c.c),
  }));
}

export function Chart({ market, marks }: { market: Market; marks: PriceMark[] }) {
  const [interval, setInterval] = useState<Interval>("15m");
  const container = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const series = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const fitted = useRef<string | null>(null);
  const candles = useQuery({
    queryKey: ["candles", market.source, interval],
    queryFn: () => fetchCandles(market.source, interval),
    refetchInterval: Math.min(INTERVALS[interval], 15_000),
  });

  useEffect(() => {
    const created = createChart(container.current!, {
      autoSize: true,
      layout: { background: { color: "transparent" }, textColor: "#8a919c", fontFamily: "var(--font-geist-mono), monospace", fontSize: 11, attributionLogo: false },
      grid: { vertLines: { color: "#161a20" }, horzLines: { color: "#161a20" } },
      rightPriceScale: { borderColor: "#20252c" },
      timeScale: { borderColor: "#20252c", timeVisible: true },
      crosshair: { vertLine: { color: "#5d6470", labelBackgroundColor: "#2c323a" }, horzLine: { color: "#5d6470", labelBackgroundColor: "#2c323a" } },
    });
    series.current = created.addSeries(CandlestickSeries, {
      upColor: COLORS.long, downColor: COLORS.short, wickUpColor: COLORS.long, wickDownColor: COLORS.short, borderVisible: false,
    });
    chart.current = created;
    return () => {
      created.remove();
      chart.current = null;
      series.current = null;
    };
  }, []);

  useEffect(() => {
    const digits = priceDigits(candles.data?.at(-1)?.close ?? 100);
    series.current?.applyOptions({ priceFormat: { type: "price", precision: digits, minMove: 10 ** -digits } });
    if (!candles.data || !series.current) return;
    series.current.setData(candles.data);
    const key = `${market.source}:${interval}`;
    if (fitted.current !== key) {
      const last = candles.data.length;
      chart.current?.timeScale().setVisibleLogicalRange({ from: last - 110, to: last + 6 });
      fitted.current = key;
    }
  }, [candles.data, market.source, interval]);

  const marksKey = JSON.stringify(marks);
  useEffect(() => {
    const target = series.current;
    if (!target) return;
    const lines = (JSON.parse(marksKey) as PriceMark[]).map((m) =>
      target.createPriceLine({ price: m.price, title: m.label, color: COLORS[m.tone], lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true }),
    );
    return () => {
      if (series.current === target) lines.forEach((line) => target.removePriceLine(line));
    };
  }, [marksKey]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-line px-2">
        {(Object.keys(INTERVALS) as Interval[]).map((i) => (
          <button key={i} aria-pressed={interval === i} onClick={() => setInterval(i)} className="num rounded px-2 py-1 text-xs text-muted hover:text-text aria-pressed:bg-raised aria-pressed:text-text">
            {i}
          </button>
        ))}
        <span className="ml-auto hidden text-[11px] text-dim sm:inline">Index price: Hyperliquid</span>
      </div>
      <div className="relative min-h-0 flex-1">
        <div ref={container} className="absolute inset-0" />
        {candles.isError && <p className="absolute inset-0 grid place-items-center text-sm text-muted">The chart could not load. Trading is not affected.</p>}
      </div>
    </div>
  );
}
