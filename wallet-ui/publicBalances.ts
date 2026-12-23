"use client";
// The main account's public balances: the tokens at its address, native tBNB included (BNB is native tBNB plus WBNB),
// beside its private (encrypted) ones. Home's assets list, the allocation chart and the total balance all show this one
// read. It is the main account's own read path: snap.balances.public() with no address names only the main address and
// goes in one batched request on the main route (direct in Balanced, through Nym in Maximum), never beside an account's
// address. Read once Home's first balance has answered (the caller's `enabled`), again after an action (`refresh`) and
// every minute while in view (pacing.ts usePoll: never while hidden, slower in the extension).
import { useState } from "react";
import { ASSETS, type AssetSymbol, type Balance } from "@snap/utils/mock";

import { pollEvery, usePoll } from "./apps/pacing";
import { tokens, type Account } from "./data";
import { getSnap } from "./snap";

/** How often the public balances are read again while Home is in view (doubled in the extension). */
const EVERY_MS = 60_000;

/** The last read, by main address: going back to Home shows it at once. */
let last: { owner: string; balances: Balance[] } | null = null;

/**
 * The main account's public balances, or null until the first read answers (or when it failed and nothing was read
 * before). `owner`: the main address (empty while unknown: nothing is read).
 */
export function usePublicBalances(owner: string, refresh: number, enabled: boolean): Balance[] | null {
  const key = owner.toLowerCase();
  const [read, setRead] = useState<{ owner: string; balances: Balance[] } | null>(() => (last && last.owner === key ? last : null));
  usePoll(
    async () => {
      const snap = await getSnap();
      const balances = await snap.balances.public();
      // public() reads the wallet open now: if another was opened meanwhile, this read isn't `owner`'s.
      let now = "";
      try {
        now = snap.keys.address().toLowerCase();
      } catch {}
      if (now !== key) return;
      last = { owner: key, balances };
      setRead(last);
    },
    enabled && key ? pollEvery(EVERY_MS) : null,
    [key, refresh],
  );
  return read && read.owner === key ? read.balances : null;
}

/** One public holding as Home lists it: the token, how much, and its dollar value (0 where no price is known). */
export interface PublicHolding {
  symbol: AssetSymbol;
  amount: number;
  value: number;
}

/** Every token held publicly, in the core's asset order: anything above zero, tBNB dust included (it is public too). */
export function publicHoldings(balances: readonly Balance[] | null | undefined): PublicHolding[] {
  return (balances ?? [])
    .filter((b) => b.amount > 0n)
    .map((b) => ({ symbol: b.asset, amount: Number(b.amount) / 10 ** (ASSETS[b.asset]?.decimals ?? 6), value: b.usd ?? 0 }));
}

/** A public row in Home's assets opens its details under the asset's name plus this (Wallet.tsx's dialog). */
export const PUBLIC_ROW = " · Public";

/** `owner`'s public holdings as last read on this page (none if not read yet): for a public row's details. */
export function lastPublicHoldings(owner: string): PublicHolding[] {
  return last && last.owner === owner.toLowerCase() ? publicHoldings(last.balances) : [];
}

/** The public part of the main account, for the allocation chart and the totals: `publicOf` is the main account's address. */
export type PublicPart = Account & { publicOf: string };

/** The main account's public balances as an account the chart and totals add up (values in the order of `tokens`). */
export function publicPart(main: Account, balances: readonly Balance[]): PublicPart {
  const values = tokens.map(() => 0);
  for (const h of publicHoldings(balances)) {
    const i = tokens.findIndex((t) => t.symbol === h.symbol);
    if (i >= 0) values[i] = (values[i] ?? 0) + h.value;
  }
  return { name: `${main.name} · public`, address: `${main.address}:public`, values, publicOf: main.address };
}

export const isPublicPart = (a: Account): a is PublicPart => typeof (a as Partial<PublicPart>).publicOf === "string";
