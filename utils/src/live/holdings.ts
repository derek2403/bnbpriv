import { erc20Abi, type HDAccount } from 'viem';

import type { Asset, Hex } from '../api.ts';
import { confidentialAssetAbi } from '../generated/abis.ts';
import type { LiveModuleDeps } from './deps.ts';

/**
 * What one of the wallet's own accounts (a one-time receive address, a sub-wallet) holds of each asset: its public
 * ERC-20 balance (underlying units) and its confidential balance (decrypted with its own key, confidential units).
 *
 * Every balance is read in one eth_call (an explicit multicall on the unbatched soloClient: the request names this
 * address alone), and the non-zero confidential balances are decrypted together (Zama.decryptMany), so the cost
 * through the mixnet stays two or three round trips however many assets there are.
 */
export async function holdingsOf(d: Pick<LiveModuleDeps, 'soloClient' | 'zama'>, account: HDAccount, assets: readonly Asset[]) {
  if (assets.length === 0) return [];
  const results = (await d.soloClient.multicall({
    allowFailure: false,
    batchSize: 32_768,
    contracts: assets.flatMap((a) => [
      { address: a.underlying, abi: erc20Abi, functionName: 'balanceOf', args: [account.address] } as const,
      { address: a.confidential, abi: confidentialAssetAbi, functionName: 'confidentialBalanceOf', args: [account.address] } as const,
    ]),
  })) as unknown[];
  const confidential = await d.zama.decryptMany(account, assets.map((a, i) => ({ contract: a.confidential, handle: results[2 * i + 1] as Hex })));
  return assets.map((asset, i) => ({ asset, pub: results[2 * i] as bigint, confidential: confidential[i]! }));
}
