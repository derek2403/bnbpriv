import { useState } from "react";
import { ArrowDownWideNarrow, ArrowUpWideNarrow, SlidersHorizontal, Star } from "lucide-react";
import { holdings, tokens, usd, type Account } from "./data";
import { mask, useHideBalances } from "./privacy";

// The same categories as the allocation chart, so "Tokens" means the same thing in both.
const tokenGroups = ["Tokens", "Memecoins"];
const groups = ["Tokens", "Stablecoins", "RWA", "Positions"];

/** Memecoins count as tokens. */
function category(group: string) {
  return tokenGroups.includes(group) ? "Tokens" : group;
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

export function Coin({ symbol, color }: (typeof tokens)[number]) {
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
    </span>
  );
}

const amount = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 5 });

/** The account's assets: one list, filtered by category, grouped only when showing everything. */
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
  const [filter, setFilter] = useState("All");
  const [asc, setAsc] = useState(false);
  const [options, setOptions] = useState(false);
  const [hideSmall, setHideSmall] = useState(false);
  const { hidden } = useHideBalances();

  const all = holdings(account);
  const present = groups.filter((g) => all.some((t) => category(t.group) === g));
  const list = all
    .filter((t) => (filter === "All" || category(t.group) === filter) && (!hideSmall || t.value >= 1))
    .sort((a, b) => (asc ? a.value - b.value : b.value - a.value));
  const sections =
    filter === "All"
      ? present
          .map((group) => ({ group, assets: list.filter((t) => category(t.group) === group) }))
          .filter((s) => s.assets.length)
      : [{ group: "", assets: list }];

  return (
    <section className="assets" aria-label="Assets">
      <div className="assetHead">
        <h2>
          Assets <span>{all.length}</span>
        </h2>
        <button
          className="assetOptions"
          aria-label="List options"
          aria-expanded={options}
          onClick={() => setOptions(!options)}
        >
          <SlidersHorizontal size={18} />
        </button>
      </div>
      {options && (
        <div className="assetMenu">
          <button onClick={() => setAsc(!asc)}>
            {asc ? <ArrowUpWideNarrow size={17} /> : <ArrowDownWideNarrow size={17} />}
            {asc ? "Smallest first" : "Largest first"}
          </button>
          <label>
            <input type="checkbox" checked={hideSmall} onChange={() => setHideSmall(!hideSmall)} />
            Hide under $1
          </label>
        </div>
      )}
      {present.length > 1 && (
        <div className="assetChips" role="tablist" aria-label="Filter assets">
          {["All", ...present].map((g) => (
            <button key={g} role="tab" aria-selected={filter === g} onClick={() => setFilter(g)}>
              {g}
            </button>
          ))}
        </div>
      )}
      {sections.map(({ group, assets }) => (
        <div key={group || "list"} className="assetGroup">
          {group && (
            <div className="groupLabel">
              <span>{group}</span>
              <span>{mask(hidden, usd(assets.reduce((sum, t) => sum + t.value, 0)))}</span>
            </div>
          )}
          {assets.map((t) => {
            const isStarred = starred.has(t.symbol);
            return (
              <div className="assetRow" key={t.symbol}>
                <button className="assetMain" onClick={() => open(t.name)}>
                  <Coin {...t} />
                  <span className="assetText">
                    <strong>{t.name}</strong>
                    <small>{t.group === "Positions" ? "Collateral" : `${mask(hidden, amount(t.amount))} ${t.symbol}`}</small>
                  </span>
                </button>
                {t.group !== "Positions" && (
                  <button
                    className="assetStar"
                    data-on={isStarred}
                    aria-label={(isStarred ? "Unstar " : "Star ") + t.symbol}
                    aria-pressed={isStarred}
                    title={isStarred ? "Return to its category in the chart" : "Show on its own in the chart"}
                    onClick={() => toggleStar(t.symbol)}
                  >
                    <Star size={15} fill={isStarred ? "currentColor" : "none"} />
                  </button>
                )}
                <span className="assetValue">
                  <strong>{mask(hidden, usd(t.value))}</strong>
                  <small className={t.change < 0 ? "loss" : t.change > 0 ? "gain" : ""}>
                    {t.change > 0 && "+"}
                    {t.change.toFixed(2)}%
                  </small>
                </span>
              </div>
            );
          })}
        </div>
      ))}
      {!list.length && <p className="assetEmpty">{all.length ? "Nothing matches this filter" : "No assets in this account yet"}</p>}
    </section>
  );
}
