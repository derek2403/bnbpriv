"use client";
import { Label, Pie, PieChart, ResponsiveContainer, Sector } from "recharts";
import { useEffect, useState, useMemo } from "react";
import { ChevronDown } from "lucide-react";
import { holdings, performance, usd, type Account } from "./data";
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

type Slice = ReturnType<typeof allocation>["slices"][number];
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
}: {
  slice: Slice;
  quotes: Quotes | null;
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
        {slice.name}
      </h2>
      <div>
        {usd(slice.value)} · {slice.percent} of funds
      </div>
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
                    quote.change > 0
                      ? "positive"
                      : quote.change < 0
                        ? "negative"
                        : ""
                  }
                >
                  {quote.change > 0 ? "+" : ""}
                  {quote.change.toFixed(2)}%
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
      <footer>
        Demo funds &middot; Yahoo Finance vs. previous close. Quotes may be
        delayed.
      </footer>
    </div>
  );
}

export default function Portfolio({
  accounts,
  starred,
}: {
  accounts: Account[];
  starred: ReadonlySet<string>;
}) {
  const [scope, setScope] = useState("all");
  const [hover, setHover] = useState("");
  const [pinned, setPinned] = useState("");
  const quotes = useQuotes();
  const { included, slices, total, change, percent } = useMemo(() => {
    const included = accounts.filter(
      (a) => scope === "all" || scope === a.address,
    );
    return { ...allocation(included, starred), included };
  }, [accounts, scope, starred]);
  const selected = slices.find((s) => s.name === (hover || pinned));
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
          <h2>Asset allocation</h2>
          <label>
            {scope === "all" ? "All accounts" : included[0]?.name}
            <ChevronDown size={18} />
            <select
              aria-label="Portfolio account"
              value={scope}
              onChange={(e) => {
                clear();
                setScope(e.target.value);
              }}
            >
              <option value="all">All accounts</option>
              {accounts.map((a) => (
                <option key={a.address} value={a.address}>
                  {a.name}
                </option>
              ))}
            </select>
          </label>
        </div>
        {total > 0 && (
          <label>
            {selected && <i style={{ background: selected.fill }} />}
            {selected?.name ?? "All assets"} <ChevronDown size={17} />
            <select
              aria-label="Highlighted category"
              value={selected?.name ?? ""}
              onChange={(e) => {
                setHover("");
                setPinned(e.target.value);
              }}
            >
              <option value="">All assets</option>
              {slices.map((s) => (
                <option key={s.name}>{s.name}</option>
              ))}
            </select>
          </label>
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
                          Total assets
                        </tspan>
                        <tspan x={cx} y={cy} className="pieValue">
                          {usd(total)}
                        </tspan>
                        <tspan
                          x={cx}
                          y={cy}
                          dy="2.12em"
                          className="pieChange"
                          fill={
                            change < 0
                              ? "#de2637"
                              : change > 0
                                ? "#00805c"
                                : "#686a6e"
                          }
                        >
                          {usd(change)} ({percent.toFixed(2)}%)
                        </tspan>
                      </text>
                    );
                  }}
                />
              </Pie>
            </PieChart>
          </ResponsiveContainer>
          {selected && <QuotePanel slice={selected} quotes={quotes} />}
        </div>
      ) : (
        <p>
          <strong>{usd(0)}</strong>No assets in this account
        </p>
      )}
      {slices.some((s) => s.individual) && (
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
      )}
    </section>
  );
}
