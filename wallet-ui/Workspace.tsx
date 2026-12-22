"use client";
// The right side of the desktop layout: a gallery of apps, and the launched app in place of it. The wallet
// stays on the left the whole time, so balances update as you trade.
import { goBack, pushBack } from "./backStack";
import { lazy, Suspense, useEffect, useState, type ComponentType } from "react";
import { AppWindow, ArrowLeft, ExternalLink, Globe, Lock, Search, Shield } from "lucide-react";

import { apps, categoryOf, mainnetOnly, type AppEntry, type AppViewProps } from "./apps/catalog";
import { prefetchApp, quickList } from "./apps/fastOpen";
import { AppImage, hasAppImage } from "./Icons";
import { getSnap } from "./snap";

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
  return mainnetOnly(app) ? (
    <span className="wsBadge mainnet" title="Works only on BNB Chain mainnet; SNAP! runs on BNB testnet for now">
      <Globe size={12} /> Mainnet only
    </span>
  ) : app.kind === "native" ? (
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

/** The badge and network, inside the card's text: on a phone the card's right-hand foot is hidden. */
function Tags({ app }: { app: AppEntry }) {
  return (
    <span className="wsTags">
      <Badge app={app} />
      {!mainnetOnly(app) && <span className="wsNet">{app.network}</span>}
    </span>
  );
}

/**
 * The page of an app that only works on mainnet: what it is and why it can't be used here yet, instead of a
 * testnet sub-wallet that could never reach it. Sub-wallets made for it earlier stay reachable, to send back
 * what's in them.
 */
function MainnetOnlyApp({ app, changed }: AppViewProps) {
  const [earlier, setEarlier] = useState(0);
  const [manage, setManage] = useState(false);
  useEffect(() => {
    let live = true;
    const name = app.name.toLowerCase();
    void (async () => {
      const quick = await quickList();
      const list = quick ? await quick.subWalletsFor({ name: app.name }) : (await (await getSnap()).subWallets.list()).filter((w) => w.label.toLowerCase().includes(name));
      if (live) setEarlier(list.length);
    })().catch(() => undefined);
    return () => {
      live = false;
    };
  }, [app.name]);

  if (manage) return <ProtocolApp app={app} changed={changed} />;
  const host = app.url ? new URL(app.url).hostname.replace(/^www\./, "") : "";
  return (
    <div className="pr">
    <section className="wsMainnetPage" aria-label={`${app.name} works only on mainnet`}>
      <span className="wsMainnetIcon" aria-hidden>
        <Globe size={22} />
      </span>
      <h2>{app.name} works only on BNB Chain mainnet</h2>
      <p>{app.description}</p>
      <p>
        SNAP! runs on BNB testnet for now, so you can&apos;t use {app.name} from here yet. Once SNAP! is on mainnet,
        you&apos;ll use it from a fresh sub-wallet nobody can tie to you, like PancakeSwap today.
      </p>
      {app.url && (
        <>
          <a className="prGhost wsMainnetLink" href={app.url} target="_blank" rel="noopener noreferrer">
            Look around {host} <ExternalLink size={14} />
          </a>
          <small>Opens their site. Anything you connect there is public.</small>
        </>
      )}
      {earlier > 0 && (
        <div className="wsMainnetEarlier">
          <span>
            You made {earlier === 1 ? "a sub-wallet" : `${earlier} sub-wallets`} for {app.name} earlier. Open {earlier === 1 ? "it" : "them"} to
            send what&apos;s inside back to your private balance.
          </span>
          <button type="button" className="prGhost" onClick={() => setManage(true)}>
            Open {earlier === 1 ? "sub-wallet" : "sub-wallets"}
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
  const shielded = shown.filter((a) => a.kind === "shielded" && !mainnetOnly(a));
  const mainnet = shown.filter(mainnetOnly);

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
                  <Tags app={a} />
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
                  <Tags app={a} />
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

      {mainnet.length > 0 && (
        <section className="wsSection wsMainnet">
          <div className="wsSectionHead">
            <h2>Mainnet only</h2>
            <span>These work only on BNB Chain mainnet. SNAP! runs on BNB testnet for now, so you can&apos;t use them here yet.</span>
          </div>
          <div className="wsGrid">
            {mainnet.map((a) => (
              <button key={a.id} className="wsCard" onClick={() => open(a)}>
                <Mark app={a} size={44} />
                <span className="wsCardText">
                  <strong>{a.name}</strong>
                  <small>{a.description}</small>
                  <Tags app={a} />
                </span>
                <span className="wsCardFoot">
                  <Badge app={a} />
                  <span className="wsCat">{a.category}</span>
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
