"use client";
// Activity: what this wallet did, newest first, from the wallet core. Amounts are yours to see (they're
// encrypted on-chain); they're masked here too while balances are hidden.
import { useEffect, useState } from "react";
import { ArrowDownLeft, ArrowLeftRight, ArrowUpRight, FileText, Lock, Shuffle, TrendingUp, Unlock, Vote } from "lucide-react";
import { formatAmount, type ActivityItem } from "@snap/utils/mock";

import { mask, useHideBalances } from "./privacy";
import { getSnap } from "./snap";

const icons: Record<ActivityItem["kind"], typeof ArrowUpRight> = {
  send: ArrowUpRight,
  receive: ArrowDownLeft,
  shield: Lock,
  unshield: Unlock,
  swap: ArrowLeftRight,
  relay: Shuffle,
  perp: TrendingUp,
  prediction: Vote,
  request: FileText,
};

function when(at: number) {
  const s = Math.round((Date.now() - at) / 1000);
  if (s < 60) return "Just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`;
  return new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

export default function ActivityList({ refresh = 0 }: { refresh?: number }) {
  const [items, setItems] = useState<ActivityItem[] | null>(null);
  const { hidden } = useHideBalances();
  useEffect(() => {
    let live = true;
    const load = () => getSnap().then((s) => s.activity.list({ limit: 50 })).then((a) => live && setItems(a), () => live && setItems([]));
    void load();
    const timer = setInterval(load, 5000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [refresh]);

  if (!items) return <p className="actEmpty">Loading activity…</p>;
  if (!items.length) return <p className="actEmpty">Nothing yet. Sends, swaps and trades show up here.</p>;
  const months: { label: string; items: ActivityItem[] }[] = [];
  for (const a of items) {
    const label = new Date(a.at).toLocaleDateString("en-US", { month: "long", year: new Date(a.at).getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
    const group = months.at(-1);
    if (group?.label === label) group.items.push(a);
    else months.push({ label, items: [a] });
  }
  return (
    <div className="actMonths">
      {months.map((m) => (
        <section key={m.label}>
          <h3 className="actMonth">{m.label}</h3>
    <ul className="actList">
      {m.items.map((a) => {
        const Icon = icons[a.kind] ?? ArrowLeftRight;
        // Money in shows "+", money out "−"; moves within the wallet (swaps, relay, shield) show no sign.
        const sign = a.kind === "receive" ? "in" : a.kind === "send" || a.kind === "request" ? "out" : "move";
        return (
          <li key={a.id} className="actRow">
            <span className={`actIcon ${a.kind}`}>
              <Icon size={17} />
            </span>
            <span className="actText">
              <strong>{a.description}</strong>
              <small>
                {when(a.at)}
                {a.counterparty && ` · ${a.counterparty.slice(0, 6)}…${a.counterparty.slice(-4)}`}
              </small>
            </span>
            {a.amount !== null && a.asset && (
              <span className={`actAmount ${sign}`}>
                {sign === "in" ? "+" : sign === "out" ? "−" : ""}
                {mask(hidden, formatAmount(a.amount))} {a.asset}
              </span>
            )}
          </li>
        );
      })}
    </ul>
        </section>
      ))}
    </div>
  );
}
