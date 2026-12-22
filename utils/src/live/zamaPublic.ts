import {
  decodeFunctionResult,
  encodeFunctionData,
  encodeFunctionResult,
  toFunctionSelector,
  type Abi,
  type DecodeFunctionResultParameters,
  type EncodeFunctionResultParameters,
  type Hex,
  type PublicClient,
} from 'viem';

import type { KeyValueStore } from '../api.ts';

/**
 * Zama's public chain data, read once per device instead of once per page (live/zama.ts).
 *
 * Before every first decryption on a page, @fhevm/sdk reads the FHEVM host contracts one after another: the version
 * of the ACL, InputVerifier, KMSVerifier and ProtocolConfig, then the current KMS context, then that context's signers
 * and threshold. Before the first encryption it checks Zama's key against KMSGeneration on Ethereum Sepolia (the chain
 * id, the version, the active key and CRS ids, their materials). Through the Nym mixnet each read is a round trip of a
 * second or more. None of it names the user, and it changes only when Zama upgrades or rotates its keys.
 *
 * This wraps the viem client the SDK is given (its public options: the SDK reads through `readContract`, `call` and
 * `getChainId`), so those reads are answered from a copy kept on the device for a day, unsealed (public chain data, no
 * user in it). Anything else (the ACL's persistAllowed, which names the user) goes to the chain as before.
 *
 * If something read from an earlier page turns out stale (Zama rotated its KMS signers or its key, so a decryption or
 * an encryption fails), zama.ts calls clear() and tries once more with fresh reads.
 */

/** Where the copy is kept in the device's store. */
export const PUBLIC_READS_KEY = 'snap:zama:public';
/** How long a read is reused. */
export const PUBLIC_READS_TTL_MS = 24 * 3_600_000;

/** Which reads of a chain may be kept: per contract, the function selectors (undefined: all of its functions). */
export interface PublicReadRules {
  chainId: number;
  contracts: { address: string; selectors?: readonly Hex[] }[];
  /** Also keep the answer to eth_chainId (the SDK checks the Sepolia RPC is Sepolia before reading KMSGeneration). */
  chainIdCheck?: boolean;
  /**
   * Reads the SDK makes next, one after another: on any miss they are fetched at once alongside it (one multicall),
   * so a first page doesn't pay a round trip for each. A prefetch that fails is simply not kept.
   */
  prefetch?: { address: string; data: Hex }[];
}

export interface PublicReads {
  /**
   * `client` with readContract, call and getChainId answering `rules`' reads from the copy (fetched through `client`
   * when missing or expired, and saved). Every other method is the client's own.
   */
  wrap<C extends PublicClient>(client: C, rules: PublicReadRules): C;
  /** Whether a value used on this page came from an earlier page (so a failure may be stale data). */
  fromDevice(): boolean;
  /** Forgets every read, here and on the device. */
  clear(): Promise<void>;
}

/** The selector of `getVersion()`, the one ACL read kept (the ACL's others name a user or a handle). */
export const GET_VERSION_SELECTOR = toFunctionSelector('function getVersion()');

type Entry = { data: Hex; at: number; stored?: boolean };
interface Doc {
  v: 1;
  /** key -> [result hex, saved at (ms)]. */
  reads: Record<string, [Hex, number]>;
}

const lower = (s: string) => s.toLowerCase();

/** The window.localStorage of a browser page (the apps pass their store; this is only the fallback). */
function localStore(): KeyValueStore | undefined {
  try {
    const ls = (globalThis as { localStorage?: Storage }).localStorage;
    if (!ls) return undefined;
    return {
      get: async (k) => ls.getItem(k),
      set: async (k, v) => ls.setItem(k, v),
      delete: async (k) => ls.removeItem(k),
    };
  } catch {
    return undefined;
  }
}

export function createPublicReads(opts: { store?: KeyValueStore; now?: () => number; ttlMs?: number } = {}): PublicReads {
  const store = opts.store ?? localStore();
  const now = opts.now ?? Date.now;
  const ttl = opts.ttlMs ?? PUBLIC_READS_TTL_MS;
  const mem = new Map<string, Entry>();
  const inflight = new Map<string, Promise<Hex>>();
  let usedStored = false;
  let generation = 0;

  const parse = (raw: string | null): Doc['reads'] => {
    try {
      const doc = raw ? (JSON.parse(raw) as Doc) : undefined;
      return doc && doc.v === 1 && doc.reads && typeof doc.reads === 'object' ? doc.reads : {};
    } catch {
      return {};
    }
  };
  const fresh = (at: number) => at <= now() + 60_000 && now() - at < ttl;

  let loaded: Promise<void> | undefined;
  const load = () =>
    (loaded ??= (async () => {
      if (!store) return;
      try {
        const reads = parse(await store.get(PUBLIC_READS_KEY));
        for (const [k, e] of Object.entries(reads)) {
          if (!Array.isArray(e) || typeof e[0] !== 'string' || !/^0x[0-9a-f]*$/i.test(e[0]) || typeof e[1] !== 'number') continue;
          if (fresh(e[1]) && !mem.has(k)) mem.set(k, { data: e[0], at: e[1], stored: true });
        }
      } catch {
        // best effort: nothing kept
      }
    })());

  /** Saves the memory copy, merged with what another tab may have saved meanwhile. Coalesced. */
  let saving: Promise<void> | undefined;
  let again = false;
  function save() {
    if (!store) return;
    if (saving) {
      again = true;
      return;
    }
    const gen = generation;
    saving = (async () => {
      try {
        const reads = parse(await store.get(PUBLIC_READS_KEY));
        if (gen !== generation) return;
        const out: Doc['reads'] = {};
        for (const [k, e] of Object.entries(reads)) if (Array.isArray(e) && typeof e[1] === 'number' && fresh(e[1])) out[k] = e;
        for (const [k, e] of mem) if (!out[k] || out[k]![1] < e.at) out[k] = [e.data, e.at];
        await store.set(PUBLIC_READS_KEY, JSON.stringify({ v: 1, reads: out } satisfies Doc));
      } catch {
        // best effort
      } finally {
        saving = undefined;
        if (again) {
          again = false;
          save();
        }
      }
    })();
  }

  /**
   * The kept answer for `key`, else `fetch()`'s (one fetch shared by every caller meanwhile), kept for next time.
   * `onMiss` runs just before a fetch, in the same tick.
   */
  async function read(key: string, fetch: () => Promise<Hex>, onMiss?: () => void): Promise<Hex> {
    await load();
    const hit = mem.get(key);
    if (hit && fresh(hit.at)) {
      if (hit.stored) usedStored = true;
      return hit.data;
    }
    let p = inflight.get(key);
    if (!p) {
      onMiss?.();
      const gen = generation;
      p = fetch().then((data) => {
        if (gen === generation) {
          mem.set(key, { data, at: now() });
          save();
        }
        return data;
      });
      const mine = p;
      inflight.set(key, mine);
      void mine.then(
        () => inflight.get(key) === mine && inflight.delete(key),
        () => inflight.get(key) === mine && inflight.delete(key),
      );
    }
    return p;
  }

  function cacheable(rules: PublicReadRules, to: string | undefined, data: Hex | undefined): boolean {
    if (!to || !data || data.length < 10) return false;
    const c = rules.contracts.find((x) => lower(x.address) === lower(to));
    if (!c) return false;
    return !c.selectors || c.selectors.some((s) => lower(s) === lower(data.slice(0, 10)));
  }

  return {
    wrap(client, rules) {
      const keyOf = (to: string, data: Hex) => `${rules.chainId}|${lower(to)}|${lower(data)}`;
      const known = (key: string) => {
        const e = mem.get(key);
        return (e && fresh(e.at)) || inflight.has(key);
      };
      const prefetch = () => {
        for (const x of rules.prefetch ?? []) {
          const key = keyOf(x.address, x.data);
          if (known(key)) continue;
          read(key, async () => (await client.call({ to: x.address as Hex, data: x.data })).data ?? '0x').catch(() => undefined);
        }
      };
      type ReadParams = Parameters<PublicClient['readContract']>[0];
      type CallParams = Parameters<PublicClient['call']>[0];
      const readContract = async (params: ReadParams) => {
        let data: Hex | undefined;
        try {
          data = encodeFunctionData(params as never);
        } catch {
          data = undefined;
        }
        if (!cacheable(rules, params.address, data) || (params as { blockNumber?: unknown; blockTag?: unknown }).blockNumber !== undefined) {
          return client.readContract(params);
        }
        const p = params as unknown as { abi: Abi; functionName: string };
        const hex = await read(keyOf(params.address as string, data!), async () =>
          encodeFunctionResult({ abi: p.abi, functionName: p.functionName, result: await client.readContract(params) } as EncodeFunctionResultParameters),
          prefetch,
        );
        return decodeFunctionResult({ abi: p.abi, functionName: p.functionName, data: hex } as DecodeFunctionResultParameters);
      };
      const call = async (params: CallParams) => {
        const plain = !params.account && params.value === undefined && params.blockNumber === undefined && !params.stateOverride;
        if (!plain || !cacheable(rules, params.to ?? undefined, params.data)) return client.call(params);
        const data = await read(keyOf(params.to!, params.data!), async () => (await client.call(params)).data ?? '0x', prefetch);
        return { data: data === '0x' ? undefined : data };
      };
      const getChainId = async () => {
        if (!rules.chainIdCheck) return client.getChainId();
        const hex = await read(`${rules.chainId}|eth_chainId`, async () => `0x${(await client.getChainId()).toString(16)}` as Hex);
        return Number(BigInt(hex));
      };
      // A copy of the client with three reads replaced: viem's actions are closures over the original, so the rest
      // (and every other read) still go through `client`.
      return { ...client, readContract, call, getChainId } as unknown as typeof client;
    },
    fromDevice: () => usedStored,
    async clear() {
      generation++;
      mem.clear();
      inflight.clear();
      usedStored = false;
      loaded = Promise.resolve();
      try {
        await store?.delete(PUBLIC_READS_KEY);
      } catch {
        // best effort
      }
    },
  };
}
