"use client";
// Opening an in-app platform fast: stale-while-revalidate reads (show the last known value from the core's sealed
// cache at once, refresh behind it: an account's reads through Nym outside Fast) and a prefetch the Apps gallery starts on hover or focus
// (the app's code chunks and the cache, so the panel paints from memory on click).
//
// The cache is the live core's snap.cache (utils/src/live/stateCache.ts). Demo mode and a core without it fall back
// to the plain path: nothing cached, read, show.
import { useCallback, useEffect, useRef, useState } from "react";
import type { AssetSymbol, Balance, Protocol, SubWallet } from "@snap/utils/mock";

import { errorText } from "../errors";
import { getSnap } from "../snap";
import { jitter, startPoll } from "./pacing";

type CacheKind = "state" | "balances" | "panel";
interface Cached<T> {
  value: T;
  savedAt: number;
  ageMs: number;
}
/** The part of utils' StateCache the UI uses (structural, so this file builds before the core exposes it). */
interface UiCache {
  warm(): Promise<void>;
  get<T>(kind: CacheKind, key: string, maxAgeMs?: number): Promise<Cached<T> | undefined>;
  peek<T>(kind: CacheKind, key: string, maxAgeMs?: number): Cached<T> | undefined;
  set(kind: CacheKind, key: string, value: unknown, owner?: string): Promise<void>;
  /** The unlocked wallet (main address), to pass to set() for a read about to start. */
  owner?(): string | undefined;
}

/** Older than this, a cached value is not shown (a week-old position would mislead more than a spinner). */
const SHOW_FOR_MS = 7 * 24 * 60 * 60 * 1000;

/** A sub-wallet from the local records, with its last known balances (balancesAt undefined: never read here). */
export type QuickWallet = SubWallet & { balancesAt?: number };
/** The part of utils' QuickList the UI uses (the live core; demo mode may offer `all` alone). */
export interface UiQuick {
  subWalletsFor?(match: { protocol?: Protocol; name?: string }): Promise<QuickWallet[]>;
  balancesOf?(index: number, prices?: Partial<Record<AssetSymbol, number>>): Promise<{ index: number; balances: Balance[]; gas: bigint; at: number }>;
  /** Every sub-wallet in the records with its last-known balances, no chain read (absent on an older core). */
  all?(): Promise<QuickWallet[]>;
  /**
   * Resolves once a pending recovery scan has recorded the sub-wallets it finds: true if there was one (absent on an
   * older core). `onFound` gets the records' sub-wallets each time the scan records one, until it ends or `signal` aborts.
   */
  untilRecovered?(o?: { onFound?: (list: QuickWallet[]) => void; signal?: AbortSignal }): Promise<boolean>;
}

let cacheNow: UiCache | null = null;
async function cache(): Promise<UiCache | null> {
  const snap = (await getSnap()) as unknown as { cache?: UiCache };
  cacheNow = snap.cache ?? null;
  return cacheNow;
}

/**
 * The live core's records-only sub-wallet list and one-call balance read, or null (demo mode, or a core without
 * them): the caller then uses snap.subWallets.list() as before.
 */
export async function quickList(): Promise<UiQuick | null> {
  const snap = (await getSnap()) as unknown as { quick?: UiQuick; cache?: UiCache };
  if (snap.cache) cacheNow = snap.cache;
  return snap.quick ?? null;
}

/** "just now", "40 s ago", "3 min ago", "2 h ago": how old a shown value is. */
export function agoText(at: number | null | undefined, now = Date.now()): string {
  if (!at) return "";
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 10) return "just now";
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 48 * 3600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

/** Each integrated platform's panel chunk: the same specifiers as ProtocolApp's PANELS, so the bundler shares them. */
const PANEL_CHUNKS: Record<string, () => Promise<unknown>> = {
  pancakeswap: () => import("./protocols/PancakeSwapPanel"),
  aster: () => import("./protocols/AsterPanel"),
  venus: () => import("./protocols/VenusPanel"),
  predictfun: () => import("./protocols/PredictFunPanel"),
  flap: () => import("./protocols/FlapPanel"),
};
const started = new Set<string>();

/**
 * Starts loading what opening app `id` needs: ProtocolApp's chunk, the platform's panel chunk and the cache. Once per
 * app per tab; never throws (a failed prefetch only means the click loads as before). No mixnet traffic: chunks come
 * from the web server, the cache from local storage.
 */
export function prefetchApp(id: string) {
  if (typeof window === "undefined" || started.has(id)) return;
  started.add(id);
  void import("./ProtocolApp").catch(() => started.delete(id));
  void PANEL_CHUNKS[id]?.().catch(() => started.delete(id));
  void cache()
    .then((c) => c?.warm())
    .catch(() => undefined);
}

/**
 * A read shown stale-while-revalidate: the last cached value at once (synchronously when the cache is warm), then
 * `read()` through the mixnet, whose result replaces it and is cached for next time. `key` null pauses it.
 * `stale` is true while what is shown is the cached value; `savedAt` says when that was read.
 */
export function useStaleWhileRevalidate<T>(kind: CacheKind, key: string | null, read: () => Promise<T>, everyMs?: number) {
  const first = key ? cacheNow?.peek<T>(kind, key, SHOW_FOR_MS) : undefined;
  const [value, setValue] = useState<T | null>(first?.value ?? null);
  const [savedAt, setSavedAt] = useState<number | null>(first?.savedAt ?? null);
  const [stale, setStale] = useState(!!first);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);
  const readRef = useRef(read);
  readRef.current = read;
  const keyRef = useRef(key);
  keyRef.current = key;
  /** Whether a fresh read has answered for the current key (then a late cached value must not replace it). */
  const answered = useRef(false);

  const reload = useCallback(async () => {
    if (!key) return;
    const id = ++seq.current;
    setLoading(true);
    try {
      // The wallet this read is for: if another is unlocked by the time it answers, it isn't saved (UiCache.set).
      const c = await cache().catch(() => null);
      const owner = c?.owner?.();
      const v = await readRef.current();
      if (id !== seq.current) return;
      answered.current = true;
      setValue(v);
      setSavedAt(Date.now());
      setStale(false);
      setError("");
      if (c && (!c.owner || owner)) void c.set(kind, key, v, owner);
    } catch (e) {
      if (id === seq.current) setError(errorText(e));
    } finally {
      if (id === seq.current) setLoading(false);
    }
  }, [kind, key]);

  // A new key: show its cached value (from memory, or from the sealed record once read), then refresh.
  useEffect(() => {
    const hit = key ? cacheNow?.peek<T>(kind, key, SHOW_FOR_MS) : undefined;
    setValue(hit?.value ?? null);
    setSavedAt(hit?.savedAt ?? null);
    setStale(!!hit);
    setError("");
    answered.current = false;
    if (key && !hit) {
      void cache()
        .then((c) => c?.get<T>(kind, key, SHOW_FOR_MS))
        .then((c) => {
          // Only while the fresh read hasn't answered and the key is still this one.
          if (c && !answered.current && keyRef.current === key) {
            setValue(c.value);
            setSavedAt(c.savedAt);
            setStale(true);
          }
        })
        .catch(() => undefined);
    }
    void reload();
  }, [kind, key, reload]);

  // One read at a time (a tick while the last read runs is skipped) and none while the page is hidden. A panel's
  // reads name its account (through Nym outside Fast): each wait is drawn anew, up to half an interval longer, so they
  // never line up with the main account's polls or another panel's.
  useEffect(() => {
    if (!everyMs || !key) return;
    return startPoll(reload, () => jitter(everyMs, everyMs / 2), { immediate: false });
  }, [everyMs, key, reload]);

  return { value, stale, savedAt, error, loading, reload };
}
