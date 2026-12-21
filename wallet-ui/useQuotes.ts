"use client";
// One price poll shared by everything on screen: it runs while something shows prices and the tab is visible.
import { useSyncExternalStore } from "react";

import { loadQuotes, type Quotes } from "./quotes";

const every = 5000;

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
    // The extension asks the price servers itself; the web and phone apps go through their own server.
    const quotes: Quotes = location.protocol.endsWith("-extension:")
      ? await loadQuotes()
      : await fetch("/api/quotes").then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))));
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
