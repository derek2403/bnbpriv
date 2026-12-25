"use client";
// Shared Predict.fun markets as web addresses: /#predict=<category slug>. Predict.fun has no public testnet site to
// link to, so the link opens the market in SNAP!. The slug sits in the URL fragment, which browsers never send.

import { WEB_ORIGIN } from "../site.ts";

const SLUG = /^#predict=([\w.-]{1,200})$/;

export function marketUrl(slug: string): string {
  const origin = typeof location !== "undefined" && /^https?:$/.test(location.protocol) ? location.origin : WEB_ORIGIN;
  return `${origin}/#predict=${slug}`;
}

let pending: string | null = null;
const listeners = new Set<() => void>();

/** Takes a market link out of the address bar and keeps its slug for the panel; false when there is none. */
export function takeMarketFromLocation(): boolean {
  if (typeof location === "undefined") return false;
  const slug = SLUG.exec(location.hash)?.[1];
  if (!slug) return false;
  history.replaceState(history.state, "", location.pathname + location.search);
  pending = slug;
  listeners.forEach((f) => f());
  return true;
}

/** The market a link asked for, until the panel has shown it (`clearLinkedMarket`). */
export const linkedMarket = () => pending;
export const clearLinkedMarket = () => {
  pending = null;
};
export function onLinkedMarket(f: () => void) {
  listeners.add(f);
  return () => void listeners.delete(f);
}
