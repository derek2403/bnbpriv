import type { KeysApi, Snap, SnapConfig } from './api.ts';
import { createKeys, memoryStore } from './keys.ts';
import { createLive } from './live/index.ts';
import { createDapps } from './live/dapp.ts';
import { createMock } from './mock.ts';
import { createMockSnap } from './mock-entry.ts';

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
export { ASSETS, BATCHERS, BRANCH, CHAIN_ID, CONTRACTS, STOCKS, STOCK_LIST, ZAMA_RELAYER_URL, bscTestnet, isAssetSymbol, stocksFrom, type StockDeployment } from './chain.ts';
export { deriveAccount, isValidPhrase, memoryStore, voucherSecret } from './keys.ts';
export { KNOWN_CONTRACTS, contractName } from './confirm.ts';
export { relayDetail, type FundingPlan } from './funding.ts';
export { DRIP_STEP, GAS_DOMAIN, GAS_TYPES } from './gas.ts';
export { createZama, type DecryptItem, type Zama } from './live/zama.ts';
export { bindingOf, relayInfo } from './live/relay.ts';
export { equity, fromTriggers, liquidationPrice, payoutAt, riskOf, toTriggers } from './live/perps.ts';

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
  const liveKeys: KeysApi = {
    ...publicKeys,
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
      if (main) await live.forgetRecords(main);
      await keys.forget();
    },
  };
  return {
    config: Object.freeze({ ...config }),
    keys: liveKeys,
    ...pending,
    balances: { ...pending.balances, ...live.balances, assets: mock.balances.assets },
    payments: { ...pending.payments, ...live.payments },
    swaps: { ...pending.swaps, ...live.swaps },
    subWallets: { ...pending.subWallets, ...live.subWallets },
    activity: live.activity,
    access: live.access,
    perps: live.perps,
    markets: live.markets,
    portfolio: live.portfolio,
    gas: live.gas,
    prewarm: () => live.zama.prewarm(),
    protocols: live.protocols,
    dapps: createDapps({ publicClient: live.siteClient, session, store, subWallets: live.subWallets, gate: live.gate }),
  };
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
