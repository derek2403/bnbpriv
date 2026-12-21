"use client";
import { Label, Pie, PieChart, ResponsiveContainer, Sector } from "recharts";
import { useEffect, useState, useMemo } from "react";
import { Eye, EyeOff } from "lucide-react";
import { holdings, performance, signedPct, usd, type Account } from "./data";
import Dropdown from "./Dropdown";
import { mask, useHideBalances } from "./privacy";
import { loadQuotes, type Quotes } from "./quotes";

// Symbol-specific shades keep stars recognizable across account and filter changes.
const palette = {
  Tokens: {
    base: "#006b50",
    shades: {
      ETH: "#049568",
      BTC: "#25b584",
      BNB: "#59ce9b",
      PEPE: "#88dfae",
      SHIB: "#b1ebd2",
    },
  },
  RWA: {
    base: "#c35422",
    shades: { PAXG: "#eb7329", NVDA: "#ff9956", UUUU: "#ffbf84" },
  },
  Stablecoins: {
    base: "#2656b4",
    shades: { USDC: "#4185e9", USDT: "#81baff" },
  },
  Positions: { base: "#9a3fa8", shades: {} },
};

function allocation(accounts: Account[], starred: ReadonlySet<string>) {
  const assets = holdings(...accounts);
  const { balance: total, change, percent } = performance(assets);
  // Partition each category before moving on to the next, keeping its angular span fixed.
  const segments = Object.entries(palette).flatMap(([group, colors]) => {
    const members = assets
      .filter((t) => (t.group === "Memecoins" ? "Tokens" : t.group) === group)
      .sort((a, b) => b.value - a.value);
    const shades: Record<string, string> = colors.shades;
    // Follow the palette from dark to light regardless of account balance.
    const order = Object.keys(shades);
    const individual = members
      .filter((t) => starred.has(t.symbol) && shades[t.symbol])
      .sort((a, b) => order.indexOf(a.symbol) - order.indexOf(b.symbol))
      .map((t) => ({
        group,
        name: t.symbol,
        fill: shades[t.symbol]!,
        items: [t],
        individual: true,
      }));
    const rest = members.filter(
      (t) => !starred.has(t.symbol) || !shades[t.symbol],
    );
    return [
      { group, name: group, fill: colors.base, items: rest, individual: false },
      ...individual,
    ].filter((segment) => segment.items.length);
  });
  let offset = 0;
  const slices = segments.map((segment) => {
    const value = segment.items.reduce((sum, t) => sum + t.value, 0);
    const share = value / total;
    const start = offset;
    offset += share;
    return {
      ...segment,
      value,
      share,
      start,
      percent: (share * 100).toFixed(1) + "%",
    };
  });
  return { slices, total, change, percent };
}

/** The palette group an asset's chart group belongs to (memecoins sit with tokens). */
const groupOf = (group: string) => (group === "Memecoins" ? "Tokens" : group);

/** Mixes a hex colour towards white: 0 keeps it, 1 is white. */
function lighten(hex: string, amount: number) {
  const n = parseInt(hex.slice(1), 16);
  const mix = (c: number) => Math.round(c + (255 - c) * amount);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(mix);
  return `#${((r! << 16) | (g! << 8) | b!).toString(16).padStart(6, "0")}`;
}

/**
 * One category on its own: a slice per asset, largest first, from the category's colour (largest) to lighter
 * shades (smaller), so the allocation inside the category reads at a glance.
 */
function breakdown(accounts: Account[], group: keyof typeof palette) {
  const members = holdings(...accounts)
    .filter((t) => groupOf(t.group) === group)
    .sort((a, b) => b.value - a.value);
  const { balance: total, change, percent } = performance(members);
  const base = palette[group].base;
  let offset = 0;
  const slices = members.map((t, i) => {
    const share = total ? t.value / total : 0;
    const start = offset;
    offset += share;
    return {
      group,
      name: t.symbol,
      label: t.name,
      fill: lighten(base, members.length > 1 ? (i / (members.length - 1)) * 0.62 : 0),
      items: [t],
      individual: true,
      value: t.value,
      share,
      start,
      percent: (share * 100).toFixed(1) + "%",
    };
  });
  return { slices, total, change, percent };
}

type Slice = ReturnType<typeof allocation>["slices"][number] & { label?: string };
function useQuotes() {
  const [quotes, setQuotes] = useState<Quotes | null>(null);
  useEffect(() => {
    let active = true;
    async function refresh() {
      if (document.hidden) return;
      try {
        const data = location.protocol.endsWith("-extension:")
          ? await loadQuotes()
          : await fetch("/api/quotes").then((r) => r.json());
        if (active) setQuotes(data);
      } catch {
        if (active) setQuotes({});
      }
    }
    refresh();
    const timer = setInterval(refresh, 60000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);
  return quotes;
}

function QuotePanel({
  slice,
  quotes,
  hidden,
}: {
  slice: Slice;
  quotes: Quotes | null;
  hidden: boolean;
}) {
  const onRight = Math.sin((slice.start + slice.share / 2) * Math.PI * 2) < 0;
  return (
    <div
      id="allocation-tip"
      role="tooltip"
      className={"quotePanel " + (onRight ? "east" : "west")}
    >
      <h2>
        <i style={{ background: slice.fill }} />
        {slice.label ?? slice.name}
        <span className="quoteShare">{slice.percent}</span>
      </h2>
      <div className="quoteValue">{mask(hidden, usd(slice.value))}</div>
      <div className="quoteLine quoteLabels">
        <span>Asset</span>
        <span>Change</span>
        <span>{slice.name === "Positions" ? "Underlying" : "Price"}</span>
      </div>
      {slice.items.map(({ symbol }) => {
        const quote = quotes?.[symbol.split("-")[0]!];
        const stamp = quote && new Date(quote.time * 1000);
        return (
          <div className="quoteLine" key={symbol}>
            <b>{symbol}</b>
            {quote && stamp ? (
              <>
                <span
                  className={
                    quote.change >= 0.005
                      ? "positive"
                      : quote.change <= -0.005
                        ? "negative"
                        : ""
                  }
                >
                  {/* Rounds to 0.00 without a sign, never "-0.00". */}
                  {Math.abs(quote.change) < 0.005 ? "0.00" : `${quote.change > 0 ? "+" : ""}${quote.change.toFixed(2)}`}%
                </span>
                <span>
                  {quote.price.toLocaleString("en-US", {
                    style: "currency",
                    currency: "USD",
                    minimumFractionDigits: 2,
                    maximumFractionDigits:
                      quote.price < 0.01 ? 9 : quote.price < 2 ? 5 : 2,
                  })}
                  <time dateTime={stamp.toISOString()}>
                    {stamp.toLocaleString("en-US", {
                      month: "short",
                      day: "numeric",
                      hour: "2-digit",
                      minute: "2-digit",
                      hour12: false,
                    })}
                  </time>
                </span>
              </>
            ) : (
              <span className="unquoted">
                {quotes ? "Unavailable" : "Loading…"}
              </span>
            )}
          </div>
        );
      })}
      <footer>Prices from Yahoo Finance, against the previous close. May be delayed.</footer>
    </div>
  );
}

export default function Portfolio({
  accounts,
  starred,
  eye = true,
}: {
  accounts: Account[];
  starred: ReadonlySet<string>;
  /** Show the hide-balances button here (off where another control has it, e.g. the desktop balance card). */
  eye?: boolean;
}) {
  const [scope, setScope] = useState("all");
  /** A category shown on its own ("" for every category). */
  const [focus, setFocus] = useState("");
  const [hover, setHover] = useState("");
  const [pinned, setPinned] = useState("");
  const { hidden, toggle } = useHideBalances();
  const quotes = useQuotes();
  const { included, all, view } = useMemo(() => {
    const included = accounts.filter((a) => scope === "all" || scope === a.address);
    const all = allocation(included, starred);
    const view = focus && focus in palette ? breakdown(included, focus as keyof typeof palette) : all;
    return { included, all, view };
  }, [accounts, scope, starred, focus]);
  const { slices, total, change, percent } = view;
  const categories = [...new Map(all.slices.map((s) => [s.group, palette[s.group as keyof typeof palette].base])).entries()];
  const selected = slices.find((s) => s.name === (hover || pinned));
  const focusShare = focus && all.total ? ((view.total / all.total) * 100).toFixed(1) + "% of funds" : "";
  function clear() {
    setPinned("");
    setHover("");
  }
  // SVG pointer presses can leave keyboard focus outside this section.
  useEffect(() => {
    function dismiss(e: KeyboardEvent) {
      if (e.key === "Escape") clear();
    }
    window.addEventListener("keydown", dismiss);
    return () => window.removeEventListener("keydown", dismiss);
  }, []);
  // A category that's no longer held (another account selected) falls back to every category.
  useEffect(() => {
    if (focus && !categories.some(([c]) => c === focus)) setFocus("");
  }, [focus, categories]);
  function pin(s: Slice) {
    setHover("");
    setPinned((current) => (current === s.name ? "" : s.name));
  }
  return (
    <section
      className="portfolio"
      aria-label="Asset allocation"
      onClick={(e) => {
        if (!(e.target as Element).closest("button,path,label")) clear();
      }}
    >
      <div className="fundTotal">
        <div className="allocationScope">
          <h2>
            Asset allocation
            {eye && (
            <button
              className="eyeToggle"
              aria-label={hidden ? "Show balances" : "Hide balances"}
              aria-pressed={hidden}
              onClick={toggle}
            >
              {hidden ? <EyeOff size={16} /> : <Eye size={16} />}
            </button>
            )}
          </h2>
          <Dropdown
            className="scopeDropdown"
            ariaLabel="Accounts in the chart"
            value={scope}
            onChange={(v) => {
              clear();
              setScope(v);
            }}
            options={[
              { value: "all", label: "All accounts" },
              ...accounts.map((a) => ({ value: a.address, label: a.name })),
            ]}
          />
        </div>
        {all.total > 0 && (
          <Dropdown
            className="categoryDropdown"
            ariaLabel="Category"
            align="right"
            value={focus}
            onChange={(v) => {
              clear();
              setFocus(v);
            }}
            options={[
              { value: "", label: "All assets" },
              ...categories.map(([c, color]) => ({
                value: c,
                label: c,
                swatch: color,
                hint: all.total ? ((all.slices.filter((s) => s.group === c).reduce((n, s) => n + s.value, 0) / all.total) * 100).toFixed(0) + "%" : undefined,
              })),
            ]}
          />
        )}
      </div>
      {total > 0 ? (
        <div className="pieArea">
          <ResponsiveContainer width="100%" height="100%">
            <PieChart
              className="fundPie"
              margin={{ top: 0, left: 0, right: 0, bottom: 0 }}
              accessibilityLayer={false}
            >
              <Pie
                data={slices}
                dataKey="value"
                nameKey="name"
                innerRadius="60%"
                outerRadius="95%"
                startAngle={90}
                endAngle={-270}
                // Outline each slice in its own color so antialiasing cannot
                // leave a pale hairline where two neighbors meet.
                shape={(sector) => (
                  <Sector {...sector} stroke={sector.fill} strokeWidth={1} />
                )}
                isAnimationActive={false}
                onMouseEnter={(_, i) => setHover(slices[i]?.name ?? "")}
                onMouseLeave={() => setHover("")}
                onClick={(_, i) => {
                  const slice = slices[i];
                  if (slice) pin(slice);
                }}
              >
                <Label
                  content={({ viewBox }) => {
                    if (!viewBox || !("cx" in viewBox) || !("cy" in viewBox))
                      return null;
                    const { cx, cy } = viewBox;
                    return (
                      <text
                        x={cx}
                        y={cy}
                        textAnchor="middle"
                        dominantBaseline="middle"
                      >
                        <tspan x={cx} y={cy} dy="-2.5em" className="pieName">
                          {focus || "Total assets"}
                        </tspan>
                        <tspan x={cx} y={cy} className="pieValue">
                          {mask(hidden, usd(total))}
                        </tspan>
                        <tspan
                          x={cx}
                          y={cy}
                          dy="2.12em"
                          className="pieChange"
                          fill={
                            hidden || focus
                              ? "#695361"
                              : change < 0
                                ? "#de2637"
                                : change > 0
                                  ? "#00805c"
                                  : "#695361"
                          }
                        >
                          {focus
                            ? focusShare
                            : hidden
                              ? `${signedPct(percent)} today`
                              : `${change > 0 ? "+" : ""}${usd(change)} (${signedPct(percent)})`}
                        </tspan>
                      </text>
                    );
                  }}
                />
              </Pie>
            </PieChart>
          </ResponsiveContainer>
          {selected && <QuotePanel slice={selected} quotes={quotes} hidden={hidden} />}
        </div>
      ) : (
        <p>
          <strong>{mask(hidden, usd(0))}</strong>No assets in this account
        </p>
      )}
      {focus ? (
        <div className="starKey" aria-label={`${focus} by asset`}>
          {slices.map((s) => (
            <button
              key={s.name}
              onClick={() => pin(s)}
              aria-pressed={pinned === s.name}
              onMouseEnter={() => setHover(s.name)}
              onMouseLeave={() => setHover("")}
            >
              <i style={{ background: s.fill }} />
              {s.name} <span>{s.percent}</span>
            </button>
          ))}
        </div>
      ) : (
        slices.some((s) => s.individual) && (
          <div className="starKey" aria-label="Starred tokens">
            {slices
              .filter((s) => s.individual)
              .map((s) => (
                <button
                  key={s.name}
                  onClick={() => pin(s)}
                  aria-pressed={pinned === s.name}
                  onMouseEnter={() => setHover(s.name)}
                  onMouseLeave={() => setHover("")}
                >
                  <i style={{ background: s.fill }} />
                  {s.name} <span>{s.percent}</span>
                </button>
              ))}
          </div>
        )
      )}
    </section>
  );
}
