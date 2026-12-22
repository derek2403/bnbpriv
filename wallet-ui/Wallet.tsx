"use client";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  ChevronRight,
  History,
  House,
  LayoutGrid,
} from "lucide-react";
import { explanations } from "./FeatureBanner";
import TestTokens from "./TestTokens";
import { useProtectionWatcher } from "./protection";
import { useRelayWatcher } from "./relayWatcher";
import Dialog from "./Dialog";
import NetworkBanner from "./NetworkBanner";
import ConnectRequests from "./connect/ConnectRequests";
import ConfirmSheet from "./ConfirmSheet";

import { Address } from "./Accounts";
import { customize } from "./Apps";
import {
  accounts as samples,
  categories,
  holdings,
  total,
  usd,
} from "./data";
import { coreMode, emptyMainAccount, getFreshness, lastKnownAccounts, loadAccounts, resetFreshness } from "./snap";

import Desktop from "./Desktop";
import WalletGate from "./Onboarding";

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


const nav = [
  { name: "Home", icon: House },
  { name: "Apps", icon: LayoutGrid },
  { name: "Activity", icon: History },
];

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

function WalletApp() {
  // Liquidation protection and alerts run while the wallet is unlocked (this unmounts on lock).
  useProtectionWatcher();
  useRelayWatcher(() => void reload());
  const { starred, toggleStar } = useTokenStars();
  const [, setPage] = useState("Home");
  const wide = useWide();
  const [, setPicker] = useState(false);
  // Accounts from the wallet core: the main account and its sub-wallets. Until it answers, demo mode shows samples
  // and live mode shows an empty main account, so no made-up balance ever flashes up.
  const [accounts, setAccounts] = useState(() =>
    coreMode() === "demo" ? samples : [{ name: "Main account", address: "", values: samples[0]!.values.map(() => 0) }],
  );
  // One read at a time: through the mixnet the first one can take a minute, and the 45 s refresh (or a "changed"
  // after a send) must not start a second decryption beside it; a call meanwhile reads once more after it.
  const alive = useRef(true);
  const flight = useRef<{ p: Promise<void>; again: boolean } | null>(null);
  const retry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  function reload(): Promise<void> {
    if (flight.current) {
      flight.current.again = true;
      return flight.current.p;
    }
    const f = { p: Promise.resolve(), again: false };
    flight.current = f;
    f.p = loadAccounts()
      .then(
        (a) => void (alive.current && setAccounts(a)),
        // Live, a first load can fail while the mixnet tunnel is still coming up: try again shortly instead of giving up.
        () => {
          if (!alive.current) return;
          clearTimeout(retry.current);
          retry.current = setTimeout(() => void reload(), 15_000);
        },
      )
      .finally(() => {
        flight.current = null;
        if (f.again && alive.current) void reload();
      });
    return f.p;
  }
  useEffect(() => {
    alive.current = true;
    if (coreMode() === "live") {
      // A newly opened wallet: its real address at once, then the balances last read on this device (marked as
      // updating on Home), then the live read. Each only replaces what came before it, never a newer read.
      resetFreshness();
      void emptyMainAccount().then((a) => void (alive.current && getFreshness().state === "none" && setAccounts(a)), () => {});
      void lastKnownAccounts().then((a) => void (a && alive.current && getFreshness().state === "last-known" && setAccounts(a)), () => {});
    }
    void reload();
    if (coreMode() !== "live")
      return () => {
        alive.current = false;
      };
    // Live balances change on their own (incoming payments, settled swaps): refresh while the wallet is in view.
    const t = setInterval(() => document.visibilityState === "visible" && void reload(), 45_000);
    return () => {
      alive.current = false;
      clearInterval(t);
      clearTimeout(retry.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [active, setActive] = useState(0);
  const [info] = useState(0);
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
  // A list read later can be shorter than the one shown before it (the last known one): fall back to the main account.
  const shown = active < accounts.length ? active : 0;
  const account = accounts[shown]!;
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
          {modal === "Buy" && coreMode() === "live" ? (
            <TestTokens done={() => void reload()} close={() => open("")} />
          ) : (
            Object.hasOwn(explanations, modal) && <p>{explanations[modal]}</p>
          )}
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
        </Dialog>
      )}
    </>
  );
  return (
    <>
      <Desktop
        layout={wide ? "wide" : "narrow"}
        accounts={accounts}
        active={shown}
        select={setActive}
        starred={starred}
        toggleStar={toggleStar}
        open={open}
        changed={reload}
      />
      {dialogs}
      <NetworkBanner />
      <ConnectRequests />
      {/* The core asks here before every transaction or signature (snap.ts registers it as the confirm hook). */}
      <ConfirmSheet />
    </>
  );
}

/** The wallet, behind the way in: create, restore or unlock first. */
export default function Wallet() {
  return (
    <WalletGate>
      <WalletApp />
    </WalletGate>
  );
}
