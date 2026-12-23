"use client";
// The one source of the accounts' balances (an account is a sub-wallet: an HD address the user named, funded through
// the relay). Every screen that shows an account (the Accounts page, Home's accounts card, an app's account picker and
// its panels) reads it here, so they all show the same numbers and nothing reads the same account twice at once.
//
// - The list: one snap.subWallets.list() in flight at a time, shared. snap.ts loadAccounts seeds it (seedAccounts)
//   from the read it already does at start-up, so opening a screen doesn't read again.
// - One account: snap.subWallets.balancesOf(index), one request naming only that address. Screens that poll (the app
//   in use, for its active account) read it every 20 s (40 s in the extension), never while the page is hidden.
// - After an app's own confirmed transaction: applyDeltas moves the amounts at once, then one re-read follows ~3 s
//   later to confirm them. Never "wait for the next poll".
import { useEffect, useSyncExternalStore } from "react";
import { ASSETS, type AssetSymbol, type Balance, type FeePlan, type SubWallet } from "@snap/utils/mock";

import { tokens } from "./data";
import { errorText } from "./errors";
import { clearPlans, notePlan, planOf } from "./gas";
import { getSnap } from "./snap";
import { pollEvery, startPoll, whenBalanceSettled } from "./apps/pacing";

export type AccountView = SubWallet & {
  totalUsd: number;
  /** Listed from the local records only (seedQuick): its balances haven't been read on this device yet ("Reading…"). */
  pending?: boolean;
};

/** How often the account in use is read while a screen polls it (doubled in the extension). */
const POLL_MS = 20_000;
/** The re-read after an app's own transaction, once the chain has it. */
const RECHECK_MS = 3_000;
/** A read this recent makes a poller's first read wait for the next interval. */
const FRESH_MS = 10_000;

interface Entry {
  account: AccountView | null;
  updating: boolean;
  error: string;
  /** When this account was last read (ms since epoch). */
  readAt: number;
  flight?: Promise<void>;
  recheck?: ReturnType<typeof setTimeout>;
}

let owner: string | undefined;
let list: AccountView[] | null = null;
let listError = "";
let listFlight: Promise<void> | null = null;
const entries = new Map<number, Entry>();
let version = 0;
const listeners = new Set<() => void>();

function emit() {
  version++;
  for (const l of [...listeners]) {
    try {
      l();
    } catch {}
  }
}

export function subscribeAccounts(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
const getVersion = () => version;
const getServerVersion = () => 0;

/** Another wallet was opened on this page: nothing read for the last one may show. */
function ownedBy(address: string | undefined) {
  if (!address || address.toLowerCase() === owner) return;
  owner = address.toLowerCase();
  list = null;
  listError = "";
  for (const e of entries.values()) clearTimeout(e.recheck);
  entries.clear();
  planFor.clear();
  planAt.clear();
  clearPlans();
}

const sumUsd = (balances: readonly Balance[]) => balances.reduce((t, b) => t + (b.usd ?? 0), 0);
const toView = (w: SubWallet): AccountView => ({ ...w, apps: w.apps ?? (w.protocol ? [w.protocol] : []), totalUsd: w.totalUsd ?? sumUsd(w.balances) });

function entry(index: number): Entry {
  let e = entries.get(index);
  if (!e) entries.set(index, (e = { account: null, updating: false, error: "", readAt: 0 }));
  return e;
}

/** Puts one account's read in place, in its entry and in the list. */
function put(w: SubWallet, readAt = Date.now()) {
  const view = toView(w);
  const e = entry(w.index);
  e.account = view;
  e.readAt = readAt;
  if (list) {
    const i = list.findIndex((a) => a.index === w.index);
    list = i >= 0 ? list.map((a, j) => (j === i ? view : a)) : [...list, view].sort((a, b) => a.index - b.index);
  }
}

/** The account as last read (the poller's read, else the list's). */
function current(index: number): AccountView | null {
  return entries.get(index)?.account ?? list?.find((a) => a.index === index) ?? null;
}

/**
 * For snap.ts loadAccounts: the list it just read, so no screen reads it again at start-up. `main`: the wallet it was
 * read for. `startedAt`: when that read started; an account read or changed since (an app's poll, applyDeltas) keeps
 * its newer value.
 */
export function seedAccounts(seed: SubWallet[], main?: string, startedAt = 0): void {
  ownedBy(main);
  const now = Date.now();
  listError = "";
  const views = seed.map((w) => {
    const e = entry(w.index);
    if (e.account && e.readAt > startedAt && startedAt > 0) return e.account;
    e.account = toView(w);
    e.readAt = now;
    return e.account;
  });
  list = views;
  emit();
}

/**
 * The Accounts page before any list has been read (after a reload or a restore): the accounts in the local records,
 * with the balances last cached on this device, at once and without the network (snap.quick.all()). Only while nothing
 * is listed; returns whether it seeded. The caller then reads each account (refreshAccount).
 */
export function seedQuick(records: (SubWallet & { balancesAt?: number })[], main?: string): boolean {
  ownedBy(main);
  if (list !== null) return false;
  list = records
    .map((w) => {
      const e = entry(w.index);
      if (!e.account) {
        e.account = { ...toView(w), pending: w.balancesAt === undefined };
        e.readAt = 0;
      }
      return e.account;
    })
    .sort((a, b) => a.index - b.index);
  emit();
  return true;
}

/** An account just created or renamed here: listed at once (no read), and returned as the store holds it. */
export function addAccount(w: SubWallet): AccountView {
  put(w, entries.get(w.index)?.readAt || Date.now());
  if (!list) list = [toView(w)];
  emit();
  return current(w.index)!;
}

/** Every account, read again (one list() at a time, shared by every caller). */
export function reloadAccounts(): Promise<void> {
  if (listFlight) return listFlight;
  const flight = (async () => {
    try {
      const snap = await getSnap();
      ownedBy(snap.keys.address());
      const startedAt = Date.now();
      const read = await snap.subWallets.list();
      seedAccounts(read, snap.keys.address(), startedAt);
    } catch (e) {
      listError = errorText(e, "Couldn't read your accounts.");
    } finally {
      listFlight = null;
      emit();
    }
  })();
  listFlight = flight;
  emit();
  return flight;
}

/** Read one account now (one balancesOf). Calls while a read runs share it. */
export function refreshAccount(index: number): Promise<void> {
  if (index < 0) return Promise.resolve();
  const e = entry(index);
  if (e.flight) return e.flight;
  e.updating = true;
  const flight = (async () => {
    try {
      const snap = await getSnap();
      ownedBy(snap.keys.address());
      const w = await snap.subWallets.balancesOf(index);
      put(w);
      entry(index).error = w.balancesError ? "Couldn't refresh" : "";
    } catch {
      entry(index).error = "Couldn't refresh";
    } finally {
      const now = entry(index);
      now.updating = false;
      now.flight = undefined;
      emit();
    }
  })();
  e.flight = flight;
  emit();
  return flight;
}

// ------------------------------------------------------------------ how each account pays its network fees

/** The balance read (Entry.readAt) each account's fee plan was last read for, when, and the read in flight. */
const planFor = new Map<number, number>();
const planAt = new Map<number, number>();
/** A screen showing an account reads its plan again after its balances changed, at most this often. */
const PLAN_EVERY_MS = 60_000;
const planFlights = new Map<number, Promise<void>>();

/**
 * Reads how account `index` pays its network fees now (snap.sponsor.plan: from the balances the core cached, no sheet)
 * into gas.ts, so gasCoveredFor answers at once. One read per account at a time.
 */
export function loadPlan(index: number): Promise<void> {
  if (index < 0) return Promise.resolve();
  const running = planFlights.get(index);
  if (running) return running;
  const readAt = entries.get(index)?.readAt ?? 0;
  const flight = (async () => {
    try {
      const snap = await getSnap();
      const plan = await snap.sponsor.plan(index);
      notePlan(index, plan);
      planFor.set(index, readAt);
      planAt.set(index, Date.now());
    } catch {
      // Unknown: gasCoveredFor falls back to the gas station switch.
    } finally {
      planFlights.delete(index);
      emit();
    }
  })();
  planFlights.set(index, flight);
  return flight;
}

/**
 * Reads every fee plan already shown again (the "Cover network fees automatically" switch or the gas account changed):
 * a card never keeps saying the gas account pays after the switch went off.
 */
export function reloadPlans(): void {
  for (const index of [...planFor.keys()]) void loadPlan(index);
}

/** Account `index`'s fee plan (its card's "Network fees: …" line), read again whenever its balances were. */
export function useFeePlan(index: number | null): FeePlan | undefined {
  useSyncExternalStore(subscribeAccounts, getVersion, getServerVersion);
  const readAt = index === null ? 0 : (entries.get(index)?.readAt ?? 0);
  useEffect(() => {
    if (index === null || index < 0) return;
    if (planOf(index) && (planFor.get(index) === readAt || Date.now() - (planAt.get(index) ?? 0) < PLAN_EVERY_MS)) return;
    void loadPlan(index);
  }, [index, readAt]);
  return index === null || index < 0 ? undefined : planOf(index);
}

/** The price of one unit of `asset`: from what the account's balance was valued at, else the prices last loaded. */
function unitPrice(asset: AssetSymbol, was?: Balance): number | null {
  const decimals = ASSETS[asset]?.decimals ?? 6;
  if (was && was.usd !== null && was.amount > 0n) return was.usd / (Number(was.amount) / 10 ** decimals);
  return tokens.find((t) => t.symbol === asset)?.price ?? null;
}

/**
 * After the app's own confirmed transaction: what moved (SNAP assets only, in each asset's units; negative when it
 * left), applied at once with dollar values re-priced, then one balancesOf re-read about 3 s later.
 */
export function applyDeltas(index: number, deltas: { asset: AssetSymbol; amount: bigint }[]): void {
  if (index < 0) return;
  const was = current(index);
  if (!was) {
    void refreshAccount(index);
    return;
  }
  const balances = was.balances.map((b) => ({ ...b }));
  let gas = was.gas;
  for (const d of deltas) {
    if (!d.amount) continue;
    let b = balances.find((x) => x.asset === d.asset);
    const price = unitPrice(d.asset, b);
    if (!b) balances.push((b = { asset: d.asset, amount: 0n, usd: 0 }));
    b.amount = b.amount + d.amount > 0n ? b.amount + d.amount : 0n;
    const decimals = ASSETS[d.asset]?.decimals ?? 6;
    b.usd = price === null ? null : (Number(b.amount) / 10 ** decimals) * price;
    // BNB's balance counts native BNB (what pays fees) and WBNB: a BNB move is taken as native here; the re-read settles it.
    if (d.asset === "BNB") {
      const wei = d.amount * 10n ** BigInt(18 - decimals);
      gas = gas + wei > 0n ? gas + wei : 0n;
    }
  }
  const kept = balances.filter((b) => b.asset === "USDC" || b.amount > 0n);
  const e = entry(index);
  e.account = { ...was, balances: kept, gas, totalUsd: sumUsd(kept) };
  e.readAt = Date.now();
  if (list) list = list.map((a) => (a.index === index ? e.account! : a));
  clearTimeout(e.recheck);
  e.recheck = setTimeout(() => void refreshAccount(index), RECHECK_MS);
  emit();
}

/** Every account: one snap.subWallets.list() in flight at a time, shared; seeded by snap.ts loadAccounts. */
export function useAccountList(): { accounts: AccountView[] | null; loading: boolean; error: string; reload(): Promise<void> } {
  useSyncExternalStore(subscribeAccounts, getVersion, getServerVersion);
  useEffect(() => {
    // Live, the private balance is read first at start-up; the list (normally seeded by then) waits for it.
    let live = true;
    void whenBalanceSettled().then(() => {
      if (live && list === null && !listFlight) void reloadAccounts();
    });
    return () => {
      live = false;
    };
  }, []);
  return { accounts: list, loading: !!listFlight, error: list ? "" : listError, reload: reloadAccounts };
}

/**
 * One account. With poll: balancesOf(index) every 20 s (40 s in the extension), paused while the page is hidden;
 * only pollers read, everyone shares the value. `updating` always ends, with the new value or `error`.
 */
export function useAccount(index: number | null, opts?: { poll?: boolean }): { account: AccountView | null; updating: boolean; error: string; refresh(): Promise<void> } {
  useSyncExternalStore(subscribeAccounts, getVersion, getServerVersion);
  const poll = !!opts?.poll;
  useEffect(() => {
    if (index === null || index < 0) return;
    if (!poll) {
      // Not polling: read once only when nothing is known about it yet.
      if (!current(index) && list === null && !listFlight)
        void whenBalanceSettled().then(() => {
          if (list === null && !listFlight) void reloadAccounts();
        });
      return;
    }
    const fresh = Date.now() - (entries.get(index)?.readAt ?? 0) < FRESH_MS;
    return startPoll(() => refreshAccount(index), pollEvery(POLL_MS), { immediate: !fresh, after: whenBalanceSettled() });
  }, [index, poll]);
  const e = index === null ? undefined : entries.get(index);
  return {
    account: index === null || index < 0 ? null : current(index),
    updating: !!e?.updating,
    error: e?.error ?? "",
    refresh: () => (index === null ? Promise.resolve() : refreshAccount(index)),
  };
}
