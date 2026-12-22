import { erc20Abi, formatEther, getAddress, isAddress } from 'viem';

import type { ActionOptions, Address, Approval, SubWalletsApi, TxResult } from '../api.ts';
import { ASSETS, BATCHERS, CONTRACTS } from '../chain.ts';
import deployment from '../generated/deployment-97.json' with { type: 'json' };
import { confidentialAssetAbi } from '../generated/abis.ts';
import type { LiveModuleDeps } from './deps.ts';

/**
 * A sub-wallet's approvals, live: what it lets other contracts take from it.
 *
 * - Public tokens (ERC-20): `allowance(subWallet, spender)` for every known token and spender, in one multicall.
 *   Public RPCs won't search Approval logs over more than a few minutes of blocks, so spenders outside the known list
 *   (PancakeSwap's router, the shielding contracts, the relay, the swap batchers, the SNAP! modules) aren't found.
 * - Private tokens (ERC-7984): operators, `isOperator(subWallet, spender)`, which may move any amount until a date
 *   (the relay is one while a sub-wallet returns funds).
 * Revoking sends `approve(spender, 0)` or `setOperator(spender, 0)` from the sub-wallet itself, so it needs a little
 * BNB for the fee (it gets some with its first payout from the relay).
 */

/** Allowances at or above this count as unlimited (wallets approve 2^256 - 1, some 2^255 or 2^128). */
const UNLIMITED = 1n << 128n;
/** Gas for an approve or setOperator, with room to spare, for the fee check before sending. */
const REVOKE_GAS = 80_000n;

/** Contracts a SNAP! sub-wallet may have approved, with a plain name. */
export function knownSpenders(): { address: Address; name: string }[] {
  const out: { address: Address; name: string }[] = [{ address: getAddress(CONTRACTS.pancakeRouter), name: 'PancakeSwap router' }];
  for (const a of Object.values(ASSETS)) out.push({ address: getAddress(a.confidential), name: `${a.symbol} shielding` });
  for (const [symbol, r] of Object.entries(deployment.relay)) out.push({ address: getAddress(r.address), name: `SNAP! relay (${symbol})` });
  for (const b of BATCHERS) out.push({ address: getAddress(b.batcher), name: `Private swap ${b.from} to ${b.to}` });
  out.push(
    { address: getAddress(deployment.perps), name: 'SNAP! perps' },
    { address: getAddress(deployment.markets), name: 'SNAP! markets' },
    { address: getAddress(deployment.paymentRequests), name: 'Payment requests' },
    { address: getAddress(deployment.rules), name: 'SNAP! rules' },
  );
  const seen = new Set<Address>();
  return out.filter((s) => (seen.has(s.address) ? false : (seen.add(s.address), true)));
}

type Check = { kind: 'erc20'; token: Address; symbol: string; spender: Address; name: string } | { kind: 'operator'; token: Address; symbol: string; spender: Address; name: string };

/** Every (token, spender) pair worth checking: public tokens against every spender, private tokens against every spender. */
export function approvalChecks(spenders = knownSpenders()): Check[] {
  const checks: Check[] = [];
  for (const a of Object.values(ASSETS)) {
    for (const s of spenders) {
      if (s.address !== getAddress(a.underlying)) checks.push({ kind: 'erc20', token: getAddress(a.underlying), symbol: a.symbol, spender: s.address, name: s.name });
      if (s.address !== getAddress(a.confidential)) checks.push({ kind: 'operator', token: getAddress(a.confidential), symbol: `Private ${a.symbol}`, spender: s.address, name: s.name });
    }
  }
  return checks;
}

/** The approvals among `checks`, given each one's result (an allowance, or whether it is an operator). Failed reads are skipped. */
export function toApprovals(checks: Check[], results: { status: 'success' | 'failure'; result?: unknown }[]): Approval[] {
  const out: Approval[] = [];
  checks.forEach((c, i) => {
    const r = results[i];
    if (!r || r.status !== 'success') return;
    if (c.kind === 'erc20') {
      const allowance = r.result as bigint;
      if (allowance === 0n) return;
      out.push({ token: c.token, tokenSymbol: c.symbol, spender: c.spender, spenderName: c.name, allowance: allowance >= UNLIMITED ? null : allowance });
    } else if (r.result === true) {
      out.push({ token: c.token, tokenSymbol: c.symbol, spender: c.spender, spenderName: c.name, allowance: null });
    }
  });
  return out;
}

const isConfidential = (token: Address) => Object.values(ASSETS).some((a) => getAddress(a.confidential) === token);

export function createApprovals(d: LiveModuleDeps & { known: () => Promise<number[]> }): Pick<SubWalletsApi, 'approvals' | 'revokeApproval'> {
  async function subWallet(index: number) {
    if (!(await d.known()).includes(index)) throw new Error(`No sub-wallet ${index}`);
    return d.session().subWallet(index);
  }

  return {
    async approvals(index) {
      const sub = await subWallet(index);
      const checks = approvalChecks();
      // Unbatched client (deps.ts soloClient): the multicall names this sub-wallet only, never the main account too.
      const results = await d.soloClient.multicall({
        allowFailure: true,
        // One eth_call for all of them: through the mixnet every round trip costs seconds.
        batchSize: 32_768,
        contracts: checks.map((c) =>
          c.kind === 'erc20'
            ? { address: c.token, abi: erc20Abi, functionName: 'allowance', args: [sub.address, c.spender] }
            : { address: c.token, abi: confidentialAssetAbi, functionName: 'isOperator', args: [sub.address, c.spender] },
        ) as never,
      });
      return toApprovals(checks, results as { status: 'success' | 'failure'; result?: unknown }[]);
    },

    async revokeApproval(index, token, spender, opts?: ActionOptions): Promise<TxResult> {
      if (!isAddress(token, { strict: false }) || !isAddress(spender, { strict: false })) throw new Error("That isn't a valid address");
      const sub = await subWallet(index);
      const t = getAddress(token);
      const s = getAddress(spender);
      opts?.onProgress?.({ step: 'signing', detail: 'Checking the sub-wallet has BNB for the fee' });
      const [balance, gasPrice] = await Promise.all([d.soloClient.getBalance({ address: sub.address }), d.soloClient.getGasPrice()]);
      // With automatic gas the write path tops the sub-wallet up from the gas account first.
      if (!d.autoGas?.()) {
        if (balance === 0n) {
          throw new Error('This sub-wallet has no BNB to pay the network fee. It gets a little with its first payout from the relay.');
        }
        const fee = REVOKE_GAS * gasPrice * 2n;
        if (balance < fee) {
          throw new Error(`This sub-wallet has ${formatEther(balance)} BNB, not enough for the network fee (about ${formatEther(fee)} BNB).`);
        }
      }
      return isConfidential(t)
        ? d.write(sub, { address: t, abi: confidentialAssetAbi, functionName: 'setOperator', args: [s, 0] }, opts)
        : d.write(sub, { address: t, abi: erc20Abi, functionName: 'approve', args: [s, 0n] }, opts);
    },
  };
}
