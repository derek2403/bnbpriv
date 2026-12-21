"use client";
import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  ArrowDownLeft,
  ArrowUpRight,
  Check,
  ChevronRight,
  CircleUserRound,
  Copy,
  History,
  House,
  LayoutGrid,
} from "lucide-react";
import { explanations } from "./FeatureBanner";
import Dialog from "./Dialog";
import Dropdown from "./Dropdown";

import Accounts, { Address } from "./Accounts";
import Holdings from "./Holdings";
import Apps, { customize } from "./Apps";
import {
  accounts as samples,
  categories,
  holdings,
  total,
  usd,
  type Account,
} from "./data";
import { loadAccounts, sendable, sendPrivately, sourceOf } from "./snap";

const Portfolio = lazy(() => import("./Portfolio"));
import Desktop from "./Desktop";
import ActivityList from "./Activity";

/** Wide screens get the split layout: the wallet on the left, the apps workspace on the right. */
const wideQuery = "(min-width: 1100px)";
function useWide() {
  return useSyncExternalStore(
    (update) => {
      const m = window.matchMedia(wideQuery);
      m.addEventListener("change", update);
      return () => m.removeEventListener("change", update);
    },
    () => window.matchMedia(wideQuery).matches,
    () => false,
  );
}

/** The account's name in the header; clicking copies its full address. */
function AccountCopy({ account }: { account: Account }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(sourceOf(account)?.address ?? account.address);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {}
  }
  return (
    <button className="accountCopy" onClick={copy} title="Copy address">
      <span aria-live="polite">{copied ? "Copied" : account.name}</span>
      {copied ? <Check size={18} /> : <Copy size={18} />}
    </button>
  );
}

const nav = [
  { name: "Home", icon: House },
  { name: "Apps", icon: LayoutGrid },
  { name: "Activity", icon: History },
];

function Send({ account, sent }: { account: Account; sent: () => void }) {
  const assets = holdings(account).filter((t) => t.group !== "Positions");
  const [index, setIndex] = useState(0);
  const [review, setReview] = useState(false);
  const [status, setStatus] = useState("");
  const asset = assets[index];
  if (!asset) return <p>This account has no tokens to send.</p>;
  // The main account sends through the wallet core (a demo wallet for now); other accounts stay a preview.
  const live = sourceOf(account)?.kind === "main" && sendable(asset.symbol);
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        if (!live) return setReview(true);
        const form = new FormData(e.currentTarget);
        try {
          await sendPrivately(asset.symbol as "USDC", String(form.get("to")), String(form.get("amount")), (p) =>
            setStatus(p.detail ?? `${p.step[0]!.toUpperCase()}${p.step.slice(1)}…`),
          );
          setStatus("Sent privately. The amount is encrypted on-chain (demo wallet).");
          sent();
        } catch (error) {
          setStatus(error instanceof Error ? error.message : String(error));
        }
      }}
      onChange={() => {
        setReview(false);
        setStatus("");
      }}
    >
      <div className="field">
        <span>Token</span>
        <Dropdown
          className="fieldDropdown"
          ariaLabel="Token to send"
          value={String(index)}
          onChange={(v) => {
            setIndex(Number(v));
            setReview(false);
            setStatus("");
          }}
          options={assets.map((a, i) => ({
            value: String(i),
            label: `${a.name} (${a.symbol})`,
            hint: `${a.amount.toLocaleString("en-US", { maximumFractionDigits: 5 })} ${a.symbol}`,
          }))}
        />
      </div>
      <label>
        Recipient
        <input name="to" placeholder={live ? "0x address" : "Name or demo address"} required />
      </label>
      <label>
        Amount in {asset.symbol}
        <input
          name="amount"
          type="number"
          step="any"
          min="0.00000001"
          max={asset.amount}
          required
          placeholder="0.00"
        />
      </label>
      <button className="primary">{live ? "Send privately" : "Preview transfer"}</button>
      {review && <p>Preview only. No funds were sent.</p>}
      {status && <p>{status}</p>}
    </form>
  );
}

const starKey = "snap-starred-tokens";
function subscribeStars(update: () => void) {
  window.addEventListener("storage", update);
  window.addEventListener(starKey, update);
  return () => {
    window.removeEventListener("storage", update);
    window.removeEventListener(starKey, update);
  };
}
let sessionStars: string | undefined;
function readStars() {
  if (sessionStars !== undefined) return sessionStars;
  try {
    return localStorage.getItem(starKey) ?? "";
  } catch {
    return "";
  }
}
function useTokenStars() {
  const saved = useSyncExternalStore(subscribeStars, readStars, () => "");
  const starred = new Set(saved.split(",").filter(Boolean));
  function toggleStar(symbol: string) {
    const next = new Set(starred);
    if (next.has(symbol)) next.delete(symbol);
    else next.add(symbol);
    const value = [...next].join(",");
    try {
      localStorage.setItem(starKey, value);
      sessionStars = undefined;
    } catch {
      sessionStars = value;
    }
    window.dispatchEvent(new Event(starKey));
  }
  return { starred, toggleStar };
}

export default function Wallet() {
  const { starred, toggleStar } = useTokenStars();
  const allocationRef = useRef<HTMLDivElement>(null);
  const [page, setPage] = useState("Home");
  const wide = useWide();
  const [picker, setPicker] = useState(false);
  const [accounts, setAccounts] = useState(samples);
  // Accounts from the wallet core: the main account and its sub-wallets. Samples show until it answers.
  const reload = () => loadAccounts().then(setAccounts, () => {});
  useEffect(() => {
    void reload();
  }, []);
  const [active, setActive] = useState(0);
  const [info, setInfo] = useState(0);
  const [modal, open] = useState("");
  const [query, setQuery] = useState("");
  const [excluded, setExcluded] = useState<string[]>(() => {
    if (typeof window === "undefined") return [];
    try {
      const saved = JSON.parse(localStorage.getItem("snap-apps") || "[]");
      return Array.isArray(saved) ? saved : [];
    } catch {
      return [];
    }
  });
  const account = accounts[active]!;
  const detailAccount = accounts[info]!;
  const category = categories.find((c) => c.name === modal);
  const asset = holdings(account).find((a) => a.name === modal);
  function go(name: string) {
    setPage(name);
    open("");
    setPicker(false);
  }
  function select(id: number) {
    setActive(id);
    go("Home");
  }
  function showPicker() {
    open("");
    setPicker(true);
  }
  function toggle(name: string) {
    const next = excluded.includes(name)
      ? excluded.filter((n) => n !== name)
      : [...excluded, name];
    setExcluded(next);
    try {
      localStorage.setItem("snap-apps", JSON.stringify(next));
    } catch {}
  }
  const matches = [
    ...holdings(account).map((a) => a.name),
    ...categories.map((c) => c.name),
  ].filter((n) => n.toLowerCase().includes(query.trim().toLowerCase()));
  const dialogs = (
    <>
      {modal && (
        <Dialog key={modal} title={modal} close={() => open("")}>
          {modal === "Menu" && (
            <>
              <button className="line" onClick={showPicker}>
                Accounts
                <ChevronRight />
              </button>
              {nav.map((n) => (
                <button
                  className="line"
                  key={n.name}
                  onClick={() => go(n.name)}
                >
                  {n.name}
                  <ChevronRight />
                </button>
              ))}
              <p>Snap wallet · Demo data</p>
            </>
          )}
          {modal === "Search" && (
            <>
              <input
                type="search"
                placeholder="Search tokens and apps"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              {matches.map((n) => (
                <button className="line" key={n} onClick={() => open(n)}>
                  {n}
                  <ChevronRight />
                </button>
              ))}
              {!matches.length && <p>No results</p>}
            </>
          )}
          {modal === customize && (
            <>
              {categories.map((c) => (
                <label className="line" key={c.name}>
                  {c.name}
                  <input
                    type="checkbox"
                    checked={!excluded.includes(c.name)}
                    onChange={() => toggle(c.name)}
                  />
                </label>
              ))}
              <button className="primary" onClick={() => open("")}>
                Done
              </button>
            </>
          )}
          {Object.hasOwn(explanations, modal) && <p>{explanations[modal]}</p>}
          {category && (
            <>
              <p>{category.mode} &middot; Preview only</p>
              {category.items.map((n) => (
                <div className="line" key={n}>
                  {n}
                </div>
              ))}
            </>
          )}
          {asset && (
            <>
              <p>{asset.network}</p>
              <h2>
                {asset.group === "Positions"
                  ? "Collateral"
                  : asset.amount + " " + asset.symbol}{" "}
                · {usd(asset.value)}
              </h2>
            </>
          )}
          {modal === "Account details" && (
            <>
              <h3>{detailAccount.name}</h3>
              <Address account={detailAccount} />
              <p>{usd(total(detailAccount))}</p>
              <button className="primary" onClick={() => select(info)}>
                Use account
              </button>
            </>
          )}
          {(modal === "Add account" || modal === "Add wallet") && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const name = String(
                  new FormData(e.currentTarget).get("name"),
                ).trim();
                if (!name) return;
                setAccounts([
                  ...accounts,
                  {
                    name,
                    address: "demo-" + (accounts.length + 1),
                    values: [],
                  },
                ]);
                open("");
              }}
            >
              <p>
                Create a demo{" "}
                {modal === "Add wallet" ? "wallet with one account" : "account"}{" "}
                for this session.
              </p>
              <input
                required
                pattern=".*\S.*"
                aria-label="Name"
                name="name"
                maxLength={18}
                defaultValue={
                  (modal === "Add wallet" ? "Wallet " : "Account ") +
                  (accounts.length + 1)
                }
              />
              <button className="primary">Create</button>
            </form>
          )}
          {modal === "Send" && <Send account={account} sent={reload} />}
          {modal === "Receive" && (
            <>
              <h3>{account.name}</h3>
              <Address account={account} />
              <p>Demo identifier only. This wallet cannot receive funds.</p>
            </>
          )}
        </Dialog>
      )}
    </>
  );
  const wallet = (
    <div className="walletFrame">
    <div className="wallet">
      {picker ? (
        <Accounts
          accounts={accounts}
          active={active}
          select={select}
          back={() => setPicker(false)}
          add={(wallet) => open(wallet ? "Add wallet" : "Add account")}
          details={(id) => {
            setInfo(id);
            open("Account details");
          }}
        />
      ) : (
        <>
          {!wide && page === "Home" && (
            <header className="topbar">
              {/* The logo goes here. */}
              <div className="brand">Snap!</div>
              <AccountCopy account={account} />
            </header>
          )}
          <main key={wide ? "Home" : page}>
            {wide || page === "Home" ? (
              <>
                <div ref={allocationRef} className="homeAllocation">
                  <Suspense
                    fallback={
                      <div
                        className="pieArea"
                        aria-label="Loading asset allocation"
                      />
                    }
                  >
                    <Portfolio accounts={accounts} starred={starred} />
                  </Suspense>
                </div>
                <section className="summary" aria-label="Wallet actions">
                  <div className="actions">
                    <button onClick={() => open("Send")}>
                      <ArrowUpRight />
                      Send
                    </button>
                    <button onClick={() => open("Receive")}>
                      <ArrowDownLeft />
                      Receive
                    </button>
                  </div>
                </section>
                <Holdings
                  key={account.address}
                  account={account}
                  open={open}
                  starred={starred}
                  toggleStar={toggleStar}
                />
              </>
            ) : page === "Activity" ? (
              <section className="mobileActivity">
                <h1>Activity</h1>
                <ActivityList />
              </section>
            ) : (
              <Apps excluded={excluded} open={open} />
            )}
          </main>
          {!wide && (
          <nav>
            {nav.map(({ name, icon: Icon }) => (
              <button
                key={name}
                aria-current={name === page ? "page" : undefined}
                onClick={() => go(name)}
              >
                <Icon
                  size={26}
                  fill={
                    name === page && name === "Home" ? "currentColor" : "none"
                  }
                />
                {name}
              </button>
            ))}
            <button onClick={showPicker}>
              <CircleUserRound size={26} />
              Account
            </button>
          </nav>
          )}
        </>
      )}
      {dialogs}
    </div>
    </div>
  );
  if (!wide) return wallet;
  return (
    <>
      <Desktop
        accounts={accounts}
        active={active}
        select={setActive}
        starred={starred}
        toggleStar={toggleStar}
        open={open}
        changed={reload}
      />
      {dialogs}
    </>
  );
}
