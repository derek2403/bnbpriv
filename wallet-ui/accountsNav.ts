"use client";
// Opening the Accounts page from anywhere (an app's account picker, "Add funds" when an account lacks a token, Home's
// accounts card) without threading props through every screen: a window event that Desktop.tsx listens for.
import type { AssetSymbol } from "@snap/utils/mock";

/** What the Accounts page should open. */
export interface AccountsRequest {
  /** Open this account (SubWallet.index) on the page; omitted: the list. */
  account?: number;
  /** Open that account's "Add funds" form with these rows (amount as text, may be ""). */
  fund?: { asset: AssetSymbol; amount?: string }[];
  /** Open "Create account", the name prefilled if given. */
  create?: { name?: string };
  /** The app that asked: Back (and "Back to <app>" after funding starts) reopens it. */
  from?: { appId: string; appName: string };
}
const EVENT = "snap-open-accounts";
export function openAccounts(req: AccountsRequest = {}) {
  window.dispatchEvent(new CustomEvent<AccountsRequest>(EVENT, { detail: req }));
}
/** Desktop listens; returns the unsubscribe. */
export function onOpenAccounts(handler: (req: AccountsRequest) => void): () => void {
  const l = (e: Event) => handler((e as CustomEvent<AccountsRequest>).detail ?? {});
  window.addEventListener(EVENT, l);
  return () => window.removeEventListener(EVENT, l);
}
