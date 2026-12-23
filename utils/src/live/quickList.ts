import { erc20Abi, getAddress, multicall3Abi, type PublicClient } from 'viem';

import type { Address, AssetSymbol, Balance, Protocol, SubWallet } from '../api.ts';
import { ASSETS } from '../chain.ts';
import { appsOf } from '../funding.ts';
import type { LiveModuleDeps } from './deps.ts';
import type { StateCache, SubWalletBalances } from './stateCache.ts';

/**
 * Opening an app fast: its sub-wallets straight from the local records (no chain read), and one sub-wallet's balances
 * in a single eth_call.
 *
 * subWallets.list() (live/relay.ts) reads USDC and BNB of every sub-wallet the wallet has, two separate requests each,
 * before an app can show anything. subWalletsFor() answers from the sealed records at once, with each sub-wallet's
 * last balances from the cache (live/stateCache.ts); balancesOf() then refreshes only the one on screen, in one
 * request that names that address alone (Multicall3 getEthBalance plus every asset's balanceOf, on the unbatched
 * client), so it is never linked to the main account or another sub-wallet.
 */

/** Without records.watch: how often untilRecovered's onFound looks at the records while a scan runs (local, no network). */
const FOLLOW_POLL_MS = 1_500;

/** Multicall3, at the same address on every chain (viem's bscTestnet names it too). */
export const MULTICALL3: Address = getAddress('0xcA11bde05977b3631167028862bE2a173976CA11');

/** A sub-wallet record as live/relay.ts stores it. */
interface StoredSubWallet {
  index: number;
  label: string;
  protocol?: Protocol;
  /** The apps it acted in (live/relay.ts recordUse). */
  apps?: Protocol[];
  createdAt: number;
  recovered?: boolean;
}

/**
 * An account's public balances from one read of [native BNB, ...every asset's public ERC-20 (WBNB for BNB)], in the
 * order of `assets`: USDC always (even 0), every other asset when above 0. BNB is native BNB plus WBNB (a relay pays
 * BNB out as WBNB; what pays fees is the native part, `gas`). `usd` from `prices` (USDC at 1), else null. Throws when
 * the native BNB or the USDC read failed.
 */
export function accountBalances(
  raw: readonly (bigint | null | undefined)[],
  assets: readonly (typeof ASSETS)[AssetSymbol][],
  prices?: Partial<Record<AssetSymbol, number>> | null,
): { balances: Balance[]; gas: bigint } {
  const gas = raw[0];
  if (gas === null || gas === undefined) throw new Error("Couldn't read this account's BNB");
  const balances: Balance[] = [];
  assets.forEach((a, i) => {
    const r = raw[i + 1];
    if (a.symbol === 'USDC' && (r === null || r === undefined)) throw new Error("Couldn't read this account's USDC");
    const units = (r ?? 0n) + (a.symbol === 'BNB' ? gas : 0n);
    if ((r === null || r === undefined) && a.symbol !== 'BNB') return;
    if (units === 0n && a.symbol !== 'USDC') return;
    const amount = units / 10n ** BigInt(a.underlyingDecimals - a.decimals);
    if (amount === 0n && a.symbol !== 'USDC') return;
    const price = a.symbol === 'USDC' ? 1 : prices?.[a.symbol];
    balances.push({ asset: a.symbol, amount, usd: price === undefined ? null : (Number(amount) / 10 ** a.decimals) * price });
  });
  return { balances, gas };
}

/** A sub-wallet from the records, with its last known balances (empty and 0 when never read on this device). */
export type QuickSubWallet = SubWallet & {
  /** When the balances shown were read (ms since epoch), or undefined when none is cached yet. */
  balancesAt?: number;
};

/** Which sub-wallets belong to an app: by protocol, or by a label containing the app's name (as ProtocolApp's `mine`). */
export type AppMatch = Protocol | { protocol?: Protocol; name?: string };

export function matchesApp(w: { protocol?: Protocol; apps?: readonly Protocol[]; label: string }, match: AppMatch): boolean {
  const m = typeof match === 'string' ? { protocol: match } : match;
  if (m.protocol && m.protocol !== 'other' && (w.protocol === m.protocol || !!w.apps?.includes(m.protocol))) return true;
  const name = m.name?.trim().toLowerCase();
  return !!name && w.label.toLowerCase().includes(name);
}

/**
 * Balances of `owner` in one eth_call: `tokens[i]` undefined is native BNB (Multicall3.getEthBalance), anything else
 * an ERC-20 balanceOf. Null where one call failed. Pass the unbatched client for any address but the main account.
 */
export async function readBalancesOnce(
  client: Pick<PublicClient, 'multicall'>,
  owner: Address,
  tokens: readonly (Address | undefined)[],
  multicallAddress: Address = MULTICALL3,
): Promise<(bigint | null)[]> {
  if (tokens.length === 0) return [];
  const results = await client.multicall({
    allowFailure: true,
    // Large enough that viem never splits it: one aggregate3, one eth_call, one request.
    batchSize: 1 << 20,
    multicallAddress,
    contracts: tokens.map((t) =>
      t === undefined
        ? ({ address: multicallAddress, abi: multicall3Abi, functionName: 'getEthBalance', args: [owner] } as const)
        : ({ address: t, abi: erc20Abi, functionName: 'balanceOf', args: [owner] } as const),
    ),
  });
  return results.map((r) => (r.status === 'success' ? (r.result as bigint) : null));
}

export interface QuickList {
  /** This app's sub-wallets from the local records, no chain read; balances as last cached. */
  subWalletsFor(match: AppMatch): Promise<QuickSubWallet[]>;
  /**
   * Sub-wallets a restore found again (SubWallet.recovered) and not yet given to an app, from the records with no
   * chain read, so an app can offer them ("Use a recovered sub-wallet") before creating a new one.
   */
  recovered(): Promise<QuickSubWallet[]>;
  /**
   * Every sub-wallet in the records, no chain read; balances as last cached. Home lists these at once, before (or
   * when) subWallets.list() has read their balances.
   */
  all(): Promise<QuickSubWallet[]>;
  /**
   * Resolves once a recovery scan a restore left to do has saved the sub-wallets it finds from their own reads (its
   * first pass; the rest of the scan goes on): true if one was pending (the records may hold sub-wallets it found, so
   * the list is worth reading again), false if there was none or it failed.
   *
   * `onFound`: while a scan is pending, called with every sub-wallet in the records (as all() lists them, no chain
   * read) at once and again each time the scan records one, so a list can show each the moment it is found. It goes on
   * after this resolves, while the rest of the scan may still find one, until the scan ends or `signal` aborts.
   */
  untilRecovered(o?: { onFound?: (list: QuickSubWallet[]) => void; signal?: AbortSignal }): Promise<boolean>;
  /** One sub-wallet's USDC, other assets and BNB, in one eth_call naming only it; cached for the next open. */
  balancesOf(index: number, prices?: Partial<Record<AssetSymbol, number>>): Promise<SubWalletBalances>;
}

/**
 * `ready`: runs a recovery scan a restore left to do (live/recover.ts ensure). Started in the background by each
 * listing, never waited for, so the list answers at once from the records and a later one shows what the scan found.
 */
export function createQuickList(d: Pick<LiveModuleDeps, 'records' | 'session' | 'soloClient'> & { ready?: (o?: { until?: 'subwallets' | 'subindex' }) => Promise<void> }, cache?: StateCache): QuickList {
  const multicallAddress = (d.soloClient.chain?.contracts?.multicall3?.address as Address | undefined) ?? MULTICALL3;

  async function listed(keep: (r: StoredSubWallet) => boolean, kick = true): Promise<QuickSubWallet[]> {
    // Not waiting for a recovery scan (minutes through the mixnet): the records known now; the scan runs behind.
    const records = await d.records.load<StoredSubWallet[]>('subwallets', []);
    if (kick) void d.ready?.().catch(() => undefined);
    const session = d.session();
    return Promise.all(
      records.filter(keep).map(async (r): Promise<QuickSubWallet> => {
        const address = session.subWallet(r.index).address;
        const c = await cache?.getBalances(r.index);
        const hit = c && c.value.address === address ? c : undefined;
        return { ...r, apps: appsOf(r), address, balances: hit?.value.balances ?? [], gas: hit?.value.gas ?? 0n, balancesAt: hit?.savedAt };
      }),
    );
  }

  /**
   * Calls `onFound` with the records' sub-wallets now and after each change (records.watch, else a look every
   * FOLLOW_POLL_MS), until the scan ends (or fails) or `signal` aborts. One look at a time; only a changed list is passed.
   */
  function follow(onFound: (list: QuickSubWallet[]) => void, signal?: AbortSignal) {
    let last: string | undefined;
    let flight: Promise<void> | null = null;
    let again = false;
    let stopped = false;
    const look = (): Promise<void> => {
      if (flight) {
        again = true;
        return flight;
      }
      flight = (async () => {
        do {
          again = false;
          const list = await listed(() => true, false).catch(() => null);
          if (stopped || !list) continue;
          const sig = list.map((w) => `${w.index}:${w.label}:${w.address}`).join('|');
          if (sig === last) continue;
          last = sig;
          try {
            onFound(list);
          } catch {}
        } while (again && !stopped);
      })().finally(() => {
        flight = null;
      });
      return flight;
    };
    const unwatch = d.records.watch?.('subwallets', () => void look());
    const timer = unwatch ? undefined : setInterval(() => void look(), FOLLOW_POLL_MS);
    const stop = () => {
      if (stopped) return;
      // One last look first: what the scan recorded last is never missed.
      void look().finally(() => {
        stopped = true;
        unwatch?.();
        clearInterval(timer);
      });
    };
    signal?.addEventListener('abort', () => {
      stopped = true;
      unwatch?.();
      clearInterval(timer);
    });
    void look();
    void d.ready!().then(stop, stop);
  }

  return {
    subWalletsFor: (match) => listed((r) => matchesApp(r, match)),
    recovered: () => listed((r) => !!r.recovered && !r.protocol),
    all: () => listed(() => true),

    async untilRecovered(o) {
      const pending = await d.records.load<boolean>('recovery', false).catch(() => false);
      if (!pending || !d.ready || o?.signal?.aborted) return false;
      const onFound = o?.onFound;
      if (onFound) follow(onFound, o?.signal);
      // Once the scan's sub-wallet pass is in the records, not the whole scan (relay events, receive addresses).
      return d.ready({ until: 'subwallets' }).then(
        () => true,
        () => false,
      );
    },

    async balancesOf(index, prices) {
      if (!Number.isInteger(index) || index < 0) throw new Error('No such account');
      const session = d.session();
      const address = session.subWallet(index).address;
      const assets = Object.values(ASSETS);
      // [native, ...every asset's public ERC-20 (WBNB for BNB)]: the unbatched client, so this request names `address` alone.
      const raw = await readBalancesOnce(d.soloClient, address, [undefined, ...assets.map((a) => getAddress(a.underlying))], multicallAddress);
      // BNB is native + WBNB, as subWallets.list() and balancesOf() read it.
      const { balances, gas } = accountBalances(raw, assets, prices);
      const out: SubWalletBalances = { index, address, balances, gas, at: Date.now() };
      // Not awaited: the memory copy is updated at once, the sealed write follows (and never throws).
      // Saved for the wallet the read was for: if another was unlocked meanwhile, nothing is saved.
      void cache?.setBalances(out, session.main.address);
      return out;
    },
  };
}
