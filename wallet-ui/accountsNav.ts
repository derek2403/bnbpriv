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
  /** Open that account's "Move to private balance" form. */
  moveBack?: true;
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

/**
 * Opening the gas account (Profile's gas card) from anywhere, e.g. "Top up your gas account" when an account can't pay
 * a network fee. Desktop.tsx listens.
 */
const GAS_EVENT = "snap-open-gas-account";
export function openGasAccount() {
  window.dispatchEvent(new Event(GAS_EVENT));
}
export function onOpenGasAccount(handler: () => void): () => void {
  window.addEventListener(GAS_EVENT, handler);
  return () => window.removeEventListener(GAS_EVENT, handler);
}

/** A NoFeePayerError from the core (by name: the mock and live cores each have the class). */
export const isNoFeePayer = (e: unknown): e is Error & { label?: string } => e instanceof Error && e.name === "NoFeePayerError";

/**
 * Opening "Get test tokens" (the faucet: tBNB and private USDC on testnet) from anywhere, e.g. when nothing can pay a
 * main-account fee. Wallet.tsx listens and opens Home's dialog.
 */
const TOKENS_EVENT = "snap-open-test-tokens";
export function openTestTokens() {
  window.dispatchEvent(new Event(TOKENS_EVENT));
}
export function onOpenTestTokens(handler: () => void): () => void {
  window.addEventListener(TOKENS_EVENT, handler);
  return () => window.removeEventListener(TOKENS_EVENT, handler);
}
