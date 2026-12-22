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
import SmallCrowdStep from "../SmallCrowd";
import { cachedBalances, coreMode, getSnap } from "../snap";
import { fundIntent, returnIntent } from "../subWalletIntents";
import type { AppViewProps } from "./catalog";
import { prefetchApp, quickList, type QuickWallet } from "./fastOpen";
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

type Action = { kind: "create" } | { kind: "fund"; progress?: Progress } | { kind: "return"; index: number; progress?: Progress };

/** Where a transfer stands, in plain words. */
function describe(status: RelayStatus | undefined, ticket: RelayTicket, walletLabel: string) {
  const toSub = ticket.direction === "to-sub-wallet";
  switch (status?.state) {
    case undefined:
      return "Checking…";
    case "depositing":
      return "Depositing your hidden amount into the relay";
    case "waiting-bucket":
      return "Waiting for the batch to fill with other people's deposits";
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
      const list: QuickWallet[] = quick ? await quick.subWalletsFor({ protocol, name: app.name }) : (await snap.subWallets.list()).filter(mine);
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
    void load();
  }, [app.id, load]);

  // Follow every unfinished relay transfer every 2 s. When one finishes, balances have moved: reload.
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
      let finished = false;
      const landed: number[] = [];
      pending.forEach((t, i) => {
        const r = results[i];
        if (!r) return;
        if (r.state === "done" && prev[t.id]?.state !== "done") {
          finished = true;
          if (t.subWallet !== undefined) landed.push(t.subWallet);
        }
        next[t.id] = r;
      });
      statusesRef.current = next;
      setStatuses(next);
      if (finished) {
        // Give the core a moment to credit the balance, then refresh this screen and the wallet.
        await new Promise((r) => setTimeout(r, 400));
        if (stopped) return;
        await load();
        for (const i of landed) void refreshBalances(i, true);
        changedRef.current();
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 2000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [activeKey, load, refreshBalances]);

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
      if (w) setFundPrompt(w.index);
    }
  }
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
      const ticket = await snap.subWallets.fund(current.index, asset, value, {
        onProgress: (progress) => setAction({ kind: "fund", progress }),
        intent: fundIntent(current, formatAmount(value, ASSETS[asset]?.decimals ?? 6), asset),
      });
      recordSpend(snap.keys.address(), dollars);
      recordSpend(current.address, dollars);
      setTickets((t) => [ticket, ...t.filter((x) => x.id !== ticket.id)]);
      setAmount("");
      setFundPrompt(null);
      setNotice(`Sent into the relay. ${current.label} receives it once the batch clears.`);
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
      setTickets((t) => [ticket, ...t.filter((x) => x.id !== ticket.id)]);
      setNotice(`Returning ${w.label}'s ${asset} to your private balance through the relay.`);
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
  // Who acts in this app: the main account (chosen), the app's sub-wallet (there is one), or not decided yet.
  const acting: AppMode | null = mode === "main" ? "main" : wallets && wallets.length > 0 ? "private" : null;
  const showChoice = modeLoaded && (choosing !== null || (wallets !== null && wallets.length === 0 && mode !== "main"));

  const modeBar = modeLoaded && acting && !showChoice && (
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
      <div className="ppOptions">
        <button type="button" className="ppOption recommended" onClick={() => void choosePrivate()} disabled={busy}>
          <i aria-hidden>{action?.kind === "create" ? <LoaderCircle size={20} className="prSpin" /> : <ShieldCheck size={20} />}</i>
          <span>
            <b>Use privately (recommended)</b>
            <small>
              {wallets?.length
                ? `Through ${current?.label ?? "its sub-wallet"}, which nothing on-chain links to you.`
                : `A new sub-wallet just for ${app.name}. You fund it through the relay, so nothing on-chain links it to you.`}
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
            error?.where === "list" ? null : <Loading text="Loading sub-wallets…" />
          ) : !current ? (
            <div className="prEmpty column">
              <span>No sub-wallet for {app.name} yet. Create one, then fund it through the relay.</span>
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
                    <Shuffle size={13} /> From your private balance, through the relay: nothing on-chain links it to you. Or skip this: when an
                    action needs more than {current.label} holds, SNAP! offers to top it up privately then.
                  </p>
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
              {notice && fundPrompt === null && tab === "use" && (
                <div className="prNotice" role="status">
                  <Check size={15} /> {notice}
                </div>
              )}
              <PanelBoundary key={`${app.id}:${current.index}`} name={app.name}>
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
        <h3>How it works</h3>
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
            <span>Hidden on the way in, batched out with others. No on-chain link to you.</span>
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

      {notice && (
        <div className="prNotice" role="status">
          <Check size={15} /> {notice}
        </div>
      )}

      <div className="prGrid">
        <section className="prCard prWallets">
          <div className="prCardHead">
            <h3>Sub-wallets for {app.name}</h3>
            <button type="button" className="prGhost" onClick={create} disabled={busy}>
              {action?.kind === "create" ? <LoaderCircle size={15} className="prSpin" /> : <Plus size={15} />}
              New
            </button>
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
            error?.where === "list" ? null : <Loading text="Loading sub-wallets…" />
          ) : wallets.length === 0 ? (
            <div className="prEmpty column">
              <span>No sub-wallet for {app.name} yet.</span>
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
          <section className="prCard">
            <div className="prCardHead">
              <h3>Fund a sub-wallet</h3>
            </div>
            <p className="prHint">
              <Shuffle size={13} /> The amount is hidden on the way in. The relay pays out in batches, so the
              sub-wallet can&apos;t be traced to you.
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

          {!inApp && (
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
