"use client";

import { useQuery } from "@tanstack/react-query";
import { CandlestickSeries, createChart, LineStyle, type IChartApi, type ISeriesApi, type UTCTimestamp } from "lightweight-charts";
import { useEffect, useRef } from "react";

import type { Market } from "@/lib/deployment";

export type PriceMark = { label: string; price: number; tone: "ink" | "up" | "down" };
type Candle = { t: number; o: string; h: string; l: string; c: string };

const INTERVAL = 15 * 60_000;
const COLORS = { ink: "#161813", up: "#0c7352", down: "#bd3a1f" };

async function fetchCandles(coin: string) {
  const endTime = Date.now();
  const response = await fetch("https://api.hyperliquid.xyz/info", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "candleSnapshot",
      req: { coin, interval: "15m", startTime: endTime - 300 * INTERVAL, endTime },
    }),
  });
  if (!response.ok) throw new Error(`Chart data: ${response.status}`);
  return ((await response.json()) as Candle[]).map((c) => ({
    time: (c.t / 1000) as UTCTimestamp,
    open: Number(c.o),
    high: Number(c.h),
    low: Number(c.l),
    close: Number(c.c),
  }));
}

export function Chart({ market, marks }: { market: Market; marks: PriceMark[] }) {
  const container = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const series = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const fitted = useRef<string | null>(null);
  const candles = useQuery({
    queryKey: ["candles", market.source],
    queryFn: () => fetchCandles(market.source),
    refetchInterval: 15_000,
  });

  useEffect(() => {
    const created = createChart(container.current!, {
      autoSize: true,
      layout: { background: { color: "transparent" }, textColor: "#62665b", fontFamily: "var(--font-geist-mono), monospace" },
      grid: { vertLines: { color: "#e7e9df" }, horzLines: { color: "#e7e9df" } },
      rightPriceScale: { borderColor: "#d8dace" },
      timeScale: { borderColor: "#d8dace", timeVisible: true },
    });
    series.current = created.addSeries(CandlestickSeries, {
      upColor: COLORS.up, downColor: COLORS.down, wickUpColor: COLORS.up, wickDownColor: COLORS.down, borderVisible: false,
    });
    chart.current = created;
    fitted.current = null;
    return () => {
      created.remove();
      chart.current = null;
      series.current = null;
    };
  }, []);

  useEffect(() => {
    if (!candles.data || !series.current) return;
    series.current.setData(candles.data);
    if (fitted.current !== market.source) {
      const last = candles.data.length;
      chart.current?.timeScale().setVisibleLogicalRange({ from: last - 120, to: last + 4 });
      fitted.current = market.source;
    }
  }, [candles.data, market.source]);

  const marksKey = JSON.stringify(marks);
  useEffect(() => {
    const target = series.current;
    if (!target) return;
    const lines = (JSON.parse(marksKey) as PriceMark[]).map((m) =>
      target.createPriceLine({
        price: m.price, title: m.label, color: COLORS[m.tone], lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true,
      }),
    );
    return () => {
      // The chart may already be gone when the page is left.
      if (series.current === target) lines.forEach((line) => target.removePriceLine(line));
    };
  }, [marksKey]);

  return (
    <div className="relative h-[360px] lg:h-[420px]">
      <div ref={container} className="absolute inset-0" />
      {candles.isError && (
        <p className="absolute inset-0 grid place-items-center text-sm text-muted">
          The chart could not load. Trading is not affected.
        </p>
      )}
    </div>
  );
}
