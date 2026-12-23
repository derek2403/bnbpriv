"use client";
// What Predict.fun's page shows: the "Weekly forecasts" strip and the market cards. Both draw only what
// snap.protocols' predictfun adapter read from Predict.fun's testnet API. Predict.fun's own pictures are never
// loaded (that would show its image host the user's IP address): cards use SNAP!'s logos and icons.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Bitcoin, ChartLine, Check, Clapperboard, Gamepad2, Landmark, Link, Pause, Play, Star, Trophy, Vote } from "lucide-react";
import type { ProtocolAdapters } from "@snap/utils/mock";

import { TokenIcon } from "../../Icons";
import { coinImages } from "../../images";
import { marketUrl } from "../marketLinks";
import { adapterOf } from "./shared";

type Actions = ProtocolAdapters["predictfun"]["actions"];
export type Market = Awaited<ReturnType<Actions["markets"]>>["markets"][number];
export type Category = Awaited<ReturnType<Actions["category"]>>;

/** One card: a question, or several markets of one category. */
export interface Group {
  slug: string;
  title: string;
  endsAt: string | null;
  variant: string | null;
  tags: string[];
  markets: Market[];
}

/** The first outcome's chance, 0..1: the middle of its best bid and ask, or the one side there is. */
export function chanceOf(m: Market): number | null {
  const o = m.outcomes[0];
  if (!o) return null;
  if (o.bestBid !== null && o.bestAsk !== null) return (o.bestBid + o.bestAsk) / 2;
  return o.bestAsk ?? o.bestBid;
}
const pct = (p: number | null) => (p === null ? "–" : `${Math.round(p * 100)}%`);
const byChance = (a: Market, b: Market) => (chanceOf(b) ?? 0) - (chanceOf(a) ?? 0);
const canTrade = (m: Market) => (m.tradingStatus === "OPEN" || m.tradingStatus === "MATCHING_NOT_ENABLED") && chanceOf(m) !== null;

export const volumeOf = (g: Group) => g.markets.reduce((s, m) => s + (m.volumeTotalUsd ?? m.volume24hUsd ?? 0), 0);
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

/** Tags Predict.fun's team uses for its own checks: no topic for a person to browse. */
const INTERNAL_TAG = /^qa-|^predict protocol$/i;

/** Markets of one category become one card, in the order the list came. */
export function groupMarkets(markets: Market[]): Group[] {
  const groups = new Map<string, Group>();
  for (const m of markets) {
    const g = groups.get(m.categorySlug);
    if (g) g.markets.push(m);
    else
      groups.set(m.categorySlug, {
        slug: m.categorySlug,
        title: m.category?.title ?? m.question,
        endsAt: m.category?.endsAt ?? null,
        variant: m.category?.variant ?? null,
        tags: (m.category?.tags ?? []).map((t) => t.name).filter((t) => !INTERNAL_TAG.test(t)),
        markets: [m],
      });
  }
  return [...groups.values()];
}

/** A category read by its slug (a shared or starred market); null when nothing in it trades. */
export function groupOfCategory(c: Category): Group | null {
  const markets = c.markets.filter(canTrade);
  if (!markets.length) return null;
  return { slug: c.slug, title: c.title, endsAt: c.endsAt, variant: c.variant ?? null, tags: c.tags.map((t) => t.name).filter((t) => !INTERNAL_TAG.test(t)), markets };
}

const ended = (g: Group) => g.endsAt !== null && Date.parse(g.endsAt) <= Date.now();

// ------------------------------------------------------------------ icon

/** Up/down rounds of gold and silver have no coin logo; everything else goes by its title, then its tags. */
function MarketIcon({ group }: { group: Group }) {
  const symbol = group.slug.split("-")[0]!.toUpperCase();
  if (/UP_DOWN/.test(group.variant ?? "") && symbol in coinImages) return <TokenIcon symbol={symbol} size={44} />;
  const text = `${group.title} ${group.tags.join(" ")}`;
  const icon: [RegExp, string, ReactNode][] = [
    [/bitcoin|\bbtc\b/i, "gold", <Bitcoin key="i" size={24} />],
    [/trump|president|\bfed\b|house|senate|government|election|politic/i, "blue", <Landmark key="i" size={22} />],
    [/esports|counter-strike|dota|\blol\b|honor of kings/i, "violet", <Gamepad2 key="i" size={22} />],
    [/\bnba\b|\bnfl\b|sport|soccer|tennis|\bvs\.? /i, "green", <Trophy key="i" size={22} />],
    [/finance|stock|econom|crypto|\bbnb\b|\beth\b/i, "gold", <ChartLine key="i" size={22} />],
    [/culture|movie|oscar|music|pikachu/i, "violet", <Clapperboard key="i" size={22} />],
  ];
  const [, tone, glyph] = icon.find(([re]) => re.test(text)) ?? [null, "plain", <Vote key="i" size={22} />];
  return (
    <span className={`pfIcon ${tone}`} aria-hidden>
      {glyph}
    </span>
  );
}

// ------------------------------------------------------------------ weekly forecasts

/** The market a forecast names: the likeliest one of its category. */
const leaderOf = (g: Group) => [...g.markets].sort(byChance)[0]!;
const FORECASTS = 10;

/** Change of the first outcome's chance over the past week, in points; null when Predict.fun has no history. */
type Changes = Record<number, number | null>;

export function WeeklyForecasts({ groups, pick }: { groups: Group[]; pick: (m: Market) => void }) {
  const [paused, setPaused] = useState(false);
  const [changes, setChanges] = useState<Changes>({});
  const items = groups
    .filter((g) => !ended(g))
    .sort((a, b) => volumeOf(b) - volumeOf(a))
    .slice(0, FORECASTS)
    .map((g) => ({ group: g, market: leaderOf(g) }));
  const ids = items.map((i) => i.market.id).join(",");

  // One history read after another (Predict.fun limits rates); each pill fills in as its answer arrives.
  useEffect(() => {
    if (!ids) return;
    const stop = new AbortController();
    void (async () => {
      const a = await adapterOf("predictfun");
      for (const id of ids.split(",").map(Number)) {
        if (stop.signal.aborted) return;
        const points = await a.actions.history(id, "7d", stop.signal).then((h) => h.points, () => []);
        if (stop.signal.aborted) return;
        const change = points.length > 1 ? Math.round((points[points.length - 1]!.chance - points[0]!.chance) * 100) : null;
        setChanges((c) => ({ ...c, [id]: change }));
      }
    })().catch(() => undefined);
    return () => stop.abort();
  }, [ids]);

  if (!items.length) return null;
  // Each half of the track is wide enough to fill the strip, so the loop never shows a gap.
  const copies = Math.max(1, Math.ceil(8 / items.length));
  const half = Array.from({ length: copies }, () => items).flat();
  const pill = ({ group, market }: (typeof items)[number], i: number, spare: boolean) => {
    const change = changes[market.id];
    const leader = group.markets.length > 1 ? market.title : market.outcomes[0]?.name !== "Yes" ? market.outcomes[0]?.name : "";
    return (
      <li key={i} aria-hidden={spare || undefined}>
        <button type="button" className="pfPill" tabIndex={spare ? -1 : undefined} onClick={() => pick(market)}>
          <b>{group.title}</b>
          {leader && <span className="pfPillLead">{leader}</span>}
          <span>{pct(chanceOf(market))}</span>
          {change != null && (
            <em className={change > 0 ? "up" : change < 0 ? "down" : ""} title="Change over the past 7 days, in percentage points">
              ({change > 0 ? "+" : change < 0 ? "−" : ""}
              {Math.abs(change)}% 1W){change > 0 ? " ▲" : change < 0 ? " ▼" : ""}
            </em>
          )}
        </button>
      </li>
    );
  };
  return (
    <section className="pfWeekly" aria-label="Weekly forecasts">
      <h3>Weekly forecasts</h3>
      <button type="button" className="pfPause" aria-label={paused ? "Play the forecasts" : "Pause the forecasts"} onClick={() => setPaused((p) => !p)}>
        {paused ? <Play size={11} fill="currentColor" /> : <Pause size={11} fill="currentColor" />}
      </button>
      <div className="pfTicker">
        <ul className={paused ? "paused" : ""} style={{ animationDuration: `${half.length * 6}s` }}>
          {half.map((x, i) => pill(x, i, i >= items.length))}
          {half.map((x, i) => pill(x, half.length + i, true))}
        </ul>
      </div>
    </section>
  );
}

// ------------------------------------------------------------------ cards

function Gauge({ chance, label }: { chance: number | null; label: string }) {
  const p = chance ?? 0;
  const arc = Math.PI * 34;
  return (
    <div className={`pfGauge ${p < 0.34 ? "low" : p < 0.6 ? "mid" : "high"}`}>
      <svg viewBox="0 0 80 44" width={80} height={44} aria-hidden>
        <path d="M6 40a34 34 0 0 1 68 0" />
        <path className="pfArc" d="M6 40a34 34 0 0 1 68 0" strokeDasharray={`${Math.max(0.02, p) * arc} ${arc}`} />
      </svg>
      <b>{pct(chance)}</b>
      <small>{label}</small>
    </div>
  );
}

function CopyLink({ slug, title }: { slug: string; title: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <button
      type="button"
      className="pfRound"
      aria-label={copied ? "Link copied" : `Copy link to ${title}`}
      title={copied ? "Link copied" : "Copy link"}
      onClick={() =>
        void navigator.clipboard.writeText(marketUrl(slug)).then(
          () => {
            setCopied(true);
            clearTimeout(timer.current);
            timer.current = setTimeout(() => setCopied(false), 1800);
          },
          () => undefined,
        )
      }
    >
      {copied ? <Check size={16} /> : <Link size={16} />}
    </button>
  );
}

function when(g: Group): ReactNode {
  if (!g.endsAt) return null;
  if (ended(g)) return <span>Ended, awaiting result</span>;
  if (/UP_DOWN/.test(g.variant ?? ""))
    return (
      <span className="pfLive">
        <i /> Live
      </span>
    );
  const end = new Date(g.endsAt);
  return <span>Ends {end.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(end.getFullYear() !== new Date().getFullYear() ? { year: "numeric" } : {}) })}</span>;
}

export function MarketCard({ group, starred, toggleStar, pick, linked }: { group: Group; starred: boolean; toggleStar: () => void; pick: (m: Market, outcome: number) => void; linked?: boolean }) {
  const [all, setAll] = useState(false);
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (linked) ref.current?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [linked]);
  const single = group.markets.length === 1 ? group.markets[0]! : null;
  const title = single ? single.question : group.title;
  const rows = single ? [] : [...group.markets].sort(byChance);
  const volume = volumeOf(group);
  const end = when(group);
  const buy = (m: Market, i: number, className: string) => (
    <button type="button" key={i} className={`${className} ${i === 0 ? "yes" : "no"}`} aria-label={`${m.outcomes[i]!.name}: ${m.question}`} title={m.outcomes[i]!.name} onClick={() => pick(m, i)}>
      <span>{m.outcomes[i]!.name}</span>
    </button>
  );
  const first = single?.outcomes[0]?.name ?? "";
  return (
    <li ref={ref} className={`pfCard ${linked ? "linked" : ""}`} aria-label={title}>
      <div className="pfHead">
        <MarketIcon group={group} />
        <h4 title={title}>{title}</h4>
        <div className="pfTools">
          <CopyLink slug={group.slug} title={title} />
          <button type="button" className="pfRound" aria-pressed={starred} aria-label={`Star ${title}`} title={starred ? "Remove star" : "Star"} onClick={toggleStar}>
            <Star size={16} fill={starred ? "currentColor" : "none"} />
          </button>
        </div>
      </div>
      {single ? (
        <>
          <Gauge chance={chanceOf(single)} label={first === "Yes" ? "chance" : first} />
          <div className="pfBuy">{single.outcomes.map((_, i) => buy(single, i, "pfBig"))}</div>
        </>
      ) : (
        <ul className={`pfRows ${all ? "all" : ""}`}>
          {(all ? rows : rows.slice(0, 2)).map((m) => (
            <li key={m.id}>
              <span title={m.question}>{m.title}</span>
              <b>{pct(chanceOf(m))}</b>
              {m.outcomes.map((_, i) => buy(m, i, "pfSmall"))}
            </li>
          ))}
        </ul>
      )}
      <div className="pfFoot">
        <span>${compact.format(volume)} Vol.</span>
        {end}
        {rows.length > 2 && (
          <button type="button" className="pfMore" aria-expanded={all} onClick={() => setAll((x) => !x)}>
            {all ? "Show less" : `+${rows.length - 2} more`}
          </button>
        )}
      </div>
    </li>
  );
}

export function CardSkeletons() {
  return (
    <div className="pfGrid" role="status" aria-label="Reading Predict.fun's markets…">
      {Array.from({ length: 6 }, (_, i) => (
        <div key={i} className="pfCard pfWait" aria-hidden />
      ))}
    </div>
  );
}

// ------------------------------------------------------------------ stars

const STARS = "snap-predict-stars";

/** Starred markets (category slugs), kept on this device only. */
export function useStars() {
  const [stars, setStars] = useState<string[]>(() => {
    try {
      const v: unknown = JSON.parse(localStorage.getItem(STARS) ?? "[]");
      return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
    } catch {
      return [];
    }
  });
  const toggle = (slug: string) => {
    const next = stars.includes(slug) ? stars.filter((s) => s !== slug) : [...stars, slug];
    setStars(next);
    try {
      localStorage.setItem(STARS, JSON.stringify(next));
    } catch {
      // Storage is full or blocked: the star lasts until the page closes.
    }
  };
  return { stars, toggle };
}
