"use client";
// The desktop wallet: a sidebar (Home, Accounts, Apps, Activity, Profile) and one page at a time beside it, in the style of
// a full-screen web wallet. Phones and the extension get the same pages with a top bar and bottom tabs.
import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  ArrowDownLeft,
  ArrowLeftRight,
  ArrowUpRight,
  Check,
  Droplets,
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
  WalletCards,
} from "lucide-react";
import type { Position } from "@snap/utils/mock";

import AccountSettingsDialog, { OwnRpcSetting } from "./AccountSettings";
import AccountsPage from "./AccountsPage";
import { onOpenAccounts, onOpenGasAccount, openAccounts, type AccountsRequest } from "./accountsNav";
import { hasKnownBalances } from "./accountReads";
import { accountStatus, retryAccounts, useAccountList, type AccountView } from "./accountStore";
import { usedInText } from "./AccountPicker";
import FirstRunChecklist, { FIRST_RUN_KEY, useFirstRunDismissed } from "./FirstRunChecklist";
import LoadingNote from "./LoadingNote";
import ProtocolPositions, { type HomePositionError } from "./ProtocolPositions";
import type { AccountPosition } from "./Portfolio";
import { getTunnelSnapshot, reloadToReconnect } from "./nym/tunnel";
import Alerts from "./Alerts";
import ActivityList from "./Activity";
import { AppImage, hasAppImage } from "./Icons";
import { apps, categoryOf, type AppEntry } from "./apps/catalog";
import { holdings, livePerformance, performance, signedPct, tokens, total as totalOf, usd, type Account } from "./data";
import Holdings from "./Holdings";
import { clearBack, goBack, pushBack } from "./backStack";
import CopyAddress from "./CopyAddress";
import NetworkPanel, { NetworkModeSetting } from "./NetworkPanel";
import SecurityCard from "./Security";
import AddressBookCard from "./AddressBook.tsx";
import { ConnectedSitesCard } from "./connect/ConnectRequests";
import { WalletConnectCard } from "./walletconnect/WalletConnect";
import { QuoteCells, useQuoteSort } from "./LiveQuote";
import { MASK, mask, useHideBalances } from "./privacy";
import {
  coreMode,
  getFreshness,
  getServerFreshness,
  getSnap,
  nymAvailable,
  setCoreMode,
  sourceOf,
  subscribeFreshness,
} from "./snap";
import { agoText, type QuickWallet } from "./apps/fastOpen";
import { useAfterBalance } from "./apps/pacing";
import SendPage from "./SendPage";
import { takeLinkFromLocation } from "./payLinks";
import { takeMarketFromLocation } from "./apps/marketLinks";
import { publicPart, usePublicBalances } from "./publicBalances";
import GasCard from "./GasCard";
import { BalanceSplit, GasPlate, NymCard, NymChip, VaultPlate, type BalancePart } from "./HomeCards";
import { ToyKey } from "./Keys";
import { CardFan, cardColor, MiniCard } from "./Objects";
import { isGasStation, loadGasInfo } from "./gas";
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

export type DesktopPage = "Home" | "Accounts" | "Apps" | "Activity" | "Profile";
const pages: { name: DesktopPage; icon: typeof House }[] = [
  { name: "Home", icon: House },
  { name: "Accounts", icon: WalletCards },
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
  flap: "flap",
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

/**
 * A position as the core's portfolio lists it. Platform positions (Aster, Venus, Predict.fun, PancakeSwap, Flap, read
 * from their sub-wallets) also carry these: the platform's own label, their worth, and whether it is the platform's
 * test money (shown, never counted).
 */
type AnyPosition = Position & { label?: string; valueUsd?: number | null; testOnly?: boolean; debt?: boolean };
/**
 * Native positions (SNAP! perps and markets) belong to the main account; platform ones sit in a sub-wallet, or in the
 * main account when the platform was used from it (holder 'main' with mainAccount set): those go in the platform list.
 */
const onPlatform = (p: AnyPosition) => p.holder !== "main" || !!p.mainAccount;
/** What a position is worth to you: what was put in plus profit or loss (negative for a debt). */
const worth = (p: AnyPosition) => p.valueUsd ?? (p.marginUsd ?? p.sizeUsd) + p.pnlUsd;
const sideWord = (p: AnyPosition) => (p.side ? ` ${p.side}` : "");

/** The last `refresh` the platforms were read again for. */
let platformsReadFor = 0;

/**
 * Home's last positions read, for the wallet it was read for and the `refresh` it answered: going back to Home (from
 * Apps or Activity) shows it at once and reads again only after something changed or once it is a minute old.
 */
let keptPositions: { owner: string; refresh: number; at: number; positions: AnyPosition[]; errors: HomePositionError[]; sample: boolean } | null = null;
const KEEP_POSITIONS_MS = 60_000;

/**
 * Open positions: the native apps' (perps, prediction markets) and the platforms' in each sub-wallet. Read only once
 * `enabled` (after the first balance read, see apps/pacing.ts), and once per `refresh`.
 */
function usePositions(refresh: number, enabled: boolean, owner: string) {
  const kept = keptPositions && owner && keptPositions.owner === owner ? keptPositions : null;
  const [positions, setPositions] = useState<AnyPosition[]>(kept?.positions ?? []);
  const [errors, setErrors] = useState<HomePositionError[]>(kept?.errors ?? []);
  const [loaded, setLoaded] = useState(!!kept);
  const [sample, setSample] = useState(kept?.sample ?? false);
  useEffect(() => {
    if (!enabled) return;
    const k = keptPositions;
    if (k && owner && k.owner === owner && k.refresh === refresh && Date.now() - k.at < KEEP_POSITIONS_MS) return;
    let live = true;
    void getSnap()
      .then(async (s) => {
        const mock = s.config.mode === "mock";
        if (live) setSample(mock);
        const portfolio = s.portfolio as typeof s.portfolio & {
          platformErrors?: () => Promise<HomePositionError[]>;
          refreshPlatforms?: () => void;
        };
        // After something changed (a trade in an app, a top-up), read the platforms again rather than the kept read.
        // Once per change: Home opening again later uses the core's kept read.
        if (refresh > platformsReadFor) {
          platformsReadFor = refresh;
          portfolio.refreshPlatforms?.();
        }
        const p: AnyPosition[] = await portfolio.positions();
        if (!live) return;
        setPositions(p);
        setLoaded(true);
        // Platforms that couldn't be read this time, where the core reports them.
        const failed = (await portfolio.platformErrors?.().catch(() => [])) ?? [];
        if (!live) return;
        setErrors(failed);
        if (owner) keptPositions = { owner, refresh, at: Date.now(), positions: p, errors: failed, sample: mock };
      })
      .catch(() => live && setLoaded(true));
    return () => {
      live = false;
    };
  }, [refresh, enabled, owner]);
  return { positions, errors, loaded, sample };
}

/**
 * Whether the main account ever sent privately, and ever swapped with SNAP!'s own swap, for the first-run checklist.
 * A gas-account top-up is a confidential transfer to the gas station, which the activity index lists as a send: it
 * doesn't count (the core makes one on its own before a first action when the main account has no BNB). Each answer,
 * once yes, is remembered on this device, so the activity is only read while one is still no (and only while the
 * checklist could show).
 */
function useFirstRunActivity(address: string, refresh: number, wanted: boolean): { sent?: boolean; swapped?: boolean } {
  const key = `snap-first-run-sent-${address.toLowerCase()}`;
  const swapKey = `snap-first-run-swapped-${address.toLowerCase()}`;
  const [state, setState] = useState<{ sent?: boolean; swapped?: boolean }>({});
  useEffect(() => {
    if (!address || !wanted) return;
    const was = { sent: false, swapped: false };
    try {
      was.sent = localStorage.getItem(key) === "1";
      was.swapped = localStorage.getItem(swapKey) === "1";
    } catch {}
    if (was.sent && was.swapped) return setState(was);
    let live = true;
    void Promise.all([getSnap().then((s) => s.activity.list({ limit: 50 })), loadGasInfo()])
      .then(
        ([items]) => {
          const sent = was.sent || items.some((a) => a.kind === "send" && !isGasStation(a.counterparty));
          const swapped = was.swapped || items.some((a) => a.kind === "swap");
          try {
            if (sent) localStorage.setItem(key, "1");
            if (swapped) localStorage.setItem(swapKey, "1");
          } catch {}
          if (live) setState({ sent, swapped });
        },
        () => live && setState((s) => ({ sent: s.sent ?? was.sent, swapped: s.swapped ?? was.swapped })),
      );
    return () => {
      live = false;
    };
  }, [address, key, swapKey, refresh, wanted]);
  return state;
}

/**
 * The first-run checklist is for new wallets: it shows while a step is still open, and once seen it stays until it is
 * hidden (so finishing the last step shows "You're all set"). A wallet that had done all three before this device
 * first checked never sees it.
 */
function useFirstRun(key: string, ready: boolean, allDone: boolean) {
  const seenKey = `${key}-seen`;
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    try {
      setSeen(localStorage.getItem(seenKey) === "1");
    } catch {}
  }, [seenKey]);
  useEffect(() => {
    if (!ready || allDone) return;
    try {
      localStorage.setItem(seenKey, "1");
    } catch {}
    setSeen(true);
  }, [ready, allDone, seenKey]);
  return ready && (!allDone || seen);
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
    <button className="key icon sm dkFold" aria-expanded={open} aria-label={`${open ? "Collapse" : "Expand"} ${label}`} title={open ? "Collapse" : "Expand"} onClick={toggle}>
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

/**
 * The native positions card (SNAP! perps and markets). Its own component so the live price poll (useQuotes) runs only
 * while there are positions to price, not whenever Home is open.
 */
function NativePositions({
  positions,
  positionsUsd,
  positionsPnl,
  sample,
  hidden,
  open,
  foldButton,
  launch,
}: {
  positions: AnyPosition[];
  positionsUsd: number;
  positionsPnl: number;
  sample: boolean;
  hidden: boolean;
  open: boolean;
  foldButton: ReactNode;
  launch: (appId: string) => void;
}) {
  const { quotes } = useQuotes();
  const { sorted, headers } = useQuoteSort(quotes);
  return (
    <section className={`dkCard dkPositionsCard ${open ? "" : "folded"}`}>
      {foldButton}
      <div className="dkCardHead">
        <div>
          <span className="dkLabel">Your positions</span>
          <strong>{mask(hidden, usd(positionsUsd))}</strong>
          <small className={`dkChange ${positionsPnl > 0 ? "gain" : positionsPnl < 0 ? "loss" : ""}`}>
            {hidden ? MASK : pnlLine(positionsPnl, positionsUsd - positionsPnl)}
          </small>
        </div>
      </div>
      {open && (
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
                    <small className={up ? "gain" : down ? "loss" : ""}>{hidden ? MASK : pnlLine(p.pnlUsd, cost)}</small>
                  </span>
                  <QuoteCells quote={quotes?.[marketOf(p) ?? ""]} loading={!quotes} />
                </button>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}

/**
 * Home's accounts with each account's values as accountStore.ts has them (what the accounts card shows): its balances
 * when known (read, or last known), else nothing, as the card leaves an account still reading or unavailable out of its
 * sum. An account the store hasn't listed keeps the values Home has.
 */
function withStoredValues(accounts: Account[], stored: AccountView[] | null): Account[] {
  if (!stored) return accounts;
  return accounts.map((a) => {
    const source = sourceOf(a);
    const v = source?.kind === "sub-wallet" ? stored.find((w) => w.index === source.subWallet) : undefined;
    if (!v) return a;
    const values = tokens.map(() => 0);
    if (hasKnownBalances(v))
      for (const b of v.balances) {
        const i = tokens.findIndex((t) => t.symbol === b.asset);
        if (i >= 0 && b.usd) values[i] = (values[i] ?? 0) + b.usd;
      }
    return { ...a, values };
  });
}

/**
 * Home's accounts card: each account's total, a row opening it on the Accounts page. From the one balance source
 * (accountStore.ts), seeded by the wallet's own read. Without accounts, a link to create one.
 */
function AccountsCard({ hidden, fan }: { hidden: boolean; fan: boolean }) {
  const { accounts } = useAccountList();
  const [retrying, setRetrying] = useState(false);
  // The card lifted out of the fan: the row under the pointer or the keyboard focus.
  const [lifted, setLifted] = useState(0);
  if (!accounts) return null;
  if (!accounts.length)
    return (
      <section className="dkCard dkAccountsCard empty" aria-label="Accounts">
        <div className="dkCardHead">
          <div>
            <span className="dkLabel">Accounts</span>
            <small>Separate addresses for using apps, funded privately.</small>
          </div>
          <button type="button" className="key sm" onClick={() => openAccounts({ create: {} })}>
            <Plus size={16} aria-hidden />
            Create account
          </button>
        </div>
        <div className="dkAccEmpty" aria-hidden>
          <MiniCard color="coral" letter="+" />
          <MiniCard color="teal" />
          <MiniCard color="lilac" />
        </div>
      </section>
    );
  const status = new Map(accounts.map((a) => [a.index, accountStatus(a.index)]));
  const unavailable = accounts.filter((a) => status.get(a.index) === "unavailable").length;
  const reading = accounts.some((a) => status.get(a.index) === "reading");
  // Only what is known counts: an account still reading, or unavailable, adds nothing (the line says so).
  const total = accounts.reduce((t, a) => t + (status.get(a.index) === "reading" || status.get(a.index) === "unavailable" ? 0 : a.totalUsd), 0);
  // Retry: a tunnel known to be down reconnects in the page (a new Nym client; the accounts whose read failed are read
  // again once it is back, accountStore.ts); otherwise every account is read again now.
  const retry = () => {
    if (coreMode() === "live" && nymAvailable() && getTunnelSnapshot().phase === "failed") return reloadToReconnect();
    setRetrying(true);
    void retryAccounts().finally(() => setRetrying(false));
  };
  const valueOf = (a: (typeof accounts)[number]) => {
    const s = status.get(a.index)!;
    return s === "unavailable" ? "Unavailable" : s === "reading" ? "Reading…" : mask(hidden, usd(a.totalUsd));
  };
  // Each account's card: the main account is berry, the others take the card colours by their index (Objects.tsx).
  const colorOf = (a: (typeof accounts)[number]) => cardColor(a.index + 1);
  const logoOf = (a: (typeof accounts)[number], size: number) =>
    a.protocol && hasAppImage(a.protocol) ? <AppImage id={a.protocol} name={a.label} size={size} /> : undefined;
  return (
    <section className="dkCard dkAccountsCard" aria-label="Accounts">
      <div className="dkCardHead">
        <div>
          <span className="dkLabel">Accounts</span>
          <small>
            {accounts.length} {accounts.length === 1 ? "account" : "accounts"} · {mask(hidden, usd(total))}
            {reading ? " · reading…" : unavailable ? ` · ${unavailable === accounts.length ? "balances" : unavailable === 1 ? "1 balance" : `${unavailable} balances`} unavailable` : ""}
          </small>
        </div>
        <span className="dkAccountsButtons">
          {unavailable > 0 && (
            <button type="button" className="key sm" disabled={retrying} onClick={retry}>
              {retrying ? "Reading…" : "Retry"}
            </button>
          )}
          <button type="button" className="key sm" onClick={() => openAccounts()}>
            See all
          </button>
        </span>
      </div>
      <div className={`dkAccBody${fan ? " withFan" : ""}`}>
        {fan && (
          <div className="dkFan">
            <CardFan
              layout="fan"
              size={0.8}
              index={Math.min(lifted, accounts.length - 1)}
              cards={accounts.map((a) => ({
                name: a.label,
                value: valueOf(a),
                address: `${a.address.slice(0, 6)}…${a.address.slice(-4)}`,
                color: colorOf(a),
                logo: logoOf(a, 22),
              }))}
            />
          </div>
        )}
        <ul className="dkAccountsList">
          {accounts.map((a, i) => {
            const used = usedInText(a);
            const s = status.get(a.index)!;
            const note = s === "updating" ? "Updating…" : s === "last-known" ? `Last known${a.balancesAt ? ` · ${agoText(a.balancesAt)}` : ""}` : "";
            return (
              <li key={a.index}>
                <button
                  type="button"
                  className="dkAccountRow"
                  aria-label={`Open ${a.label}`}
                  onClick={() => openAccounts({ account: a.index })}
                  onPointerEnter={() => setLifted(i)}
                  onFocus={() => setLifted(i)}
                >
                  <MiniCard color={colorOf(a)} logo={logoOf(a, 18)} letter={a.label[0]?.toUpperCase() ?? "A"} />
                  <span className="dkAccText">
                    <strong>{a.label}</strong>
                    <small>{used || "Not used in an app yet"}</small>
                  </span>
                  <span
                    className={`dkAccValue ${s === "reading" || s === "unavailable" ? "muted" : ""}`}
                    data-status={s}
                    title={s === "unavailable" ? "Its balance couldn't be read after several tries. Retry reads it again." : s === "last-known" ? "Its latest read failed: this is the balance last read. It is read again shortly." : undefined}
                  >
                    {valueOf(a)}
                    {note && <small>{note}</small>}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}

function Home({
  accounts,
  account,
  starred,
  toggleStar,
  open,
  launch,
  openApps,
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
  /** Opens the Apps gallery. */
  openApps: () => void;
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
  const main = accounts.find((a) => sourceOf(a)?.kind === "main") ?? accounts[0]!;
  const mainAddress = sourceOf(main)?.address ?? "";
  const live = coreMode() === "live";
  // Live, the private balance is read first; the rest of Home follows once it has answered (apps/pacing.ts), a little
  // apart, so the mixnet carries the balance alone and then one thing at a time.
  const readPositions = useAfterBalance();
  const readPublic = useAfterBalance(1_500);
  const readFirstRun = useAfterBalance(4_000);
  // The main account's public balances (tokens at its address, tBNB included): listed beside its private ones, in the
  // chart and in the total (publicBalances.ts: the main account's own read, one request).
  const publicBalances = usePublicBalances(mainAddress, refresh, readPublic);
  const publicMain = publicBalances ? publicPart(main, publicBalances) : null;
  // The accounts count as the accounts card shows them (accountStore.ts: read again on their own, kept after a failed
  // read), not as Home's last full list had them: the main account's refresh doesn't list them again, so an account
  // that came back after its first read failed would otherwise stay out of the total until the next full reload.
  const { accounts: stored } = useAccountList();
  const counted = withStoredValues(accounts, stored);
  const withPublic = publicMain ? [...counted, publicMain] : counted;
  // Today's move: live, from the live quotes (the core sets prices, never a daily change); none until they answer.
  // Demo: the sample data's own numbers.
  const { quotes } = useQuotes();
  const held = holdings(...withPublic);
  const today = live ? livePerformance(held, quotes) : performance(held);
  const balance = held.reduce((sum, t) => sum + t.value, 0);
  const { positions: all, errors: platformErrors, loaded: positionsLoaded, sample } = usePositions(refresh, readPositions, mainAddress);
  // Live, the first read of the private balance (decrypted here, through the mixnet) takes a while. Until it answers,
  // Home shows the balances last read on this device, marked as updating, or says it is loading: never a bare $0.00.
  const fresh = useSyncExternalStore(subscribeFreshness, getFreshness, getServerFreshness);
  const loading = live && fresh.state === "none";
  const stale = live && fresh.state === "last-known";

  // Native positions keep their card; the platforms' (one per sub-wallet position) get their own list.
  const positions = all.filter((p) => !onPlatform(p));
  const positionsUsd = positions.reduce((t, p) => t + worth(p), 0);
  const positionsPnl = positions.reduce((t, p) => t + p.pnlUsd, 0);
  const subAccount = (index: number) => accounts.find((a) => sourceOf(a)?.subWallet === index);
  const platform: AccountPosition[] = all.filter(onPlatform).map((p) => {
    const index = typeof p.holder === "object" ? p.holder.subWallet : -1;
    const owner = subAccount(index);
    return {
      id: p.id,
      venue: p.venue,
      label: p.label ?? `${p.market}${sideWord(p)}`,
      subWallet: index,
      // Null where the platform gives no price: shown as such, never guessed.
      valueUsd: p.valueUsd === undefined ? worth(p) : p.valueUsd,
      pnlUsd: p.pnlUsd,
      risk: p.risk,
      testOnly: p.testOnly,
      debt: p.debt,
      account: index === -1 ? mainAddress : owner?.address,
      accountName: index === -1 ? "Main account (public)" : owner?.name,
    };
  });
  // Test money (the platforms' own faucets) shows but stays out of the total, as the core's countedTotals does.
  const platformUsd = platform.reduce((t, p) => t + (p.testOnly ? 0 : (p.valueUsd ?? 0)), 0);
  const hasPlatformWallet = accounts.some((a) => !!sourceOf(a)?.protocol || !!sourceOf(a)?.apps?.length);
  const openPlatform = (venue: string) => launch(venueApp[venue] ?? venue);

  // First run: three steps, ticked from what the wallet already knows.
  const firstRunKey = `${FIRST_RUN_KEY}-${mainAddress.toLowerCase()}`;
  const { dismissed } = useFirstRunDismissed(firstRunKey);
  const hasTokens = main.values.some((v) => v > 0);
  const firstRun = useFirstRunActivity(mainAddress, refresh, !!mainAddress && !loading && !dismissed && readFirstRun);
  const hasSent = firstRun.sent;
  // SNAP!'s own apps (swap, perps, markets) run from the private balance with no account: they count too.
  const hasUsedApp = hasPlatformWallet || positions.length > 0 || !!firstRun.swapped;
  const showFirstRun = useFirstRun(firstRunKey, !!mainAddress && !loading && hasSent !== undefined, hasTokens && !!hasSent && hasUsedApp);
  // "Your assets" for the main account lists both ways (private and public at its address), and its total adds both.
  const mainActive = account === main;
  const assetsUsd = totalOf(account) + (mainActive && publicMain ? totalOf(publicMain) : 0);
  // What the total balance is made of, beside it: the main account's private and public parts, the accounts, positions.
  const privateUsd = totalOf(main);
  const publicUsd = publicMain ? totalOf(publicMain) : 0;
  const accountsUsd = counted.filter((a) => a !== main).reduce((t, a) => t + totalOf(a), 0);
  const onAppsUsd = positionsUsd + platformUsd;
  // The total's parts, beside it as a meter. The gas account's credit isn't in it: it pays network fees (its own card).
  const parts: BalancePart[] = [
    { label: "Private", usd: privateUsd, color: "mint", always: true },
    { label: "Public", usd: publicUsd, color: "butter", always: true, unknown: !publicMain },
    { label: "Accounts", usd: accountsUsd, color: "sky" },
    { label: "Positions", usd: onAppsUsd, color: "berry" },
  ];
  const narrow = compact || collapsible;
  const hideKey = (
    <button className="key icon dkHide" aria-label={hidden ? "Show balances" : "Hide balances"} aria-pressed={hidden} onClick={toggle}>
      {hidden ? <EyeOff size={18} /> : <Eye size={18} />}
    </button>
  );
  return (
    <div className="dkHome">
      {!narrow && (
        <div className="dkHomeTop">
          <h1 className="dkTitle">Home</h1>
          <div className="dkTools">
            <NymChip />
            {hideKey}
          </div>
        </div>
      )}
      <div className="dkHero">
        <section className="dkCard dkBalance">
          <div className="dkCardTop">
            <div>
              <span className="dkLabel">Total balance</span>
              {loading ? (
                <LoadingNote step="balance" onRetry={reloadToReconnect} />
              ) : (
                <>
                  <strong className="dkTotal">{mask(hidden, usd(balance + positionsUsd + platformUsd))}</strong>
                  {stale ? (
                    <>
                      <span className="dkChange" data-testid="balance-updating">
                        Last known{fresh.savedAt ? ` · ${agoText(fresh.savedAt)}` : ""} · updating
                      </span>
                      <LoadingNote step="balance" compact onRetry={reloadToReconnect} />
                    </>
                  ) : (
                    today && (
                      <span className={`dkChange ${today.change < 0 ? "loss" : today.change > 0 ? "gain" : ""}`}>
                        {hidden ? `${signedPct(today.percent)} today` : `${today.change > 0 ? "+" : ""}${usd(today.change)} (${signedPct(today.percent)}) today`}
                      </span>
                    )
                  )}
                </>
              )}
            </div>
            {narrow && (
              <div className="dkTools">
                <NymChip short />
                {hideKey}
              </div>
            )}
          </div>
          {!loading && <BalanceSplit parts={parts} />}
          <div className="dkActions">
            <ToyKey cap="berry" icon={<ArrowUpRight />} onClick={() => open("Send")}>
              Send
            </ToyKey>
            <ToyKey cap="mint" icon={<ArrowDownLeft />} onClick={() => open("Receive")}>
              Receive
            </ToyKey>
            <ToyKey cap="lilac" icon={<ArrowLeftRight />} onClick={() => launch("snap-swap")}>
              Swap
            </ToyKey>
            {/* Live (testnet) this opens only the test-token faucet, so it says so; demo keeps "Buy" and its explanation. */}
            <ToyKey cap="butter" icon={live ? <Droplets /> : <Plus />} onClick={() => open("Buy")}>
              {live ? "Get test tokens" : "Buy"}
            </ToyKey>
          </div>
        </section>
        <VaultPlate
          privateUsd={privateUsd}
          publicUsd={publicUsd}
          address={mainAddress}
          loading={loading}
          publicKnown={!!publicMain}
          compact={narrow}
          onShield={() => open("Shield")}
          onUnshield={() => open("Unshield")}
        />
      </div>

      {showFirstRun && (
        <FirstRunChecklist
          hasTokens={hasTokens}
          hasSent={!!hasSent}
          hasUsedApp={hasUsedApp}
          onGetTokens={() => open("Buy")}
          onSend={() => open("Send")}
          onOpenApps={openApps}
          storageKey={firstRunKey}
        />
      )}

      <Alerts />

      <div className="dkColumns">
        {showList && (
          <section className={`dkCard dkAssets ${isOpen("assets") ? "" : "folded"}`}>
            {viewToggle}
            {foldButton("assets", "your assets")}
            <div className="dkCardHead">
              <div>
                <span className="dkLabel">Your assets · {account.name}</span>
                {/* Not "$0.00" while the first read runs: Holdings says what it is waiting for. */}
                <strong>{loading ? "…" : mask(hidden, usd(assetsUsd))}</strong>
              </div>
            </div>
            {isOpen("assets") && (
              <Holdings
                key={account.address}
                account={account}
                open={open}
                starred={starred}
                toggleStar={toggleStar}
                loading={loading}
                {...(mainActive ? { publicBalances, shield: () => open("Shield") } : {})}
              />
            )}
          </section>
        )}
        {showChart && (
          <section className={`dkCard dkAllocation ${isOpen("allocation") ? "" : "folded"}`}>
            {viewToggle}
            {foldButton("allocation", "asset allocation")}
            {isOpen("allocation") ? (
              <Suspense fallback={<div className="pieArea" aria-label="Loading asset allocation" />}>
                <Portfolio
                  accounts={withPublic}
                  starred={starred}
                  eye={false}
                  loading={loading}
                  positions={platform}
                  openPosition={(venue) => openPlatform(venue)}
                />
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

      <div className="dkPair">
        <AccountsCard hidden={hidden} fan={!narrow} />
        <GasPlate refresh={refresh} changed={changed} ready={readPublic} compact={narrow} />
      </div>

      {positions.length > 0 && (
        <NativePositions
          positions={positions}
          positionsUsd={positionsUsd}
          positionsPnl={positionsPnl}
          sample={sample}
          hidden={hidden}
          open={isOpen("positions")}
          foldButton={foldButton("positions", "your positions")}
          launch={launch}
        />
      )}

      <ProtocolPositions
        positions={platform}
        errors={platformErrors}
        loading={!positionsLoaded && hasPlatformWallet}
        open={(venue) => openPlatform(venue)}
        subWalletName={(p) => p.accountName ?? `Account ${Number(p.subWallet) + 1}`}
      />
    </div>
  );
}

/** One account in the Profile tree: pick it to make it active, or open its settings from the gear. */
function AccountNode({
  account,
  active,
  select,
  settings,
  stored,
}: {
  account: Account;
  active: boolean;
  select: () => void;
  settings: () => void;
  /** The accounts as accountStore.ts has them (useAccountList): read again on their own after a failed read. */
  stored: AccountView[] | null;
}) {
  const { hidden } = useHideBalances();
  const source = sourceOf(account);
  const sub = source?.kind === "sub-wallet";
  // A sub-wallet's balance as Home's accounts card shows it (read again after a failed read, last known kept), not as
  // the wallet's first list had it: that list isn't read again before a reload, so a first read that failed would
  // say "Unavailable" here for good. Otherwise (not in the store yet), the core's list: `unread` when this
  // sub-wallet's balances couldn't be read (and none was read before): unknown, not 0.
  const view = sub ? stored?.find((w) => w.index === source.subWallet) : undefined;
  const status = view ? accountStatus(view.index) : undefined;
  const unread = status ? status === "unavailable" : !!(account as Account & { unread?: boolean }).unread;
  const reading = status === "reading";
  const worth = view ? view.totalUsd : account.values.reduce((t, v) => t + v, 0);
  return (
    <div className={`acNode ${active ? "active" : ""}`}>
      <button className="acSelect" aria-current={active} onClick={select}>
        {/* The account's card colour, as on Home and the Accounts page (main berry, the others by their index). The card
            is decoration; the row's name still starts as it did with the old avatar (its letter, or the app's logo). */}
        <MiniCard
          color={cardColor(sub ? (source.subWallet ?? 0) + 1 : 0)}
          logo={sub && source.protocol && hasAppImage(source.protocol) ? <AppImage id={source.protocol} name={account.name} size={18} /> : undefined}
          letter={account.name[0]?.toUpperCase() ?? "A"}
        />
        <span className="srOnly">{sub && source.protocol && hasAppImage(source.protocol) ? account.name : account.name[0]}</span>
        <span className="dkAccText">
          <strong>{account.name}</strong>
          {/* A site's own account (made when a website connected) is marked as such, as on the Accounts page. On testnet
              few people use the relay, so an account isn't promised to be unlinkable: it has its own address. */}
          <small>{sub ? `${source?.protocol === "other" ? "Site account" : "Account"} · its own address` : source?.kind === "main" ? "Private balance" : "Demo account"}</small>
        </span>
        <span className="dkAccValue" title={unread ? "This account's balance couldn't be read just now; it is read again on the next refresh" : undefined}>
          {unread ? "Unavailable" : reading ? "Reading…" : mask(hidden, usd(worth))}
        </span>
        {active && <Check size={18} className="dkCheck" aria-label="Active" />}
      </button>
      <button className="acGear" aria-label={`Settings for ${account.name}`} title="Limits and settings" onClick={settings}>
        <Settings size={18} />
      </button>
    </div>
  );
}

/**
 * A sub-wallet from the local records that the accounts list doesn't hold yet (its balances are still being read, or
 * a restore's scan has just found it): listed at once with its last known balance, selectable once read.
 */
function PendingNode({ wallet }: { wallet: QuickWallet }) {
  const { hidden } = useHideBalances();
  const known = wallet.balancesAt !== undefined;
  const value = wallet.balances.reduce((t, b) => t + (b.usd ?? 0), 0);
  return (
    <div className="acNode pending" aria-busy="true">
      <button className="acSelect" disabled title="Its balance is still being read">
        <MiniCard
          color={cardColor(wallet.index + 1)}
          logo={wallet.protocol && hasAppImage(wallet.protocol) ? <AppImage id={wallet.protocol} name={wallet.label} size={18} /> : undefined}
          letter={wallet.label[0]?.toUpperCase() ?? "A"}
        />
        <span className="srOnly">{wallet.protocol && hasAppImage(wallet.protocol) ? wallet.label : wallet.label[0]}</span>
        <span className="dkAccText">
          <strong>{wallet.label}</strong>
          <small>
            {wallet.recovered && !wallet.protocol ? "Found again from your recovery phrase" : "Account"} · reading its balance…
          </small>
        </span>
        <span className="dkAccValue">{known ? mask(hidden, usd(value)) : "…"}</span>
      </button>
    </div>
  );
}

/** Accounts are made on the Accounts page (named, then funded there): Profile's tree links to it. */
function CreateAccountLink() {
  return (
    <button className="acNew" onClick={() => openAccounts({ create: {} })}>
      <Plus size={18} />
      Create account
    </button>
  );
}

function Profile({
  accounts,
  records,
  active,
  select,
  changed,
  refresh,
}: {
  accounts: Account[];
  /** The accounts (sub-wallets) in the local records (live), some perhaps not in `accounts` yet. */
  records: QuickWallet[];
  active: number;
  select: (i: number) => void;
  changed: () => void;
  refresh: number;
}) {
  const { hidden, toggle } = useHideBalances();
  const account = accounts[active]!;
  const main = accounts.find((a) => sourceOf(a)?.kind === "main") ?? accounts[0];
  const subs = accounts.filter((a) => a !== main);
  const listed = new Set(accounts.map((a) => sourceOf(a)?.address?.toLowerCase()).filter(Boolean));
  const pending = records.filter((w) => !listed.has(w.address.toLowerCase()));
  const [settingsFor, setSettingsFor] = useState<string | null>(null);
  const editing = accounts.find((a) => a.address === settingsFor);
  const { accounts: stored } = useAccountList();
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
            {main && <AccountNode account={main} active={main === account} select={() => select(accounts.indexOf(main))} settings={() => setSettingsFor(main.address)} stored={stored} />}
            <ul className="acBranch">
              {subs.map((a) => (
                <li key={a.address}>
                  <AccountNode account={a} active={a === account} select={() => select(accounts.indexOf(a))} settings={() => setSettingsFor(a.address)} stored={stored} />
                </li>
              ))}
              {pending.map((w) => (
                <li key={w.address}>
                  <PendingNode wallet={w} />
                </li>
              ))}
              <li>
                <CreateAccountLink />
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
        {/* Balanced, Maximum or Fast: a row that opens the three choices (NetworkPanel.tsx). */}
        <NetworkModeSetting />
      </section>
      {nymAvailable() && coreMode() === "live" && <NetworkPanel />}
      <AddressBookCard />
      <ConnectedSitesCard />
      <WalletConnectCard />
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
        {coreMode() === "live" && <OwnRpcSetting />}
      </section>
      {editing && <AccountSettingsDialog key={editing.address} account={editing} close={() => setSettingsFor(null)} changed={changed} />}
    </div>
  );
}

export default function Desktop({
  accounts,
  records = [],
  active,
  select,
  starred,
  toggleStar,
  open,
  changed,
  layout = "wide",
}: {
  accounts: Account[];
  /** Live: the sub-wallets in the local records, listed in Profile before their balances are read. */
  records?: QuickWallet[];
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
  // A payment link opened as a web address (https://<site domain>/#snap:pay?r=…) goes straight to paying it.
  const [payLink, setPayLink] = useState("");
  useEffect(() => {
    const take = () => {
      // A shared Predict.fun market (/#predict=<slug>) opens the app, which then shows that market.
      if (takeMarketFromLocation()) {
        clearBack();
        setLaunchApp("predictfun");
        setPage("Apps");
        return;
      }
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
  // Which tab the Shield page opens on: Home's Unshield opens it on Unshield.
  const [shieldTab, setShieldTab] = useState<"shield" | "unshield">("shield");
  const [refresh, setRefresh] = useState(0);
  // What the Accounts page was opened for (accountsNav.ts): an account, its prefilled "Add funds", "Create account".
  const [accountsReq, setAccountsReq] = useState<AccountsRequest | null>(null);
  const pageNow = useRef(page);
  pageNow.current = page;
  useEffect(
    () =>
      onOpenAccounts((req) => {
        setAccountsReq(req);
        setPage("Accounts");
        setTab((n) => n + 1);
        // Back (the gesture, and "Back to <app>") reopens the app that asked.
        const from = req.from;
        if (from)
          pushBack(() => {
            setLaunchApp(from.appId);
            setPage("Apps");
          });
        else {
          const was = pageNow.current;
          pushBack(() => setPage(was === "Accounts" ? "Home" : was));
        }
      }),
    [],
  );
  // "Top up your gas account" (an account that can't pay a network fee): Profile, at its gas card.
  useEffect(
    () =>
      onOpenGasAccount(() => {
        const was = pageNow.current;
        setPage("Profile");
        pushBack(() => setPage(was === "Profile" ? "Home" : was));
        setTimeout(() => document.getElementById("gas-account")?.scrollIntoView({ block: "start", behavior: "smooth" }), 50);
      }),
    [],
  );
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
    setAccountsReq(null);
    setTab((n) => n + 1);
  };
  const narrow = layout === "narrow";
  const launch = (id?: string) => {
    setLaunchApp(id);
    setPage("Apps");
    pushBack(() => {
      setLaunchApp(undefined);
      setPage("Home");
    });
  };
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
        <NymCard />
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
            open={(name) => {
              // Unshield is the Shield page on its other tab.
              if (name === "Unshield" || name === "Shield") setShieldTab(name === "Unshield" ? "unshield" : "shield");
              if (name === "Unshield") openFull("Shield");
              else if (fullPages.includes(name)) openFull(name as FullPage);
              else open(name);
            }}
            refresh={refresh}
            compact={narrow && !isExtension()}
            collapsible={narrow && isExtension()}
            changed={reload}
            launch={launch}
            openApps={() => launch()}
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
          {page === "Receive" && (
            <ReceivePage back={() => goBack() || go("Home")} shield={() => {
                setShieldTab("shield");
                openFull("Shield");
              }}
              changed={reload}
            />
          )}
          {page === "Shield" && <ShieldPage key={shieldTab} initial={shieldTab} back={() => goBack() || go("Home")} changed={reload} />}
          {page === "Pay" && payLink && <PayPage key={payLink} link={payLink} back={() => goBack() || go("Home")} paid={reload} />}
        </Suspense>
        {page === "Apps" && (
          <section className="dkCard dkApps">
            <Suspense fallback={null}>
              <Workspace key={`${launchApp ?? "gallery"}-${tab}`} launch={launchApp} changed={reload} />
            </Suspense>
          </section>
        )}
        {page === "Accounts" && (
          <AccountsPage
            key={tab}
            request={accountsReq}
            changed={reload}
            refresh={refresh}
            back={accountsReq?.from ? () => void goBack() : undefined}
          />
        )}
        {page === "Activity" && (
          <div className="dkPage">
            <h1 className="dkTitle">Activity</h1>
            <section className="dkCard">
              <ActivityList refresh={refresh} />
            </section>
          </div>
        )}
        {page === "Profile" && <Profile accounts={accounts} records={records} active={active} select={select} changed={reload} refresh={refresh} />}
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
