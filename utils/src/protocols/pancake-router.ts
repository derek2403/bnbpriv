import { getAddress, type PublicClient } from 'viem';

import type { ActionOptions, Address, PlannedSignature, SignIntent } from '../api.ts';
import { ASSETS, CONTRACTS } from '../chain.ts';
import { pancakeRouterAbi, wethAbi } from './abis.ts';
import { approveStep, deadline, ensureAllowance, fmt, minOut, type TokenInfo } from './shared.ts';
import type { ActionResult, ProtocolContext, SubWalletCall } from './types.ts';

/**
 * "Swap our test tokens on PancakeSwap v2" for every integration that needs it (the PancakeSwap adapter itself, and
 * USDC to BNB before an Ankr stake). Testnet has v2 pools USDC/WBNB, USDC/NVDA and USDC/TSLA only (no v3 pool for
 * these tokens, no hosted routing on chain 97), so routes go through USDC. Amounts are in each token's own units.
 */

export const ROUTER: Address = getAddress(CONTRACTS.pancakeRouter);
export const WBNB: Address = getAddress(ASSETS.BNB.underlying);

export type SwapToken = 'USDC' | 'BNB' | 'WBNB' | 'NVDA' | 'TSLA';

/** What a sub-wallet can swap between. BNB is native (no address). */
export const SWAP_TOKENS: Record<SwapToken, TokenInfo> = {
  USDC: { symbol: 'USDC', address: getAddress(ASSETS.USDC.underlying), decimals: ASSETS.USDC.underlyingDecimals },
  BNB: { symbol: 'BNB', decimals: 18 },
  WBNB: { symbol: 'WBNB', address: WBNB, decimals: 18 },
  NVDA: { symbol: 'NVDA', address: getAddress(ASSETS.NVDA.underlying), decimals: ASSETS.NVDA.underlyingDecimals, testOnly: true },
  TSLA: { symbol: 'TSLA', address: getAddress(ASSETS.TSLA.underlying), decimals: ASSETS.TSLA.underlyingDecimals, testOnly: true },
};

const addr = (t: SwapToken) => (t === 'BNB' ? WBNB : SWAP_TOKENS[t].address!);

/** The v2 path: direct when one side is USDC (or WBNB with BNB), else through USDC. Undefined for wrap/unwrap. */
export function pathFor(from: SwapToken, to: SwapToken): Address[] | undefined {
  if (from === to) throw new Error('Pick two different tokens');
  const a = addr(from);
  const b = addr(to);
  if (a === b) return undefined; // BNB <-> WBNB: wrap or unwrap
  const usdc = SWAP_TOKENS.USDC.address!;
  return a === usdc || b === usdc ? [a, b] : [a, usdc, b];
}

export interface RouterQuote {
  amountIn: bigint;
  amountOut: bigint;
  path: Address[] | undefined;
  /** Price impact in basis points, against a quote 1/1000 the size (which pays the same 0.25% fee, so the fee is not in it). */
  impactBps: number;
}

/** Quotes on the router. Use ctx.client (unbatched) when a sub-wallet's swap follows. */
export async function quote(client: PublicClient, from: SwapToken, to: SwapToken, amountIn: bigint): Promise<RouterQuote> {
  if (amountIn <= 0n) throw new Error('Enter an amount above zero');
  const path = pathFor(from, to);
  if (!path) return { amountIn, amountOut: amountIn, path, impactBps: 0 };
  const small = amountIn / 1000n;
  const [full, ref] = await Promise.all([
    client.readContract({ address: ROUTER, abi: pancakeRouterAbi, functionName: 'getAmountsOut', args: [amountIn, path] }),
    small > 0n ? client.readContract({ address: ROUTER, abi: pancakeRouterAbi, functionName: 'getAmountsOut', args: [small, path] }) : undefined,
  ]);
  const amountOut = full[full.length - 1]!;
  const refOut = ref ? ref[ref.length - 1]! * 1000n : 0n;
  const impactBps = refOut > 0n ? Math.max(0, Number(((refOut - amountOut) * 10_000n) / refOut)) : 0;
  return { amountIn, amountOut, path, impactBps };
}

/** The router (or WBNB) call for a swap, and the token to approve first (none for native BNB in or wrap/unwrap). */
export function swapCall(from: SwapToken, to: SwapToken, amountIn: bigint, amountOutMin: bigint, recipient: Address, until = deadline()): { call: SubWalletCall; approve?: Address } {
  const path = pathFor(from, to);
  if (!path) {
    return from === 'BNB'
      ? { call: { address: WBNB, abi: wethAbi, functionName: 'deposit', value: amountIn } }
      : { call: { address: WBNB, abi: wethAbi, functionName: 'withdraw', args: [amountIn] } };
  }
  if (from === 'BNB') return { call: { address: ROUTER, abi: pancakeRouterAbi, functionName: 'swapExactETHForTokens', args: [amountOutMin, path, recipient, until], value: amountIn } };
  const fn = to === 'BNB' ? 'swapExactTokensForETH' : 'swapExactTokensForTokens';
  return { call: { address: ROUTER, abi: pancakeRouterAbi, functionName: fn, args: [amountIn, amountOutMin, path, recipient, until] }, approve: addr(from) };
}

/** The planned signatures of one swap, for its SignIntent. */
export function swapSteps(from: SwapToken, to: SwapToken): PlannedSignature[] {
  const { call, approve } = swapCall(from, to, 1n, 0n, ROUTER);
  return [...(approve ? [approveStep(approve)] : []), { label: 'Swap', functionName: call.functionName, contract: call.address }];
}

/** The sheet for a sub-wallet swap. */
export function swapIntent(from: SwapToken, to: SwapToken, q: RouterQuote, slippageBps: number, wallet: { label?: string; address: Address }): SignIntent {
  const fi = SWAP_TOKENS[from];
  const ti = SWAP_TOKENS[to];
  return {
    title: `Swap ${fmt(q.amountIn, fi.decimals)} ${fi.symbol} for ${ti.symbol}`,
    rows: [
      { label: 'Pay', value: `${fmt(q.amountIn, fi.decimals)} ${fi.symbol}` },
      { label: 'Receive about', value: `${fmt(q.amountOut, ti.decimals)} ${ti.symbol}` },
      { label: 'At least', value: `${fmt(minOut(q.amountOut, slippageBps), ti.decimals)} ${ti.symbol} (${slippageBps / 100}% slippage)` },
      ...(q.path ? [{ label: 'Price impact', value: `${(q.impactBps / 100).toFixed(2)}%, plus the 0.25% pool fee per hop` }] : []),
      { label: 'From', value: wallet.label ? `${wallet.label} · ${wallet.address}` : wallet.address },
    ],
    private: ['That this sub-wallet is yours: the relay funded it with no on-chain link to you'],
    public: ["The swap's tokens, amounts and route, at the sub-wallet's address", "The sub-wallet's balances afterwards"],
    feePayer: 'Paid by the sub-wallet, in BNB',
    steps: swapSteps(from, to),
  };
}

export interface SwapParams {
  from: SwapToken;
  to: SwapToken;
  /** In `from`'s own units. */
  amountIn: bigint;
  /** Default 100 (1%). */
  slippageBps?: number;
}

/** Quotes, approves if needed (exact amount) and swaps from the sub-wallet, with one confirmation sheet. */
export async function swapFromSubWallet(ctx: ProtocolContext, subWallet: number, p: SwapParams, opts?: ActionOptions): Promise<ActionResult & { quote: RouterQuote }> {
  const slippage = p.slippageBps ?? 100;
  const me = ctx.address(subWallet);
  const q = await quote(ctx.client, p.from, p.to, p.amountIn);
  const o: ActionOptions = { ...opts, intent: opts?.intent ?? swapIntent(p.from, p.to, q, slippage, { address: me }) };
  const { call, approve } = swapCall(p.from, p.to, p.amountIn, minOut(q.amountOut, slippage), me);
  const hashes: `0x${string}`[] = [];
  if (approve) {
    const h = await ensureAllowance(ctx, subWallet, approve, ROUTER, p.amountIn, o);
    if (h) hashes.push(h);
  }
  hashes.push((await ctx.send(subWallet, call, o)).hash);
  const ti = SWAP_TOKENS[p.to];
  return { hashes, quote: q, detail: `Swapped ${fmt(p.amountIn, SWAP_TOKENS[p.from].decimals)} ${p.from} for about ${fmt(q.amountOut, ti.decimals)} ${ti.symbol}` };
}
