"use client";
// When the wallet's background reads run, so the mixnet carries the private balance first and isn't kept busy.
//
// - Start-up order: live, the first read of the private balance (a decryption through the mixnet) goes out alone
//   with the prices and the sub-wallet list. Everything else on Home (positions, platform positions, the gas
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

/** How long one poll's read may hold the next tick back: RUN_CAP_FACTOR intervals, at least RUN_CAP_MIN_MS. */
const RUN_CAP_FACTOR = 4;
const RUN_CAP_MIN_MS = 180_000;

/**
 * Runs `run` every `everyMs`, measured from the end of the last run, so two never overlap. Nothing runs while the
 * page is hidden; when it is shown again, a run that came due meanwhile goes at once. `immediate` (default true)
 * runs once now. Returns the stop.
 */
export function startPoll(run: () => unknown, everyMs: number, { immediate = true }: { immediate?: boolean } = {}): () => void {
  let stopped = false;
  let busy = false;
  let last = immediate ? 0 : Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => void tick(), Math.max(0, ms));
  };
  async function tick() {
    clearTimeout(timer);
    // Hidden: wait for the page to be shown (onShown). Busy: the running read schedules the next one.
    if (stopped || busy || !isVisible()) return;
    busy = true;
    let cap: ReturnType<typeof setTimeout> | undefined;
    try {
      // A read that never settles (a request lost in the mixnet with no timeout) must not stop the polling for good:
      // after RUN_CAP_FACTOR intervals (at least RUN_CAP_MIN_MS) the next tick is scheduled anyway.
      await Promise.race([run(), new Promise((resolve) => (cap = setTimeout(resolve, Math.max(RUN_CAP_MIN_MS, everyMs * RUN_CAP_FACTOR))))]);
    } catch {
      // The caller shows its own errors; the next tick tries again.
    } finally {
      clearTimeout(cap);
      busy = false;
      last = Date.now();
      if (!stopped) schedule(everyMs);
    }
  }
  const onShown = () => {
    if (stopped || busy || !isVisible()) return;
    schedule(everyMs - (Date.now() - last));
  };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onShown);
  if (immediate) void tick();
  else schedule(everyMs);
  return () => {
    stopped = true;
    clearTimeout(timer);
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onShown);
  };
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
