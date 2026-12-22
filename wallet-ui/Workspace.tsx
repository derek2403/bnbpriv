"use client";
// The right side of the desktop layout: a gallery of apps, and the launched app in place of it. The wallet
// stays on the left the whole time, so balances update as you trade.
import { goBack, pushBack } from "./backStack";
import { lazy, Suspense, useState, type ComponentType } from "react";
import { AppWindow, ArrowLeft, ExternalLink, Lock, Search, Shield } from "lucide-react";

import { apps, categoryOf, type AppEntry, type AppViewProps } from "./apps/catalog";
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
 * Hover, focus or a touch on a sub-wallet app's card starts loading what opening it needs (its code and its saved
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

function Badge({ app }: { app: AppEntry }) {
  return app.kind === "native" ? (
    <span className="wsBadge native">
      <Lock size={12} /> Private
    </span>
  ) : app.integrated ? (
    <span className="wsBadge integrated" title="Used inside SNAP! from a shielded sub-wallet">
      <AppWindow size={12} /> In app
    </span>
  ) : (
    <span className="wsBadge shielded">
      <Shield size={12} /> Sub-wallet
    </span>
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
    const Screen = screens[active.view];
    return (
      <div className="wsApp">
        <div className="wsAppBar">
          <button className="wsBack" aria-label="Back to apps" onClick={() => goBack() || setActive(null)}>
            <ArrowLeft size={18} /> <span>Apps</span>
          </button>
          <Mark app={active} size={34} />
          <div className="wsAppTitle">
            <h1>{active.name}</h1>
            <span>
              {active.category} · {active.network}
            </span>
          </div>
          <Badge app={active} />
          {active.url && (
            <a className="wsOpen" href={active.url} target="_blank" rel="noopener noreferrer">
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
  const shielded = shown.filter((a) => a.kind === "shielded");

  return (
    <div className="wsGallery">
      <div className="wsHead">
        <div>
          <h1>Apps</h1>
          <p>Trade, predict and earn from your wallet. Nobody can link what you do here to you.</p>
        </div>
        <label className="wsSearch">
          <Search size={17} />
          <input type="search" placeholder="Search apps" aria-label="Search apps" value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
      </div>
      <div className="wsFilters" role="tablist" aria-label="Filter apps">
        {filters.map((f) => (
          <button key={f} role="tab" aria-selected={filter === f} onClick={() => setFilter(f)}>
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
              <button key={a.id} className="wsCard featured" onClick={() => open(a)} style={{ ["--tint" as string]: categoryOf(a).background }}>
                <Mark app={a} size={44} />
                <span className="wsCardText">
                  <strong>{a.name}</strong>
                  <small>{a.description}</small>
                </span>
                <span className="wsCardFoot">
                  <Badge app={a} />
                  <span className="wsNet">{a.network}</span>
                </span>
              </button>
            ))}
          </div>
        </section>
      )}

      {shielded.length > 0 && (
        <section className="wsSection">
          <div className="wsSectionHead">
            <h2>Through a shielded sub-wallet</h2>
            <span>Public protocols, used from a fresh sub-wallet funded by the relay. They see a position, not you.</span>
          </div>
          <div className="wsGrid">
            {shielded.map((a) => (
              <button key={a.id} className="wsCard" onClick={() => open(a)} {...warm(a)}>
                <Mark app={a} size={44} />
                <span className="wsCardText">
                  <strong>{a.name}</strong>
                  <small>{a.description}</small>
                </span>
                <span className="wsCardFoot">
                  {a.integrated ? <Badge app={a} /> : <span className="wsCat">{a.category}</span>}
                  <span className="wsNet">{a.network}</span>
                </span>
              </button>
            ))}
          </div>
        </section>
      )}
      {!shown.length && <p className="wsEmpty">No apps match “{query}”.</p>}
    </div>
  );
}
