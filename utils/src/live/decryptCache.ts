import { keccak256, toBytes } from 'viem';

import type { Address, Hex } from '../api.ts';
import type { Session } from '../keys.ts';
import type { Records } from './records.ts';

/**
 * What a user decryption already learned, kept on the device so the next one skips Zama's relayer (live/zama.ts):
 *
 * - values: a confidential balance (or any encrypted value) is a handle, and a handle always decrypts to the same
 *   value, so handle -> cleartext is kept per reader, owner and contract. An unchanged balance after a reload is read
 *   without any decryption request.
 * - permits: the transport key pair and the signed EIP-712 decryption permit, for the day the permit is valid, so a
 *   new page doesn't make and sign them again.
 *
 * Both are per-user secrets (cleartext balances; a key pair and permit that let their holder decrypt this user's
 * values until the permit expires), so they live in the wallet's sealed local records (live/records.ts: AES-GCM under
 * a key from the unlocked phrase), in one record, and the entries are found by a hash of (reader, owner, contract,
 * handle), so even the sealed record names no address. forget() deletes it with the rest.
 *
 * Best effort: a locked wallet, a record that won't decrypt or a full store means "nothing cached" and never an error,
 * so a decryption falls back to asking the relayer.
 */

/** The record name (add it to records.ts NAMES so forget() deletes it even while locked). */
export const DECRYPT_CACHE_RECORD = 'decrypts';

/** A key pair and signed permit as @fhevm/sdk serializes them (serializeTransportKeyPair, serializeSignedDecryptionPermit). */
export interface StoredPermit {
  keyPair: { publicKey: string; privateKey: string; tkmsVersion?: string };
  permit: unknown;
  /** When it stops being usable (ms since epoch). */
  expires: number;
}

export interface DecryptCache {
  /** The unlocked wallet's main address (undefined while locked): pass it to remember() for a read about to start. */
  owner(): Address | undefined;
  /** The cleartext known for each key (from valueKey), undefined where unknown. */
  values(keys: readonly string[]): Promise<(bigint | undefined)[]>;
  /** Keeps decrypted values. `owner`: the wallet unlocked when the read began (nothing is saved if another one is now). */
  remember(entries: readonly (readonly [string, bigint])[], owner?: Address): Promise<void>;
  /** The permit saved under `key` (from permitKey), if it is still valid. */
  permit(key: string): Promise<StoredPermit | undefined>;
  savePermit(key: string, permit: StoredPermit, owner?: Address): Promise<void>;
  /** Forgets a permit the relayer would not take. */
  dropPermit(key: string): Promise<void>;
  /** Forgets the in-memory copy of every wallet (call on lock); the sealed record stays. */
  clear(): void;
}

const lower = (s: string) => s.toLowerCase();
/** 16 bytes of keccak256: entries are found by it, so the record holds no address or handle in its keys. */
const digest = (s: string) => keccak256(toBytes(s)).slice(0, 34);

/** The cache key of `handle` of `contract` decrypted by `reader` (with `owner`: values `owner` gave `reader` access to). */
export function valueKey(reader: Address, owner: Address | undefined, contract: Address, handle: Hex): string {
  return digest(`v1|${lower(reader)}|${lower(owner ?? '')}|${lower(contract)}|${lower(handle)}`);
}

/** The cache key of `reader`'s permit over `contracts` (with `owner`: a delegated permit). */
export function permitKey(reader: Address, owner: Address | undefined, contracts: readonly Address[]): string {
  return digest(`p1|${lower(reader)}|${lower(owner ?? '')}|${contracts.map(lower).sort().join(',')}`);
}

/** Values kept per wallet: the most recently used win (about 60 bytes each once sealed). */
const MAX_VALUES = 256;
/** Permits kept per wallet (a few KB each: the transport private key is large). */
const MAX_PERMITS = 16;

interface Doc {
  v: 1;
  /** key -> [decimal value, last used (ms)]. */
  values: Record<string, [string, number]>;
  permits: Record<string, StoredPermit & { at: number }>;
}
const EMPTY: Doc = { v: 1, values: {}, permits: {} };
const valid = (doc: Doc | null | undefined): Doc =>
  doc && doc.v === 1 && doc.values && typeof doc.values === 'object' && doc.permits && typeof doc.permits === 'object' ? doc : EMPTY;

class WalletChanged extends Error {}

interface Slot {
  values: Map<string, { value: bigint; at: number }>;
  permits: Map<string, StoredPermit & { at: number }>;
  ready: Promise<void>;
}

export function createDecryptCache(
  d: {
    /** The wallet's records, or a getter for them (createLive makes them after the Zama client). */
    records: Pick<Records, 'load' | 'update'> | (() => Pick<Records, 'load' | 'update'>);
    session: () => Session;
  },
  opts: { now?: () => number; maxValues?: number; maxPermits?: number } = {},
): DecryptCache {
  const now = opts.now ?? Date.now;
  const maxValues = opts.maxValues ?? MAX_VALUES;
  const maxPermits = opts.maxPermits ?? MAX_PERMITS;
  const records = () => (typeof d.records === 'function' ? d.records() : d.records);
  const mem = new Map<Address, Slot>();

  const mainOf = (): Address | undefined => {
    try {
      return d.session().main.address;
    } catch {
      return undefined; // locked
    }
  };

  function slot(main: Address): Slot {
    let s = mem.get(main);
    if (!s) {
      const values: Slot['values'] = new Map();
      const permits: Slot['permits'] = new Map();
      const ready = Promise.resolve()
        .then(() => records().load<Doc>(DECRYPT_CACHE_RECORD, EMPTY))
        .then((raw) => {
          const doc = valid(raw);
          for (const [k, e] of Object.entries(doc.values)) {
            if (!Array.isArray(e) || typeof e[0] !== 'string' || !/^\d+$/.test(e[0]) || typeof e[1] !== 'number') continue;
            // A value remembered while this was loading is newer: keep it.
            if ((values.get(k)?.at ?? -1) < e[1]) values.set(k, { value: BigInt(e[0]), at: e[1] });
          }
          for (const [k, p] of Object.entries(doc.permits)) {
            if (p && typeof p.expires === 'number' && p.keyPair && !permits.has(k)) permits.set(k, p);
          }
        })
        .catch(() => undefined);
      s = { values, permits, ready };
      mem.set(main, s);
    }
    return s;
  }

  /** The newest `max` entries by `at`. */
  function newest<T>(entries: [string, T][], at: (t: T) => number, max: number): [string, T][] {
    return entries.sort((a, b) => at(b[1]) - at(a[1])).slice(0, max);
  }

  /**
   * Writes this wallet's memory into its sealed record, merged with what is there (another tab may have added
   * entries): the newer of each entry wins, then the record is trimmed. If another wallet was unlocked meanwhile,
   * nothing is written.
   */
  async function write(main: Address, drop: string[] = []) {
    const s = slot(main);
    try {
      await records().update<Doc>(DECRYPT_CACHE_RECORD, EMPTY, (raw) => {
        if (mainOf() !== main) throw new WalletChanged();
        const doc = valid(raw);
        const t = now();
        const values = { ...doc.values };
        for (const [k, e] of s.values) if (!values[k] || values[k]![1] < e.at) values[k] = [e.value.toString(), e.at];
        const permits = { ...doc.permits };
        for (const [k, p] of s.permits) if (!permits[k] || permits[k]!.at < p.at) permits[k] = p;
        for (const k of drop) delete permits[k];
        return {
          v: 1,
          values: Object.fromEntries(newest(Object.entries(values), (e) => e[1], maxValues)),
          permits: Object.fromEntries(newest(Object.entries(permits).filter(([, p]) => p.expires > t), (p) => p.at, maxPermits)),
        };
      });
    } catch {
      // Best effort (locked, switched wallet, storage full): the memory copy still serves this page.
    }
    // Memory doesn't grow past what the record keeps either.
    if (s.values.size > maxValues) {
      const kept = new Map(newest([...s.values], (e) => e.at, maxValues));
      s.values.clear();
      for (const [k, e] of kept) s.values.set(k, e);
    }
  }

  return {
    owner: mainOf,
    async values(keys) {
      const main = mainOf();
      if (!main) return keys.map(() => undefined);
      const s = slot(main);
      await s.ready;
      const t = now();
      return keys.map((k) => {
        const e = s.values.get(k);
        if (!e) return undefined;
        e.at = t; // used: kept over older entries (saved with the next write)
        return e.value;
      });
    },
    async remember(entries, owner) {
      const main = mainOf();
      if (!main || entries.length === 0 || (owner !== undefined && owner !== main)) return;
      const s = slot(main);
      await s.ready;
      const t = now();
      for (const [k, value] of entries) s.values.set(k, { value, at: t });
      await write(main);
    },
    async permit(key) {
      const main = mainOf();
      if (!main) return undefined;
      const s = slot(main);
      await s.ready;
      const p = s.permits.get(key);
      return p && p.expires > now() ? p : undefined;
    },
    async savePermit(key, permit, owner) {
      const main = mainOf();
      if (!main || (owner !== undefined && owner !== main)) return;
      const s = slot(main);
      await s.ready;
      s.permits.set(key, { ...permit, at: now() });
      await write(main);
    },
    async dropPermit(key) {
      const main = mainOf();
      if (!main) return;
      const s = slot(main);
      await s.ready;
      s.permits.delete(key);
      await write(main, [key]);
    },
    clear() {
      mem.clear();
    },
  };
}
