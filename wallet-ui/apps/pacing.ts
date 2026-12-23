"use client";
// When the wallet's background reads run, so the private balance is read first and the mixnet isn't kept busy.
//
// - Start-up order: live, the first read of the private balance (direct in Balanced, through the mixnet in Maximum)
//   goes out alone with the prices and the sub-wallet list. Everything else on Home (positions, platform positions, the gas
//   account, the public balance, activity) and the background watchers (protection, relay transfers) wait until
//   that read has answered or failed (useAfterBalance), or until BALANCE_WAIT_CAP_MS has passed, so nothing
//   competes with it and nothing ever waits on it for good.
// - Polling (startPoll, usePoll): one read at a time (a tick while the last read still runs is skipped, never
//   queued), nothing while the page, tab or side panel is hidden (the read due meanwhile runs when it is shown
//   again), and slower in the browser extension, whose side panel stays open beside other pages.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

// ------------------------------------------------------------------ start-up order

/** The longest the deferred reads wait for the first balance read (a stalled read must not hold them for good). */
export const BALANCE_WAIT_CAP_MS = 60_000;

// Open by default (demo mode, screens outside the wallet); the wallet closes it as it opens live (startupBegin).
let opened = true;
let fallback: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

/**
 * A wallet is opening: live, the deferred reads wait for its first balance read (startupOpen); in demo mode they run
 * at once. Call it before the wallet's screens first render (a lazy useState initializer), so none starts early.
 */
export function startupBegin(live: boolean) {
  clearTimeout(fallback);
  fallback = undefined;
  const next = !live;
  if (live && typeof window !== "undefined") fallback = setTimeout(startupOpen, BALANCE_WAIT_CAP_MS);
  if (opened !== next) {
    opened = next;
    notify();
  }
  return next;
}

/** The first balance read answered (or failed): the deferred reads may start. */
export function startupOpen() {
  clearTimeout(fallback);
  fallback = undefined;
  if (opened) return;
  opened = true;
  notify();
}

/** Whether the first balance read has answered (or the wait is over). */
export const balanceSettled = () => opened;

/** Resolves once the first balance read has answered (or failed, or the cap passed); at once if it has. */
export function whenBalanceSettled(): Promise<void> {
  if (opened) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      if (!opened) return;
      listeners.delete(done);
      resolve();
    };
    listeners.add(done);
  });
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/**
 * True once the first balance read has answered (or failed, or the cap passed), plus `delayMs`: a stagger, so the
 * deferred reads don't all leave at the same moment either. Stays true after that.
 */
export function useAfterBalance(delayMs = 0): boolean {
  const open = useSyncExternalStore(subscribe, balanceSettled, () => false);
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (!open || late) return;
    if (delayMs <= 0) return setLate(true);
    const t = setTimeout(() => setLate(true), delayMs);
    return () => clearTimeout(t);
  }, [open, late, delayMs]);
  return open && (delayMs <= 0 || late);
}

// ------------------------------------------------------------------ polling

const isVisible = () => typeof document === "undefined" || document.visibilityState === "visible";

/** The browser extension (apps/ext marks its pages): its side panel stays open beside other pages. */
export const onExtension = () => typeof document !== "undefined" && document.documentElement.dataset.surface === "extension";

/** A poll interval, doubled in the extension. */
export const pollEvery = (ms: number) => (onExtension() ? ms * 2 : ms);

/**
 * `ms` plus a random 0 to `spread` ms. Accounts' reads use it (accountStore.ts) so they never run in lockstep with
 * each other or with the main account's polls: through the same Nym exit, reads that always leave together could be
 * tied to one wallet by their timing. Pass it as startPoll's `every` function to draw a new wait after each run.
 */
export const jitter = (ms: number, spread: number) => ms + Math.floor(Math.random() * Math.max(0, spread));

/** How long one poll's read may hold the next tick back: RUN_CAP_FACTOR intervals, at least RUN_CAP_MIN_MS. */
const RUN_CAP_FACTOR = 4;
const RUN_CAP_MIN_MS = 180_000;

export interface PollOptions {
  /** Run once at the start (default true); otherwise the first run is one interval later. */
  immediate?: boolean;
  /** Start only once this has settled (e.g. whenBalanceSettled()): the first run, or the first interval, after it. */
  after?: Promise<unknown>;
  /** Keep running while the page is hidden as long as this says so (read before each run). Default: never. */
  whileHidden?: () => boolean;
}

/** startPoll's stop, which can also ask for a run now. */
export type Poll = (() => void) & {
  /**
   * Runs now (once the start is allowed): after the run under way if there is one, at once otherwise. While the page
   * is hidden, the run goes when it is shown again.
   */
  now: () => void;
};

/**
 * Runs `run` every `every` ms, measured from the end of the last run, so two never overlap. Nothing runs while the
 * page is hidden (unless `whileHidden` says so); when it is shown again, a run that came due meanwhile goes at once.
 * `every` may be a function, asked after each run (and when the page is shown again), for a poll that slows down
 * when nothing changes or wakes up for something due sooner. Returns the stop, with `now()` to run at once.
 */
export function startPoll(run: () => unknown, every: number | (() => number), { immediate = true, after, whileHidden }: PollOptions = {}): Poll {
  const interval = typeof every === "function" ? every : () => every;
  let stopped = false;
  let started = !after;
  let busy = false;
  let again = false;
  let last = immediate ? 0 : Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => void tick(), Math.max(0, ms));
  };
  const mayRun = () => isVisible() || !!whileHidden?.();
  async function tick() {
    clearTimeout(timer);
    // Busy: the running read schedules the next one. Hidden: wait for the page to be shown (onShown), unless
    // whileHidden says to keep going, at the pace `every` gives.
    if (stopped || !started || busy || !mayRun()) return;
    busy = true;
    again = false;
    let cap: ReturnType<typeof setTimeout> | undefined;
    try {
      // A read that never settles (a request lost in the mixnet with no timeout) must not stop the polling for good:
      // after RUN_CAP_FACTOR intervals (at least RUN_CAP_MIN_MS) the next tick is scheduled anyway.
      await Promise.race([run(), new Promise((resolve) => (cap = setTimeout(resolve, Math.max(RUN_CAP_MIN_MS, interval() * RUN_CAP_FACTOR))))]);
    } catch {
      // The caller shows its own errors; the next tick tries again.
    } finally {
      clearTimeout(cap);
      busy = false;
      last = again ? 0 : Date.now();
      if (!stopped) schedule(again ? 0 : interval());
    }
  }
  const onShown = () => {
    if (stopped || !started || busy || !isVisible()) return;
    schedule(interval() - (Date.now() - last));
  };
  const begin = () => {
    if (stopped) return;
    started = true;
    if (immediate || last === 0) void tick();
    else schedule(interval());
  };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onShown);
  if (after) void after.then(begin, begin);
  else begin();
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onShown);
  };
  return Object.assign(stop, {
    now() {
      if (stopped) return;
      last = 0; // due: a hidden page runs it when shown
      if (busy) again = true;
      else if (started) void tick();
    },
  });
}

/**
 * startPoll for a component: polls while mounted and `everyMs` is a number (null pauses it); restarts when `deps`
 * change. `run` may change between renders: the latest one runs.
 */
export function usePoll(run: () => unknown, everyMs: number | null, deps: readonly unknown[] = [], options?: { immediate?: boolean }) {
  const ref = useRef(run);
  ref.current = run;
  const immediate = options?.immediate ?? true;
  useEffect(() => {
    if (everyMs === null) return;
    return startPoll(() => ref.current(), everyMs, { immediate });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [everyMs, immediate, ...deps]);
}
