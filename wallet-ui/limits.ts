"use client";
// Per-account settings: spending limits, liquidation protection and alerts, kept on this device by account
// address. The app checks the limits before it signs anything, so a send or a move into a sub-wallet that would go
// over one is refused with a plain reason. Nothing here goes on-chain.
import { useSyncExternalStore } from "react";

export interface AccountSettings {
  /** Main account: the most one transaction may move (a send, or money into a sub-wallet), in dollars. */
  perTransaction: number | null;
  /** Main account: the most moved out in a day. Sub-wallet: the most moved into it in a day. Dollars. */
  perDay: number | null;
  /** Sub-wallet: the most it may hold. A protocol can only reach what is in it. */
  maxBalance: number | null;
  /**
   * Main account: give each SNAP! perps position a hidden stop-loss where its health would fall to `protectAt`, so
   * the keeper closes it before liquidation (protection.ts). The threshold stays encrypted on-chain.
   */
  protection: boolean;
  /** Act when a position's health factor (equity over maintenance margin) falls to this. */
  protectAt: number;
  /** "reduce" closes the position (SnapPerps has no partial close). "top-up" isn't supported on SNAP! perps yet. */
  protectBy: "top-up" | "reduce";
  /** Alert when a position nears liquidation or protection acts. */
  alerts: boolean;
}

export const defaultSettings: AccountSettings = {
  perTransaction: null,
  perDay: null,
  maxBalance: null,
  protection: false,
  protectAt: 1.2,
  protectBy: "reduce",
  alerts: true,
};

const SETTINGS = "snap-account-settings";
const SPENT = "snap-account-spent";
const EVENT = "snap-account-settings";

type Spent = Record<string, { day: string; usd: number }>;

function readRaw(key: string) {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}
function parse<T>(raw: string, fallback: T): T {
  try {
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}
function write(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
  window.dispatchEvent(new Event(EVENT));
}
function subscribe(update: () => void) {
  window.addEventListener("storage", update);
  window.addEventListener(EVENT, update);
  return () => {
    window.removeEventListener("storage", update);
    window.removeEventListener(EVENT, update);
  };
}

const today = () => new Date().toISOString().slice(0, 10);
const id = (address: string) => address.toLowerCase();

export function settingsOf(address: string): AccountSettings {
  const all = parse<Record<string, Partial<AccountSettings>>>(readRaw(SETTINGS), {});
  return { ...defaultSettings, ...all[id(address)] };
}

export function saveSettings(address: string, patch: Partial<AccountSettings>) {
  const all = parse<Record<string, Partial<AccountSettings>>>(readRaw(SETTINGS), {});
  all[id(address)] = { ...all[id(address)], ...patch };
  write(SETTINGS, all);
}

/** Dollars moved today: out of the main account, or into a sub-wallet. */
export function spentToday(address: string) {
  const entry = parse<Spent>(readRaw(SPENT), {})[id(address)];
  return entry && entry.day === today() ? entry.usd : 0;
}

export function recordSpend(address: string, usd: number) {
  // An unknown worth (no price) is never added: one NaN would switch the daily limit off for the rest of the day.
  if (!Number.isFinite(usd) || usd <= 0) return;
  const all = parse<Spent>(readRaw(SPENT), {});
  all[id(address)] = { day: today(), usd: spentToday(address) + usd };
  write(SPENT, all);
}

const money = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });

/** Dollars for `amount` (6 decimals) at `price`; NaN when there is no price, so a limit can't be checked. */
export const worthOf = (amount: bigint, price: number | undefined) => (price && price > 0 ? (Number(amount) / 1e6) * price : NaN);

/** Throws a plain reason if moving `usd` out of the main account would break one of its limits. */
export function checkOutgoing(main: string, usd: number) {
  const s = settingsOf(main);
  // Without a price the worth is unknown: with a limit set, refuse rather than count it as nothing.
  if (!Number.isFinite(usd) && (s.perTransaction !== null || s.perDay !== null)) {
    throw new Error("There's no price for this token right now, so your spending limit can't be checked. Try again later.");
  }
  if (s.perTransaction !== null && usd > s.perTransaction) {
    throw new Error(`That's over your limit of ${money(s.perTransaction)} per transaction. Change it in Profile.`);
  }
  if (s.perDay !== null && spentToday(main) + usd > s.perDay) {
    const left = Math.max(0, s.perDay - spentToday(main));
    throw new Error(`That's over your daily limit of ${money(s.perDay)}. ${money(left)} is left today.`);
  }
}

/** Throws a plain reason if moving `usd` into a sub-wallet holding `balanceUsd` would break its limits. */
export function checkIncoming(sub: string, usd: number, balanceUsd: number) {
  const s = settingsOf(sub);
  // As checkOutgoing: an unknown worth (no price) with a limit set is refused, never counted as nothing.
  if (!Number.isFinite(usd) && (s.maxBalance !== null || s.perDay !== null)) {
    throw new Error("There's no price for this token right now, so this sub-wallet's limit can't be checked. Try again later.");
  }
  if (s.maxBalance !== null && balanceUsd + usd > s.maxBalance) {
    throw new Error(`This sub-wallet can hold at most ${money(s.maxBalance)}. Change it in Profile.`);
  }
  if (s.perDay !== null && spentToday(sub) + usd > s.perDay) {
    const left = Math.max(0, s.perDay - spentToday(sub));
    throw new Error(`That's over this sub-wallet's daily limit of ${money(s.perDay)}. ${money(left)} can go in today.`);
  }
}

/** An account's settings and today's total, kept current across the page. */
export function useAccountSettings(address: string) {
  const raw = useSyncExternalStore(subscribe, () => readRaw(SETTINGS) + "|" + readRaw(SPENT), () => "|");
  void raw;
  return {
    settings: settingsOf(address),
    spent: spentToday(address),
    save: (patch: Partial<AccountSettings>) => saveSettings(address, patch),
  };
}
