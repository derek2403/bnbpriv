"use client";

import { MARKETS } from "@/lib/deployment";
import { formatPrice, formatTime, formatUsd } from "@/lib/format";
import { useRecentPositions } from "@/lib/hooks";
import { useAccount, type Row } from "./account";
import { usePrivacy } from "./privacy";

type Event = { key: string; time: bigint; marketId: number; kind: "New" | "Fill" | "Exit"; price?: bigint; mine?: Row };

/** Every trader's recent activity, as the chain shows it: when and at what price, never how much or which way. */
export function Activity() {
  const recent = useRecentPositions(40);
  const { rows } = useAccount();
  const { view } = usePrivacy();
  const mine = new Map(rows.map((r) => [r.id, r]));

  const events: Event[] = recent.flatMap((p) => {
    const own = view === "yours" ? mine.get(p.id) : undefined;
    const base = { marketId: p.marketId, mine: own };
    const list: Event[] = [{ ...base, key: `${p.id}o`, time: p.submittedAt, kind: "New" }];
    if (p.openedAt > 0n) list.push({ ...base, key: `${p.id}f`, time: p.openedAt, kind: "Fill", price: p.entryPrice });
    if (p.closedAt > 0n) list.push({ ...base, key: `${p.id}c`, time: p.closedAt, kind: "Exit", price: p.exitPrice });
    return list;
  });
  events.sort((a, b) => Number(b.time - a.time));

  return (
    <section aria-label="Market activity" className="flex h-full min-h-0 flex-col">
      <h2 className="flex h-9 shrink-0 items-center justify-between border-b border-line px-3 text-[13px] font-medium">
        Activity
        <span className="text-[11px] font-normal text-dim">All traders</span>
      </h2>
      <div className="grid grid-cols-[3.4rem_minmax(0,1fr)_4.6rem_4.2rem] gap-2 px-3 py-1.5 text-[11px] text-dim">
        <span>Time</span><span>Event</span><span className="text-right">Price</span><span className="text-right">Size</span>
      </div>
      <ol className="min-h-0 flex-1 overflow-y-auto">
        {events.slice(0, 60).map((e) => {
          const r = e.mine?.known ? e.mine : undefined;
          return (
            <li key={e.key} className="grid grid-cols-[3.4rem_minmax(0,1fr)_4.6rem_4.2rem] items-center gap-2 px-3 py-[5px] text-[11px] hover:bg-raised">
              <span className="num text-dim">{formatTime(e.time, false)}</span>
              <span className="truncate" title={`${{ New: "Order placed", Fill: "Order filled", Exit: "Position closed" }[e.kind]}, ${MARKETS[e.marketId]?.name}`}>
                <span className="text-muted">{e.kind}</span> {MARKETS[e.marketId]?.symbol}
              </span>
              <span className="num text-right">
                {e.price ? formatPrice(e.price) : r && r.limit ? formatPrice(r.limit) : r ? "Market" : <span className="sealed w-12" role="img" aria-label="Hidden limit price" />}
              </span>
              <span className="num text-right">
                {r ? (
                  <span className={r.isLong ? "text-long" : "text-short"} title={r.isLong ? "Your long" : "Your short"}>{formatUsd(r.size!, 0)}</span>
                ) : (
                  <span className="sealed w-12" role="img" aria-label="Hidden size and side" />
                )}
              </span>
            </li>
          );
        })}
        {events.length === 0 && <li className="px-3 py-6 text-xs text-muted">No trades yet.</li>}
      </ol>
      <p className="shrink-0 border-t border-line px-3 py-2 text-[11px] leading-snug text-dim">
        Everyone sees when and at what price. Size and side stay encrypted{view === "yours" ? ". Yours are shown in green or red" : ""}.
      </p>
    </section>
  );
}
