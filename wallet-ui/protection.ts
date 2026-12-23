"use client";
// Liquidation protection and alerts, run in the page while the wallet is unlocked.
//
// What the chain supports. SnapPerps (contracts/contracts/SnapPerps.sol) has no way to add margin to an open position
// and no partial close: a position is closed whole, by the trader (`requestClose`) or by the keeper when its one-bit
// close check says yes. That check fires on liquidation or on the position's two hidden triggers (stop-loss and
// take-profit), which the trader can replace at any time (`updateTriggers`). So protection here is a hidden
// stop-loss: for each open SNAP! perps position on the main account, the watcher sets an encrypted stop-loss at the
// price where the position's health would fall to the chosen level, and the keeper (backend/src/jobs/perps.ts)
// closes it there, privately, before it can be liquidated. The level and the price stay encrypted on-chain.
// "Top up margin" isn't possible on SNAP! perps, and sub-wallet positions on public protocols need a protocol-specific
// close action (SnapRules), so neither is done here.
//
// Alerts come from the core's `portfolio.alerts()` (positions near liquidation) plus what protection did, shown on
// Home (Alerts.tsx) and, if the user allowed it, as browser notifications.
import { useEffect, useSyncExternalStore } from "react";
import type { Alert, Position, SignIntent, Snap } from "@snap/utils/mock";

import { settingsOf } from "./limits";
import { coreMode, getSnap } from "./snap";
import { mainFeePayer } from "./gas";
import { startPoll, whenBalanceSettled, type Poll } from "./apps/pacing";

// ------------------------------------------------------------------ health maths

/**
 * Health factor of a perps position: its equity over the equity at which it is liquidated (the maintenance margin).
 * 1 means liquidation; 2 means the position holds twice what it needs.
 *
 * Equity at price P is what closing there would return, margin + PnL, with fees and borrowing included (the core's
 * `pnlUsd` is exactly that at the mark). It moves linearly with the price:
 *     E(P) = margin + pnl + d · size · (P − mark) / entry          (d = +1 long, −1 short)
 * SnapPerps liquidates when E falls below size × maintenance rate, which is where the core puts the liquidation
 * price L. So the maintenance margin is M = E(L), and health is H(P) = E(P) / M.
 * The price where health equals h is then
 *     S = L + d · (h − 1) · M · entry / size
 * above the liquidation price for a long, below it for a short. A stop-loss at S closes the position while it still
 * holds h times its maintenance margin.
 */
export interface Health {
  /** Health at the mark price. */
  now: number;
  /** The price at which health would be `target`. */
  priceAt: (target: number) => number;
}

/** Null when the position isn't an open SNAP! perp on the main account, or its numbers don't allow the maths. */
export function healthOf(p: Position): Health | null {
  if (p.venue !== "snap-perps" || p.holder !== "main" || p.kind !== "perp") return null;
  const { entryPrice: entry, markPrice: mark, liquidationPrice: liq, marginUsd: margin, sizeUsd: size } = p;
  if (!entry || !mark || !liq || margin === undefined || !(size > 0)) return null; // an order that hasn't filled
  const d = p.side === "short" ? -1 : 1;
  const equityAt = (price: number) => margin + p.pnlUsd + (d * size * (price - mark)) / entry;
  const maintenance = equityAt(liq);
  if (!(maintenance > 0) || !Number.isFinite(maintenance)) return null;
  return {
    now: equityAt(mark) / maintenance,
    priceAt: (target) => liq + (d * (target - 1) * maintenance * entry) / size,
  };
}

/** Six significant digits, rounded towards safety (up for a long's stop, down for a short's). */
function roundStop(price: number, side: Position["side"]) {
  const digits = Math.min(8, Math.max(0, 5 - Math.floor(Math.log10(price))));
  const f = 10 ** digits;
  const r = side === "short" ? Math.floor(price * f) / f : Math.ceil(price * f) / f;
  return Number(r.toFixed(digits));
}

export type Plan =
  | { kind: "skip" }
  | { kind: "covered"; health: number; stop: number }
  | { kind: "set-stop"; health: number; stop: number }
  | { kind: "close"; health: number };

/**
 * What protection should do for one position. A stop that is already at least as safe stays (within 5% of the
 * buffer between the target stop and the liquidation price, so the slow creep of borrowing costs doesn't send a new
 * encrypted stop every few minutes). If health is already at or below the level, the position is closed now: that is
 * what a stop at that level would do.
 */
export function planFor(p: Position, protectAt: number): Plan {
  const h = healthOf(p);
  if (!h) return { kind: "skip" };
  if (h.now <= protectAt) return { kind: "close", health: h.now };
  const stop = roundStop(h.priceAt(protectAt), p.side);
  const slack = 0.05 * Math.abs(stop - (p.liquidationPrice ?? stop));
  const existing = p.stopLoss;
  const safeEnough = existing !== undefined && (p.side === "short" ? existing <= stop + slack : existing >= stop - slack);
  return safeEnough ? { kind: "covered", health: h.now, stop: existing! } : { kind: "set-stop", health: h.now, stop };
}

// ------------------------------------------------------------------ what the watcher shows

export interface AlertItem {
  id: string;
  level: Alert["level"];
  message: string;
  at: number;
  positionId?: string;
  /** What protection sent, for the alert's BscScan link (live only). */
  hash?: string;
}

export interface ProtectedPosition {
  id: string;
  label: string;
  health: number;
  /** The stop-loss in force (set by protection or by the user), or null while it is being set or closed. */
  stop: number | null;
  state: "covered" | "setting" | "closing" | "failed";
}

export interface ProtectionState {
  /** Checking positions, or sending a stop-loss or a close. */
  busy: boolean;
  /** Plain progress of the action under way. */
  detail: string;
  error: string;
  checkedAt: number | null;
  positions: ProtectedPosition[];
  /** Alerts for Home, newest first, without the dismissed ones. */
  alerts: AlertItem[];
  /** Browser notification permission ("unsupported" where there is none). */
  permission: NotificationPermission | "unsupported";
}

const permissionNow = (): ProtectionState["permission"] =>
  typeof Notification === "undefined" ? "unsupported" : Notification.permission;

let state: ProtectionState = { busy: false, detail: "", error: "", checkedAt: null, positions: [], alerts: [], permission: "default" };
const listeners = new Set<() => void>();
function set(patch: Partial<ProtectionState>) {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}
export function subscribeProtection(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
export const protectionState = () => state;
const serverState: ProtectionState = { ...state };
export const protectionServerState = () => serverState;

// ------------------------------------------------------------------ kept on this device, per core mode

const key = (name: string) => `snap-protection-${name}:${coreMode()}`;
function load<T>(name: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key(name));
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}
function store(name: string, value: unknown) {
  try {
    localStorage.setItem(key(name), JSON.stringify(value));
  } catch {}
}

/** What protection sent per position, so a lagging read never makes it send the same thing twice. */
type Sent = Record<string, { stop?: number; close?: boolean; failedAt?: number; at: number }>;
const SENT_FOR_MS = 5 * 60_000;
const RETRY_AFTER_MS = 2 * 60_000;
const LOG_FOR_MS = 24 * 3600_000;

function logEvent(event: AlertItem) {
  const log = load<AlertItem[]>("log", []).filter((e) => e.at > Date.now() - LOG_FOR_MS);
  store("log", [event, ...log].slice(0, 20));
}
const dismissed = () => new Set(load<string[]>("dismissed", []));
const notified = () => new Set(load<string[]>("notified", []));

export function dismissAlert(id: string) {
  store("dismissed", [id, ...dismissed()].slice(0, 200));
  set({ alerts: state.alerts.filter((a) => a.id !== id) });
}

/** Asks for browser notifications. Call only from the user's own action, e.g. turning alerts on. */
export async function requestAlertPermission() {
  if (typeof Notification === "undefined" || Notification.permission !== "default") return;
  try {
    await Notification.requestPermission();
  } catch {}
  set({ permission: permissionNow() });
}

function notify(items: AlertItem[]) {
  const seen = notified();
  const fresh = items.filter((a) => !seen.has(a.id));
  if (!fresh.length) return;
  store("notified", [...fresh.map((a) => a.id), ...seen].slice(0, 200));
  if (permissionNow() !== "granted") return;
  for (const a of fresh.slice(0, 3)) {
    try {
      new Notification("SNAP!", { body: a.message, tag: a.id, icon: "/snap-logo.png" });
    } catch {}
  }
}

// ------------------------------------------------------------------ the watcher

const price = (n: number) => `$${n.toLocaleString("en-US", { maximumFractionDigits: n < 10 ? 4 : 2 })}`;
const labelOf = (p: Position) => `${p.market}${p.side ? ` ${p.side}` : ""}`;
const plain = (e: unknown) => (e instanceof Error && e.message ? e.message : "Something went wrong");

let subWallets: { at: number; byIndex: Map<number, string> } | null = null;
async function subWalletAddress(snap: Snap, index: number) {
  if (!subWallets || subWallets.at < Date.now() - 5 * 60_000) {
    const list = await snap.subWallets.list();
    subWallets = { at: Date.now(), byIndex: new Map(list.map((w) => [w.index, w.address])) };
  }
  return subWallets.byIndex.get(index);
}

/** What protection's actions make public and keep private, for the words where the user turns it on. */
export const PROTECTION_PUBLIC = "That your main account changed or closed a SNAP! perps position, its market and when. For a close, also the close price";
export const PROTECTION_PRIVATE = "The stop price, the position's size, side and margin, and your profit or loss";

/*
 * What protection signs, for the confirmation sheet. Pre-confirmed: turning protection on (AccountSettings.tsx says
 * so there) is the user's approval, so a stop never waits on a tap, and the watcher acts while nobody looks. Only
 * the planned call goes ahead without a sheet (updateTriggers for a stop; one of requestClose, cancelOrder or
 * executeClose for a close); anything else the core would sign still asks.
 */
function stopIntent(p: Position, stop: number, protectAt: number): SignIntent {
  return {
    title: `Protection: hidden stop-loss on ${labelOf(p)} at ${price(stop)}`,
    rows: [
      { label: "Position", value: labelOf(p) },
      { label: "Stop-loss", value: `${price(stop)}, where its health would be ${protectAt.toFixed(1)}` },
      { label: "Set by", value: "Liquidation protection, which you turned on" },
    ],
    public: [`That your main account changed the hidden triggers of its ${p.market} position, and when`],
    private: ["The stop-loss price", "The position's size, side and margin"],
    feePayer: mainFeePayer(),
    preConfirmed: true,
    steps: [{ label: "Set the hidden stop-loss", functionName: "updateTriggers" }],
  };
}

function closeIntent(p: Position, health: number, protectAt: number): SignIntent {
  return {
    title: `Protection: close ${labelOf(p)}`,
    rows: [
      { label: "Position", value: labelOf(p) },
      { label: "Health", value: `${health.toFixed(2)}, at or below your ${protectAt.toFixed(1)}` },
      { label: "Set by", value: "Liquidation protection, which you turned on" },
    ],
    // SnapPerps posts the close price in PositionClosed; the payout is a confidential transfer.
    public: [`That your main account closed its ${p.market} position, and when`, "The close price"],
    private: ["The position's size, side and margin", "Your profit or loss, and what you get back"],
    feePayer: mainFeePayer(),
    preConfirmed: true,
    // One of these, by the position's state: open, an order not filled yet, or already closing.
    steps: [
      { label: "Close", functionName: "requestClose", optional: true },
      { label: "Cancel the order", functionName: "cancelOrder", optional: true },
      { label: "Settle the close", functionName: "executeClose", optional: true },
    ],
  };
}

/** Sends what protection decided for one position, and records it. */
async function act(snap: Snap, p: Position, plan: Plan, protectAt: number, sent: Sent) {
  const label = labelOf(p);
  const onProgress = (pr: { step: string; detail?: string }) => set({ detail: `${label}: ${pr.detail ?? pr.step}` });
  if (plan.kind === "set-stop") {
    set({ detail: `${label}: setting a hidden stop-loss` });
    const r = await snap.perps.setRules(p.id, { stopLoss: plan.stop }, { onProgress, intent: stopIntent(p, plan.stop, protectAt) });
    sent[p.id] = { stop: plan.stop, at: Date.now() };
    logEvent({
      id: `protect-${p.id}-${plan.stop}`,
      level: "info",
      message: `Protection set a hidden stop-loss on ${label} at ${price(plan.stop)}, where its health would be ${protectAt.toFixed(1)}. The keeper closes it there, before liquidation.`,
      positionId: p.id,
      at: Date.now(),
      hash: r.hash,
    });
  } else if (plan.kind === "close") {
    set({ detail: `${label}: closing` });
    const r = await snap.perps.close(p.id, { onProgress, intent: closeIntent(p, plan.health, protectAt) });
    sent[p.id] = { close: true, at: Date.now() };
    logEvent({
      id: `protect-close-${p.id}`,
      level: "warning",
      message: `Protection is closing ${label}: its health was ${plan.health.toFixed(2)}, at or below your ${protectAt.toFixed(1)}.`,
      positionId: p.id,
      at: Date.now(),
      hash: r.hash,
    });
  }
}

/** Whether protection already sent this, or failed at it a moment ago. */
function alreadySent(entry: Sent[string] | undefined, plan: Plan) {
  if (!entry) return false;
  const age = Date.now() - entry.at;
  if (entry.failedAt && Date.now() - entry.failedAt < RETRY_AFTER_MS) return true;
  if (age > SENT_FOR_MS) return false;
  if (plan.kind === "close") return !!entry.close;
  if (plan.kind === "set-stop") return entry.stop === plan.stop || !!entry.close;
  return false;
}

let running = false;
let again = false;
/** When each risk alert first showed (the core stamps them with the time of the read). */
const firstSeen = new Map<string, number>();

/** A position this close to liquidation (the core's risk, 0 to 1) keeps the checks at their quickest. */
const NEAR_RISK = 0.4;

/** What the last check found, for the pace of the next one (see `pacer`). */
interface Outcome {
  /** What the check found that matters: the positions, what protection did or plans, the alerts, the errors. */
  found: string;
  /** Something needs watching closely: a position near liquidation, or a stop or close not in force yet. */
  urgent: boolean;
  /** Protection is on and covers at least one position: it keeps checking while the page is hidden. */
  guarding: boolean;
}
let outcome: Outcome | null = null;

async function tick() {
  if (running) {
    again = true;
    return;
  }
  running = true;
  set({ permission: permissionNow() });
  try {
    const snap = await getSnap();
    if (!snap.keys.isUnlocked()) return;
    const main = snap.keys.address();
    const mine = settingsOf(main);

    set({ busy: true, error: "" });
    const positions = await snap.portfolio.positions();
    const wantAlerts = mine.alerts || positions.some((p) => p.holder !== "main");
    const risks = wantAlerts ? await snap.portfolio.alerts().catch(() => [] as Alert[]) : [];

    // Protection: SNAP! perps on the main account.
    const watched: ProtectedPosition[] = [];
    const errors: string[] = [];
    if (mine.protection) {
      const sent = load<Sent>("sent", {});
      for (const id of Object.keys(sent)) if (Date.now() - sent[id]!.at > SENT_FOR_MS) delete sent[id];
      for (const p of positions) {
        const plan = planFor(p, mine.protectAt);
        if (plan.kind === "skip") continue;
        const row: ProtectedPosition = {
          id: p.id,
          label: labelOf(p),
          health: plan.health,
          stop: plan.kind === "covered" ? plan.stop : null,
          state: plan.kind === "covered" ? "covered" : plan.kind === "close" ? "closing" : "setting",
        };
        watched.push(row);
        if (plan.kind === "covered") continue;
        if (alreadySent(sent[p.id], plan)) {
          // Sent a moment ago, and the read hasn't caught up yet; or it failed and waits to retry.
          if (sent[p.id]!.failedAt) row.state = "failed";
          else if (plan.kind === "set-stop") Object.assign(row, { stop: plan.stop, state: "covered" });
          continue;
        }
        set({ positions: [...watched] });
        try {
          await act(snap, p, plan, mine.protectAt, sent);
          if (plan.kind === "set-stop") Object.assign(row, { stop: plan.stop, state: "covered" });
        } catch (e) {
          sent[p.id] = { ...sent[p.id], failedAt: Date.now(), at: Date.now() };
          row.state = "failed";
          errors.push(`Couldn't protect ${row.label}: ${plain(e)}`);
        }
        store("sent", sent);
      }
    }

    // Alerts: each position's own account decides (a sub-wallet's alerts switch covers its positions).
    const holderOf = new Map(positions.map((p) => [p.id, p.holder]));
    const items: AlertItem[] = [];
    for (const a of risks) {
      const holder = a.positionId ? holderOf.get(a.positionId) : "main";
      const address = !holder || holder === "main" ? main : await subWalletAddress(snap, holder.subWallet).catch(() => undefined);
      if (!address || !settingsOf(address).alerts) continue;
      // The level is part of the id, so a warning that turns into danger shows again after being dismissed.
      const id = `${a.id}:${a.level}`;
      if (!firstSeen.has(id)) firstSeen.set(id, a.at);
      items.push({ id, level: a.level, message: a.message.replace(/\s+/g, " ").trim(), at: firstSeen.get(id)!, positionId: a.positionId });
    }
    if (mine.alerts) {
      // What protection did in the last day, only the latest per position (a newer stop replaces the older one).
      const latest = new Map<string, AlertItem>();
      for (const e of load<AlertItem[]>("log", [])) {
        if (e.at > Date.now() - LOG_FOR_MS && !latest.has(e.positionId ?? e.id)) latest.set(e.positionId ?? e.id, e);
      }
      items.push(...latest.values());
    }
    const hidden = dismissed();
    const alerts = items.filter((a) => !hidden.has(a.id)).sort((a, b) => b.at - a.at);
    notify(alerts);
    set({ positions: watched, alerts, checkedAt: Date.now(), error: errors.join(" ") });
    outcome = {
      found: JSON.stringify([
        positions.map((p) => [p.id, p.stopLoss ?? null]),
        watched.map((w) => [w.id, w.state, w.stop]),
        alerts.map((a) => a.id),
        errors,
      ]),
      urgent: positions.some((p) => p.risk >= NEAR_RISK) || watched.some((w) => w.state !== "covered"),
      guarding: mine.protection && watched.length > 0,
    };
  } catch (e) {
    // A locked wallet, or a read that failed through the network: try again on the next round.
    set({ error: state.checkedAt ? "" : `Couldn't check positions: ${plain(e)}` });
    outcome = { found: `error: ${plain(e)}`, urgent: false, guarding: outcome?.guarding ?? false };
  } finally {
    set({ busy: false, detail: "" });
    running = false;
    if (again) {
      again = false;
      void tick();
    }
  }
}

let poll: Poll | null = null;

/** Where limits.ts keeps every account's settings. */
const SETTINGS_KEY = "snap-account-settings";
function settingsRaw() {
  try {
    return localStorage.getItem(SETTINGS_KEY);
  } catch {
    return null;
  }
}

/** Checks now, e.g. right after a trade (once the first balance read has answered, if it hasn't yet). */
export function recheckProtection() {
  if (poll) poll.now();
  else void tick();
}

let users = 0;
let stop: (() => void) | null = null;

/** The quickest pace: every 15 s in demo mode, every 45 s live. */
const BASE_MS = { demo: 15_000, live: 45_000 };
/** The slowest pace, reached by doubling while nothing changes. */
const SLOWEST_MS = { demo: 60_000, live: 5 * 60_000 };
/** The pace while the page is hidden (only while protection covers a position). */
const HIDDEN_MS = 2 * 60_000;

/**
 * Pace (apps/pacing.ts startPoll asks after each check): the quickest while something changed since the check
 * before, or a position is near liquidation, or a stop or close isn't in force yet; otherwise twice the last pause, up
 * to SLOWEST_MS. Positions appear by the user's own action (an app can call recheckProtection after a trade), and
 * a position far from liquidation needs no quick checks, so a quiet portfolio needs few reads: each check is several
 * reads and decryptions through the mixnet.
 */
function pacer() {
  const mode = () => (coreMode() === "demo" ? "demo" : "live");
  let pause = 0;
  let before: string | undefined;
  return {
    /** After a check: the next pause, from what it found. */
    checked() {
      const now = outcome;
      if (!now || now.urgent || now.found !== before || pause === 0) pause = BASE_MS[mode()];
      else pause = Math.min(pause * 2, SLOWEST_MS[mode()]);
      before = now?.found;
    },
    /** The pause before the next check. */
    every() {
      const p = pause || BASE_MS[mode()];
      return typeof document !== "undefined" && document.visibilityState !== "visible" ? Math.max(p, HIDDEN_MS) : p;
    },
  };
}

/**
 * Starts the watcher (once, however many callers) and returns its stop. Live, its first check waits for the first
 * balance read (apps/pacing.ts), so it doesn't compete with it. Then it checks every 45 s, slowing to every 5 minutes
 * while nothing changes and nothing is near liquidation (15 s to a minute in demo mode); one check at a time; at once
 * when an account's settings change. While the page is hidden it checks only if protection covers a position (every
 * 2 minutes at most); otherwise the next check goes when the page is shown, if it is due by then.
 */
export function startProtection(): () => void {
  users++;
  if (!stop) {
    outcome = null;
    const pace = pacer();
    poll = startPoll(
      async () => {
        await tick();
        pace.checked();
      },
      pace.every,
      { after: whenBalanceSettled(), whileHidden: () => coreMode() === "live" && !!outcome?.guarding },
    );
    let soon = 0;
    // The settings event also fires on spending (limits.ts records it), and "storage" on any key another tab writes:
    // check again only when the account settings themselves changed, after a pause (a write fires on every change).
    let settings = settingsRaw();
    const changed = (e: Event) => {
      if (e instanceof StorageEvent && e.key !== null && e.key !== SETTINGS_KEY) return;
      window.clearTimeout(soon);
      soon = window.setTimeout(() => {
        const now = settingsRaw();
        if (now === settings) return;
        settings = now;
        poll?.now();
      }, 600);
    };
    window.addEventListener("snap-account-settings", changed);
    window.addEventListener("storage", changed);
    stop = () => {
      poll?.();
      poll = null;
      window.clearTimeout(soon);
      window.removeEventListener("snap-account-settings", changed);
      window.removeEventListener("storage", changed);
    };
  }
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    if (--users === 0 && stop) {
      stop();
      stop = null;
    }
  };
}

/**
 * Runs the watcher while the calling component is mounted. Mount it once where the wallet is unlocked (the wallet
 * app inside WalletGate), so protection keeps working on every page, not only on Home.
 */
export function useProtectionWatcher() {
  useEffect(() => startProtection(), []);
}

/** The watcher's state, kept current. */
export function useProtection(): ProtectionState {
  return useSyncExternalStore(subscribeProtection, protectionState, protectionServerState);
}
