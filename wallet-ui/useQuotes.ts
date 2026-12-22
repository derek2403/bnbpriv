"use client";
// One price poll shared by everything on screen: it runs while something shows prices and the tab is visible.
import { useEffect, useSyncExternalStore } from "react";

import { balanceSettled, whenBalanceSettled } from "./apps/pacing";
import { loadQuotes, type Quotes } from "./quotes";
import { nymEnabled } from "./snap";

/**
 * How often prices are read. The web and phone apps ask their own server (same origin, no mixnet): every 10 s. The
 * extension asks over the network: every 30 s directly, every 60 s through the Nym mixnet, where each request shares
 * the tunnel with the wallet's own reads. A screen trading at the shown price (the stock order form) asks for the
 * fast pace while it is open: 10 s.
 */
const EVERY_MS = { local: 10_000, extension: 30_000, mixnet: 60_000, fast: 10_000 };
/** A price request that hasn't answered by then is given up (the poll must never stop on a lost request). */
const REQUEST_TIMEOUT_MS = 45_000;
/** The web app's quotes route (apps/web), for the extension when its requests go through the mixnet. */
const WEB_QUOTES_URL = "https://snapwallet.xyz/api/quotes";

interface LiveQuotes {
  /** `null` until the first answer. After a failed poll the last prices stay, with `live` off. */
  quotes: Quotes | null;
  live: boolean;
}
const initial: LiveQuotes = { quotes: null, live: false };
let state = initial;
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | undefined;
let busy = false;
let lastAt = 0;
/** Screens asking for the fast pace right now. */
let fastCount = 0;
/** A first read is waiting for the wallet's first balance read. */
let deferred = false;

const onExtension = () => location.protocol.endsWith("-extension:");
const throughMixnet = () => onExtension() && nymEnabled();
const interval = () => (fastCount > 0 ? EVERY_MS.fast : !onExtension() ? EVERY_MS.local : nymEnabled() ? EVERY_MS.mixnet : EVERY_MS.extension);

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("Prices took too long")), ms);
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });
}

function schedule() {
  clearTimeout(timer);
  if (!listeners.size) return;
  timer = setTimeout(() => void refresh(), Math.max(0, interval() - (Date.now() - lastAt)));
}

async function refresh() {
  if (busy || document.hidden || !listeners.size) return;
  // Through the mixnet, the first price read waits for the wallet's first balance read (apps/pacing), so it doesn't
  // compete with it for the tunnel; the screens show the bundled prices meanwhile.
  if (throughMixnet() && !balanceSettled()) {
    if (!deferred) {
      deferred = true;
      void whenBalanceSettled().then(() => {
        deferred = false;
        void refresh();
      });
    }
    return;
  }
  busy = true;
  try {
    // The web and phone apps ask their own server. The extension asks the price servers itself when it connects
    // directly; through the Nym mixnet it asks the web app's server instead, as one request rather than about 20 that
    // each time out there (a first request to a host through the mixnet takes 10 to 20 s).
    const extension = onExtension();
    const quotes: Quotes = await withTimeout(
      extension && !nymEnabled()
        ? loadQuotes()
        : fetch(extension ? WEB_QUOTES_URL : "/api/quotes", { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }).then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status))))),
      REQUEST_TIMEOUT_MS + 5_000,
    );
    if (!Object.keys(quotes).length) throw new Error("No prices");
    state = { quotes, live: true };
  } catch {
    state = { quotes: state.quotes ?? {}, live: false };
  } finally {
    busy = false;
    lastAt = Date.now();
  }
  listeners.forEach((l) => l());
  schedule();
}

/** Shown again: read now if a read came due while hidden, else keep the schedule. */
function onVisible() {
  if (!document.hidden) schedule();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    void refresh();
    document.addEventListener("visibilitychange", onVisible);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", onVisible);
  };
}

/** The shared prices. `fast`: this screen trades at the shown price, so read them every 10 s while it is open. */
export function useQuotes(options?: { fast?: boolean }) {
  const fast = !!options?.fast;
  useEffect(() => {
    if (!fast) return;
    fastCount++;
    schedule();
    return () => {
      fastCount--;
      schedule();
    };
  }, [fast]);
  return useSyncExternalStore(subscribe, () => state, () => initial);
}
