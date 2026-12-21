import { useState } from "react";
import { ArrowDownWideNarrow, ArrowUpWideNarrow, SlidersHorizontal, Star } from "lucide-react";
import { holdings, signedPct, tokens, usd, type Account } from "./data";
import { TokenIcon } from "./Icons";
import { mask, useHideBalances } from "./privacy";

// The same categories as the allocation chart, so "Tokens" means the same thing in both.
const tokenGroups = ["Tokens", "Memecoins"];
const groups = ["Tokens", "Stablecoins", "RWA", "Positions"];

/** Memecoins count as tokens. */
function category(group: string) {
  return tokenGroups.includes(group) ? "Tokens" : group;
}


export function Coin({ symbol, color }: (typeof tokens)[number]) {
  return <TokenIcon symbol={symbol} color={color} size={40} />;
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
                    {signedPct(t.change)}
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
