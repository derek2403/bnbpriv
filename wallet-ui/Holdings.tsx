import { useEffect, useRef, useState } from "react";
import { ArrowDownWideNarrow, ArrowUpWideNarrow, ChevronDown, SlidersHorizontal, Star } from "lucide-react";
import { openAccounts } from "./accountsNav";
import { holdings, signedPct, tokens, usd, type Account } from "./data";
import { TokenIcon } from "./Icons";
import LoadingNote from "./LoadingNote";
import { coreMode, sourceOf } from "./snap";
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
  loading = false,
}: {
  starred: ReadonlySet<string>;
  toggleStar: (symbol: string) => void;
  account: Account;
  open: (name: string) => void;
  /** Live: the first read of the balances is still under way, so an empty list means "not read yet", not "none". */
  loading?: boolean;
}) {
  const [filter, setFilter] = useState("All");
  const [asc, setAsc] = useState(false);
  const [options, setOptions] = useState(false);
  const [hideSmall, setHideSmall] = useState(false);
  const { hidden } = useHideBalances();
  // The list scrolls inside a card of fixed height, with no scrollbar; an arrow shows while more is below.
  const scroller = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(false);
  const measure = () => {
    const el = scroller.current;
    if (el) setMore(el.scrollHeight - el.scrollTop - el.clientHeight > 4);
  };
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    el.scrollTop = 0;
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [filter, asc, hideSmall, account.address]);

  const all = holdings(account);
  // Live on BNB testnet, the main account can claim test tokens (Buy opens the faucet); an account is funded from it,
  // on the Accounts page.
  const faucet = coreMode() === "live" && sourceOf(account)?.kind === "main";
  const accountIndex = sourceOf(account)?.kind === "sub-wallet" ? sourceOf(account)?.subWallet : undefined;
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
      <div className="assetScrollArea">
      <div className="assetScroll" ref={scroller} onScroll={measure}>
      <div>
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
                    {coreMode() === "live" ? null : signedPct(t.change)}
                  </small>
                </span>
              </div>
            );
          })}
        </div>
      ))}
      {!list.length &&
        (!all.length && loading ? (
          <LoadingNote step="balance" compact />
        ) : all.length ? (
          <p className="assetEmpty">Nothing matches this filter</p>
        ) : faucet ? (
          // Testnet: the next step for a new wallet, right where it sees it has nothing.
          <div className="assetEmpty">
            <p style={{ margin: "0 0 10px" }}>No assets yet. Get free test tokens to try private sends, swaps and apps. They take about 30 s.</p>
            <button type="button" className="asSmallButton dark" onClick={() => open("Buy")}>
              Get free test tokens
            </button>
          </div>
        ) : accountIndex !== undefined ? (
          <div className="assetEmpty">
            <p style={{ margin: "0 0 10px" }}>No assets in this account yet. Add funds from your private balance through the relay.</p>
            <button type="button" className="asSmallButton dark" onClick={() => openAccounts({ account: accountIndex, fund: [{ asset: "USDC" }] })}>
              Add funds
            </button>
          </div>
        ) : (
          <p className="assetEmpty">No assets in this account yet</p>
        ))}
      </div>
      </div>
      {more && (
        <button
          className="assetMore"
          aria-label="Show more assets"
          onClick={() => scroller.current?.scrollBy({ top: scroller.current.clientHeight * 0.7, behavior: "smooth" })}
        >
          <ChevronDown size={18} />
        </button>
      )}
      </div>
    </section>
  );
}
