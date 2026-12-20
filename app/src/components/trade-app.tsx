"use client";

import { useState } from "react";
import { useConnection } from "wagmi";

import { deployment, MARKETS } from "@/lib/deployment";
import { formatPrice } from "@/lib/format";
import { usePositions, usePrices } from "@/lib/hooks";
import { Chart, type PriceMark } from "./chart";
import { OrderForm } from "./order-form";
import { History, isActive, OpenPositions, reveal } from "./positions";
import { usePrivacy, useSecrets } from "./privacy";
import { UnlockBar } from "./unlock";

export function TradeApp() {
  const [marketId, setMarketId] = useState(0);
  const [tab, setTab] = useState<"open" | "history">("open");
  const { address } = useConnection();
  const { view } = usePrivacy();
  const prices = usePrices();
  const positions = usePositions();
  const secrets = useSecrets(
    deployment.exchange,
    positions.flatMap((p) => [p.size, p.isLong, p.collateral, p.lowerTrigger, p.upperTrigger, p.payout]),
  );

  const market = MARKETS[marketId]!;
  const open = positions.filter(isActive);
  const closed = positions.filter((p) => !isActive(p));
  const here = open.find((p) => p.marketId === marketId);
  const shown = here && view === "yours" ? reveal(here, secrets, prices[marketId]) : null;

  const marks: PriceMark[] = [];
  if (here?.entryPrice) marks.push({ label: "Entry", price: Number(here.entryPrice) / 1e8, tone: "ink" });
  if (shown?.liquidation) marks.push({ label: "Liquidation", price: Number(shown.liquidation) / 1e8, tone: "down" });
  if (shown?.stop) marks.push({ label: "Stop", price: Number(shown.stop) / 1e8, tone: "down" });
  if (shown?.target) marks.push({ label: "Target", price: Number(shown.target) / 1e8, tone: "up" });

  return (
    <main className="mx-auto flex w-full max-w-[1400px] flex-1 flex-col gap-4 p-4 sm:p-6">
      <UnlockBar />
      <div className="flex min-w-0 gap-2 overflow-x-auto p-0.5" role="group" aria-label="Market">
        {MARKETS.map((m) => (
          <button
            key={m.id}
            aria-pressed={m.id === marketId}
            onClick={() => setMarketId(m.id)}
            className={`flex shrink-0 items-baseline gap-3 rounded border px-4 py-2 text-sm ${
              m.id === marketId ? "border-ink bg-sheet" : "border-line text-muted hover:border-ink"
            }`}
          >
            <span className="font-medium text-ink">{m.symbol}</span>
            <span className="font-mono tabular-nums">{prices[m.id] ? formatPrice(prices[m.id]!.price) : "–"}</span>
          </button>
        ))}
      </div>

      <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-4 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className="flex min-w-0 flex-col gap-4 max-lg:contents">
          <section className="panel overflow-hidden p-3 max-lg:order-1" aria-label={`${market.name} chart`}>
            <h1 className="px-1 pb-2 text-sm">
              <span className="font-medium">{market.name}</span>
              <span className="text-muted"> · {market.kind === "stock" ? "synthetic stock perp" : "perp"} · up to {market.maxLeverage}×</span>
            </h1>
            <Chart market={market} marks={marks} />
          </section>

          <section className="panel min-w-0 max-lg:order-3" aria-label="Positions">
            <div className="flex gap-5 border-b border-line px-4" role="tablist">
              {(["open", "history"] as const).map((t) => (
                <button
                  key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)}
                  className={`-mb-px border-b-2 py-3 text-sm ${tab === t ? "border-ink font-medium" : "border-transparent text-muted hover:text-ink"}`}
                >
                  {t === "open" ? `Open${open.length ? ` (${open.length})` : ""}` : "History"}
                </button>
              ))}
            </div>
            {!address ? (
              <p className="px-4 py-8 text-sm text-muted">Connect a wallet to see your positions.</p>
            ) : tab === "open" ? (
              <OpenPositions positions={open} secrets={secrets} prices={prices} />
            ) : (
              <History positions={closed} secrets={secrets} />
            )}
            {secrets.error && (
              <p className="border-t border-line px-4 py-3 text-sm text-down">Your positions could not be decrypted. Retrying on the next change.</p>
            )}
          </section>
        </div>
        <div className="max-lg:order-2 lg:sticky lg:top-4">
          <OrderForm key={marketId} market={market} price={prices[marketId]?.price} busy={!!here} />
        </div>
      </div>
    </main>
  );
}
