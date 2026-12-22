import type { Address, Balance, LastKnownBalances } from '../api.ts';
import type { Session } from '../keys.ts';
import type { ProtocolKey, ProtocolState } from '../protocols/types.ts';
import type { Records } from './records.ts';

/**
 * The last thing each screen read, kept so an app opens at once from it while the fresh read goes through the mixnet
 * (stale-while-revalidate): each platform's last ProtocolState per sub-wallet, each sub-wallet's last balances, any
 * other panel read (Aster's account, Venus's pool) under 'panel', and the main account's last private balances under
 * 'main' (balances.lastKnown()).
 *
 * Stored in the wallet's sealed local records (live/records.ts: per wallet, AES-GCM under a key from the unlocked
 * phrase), in one record, so it is as private at rest as the sub-wallet list itself and forget() deletes it with the
 * rest. A copy is kept in memory per wallet, so after the first read (warm()) a screen can peek() synchronously.
 *
 * Best effort: a locked wallet, a record that won't decrypt or a full store gives "nothing cached" and never an error,
 * so a screen falls back to its plain loading path.
 */

/** The record name (add it to records.ts NAMES so forget() deletes it even while locked). */
export const STATE_CACHE_RECORD = 'statecache';

/** state: a platform's ProtocolState. balances: a sub-wallet's balances. panel: any other panel read. main: the main account's own reads (MAIN_PRIVATE_KEY). */
export type CacheKind = 'state' | 'balances' | 'panel' | 'main';

/** Under kind 'main': the main account's private balances as balances.private() last read them (balances.lastKnown()). */
export const MAIN_PRIVATE_KEY = 'private';

/** A cached value, how old it is and when it was saved (ms since epoch). */
export interface Cached<T> {
  value: T;
  savedAt: number;
  ageMs: number;
}

/** One sub-wallet's balances as balancesOf (live/quickList.ts) read them. */
export interface SubWalletBalances {
  index: number;
  address: Address;
  /** USDC always, then every other asset it holds, in the asset's own units (as SubWallet.balances). */
  balances: Balance[];
  /** BNB for gas, in wei (as SubWallet.gas). */
  gas: bigint;
  /** When it was read (ms since epoch). */
  at: number;
}

export interface StateCache {
  /** Loads this wallet's cache into memory (once); after it, peek() answers synchronously. */
  warm(): Promise<void>;
  get<T = unknown>(kind: CacheKind, key: string, maxAgeMs?: number): Promise<Cached<T> | undefined>;
  /** From memory only (undefined before warm() has finished or while locked). */
  peek<T = unknown>(kind: CacheKind, key: string, maxAgeMs?: number): Cached<T> | undefined;
  /**
   * Saves `value` for this wallet. `owner`: the wallet (main address, from owner()) that was unlocked when the read
   * began; when another one is unlocked by now, nothing is saved, so a read of wallet A never lands in wallet B's cache.
   */
  set(kind: CacheKind, key: string, value: unknown, owner?: Address): Promise<void>;
  /** The unlocked wallet's main address (undefined while locked): pass it to set() for a read about to start. */
  owner(): Address | undefined;
  /** Milliseconds since `key` was saved, or undefined when nothing is cached. */
  age(kind: CacheKind, key: string): Promise<number | undefined>;
  /** Drops one entry, or every entry of `kind`. */
  drop(kind: CacheKind, key?: string): Promise<void>;
  /** Forgets the in-memory copy of every wallet (call on lock); the sealed record stays. */
  clear(): void;

  getState(protocol: ProtocolKey, subWallet: number, maxAgeMs?: number): Promise<Cached<ProtocolState> | undefined>;
  peekState(protocol: ProtocolKey, subWallet: number, maxAgeMs?: number): Cached<ProtocolState> | undefined;
  setState(protocol: ProtocolKey, state: ProtocolState, owner?: Address): Promise<void>;
  getBalances(index: number, maxAgeMs?: number): Promise<Cached<SubWalletBalances> | undefined>;
  peekBalances(index: number, maxAgeMs?: number): Cached<SubWalletBalances> | undefined;
  setBalances(b: SubWalletBalances, owner?: Address): Promise<void>;
}

export const stateKey = (protocol: ProtocolKey, subWallet: number) => `${protocol}:${subWallet}`;
export const balancesKey = (index: number) => String(index);

/** Entries kept per kind: the newest win (a wallet with many sub-wallets doesn't grow the record without end). */
const MAX_PER_KIND = 64;
/** Entries older than this are dropped on the next write. */
const MAX_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

interface Entry {
  at: number;
  value: unknown;
}
interface Doc {
  v: 1;
  entries: Partial<Record<CacheKind, Record<string, Entry>>>;
}
const EMPTY: Doc = { v: 1, entries: {} };
const KINDS: readonly CacheKind[] = ['state', 'balances', 'panel', 'main'];
const id = (kind: CacheKind, key: string) => `${kind}\u0000${key}`;

/** JSON has no bigint: each becomes {"$bigint": "123"} on the way in and a bigint again on the way out. */
export function encodeValue(v: unknown): unknown {
  if (typeof v === 'bigint') return { $bigint: v.toString() };
  if (Array.isArray(v)) return v.map(encodeValue);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) if (x !== undefined && typeof x !== 'function') out[k] = encodeValue(x);
    return out;
  }
  return v;
}

export function decodeValue(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(decodeValue);
  if (v && typeof v === 'object') {
    const keys = Object.keys(v);
    const tag = (v as { $bigint?: unknown }).$bigint;
    if (keys.length === 1 && typeof tag === 'string' && /^-?\d+$/.test(tag)) return BigInt(tag);
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = decodeValue(x);
    return out;
  }
  return v;
}

/** Keeps the newest MAX_PER_KIND entries younger than MAX_KEEP_MS. */
function prune(entries: Record<string, Entry>, now: number, max: number): Record<string, Entry> {
  const kept = Object.entries(entries)
    .filter(([, e]) => e && typeof e.at === 'number' && now - e.at < MAX_KEEP_MS)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, max);
  return Object.fromEntries(kept);
}

class WalletChanged extends Error {}

export function createStateCache(
  d: { records: Pick<Records, 'load' | 'update'>; session: () => Session },
  opts: { now?: () => number; maxPerKind?: number } = {},
): StateCache {
  const now = opts.now ?? Date.now;
  const maxPerKind = opts.maxPerKind ?? MAX_PER_KIND;
  /** Per wallet: decoded entries and the promise of their first load from the sealed record. */
  const mem = new Map<Address, { entries: Map<string, Entry>; ready: Promise<void> }>();

  const mainOf = (): Address | undefined => {
    try {
      return d.session().main.address;
    } catch {
      return undefined; // locked
    }
  };

  function slot(main: Address) {
    let s = mem.get(main);
    if (!s) {
      const entries = new Map<string, Entry>();
      const ready = d.records
        .load<Doc>(STATE_CACHE_RECORD, EMPTY)
        .then((doc) => {
          for (const kind of KINDS) {
            for (const [key, e] of Object.entries(doc?.entries?.[kind] ?? {})) {
              if (!e || typeof e.at !== 'number') continue;
              const k = id(kind, key);
              // A set() that ran while this was loading is newer: keep it.
              if ((entries.get(k)?.at ?? -1) < e.at) entries.set(k, { at: e.at, value: decodeValue(e.value) });
            }
          }
        })
        .catch(() => undefined);
      s = { entries, ready };
      mem.set(main, s);
    }
    return s;
  }

  function fromMemory<T>(main: Address, kind: CacheKind, key: string, maxAgeMs?: number): Cached<T> | undefined {
    const e = mem.get(main)?.entries.get(id(kind, key));
    if (!e) return undefined;
    const ageMs = Math.max(0, now() - e.at);
    if (maxAgeMs !== undefined && ageMs > maxAgeMs) return undefined;
    return { value: e.value as T, savedAt: e.at, ageMs };
  }

  /** Changes the sealed record of wallet `main` only: if another wallet was unlocked meanwhile, writes nothing. */
  async function write(main: Address, change: (doc: Doc) => Doc) {
    try {
      await d.records.update<Doc>(STATE_CACHE_RECORD, EMPTY, (doc) => {
        if (mainOf() !== main) throw new WalletChanged();
        return change(doc && doc.v === 1 && doc.entries ? doc : EMPTY);
      });
    } catch {
      // Best effort (locked, switched wallet, storage full): the memory copy still serves this tab.
    }
  }

  const cache: StateCache = {
    async warm() {
      const main = mainOf();
      if (main) await slot(main).ready;
    },
    async get<T>(kind: CacheKind, key: string, maxAgeMs?: number) {
      const main = mainOf();
      if (!main) return undefined;
      await slot(main).ready;
      return fromMemory<T>(main, kind, key, maxAgeMs);
    },
    peek<T>(kind: CacheKind, key: string, maxAgeMs?: number) {
      const main = mainOf();
      return main ? fromMemory<T>(main, kind, key, maxAgeMs) : undefined;
    },
    async set(kind, key, value, owner) {
      const main = mainOf();
      if (!main || (owner !== undefined && owner !== main)) return;
      const s = slot(main);
      const at = now();
      const encoded = encodeValue(value);
      // A copy, so a screen changing its own object later doesn't change what is cached.
      s.entries.set(id(kind, key), { at, value: decodeValue(encoded) });
      await write(main, (doc) => ({
        v: 1,
        entries: { ...doc.entries, [kind]: prune({ ...(doc.entries[kind] ?? {}), [key]: { at, value: encoded } }, at, maxPerKind) },
      }));
    },
    async age(kind, key) {
      return (await cache.get(kind, key))?.ageMs;
    },
    async drop(kind, key) {
      const main = mainOf();
      if (!main) return;
      const s = slot(main);
      await s.ready;
      for (const k of [...s.entries.keys()]) if (key === undefined ? k.startsWith(id(kind, '')) : k === id(kind, key)) s.entries.delete(k);
      await write(main, (doc) => {
        const entries = { ...doc.entries };
        if (key === undefined) delete entries[kind];
        else if (entries[kind]) {
          const { [key]: _gone, ...rest } = entries[kind]!;
          entries[kind] = rest;
        }
        return { v: 1, entries };
      });
    },
    clear() {
      mem.clear();
    },
    owner: mainOf,

    getState: (p, i, maxAgeMs) => cache.get<ProtocolState>('state', stateKey(p, i), maxAgeMs),
    peekState: (p, i, maxAgeMs) => cache.peek<ProtocolState>('state', stateKey(p, i), maxAgeMs),
    setState: (p, s, owner) => cache.set('state', stateKey(p, s.subWallet), s, owner),
    getBalances: (i, maxAgeMs) => cache.get<SubWalletBalances>('balances', balancesKey(i), maxAgeMs),
    peekBalances: (i, maxAgeMs) => cache.peek<SubWalletBalances>('balances', balancesKey(i), maxAgeMs),
    setBalances: (b, owner) => cache.set('balances', balancesKey(b.index), b, owner),
  };
  return cache;
}

/**
 * balances.private() and balances.lastKnown() over a cache: `read` is the plain private-balance read. Each successful
 * read is saved under ('main', MAIN_PRIVATE_KEY) for the wallet it began under (one that finishes after another wallet
 * was unlocked is not saved), once per read however many screens shared it; a failed read leaves the last one.
 */
export function keepPrivateBalances(cache: Pick<StateCache, 'owner' | 'set' | 'get'>, read: () => Promise<Balance[]>) {
  let saving: Promise<Balance[]> | undefined;
  return {
    privateBalances(): Promise<Balance[]> {
      const owner = cache.owner();
      const p = read();
      if (p !== saving) {
        saving = p;
        void p.then((b) => cache.set('main', MAIN_PRIVATE_KEY, b, owner), () => undefined);
      }
      return p;
    },
    async lastKnown(): Promise<LastKnownBalances | null> {
      const c = await cache.get<Balance[]>('main', MAIN_PRIVATE_KEY);
      return c && Array.isArray(c.value) ? { balances: c.value, savedAt: c.savedAt, ageMs: c.ageMs } : null;
    },
  };
}
