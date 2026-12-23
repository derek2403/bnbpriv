"use client";
// The one source of the accounts' balances (an account is a sub-wallet: an HD address the user named, funded through
// the relay). Every screen that shows an account (the Accounts page, Home's accounts card, an app's account picker and
// its panels) reads it here, so they all show the same numbers and nothing reads the same account twice at once.
//
// - The list: one snap.subWallets.list() in flight at a time, shared. snap.ts loadAccounts seeds it (seedAccounts)
//   from the read it already does at start-up, so opening a screen doesn't read again. Before any read, the first
//   screen that lists accounts (an app's picker, the Accounts page) shows the accounts in the local records at once,
//   with their last-known balances (`stale`), and reads them behind it.
// - One account: snap.subWallets.balancesOf(index), one request naming only that address (the account route: through
//   Nym in Balanced and Maximum). Screens that poll (the app in use, for its active account) read it every 20 to 35 s
//   (doubled in the extension), a new random wait each time, never while the page is hidden.
// - Every account, in the background: one list() every 45 to 90 s (random) while the wallet is in view, never in the
//   same moment as the main account's refresh (noteMainRefresh). Main-account polls never trigger account reads.
// - After an app's own confirmed transaction: applyDeltas moves the amounts at once, then one re-read follows 4 to
//   12 s later to confirm them. Never "wait for the next poll".
// - After a restore (live): each account the recovery scan finds joins the list the moment the scan records it
//   (followRecovery), then is read on its own; `recovering` says the scan's first pass still runs. A list() that
//   started before an account was added here (created, or found) never drops it.
// - Start-up: in Balanced the accounts' reads go through Nym and the main balance goes direct, so they don't compete
//   and the accounts are read at once. In Maximum (everything through Nym) they wait for the first balance read.
// - A read that fails (accountReads.ts settleRead) never wipes what was known: the last balances read here or cached
//   on this device stay, marked as last known. The account is read again on its own 4, 12 and 30 s later (plus a
//   random extra); with nothing known it says "Reading…" meanwhile, and "Unavailable" only after 3 failures in a row
//   (Home's card then offers Retry). Each good read is sealed in the core's cache, so a reload shows it at once.
// - The Nym tunnel reconnecting (in the page: its exit stopped forwarding): a read waits for it rather than fail
//   through it; a read that failed while it was being replaced isn't counted and goes again once it is back
//   (accountReads.ts failedByReconnect). When every attempt failed and the user's Try again brings the tunnel back,
//   the accounts whose reads failed are read again at once.
import { useEffect, useSyncExternalStore } from "react";
import { ASSETS, type AssetSymbol, type Balance, type FeePlan, type SubWallet } from "@snap/utils/mock";

import { failedByReconnect, hasKnownBalances, settleRead, statusOf, UNAVAILABLE_AFTER, type AccountStatus } from "./accountReads";
import { quickList } from "./apps/fastOpen";
import { tokens } from "./data";
import { errorText } from "./errors";
import { clearPlans, notePlan, planOf } from "./gas";
import { networkMode } from "./nym/mode";
import { getTunnelSnapshot, subscribeTunnel, tunnelReconnecting, whenTunnelSettled } from "./nym/tunnel";
import { coreMode, getSnap } from "./snap";
import { jitter, pollEvery, startPoll, whenBalanceSettled, type Poll } from "./apps/pacing";

export type AccountView = SubWallet & {
  totalUsd: number;
  /** Listed from the local records only (seedQuick): its balances haven't been read on this device yet ("Reading…"). */
  pending?: boolean;
};

/** How long a polling screen waits between two reads of the account in use: 20 to 35 s, doubled in the extension. */
const nextPoll = () => pollEvery(jitter(20_000, 15_000));
/** The re-read after an app's own transaction, once the chain has it: 4 to 12 s. */
const nextRecheck = () => jitter(4_000, 8_000);
/** Every account, read again in the background while the wallet is in view: 45 to 90 s, doubled in the extension. */
const nextBackground = () => pollEvery(jitter(45_000, 45_000));
/** An account read never starts this close after the main account's refresh started: it waits 2 to 6 s more. */
const MAIN_GAP_MS = 2_000;
/** A read this recent makes a poller's first read wait for the next interval. */
const FRESH_MS = 10_000;

/**
 * Whether accounts' reads wait for the first main-balance read: only in Maximum, where both go through the one Nym
 * tunnel (and in demo mode never: nothing is waited for).
 */
const waitsForBalance = () => coreMode() === "live" && networkMode() === "maximum";
/** Resolves when accounts' reads may start (at once, or after the first balance read in Maximum). */
const readsMayStart = (): Promise<void> => (waitsForBalance() ? whenBalanceSettled() : Promise.resolve());

let mainRefreshAt = 0;
/** Wallet.tsx: the main account's refresh starts now. Account reads keep clear of it (2 to 6 s). */
export function noteMainRefresh() {
  mainRefreshAt = Date.now();
}
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Waits until no main-account refresh started in the last moment, so an account read never leaves beside it. */
async function clearOfMain() {
  if (Date.now() - mainRefreshAt < MAIN_GAP_MS) await sleep(jitter(2_000, 4_000));
}

interface Entry {
  account: AccountView | null;
  updating: boolean;
  error: string;
  /** When this account was last read successfully (ms since epoch; 0: not yet on this page). */
  readAt: number;
  /** Failed reads in a row (0 after a good one). */
  failures: number;
  flight?: Promise<void>;
  recheck?: ReturnType<typeof setTimeout>;
  /** The read again after a failure (settleRead's retryInMs). */
  retry?: ReturnType<typeof setTimeout>;
  /** Its last read failed while the tunnel was being replaced: read again once the tunnel is back. */
  awaitingTunnel?: boolean;
}

let owner: string | undefined;
let list: AccountView[] | null = null;
let listError = "";
let listFlight: Promise<void> | null = null;
/**
 * When the list was taken from the local records with nothing read yet (0: it came from a read): until every account
 * listed has been read since, the list is `stale` ("Updating your accounts…").
 */
let seededAt = 0;
/** The accounts listed from the records have been queued for their reads (once per records seed). */
let seedReadsQueued = false;
const entries = new Map<number, Entry>();
/**
 * When each account joined the list here without a list() read (created, or found in the records by mergeAccounts):
 * a list() that started before then never drops it (its records were read before the account was in them).
 */
const addedAt = new Map<number, number>();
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
  follow?.stop.abort();
  follow = null;
  recovering = false;
  list = null;
  listError = "";
  seededAt = 0;
  seedReadsQueued = false;
  for (const e of entries.values()) {
    clearTimeout(e.recheck);
    clearTimeout(e.retry);
  }
  entries.clear();
  addedAt.clear();
  planFor.clear();
  planAt.clear();
  clearPlans();
}

const sumUsd = (balances: readonly Balance[]) => balances.reduce((t, b) => t + (b.usd ?? 0), 0);
const toView = (w: SubWallet): AccountView => ({ ...w, apps: w.apps ?? (w.protocol ? [w.protocol] : []), totalUsd: w.totalUsd ?? sumUsd(w.balances) });

function entry(index: number): Entry {
  let e = entries.get(index);
  if (!e) entries.set(index, (e = { account: null, updating: false, error: "", readAt: 0, failures: 0 }));
  return e;
}

/** Puts `view` in place for its account, in its entry and in the list. */
function place(view: AccountView) {
  entry(view.index).account = view;
  if (list) {
    const i = list.findIndex((a) => a.index === view.index);
    list = i >= 0 ? list.map((a, j) => (j === i ? view : a)) : [...list, view].sort((a, b) => a.index - b.index);
  }
}

/** Puts one account's value in place as it is, read or not (created, renamed). */
function put(w: SubWallet, readAt = Date.now()) {
  place(toView(w));
  entry(w.index).readAt = readAt;
}

/**
 * One account's read (balancesOf, or its entry in a list()), against what was shown (settleRead): a good one is put in
 * place and sealed for the next reload; a failed one keeps what was known and schedules the next read. `reconnect`: a
 * failure while the tunnel was being replaced: not counted, read again once the tunnel is back.
 */
function applyRead(w: SubWallet, at = Date.now(), reconnect = false): AccountView {
  const e = entry(w.index);
  const shown = current(w.index);
  const uncounted = reconnect && !!w.balancesError;
  const s = settleRead(shown, toView(w), e.failures, e.readAt, { counted: !uncounted });
  e.failures = s.failures;
  clearTimeout(e.retry);
  e.retry = undefined;
  place(s.view as AccountView);
  if (!w.balancesError) {
    e.readAt = at;
    remember(w, at);
  } else if (uncounted) rereadAfterTunnel(w.index);
  else if (s.retryInMs !== null) scheduleRetry(w.index, s.retryInMs);
  return e.account!;
}

/** The tunnel's state as accountReads.ts reads it. */
const tunnelNow = () => getTunnelSnapshot();

/** Reads account `index` again once the tunnel being replaced is back (or has given up), shown as "Updating…" till then. */
function rereadAfterTunnel(index: number) {
  const e = entry(index);
  if (e.awaitingTunnel) return;
  e.awaitingTunnel = true;
  void whenTunnelSettled().then(() => {
    e.awaitingTunnel = false;
    // Another wallet opened meanwhile (the entries were cleared): nothing to read for this one.
    if (entries.get(index) !== e) return;
    void refreshAccount(index);
  });
}

// The user's Try again brought the tunnel back after every attempt failed: the accounts whose reads failed meanwhile
// are read again now, from a fresh count, rather than at the next background refresh.
let tunnelWasDown = false;
if (typeof window !== "undefined")
  subscribeTunnel(() => {
    const phase = getTunnelSnapshot().phase;
    if (phase === "failed") tunnelWasDown = true;
    else if (phase === "ready" && tunnelWasDown) {
      tunnelWasDown = false;
      const failed: number[] = [];
      for (const [index, e] of entries) {
        if (e.failures === 0 && !e.account?.balancesError) continue;
        clearTimeout(e.retry);
        e.retry = undefined;
        e.failures = 0;
        failed.push(index);
      }
      queueReads(failed);
    }
  });

/** Reads account `index` again after a failure, `ms` plus up to half again later, once the page is in view. */
function scheduleRetry(index: number, ms: number) {
  const e = entry(index);
  clearTimeout(e.retry);
  e.retry = setTimeout(() => {
    e.retry = undefined;
    // Another wallet opened meanwhile (the entries were cleared): nothing to read for this one.
    if (entries.get(index) !== e) return;
    const go = () => void refreshAccount(index);
    if (typeof document === "undefined" || document.visibilityState === "visible") return go();
    const shown = () => {
      if (document.visibilityState !== "visible") return;
      document.removeEventListener("visibilitychange", shown);
      if (entries.get(index) === e) go();
    };
    document.addEventListener("visibilitychange", shown);
  }, jitter(ms, ms / 2));
}

/** The core's sealed cache (live only): each good read is kept there, so a reload lists the account with it at once. */
interface BalancesCache {
  setBalances(b: { index: number; address: `0x${string}`; balances: Balance[]; gas: bigint; at: number }, owner?: `0x${string}`): Promise<void>;
}
function remember(w: SubWallet, at: number) {
  if (coreMode() !== "live") return;
  const main = owner;
  void getSnap()
    .then((snap) => {
      const cache = (snap as unknown as { cache?: Partial<BalancesCache> }).cache;
      // Saved for the wallet it was read for: if another was opened meanwhile, nothing is saved.
      if (!cache?.setBalances || !main || owner !== main) return;
      return cache.setBalances({ index: w.index, address: w.address, balances: w.balances, gas: w.gas, at }, snap.keys.address());
    })
    .catch(() => undefined);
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
export function seedAccounts(seed: SubWallet[], main?: string, startedAt = 0, reconnect = false): void {
  ownedBy(main);
  const now = Date.now();
  listError = "";
  const views = seed.map((w) => {
    const e = entry(w.index);
    if (e.account && e.readAt > startedAt && startedAt > 0) return e.account;
    // A failed entry keeps what was known (records, an earlier read) and is read again on its own (applyRead); one
    // that failed while the tunnel was being replaced, once it is back.
    return applyRead(w, now, reconnect);
  });
  // Accounts added here after this read started (created, or found by a restore's scan meanwhile) stay listed.
  const later = (list ?? []).filter((a) => startedAt > 0 && (addedAt.get(a.index) ?? 0) >= startedAt && !seed.some((w) => w.index === a.index));
  list = later.length ? [...views, ...later].sort((a, b) => a.index - b.index) : views;
  seededAt = 0;
  emit();
}

/**
 * The accounts in the local records (snap.quick.all(), or a restore's scan as it finds them), merged into the list at
 * once and without the network: one not listed yet is added with the balances last cached on this device, else as
 * "Reading…" (pending); one listed keeps its balances and takes the records' name. With nothing listed yet, the records
 * become the list (empty included: list() would read the same records). Returns the indices added, for the caller to
 * read each (refreshAccount).
 */
export function mergeAccounts(records: (SubWallet & { balancesAt?: number })[], main?: string): number[] {
  ownedBy(main);
  const added: number[] = [];
  const now = Date.now();
  let next = list ? [...list] : [];
  let touched = list === null;
  // The records become the list before anything is read: it is shown as last known until each account is read.
  if (list === null) {
    seededAt = now;
    seedReadsQueued = false;
  }
  for (const w of records) {
    const at = next.findIndex((a) => a.index === w.index);
    if (at >= 0) {
      // Listed with nothing known yet (still reading, or its read failed): the balances cached on this device show.
      if (!hasKnownBalances(next[at]) && w.balancesAt !== undefined) {
        const view: AccountView = { ...toView(w), pending: false, ...(next[at]!.balancesError ? { balancesError: next[at]!.balancesError } : {}) };
        next[at] = view;
        entry(w.index).account = view;
        touched = true;
        continue;
      }
      if (next[at]!.label !== w.label) {
        next[at] = { ...next[at]!, label: w.label };
        const e = entries.get(w.index);
        if (e?.account) e.account = { ...e.account, label: w.label };
        touched = true;
      }
      continue;
    }
    const e = entry(w.index);
    if (!e.account) {
      e.account = { ...toView(w), pending: w.balancesAt === undefined };
      e.readAt = 0;
    }
    addedAt.set(w.index, now);
    next.push(e.account);
    added.push(w.index);
    touched = true;
  }
  if (!touched) return added;
  next = next.sort((a, b) => a.index - b.index);
  list = next;
  listError = "";
  emit();
  return added;
}

/**
 * The Accounts page before any list has been read (after a reload or a restore): the accounts in the local records,
 * with the balances last cached on this device, at once and without the network (snap.quick.all()). Only while nothing
 * is listed; returns whether it seeded. The caller then reads each account (refreshAccount).
 */
export function seedQuick(records: (SubWallet & { balancesAt?: number })[], main?: string): boolean {
  ownedBy(main);
  if (list !== null) return false;
  mergeAccounts(records, main);
  return true;
}

/** Accounts waiting for their first read here, one after another (each read names only that account). */
let readQueue: Promise<void> = Promise.resolve();
function queueReads(indices: number[]) {
  if (!indices.length) return;
  // Maximum: after the first balance read (one tunnel carries both). Balanced: at once (the balance goes direct).
  readQueue = readQueue.then(readsMayStart);
  for (const i of indices)
    readQueue = readQueue
      .then(async () => {
        // Read meanwhile (a list() that answered first): not again.
        if (Date.now() - (entries.get(i)?.readAt ?? 0) < FRESH_MS) return;
        await clearOfMain();
        return refreshAccount(i);
      })
      .catch(() => undefined);
}

/**
 * The accounts in the local records (snap.quick.all(), or what a restore's scan has found so far): listed at once
 * (mergeAccounts), then each newly listed one read on its own, one after another.
 */
export function takeRecords(records: (SubWallet & { balancesAt?: number })[], main?: string): void {
  const wasEmpty = list === null;
  const added = mergeAccounts(records, main);
  // The records became the list: every account is queued here (firstList won't queue them again).
  if (wasEmpty && list !== null) seedReadsQueued = true;
  queueReads(added);
}

// ------------------------------------------------------------------ a restore's recovery scan, followed

/** A scan's first pass is said to be running ("Still finding your accounts…") only once it has taken this long. */
const RECOVERING_AFTER_MS = 400;
/** The scan being followed (one per wallet), and whether its first pass still runs. */
let follow: { owner: string; stop: AbortController } | null = null;
let recovering = false;

/**
 * Live, after a restore: every account the recovery scan records joins the list the moment it is saved (snap.quick
 * untilRecovered's onFound: no chain read of its own), then is read on its own. `recovering` is true while the scan's
 * first pass (the accounts' own reads) runs. Once per wallet at a time; nothing to do without a scan pending.
 */
async function followRecovery(): Promise<void> {
  const snap = await getSnap().catch(() => null);
  let main: string;
  try {
    main = snap!.keys.address().toLowerCase();
  } catch {
    return; // locked
  }
  if (follow?.owner === main) return;
  const q = await quickList().catch(() => null);
  if (!q?.untilRecovered || follow?.owner === main) return; // demo mode, or a core without it
  ownedBy(main);
  follow?.stop.abort();
  const me = { owner: main, stop: new AbortController() };
  follow = me;
  const mine = () => follow === me && !me.stop.signal.aborted;
  let settled = false;
  const t = setTimeout(() => {
    if (settled || !mine()) return;
    recovering = true;
    emit();
  }, RECOVERING_AFTER_MS);
  const found = await q
    .untilRecovered({
      // Nothing listed yet: the list read under way (snap.ts loadAccounts) reads these records itself.
      onFound: (records) => mine() && list !== null && takeRecords(records, main),
      signal: me.stop.signal,
    })
    .catch(() => false);
  settled = true;
  clearTimeout(t);
  if (!mine()) return;
  if (found) takeRecords((await q.all?.().catch(() => undefined)) ?? [], main);
  if (follow === me) follow = null;
  if (recovering) {
    recovering = false;
    emit();
  }
}

/** An account just created or renamed here: listed at once (no read), and returned as the store holds it. */
export function addAccount(w: SubWallet): AccountView {
  if (!list?.some((a) => a.index === w.index)) addedAt.set(w.index, Date.now());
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
      // A new route being set up: the reads wait for it rather than fail through it.
      if (tunnelReconnecting()) await whenTunnelSettled();
      const startedAt = Date.now();
      const before = tunnelNow();
      const read = await snap.subWallets.list();
      seedAccounts(read, snap.keys.address(), startedAt, failedByReconnect(before, tunnelNow()));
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
      // A new route being set up: wait for it rather than fail through it.
      if (tunnelReconnecting()) await whenTunnelSettled();
      const before = tunnelNow();
      const w = await snap.subWallets.balancesOf(index);
      applyRead(w, Date.now(), failedByReconnect(before, tunnelNow()));
      entry(index).error = w.balancesError && !entry(index).awaitingTunnel ? "Couldn't refresh" : "";
    } catch (err) {
      // No read at all (locked, no such account): counted as a failed read, what was known stays.
      const was = current(index);
      if (was) applyRead({ ...was, balancesError: errorText(err, "Couldn't read this account's balances") });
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

/** An account was opened (its card expanded, picked in an app): read it now unless it was read a moment ago. */
export function openedAccount(index: number): void {
  if (index < 0 || Date.now() - (entries.get(index)?.readAt ?? 0) < FRESH_MS) return;
  void (async () => {
    await readsMayStart();
    await clearOfMain();
    await refreshAccount(index);
  })().catch(() => undefined);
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
  e.recheck = setTimeout(() => void refreshAccount(index), nextRecheck());
  emit();
}

// ------------------------------------------------------------------ every account, in the background

/** Screens listing accounts that are mounted: the background refresh runs while there is at least one. */
let listUsers = 0;
let background: Poll | null = null;

/** One background refresh of every account: skipped while nothing is listed yet (the first read does it). */
async function backgroundTick() {
  if (list === null || listFlight) return;
  await clearOfMain();
  await reloadAccounts();
}

/** A screen listing accounts mounted: the jittered background refresh runs until the last one unmounts. */
function holdBackground(): () => void {
  listUsers++;
  background ??= startPoll(backgroundTick, nextBackground, { immediate: false, after: readsMayStart() });
  return () => {
    if (--listUsers > 0) return;
    background?.();
    background = null;
  };
}

/**
 * Any screen that lists accounts: with nothing listed yet, the accounts in the local records at once (no network;
 * their last-known balances, `stale`). `read` (an app's picker, the Accounts page): the accounts not read yet are then
 * read now, each on its own, rather than waiting for the start-up list (snap.ts loadAccounts); live in Balanced at
 * once, in Maximum after the first balance read. With no records (demo mode, an older core): one list().
 */
async function firstList(read: boolean): Promise<void> {
  if (list === null && !listFlight) {
    const q = await quickList().catch(() => null);
    const records = await q?.all?.().catch(() => undefined);
    if (records && list === null && !listFlight) {
      let main: string | undefined;
      try {
        main = (await getSnap()).keys.address();
      } catch {
        return; // locked
      }
      if (list === null) mergeAccounts(records, main);
    } else if (!records) {
      await (read ? readsMayStart() : whenBalanceSettled());
      if (list === null && !listFlight) void reloadAccounts();
      return;
    }
  }
  if (read && seededAt > 0 && !seedReadsQueued && list) {
    seedReadsQueued = true;
    queueReads(list.filter((a) => !entries.get(a.index)?.readAt).map((a) => a.index));
  }
}

/**
 * Every account: one snap.subWallets.list() in flight at a time, shared; seeded by snap.ts loadAccounts, or before it
 * from the local records. `read` (an app's picker, the Accounts page): accounts listed from the records only are read
 * at once rather than with the start-up list.
 */
export function useAccountList(opts?: { read?: boolean }): {
  accounts: AccountView[] | null;
  loading: boolean;
  error: string;
  /** A restore's recovery scan is still finding accounts: more can appear (each joins the list as it is found). */
  recovering: boolean;
  /**
   * The accounts shown are the last known on this device (from the local records), being read now: "Updating your
   * accounts…".
   */
  stale: boolean;
  reload(): Promise<void>;
} {
  useSyncExternalStore(subscribeAccounts, getVersion, getServerVersion);
  useEffect(() => void followRecovery(), []);
  useEffect(() => holdBackground(), []);
  const read = !!opts?.read;
  useEffect(() => {
    // Nothing listed yet: the local records at once, then (read) the reads.
    void firstList(read).catch(() => undefined);
  }, [read]);
  // From the records, and some account not read yet on this page (and not given up on: "Unavailable").
  const stale = !!list && seededAt > 0 && list.some((a) => !entries.get(a.index)?.readAt && (entries.get(a.index)?.failures ?? 0) < UNAVAILABLE_AFTER);
  return { accounts: list, loading: !!listFlight, error: list ? "" : listError, recovering, stale, reload: reloadAccounts };
}

/**
 * What Home's accounts card says about account `index`'s balance (accountReads.ts statusOf): read from the store, so
 * call it while subscribed (useAccountList).
 */
export function accountStatus(index: number): AccountStatus {
  const e = entries.get(index);
  // A background list() re-reading an account that reads fine isn't news: "Updating…" only for one not read yet here
  // or whose last read failed.
  const listing = !!listFlight && (!e?.readAt || (e?.failures ?? 0) > 0);
  return statusOf(current(index), { updating: !!e?.updating || !!e?.retry || !!e?.awaitingTunnel || listing, failures: e?.failures ?? 0 });
}

/**
 * Home's Retry, after accounts said "Unavailable": every account read again now (one list(), each account on its own
 * request), from a fresh count of failures.
 */
export function retryAccounts(): Promise<void> {
  for (const e of entries.values()) {
    clearTimeout(e.retry);
    e.retry = undefined;
    e.failures = 0;
  }
  return reloadAccounts();
}

/**
 * One account. With poll: balancesOf(index) every 20 to 35 s (doubled in the extension; a new random wait each time),
 * paused while the page is hidden; only pollers read, everyone shares the value. `updating` always ends, with the new
 * value or `error`.
 */
export function useAccount(index: number | null, opts?: { poll?: boolean }): { account: AccountView | null; updating: boolean; error: string; refresh(): Promise<void> } {
  useSyncExternalStore(subscribeAccounts, getVersion, getServerVersion);
  const poll = !!opts?.poll;
  useEffect(() => {
    if (index === null || index < 0) return;
    if (!poll) {
      // Not polling: read once only when nothing is known about it yet.
      if (!current(index) && list === null && !listFlight) void firstList(false).catch(() => undefined);
      return;
    }
    const fresh = Date.now() - (entries.get(index)?.readAt ?? 0) < FRESH_MS;
    return startPoll(
      async () => {
        await clearOfMain();
        return refreshAccount(index);
      },
      nextPoll,
      { immediate: !fresh, after: readsMayStart() },
    );
  }, [index, poll]);
  const e = index === null ? undefined : entries.get(index);
  return {
    account: index === null || index < 0 ? null : current(index),
    updating: !!e?.updating,
    error: e?.error ?? "",
    refresh: () => (index === null ? Promise.resolve() : refreshAccount(index)),
  };
}
