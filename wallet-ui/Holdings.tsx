import { useState, useRef } from "react";
import {
  ArrowDownWideNarrow,
  ArrowUpWideNarrow,
  BadgeCheck,
  Star,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  EllipsisVertical,
} from "lucide-react";
import { holdings, tokens, usd, type Account } from "./data";

const allNetworks = "All default networks";
const networks = [allNetworks, ...new Set(tokens.map((t) => t.network))];
const tokenGroups = ["Tokens", "Stablecoins", "Memecoins"];
const groups = ["Tokens", "RWA", "Positions"];
const views = ["All", ...groups];
const extraTabs = ["DeFi", "NFTs"];

function category(group: string) {
  return tokenGroups.includes(group) ? "Tokens" : group;
}

function matchesView(group: string, view: string) {
  return view === "All" || category(group) === view;
}
const marks: Record<string, string> = {
  USDC: "$",
  USDT: "₮",
  PEPE: "P",
  SHIB: "S",
  PAXG: "Au",
  BTC: "₿",
  NVDA: "N",
  UUUU: "U",
};

function Coin({ symbol, color, network }: (typeof tokens)[number]) {
  return (
    <span className="coin" style={{ background: color }} aria-hidden>
      {symbol === "ETH" ? (
        <svg viewBox="0 0 32 32" width="30">
          <path fill="#fff" d="M16 2 7 17l9 5 9-5zM7 19l9 12 9-12-9 5z" />
          <path fill="#95acf7" d="M16 2v20l9-5zM16 24v7l9-12z" />
          <path fill="#4966cf" opacity=".6" d="m7 17 9-4 9 4-9 5z" />
        </svg>
      ) : symbol === "BNB" ? (
        <svg viewBox="0 0 30 30" width="28" fill="white">
          <path d="m15 1 9 9-3 3-6-6-6 6-3-3zM15 29l9-9-3-3-6 6-6-6-3 3zM1 15l3-3 3 3-3 3zM11 15l4-4 4 4-4 4zM23 15l3-3 3 3-3 3z" />
        </svg>
      ) : (
        (marks[symbol] ?? symbol[0])
      )}
      {network !== "Bitcoin" && (
        <i
          style={{
            background:
              network === "Arbitrum"
                ? "#1d3651"
                : network === "BNB Chain"
                  ? "#f3b900"
                  : "#637cee",
          }}
        >
          {network === "Arbitrum" ? "Λ" : network === "BNB Chain" ? "◈" : "♦"}
        </i>
      )}
    </span>
  );
}

export default function Holdings({
  starred,
  toggleStar,
  account,
  open,
}: {
  starred: ReadonlySet<string>;
  toggleStar: (symbol: string) => void;
  account: Account;
  open: (name: string) => void;
}) {
  const [tab, setTab] = useState("All");
  const [network, setNetwork] = useState(allNetworks);
  const [asc, setAsc] = useState(false);
  const [options, setOptions] = useState(false);
  const [hideSmall, setHideSmall] = useState(false);
  const visible = holdings(account)
    .filter(
      (t) =>
        (network === allNetworks || t.network === network) &&
        (!hideSmall || t.value >= 1),
    )
    .sort((a, b) => (asc ? a.value - b.value : b.value - a.value));
  const list = visible.filter((t) => matchesView(t.group, tab));
  const breakdown =
    tab === "Tokens"
      ? tokenGroups
      : tab === "All" && network === allNetworks
        ? groups
        : null;
  const sections = breakdown
    ? breakdown
        .map((group) => ({
          group: tab === "Tokens" && group === "Tokens" ? "Coins" : group,
          assets: list.filter(
            (t) => (tab === "Tokens" ? t.group : category(t.group)) === group,
          ),
        }))
        .filter((section) => section.assets.length)
    : [{ group: "", assets: list }];
  return (
    <section className="holdings">
      <HoldingSwitcher assets={visible} tab={tab} setTab={setTab} />
      <div className="tabs">
        {[...views, ...extraTabs].map((t) => (
          <button
            className={extraTabs.includes(t) ? "extraTab" : undefined}
            key={t}
            aria-pressed={tab === t}
            onClick={() => setTab(t)}
          >
            {t}
          </button>
        ))}
        <label className="moreTabs" data-active={extraTabs.includes(tab)}>
          More
          <ChevronDown size={15} />
          <select
            aria-label="More holdings views"
            value={extraTabs.includes(tab) ? tab : ""}
            onChange={(e) => setTab(e.target.value)}
          >
            <option value="" disabled>
              More
            </option>
            {extraTabs.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
        </label>
      </div>
      {tab !== "DeFi" && tab !== "NFTs" ? (
        <>
          <div className="filters">
            <label className="network">
              {network}
              <ChevronDown size={22} />
              <select
                aria-label="Network"
                value={network}
                onChange={(e) => setNetwork(e.target.value)}
              >
                {networks.map((n) => (
                  <option key={n}>{n}</option>
                ))}
              </select>
            </label>
            <button aria-label="Sort by value" onClick={() => setAsc(!asc)}>
              {asc ? <ArrowUpWideNarrow /> : <ArrowDownWideNarrow />}
            </button>
            <button
              aria-label="Token options"
              aria-expanded={options}
              onClick={() => setOptions(!options)}
            >
              <EllipsisVertical size={22} />
            </button>
          </div>
          {options && (
            <label className="check">
              <input
                type="checkbox"
                checked={hideSmall}
                onChange={() => setHideSmall(!hideSmall)}
              />
              Hide balances under $1
            </label>
          )}
          {sections.map(({ group, assets }) => (
            <section key={group} aria-label={group || network}>
              {group && (
                <div className="holdingGroup">
                  <h2>
                    {group === "Tokens" ? (
                      <button
                        className="openTokens"
                        onClick={() => setTab("Tokens")}
                        aria-label="View token categories"
                      >
                        {group}
                        <ChevronRight size={16} />
                      </button>
                    ) : (
                      group
                    )}
                  </h2>
                  <span>
                    {usd(assets.reduce((sum, asset) => sum + asset.value, 0))}
                  </span>
                </div>
              )}
              {assets.map((t) => (
                <div className="token" key={t.symbol}>
                  <Coin {...t} />
                  <span>
                    <span className="tokenTitle">
                      <button
                        className="openAsset"
                        onClick={() => open(t.name)}
                      >
                        {t.name}
                        <BadgeCheck size={21} fill="#495cff" stroke="white" />
                      </button>
                      {t.group !== "Positions" && (
                        <button
                          className="starAsset"
                          aria-label={
                            (starred.has(t.symbol) ? "Unstar " : "Star ") +
                            t.symbol
                          }
                          aria-pressed={starred.has(t.symbol)}
                          title={
                            starred.has(t.symbol)
                              ? "Return to category"
                              : "Show separately in asset allocation"
                          }
                          onClick={() => toggleStar(t.symbol)}
                        >
                          <Star
                            size={18}
                            fill={
                              starred.has(t.symbol) ? "currentColor" : "none"
                            }
                          />
                        </button>
                      )}
                    </span>
                    <small
                      className={
                        t.change < 0 ? "loss" : t.change > 0 ? "gain" : ""
                      }
                    >
                      {t.change > 0 && "+"}
                      {t.change.toFixed(2)}%
                    </small>
                  </span>
                  <span>
                    {usd(t.value)}
                    <small>
                      {t.group === "Positions"
                        ? "Collateral"
                        : t.amount.toLocaleString("en-US", {
                            maximumFractionDigits: 5,
                          })}{" "}
                      {t.group !== "Positions" && t.symbol}
                    </small>
                  </span>
                </div>
              ))}
            </section>
          ))}
          {!list.length && <p>{totalLabel(account)}</p>}
        </>
      ) : (
        <p>
          {tab === "DeFi" ? "No DeFi positions" : "No NFTs"} in {account.name}
        </p>
      )}
    </section>
  );
}

function HoldingSwitcher({
  assets,
  tab,
  setTab,
}: {
  assets: ReturnType<typeof holdings>;
  tab: string;
  setTab: (name: string) => void;
}) {
  const index = Math.max(0, views.indexOf(tab));
  const title = views[index]!;
  const subset = assets.filter((t) => matchesView(t.group, title));
  const start = useRef<number | null>(null);
  function move(step: number) {
    const next = views[(index + step + views.length) % views.length]!;
    setTab(next);
  }
  return (
    <div
      className="holdingSwitch"
      role="region"
      aria-label="Holdings views"
      onPointerDown={(e) => {
        start.current = e.clientX;
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerCancel={() => (start.current = null)}
      onPointerUp={(e) => {
        if (start.current !== null && Math.abs(e.clientX - start.current) > 40)
          move(e.clientX < start.current ? 1 : -1);
        start.current = null;
      }}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
          e.preventDefault();
          move(e.key === "ArrowLeft" ? -1 : 1);
        }
      }}
    >
      <button
        aria-label="Previous holdings view"
        onPointerDown={(e) => e.stopPropagation()}
        onClick={() => move(-1)}
      >
        <ChevronLeft />
      </button>
      <div className="switchContent" key={title} aria-live="polite">
        <div>
          <small>{title === "All" ? "All holdings" : title}</small>
          <strong>
            {title === "All"
              ? subset.length + (subset.length === 1 ? " asset" : " assets")
              : usd(subset.reduce((sum, t) => sum + t.value, 0))}
          </strong>
        </div>
        <div className="coinStack">
          {subset.slice(0, 4).map((t) => (
            <Coin key={t.symbol} {...t} />
          ))}
          {subset.length > 4 && <span>+{subset.length - 4}</span>}
        </div>
      </div>
      <button
        aria-label="Next holdings view"
        onPointerDown={(e) => e.stopPropagation()}
        onClick={() => move(1)}
      >
        <ChevronRight />
      </button>
      <div className="viewDots" aria-hidden>
        {views.map((v) => (
          <i key={v} className={v === title ? "current" : ""} />
        ))}
      </div>
    </div>
  );
}
function totalLabel(account: Account) {
  return holdings(account).length
    ? "No tokens match these filters"
    : "No tokens in this account";
}
