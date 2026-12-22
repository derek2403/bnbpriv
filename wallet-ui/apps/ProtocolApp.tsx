"use client";
// A shielded app: a public protocol on BNB Chain, reached through a fresh sub-wallet that the relay funds, so
// nothing on-chain links it back to the main account. Pick or create the app's sub-wallet, fund it, open the app.
// Protocols wrapped inside SNAP! (snap.protocols) get their own tab too: the protocol's panel
// (apps/protocols/<Name>Panel.tsx) acts for the selected sub-wallet right here, above the fund and return controls.
//
// Opening an app: with a sub-wallet for it, straight in. Without one, a choice: use it privately (a new sub-wallet
// just for it, which can then be funded) or with the main account, in public. The choice is remembered per app on
// this device and can be switched from the bar at the top.
import { Component, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type LazyExoticComponent, type ReactNode } from "react";
import {
  AppWindow,
  ArrowRight,
  Check,
  CircleAlert,
  Clock,
  Copy,
  ExternalLink,
  Eye,
  Fuel,
  Globe,
  Info,
  LoaderCircle,
  Plus,
  ShieldCheck,
  Shuffle,
  Undo2,
  Wallet,
} from "lucide-react";
import {
  ASSETS,
  RELAY_ASSETS,
  formatAmount,
  parseAmount,
  type AssetSymbol,
  type Balance,
  type Progress,
  type Protocol,
  type ProtocolKey,
  type ProtocolMeta,
  type RelayStatus,
  type RelayTicket,
  type Step,
  type SubWallet,
} from "@snap/utils/mock";

import { isCancel } from "../ConfirmSheet";
import Dropdown from "../Dropdown";
import { usd } from "../data";
import { mask, useHideBalances } from "../privacy";
import { checkIncoming, checkOutgoing, recordSpend } from "../limits";
import LoadingNote from "../LoadingNote";
import { reloadToReconnect } from "../nym/tunnel";
import SmallCrowdStep, { ON_TESTNET } from "../SmallCrowd";
import { cachedBalances, coreMode, getSnap } from "../snap";
import { fundIntent, receiveText, relayAmount, relayEta, relayQuote, returnIntent } from "../subWalletIntents";
import { mainnetOnly, type AppViewProps } from "./catalog";
import { agoText, prefetchApp, quickList, type QuickWallet } from "./fastOpen";
import { pollEvery, startPoll } from "./pacing";
import { Freshness, Loading, MAIN_ACCOUNT, type PanelProps } from "./protocols/shared";
import { errorText } from "../errors";

/** The token shown first, and the default to fund with; any token with a relay can be moved (RELAY_ASSETS). */
const ASSET: AssetSymbol = "USDC";
/** Tokens that can move privately to and from a sub-wallet, USDC first. */
const MOVABLE: AssetSymbol[] = [ASSET, ...RELAY_ASSETS.filter((a) => a !== ASSET)];
/** Each app's sub-wallets as last loaded in this tab, so reopening an app shows them at once while they refresh. */
const listCache = new Map<string, QuickWallet[]>();
/** A sub-wallet's balances read this recently (in this tab) are not read again just because it was selected. */
const FRESH_MS = 20_000;
const PROTOCOLS: Protocol[] = ["pancakeswap", "aster", "venus", "predictfun", "flap", "fourmeme"];

/** Each integrated protocol's panel, loaded only when its tab opens. */
const PANELS: Record<ProtocolKey, LazyExoticComponent<ComponentType<PanelProps>>> = {
  pancakeswap: lazy(() => import("./protocols/PancakeSwapPanel")),
  aster: lazy(() => import("./protocols/AsterPanel")),
  venus: lazy(() => import("./protocols/VenusPanel")),
  predictfun: lazy(() => import("./protocols/PredictFunPanel")),
  flap: lazy(() => import("./protocols/FlapPanel")),
};

/** Keeps a panel's failure inside its tab: the fund and return controls stay usable. */
class PanelBoundary extends Component<{ children: ReactNode; name: string }, { error: string | null }> {
  override state = { error: null as string | null };
  static getDerivedStateFromError(e: unknown) {
    return { error: errorText(e, "Something went wrong") };
  }
  override render() {
    if (this.state.error)
      return (
        <div className="prError" role="alert">
          <CircleAlert size={15} /> {this.props.name} couldn&apos;t load here ({this.state.error}). Your funds are where they were.
        </div>
      );
    return this.props.children;
  }
}
/** After an action in a platform: Home's platform positions read again instead of showing the kept read. */
const platformsChanged = () => void getSnap().then((s) => s.portfolio.refreshPlatforms?.(), () => undefined);
const protocolOf = (id: string): Protocol => (PROTOCOLS.includes(id as Protocol) ? (id as Protocol) : "other");

const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;
const plain = (e: unknown) => errorText(e);
/** Said calmly when the user cancels the confirmation sheet. */
const CANCELLED = "Cancelled. Nothing was sent.";

/** The steps a relay transfer passes through, in order. */
const STAGES: { state: RelayStatus["state"]; label: string }[] = [
  { state: "depositing", label: "Deposit" },
  { state: "waiting-bucket", label: "Batch" },
  { state: "waiting-delay", label: "Delay" },
  { state: "withdrawing", label: "Withdraw" },
  { state: "unwrapping", label: "Release" },
  { state: "done", label: "Done" },
];

const ACTION_STEPS: { step: Step; label: string }[] = [
  { step: "encrypting", label: "Hide" },
  { step: "signing", label: "Sign" },
  { step: "sending", label: "Send" },
  { step: "confirming", label: "Confirm" },
];

/** How the user chose to use an app: through its own sub-wallet, or from the main account in public. */
type AppMode = "private" | "main";
/** Remembered per wallet and app on this device (cleared with the wallet's other local data: snap.ts forgetLocalData). */
const modeKey = (main: string, app: string) => `snap-account-app-mode:${main.toLowerCase()}:${app}`;
function savedMode(main: string, app: string): AppMode | null {
  try {
    const v = localStorage.getItem(modeKey(main, app));
    return v === "main" || v === "private" ? v : null;
  } catch {
    return null;
  }
}
function saveMode(main: string, app: string, mode: AppMode) {
  try {
    localStorage.setItem(modeKey(main, app), mode);
  } catch {}
}

/** The main account as a panel's "wallet": its address, public balances and BNB (in wei, as SubWallet.gas). */
async function mainAsWallet(): Promise<SubWallet> {
  const snap = await getSnap();
  const balances = await snap.balances.public().catch(() => []);
  const bnb = balances.find((b) => b.asset === "BNB")?.amount ?? 0n;
  return {
    index: MAIN_ACCOUNT,
    address: snap.keys.address(),
    label: "Main account (public)",
    createdAt: 0,
    balances: balances.filter((b) => b.asset !== "BNB"),
    gas: bnb * 10n ** BigInt(18 - ASSETS.BNB.decimals),
  };
}

type Action =
  | { kind: "create" }
  | { kind: "adopt"; index: number }
  | { kind: "fund"; progress?: Progress }
  | { kind: "return"; index: number; progress?: Progress };

/** A transfer that has finished, either way. */
const final = (s: RelayStatus | undefined) => s?.state === "done" || s?.state === "failed";
/** After this long, a testnet transfer is slower than usual and says so. */
const LATE_MS = 12 * 60_000;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/**
 * A sub-wallet restored from the recovery phrase (live/recover.ts): found on-chain, but its name and app weren't in
 * the backup, so it comes back as "Sub-wallet N" with no app (SubWallet.recovered; restores from before that flag
 * only have the name). Offered to an app that has none of its own.
 */
const untagged = (w: SubWallet) => (!w.protocol || w.protocol === "other") && (!!w.recovered || /^Sub-wallet \d+$/.test(w.label));
/** Restored sub-wallets offered at once on the opening choice (each needs a balance read). */
const MAX_SPARE = 3;

/** Where a transfer stands, in plain words. */
function describe(status: RelayStatus | undefined, ticket: RelayTicket, walletLabel: string) {
  const toSub = ticket.direction === "to-sub-wallet";
  switch (status?.state) {
    case undefined:
      return "Checking…";
    case "depositing":
      return "Depositing your hidden amount into the relay";
    case "waiting-bucket":
      if (status.crowd && status.crowd.have < status.crowd.need) return "The batch is full, with few people in it";
      // On testnet the SNAP! server fills a quiet batch with cover deposits about a minute after the last deposit.
      return ON_TESTNET
        ? "Waiting for the batch to fill. On testnet SNAP! adds cover deposits about a minute after it goes quiet"
        : "Waiting for the batch to fill with other people's deposits";
    case "waiting-delay": {
      const left = status.readyAt ? Math.max(0, Math.round((status.readyAt - Date.now()) / 1000)) : undefined;
      return `Random delay before withdrawing${left !== undefined ? ` (about ${left} s left)` : ""}`;
    }
    case "withdrawing":
      return toSub ? `Withdrawing to ${walletLabel}` : "Withdrawing to your private balance";
    case "unwrapping":
      return "Releasing the tokens after decryption";
    case "done":
      return toSub ? `Arrived in ${walletLabel}` : "Back in your private balance";
    case "failed":
      return status.detail ?? "This transfer failed. Your funds stay where they were.";
  }
}

/** How long a transfer has run and how long it usually takes, so a wait never looks endless. */
function TransferTime({ ticket, status }: { ticket: RelayTicket; status: RelayStatus | undefined }) {
  if (!status || final(status)) return null;
  const late = Date.now() - ticket.createdAt > LATE_MS;
  return (
    <p className="prEta">
      <Clock size={12} aria-hidden />
      <span>
        Started {agoText(ticket.createdAt) || "just now"}.{" "}
        {ON_TESTNET
          ? late
            ? "Taking longer than usual. Keep SNAP! open: it finishes the transfer."
            : `Usually takes ${relayEta()}. Keep SNAP! open until it arrives.`
          : "Keep SNAP! open until it arrives."}
      </span>
    </p>
  );
}

function ActionSteps({ progress }: { progress?: Progress }) {
  const at = progress ? ACTION_STEPS.findIndex((s) => s.step === progress.step) : 0;
  const current = at < 0 ? ACTION_STEPS.length : at;
  return (
    <div className="prSteps" role="status" aria-live="polite">
      <ol>
        {ACTION_STEPS.map((s, i) => (
          <li key={s.step} className={i < current ? "done" : i === current ? "now" : ""}>
            <i>{i < current ? <Check size={11} strokeWidth={3} /> : i === current ? <LoaderCircle size={11} className="prSpin" /> : null}</i>
            {s.label}
          </li>
        ))}
      </ol>
      {progress?.detail && <small>{progress.detail}</small>}
    </div>
  );
}

export default function ProtocolApp({ app, changed }: AppViewProps) {
  const { hidden } = useHideBalances();
  const protocol = protocolOf(app.id);
  // An integration inside SNAP!: its metadata (tab label, summary, notes), or null for a link-out app.
  const [meta, setMeta] = useState<ProtocolMeta | null>(null);
  const [tab, setTab] = useState<"use" | "funds">("use");
  useEffect(() => {
    let live = true;
    setMeta(null);
    setTab("use");
    void getSnap().then((snap) => {
      if (live && snap.protocols?.has(app.id)) setMeta(snap.protocols.get(app.id).meta);
    });
    return () => {
      live = false;
    };
  }, [app.id]);
  const inApp = meta !== null;
  // An app that works only on mainnet: reached only to empty sub-wallets made for it earlier, so nothing here creates
  // or funds one (Workspace shows its own page first).
  const retired = mainnetOnly(app);

  // Live: from the local records at once (no chain read), each with its last known balances; the selected one's
  // balances then refresh in one request (fastOpen.ts quickList). Demo mode: subWallets.list() as before.
  const [wallets, setWallets] = useState<QuickWallet[] | null>(null);
  // The selected sub-wallet's balance refresh: which one, and whether it is running or failed.
  const [balanceRead, setBalanceRead] = useState<{ index: number; state: "running" | "failed" } | null>(null);
  /** When each sub-wallet's balances were read in this tab, and the reads running now. */
  const readAt = useRef(new Map<number, number>());
  const reading = useRef(new Map<number, Promise<void>>());
  // Whether the list came from the records (live): then balances never read on this device are unknown, not zero.
  const [fromRecords, setFromRecords] = useState(false);
  // The main account's private balances (null until read) and prices, for the token being funded.
  const [privateBalances, setPrivateBalances] = useState<Balance[] | null>(null);
  const [prices, setPrices] = useState<Record<string, number>>({});
  /** The token to fund the sub-wallet with. */
  const [fundAsset, setFundAsset] = useState<AssetSymbol>(ASSET);
  const [tickets, setTickets] = useState<RelayTicket[]>([]);
  const [statuses, setStatuses] = useState<Record<string, RelayStatus>>({});
  const [selected, setSelected] = useState<number | null>(null);
  const [amount, setAmount] = useState("");
  const [action, setAction] = useState<Action | null>(null);
  const [error, setError] = useState<{ where: "list" | "fund"; text: string } | null>(null);
  const [notice, setNotice] = useState("");
  // Where the user last cancelled a confirmation sheet, to say so calmly next to that button.
  const [cancelled, setCancelled] = useState<"fund" | "list" | null>(null);
  const [copied, setCopied] = useState(false);
  // The remembered choice for this app (null: not chosen yet), the choice card when it shows, and the main account
  // as the panel's wallet in main-account mode.
  const [mode, setMode] = useState<AppMode | null>(null);
  const [modeLoaded, setModeLoaded] = useState(false);
  const [choosing, setChoosing] = useState<null | "switch">(null);
  const [mainWallet, setMainWallet] = useState<SubWallet | null>(null);
  const [mainAddress, setMainAddress] = useState("");
  // A sub-wallet just made from the choice card: the use tab offers to fund it.
  const [fundPrompt, setFundPrompt] = useState<number | null>(null);
  // Restored sub-wallets with no app yet ("Sub-wallet N"), offered when this app has none of its own.
  const [spare, setSpare] = useState<QuickWallet[]>([]);
  // How many times money has landed in each sub-wallet on this screen: the panel re-reads when it changes.
  const [arrivals, setArrivals] = useState<Record<number, number>>({});
  /** When the panel shown now was mounted: a transfer started after that may be the panel's own top-up. */
  const panelBorn = useRef(Date.now());
  /** Transfers started from this screen (fund, return): their arrival may re-read the panel. */
  const ownTickets = useRef(new Set<string>());
  /** The banner a transfer set ("Sent into the relay…") and what replaces it when that transfer is done. */
  const noticeFor = useRef<{ id: string; done: string } | null>(null);
  /** Held testnet transfers already told to continue with a small crowd. */
  const accepted = useRef(new Set<string>());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const changedRef = useRef(changed);
  changedRef.current = changed;

  const mine = useCallback(
    (w: SubWallet) =>
      (protocol !== "other" && w.protocol === protocol) || w.label.toLowerCase().includes(app.name.toLowerCase()),
    [protocol, app.name],
  );

  /**
   * Live: one sub-wallet's USDC, other tokens and BNB in one request naming only it (quickList.balancesOf), merged
   * into the list and saved for the next open. `force` reads again even if it was read moments ago.
   */
  const refreshBalances = useCallback(
    async (index: number, force = false) => {
      const quick = await quickList();
      if (!quick || index < 0) return;
      const running = reading.current.get(index);
      if (running && !force) return running;
      if (!force && Date.now() - (readAt.current.get(index) ?? 0) < FRESH_MS) return;
      const job = (async () => {
        if (running) await running.catch(() => undefined);
        setBalanceRead({ index, state: "running" });
        try {
          const b = await quick.balancesOf(index);
          readAt.current.set(index, b.at);
          const merge = (ws: QuickWallet[] | null) =>
            ws ? ws.map((w) => (w.index === b.index ? { ...w, balances: b.balances, gas: b.gas, balancesAt: b.at } : w)) : ws;
          setWallets(merge);
          const kept = listCache.get(app.id);
          if (kept) listCache.set(app.id, merge(kept)!);
          setBalanceRead((r) => (r?.index === index ? null : r));
        } catch {
          setBalanceRead((r) => (r?.index === index ? { index, state: "failed" } : r));
        }
      })();
      reading.current.set(index, job);
      void job.finally(() => {
        if (reading.current.get(index) === job) reading.current.delete(index);
      });
      return job;
    },
    [app.id],
  );
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const modeRef = useRef(mode);
  modeRef.current = mode;

  /** Reloads this app's sub-wallets, the private balances and the relay transfers that touch them. */
  const load = useCallback(async () => {
    try {
      const snap = await getSnap();
      // The sub-wallets first: the in-app tab needs only them. The private balance (a slow decrypt through the
      // mixnet), prices and relay transfers follow without holding the screen up.
      const rest = Promise.all([snap.balances.private(), snap.balances.prices(), snap.subWallets.transfers()]);
      // Live: this app's sub-wallets from the local records (no chain read), so the panel mounts at once and its
      // state() read starts now; only the selected one's balances are read, in one request, behind it.
      const quick = await quickList();
      const every = quick ? null : await snap.subWallets.list();
      const list: QuickWallet[] = quick ? await quick.subWalletsFor({ protocol, name: app.name }) : every!.filter(mine);
      // None for this app: the restored ones with no app yet can be taken for it (records only, no chain read).
      if (list.length === 0) {
        // Live: the flagged ones (quick.recovered) and those only named so, from the records.
        const flagged = (quick as { recovered?: () => Promise<QuickWallet[]> } | null)?.recovered;
        const all: QuickWallet[] = quick
          ? [...(flagged ? await flagged().catch(() => []) : []), ...(await quick.subWalletsFor({ name: "Sub-wallet" }))].filter(
              (w, i, ws) => ws.findIndex((x) => x.index === w.index) === i,
            )
          : every!;
        const found = all.filter(untagged).sort((a, b) => a.index - b.index).slice(0, MAX_SPARE);
        setSpare((was) => found.map((w) => {
          const k = was.find((x) => x.index === w.index);
          return k && (k.balancesAt ?? 0) > (w.balancesAt ?? 0) ? { ...w, balances: k.balances, gas: k.gas, balancesAt: k.balancesAt } : w;
        }));
      } else setSpare([]);
      const indexes = new Set(list.map((w) => w.index));
      // Balances already read in this tab are newer than (or the same as) what the records list carries.
      const known = new Map((listCache.get(app.id) ?? []).map((w) => [w.index, w]));
      const shown = list.map((w) => {
        const k = known.get(w.index);
        return k && (k.balancesAt ?? 0) > (w.balancesAt ?? 0) ? { ...w, balances: k.balances, gas: k.gas, balancesAt: k.balancesAt } : w;
      });
      listCache.set(app.id, shown);
      setFromRecords(!!quick);
      setWallets(shown);
      const pick = selectedRef.current !== null && indexes.has(selectedRef.current) ? selectedRef.current : (list[0]?.index ?? null);
      setSelected(pick);
      if (quick && pick !== null && modeRef.current !== "main") void refreshBalances(pick, true);
      // A failure here (often the slow decrypt) leaves the screen usable; the next reload tries again.
      const extra = await rest.catch(() => null);
      if (!extra) return;
      const [balances, prices, transfers] = extra;
      setPrivateBalances(balances);
      setPrices(prices);
      setTickets(transfers.filter((t) => t.subWallet !== undefined && indexes.has(t.subWallet)));
    } catch (e) {
      setError({ where: "list", text: plain(e) });
    }
  }, [mine, app.id, protocol, app.name, refreshBalances]);

  // Another sub-wallet selected: its balances refresh (unless read moments ago).
  useEffect(() => {
    if (selected !== null && mode !== "main") void refreshBalances(selected);
  }, [selected, mode, refreshBalances]);

  // The app's code and its saved reads start loading now if the gallery hasn't already (fastOpen.ts).
  useEffect(() => {
    prefetchApp(app.id);
  }, [app.id]);

  // The choice remembered for this app.
  useEffect(() => {
    let live = true;
    setModeLoaded(false);
    setChoosing(null);
    setFundPrompt(null);
    setMainWallet(null);
    void getSnap().then((snap) => {
      if (!live) return;
      const main = snap.keys.address();
      setMainAddress(main);
      setMode(savedMode(main, app.id));
      setModeLoaded(true);
    });
    return () => {
      live = false;
    };
  }, [app.id]);

  const loadMain = useCallback(async () => {
    try {
      setMainWallet(await mainAsWallet());
    } catch (e) {
      setError({ where: "list", text: plain(e) });
    }
  }, []);
  useEffect(() => {
    if (mode === "main") void loadMain();
  }, [mode, loadMain]);

  // A new app starts clean (from its sub-wallets as last loaded in this tab, if any, while they refresh).
  useEffect(() => {
    const cached = listCache.get(app.id) ?? null;
    setWallets(cached);
    const home = cachedBalances({ kind: "main" } as Parameters<typeof cachedBalances>[0]);
    if (home) setPrivateBalances(home);
    setTickets([]);
    setStatuses({});
    statusesRef.current = {};
    setBalanceRead(null);
    setSelected(cached?.[0]?.index ?? null);
    setAmount("");
    setError(null);
    setNotice("");
    setCancelled(null);
    setSpare([]);
    setArrivals({});
    noticeFor.current = null;
    void load();
  }, [app.id, load]);

  // A new panel instance (another app or sub-wallet, or a re-read after money landed) starts now.
  useEffect(() => {
    panelBorn.current = Date.now();
  }, [app.id, selected, arrivals]);

  const walletsRef = useRef(wallets);
  walletsRef.current = wallets;
  /** What sub-wallet `index` holds of `asset` as shown now (null: not in the list). */
  const heldNow = (index: number, asset: AssetSymbol) => {
    const w = walletsRef.current?.find((x) => x.index === index);
    return w ? (w.balances.find((b) => b.asset === asset)?.amount ?? 0n) : null;
  };

  /**
   * Money landed in (or left) a sub-wallet: read its balances again until the payout shows (an RPC node can lag
   * the unwrap by a few seconds), so the bar at the top and the list agree, then let the panel read again. The
   * panel is re-mounted only for a transfer it can't be waiting on itself (one from this screen or from before it
   * opened), so a top-up the panel is running isn't cut off.
   */
  const settle = useCallback(
    async (t: RelayTicket, before: bigint | null) => {
      const index = t.subWallet;
      if (index === undefined) return;
      const quick = await quickList();
      // Demo mode: load() has already read the list again, balances included.
      if (quick && t.direction === "to-sub-wallet") {
        for (const wait of [0, 3_000, 8_000, 15_000, 30_000]) {
          if (wait) await sleep(wait);
          if (!mounted.current) return;
          await refreshBalances(index, true);
          const now = heldNow(index, t.asset);
          if (now === null || before === null || now > before) break;
        }
        // The gas allowance comes in its own transaction just after the payout: one more read if it isn't there yet.
        const w = walletsRef.current?.find((x) => x.index === index);
        if (w && w.gas === 0n)
          void sleep(20_000).then(() => {
            if (mounted.current) void refreshBalances(index, true);
          });
      } else if (quick) await refreshBalances(index, true);
      if (!mounted.current) return;
      if (ownTickets.current.has(t.id) || t.createdAt < panelBorn.current) setArrivals((a) => ({ ...a, [index]: (a[index] ?? 0) + 1 }));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [refreshBalances],
  );
  const settleRef = useRef(settle);
  settleRef.current = settle;
  const loadRef = useRef(load);
  loadRef.current = load;

  // Follow every unfinished relay transfer every 8 s (a batch fills and waits minutes; each status is several reads
  // through the mixnet), one round at a time and only while visible. When one finishes, balances have moved: reload.
  const active = tickets.filter((t) => !["done", "failed"].includes(statuses[t.id]?.state ?? "")).map((t) => t.id);
  const activeKey = active.join(",");
  const ticketsRef = useRef(tickets);
  ticketsRef.current = tickets;
  const statusesRef = useRef(statuses);
  useEffect(() => {
    if (!activeKey) return;
    const ids = activeKey.split(",");
    let stopped = false;
    const poll = async () => {
      const snap = await getSnap();
      const pending = ticketsRef.current.filter((t) => ids.includes(t.id));
      const results = await Promise.all(pending.map((t) => snap.subWallets.relayStatus(t).catch(() => undefined)));
      if (stopped) return;
      const prev = statusesRef.current;
      const next = { ...prev };
      const landed: { t: RelayTicket; before: bigint | null }[] = [];
      pending.forEach((t, i) => {
        const r = results[i];
        if (!r) return;
        // Seen on its way here and now done (one already done when first read changes nothing: the list was just read).
        if (r.state === "done" && prev[t.id] && prev[t.id]!.state !== "done") {
          // What the sub-wallet showed before the payout, to know when a read sees it.
          landed.push({ t, before: t.subWallet === undefined ? null : heldNow(t.subWallet, t.asset) });
          // The banner this transfer set ("Sent into the relay…") gives way to its outcome.
          if (noticeFor.current?.id === t.id) {
            setNotice(noticeFor.current.done);
            noticeFor.current = null;
          }
        }
        if (r.state === "failed" && noticeFor.current?.id === t.id) {
          setNotice("");
          noticeFor.current = null;
        }
        // Testnet: few people use the relay, so a full batch with a small crowd would wait forever. Continue at once
        // (the live core is set to need one person there, so this is only a fallback), as SmallCrowdStep says.
        if (ON_TESTNET && r.crowd && r.crowd.have < r.crowd.need && !accepted.current.has(t.id)) {
          accepted.current.add(t.id);
          void snap.subWallets.acceptSmallCrowd?.(t).catch(() => accepted.current.delete(t.id));
        }
        next[t.id] = r;
      });
      statusesRef.current = next;
      setStatuses(next);
      if (landed.length > 0) {
        // Not tied to this effect: the statuses just set end it (the finished transfer leaves the active list), and
        // the refresh must still run. Give the core a moment to credit the balance, then refresh this screen, the
        // sub-wallet and the wallet.
        void (async () => {
          await sleep(400);
          if (!mounted.current) return;
          await loadRef.current();
          changedRef.current();
          for (const { t, before } of landed) void settleRef.current(t, before);
        })();
      }
    };
    const stop = startPoll(poll, pollEvery(8_000));
    return () => {
      stopped = true;
      stop();
    };
    // Everything else it uses is read through refs, so a re-render doesn't restart the 2 s cycle.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeKey]);

  const current = wallets?.find((w) => w.index === selected);
  const usdcOf = (w: SubWallet) => w.balances.find((b) => b.asset === ASSET)?.amount ?? 0n;
  /** USDC with 2 decimals; other tokens (worth more per unit) with up to 6. */
  const amountText = (amount: bigint, symbol: string) => formatAmount(amount, ASSETS[symbol]?.decimals ?? 6, symbol === ASSET ? 2 : 6);
  const money = (amount: bigint, symbol: string = ASSET) => mask(hidden, `${amountText(amount, symbol)} ${symbol}`);
  /** The tokens other than USDC a sub-wallet holds that can go back through a relay. */
  const otherHeld = (w: SubWallet) => w.balances.filter((b) => b.asset !== ASSET && b.amount > 0n && MOVABLE.includes(b.asset));
  /** Every token a sub-wallet holds that can go back through a relay, USDC first. */
  const returnable = (w: SubWallet) => [...(usdcOf(w) > 0n ? [{ asset: ASSET, amount: usdcOf(w) }] : []), ...otherHeld(w)];
  const privateOf = (asset: AssetSymbol) => (privateBalances ? (privateBalances.find((b) => b.asset === asset)?.amount ?? 0n) : null);
  const privateFund = privateOf(fundAsset);
  const priceOf = (asset: AssetSymbol) => prices[asset] ?? (asset === ASSET ? 1 : 0);
  /** Never read on this device yet (live): shown as "…", not as 0. */
  const unknown = (w: QuickWallet) => fromRecords && w.balancesAt === undefined;
  const walletMoney = (w: QuickWallet) => (unknown(w) ? "… USDC" : money(usdcOf(w)));
  const walletGas = (w: QuickWallet) => (unknown(w) ? "… BNB" : mask(hidden, `${formatAmount(w.gas, 18, 4)} BNB`));
  // The selected sub-wallet's balances are the saved copy while its read runs or after it failed.
  const currentRead = current && balanceRead?.index === current.index ? balanceRead.state : null;
  const labelOf = (index?: number) => wallets?.find((w) => w.index === index)?.label ?? "the sub-wallet";

  const options = useMemo(
    () =>
      (wallets ?? []).map((w) => ({
        value: String(w.index),
        label: w.label,
        hint: fromRecords && w.balancesAt === undefined ? "… USDC" : mask(hidden, `${formatAmount(w.balances.find((b) => b.asset === ASSET)?.amount ?? 0n, 6, 2)} USDC`),
      })),
    [wallets, hidden, fromRecords],
  );

  async function create(): Promise<SubWallet | null> {
    setAction({ kind: "create" });
    setError(null);
    try {
      const snap = await getSnap();
      const count = (wallets?.length ?? 0) + 1;
      const w = await snap.subWallets.create(`${app.name} ${count}`, protocol);
      await load();
      setSelected(w.index);
      setNotice(`Created ${w.label}. Nothing is on-chain until you fund it.`);
      changedRef.current();
      return w;
    } catch (e) {
      setError({ where: "list", text: plain(e) });
      return null;
    } finally {
      setAction(null);
    }
  }

  /** "Use privately": the app's sub-wallet (a new one if it has none, then the offer to fund it). */
  async function choosePrivate() {
    if (mainAddress) saveMode(mainAddress, app.id, "private");
    setMode("private");
    setChoosing(null);
    setTab("use");
    if (!wallets?.length) {
      const w = await create();
      // An app that hands out its own test funds (Aster) leads with that, not with funding through the relay.
      if (w && !app.ownTestFunds) setFundPrompt(w.index);
    }
  }
  /**
   * "Use Sub-wallet N for <App>": a restored sub-wallet with no app becomes this app's (subWallets.setApp) and is
   * renamed "<App> N", as one made here would be (link-out apps find theirs by name). Local only, then used privately.
   */
  async function adopt(w: QuickWallet) {
    setAction({ kind: "adopt", index: w.index });
    setError(null);
    try {
      const snap = await getSnap();
      const label = `${app.name} ${(wallets?.length ?? 0) + 1}`;
      await snap.subWallets.setApp(w.index, protocol === "other" ? null : protocol);
      await snap.subWallets.rename(w.index, label);
      if (mainAddress) saveMode(mainAddress, app.id, "private");
      setMode("private");
      setChoosing(null);
      setTab("use");
      // Its balances as read for the offer carry over, so the bar shows them at once.
      listCache.set(app.id, [...(listCache.get(app.id) ?? []), { ...w, label, protocol: protocol === "other" ? undefined : protocol, recovered: undefined }]);
      selectedRef.current = w.index;
      setSelected(w.index);
      await load();
      setNotice(`${w.label} is now ${label}, ready for ${app.name}.`);
      changedRef.current();
    } catch (e) {
      setError({ where: "list", text: plain(e) });
    } finally {
      setAction(null);
    }
  }

  // Restored sub-wallets offered to this app: each one's balances, read once (one request each, naming only it).
  const spareKey = spare.filter((w) => w.balancesAt === undefined).map((w) => w.index).join(",");
  const noneHere = wallets !== null && wallets.length === 0;
  useEffect(() => {
    if (!spareKey || !noneHere) return;
    let live = true;
    void (async () => {
      const quick = await quickList();
      if (!quick) return;
      for (const index of spareKey.split(",").map(Number)) {
        const b = await quick.balancesOf(index).catch(() => null);
        if (!live) return;
        if (b) setSpare((ws) => ws.map((w) => (w.index === index ? { ...w, balances: b.balances, gas: b.gas, balancesAt: b.at } : w)));
      }
    })();
    return () => {
      live = false;
    };
  }, [spareKey, noneHere]);

  /** "Use with my main account": the panels act from the main address, in public. */
  function chooseMain() {
    if (mainAddress) saveMode(mainAddress, app.id, "main");
    setMode("main");
    setChoosing(null);
    setFundPrompt(null);
    setTab("use");
  }

  async function fund() {
    if (!current) return;
    setError(null);
    setNotice("");
    setCancelled(null);
    let value: bigint;
    try {
      value = parseAmount(amount);
      if (value <= 0n) throw new Error("Enter an amount above zero");
      if (privateFund !== null && value > privateFund) throw new Error(`That's more ${fundAsset} than your private balance holds`);
    } catch (e) {
      setError({ where: "fund", text: plain(e) });
      return;
    }
    setAction({ kind: "fund" });
    const asset = fundAsset;
    try {
      const snap = await getSnap();
      // In dollars at today's price (USDC: the amount). Limits from Profile: the main account's, then the sub-wallet's.
      // No price yet (prices still loading): NaN, so a set limit refuses rather than counting it as $0.
      const price = asset === ASSET ? 1 : prices[asset];
      const dollars = price && price > 0 ? (Number(value) / 10 ** (ASSETS[asset]?.decimals ?? 6)) * price : NaN;
      const held = current.balances.reduce((t, b) => t + (b.usd ?? 0), 0);
      checkOutgoing(snap.keys.address(), dollars);
      checkIncoming(current.address, dollars, held);
      // Its BNB only when read: an unread sub-wallet's 0 isn't known to be new.
      const target = { ...current, gas: unknown(current) ? undefined : current.gas };
      const ticket = await snap.subWallets.fund(current.index, asset, value, {
        onProgress: (progress) => setAction({ kind: "fund", progress }),
        intent: fundIntent(target, formatAmount(value, ASSETS[asset]?.decimals ?? 6), asset),
      });
      recordSpend(snap.keys.address(), dollars);
      recordSpend(current.address, dollars);
      ownTickets.current.add(ticket.id);
      setTickets((t) => [ticket, ...t.filter((x) => x.id !== ticket.id)]);
      setAmount("");
      setFundPrompt(null);
      const gets = `${relayAmount(relayQuote(asset, value).receive, asset)} ${asset}`;
      setNotice(`Sent into the relay. ${current.label} receives ${gets}${ON_TESTNET ? `, usually in ${relayEta()}` : " once the batch clears"}.`);
      noticeFor.current = { id: ticket.id, done: `Arrived: ${current.label} received ${gets}.` };
      changedRef.current();
      await load();
    } catch (e) {
      // Cancelled in the confirmation sheet: nothing went out, and the amount stays filled in to try again.
      if (isCancel(e)) setCancelled("fund");
      else setError({ where: "fund", text: plain(e) });
    } finally {
      setAction(null);
    }
  }

  async function giveBack(w: SubWallet, asset: AssetSymbol = ASSET) {
    setError(null);
    setNotice("");
    setCancelled(null);
    setAction({ kind: "return", index: w.index });
    try {
      const snap = await getSnap();
      const held = w.balances.find((b) => b.asset === asset)?.amount ?? 0n;
      const ticket = await snap.subWallets.returnFunds(w.index, asset, {
        onProgress: (progress) => setAction({ kind: "return", index: w.index, progress }),
        intent: returnIntent(w, held > 0n ? formatAmount(held, ASSETS[asset]?.decimals ?? 6) : null, asset),
      });
      ownTickets.current.add(ticket.id);
      setTickets((t) => [ticket, ...t.filter((x) => x.id !== ticket.id)]);
      setNotice(`Returning ${w.label}'s ${asset} to your private balance through the relay${ON_TESTNET ? `, usually in ${relayEta()}` : ""}.`);
      noticeFor.current = { id: ticket.id, done: `${w.label}'s ${asset} is back in your private balance.` };
      changedRef.current();
      await load();
      void refreshBalances(w.index, true);
    } catch (e) {
      if (isCancel(e)) setCancelled("list");
      else setError({ where: "list", text: plain(e) });
    } finally {
      setAction(null);
    }
  }

  async function copy() {
    if (!current) return;
    try {
      await navigator.clipboard.writeText(current.address);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setError({ where: "list", text: "Couldn't copy. Select the address and copy it by hand." });
    }
  }

  const busy = action !== null;
  // Which token to fund with: any that has a relay, each with the private balance there is of it.
  const tokenField = MOVABLE.length > 1 && (
    <div className="prField">
      <span className="prLabel">Token</span>
      <Dropdown
        className="prDropdown"
        ariaLabel="Token to fund with"
        value={fundAsset}
        options={MOVABLE.map((a) => {
          const have = privateOf(a);
          return { value: a, label: a, hint: have === null ? undefined : money(have, a) };
        })}
        onChange={(v) => {
          setFundAsset(v as AssetSymbol);
          setAmount("");
          setError(null);
        }}
      />
    </div>
  );
  // What the relay takes and what arrives, for the amount typed (item: the fee as a number, before the sheet).
  let fundValue: bigint | null = null;
  try {
    const v = parseAmount(amount, ASSETS[fundAsset]?.decimals ?? 6);
    fundValue = v > 0n ? v : null;
  } catch {}
  // A sub-wallet read with no BNB hasn't had its gas payout: its first payout must reach the relay's minimum.
  const newTarget = !!current && !unknown(current) && current.gas === 0n;
  const quote = relayQuote(fundAsset, fundValue ?? 0n, newTarget);
  const tooSmall =
    fundValue === null || fundValue >= quote.least
      ? null
      : fundValue <= quote.fee
        ? `The relay fee is ${relayAmount(quote.fee, fundAsset)} ${fundAsset}: send more than that.`
        : `Send at least ${relayAmount(quote.least, fundAsset)} ${fundAsset}: a new sub-wallet's first payout must be at least ${relayAmount(quote.least - quote.fee, fundAsset)} ${fundAsset} to bring it BNB for gas.`;
  const quoteBlock = (
    <>
      <dl className="prQuote" aria-label="What the relay takes and what arrives">
        <div>
          <dt>Relay fee</dt>
          <dd>{quote.fee > 0n ? `${relayAmount(quote.fee, fundAsset)} ${fundAsset}` : coreMode() === "demo" ? "None in the demo" : "None"}</dd>
        </div>
        <div>
          <dt>You&apos;ll receive</dt>
          <dd>{fundValue === null ? "–" : receiveText(quote, fundAsset)}</dd>
        </div>
        <div>
          <dt>Arrives</dt>
          <dd>{ON_TESTNET ? `Usually in ${relayEta()}` : "Once the batch fills"}</dd>
        </div>
      </dl>
      {tooSmall && (
        <p className="prHint prWarn" role="status">
          <CircleAlert size={13} /> {tooSmall}
        </p>
      )}
    </>
  );
  /** What the relay does on testnet, said before anything is sent. */
  const testnetNote = (
    <>
      Few people use the relay on testnet: SNAP!&apos;s cover deposits fill the batch and you continue right away. That makes the sub-wallet
      easier to link to you than on a busy relay.
    </>
  );

  /** A restored sub-wallet's balances in a line: "9 USDC · 0.001 BNB", or "empty". */
  const spareText = (w: QuickWallet) => {
    if (fromRecords && w.balancesAt === undefined) return "checking its balance…";
    const parts = w.balances.filter((b) => b.amount > 0n).map((b) => money(b.amount, b.asset));
    if (w.gas > 0n) parts.push(mask(hidden, `${formatAmount(w.gas, 18, 4)} BNB`));
    return parts.length ? parts.join(" · ") : "empty";
  };
  const nextName = `${app.name} ${(wallets?.length ?? 0) + 1}`;
  // Restored sub-wallets with no app, offered before making a new one.
  const spareOffer = spare.length > 0 && (
    <div className="ppSpare" role="group" aria-label={`Restored sub-wallets you can use for ${app.name}`}>
      {spare.map((w) => (
        <button key={w.index} type="button" className="ppOption ppSpareOption" onClick={() => void adopt(w)} disabled={busy}>
          <i aria-hidden>{action?.kind === "adopt" && action.index === w.index ? <LoaderCircle size={20} className="prSpin" /> : <Wallet size={20} />}</i>
          <span>
            <b>
              Use {w.label} · {spareText(w)} for {app.name}
            </b>
            <small>Restored from your recovery phrase without a name. It becomes {nextName}.</small>
          </span>
        </button>
      ))}
      <p className="prHint">
        <Info size={13} /> If you used it with another app before, both apps see the same address.
      </p>
    </div>
  );

  /** Transfers to or from the selected sub-wallet still on their way: shown on the app's own tab too. */
  const runningHere = current ? tickets.filter((t) => t.subWallet === current.index && statuses[t.id] && !final(statuses[t.id])) : [];

  // Who acts in this app: the main account (chosen), the app's sub-wallet (there is one), or not decided yet.
  const acting: AppMode | null = retired ? "private" : mode === "main" ? "main" : wallets && wallets.length > 0 ? "private" : null;
  const showChoice = !retired && modeLoaded && (choosing !== null || (wallets !== null && wallets.length === 0 && mode !== "main"));

  const modeBar = !retired && modeLoaded && acting && !showChoice && (
    <div className={`ppMode ${acting === "main" ? "public" : ""}`} role="group" aria-label={`How you use ${app.name}`}>
      {acting === "main" ? <Eye size={16} aria-hidden /> : <ShieldCheck size={16} aria-hidden />}
      <span>
        {acting === "main" ? (
          <>
            <b>Main account (public)</b> {app.name} and anyone reading the chain see your main address and what you do here.
          </>
        ) : (
          <>
            <b>Private</b> {app.name} sees {current ? current.label : "this sub-wallet"}&apos;s activity, not who you are.
          </>
        )}
      </span>
      {acting === "main" ? (
        <button type="button" className="prGhost" onClick={() => void choosePrivate()} disabled={busy}>
          Use privately
        </button>
      ) : (
        <button type="button" className="prGhost" onClick={() => setChoosing("switch")} disabled={busy}>
          Use main account
        </button>
      )}
    </div>
  );

  const choice = showChoice && (
    <section className="prCard ppChoice" aria-label={`How to use ${app.name}`}>
      <div className="prCardHead">
        <h3>How do you want to use {app.name}?</h3>
      </div>
      {error?.where === "list" && (
        <div className="prError" role="alert">
          <CircleAlert size={15} /> {error.text}
        </div>
      )}
      {!wallets?.length && spareOffer}
      <div className="ppOptions">
        <button type="button" className="ppOption recommended" onClick={() => void choosePrivate()} disabled={busy}>
          <i aria-hidden>{action?.kind === "create" ? <LoaderCircle size={20} className="prSpin" /> : <ShieldCheck size={20} />}</i>
          <span>
            <b>{!wallets?.length && spare.length > 0 ? "Create a new one (recommended)" : "Use privately (recommended)"}</b>
            <small>
              {wallets?.length
                ? `Through ${current?.label ?? "its sub-wallet"}, a separate address that isn't your main account.`
                : `A new sub-wallet just for ${app.name}, funded through the relay so it isn't openly tied to your main account.`}
              {ON_TESTNET && " On testnet few people use the relay, so it's easier to link to you."}
            </small>
          </span>
        </button>
        <button type="button" className="ppOption" onClick={chooseMain} disabled={busy}>
          <i aria-hidden>
            <Eye size={20} />
          </i>
          <span>
            <b>Use with my main account (public)</b>
            <small>
              {app.name} and anyone reading the chain see your main address, its public tokens and everything you do here, and can tie them to
              everything else that address does. Your private balance stays encrypted.
            </small>
          </span>
        </button>
      </div>
      <p className="prHint">
        <Info size={13} /> {choosing ? "Your choice is remembered for this app." : `Remembered for ${app.name} on this device. Switch any time from the top of the app.`}
      </p>
      {choosing && (
        <button type="button" className="prGhost" onClick={() => setChoosing(null)}>
          Keep it as it is
        </button>
      )}
    </section>
  );

  return (
    <div className="pr">
      {modeBar}
      {showChoice ? choice : (
      <>
      {inApp && (
        <div className="rcvTabs ppTabs" role="tablist" aria-label={`${app.name} in SNAP!`}>
          <button type="button" role="tab" id="pp-tab-use" aria-controls="pp-use" aria-selected={tab === "use"} onClick={() => setTab("use")}>
            {meta.tab}
          </button>
          <button type="button" role="tab" id="pp-tab-funds" aria-controls="pp-funds" aria-selected={tab === "funds"} onClick={() => setTab("funds")}>
            Sub-wallets
          </button>
        </div>
      )}

      {inApp && tab === "use" && acting === "main" && (
        <div className="ppHost" role="tabpanel" id="pp-use" aria-labelledby="pp-tab-use">
          {error?.where === "list" && (
            <div className="prError" role="alert">
              {error.text}
            </div>
          )}
          {!mainWallet ? (
            <LoadingNote
              step="custom"
              title="Reading your main account's public balances…"
              hint="Read through the mixnet, so the server doesn't see your IP address."
              live={coreMode() === "live"}
              onRetry={reloadToReconnect}
            />
          ) : (
            <>
              <div className="ppWalletBar public">
                <b>Main account (public)</b>
                <small>
                  <code title={mainWallet.address}>{short(mainWallet.address)}</code>
                  <span>{money(usdcOf(mainWallet))} public</span>
                  <span>{mask(hidden, `${formatAmount(mainWallet.gas, 18, 4)} BNB`)}</span>
                </small>
              </div>
              <PanelBoundary key={`${app.id}:main`} name={app.name}>
                <Suspense fallback={<Loading text={`Loading ${app.name}…`} />}>
                  {(() => {
                    const Panel = PANELS[meta.id];
                    return (
                      <Panel
                        subWallet={MAIN_ACCOUNT}
                        wallet={mainWallet}
                        mode="main"
                        app={app}
                        hidden={hidden}
                        changed={() => {
                          void loadMain();
                          platformsChanged();
                          changedRef.current();
                        }}
                      />
                    );
                  })()}
                </Suspense>
              </PanelBoundary>
            </>
          )}
        </div>
      )}

      {inApp && tab === "use" && acting !== "main" && (
        <div className="ppHost" role="tabpanel" id="pp-use" aria-labelledby="pp-tab-use">
          {error?.where === "list" && (
            <div className="prError" role="alert">
              {error.text}
              <button type="button" className="prGhost" onClick={() => { setError(null); void load(); }}>Retry</button>
            </div>
          )}
          {wallets === null ? (
            error?.where === "list" ? null : <Loading text={`Finding your ${app.name} sub-wallets…`} />
          ) : !current ? (
            <div className="prEmpty column">
              <span>No sub-wallet for {app.name} yet. Create one, then fund it through the relay.</span>
              {spareOffer}
              <button type="button" className="prPrimary" onClick={() => void create().then(() => setTab("funds"))} disabled={busy}>
                {action?.kind === "create" ? <LoaderCircle size={16} className="prSpin" /> : <Plus size={16} />}
                Create a sub-wallet for {app.name}
              </button>
            </div>
          ) : (
            <>
              <div className="ppWalletBar">
                {wallets.length > 1 ? (
                  <Dropdown className="prDropdown" ariaLabel={`Sub-wallet to use ${app.name} with`} value={String(current.index)} options={options} onChange={(v) => setSelected(Number(v))} />
                ) : <b>{current.label}</b>}
                <small>
                  <code title={current.address}>{short(current.address)}</code>
                  <span>{walletMoney(current)}</span>
                  <span>{walletGas(current)}</span>
                  <Freshness stale={currentRead !== null} loading={currentRead === "running"} savedAt={current.balancesAt} />
                </small>
                <button type="button" className="prGhost" onClick={() => setTab("funds")}>
                  Fund or return
                </button>
              </div>
              {fundPrompt === current.index && (
                <section className="prCard ppFundPrompt" aria-label={`Fund ${current.label}`}>
                  <div className="prCardHead">
                    <h3>Fund {current.label} to start</h3>
                  </div>
                  <p className="prHint">
                    <Shuffle size={13} />
                    <span>
                      From your private balance, through the relay. Or skip this: when an action needs more than {current.label} holds,
                      SNAP! offers to top it up privately then.
                    </span>
                  </p>
                  {ON_TESTNET && (
                    <p className="prHint">
                      <Info size={13} />
                      <span>{testnetNote}</span>
                    </p>
                  )}
                  <form
                    className="prForm"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void fund();
                    }}
                  >
                    {tokenField}
                    <div className="prField">
                      <span className="prLabel">
                        Amount
                        {privateFund !== null && <em>Private balance {money(privateFund, fundAsset)}</em>}
                      </span>
                      <div className="prAmount">
                        <input inputMode="decimal" placeholder="0.00" value={amount} onChange={(e) => setAmount(e.target.value)} disabled={busy} aria-label={`Amount of ${fundAsset} to fund`} />
                        <span className="prAsset">{fundAsset}</span>
                      </div>
                    </div>
                    {quoteBlock}
                    {error?.where === "fund" && (
                      <div className="prError" role="alert">
                        <CircleAlert size={15} /> {error.text}
                      </div>
                    )}
                    {cancelled === "fund" && (
                      <p className="prHint" role="status">
                        <Info size={13} /> {CANCELLED}
                      </p>
                    )}
                    {action?.kind === "fund" && <ActionSteps progress={action.progress} />}
                    <div className="ppFundButtons">
                      <button type="submit" className="prPrimary" disabled={busy || !amount.trim()}>
                        {action?.kind === "fund" ? <LoaderCircle size={16} className="prSpin" /> : <Shuffle size={16} />} Fund privately
                      </button>
                      <button type="button" className="prGhost" onClick={() => setFundPrompt(null)} disabled={busy}>
                        Not now
                      </button>
                    </div>
                  </form>
                </section>
              )}
              {runningHere.map((t) => (
                <div key={t.id} className="prTransferLine" role="status">
                  <LoaderCircle size={15} className="prSpin" aria-hidden />
                  <div>
                    <b>
                      {t.direction === "to-sub-wallet"
                        ? `Funding ${current.label} with ${money(t.amount, t.asset)}`
                        : `Returning ${money(t.amount, t.asset)} to your private balance`}
                    </b>
                    <span>{describe(statuses[t.id], t, current.label)}</span>
                    <TransferTime ticket={t} status={statuses[t.id]} />
                  </div>
                  <button type="button" className="prGhost" onClick={() => setTab("funds")}>
                    Details
                  </button>
                </div>
              ))}
              {notice && fundPrompt === null && tab === "use" && runningHere.length === 0 && (
                <div className="prNotice" role="status">
                  <Check size={15} /> {notice}
                </div>
              )}
              <PanelBoundary key={`${app.id}:${current.index}:${arrivals[current.index] ?? 0}`} name={app.name}>
                <Suspense fallback={<Loading text={`Loading ${app.name}…`} />}>
                  {(() => {
                    const Panel = PANELS[meta.id];
                    return (
                      <Panel
                        subWallet={current.index}
                        wallet={current}
                        mode="private"
                        app={app}
                        hidden={hidden}
                        changed={() => {
                          void load();
                          platformsChanged();
                          changedRef.current();
                        }}
                      />
                    );
                  })()}
                </Suspense>
              </PanelBoundary>
            </>
          )}
        </div>
      )}

      {(!inApp || tab === "funds") && (
      <div className="ppFunds" role={inApp ? "tabpanel" : undefined} id={inApp ? "pp-funds" : undefined} aria-labelledby={inApp ? "pp-tab-funds" : undefined}>
      <div className="prIntro">
        <h3>{retired ? `Your ${app.name} sub-wallets` : "How it works"}</h3>
        {inApp ? (
          <span className="prBadge inApp">
            <AppWindow size={13} /> {app.name} runs inside SNAP! on BNB testnet
          </span>
        ) : (
          <span className="prBadge">
            <Globe size={13} /> {app.name} runs on BNB Chain mainnet
          </span>
        )}
      </div>

      {!retired && (
      <ol className="prFlow" aria-label="How it works">
        <li>
          <i>
            <Wallet size={18} />
          </i>
          <div>
            <b>1. A fresh sub-wallet</b>
            <span>Just for {app.name}. Derived from your phrase, never used before.</span>
          </div>
        </li>
        <li>
          <i>
            <Shuffle size={18} />
          </i>
          <div>
            <b>2. Fund it through the relay</b>
            <span>
              Hidden on the way in, batched out with others, so there&apos;s no direct on-chain link to you.
              {ON_TESTNET && " On testnet few people use the relay, so a watcher could still link it."}
            </span>
          </div>
        </li>
        <li>
          <i>{inApp ? <AppWindow size={18} /> : <ExternalLink size={18} />}</i>
          {inApp ? (
            <div>
              <b>3. Use {app.name} here</b>
              <span>In the {meta.tab} tab, as that sub-wallet.</span>
            </div>
          ) : (
            <div>
              <b>3. Open {app.name}</b>
              <span>Connected as that sub-wallet. {app.name} only sees the sub-wallet.</span>
            </div>
          )}
        </li>
      </ol>
      )}

      {notice && (
        <div className="prNotice" role="status">
          <Check size={15} /> {notice}
        </div>
      )}

      <div className="prGrid">
        <section className="prCard prWallets">
          <div className="prCardHead">
            <h3>Sub-wallets for {app.name}</h3>
            {!retired && (
              <button type="button" className="prGhost" onClick={create} disabled={busy}>
                {action?.kind === "create" ? <LoaderCircle size={15} className="prSpin" /> : <Plus size={15} />}
                New
              </button>
            )}
          </div>

          {error?.where === "list" && (
            <div className="prError" role="alert">
              <CircleAlert size={15} /> {error.text}
            </div>
          )}
          {cancelled === "list" && (
            <p className="prHint" role="status">
              <Info size={13} /> {CANCELLED}
            </p>
          )}

          {wallets === null ? (
            error?.where === "list" ? null : <Loading text={`Finding your ${app.name} sub-wallets…`} />
          ) : wallets.length === 0 && retired ? (
            <div className="prEmpty column">
              <span>No sub-wallet for {app.name}. It works only on BNB Chain mainnet.</span>
            </div>
          ) : wallets.length === 0 ? (
            <div className="prEmpty column">
              <span>No sub-wallet for {app.name} yet.</span>
              {spareOffer}
              <button type="button" className="prPrimary" onClick={create} disabled={busy}>
                {action?.kind === "create" ? <LoaderCircle size={16} className="prSpin" /> : <Plus size={16} />}
                Create a sub-wallet for {app.name}
              </button>
              <small>Nothing goes on-chain until you fund it.</small>
            </div>
          ) : (
            <ul className="prList" role="listbox" aria-label={`Sub-wallets for ${app.name}`}>
              {wallets.map((w) => {
                const held = usdcOf(w);
                const others = otherHeld(w);
                const back = returnable(w);
                const returning = action?.kind === "return" && action.index === w.index;
                return (
                  <li key={w.index}>
                    <div
                      role="option"
                      tabIndex={0}
                      aria-selected={w.index === selected}
                      className="prWallet"
                      onClick={() => setSelected(w.index)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setSelected(w.index);
                        }
                      }}
                    >
                      <span className="prRadio" aria-hidden />
                      <div className="prWalletName">
                        <b>{w.label}</b>
                        <code>{short(w.address)}</code>
                      </div>
                      <div className="prWalletBal">
                        <b>{walletMoney(w)}</b>
                        <span>
                          {unknown(w) ? "" : mask(hidden, usd((Number(held) / 1e6) * priceOf(ASSET)))}
                          <Fuel size={12} aria-label="Gas" />
                          {walletGas(w)}
                        </span>
                        {!unknown(w) && others.length > 0 && <span className="prOthers">{others.map((b) => money(b.amount, b.asset)).join(" · ")}</span>}
                      </div>
                    </div>
                    {back.length > 0 && (
                      <div className="prWalletActions">
                        {returning ? (
                          <ActionSteps progress={action.progress} />
                        ) : back.length === 1 && back[0]!.asset === ASSET ? (
                          <button type="button" className="prLink" onClick={() => giveBack(w)} disabled={busy}>
                            <Undo2 size={14} /> Return funds to private balance
                          </button>
                        ) : (
                          back.map((b) => (
                            <button key={b.asset} type="button" className="prLink" onClick={() => giveBack(w, b.asset)} disabled={busy}>
                              <Undo2 size={14} /> Return {money(b.amount, b.asset)} to private balance
                            </button>
                          ))
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}

          {tickets.length > 0 && (
            <div className="prTransfers">
              <h4>Relay transfers</h4>
              {tickets.map((t) => {
                const status = statuses[t.id];
                const at = STAGES.findIndex((s) => s.state === status?.state);
                const failed = status?.state === "failed";
                const label = labelOf(t.subWallet);
                return (
                  <div key={t.id} className={`prTransfer ${failed ? "failed" : ""}`}>
                    <div className="prTransferHead">
                      <b>
                        {t.direction === "to-sub-wallet" ? `To ${label}` : `From ${label} to private balance`}
                      </b>
                      <span>{money(t.amount, t.asset)}</span>
                    </div>
                    <ol className="prTrack" aria-label="Relay progress">
                      {STAGES.map((s, i) => (
                        <li key={s.state} className={at > i || status?.state === "done" ? "done" : at === i ? "now" : ""}>
                          <i />
                          <span>{s.label}</span>
                        </li>
                      ))}
                    </ol>
                    <p className="prTransferNote">{describe(status, t, label)}</p>
                    <TransferTime ticket={t} status={status} />
                    {status?.state === "waiting-bucket" && status.bucketFill && (
                      <div className="prBucket">
                        <div className="prBar" aria-hidden>
                          <span style={{ width: `${Math.min(100, (status.bucketFill.have / status.bucketFill.need) * 100)}%` }} />
                        </div>
                        <small>
                          {status.bucketFill.have} of {status.bucketFill.need} deposits
                          {status.crowd && ` · ${status.crowd.have} of ${status.crowd.need} people`}
                        </small>
                      </div>
                    )}
                    {status?.crowd && status.crowd.have < status.crowd.need && (
                      <SmallCrowdStep
                        have={status.crowd.have}
                        need={status.crowd.need}
                        who={t.direction === "to-sub-wallet" ? label : `this return from ${label}`}
                        onContinue={async () => {
                          const snap = await getSnap();
                          await snap.subWallets.acceptSmallCrowd?.(t);
                        }}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <div className="prSide">
          {retired ? (
          <section className="prCard">
            <div className="prCardHead">
              <h3>Mainnet only</h3>
            </div>
            <div className="prMainnet">
              <Globe size={14} />
              <span>
                {app.name} works only on BNB Chain mainnet, so SNAP! no longer funds sub-wallets for it here. Send what&apos;s in them back to
                your private balance with Return.
              </span>
            </div>
          </section>
          ) : (
          <section className="prCard">
            <div className="prCardHead">
              <h3>Fund a sub-wallet</h3>
            </div>
            <p className="prHint">
              <Shuffle size={13} />
              <span>
                The amount is hidden on the way in.{" "}
                {ON_TESTNET ? testnetNote : "The relay pays out in batches, so the sub-wallet is hard to trace to you."}
              </span>
            </p>
            <form
              className="prForm"
              onSubmit={(e) => {
                e.preventDefault();
                void fund();
              }}
            >
              <div className="prField">
                <span className="prLabel">To</span>
                {wallets && wallets.length > 0 ? (
                  <Dropdown
                    className="prDropdown"
                    ariaLabel="Sub-wallet to fund"
                    value={selected === null ? "" : String(selected)}
                    options={options}
                    onChange={(v) => setSelected(Number(v))}
                  />
                ) : (
                  <span className="prMuted">Create a sub-wallet first</span>
                )}
              </div>
              {tokenField}
              <div className="prField">
                <span className="prLabel">
                  Amount
                  {privateFund !== null && <em>Private balance {money(privateFund, fundAsset)}</em>}
                </span>
                <div className="prAmount">
                  <input
                    inputMode="decimal"
                    placeholder="0.00"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    disabled={busy}
                    aria-label={`Amount of ${fundAsset}`}
                  />
                  {privateFund !== null && privateFund > 0n && (
                    <button
                      type="button"
                      className="prMax"
                      onClick={() => setAmount(formatAmount(privateFund, ASSETS[fundAsset]?.decimals ?? 6, 6).replace(/,/g, ""))}
                      disabled={busy}
                    >
                      Max
                    </button>
                  )}
                  <span className="prAsset">{fundAsset}</span>
                </div>
              </div>
              {quoteBlock}
              {error?.where === "fund" && (
                <div className="prError" role="alert">
                  <CircleAlert size={15} /> {error.text}
                </div>
              )}
              {cancelled === "fund" && (
                <p className="prHint" role="status">
                  <Info size={13} /> {CANCELLED}
                </p>
              )}
              {action?.kind === "fund" && <ActionSteps progress={action.progress} />}
              <button type="submit" className="prPrimary" disabled={busy || !current || !amount.trim()}>
                {action?.kind === "fund" ? (
                  <>
                    <LoaderCircle size={16} className="prSpin" /> Funding…
                  </>
                ) : (
                  <>
                    Fund {current ? current.label : "sub-wallet"} <ArrowRight size={16} />
                  </>
                )}
              </button>
            </form>
          </section>
          )}

          {!inApp && !retired && (
          <section className="prCard prOpen">
            <div className="prCardHead">
              <h3>Open {app.name}</h3>
            </div>
            {acting === "main" && mainAddress ? (
              <>
                <div className="prAddress">
                  <div>
                    <span className="prLabel">Connect as your main account</span>
                    <code title={mainAddress}>{mainAddress}</code>
                  </div>
                </div>
                <p className="prHint">
                  <Eye size={13} /> In public: {app.name} sees your main address and can tie what you do there to it.
                </p>
              </>
            ) : current ? (
              <>
                <div className="prAddress">
                  <div>
                    <span className="prLabel">Connect as {current.label}</span>
                    <code title={current.address}>{current.address}</code>
                  </div>
                  <button type="button" className="prIcon" onClick={copy} aria-label="Copy the sub-wallet address">
                    {copied ? <Check size={16} /> : <Copy size={16} />}
                  </button>
                </div>
                <p className="prHint">Connect with the SNAP! extension as {current.label}.</p>
              </>
            ) : (
              <p className="prHint">Create or pick a sub-wallet to connect with.</p>
            )}
            <a
              className={`prPrimary ${current || acting === "main" ? "" : "off"}`}
              href={app.url}
              target="_blank"
              rel="noopener noreferrer"
              aria-disabled={!current && acting !== "main"}
              onClick={(e) => {
                if (!current && acting !== "main") e.preventDefault();
              }}
            >
              Open {app.name} <ExternalLink size={15} />
            </a>
            <div className="prMainnet">
              <Globe size={14} />
              <span>
                {app.name} runs on BNB Chain mainnet. This testnet demo funds the sub-wallet, but {app.name} itself
                only works on mainnet.
              </span>
            </div>
          </section>
          )}
        </div>
      </div>
      </div>
      )}
      </>
      )}
    </div>
  );
}
