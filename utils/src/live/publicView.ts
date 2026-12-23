import { erc20Abi, getAddress, isAddress, parseEventLogs, type Log } from 'viem';

import type { Address, AssetSymbol, Balance, BalancesApi, Hex, PublicView } from '../api.ts';
import { ASSETS, assetOf } from '../chain.ts';
import { confidentialAssetAbi } from '../generated/abis.ts';
import { activityRows, fetchActivity, type IndexedTransfer } from './activity.ts';
import type { LiveModuleDeps } from './deps.ts';

/**
 * The public view, live: what anyone can learn about an address from the chain, read the way a stranger would.
 * - which confidential tokens it has a balance in (a balance exists; the amount is encrypted);
 * - its public token balances;
 * - its confidential transfers from the SNAP! backend's activity index: who, when, which token. Amounts are hidden,
 *   except where the chain makes them public: a shield shows the public tokens that went in (in the transaction),
 *   and an unshield's amount is made publicly decryptable so the public tokens can be released.
 *   Only the most recent ones are looked up, and the public BNB testnet RPC keeps receipts for a few hours only, so an
 *   older shield's amount comes back `null` here although it is still public on-chain (an archive node shows it).
 */

/** Most recent shields and unshields whose public amount is looked up (one batched read each kind). */
const AMOUNT_LOOKUPS = 10;
const ZERO_HANDLE = 0n;

/** The public amount of a shield (wrap) from its receipt: the one public-token transfer into the shielding contract, in confidential units. */
export function shieldAmountFrom(logs: Log[], symbol: AssetSymbol): bigint | null {
  const a = assetOf(symbol);
  const into = parseEventLogs({ abi: erc20Abi, eventName: 'Transfer', logs }).filter(
    (l) => getAddress(l.address) === getAddress(a.underlying) && getAddress(l.args.to) === getAddress(a.confidential),
  );
  if (into.length !== 1) return null;
  return into[0]!.args.value / 10n ** BigInt(a.underlyingDecimals - a.decimals);
}

export function createPublicView(d: LiveModuleDeps & { publicBalances: BalancesApi['public'] }): BalancesApi['publicView'] {
  async function shieldAmounts(items: IndexedTransfer[], client: LiveModuleDeps['publicClient']) {
    const out = new Map<Hex, bigint | null>();
    const shields = items.filter((i) => i.kind === 'shield').slice(0, AMOUNT_LOOKUPS);
    const receipts = await Promise.all(shields.map((i) => client.getTransactionReceipt({ hash: i.hash }).catch(() => null)));
    shields.forEach((i, k) => {
      const r = receipts[k];
      out.set(i.amountHandle, r ? shieldAmountFrom(r.logs as Log[], i.token) : null);
    });
    return out;
  }

  async function unshieldAmounts(items: IndexedTransfer[]) {
    const out = new Map<Hex, bigint | null>();
    const handles = [...new Set(items.filter((i) => i.kind === 'unshield').slice(0, AMOUNT_LOOKUPS).map((i) => i.amountHandle))];
    if (handles.length === 0) return out;
    try {
      const values = await d.zama.decryptPublicMany(handles);
      handles.forEach((h, k) => out.set(h, values[k] ?? null));
    } catch {
      // Left hidden here; still public on-chain once the unshield is finished.
    }
    return out;
  }

  return async function publicView(address?: Address): Promise<PublicView> {
    if (address !== undefined && !isAddress(address, { strict: false })) throw new Error("That isn't a valid address");
    const who = getAddress(address ?? d.session().main.address);
    const assets = Object.values(ASSETS);
    // Batched only for the main account: a sub-wallet's (or anyone else's) reads must not share its requests.
    const main = (() => {
      try {
        return d.session().main.address;
      } catch {
        return undefined; // locked: any address given is read unbatched
      }
    })();
    // The main account's reads on its route (direct in Balanced); any other address on the account route (it may be one
    // of the user's accounts: through Nym outside Fast, never the user's own RPC).
    const client = who === main ? d.publicClient : d.soloClient;
    const [handles, publicBalances, items] = await Promise.all([
      // One eth_call for every token (the unbatched client would otherwise send one request per token).
      client.multicall({
        allowFailure: false,
        batchSize: 32_768,
        contracts: assets.map((a) => ({ address: a.confidential, abi: confidentialAssetAbi, functionName: 'confidentialBalanceOf', args: [who] }) as const),
      }) as Promise<Hex[]>,
      d.publicBalances(who),
      fetchActivity(d, who, 30, who === main ? 'main' : 'account'),
    ]);
    const [shields, unshields] = await Promise.all([shieldAmounts(items, client), unshieldAmounts(items)]);
    const amounts = new Map<Hex, bigint | null>([...shields, ...unshields]);
    return {
      address: who,
      confidentialTokens: assets.filter((_, i) => BigInt(handles[i]!) !== ZERO_HANDLE).map((a) => a.symbol),
      publicBalances: publicBalances.filter((b: Balance) => b.amount > 0n),
      transactions: activityRows(items, who, amounts, false),
    };
  };
}
