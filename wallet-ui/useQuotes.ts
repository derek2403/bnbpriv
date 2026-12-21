"use client";
// One price poll shared by everything on screen: it runs while something shows prices and the tab is visible.
import { useSyncExternalStore } from "react";

import { loadQuotes, type Quotes } from "./quotes";
import { nymEnabled } from "./snap";

const every = 5000;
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
let timer: ReturnType<typeof setInterval> | undefined;
let busy = false;

async function refresh() {
  if (busy || document.hidden) return;
  busy = true;
  try {
    // The web and phone apps ask their own server. The extension asks the price servers itself when it connects
    // directly; through the Nym mixnet it asks the web app's server instead, as one request rather than about 20 that
    // each time out there (a first request to a host through the mixnet takes 10 to 20 s).
    const extension = location.protocol.endsWith("-extension:");
    const quotes: Quotes =
      extension && !nymEnabled()
        ? await loadQuotes()
        : await fetch(extension ? WEB_QUOTES_URL : "/api/quotes").then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))));
    if (!Object.keys(quotes).length) throw new Error("No prices");
    state = { quotes, live: true };
  } catch {
    state = { quotes: state.quotes ?? {}, live: false };
  }
  busy = false;
  listeners.forEach((l) => l());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    void refresh();
    timer = setInterval(refresh, every);
    document.addEventListener("visibilitychange", refresh);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    clearInterval(timer);
    document.removeEventListener("visibilitychange", refresh);
  };
}

export function useQuotes() {
  return useSyncExternalStore(subscribe, () => state, () => initial);
}
