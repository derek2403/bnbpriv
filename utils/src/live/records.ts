import { bytesToHex, concat, hexToBytes, keccak256, toBytes, type Hex } from 'viem';

import type { Address, KeyValueStore } from '../api.ts';
import { deriveAccount, type Session } from '../keys.ts';

/**
 * The wallet's local records (relay tickets, the voucher counter, sub-wallets, receive addresses, requests, swaps,
 * rules), encrypted at rest.
 *
 * They say which addresses belong to this wallet and which deposits are its own, so stored in plain text they
 * would undo the relay's privacy for anyone who copies the device's storage. Each value is sealed with AES-GCM
 * under a key derived from the unlocked phrase, bound to its record name (a sealed value can't be moved to
 * another name). An index of written names, sealed too, lets forget() delete them all.
 */

/** Every record name live mode writes, so forget() can delete them even while locked (the index is unreadable then). */
const NAMES = ['relay', 'voucher', 'subwallets', 'receive', 'requests', 'swaps', 'subrules', 'recovery', 'recoveryscan', 'dapps', 'access', 'protocols', 'gas', 'statecache', 'decrypts'];
const INDEX = 'records';
const keyOf = (what: string, main: Address) => `snap:${what}:${main}`;

/**
 * Who watches which stored record (by its full name, so per wallet), shared by every Records over the same page: the
 * live core's records write the sub-wallets and the fast-open handle (index.ts createFastOpen) reads them, and a
 * watcher on either hears a write through the other. Local only: nothing here touches the network.
 */
const watchers = new Map<string, Set<() => void>>();
function changed(name: string) {
  for (const l of [...(watchers.get(name) ?? [])]) {
    try {
      l();
    } catch {}
  }
}

interface Sealed {
  sealed: 1;
  iv: Hex;
  data: Hex;
}

export interface Records {
  load<T>(what: string, fallback: T): Promise<T>;
  save(what: string, value: unknown): Promise<void>;
  /**
   * Read-modify-write of one record under an in-memory lock, so two updates running at once (two transfers
   * starting together) can't overwrite each other. `change` must not call into the same record.
   */
  update<T>(what: string, fallback: T, change: (value: T) => T): Promise<T>;
  /** Deletes every record of wallet `main` from the device. */
  forget(main: Address): Promise<void>;
  /**
   * Calls `listener` after each write of record `what` of the wallet unlocked now (by any Records on this page), until
   * the returned function is called. It says only that the record changed: load it to see how.
   */
  watch?(what: string, listener: () => void): () => void;
}

export function createRecords(base: KeyValueStore, session: () => Session): Records {
  const keys = new Map<Address, Promise<CryptoKey>>();
  const locks = new Map<string, Promise<unknown>>();
  /** Names already in the index, so most writes skip reading it. */
  const indexed = new Set<string>();

  /** The records key: keccak256 of a domain tag and the voucher branch's first private key (never an address). */
  function cryptoKey(): Promise<CryptoKey> {
    const s = session();
    let key = keys.get(s.main.address);
    if (!key) {
      const secret = deriveAccount(s.phrase, 'voucher', 0).getHdKey().privateKey;
      if (!secret) throw new Error('No private key');
      const raw = new Uint8Array(hexToBytes(keccak256(concat([toBytes('snap-local-records'), secret]))));
      key = crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
      keys.set(s.main.address, key);
    }
    return key;
  }

  /** Runs `fn` after every earlier call holding lock `name` has finished. */
  function locked<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const run = (locks.get(name) ?? Promise.resolve()).then(fn, fn);
    const tail = run.then(() => undefined, () => undefined);
    locks.set(name, tail);
    void tail.then(() => {
      if (locks.get(name) === tail) locks.delete(name);
    });
    return run;
  }

  async function seal(name: string, value: string): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: new Uint8Array(toBytes(name)) },
      await cryptoKey(),
      new TextEncoder().encode(value),
    );
    return JSON.stringify({ sealed: 1, iv: bytesToHex(iv), data: bytesToHex(new Uint8Array(data)) } satisfies Sealed);
  }

  async function read(name: string): Promise<string | null> {
    const raw = await base.get(name);
    if (raw === null) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    const s = parsed as Partial<Sealed> | null;
    if (!s || typeof s !== 'object' || s.sealed !== 1 || !s.iv || !s.data) {
      // Written in plain text by an earlier version: seal it now.
      await write(name, raw);
      return raw;
    }
    try {
      const plain = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: new Uint8Array(hexToBytes(s.iv)), additionalData: new Uint8Array(toBytes(name)) },
        await cryptoKey(),
        new Uint8Array(hexToBytes(s.data)),
      );
      return new TextDecoder().decode(plain);
    } catch {
      throw new Error(`A local record (${name}) could not be decrypted: it was changed or belongs to another wallet`);
    }
  }

  async function write(name: string, value: string) {
    await base.set(name, await seal(name, value));
    changed(name);
    await track(name);
  }

  /** Adds `name` to the wallet's index of written records. */
  async function track(name: string) {
    const index = keyOf(INDEX, session().main.address);
    if (name === index || indexed.has(name)) return;
    await locked(index, async () => {
      const raw = await read(index);
      const names = raw ? (JSON.parse(raw) as string[]) : [];
      if (!names.includes(name)) await base.set(index, await seal(index, JSON.stringify([...names, name])));
      indexed.add(name);
    });
  }

  const parse = <T>(raw: string | null, fallback: T): T => (raw === null ? fallback : (JSON.parse(raw) as T));

  return {
    async load(what, fallback) {
      const name = keyOf(what, session().main.address);
      // Under the lock: the first read of a plain-text record rewrites it sealed, which must not race an update.
      return parse(await locked(name, () => read(name)), fallback);
    },
    async save(what, value) {
      const name = keyOf(what, session().main.address);
      await locked(name, () => write(name, JSON.stringify(value)));
    },
    async update(what, fallback, change) {
      const name = keyOf(what, session().main.address);
      return locked(name, async () => {
        const next = change(parse(await read(name), fallback));
        await write(name, JSON.stringify(next));
        return next;
      });
    },
    async forget(main) {
      const index = keyOf(INDEX, main);
      const names = new Set(NAMES.map((n) => keyOf(n, main)));
      // The index lists every record written, including names added after this list; readable only while unlocked.
      let unlocked = false;
      try {
        unlocked = session().main.address === main;
      } catch {
        unlocked = false;
      }
      if (unlocked) {
        const raw = await read(index).catch(() => null);
        for (const n of raw ? (JSON.parse(raw) as string[]) : []) names.add(n);
      }
      names.add(index);
      for (const n of names) {
        await base.delete(n);
        indexed.delete(n);
      }
      keys.delete(main);
    },
    watch(what, listener) {
      const name = keyOf(what, session().main.address);
      let set = watchers.get(name);
      if (!set) watchers.set(name, (set = new Set()));
      const mine = () => listener();
      set.add(mine);
      return () => {
        const now = watchers.get(name);
        now?.delete(mine);
        if (now && now.size === 0) watchers.delete(name);
      };
    },
  };
}
