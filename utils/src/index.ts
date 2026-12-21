import { formatUnits, parseUnits } from 'viem';

import type { KeysApi, Snap, SnapConfig } from './api.ts';
import { createKeys, memoryStore } from './keys.ts';
import { createLive } from './live/index.ts';
import { createMock } from './mock.ts';

export * from './api.ts';
export { ASSETS, BATCHERS, BRANCH, CHAIN_ID, CONTRACTS, ZAMA_RELAYER_URL, bscTestnet } from './chain.ts';
export { deriveAccount, isValidPhrase, memoryStore, voucherSecret } from './keys.ts';
export { createZama, type Zama } from './live/zama.ts';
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
  const mock = createMock({ session, speed: config.mockSpeed ?? 1 });
  const { session: _session, storedAddress, ...publicKeys } = keys;
  if (config.mode === 'mock') return { config: Object.freeze({ ...config }), keys: publicKeys, ...mock };

  // Live: the areas connected to BNB testnet so far, over the shape of the rest (which throws until connected).
  const pending = notLiveYet(mock);
  const live = createLive({ config, session, store });
  const liveKeys: KeysApi = {
    ...publicKeys,
    async restore(phrase, passcode) {
      const result = await keys.restore(phrase, passcode);
      // Find the used sub-wallets, receive addresses and voucher count again, so none is reused.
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
    perps: live.perps,
    markets: live.markets,
    portfolio: live.portfolio,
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

/** Formats an amount for display: `formatAmount(1234500000n, 6)` gives "1,234.5". */
export function formatAmount(amount: bigint, decimals = 6, maxFractionDigits = 6): string {
  const [whole, fraction = ''] = formatUnits(amount, decimals).split('.');
  const grouped = BigInt(whole!).toLocaleString('en-US');
  const trimmed = fraction.slice(0, maxFractionDigits).replace(/0+$/, '');
  return trimmed ? `${grouped}.${trimmed}` : grouped;
}

/** Parses user input ("1,234.5") into an amount. Throws on anything that is not a plain number. */
export function parseAmount(input: string, decimals = 6): bigint {
  const clean = input.replace(/,/g, '').trim();
  if (!/^\d*\.?\d*$/.test(clean) || clean === '' || clean === '.') throw new Error('Enter a number');
  const [, fraction = ''] = clean.split('.');
  if (fraction.length > decimals) throw new Error(`At most ${decimals} decimal places`);
  return parseUnits(clean, decimals);
}
