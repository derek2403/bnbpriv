"use client";
import { Label, Pie, PieChart, ResponsiveContainer, Sector } from "recharts";
import { useEffect, useState, useMemo } from "react";
import { Eye, EyeOff } from "lucide-react";
import { holdings, livePerformance, performance, signedPct, usd, type Account } from "./data";
import Dropdown from "./Dropdown";
import LoadingNote from "./LoadingNote";
import ProtocolPositions, { type HomePosition } from "./ProtocolPositions";
import { mask, useHideBalances } from "./privacy";
import { priceText, type Quotes } from "./quotes";
import { STOCK_SYMBOLS } from "./stocks";
import { useQuotes } from "./useQuotes";
import { coreMode } from "./snap";
import { isPublicPart } from "./publicBalances";

// Each category runs from its base to a deeper tone of the same colour. Symbol-specific shades keep stars
// recognizable across account and filter changes. Direction C: every category is a tone of the brand berry (the
// meaning colours, mint private, butter public, lilac Nym, sky accounts, stay for those meanings), from pale pink
// stablecoins to deep plum RWA; positions are the mauve grey of the ink.
const palette = {
  Tokens: {
    base: "#d0599f",
    deep: "#9a2970",
    shades: {
      ETH: "#c9509a",
      BTC: "#bd4690",
      BNB: "#b13c86",
      PEPE: "#a6337c",
      SHIB: "#9a2970",
    },
  },
  RWA: {
    base: "#8b306f",
    deep: "#4d1240",
    // PAXG and Energy Fuels, then every SNAP! stock from the core's list, light to deep.
    shades: rwaShades(["PAXG", "UUUU", ...STOCK_SYMBOLS]),
  },
  Stablecoins: {
    base: "#efb3d3",
    deep: "#dc7fb3",
    shades: { USDC: "#e79bc5", USDT: "#dc7fb3" },
  },
  Positions: { base: "#b59aab", deep: "#7d6474", shades: {} },
};

/** One shade per symbol, evenly from the RWA base's first shade to its deepest. */
function rwaShades(symbols: string[]): Record<string, string> {
  const unique = [...new Set(symbols)];
  return Object.fromEntries(unique.map((s, i) => [s, mix("#7d2a64", "#4d1240", unique.length > 1 ? i / (unique.length - 1) : 0)]));
}

function allocation(accounts: Account[], starred: ReadonlySet<string>) {
  const assets = holdings(...accounts);
  const { balance: total, change, percent } = performance(assets);
  // Partition each category before moving on to the next, keeping its angular span fixed.
  const segments = Object.entries(palette).flatMap(([group, colors]) => {
    const members = assets
      .filter((t) => (t.group === "Memecoins" ? "Tokens" : t.group) === group)
      .sort((a, b) => b.value - a.value);
    const shades: Record<string, string> = colors.shades;
    // Follow the palette from light to deep regardless of account balance.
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

/** Mixes two hex colours: 0 is the first, 1 is the second. */
function mix(from: string, to: string, amount: number) {
  const channels = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const end = channels(to);
  return `#${channels(from)
    .map((c, i) => Math.round(c + (end[i]! - c) * amount).toString(16).padStart(2, "0"))
    .join("")}`;
}

/**
 * One category on its own: a slice per asset, largest first, from the category's colour (largest) to deeper
 * shades (smaller), so the allocation inside the category reads at a glance.
 */
function breakdown(accounts: Account[], group: keyof typeof palette) {
  const members = holdings(...accounts)
    .filter((t) => groupOf(t.group) === group)
    .sort((a, b) => b.value - a.value);
  const { balance: total, change, percent } = performance(members);
  const { base, deep } = palette[group];
  let offset = 0;
  const slices = members.map((t, i) => {
    const share = total ? t.value / total : 0;
    const start = offset;
    offset += share;
    return {
      group,
      name: t.symbol,
      label: t.name,
      fill: mix(base, deep, members.length > 1 ? i / (members.length - 1) : 0),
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
        <span className="quoteShare">{mask(hidden, slice.percent)}</span>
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
                  {priceText(quote)}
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
      <footer>Prices from Binance (24-hour change) or Yahoo Finance (since the previous close; may be delayed).</footer>
    </div>
  );
}

/** A platform position with the account (its displayed address) whose sub-wallet holds it. */
export type AccountPosition = HomePosition & { account?: string; accountName?: string };

export default function Portfolio({
  accounts,
  starred,
  eye = true,
  loading = false,
  positions = [],
  openPosition,
}: {
  accounts: Account[];
  starred: ReadonlySet<string>;
  /** Show the hide-balances button here (off where another control has it, e.g. the desktop balance card). */
  eye?: boolean;
  /** Live: the first read of the balances is still under way. */
  loading?: boolean;
  /** Platform positions (Aster, Venus...), listed under the chart when one sub-wallet is picked. */
  positions?: readonly AccountPosition[];
  /** Opens the platform a position is on. */
  openPosition?: (venue: string, position: AccountPosition) => void;
}) {
  const [scope, setScope] = useState("all");
  /** A category shown on its own ("" for every category). */
  const [focus, setFocus] = useState("");
  const [hover, setHover] = useState("");
  const [pinned, setPinned] = useState("");
  const { hidden, toggle } = useHideBalances();
  const { quotes } = useQuotes();
  // The main account's public part (publicBalances.ts) is no choice of its own: it counts with the main account.
  const choices = accounts.filter((a) => !isPublicPart(a));
  const { included, all, view } = useMemo(() => {
    const included = accounts.filter((a) => scope === "all" || scope === a.address || (isPublicPart(a) && scope === a.publicOf));
    const all = allocation(included, starred);
    const view = focus && focus in palette ? breakdown(included, focus as keyof typeof palette) : all;
    return { included, all, view };
  }, [accounts, scope, starred, focus]);
  const { slices, total } = view;
  // Today's move: live, weighted from the live quotes (the core sets prices only, never a daily change), and nothing
  // until they answer; demo, the sample data's own numbers.
  const today = useMemo(
    () => (coreMode() === "live" ? livePerformance(holdings(...included), quotes) : { change: view.change, percent: view.percent }),
    [included, quotes, view],
  );
  const change = today?.change ?? 0;
  const percent = today?.percent ?? 0;
  // The picked account's own platform positions (a sub-wallet's Venus supply, Aster trade...).
  const scoped = scope === "all" ? [] : positions.filter((p) => p.account === scope);
  const categories = [...new Map(all.slices.map((s) => [s.group, palette[s.group as keyof typeof palette].base])).entries()];
  const selected = slices.find((s) => s.name === (hover || pinned));
  const focusShare = focus && all.total ? mask(hidden, ((view.total / all.total) * 100).toFixed(1) + "%") + " of funds" : "";
  // While balances are hidden the ring is drawn as equal slabs, so it doesn't give away the split either (as Home's
  // meter does); the shares are masked.
  const drawn = hidden ? slices.map((s) => ({ ...s, value: 1 })) : slices;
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
              ...choices.map((a) => ({ value: a.address, label: a.name })),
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
                hint: hidden ? undefined : all.total ? ((all.slices.filter((s) => s.group === c).reduce((n, s) => n + s.value, 0) / all.total) * 100).toFixed(0) + "%" : undefined,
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
                data={drawn}
                dataKey="value"
                nameKey="name"
                innerRadius="62%"
                outerRadius="94%"
                startAngle={90}
                endAngle={-270}
                // Each slice is a slab with rounded ends, apart from its neighbours by a gap in the card's colour.
                cornerRadius={slices.length > 1 ? 6 : 0}
                shape={(sector) => (
                  <Sector {...sector} stroke="var(--card)" strokeWidth={slices.length > 1 ? 3 : 0} />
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
                              ? "var(--muted)"
                              : change < 0
                                ? "var(--down)"
                                : change > 0
                                  ? "var(--up)"
                                  : "var(--muted)"
                          }
                        >
                          {focus
                            ? focusShare
                            : !today
                              ? ""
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
      ) : loading ? (
        <LoadingNote step="balance" compact />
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
              {s.name} <span>{mask(hidden, s.percent)}</span>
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
                  {s.name} <span>{mask(hidden, s.percent)}</span>
                </button>
              ))}
          </div>
        )
      )}
      {scope !== "all" && openPosition && scoped.length > 0 && (
        <ProtocolPositions
          positions={scoped}
          open={openPosition}
          title={`On platforms · ${choices.find((a) => a.address === scope)?.name ?? "this account"}`}
          subWalletName={(p) => p.accountName ?? `Account ${Number(p.subWallet) + 1}`}
        />
      )}
    </section>
  );
}
