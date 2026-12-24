import type { Address, KeysApi, KeyValueStore, Protocol, Snap, SnapConfig } from './api.ts';
import { createKeys, memoryStore, type Session } from './keys.ts';
import { createLive } from './live/index.ts';
import { createDapps } from './live/dapp.ts';
import { createQuickList, type QuickList } from './live/quickList.ts';
import { createRecords } from './live/records.ts';
import { createStateCache, keepPrivateBalances, STATE_CACHE_RECORD, stateKey, type StateCache } from './live/stateCache.ts';
import { createMock } from './mock.ts';
import { createMockSnap } from './mock-entry.ts';
import { createProtocolPositionsReader, withProtocolPositions, type ProtocolPositionsReader } from './protocols/positions.ts';
import { mainPlatformsIn } from './protocols/registry.ts';
import type { ProtocolAdapters, ProtocolKey, ProtocolsApi } from './protocols/types.ts';

export * from './api.ts';
export {
  MAIN_ACCOUNT,
  NotBuiltYetError,
  PROTOCOL_KEYS,
  ProtocolHttpError,
  type ActionResult as ProtocolActionResult,
  type EnsureFundsResult,
  type KnownContract,
  type ProtocolAdapter,
  type ProtocolAdapters,
  type ProtocolCategory,
  type ProtocolKey,
  type ProtocolMeta,
  type ProtocolPosition,
  type ProtocolState,
  type ProtocolsApi,
  type TokenAmount,
} from './protocols/types.ts';
export { formatAmount, parseAmount } from './amounts.ts';
export {
  ASSETS,
  BATCHERS,
  BRANCH,
  CHAIN_ID,
  CONTRACTS,
  EXPLORER_URL,
  RELAY_ASSETS,
  RELAY_LIST,
  STOCKS,
  STOCK_LIST,
  ZAMA_RELAYER_URL,
  bscTestnet,
  explorerAddressUrl,
  explorerBase,
  explorerTxUrl,
  isAssetSymbol,
  isTxHash,
  relayAt,
  relayOf,
  stocksFrom,
  type RelayDeployment,
  type StockDeployment,
} from './chain.ts';
export { deriveAccount, isValidPhrase, memoryStore, voucherSecret } from './keys.ts';
export { KNOWN_CONTRACTS, contractName } from './confirm.ts';
export { fundManySteps, fundingAmountText, relayDetail, returnManySteps, type FundingPlan } from './funding.ts';
export { DRIP_STEP, GAS_DOMAIN, GAS_TYPES, SPONSOR_STEP } from './gas.ts';
export { feeText, planText } from './sponsor.ts';
export { createZama, type DecryptItem, type Zama } from './live/zama.ts';
export { bindingOf, relayInfo, ticketRelay } from './live/relay.ts';
export { SWEEP_FEE, sweepFeeOf } from './live/receive.ts';
export { equity, fromTriggers, liquidationPrice, payoutAt, riskOf, toTriggers } from './live/perps.ts';
export { MAIN_PRIVATE_KEY, STATE_CACHE_RECORD, stateKey, type CacheKind, type Cached, type StateCache, type SubWalletBalances } from './live/stateCache.ts';
export { matchesApp, readBalancesOnce, type AppMatch, type QuickList, type QuickSubWallet } from './live/quickList.ts';
export { allProtocolPositions, countedTotals, createProtocolPositionsReader, withProtocolPositions, type PlatformPosition } from './protocols/positions.ts';

/** The live core: a Snap plus what opens an app fast (the sealed last-read cache and the records-only sub-wallet list). */
export type LiveSnap = Snap & { cache: StateCache; quick: QuickList };

export class NotLiveYetError extends Error {
  constructor(what: string) {
    super(`${what} is not connected to BNB testnet yet; use mode 'mock' for now`);
    this.name = 'NotLiveYetError';
  }
}

/**
 * Creates the wallet core. Keys are real in both modes (generated and encrypted on this device).
 * In 'live' mode, areas that are not connected to the chain yet throw `NotLiveYetError`.
 */
export function createSnap(config: SnapConfig): Snap {
  const store = config.storage ?? memoryStore();
  const keys = createKeys(store);
  const session = () => keys.session();
  // Only for the shape of areas not live yet (notLiveYet): never runs, so it gets no confirmation hook.
  const mock = createMock({ session, speed: config.mockSpeed ?? 1 }).areas;
  const { session: _session, storedAddress, ...publicKeys } = keys;
  if (config.mode === 'mock') return createMockSnap(config);

  // Live: the areas connected to BNB testnet so far, over the shape of the rest (which throws until connected).
  const pending = notLiveYet(mock);
  const live = createLive({ config, session, store });
  const fast = createFastOpen(store, session, live);
  const liveKeys: KeysApi = {
    ...publicKeys,
    lock() {
      // The decrypted copy of the last reads goes with the session (the sealed record stays for the next unlock), and
      // so does the kept read of the platform positions.
      fast.clear();
      live.clearDecrypts();
      publicKeys.lock();
    },
    async restore(phrase, passcode) {
      const result = await keys.restore(phrase, passcode);
      // Find the used sub-wallets, receive addresses and voucher count again, so none is reused (in the background:
      // whatever hands one out waits for it).
      await live.afterRestore();
      return result;
    },
    async forget() {
      // The wallet's local records go too: they say which addresses and transfers are its own.
      const main = await storedAddress();
      if (main) {
        await live.forgetRecords(main);
        // Sealed like the records, but kept out of their index (see createFastOpen): deleted by name.
        await store.delete(`snap:${STATE_CACHE_RECORD}:${main}`);
      }
      fast.clear();
      live.clearDecrypts();
      await keys.forget();
    },
  };
  const snap: LiveSnap = {
    config: Object.freeze({ ...config }),
    keys: liveKeys,
    ...pending,
    // private() keeps each successful read in the sealed cache, so lastKnown() can show it at once after a reload.
    balances: { ...pending.balances, ...live.balances, assets: mock.balances.assets, private: fast.privateBalances, lastKnown: fast.lastKnown },
    payments: { ...pending.payments, ...live.payments },
    swaps: { ...pending.swaps, ...live.swaps },
    subWallets: { ...pending.subWallets, ...live.subWallets },
    activity: live.activity,
    access: live.access,
    perps: live.perps,
    markets: live.markets,
    // Platform positions (Aster, Venus, Predict.fun, PancakeSwap, Flap) join the native ones; test money is listed,
    // never counted (protocols/positions.ts).
    portfolio: withProtocolPositions(live.portfolio, fast.platformPositions),
    gas: live.gas,
    sponsor: live.sponsor,
    prewarm: () => live.zama.prewarm(),
    protocols: live.protocols,
    dapps: createDapps({ publicClient: live.siteClient, session, store, subWallets: live.subWallets, gate: live.gate, sponsor: live.dappSponsor }),
    cache: fast.cache,
    quick: fast.quick,
  };
  return snap;
}

/**
 * Opening an app fast, and the platform positions, over the live core:
 * - `cache`: the last read of each screen (platform state, sub-wallet balances), sealed in the wallet's local records
 *   (live/stateCache.ts), so an app paints at once and refreshes behind it.
 * - `quick`: an app's sub-wallets from the records with no chain read, and one sub-wallet's balances in one request
 *   (live/quickList.ts), instead of subWallets.list()'s two requests for every sub-wallet the wallet has.
 * - `privateBalances` / `lastKnown`: balances.private() keeping each successful read in that cache, and the last one
 *   kept, so Home shows the private balance at once after a reload instead of $0.00 while the decryption runs.
 * - `platformPositions`: one shared read of every tagged sub-wallet's platform state (and the main account's, on each
 *   platform it was used with in main-account mode) (protocols/positions.ts); each
 *   state read is also cached, so opening that app afterwards paints from it.
 *
 * Its own handle on the records: the same store and key as live's, reading anything but writing only the state cache
 * (writes to any other record, the records index included, are dropped), so it can never race live's records. The
 * state cache is therefore not in the records index: keys.forget deletes it by name. Its balance reads go out on live's
 * unbatched client (siteClient: no JSON-RPC batching, no multicall, one HTTP request per read, like soloClient), so a
 * read names one sub-wallet and nothing else.
 */
function createFastOpen(store: KeyValueStore, session: () => Session, live: ReturnType<typeof createLive>) {
  const own = `snap:${STATE_CACHE_RECORD}:`;
  const cacheOnly: KeyValueStore = {
    get: (key) => store.get(key),
    set: async (key, value) => {
      if (key.startsWith(own)) await store.set(key, value);
    },
    delete: async (key) => {
      if (key.startsWith(own)) await store.delete(key);
    },
  };
  const records = createRecords(cacheOnly, session);
  const cache = createStateCache({ records, session });
  const quick = createQuickList({ records, session, soloClient: live.siteClient, ready: live.ensureRecovery }, cache);
  const subWalletRecords = () => records.load<{ index: number; protocol?: Protocol; apps?: Protocol[] }[]>('subwallets', []);
  // The adapters as the positions reader sees them: each state read is kept in the cache too.
  const protocols: Pick<ProtocolsApi, 'has' | 'get'> = {
    has: (id: string): id is ProtocolKey => live.protocols.has(id),
    get<K extends ProtocolKey>(key: K): ProtocolAdapters[K] {
      const adapter = live.protocols.get(key);
      return {
        meta: adapter.meta,
        async state(i: number) {
          // Saved for the wallet the read began under: if another was unlocked meanwhile, nothing is saved.
          const owner = cache.owner();
          const s = await adapter.state(i);
          void cache.set('state', stateKey(key, i), s, owner);
          return s;
        },
      } as unknown as ProtocolAdapters[K];
    },
  };
  // Kept 60 s: every read is each tagged sub-wallet's full platform state through the mixnet. An action in an app drops
  // it (portfolio.refreshPlatforms), so Home doesn't show a position the user just closed.
  // One reader per wallet, so a kept read of wallet A is never shown for wallet B (a restore of another phrase within
  // the minute); a read that finishes after the wallet changed is dropped, never kept or shown.
  const readers = new Map<Address, ProtocolPositionsReader>();
  const readerOf = (main: Address) => {
    let r = readers.get(main);
    if (!r) readers.set(main, (r = createProtocolPositionsReader({ subWallets: subWalletRecords, mainPlatforms: () => mainPlatformsIn(records), protocols }, { ttlMs: 60_000 })));
    return r;
  };
  const platformPositions = {
    async read() {
      const main = session().main.address; // throws while locked: no platform positions then
      const result = await readerOf(main).read();
      if (cache.owner() !== main) {
        readers.get(main)?.refresh();
        throw new Error('The wallet changed while its platform positions were read');
      }
      return result;
    },
    refresh() {
      for (const r of readers.values()) r.refresh();
    },
  };
  // The main account's private balances: each successful read is kept (sealed) for balances.lastKnown().
  const { privateBalances, lastKnown } = keepPrivateBalances(cache, () => live.balances.private());
  const clear = () => {
    cache.clear();
    for (const r of readers.values()) r.refresh();
    readers.clear();
  };
  return { cache, quick, platformPositions, privateBalances, lastKnown, clear };
}

/** Replaces every function of every area with one that throws, keeping the shape. */
function notLiveYet<T extends Record<string, object>>(areas: T): T {
  const out: Record<string, object> = {};
  for (const [area, api] of Object.entries(areas)) {
    out[area] = Object.fromEntries(
      Object.entries(api).map(([name, fn]) => [
        name,
        typeof fn === 'function'
          ? (..._args: unknown[]) => {
              const err = new NotLiveYetError(`${area}.${name}`);
              // Synchronous functions (like balances.assets) must throw, async ones reject.
              if (name === 'assets' || name === 'pairs') throw err;
              return Promise.reject(err);
            }
          : fn,
      ]),
    );
  }
  return out as T;
}
