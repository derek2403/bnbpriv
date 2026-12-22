import { erc20Abi, getAddress, multicall3Abi, type PublicClient } from 'viem';

import type { Address, AssetSymbol, Balance, Protocol, SubWallet } from '../api.ts';
import { ASSETS } from '../chain.ts';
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

/** Multicall3, at the same address on every chain (viem's bscTestnet names it too). */
export const MULTICALL3: Address = getAddress('0xcA11bde05977b3631167028862bE2a173976CA11');

/** A sub-wallet record as live/relay.ts stores it. */
interface StoredSubWallet {
  index: number;
  label: string;
  protocol?: Protocol;
  createdAt: number;
}

/** A sub-wallet from the records, with its last known balances (empty and 0 when never read on this device). */
export type QuickSubWallet = SubWallet & {
  /** When the balances shown were read (ms since epoch), or undefined when none is cached yet. */
  balancesAt?: number;
};

/** Which sub-wallets belong to an app: by protocol, or by a label containing the app's name (as ProtocolApp's `mine`). */
export type AppMatch = Protocol | { protocol?: Protocol; name?: string };

export function matchesApp(w: { protocol?: Protocol; label: string }, match: AppMatch): boolean {
  const m = typeof match === 'string' ? { protocol: match } : match;
  if (m.protocol && m.protocol !== 'other' && w.protocol === m.protocol) return true;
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
  /** One sub-wallet's USDC, other assets and BNB, in one eth_call naming only it; cached for the next open. */
  balancesOf(index: number, prices?: Partial<Record<AssetSymbol, number>>): Promise<SubWalletBalances>;
}

export function createQuickList(d: Pick<LiveModuleDeps, 'records' | 'session' | 'soloClient'>, cache?: StateCache): QuickList {
  const rate = (a: (typeof ASSETS)[AssetSymbol]) => 10n ** BigInt(a.underlyingDecimals - a.decimals);
  const multicallAddress = (d.soloClient.chain?.contracts?.multicall3?.address as Address | undefined) ?? MULTICALL3;

  return {
    async subWalletsFor(match) {
      // No d.ready(): like list(), the records known now (a restore's recovery scan adds the rest later).
      const records = await d.records.load<StoredSubWallet[]>('subwallets', []);
      const session = d.session();
      return Promise.all(
        records
          .filter((r) => matchesApp(r, match))
          .map(async (r): Promise<QuickSubWallet> => {
            const address = session.subWallet(r.index).address;
            const c = await cache?.getBalances(r.index);
            const hit = c && c.value.address === address ? c : undefined;
            return { ...r, address, balances: hit?.value.balances ?? [], gas: hit?.value.gas ?? 0n, balancesAt: hit?.savedAt };
          }),
      );
    },

    async balancesOf(index, prices) {
      if (!Number.isInteger(index) || index < 0) throw new Error('No such sub-wallet');
      const session = d.session();
      const address = session.subWallet(index).address;
      const assets = Object.values(ASSETS);
      // [native, ...every asset's public ERC-20 (WBNB for BNB)]: the unbatched client, so this request names `address` alone.
      const raw = await readBalancesOnce(d.soloClient, address, [undefined, ...assets.map((a) => getAddress(a.underlying))], multicallAddress);
      const gas = raw[0];
      if (gas === null || gas === undefined) throw new Error("Couldn't read this sub-wallet's BNB");
      const balances: Balance[] = [];
      assets.forEach((a, i) => {
        const r = raw[i + 1];
        if (a.symbol === 'USDC' && (r === null || r === undefined)) throw new Error("Couldn't read this sub-wallet's USDC");
        if (r === null || r === undefined || (r === 0n && a.symbol !== 'USDC')) return;
        const amount = r / rate(a);
        const price = a.symbol === 'USDC' ? 1 : prices?.[a.symbol];
        balances.push({ asset: a.symbol, amount, usd: price === undefined ? null : (Number(amount) / 10 ** a.decimals) * price });
      });
      const out: SubWalletBalances = { index, address, balances, gas, at: Date.now() };
      // Not awaited: the memory copy is updated at once, the sealed write follows (and never throws).
      // Saved for the wallet the read was for: if another was unlocked meanwhile, nothing is saved.
      void cache?.setBalances(out, session.main.address);
      return out;
    },
  };
}
