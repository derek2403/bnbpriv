"use client";

import { useEffect, useRef, useState } from "react";

import { MARKETS, type Market } from "@/lib/deployment";
import { formatAge, formatPercent, formatPrice } from "@/lib/format";
import { useMarketStats, type OraclePrice } from "@/lib/hooks";
import { hourlyBorrowRate } from "@/lib/math";
import { ChevronIcon } from "./icons";

export function MarketBar({ market, prices, onSelect }: { market: Market; prices: (OraclePrice | undefined)[]; onSelect: (id: number) => void }) {
  const stats = useMarketStats(market).data;
  const price = prices[market.id];
  const now = useNow();
  const change = stats?.change24h;

  return (
    <div className="flex h-14 shrink-0 items-center gap-6 overflow-x-auto border-b border-line px-3 sm:px-4">
      <MarketPicker market={market} prices={prices} onSelect={onSelect} />
      <div className="num text-lg font-medium">{price ? formatPrice(price.price) : "–"}</div>
      <Stat label="24h change">
        {change === undefined ? "–" : <span className={change >= 0 ? "text-long" : "text-short"}>{formatPercent(change)}</span>}
      </Stat>
      <Stat label="24h high">{stats ? formatPrice(stats.high24h) : "–"}</Stat>
      <Stat label="24h low">{stats ? formatPrice(stats.low24h) : "–"}</Stat>
      <Stat label="Borrow / hour">{formatPercent(hourlyBorrowRate(market) * 100, false)}</Stat>
      <Stat label="Max leverage">{market.maxLeverage}×</Stat>
      <Stat label="Oracle update">{price ? formatAge(now - Number(price.timestamp)) : "–"}</Stat>
      <Stat label="Open interest">
        <span className="sealed w-14" role="img" aria-label="Encrypted" title="Encrypted: nobody can see how much is open, or on which side" />
      </Stat>
    </div>
  );
}

function Stat({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="hidden shrink-0 flex-col leading-tight md:flex">
      <span className="text-[11px] text-muted">{label}</span>
      <span className="num text-[13px]">{children}</span>
    </div>
  );
}

function useNow() {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

function MarketPicker({ market, prices, onSelect }: { market: Market; prices: (OraclePrice | undefined)[]; onSelect: (id: number) => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => !box.current?.contains(event.target as Node) && setOpen(false);
    const escape = (event: KeyboardEvent) => event.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  return (
    <div className="relative shrink-0" ref={box}>
      <button aria-expanded={open} aria-haspopup="listbox" onClick={() => setOpen(!open)} className="flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-raised">
        <MarketBadge market={market} />
        <span className="text-[15px] font-semibold">{market.symbol}-USD</span>
        <ChevronIcon className={`size-4 text-muted transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {open && (
        <div role="listbox" aria-label="Markets" className="absolute left-0 z-50 mt-1 w-80 rounded-lg border border-line-strong bg-raised p-1.5 shadow-2xl">
          <div className="grid grid-cols-[1fr_auto_auto] px-3 py-1.5 text-[11px] text-muted"><span>Market</span><span className="w-24 text-right">Price</span><span className="w-12 text-right">Max</span></div>
          {MARKETS.map((m) => (
            <button
              key={m.id} role="option" aria-selected={m.id === market.id}
              onClick={() => { onSelect(m.id); setOpen(false); }}
              className="grid w-full grid-cols-[1fr_auto_auto] items-center rounded-md px-3 py-2 text-left text-[13px] hover:bg-line aria-selected:bg-line"
            >
              <span className="flex items-center gap-2"><MarketBadge market={m} /><span className="font-medium">{m.symbol}</span><span className="text-muted">{m.name}</span></span>
              <span className="num w-24 text-right">{prices[m.id] ? formatPrice(prices[m.id]!.price) : "–"}</span>
              <span className="num w-12 text-right text-muted">{m.maxLeverage}×</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const BADGE: Record<string, string> = { BTC: "#f7931a", ETH: "#8c8cf0", BNB: "#f0b90b", NVDA: "#76b900", TSLA: "#e82127" };

export function MarketBadge({ market }: { market: Market }) {
  return (
    <span className="grid size-5 shrink-0 place-items-center rounded-full text-[9px] font-bold text-bg" style={{ background: BADGE[market.symbol] ?? "#8a919c" }} aria-hidden>
      {market.symbol[0]}
    </span>
  );
}
