"use client";
// The right side of the desktop layout: a gallery of apps, and the launched app in place of it. The wallet
// stays on the left the whole time, so balances update as you trade.
import { goBack, pushBack } from "./backStack";
import { lazy, Suspense, useState, type ComponentType } from "react";
import { AppWindow, ArrowLeft, ChevronRight, ExternalLink, Globe, Lock, Search, Shield, WalletCards } from "lucide-react";
import type { Protocol } from "@snap/utils/mock";

import { appsOf } from "./AccountPicker";
import { openAccounts } from "./accountsNav";
import { useAccountList } from "./accountStore";
import { apps, categoryOf, mainnetOnly, type AppEntry, type AppViewProps } from "./apps/catalog";
import { prefetchApp } from "./apps/fastOpen";
import { AppImage, hasAppImage } from "./Icons";

const SwapApp = lazy(() => import("./apps/SwapApp"));
const PerpsApp = lazy(() => import("./apps/PerpsApp"));
const MarketsApp = lazy(() => import("./apps/MarketsApp"));
const ProtocolApp = lazy(() => import("./apps/ProtocolApp"));
const screens: Record<AppEntry["view"], ComponentType<AppViewProps>> = {
  swap: SwapApp,
  stocks: SwapApp,
  perps: PerpsApp,
  markets: MarketsApp,
  protocol: ProtocolApp,
};

const filters = ["All", "Trade", "Predict", "RWA", "Earn"] as const;

/**
 * Hover, focus or a touch on an in-app platform's card starts loading what opening it needs (its code and its saved
 * reads; no mixnet traffic), so the click paints at once (apps/fastOpen.ts).
 */
const warm = (a: AppEntry) => (a.view === "protocol" ? { onPointerEnter: () => prefetchApp(a.id), onFocus: () => prefetchApp(a.id), onTouchStart: () => prefetchApp(a.id) } : {});

function Mark({ app, size = 48 }: { app: AppEntry; size?: number }) {
  if (hasAppImage(app.id)) return <AppImage id={app.id} name={app.name} size={size} />;
  const c = categoryOf(app);
  return (
    <svg className="wsMark" viewBox="0 0 80 80" width={size} height={size} aria-hidden style={{ background: c.background }}>
      <path fill={c.ink} fillRule="evenodd" d={c.mark} />
    </svg>
  );
}

/** An app's mark as a little toy block: the logo on a raised square with a wall under it (decorative). */
function Block({ app, size = 48 }: { app: AppEntry; size?: number }) {
  const c = categoryOf(app);
  return (
    <span className="wsBlock" aria-hidden style={{ ["--block" as string]: c.background, width: size, height: size }}>
      <Mark app={app} size={size} />
    </span>
  );
}

/** What an app is, as a chip: Private (SNAP!'s own), In app (used here from an account), Account, Mainnet only. */
function Badge({ app }: { app: AppEntry }) {
  return mainnetOnly(app) ? (
    <span className="chip wsBadge mainnet" title="Works only on BNB Chain mainnet; SNAP! runs on BNB testnet for now">
      <Globe aria-hidden /> Mainnet only
    </span>
  ) : app.kind === "native" ? (
    <span className="chip private wsBadge native">
      <Lock aria-hidden /> Private
    </span>
  ) : app.integrated ? (
    <span className="chip accounts wsBadge integrated" title="Used inside SNAP! from one of your accounts">
      <AppWindow aria-hidden /> In app
    </span>
  ) : (
    <span className="chip wsBadge shielded">
      <Shield aria-hidden /> Account
    </span>
  );
}

/** A tile's wash: the category's colour, or lilac (the colour of swapping) when the category's colour is dark. */
function washOf(app: AppEntry) {
  const hex = categoryOf(app).background.replace("#", "");
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) || 0);
  return 0.299 * r! + 0.587 * g! + 0.114 * b! < 128 ? "var(--lilac-soft)" : categoryOf(app).background;
}

/** One app in the gallery: a toy tile (a plate that lifts on hover and sinks when pressed). */
function Tile({ app, open, featured = false }: { app: AppEntry; open: (a: AppEntry) => void; featured?: boolean }) {
  return (
    <button
      type="button"
      className={`wsTile${featured ? " featured" : ""}`}
      onClick={() => open(app)}
      style={featured ? { ["--tint" as string]: washOf(app) } : undefined}
      {...(mainnetOnly(app) ? {} : warm(app))}
    >
      <span className="wsTileTop">
        <Block app={app} size={featured ? 52 : 46} />
        <ChevronRight className="wsTileGo" size={18} aria-hidden />
      </span>
      <span className="wsCardText">
        <strong>{app.name}</strong>
        <small>{app.description}</small>
      </span>
      <span className="wsTileFoot">
        <Badge app={app} />
        {mainnetOnly(app) ? <span className="wsCat">{app.category}</span> : <span className="wsNet">{app.network}</span>}
      </span>
    </button>
  );
}

/**
 * The page of an app that only works on mainnet: what it is and why it can't be used here yet. Accounts used with it
 * earlier are managed on the Accounts page.
 */
function MainnetOnlyApp({ app }: AppViewProps) {
  const { accounts } = useAccountList();
  const name = app.name.toLowerCase();
  const earlier = (accounts ?? []).filter((w) => appsOf(w).includes(app.id as Protocol) || w.label.toLowerCase().includes(name)).length;
  const host = app.url ? new URL(app.url).hostname.replace(/^www\./, "") : "";
  return (
    <div className="pr">
    <section className="plate wsMainnetPage" aria-label={`${app.name} works only on mainnet`}>
      <span className="wsMainnetIcon" aria-hidden>
        <Globe size={22} />
      </span>
      <h2>{app.name} works only on BNB Chain mainnet</h2>
      <p>{app.description}</p>
      <p>
        SNAP! runs on BNB testnet for now, so you can&apos;t use {app.name} from here yet. Once SNAP! is on mainnet,
        you&apos;ll use it from one of your accounts, which nobody can tie to you, like PancakeSwap today.
      </p>
      {app.url && (
        <>
          <a className="key sm wsMainnetLink" href={app.url} target="_blank" rel="noopener noreferrer">
            Look around {host} <ExternalLink size={14} />
          </a>
          <small>Opens their site. Anything you connect there is public.</small>
        </>
      )}
      {earlier > 0 && (
        <div className="wsMainnetEarlier">
          <span>
            You used {earlier === 1 ? "an account" : `${earlier} accounts`} with {app.name} earlier. Manage {earlier === 1 ? "it" : "them"} on the
            Accounts page.
          </span>
          <button type="button" className="key sm" onClick={() => openAccounts({ from: { appId: app.id, appName: app.name } })}>
            <WalletCards size={14} aria-hidden /> Open Accounts
          </button>
        </div>
      )}
    </section>
    </div>
  );
}

export default function Workspace({ changed, launch }: { changed: () => void; launch?: string }) {
  const [active, setActive] = useState<AppEntry | null>(() => {
    const a = apps.find((x) => x.id === launch) ?? null;
    if (a?.view === "protocol") prefetchApp(a.id);
    return a;
  });
  const open = (a: AppEntry) => {
    if (a.view === "protocol") prefetchApp(a.id);
    setActive(a);
    pushBack(() => setActive(null));
  };
  const [filter, setFilter] = useState<(typeof filters)[number]>("All");
  const [query, setQuery] = useState("");

  if (active) {
    const Screen = mainnetOnly(active) ? MainnetOnlyApp : screens[active.view];
    return (
      <div className="wsApp">
        <div className="wsAppBar">
          <button type="button" className="key sm wsBack" aria-label="Back to apps" onClick={() => goBack() || setActive(null)}>
            <ArrowLeft size={18} aria-hidden /> <span>Apps</span>
          </button>
          <Block app={active} size={38} />
          <div className="wsAppTitle">
            <h1>{active.name}</h1>
            <span>
              {active.category} · {active.network}
            </span>
          </div>
          <Badge app={active} />
          {active.url && (
            <a className="key ghost sm wsOpen" href={active.url} target="_blank" rel="noopener noreferrer">
              {new URL(active.url).hostname.replace(/^www\./, "")} <ExternalLink size={14} />
            </a>
          )}
        </div>
        <div className="wsAppBody">
          <Suspense fallback={<p className="wsLoading">Loading {active.name}…</p>}>
            <Screen app={active} changed={changed} />
          </Suspense>
        </div>
      </div>
    );
  }

  const q = query.trim().toLowerCase();
  const shown = apps.filter(
    (a) =>
      (filter === "All" || categoryOf(a).section === filter) &&
      (!q || [a.name, a.category, a.description].join(" ").toLowerCase().includes(q)),
  );
  const native = shown.filter((a) => a.kind === "native");
  const shielded = shown.filter((a) => a.kind === "shielded" && !mainnetOnly(a));
  const mainnet = shown.filter(mainnetOnly);

  return (
    <div className="wsGallery">
      <div className="wsHead">
        <div>
          <h1>Apps</h1>
          <p>Trade, predict and earn: privately in SNAP!&apos;s own apps, or from accounts that nothing on-chain links to you.</p>
        </div>
        <label className="well wsSearch">
          <Search size={18} aria-hidden />
          <input type="search" placeholder="Search apps" aria-label="Search apps" value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
      </div>
      <div className="seg wsFilters" role="tablist" aria-label="Filter apps">
        {filters.map((f) => (
          <button key={f} type="button" role="tab" aria-selected={filter === f} onClick={() => setFilter(f)}>
            {f}
          </button>
        ))}
      </div>

      {native.length > 0 && (
        <section className="wsSection">
          <div className="wsSectionHead">
            <h2>Private on SNAP!</h2>
            <span>Only you can see your positions: size, side and stop-loss included.</span>
          </div>
          <div className="wsFeatured">
            {native.map((a) => (
              <Tile key={a.id} app={a} open={open} featured />
            ))}
          </div>
        </section>
      )}

      {shielded.length > 0 && (
        <section className="wsSection">
          <div className="wsSectionHead">
            <h2>From one of your accounts</h2>
            <span>Public protocols, used from an account you fund privately through the relay. They see the account, not you.</span>
          </div>
          <div className="wsGrid">
            {shielded.map((a) => (
              <Tile key={a.id} app={a} open={open} />
            ))}
          </div>
        </section>
      )}

      {mainnet.length > 0 && (
        <section className="wsSection wsMainnet">
          <div className="wsSectionHead">
            <h2>Mainnet only</h2>
            <span>These work only on BNB Chain mainnet. SNAP! runs on BNB testnet for now, so you can&apos;t use them here yet.</span>
          </div>
          <div className="wsGrid">
            {mainnet.map((a) => (
              <Tile key={a.id} app={a} open={open} />
            ))}
          </div>
        </section>
      )}
      {!shown.length && <p className="wsEmpty">No apps match “{query}”.</p>}
    </div>
  );
}
