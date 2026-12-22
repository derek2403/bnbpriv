"use client";
// The desktop wallet: a sidebar (Home, Apps, Activity, Profile) and one page at a time beside it, in the style of
// a full-screen web wallet. Phones and the extension get the same pages with a top bar and bottom tabs.
import { lazy, Suspense, useEffect, useState } from "react";
import {
  ArrowDownLeft,
  ArrowLeftRight,
  ArrowUpRight,
  Check,
  CircleDollarSign,
  Eye,
  EyeOff,
  History,
  House,
  LayoutGrid,
  List,
  ChartPie,
  ChevronDown,
  Plus,
  Settings,
  UserRound,
} from "lucide-react";
import type { Position } from "@snap/utils/mock";

import AccountSettingsDialog from "./AccountSettings";
import Alerts from "./Alerts";
import ActivityList from "./Activity";
import { AppImage, hasAppImage } from "./Icons";
import { apps, categoryOf, type AppEntry } from "./apps/catalog";
import { holdings, performance, signedPct, usd, type Account } from "./data";
import Holdings from "./Holdings";
import { clearBack, goBack, pushBack } from "./backStack";
import CopyAddress from "./CopyAddress";
import NetworkPanel from "./NetworkPanel";
import SecurityCard from "./Security";
import AddressBookCard from "./AddressBook.tsx";
import { ConnectedSitesCard } from "./connect/ConnectRequests";
import { QuoteCells, useQuoteSort } from "./LiveQuote";
import { MASK, mask, useHideBalances } from "./privacy";
import { coreMode, getSnap, nymAvailable, nymEnabled, setCoreMode, setNymEnabled, sourceOf } from "./snap";
import SendPage from "./SendPage";
import { takeLinkFromLocation } from "./payLinks";
import PublicBalance from "./PublicBalance";
import GasCard, { GasRow } from "./GasCard";
import { ThemeToggle } from "./theme";
import { useQuotes } from "./useQuotes";

const Portfolio = lazy(() => import("./Portfolio"));
const Workspace = lazy(() => import("./Workspace"));
const ReceivePage = lazy(() => import("./ReceivePage"));
const ShieldPage = lazy(() => import("./ShieldPage"));
const PayPage = lazy(() => import("./PayPage"));

/** Pages that take the whole screen on a phone, opened from Home rather than from the tabs. */
type FullPage = "Send" | "Receive" | "Shield" | "Pay";
const fullPages: readonly string[] = ["Send", "Receive", "Shield", "Pay"] satisfies FullPage[];

export type DesktopPage = "Home" | "Apps" | "Activity" | "Profile";
const pages: { name: DesktopPage; icon: typeof House }[] = [
  { name: "Home", icon: House },
  { name: "Apps", icon: LayoutGrid },
  { name: "Activity", icon: History },
  { name: "Profile", icon: UserRound },
];

/** The app a position lives in, for its icon and name. */
const venueApp: Record<string, string> = {
  "snap-perps": "snap-perps",
  "snap-markets": "snap-markets",
  aster: "aster",
  venus: "venus",
  predictfun: "predictfun",
  pancakeswap: "pancakeswap",
};
const appForVenue = (venue: string) => apps.find((a) => a.id === venueApp[venue]);

/** Profit or loss as "+4.10% (+$12.30)", measured against what was put in. */
function pnlLine(pnl: number, cost: number) {
  return `${signedPct(cost > 0 ? (pnl / cost) * 100 : 0)} (${pnl > 0 ? "+" : ""}${usd(pnl)})`;
}

/** The market whose live price a position follows. A prediction's odds have no public price. */
const marketOf = (p: Position) => (p.kind === "perp" || p.kind === "lending" ? p.market.split(" ")[0] : undefined);

function AppIcon({ app }: { app: AppEntry }) {
  if (hasAppImage(app.id)) return <AppImage id={app.id} name={app.name} size={40} />;
  const c = categoryOf(app);
  return (
    <svg className="dkPosIcon" viewBox="0 0 80 80" aria-hidden style={{ background: c.background }}>
      <path fill={c.ink} fillRule="evenodd" d={c.mark} />
    </svg>
  );
}

/** Open positions in the native apps (perps, prediction markets). */
function usePositions(refresh: number) {
  const [positions, setPositions] = useState<Position[]>([]);
  const [sample, setSample] = useState(false);
  useEffect(() => {
    let live = true;
    void getSnap()
      .then((s) => {
        if (live) setSample(s.config.mode === "mock");
        return s.portfolio.positions();
      })
      .then((p) => live && setPositions(p), () => {});
    return () => {
      live = false;
    };
  }, [refresh]);
  return { positions, sample };
}

const VIEW_KEY = "snap-assets-view";
/** Which half of the assets card a phone shows, remembered on this device. */
function useAssetsView(): ["list" | "chart", (v: "list" | "chart") => void] {
  const [view, setView] = useState<"list" | "chart">("list");
  useEffect(() => {
    try {
      if (localStorage.getItem(VIEW_KEY) === "chart") setView("chart");
    } catch {}
  }, []);
  return [
    view,
    (v) => {
      setView(v);
      try {
        localStorage.setItem(VIEW_KEY, v);
      } catch {}
    },
  ];
}

/** The browser extension marks its page (apps/ext entrypoints) so it can lay out Home its own way. */
const isExtension = () => typeof document !== "undefined" && document.documentElement.dataset.surface === "extension";

type Fold = "assets" | "allocation" | "positions";
const FOLD_KEY = "snap-folded";
/** Which Home sections are collapsed in the extension, remembered on this device. */
function useFolded(): [ReadonlySet<Fold>, (f: Fold) => void] {
  const [folded, setFolded] = useState<ReadonlySet<Fold>>(() => {
    try {
      return new Set(JSON.parse(localStorage.getItem(FOLD_KEY) ?? "[]") as Fold[]);
    } catch {
      return new Set();
    }
  });
  const toggle = (f: Fold) =>
    setFolded((old) => {
      const next = new Set(old);
      if (next.has(f)) next.delete(f);
      else next.add(f);
      try {
        localStorage.setItem(FOLD_KEY, JSON.stringify([...next]));
      } catch {}
      return next;
    });
  return [folded, toggle];
}

/** The chevron that collapses a section: down while open, right while collapsed. */
function FoldButton({ open, label, toggle }: { open: boolean; label: string; toggle: () => void }) {
  return (
    <button className="dkFold" aria-expanded={open} aria-label={`${open ? "Collapse" : "Expand"} ${label}`} title={open ? "Collapse" : "Expand"} onClick={toggle}>
      <ChevronDown size={18} />
    </button>
  );
}

function ViewToggle({ view, set }: { view: "list" | "chart"; set: (v: "list" | "chart") => void }) {
  return (
    <div className="dkViewToggle" role="group" aria-label="Show assets as">
      <button aria-pressed={view === "list"} aria-label="List" title="List" onClick={() => set("list")}>
        <List size={17} />
      </button>
      <button aria-pressed={view === "chart"} aria-label="Chart" title="Chart" onClick={() => set("chart")}>
        <ChartPie size={17} />
      </button>
    </div>
  );
}

function Home({
  accounts,
  account,
  starred,
  toggleStar,
  open,
  launch,
  refresh,
  compact,
  collapsible,
  changed,
}: {
  accounts: Account[];
  account: Account;
  starred: ReadonlySet<string>;
  toggleStar: (symbol: string) => void;
  open: (modal: string) => void;
  launch: (appId: string) => void;
  refresh: number;
  /** Phone: the assets list and the allocation chart share one card, with a toggle. */
  compact: boolean;
  /** Extension: each section stands alone and can be collapsed. */
  collapsible: boolean;
  /** After a top-up of the gas account: balances moved. */
  changed: () => void;
}) {
  const [folded, fold] = useFolded();
  const isOpen = (f: Fold) => !collapsible || !folded.has(f);
  const foldButton = (f: Fold, label: string) => collapsible && <FoldButton open={isOpen(f)} label={label} toggle={() => fold(f)} />;
  const { hidden, toggle } = useHideBalances();
  const [view, setView] = useAssetsView();
  const showList = !compact || view === "list";
  const showChart = !compact || view === "chart";
  const viewToggle = compact && <ViewToggle view={view} set={setView} />;
  const { balance, change, percent } = performance(holdings(...accounts));
  const { positions, sample } = usePositions(refresh);
  const { quotes } = useQuotes();
  const { sorted, headers } = useQuoteSort(quotes);
  const positionsUsd = positions.reduce((t, p) => t + (p.marginUsd ?? p.sizeUsd) + p.pnlUsd, 0);
  const positionsPnl = positions.reduce((t, p) => t + p.pnlUsd, 0);
  const assets = holdings(account);
  return (
    <div className="dkHome">
      <section className="dkCard dkBalance">
        <div className="dkCardTop">
          <div>
            <span className="dkLabel">Total balance</span>
            <strong className="dkTotal">{mask(hidden, usd(balance + positionsUsd))}</strong>
            <span className={`dkChange ${change < 0 ? "loss" : change > 0 ? "gain" : ""}`}>
              {hidden ? `${signedPct(percent)} today` : `${change > 0 ? "+" : ""}${usd(change)} (${signedPct(percent)}) today`}
            </span>
          </div>
          <button className="dkRound" aria-label={hidden ? "Show balances" : "Hide balances"} aria-pressed={hidden} onClick={toggle}>
            {hidden ? <EyeOff size={18} /> : <Eye size={18} />}
          </button>
        </div>
        <div className="dkActions">
          <button onClick={() => open("Buy")}>
            <CircleDollarSign size={20} />
            Buy
          </button>
          <button onClick={() => open("Send")}>
            <ArrowUpRight size={20} />
            Send
          </button>
          <button onClick={() => open("Receive")}>
            <ArrowDownLeft size={20} />
            Receive
          </button>
          <button onClick={() => launch("snap-swap")}>
            <ArrowLeftRight size={20} />
            Swap
          </button>
        </div>
        <PublicBalance shield={() => open("Shield")} refresh={refresh} />
        <GasRow refresh={refresh} changed={changed} />
      </section>

      <Alerts />

      <div className="dkColumns">
        {showList && (
          <section className={`dkCard dkAssets ${isOpen("assets") ? "" : "folded"}`}>
            {viewToggle}
            {foldButton("assets", "your assets")}
            <div className="dkCardHead">
              <div>
                <span className="dkLabel">Your assets · {account.name}</span>
                <strong>{mask(hidden, usd(assets.reduce((t, a) => t + a.value, 0)))}</strong>
              </div>
            </div>
            {isOpen("assets") && <Holdings key={account.address} account={account} open={open} starred={starred} toggleStar={toggleStar} />}
          </section>
        )}
        {showChart && (
          <section className={`dkCard dkAllocation ${isOpen("allocation") ? "" : "folded"}`}>
            {viewToggle}
            {foldButton("allocation", "asset allocation")}
            {isOpen("allocation") ? (
              <Suspense fallback={<div className="pieArea" aria-label="Loading asset allocation" />}>
                <Portfolio accounts={accounts} starred={starred} eye={false} />
              </Suspense>
            ) : (
              <div className="dkCardHead">
                <div>
                  <span className="dkLabel">Asset allocation</span>
                </div>
              </div>
            )}
          </section>
        )}
      </div>

      {positions.length > 0 && (
        <section className={`dkCard dkPositionsCard ${isOpen("positions") ? "" : "folded"}`}>
          {foldButton("positions", "your positions")}
          <div className="dkCardHead">
            <div>
              <span className="dkLabel">Your positions</span>
              <strong>{mask(hidden, usd(positionsUsd))}</strong>
              <small className={`dkChange ${positionsPnl > 0 ? "gain" : positionsPnl < 0 ? "loss" : ""}`}>
                {hidden ? MASK : pnlLine(positionsPnl, positionsUsd - positionsPnl)}
              </small>
            </div>
          </div>
          {isOpen("positions") && (
          <>
          {sample && <p className="lqNote">Sample trades: their value and gain or loss are not real. Price and % Chg are live.</p>}
          <div className="dkPositions">
            <div className="dkPosition lqHead">
              <span className="dkPosValue">Value</span>
              {headers}
            </div>
            {sorted(positions, marketOf).map((p) => {
              const app = appForVenue(p.venue);
              const side = p.side ? p.side[0]!.toUpperCase() + p.side.slice(1) : "";
              const up = p.pnlUsd > 0;
              const down = p.pnlUsd < 0;
              // What the position is worth to you: the money put in plus profit or loss.
              // These add up to the card's total; the leveraged size shows as e.g. 5x.
              const cost = p.marginUsd ?? p.sizeUsd;
              const leverage = p.marginUsd ? Math.round(p.sizeUsd / p.marginUsd) : 1;
              return (
                <button
                  key={p.id}
                  className="dkPosition"
                  disabled={!app}
                  title={app ? `Open ${app.name}` : undefined}
                  onClick={() => app && launch(app.id)}
                >
                  {app ? <AppIcon app={app} /> : <span className="dkPosIcon" />}
                  <span className="dkPosMain">
                    <strong>{p.market}</strong>
                    <small>
                      {side && <b className={p.side === "long" || p.side === "yes" ? "bull" : "bear"}>{side}</b>}
                      {leverage > 1 && ` ${leverage}x`}
                      {side && " · "}
                      {app?.name ?? p.venue}
                    </small>
                  </span>
                  <span className="dkPosValue">
                    <strong>{mask(hidden, usd(cost + p.pnlUsd))}</strong>
                    <small className={up ? "gain" : down ? "loss" : ""}>
                      {hidden ? MASK : pnlLine(p.pnlUsd, cost)}
                    </small>
                  </span>
                  <QuoteCells quote={quotes?.[marketOf(p) ?? ""]} loading={!quotes} />
                </button>
              );
            })}
          </div>
          </>
          )}
        </section>
      )}
    </div>
  );
}

/** One account in the Profile tree: pick it to make it active, or open its settings from the gear. */
function AccountNode({ account, active, select, settings }: { account: Account; active: boolean; select: () => void; settings: () => void }) {
  const { hidden } = useHideBalances();
  const source = sourceOf(account);
  const sub = source?.kind === "sub-wallet";
  const protocolApp = source?.protocol ? apps.find((a) => a.id === source.protocol) : undefined;
  return (
    <div className={`acNode ${active ? "active" : ""}`}>
      <button className="acSelect" aria-current={active} onClick={select}>
        {sub && source?.protocol && hasAppImage(source.protocol) ? (
          <AppImage id={source.protocol} name={account.name} size={40} />
        ) : (
          <span className="dkAvatar">{account.name[0]}</span>
        )}
        <span className="dkAccText">
          <strong>{account.name}</strong>
          <small>{sub ? `Sub-wallet${protocolApp ? ` for ${protocolApp.name}` : ""} · not linked to you` : source?.kind === "main" ? "Private balance" : "Demo account"}</small>
        </span>
        <span className="dkAccValue">{mask(hidden, usd(account.values.reduce((t, v) => t + v, 0)))}</span>
        {active && <Check size={18} className="dkCheck" aria-label="Active" />}
      </button>
      <button className="acGear" aria-label={`Settings for ${account.name}`} title="Limits and settings" onClick={settings}>
        <Settings size={18} />
      </button>
    </div>
  );
}

/** Derive another sub-wallet from the recovery phrase. Nothing goes on-chain until it is funded. */
function NewSubWallet({ changed }: { changed: () => void }) {
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!naming)
    return (
      <button className="acNew" onClick={() => setNaming(true)}>
        <Plus size={18} />
        New sub-wallet
      </button>
    );
  return (
    <form
      className="acNewForm"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!name.trim()) return;
        setBusy(true);
        setError("");
        try {
          const snap = await getSnap();
          await snap.subWallets.create(name.trim());
          setName("");
          setNaming(false);
          changed();
        } catch (err) {
          setError(err instanceof Error ? err.message : "Couldn't create it. Try again.");
        } finally {
          setBusy(false);
        }
      }}
    >
      <input autoFocus placeholder="Name, e.g. Venus savings" value={name} onChange={(e) => setName(e.target.value)} aria-label="Sub-wallet name" />
      <button type="submit" className="asSmallButton dark" disabled={busy || !name.trim()}>
        {busy ? "Creating…" : "Create"}
      </button>
      <button type="button" className="asSmallButton" onClick={() => setNaming(false)}>
        Cancel
      </button>
      {error && <p className="asError">{error}</p>}
    </form>
  );
}

function Profile({
  accounts,
  active,
  select,
  changed,
  refresh,
}: {
  accounts: Account[];
  active: number;
  select: (i: number) => void;
  changed: () => void;
  refresh: number;
}) {
  const { hidden, toggle } = useHideBalances();
  const account = accounts[active]!;
  const main = accounts.find((a) => sourceOf(a)?.kind === "main") ?? accounts[0];
  const subs = accounts.filter((a) => a !== main);
  const [settingsFor, setSettingsFor] = useState<string | null>(null);
  const editing = accounts.find((a) => a.address === settingsFor);
  return (
    <div className="dkPage">
      <h1 className="dkTitle">Profile</h1>
      <section className="dkCard">
        <span className="dkLabel">Active account</span>
        <div className="dkActive">
          <strong>{account.name}</strong>
          <CopyAddress account={account} />
        </div>
      </section>
      <section className="dkCard">
        <span className="dkLabel">Accounts</span>
        <ul className="acTree">
          <li>
            {main && <AccountNode account={main} active={main === account} select={() => select(accounts.indexOf(main))} settings={() => setSettingsFor(main.address)} />}
            <ul className="acBranch">
              {subs.map((a) => (
                <li key={a.address}>
                  <AccountNode account={a} active={a === account} select={() => select(accounts.indexOf(a))} settings={() => setSettingsFor(a.address)} />
                </li>
              ))}
              <li>
                <NewSubWallet changed={changed} />
              </li>
            </ul>
          </li>
        </ul>
      </section>
      <GasCard refresh={refresh} changed={changed} />
      <section className="dkCard dkSettings">
        <span className="dkLabel">Privacy</span>
        <button onClick={toggle}>
          Hide balances
          <span className={`dkSwitch ${hidden ? "on" : ""}`} aria-hidden />
        </button>
        <button onClick={() => nymAvailable() && coreMode() === "live" && setNymEnabled(!nymEnabled())} disabled={!nymAvailable() || coreMode() !== "live"}>
          Network privacy
          <span className="dkMuted">
            {!nymAvailable() ? "Direct" : coreMode() !== "live" ? "Demo mode makes no network requests" : nymEnabled() ? "Nym mixnet · on" : "Direct · turn on the Nym mixnet"}
          </span>
        </button>
      </section>
      {nymEnabled() && <NetworkPanel />}
      <AddressBookCard />
      <ConnectedSitesCard />
      <SecurityCard />
      <section className="dkCard dkSettings">
        <span className="dkLabel">Advanced</span>
        <div>
          Network
          <span className="dkMuted">BNB Smart Chain testnet</span>
        </div>
        <button onClick={() => setCoreMode(coreMode() === "live" ? "demo" : "live")}>
          Wallet core
          <span className="dkMuted">{coreMode() === "live" ? "Live on BNB testnet · switch to demo" : "Demo with sample data · switch to live"}</span>
        </button>
      </section>
      {editing && <AccountSettingsDialog key={editing.address} account={editing} close={() => setSettingsFor(null)} changed={changed} />}
    </div>
  );
}

export default function Desktop({
  accounts,
  active,
  select,
  starred,
  toggleStar,
  open,
  changed,
  layout = "wide",
}: {
  accounts: Account[];
  active: number;
  select: (i: number) => void;
  starred: ReadonlySet<string>;
  toggleStar: (symbol: string) => void;
  open: (modal: string) => void;
  changed: () => void;
  /** wide: a sidebar beside the page (desktop). narrow: a top bar and a bottom tab bar (phone, extension). */
  layout?: "wide" | "narrow";
}) {
  const [page, setPage] = useState<DesktopPage | FullPage>("Home");
  // A payment link opened as a web address (snapwallet.xyz/#snap:pay?r=…) goes straight to paying it.
  const [payLink, setPayLink] = useState("");
  useEffect(() => {
    const take = () => {
      const link = takeLinkFromLocation();
      if (!link) return;
      clearBack();
      setPayLink(link);
      setPage("Pay");
    };
    take();
    window.addEventListener("hashchange", take);
    return () => window.removeEventListener("hashchange", take);
  }, []);
  const openFull = (name: FullPage) => {
    setPage(name);
    pushBack(() => setPage("Home"));
  };
  const [launchApp, setLaunchApp] = useState<string | undefined>();
  const [refresh, setRefresh] = useState(0);
  const account = accounts[active]!;
  const reload = () => {
    changed();
    setRefresh((n) => n + 1);
  };
  // A second tap on a tab returns it to its top (e.g. Apps back to the gallery).
  const [tab, setTab] = useState(0);
  const go = (name: DesktopPage) => {
    clearBack();
    setPage(name);
    setLaunchApp(undefined);
    setTab((n) => n + 1);
  };
  const narrow = layout === "narrow";
  return (
    <div className={`dk ${narrow ? "narrow" : ""} ${fullPages.includes(page) ? "full" : ""}`}>
      {narrow ? (
        <header className="dkTop">
          <div className="dkBrand">
            <img className="brandLogo" src="/snap-logo.png" alt="" width={34} height={34} />
            <span className="brand">Snap!</span>
            <span className="dkNet">Testnet</span>
          </div>
          <div className="dkAddrRow">
            <CopyAddress account={account} />
            <ThemeToggle />
          </div>
        </header>
      ) : (
      <aside className="dkSide">
        <div className="dkBrand">
          <img className="brandLogo" src="/snap-logo.png" alt="" width={44} height={44} />
          <span className="brand">Snap!</span>
          <span className="dkNet">Testnet</span>
        </div>
        <nav className="dkNav">
          {pages.map(({ name, icon: Icon }) => (
            <button
              key={name}
              aria-current={page === name ? "page" : undefined}
              onClick={() => go(name)}
            >
              <Icon size={21} />
              {name}
            </button>
          ))}
        </nav>
        <div className="dkAddrRow">
          <CopyAddress account={account} className="dkSideAddr" />
          <ThemeToggle />
        </div>
      </aside>
      )}
      <main className="dkStage">
        {page === "Home" && (
          <Home
            accounts={accounts}
            account={account}
            starred={starred}
            toggleStar={toggleStar}
            open={(name) => (fullPages.includes(name) ? openFull(name as FullPage) : open(name))}
            refresh={refresh}
            compact={narrow && !isExtension()}
            collapsible={narrow && isExtension()}
            changed={reload}
            launch={(id) => {
              setLaunchApp(id);
              setPage("Apps");
              pushBack(() => {
                setLaunchApp(undefined);
                setPage("Home");
              });
            }}
          />
        )}
        {page === "Send" && (
          <SendPage
            // A new form for another account, but not when the core's accounts replace the placeholder ones shown
            // right after unlocking (samples in demo mode, an empty main account live): that would throw away what
            // was already typed. useHeld reloads the balances when the account behind the index changes.
            key={active}
            accounts={accounts}
            active={active}
            select={select}
            sent={reload}
            back={() => goBack() || go("Home")}
            payLink={(link) => {
              setPayLink(link);
              setPage("Pay");
            }}
          />
        )}
        <Suspense fallback={null}>
          {page === "Receive" && <ReceivePage back={() => goBack() || go("Home")} shield={() => openFull("Shield")} changed={reload} />}
          {page === "Shield" && <ShieldPage back={() => goBack() || go("Home")} changed={reload} />}
          {page === "Pay" && payLink && <PayPage key={payLink} link={payLink} back={() => goBack() || go("Home")} paid={reload} />}
        </Suspense>
        {page === "Apps" && (
          <section className="dkCard dkApps">
            <Suspense fallback={null}>
              <Workspace key={`${launchApp ?? "gallery"}-${tab}`} launch={launchApp} changed={reload} />
            </Suspense>
          </section>
        )}
        {page === "Activity" && (
          <div className="dkPage">
            <h1 className="dkTitle">Activity</h1>
            <section className="dkCard">
              <ActivityList refresh={refresh} />
            </section>
          </div>
        )}
        {page === "Profile" && <Profile accounts={accounts} active={active} select={select} changed={reload} refresh={refresh} />}
      </main>
      {narrow && (
        <nav className="dkTabs">
          {pages.map(({ name, icon: Icon }) => (
            <button key={name} aria-current={page === name ? "page" : undefined} onClick={() => go(name)}>
              <Icon size={22} />
              {name}
            </button>
          ))}
        </nav>
      )}
    </div>
  );
}
