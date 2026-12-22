import { erc20Abi, maxUint256 } from 'viem';

import type { ActionOptions, Address, Hex, SignIntent } from '../api.ts';
import { pancakeRouterAbi, wethAbi } from './abis.ts';
import { quote as routerQuote, ROUTER, SWAP_TOKENS, swapCall, swapIntent, WBNB, type RouterQuote, type SwapToken } from './pancake-router.ts';
import { approveStep, fmt, minOut, plainError, readTokens } from './shared.ts';
import type { ActionResult, ProtocolAdapter, ProtocolContext, ProtocolMeta, ProtocolPosition, ProtocolState, TokenAmount } from './types.ts';

/**
 * PancakeSwap v2 inside SNAP!: a sub-wallet swaps among USDC, BNB, WBNB, NVDA and TSLA on the v2 router. Testnet has
 * v2 pools USDC/WBNB, USDC/NVDA and USDC/TSLA only (no v3 pool for these tokens, no hosted routing on chain 97), so
 * routes go through USDC. No PancakeSwap server is involved: every read and send is RPC through ctx (Nym, unbatched).
 */

export type { SwapToken } from './pancake-router.ts';
export const PANCAKE_TOKENS: readonly SwapToken[] = ['USDC', 'BNB', 'WBNB', 'NVDA', 'TSLA'];

/** The default slippage (1%) and the most the adapter accepts (50%). */
export const DEFAULT_SLIPPAGE_BPS = 100;
export const MAX_SLIPPAGE_BPS = 5_000;
/** Above this the panel warns (our USDC/WBNB pool is shallow: about 1.5% impact moves its price 3%, past the private-swap batchers' guard). */
export const WARN_IMPACT_BPS = 100;
/** Above this a swap is refused unless the caller raises `maxImpactBps`. */
export const MAX_IMPACT_BPS = 300;
/** BNB kept back for gas when swapping native BNB (about 10 more swaps, and the return-funds transactions). */
export const GAS_RESERVE_WEI = 300_000_000_000_000n; // 0.0003 BNB
/** Below this the state warns that gas is low. */
export const LOW_GAS_WEI = 200_000_000_000_000n; // 0.0002 BNB

export interface PancakeQuoteParams {
  from: SwapToken;
  to: SwapToken;
  /** In `from`'s own units. */
  amountIn: bigint;
  /** Default 100 (1%). */
  slippageBps?: number;
}

export interface PancakeQuote extends RouterQuote {
  from: SwapToken;
  to: SwapToken;
  slippageBps: number;
  /** The least the swap accepts (amountOut less slippage). */
  minOut: bigint;
  /** `to` per one `from`, as display numbers (after fee and impact). */
  price: number;
  /** Route symbols, e.g. ["NVDA", "USDC", "TSLA"]; ["BNB", "WBNB"] for a wrap. */
  route: SwapToken[];
  /** The router (or nothing, for wrap/unwrap) needs an approval first. */
  needsApproval: boolean;
  /** The sub-wallet's balance of `from`, and whether it covers amountIn. */
  balance: bigint;
  enough: boolean;
  /** Plain-language warnings (high impact, gas reserve). */
  warnings: string[];
}

export interface PancakeSwapParams extends PancakeQuoteParams {
  /** Approve the router for every future swap of this token (unlimited) instead of this amount only. Default false. */
  approveUnlimited?: boolean;
  /** Refuse above this price impact, in bps. Default MAX_IMPACT_BPS. */
  maxImpactBps?: number;
  /** The sub-wallet's label, for the confirmation sheet's From row. */
  walletLabel?: string;
}

export interface PancakeSwapActions {
  /** The tokens a sub-wallet can swap between, with their decimals and test-only flags. */
  tokens(): { symbol: SwapToken; decimals: number; address?: Address; testOnly?: boolean }[];
  /** A quote for the sub-wallet (unbatched reads): output, minimum out, price impact, approval and balance. */
  quote(subWallet: number, p: PancakeQuoteParams, signal?: AbortSignal): Promise<PancakeQuote>;
  /** Quotes again, approves if needed and swaps, with one confirmation sheet. */
  swap(subWallet: number, p: PancakeSwapParams, opts?: ActionOptions): Promise<ActionResult & { quote: PancakeQuote }>;
  /** The most of `from` the sub-wallet can swap: its balance, less a gas reserve for native BNB. */
  maxIn(subWallet: number, from: SwapToken): Promise<bigint>;
  /** Removes the router's allowance for a token (back to zero). */
  revoke(subWallet: number, token: Exclude<SwapToken, 'BNB'>, opts?: ActionOptions): Promise<ActionResult>;
}

export const PANCAKE_META: ProtocolMeta = {
  id: 'pancakeswap',
  name: 'PancakeSwap',
  category: 'swap',
  tab: 'Swap',
  network: 'BNB testnet',
  summary: 'Swap on PancakeSwap v2 from this sub-wallet',
  notes: [
    'Testnet pools: USDC/WBNB, USDC/NVDA and USDC/TSLA. Other pairs route through USDC.',
    'The USDC/WBNB pool is shallow (about 1,000 USDC): swaps above about 30 USDC (3% price impact) are refused, and above about 10 USDC show a warning.',
    'NVDA and TSLA here are test tokens with no real value.',
    'Only USDC goes back through the relay: swap other tokens to USDC before returning funds.',
  ],
  contracts: [
    { address: ROUTER, name: 'PancakeSwap router', abi: pancakeRouterAbi },
    { address: WBNB, name: 'WBNB', abi: wethAbi },
  ],
};

const tokenList = () => PANCAKE_TOKENS.map((s) => ({ symbol: s, decimals: SWAP_TOKENS[s].decimals, address: SWAP_TOKENS[s].address, testOnly: SWAP_TOKENS[s].testOnly }));

function checkSlippage(bps: number) {
  if (!Number.isFinite(bps) || bps < 0 || bps > MAX_SLIPPAGE_BPS) throw new Error(`Slippage must be between 0% and ${MAX_SLIPPAGE_BPS / 100}%`);
}

function checkPair(from: SwapToken, to: SwapToken) {
  if (!PANCAKE_TOKENS.includes(from) || !PANCAKE_TOKENS.includes(to)) throw new Error('PancakeSwap here swaps USDC, BNB, WBNB, NVDA and TSLA');
  if (from === to) throw new Error('Pick two different tokens');
}

/** `to` per `from` as a display number. */
export function priceOf(amountIn: bigint, amountOut: bigint, from: SwapToken, to: SwapToken): number {
  if (amountIn === 0n) return 0;
  return Number(amountOut) / 10 ** SWAP_TOKENS[to].decimals / (Number(amountIn) / 10 ** SWAP_TOKENS[from].decimals);
}

export function routeOf(q: { path: Address[] | undefined }, from: SwapToken, to: SwapToken): SwapToken[] {
  if (!q.path) return [from, to];
  return q.path.map((a, i) => (i === 0 ? from : i === q.path!.length - 1 ? to : 'USDC'));
}

/** A plain-words version of the router's revert reasons. */
export function swapError(e: unknown): string {
  const raw = plainError(e);
  if (/INSUFFICIENT_OUTPUT_AMOUNT/.test(raw)) return 'The price moved past your slippage setting. Quote again or allow more slippage.';
  if (/EXPIRED/.test(raw)) return 'The swap took too long and expired. Try again.';
  if (/TRANSFER_FROM_FAILED|transfer amount exceeds balance|insufficient balance/i.test(raw)) return 'This sub-wallet does not hold enough of that token.';
  if (/insufficient funds/i.test(raw)) return 'This sub-wallet does not have enough BNB for the network fee.';
  if (/INSUFFICIENT_LIQUIDITY/.test(raw)) return 'The pool does not have enough liquidity for this swap.';
  return raw;
}

/** The sheet for a swap, with an unlimited approval named when the user chose it. */
export function pancakeIntent(q: PancakeQuote, wallet: { label?: string; address: Address }, approveUnlimited = false): SignIntent {
  const base = swapIntent(q.from, q.to, q, q.slippageBps, wallet);
  const rows = [...(base.rows ?? [])];
  if (q.path) rows.splice(rows.length - 1, 0, { label: 'Route', value: q.route.join(' → ') + ' on PancakeSwap v2' });
  if (q.needsApproval) rows.push({ label: 'Allowance', value: approveUnlimited ? `Unlimited ${q.from} for the PancakeSwap router (you can revoke it)` : `Exactly ${fmt(q.amountIn, SWAP_TOKENS[q.from].decimals)} ${q.from} for the PancakeSwap router` });
  if (SWAP_TOKENS[q.to].testOnly || SWAP_TOKENS[q.from].testOnly) rows.push({ label: 'Note', value: 'NVDA and TSLA here are test tokens with no real value' });
  return { ...base, rows, public: [...(base.public ?? []), ...(q.needsApproval ? ["The router's allowance for this token"] : [])] };
}

export function createPancakeSwap(ctx: ProtocolContext): ProtocolAdapter<PancakeSwapActions> {
  async function balanceOf(subWallet: number, t: SwapToken): Promise<bigint> {
    const owner = ctx.address(subWallet);
    const a = SWAP_TOKENS[t].address;
    return a ? ctx.client.readContract({ address: a, abi: erc20Abi, functionName: 'balanceOf', args: [owner] }) : ctx.client.getBalance({ address: owner });
  }

  async function allowance(subWallet: number, token: Address): Promise<bigint> {
    return ctx.client.readContract({ address: token, abi: erc20Abi, functionName: 'allowance', args: [ctx.address(subWallet), ROUTER] });
  }

  async function quote(subWallet: number, p: PancakeQuoteParams, signal?: AbortSignal): Promise<PancakeQuote> {
    checkPair(p.from, p.to);
    const slippageBps = p.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
    checkSlippage(slippageBps);
    const { approve } = swapCall(p.from, p.to, 1n, 0n, ROUTER);
    let q: RouterQuote;
    try {
      q = await routerQuote(ctx.client, p.from, p.to, p.amountIn);
    } catch (e) {
      throw new Error(swapError(e));
    }
    signal?.throwIfAborted();
    const [balance, allowed] = await Promise.all([balanceOf(subWallet, p.from), approve ? allowance(subWallet, approve) : Promise.resolve(maxUint256)]);
    signal?.throwIfAborted();
    const warnings: string[] = [];
    if (q.impactBps >= MAX_IMPACT_BPS) warnings.push(`Price impact is ${(q.impactBps / 100).toFixed(1)}%: this pool is too shallow for that amount. Swap less.`);
    else if (q.impactBps >= WARN_IMPACT_BPS) warnings.push(`Price impact is ${(q.impactBps / 100).toFixed(1)}%: you get noticeably less than the market price.`);
    const enough = p.from === 'BNB' ? balance >= p.amountIn + GAS_RESERVE_WEI : balance >= p.amountIn;
    if (p.from === 'BNB' && balance >= p.amountIn && !enough) warnings.push(`Keep about ${fmt(GAS_RESERVE_WEI, 18)} BNB for network fees.`);
    return {
      ...q,
      from: p.from,
      to: p.to,
      slippageBps,
      minOut: q.path ? minOut(q.amountOut, slippageBps) : q.amountOut,
      price: priceOf(q.amountIn, q.amountOut, p.from, p.to),
      route: routeOf(q, p.from, p.to),
      needsApproval: approve ? allowed < p.amountIn : false,
      balance,
      enough,
      warnings,
    };
  }

  async function swap(subWallet: number, p: PancakeSwapParams, opts?: ActionOptions): Promise<ActionResult & { quote: PancakeQuote }> {
    const me = ctx.address(subWallet);
    const q = await quote(subWallet, p, opts?.signal);
    if (!q.enough) throw new Error(p.from === 'BNB' ? `Not enough BNB: keep about ${fmt(GAS_RESERVE_WEI, 18)} BNB for network fees` : `This sub-wallet holds only ${fmt(q.balance, SWAP_TOKENS[p.from].decimals)} ${p.from}`);
    if (q.impactBps >= (p.maxImpactBps ?? MAX_IMPACT_BPS)) throw new Error(`Price impact ${(q.impactBps / 100).toFixed(1)}% is too high for this pool. Swap less.`);
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? pancakeIntent(q, { label: p.walletLabel, address: me }, p.approveUnlimited) };
    const { call, approve } = swapCall(p.from, p.to, p.amountIn, q.minOut, me);
    const hashes: Hex[] = [];
    try {
      if (approve && q.needsApproval) {
        const amount = p.approveUnlimited ? maxUint256 : p.amountIn;
        hashes.push((await ctx.send(subWallet, { address: approve, abi: erc20Abi, functionName: 'approve', args: [ROUTER, amount] }, o)).hash);
      }
      hashes.push((await ctx.send(subWallet, call, o)).hash);
    } catch (e) {
      if (e instanceof Error && e.name === 'UserRejectedError') throw e;
      if (e instanceof Error && e.name === 'AbortError') throw e;
      const err = new Error(swapError(e), { cause: e });
      throw Object.assign(err, { hashes });
    }
    const fi = SWAP_TOKENS[p.from];
    const ti = SWAP_TOKENS[p.to];
    const verb = q.path ? 'Swapped' : p.from === 'BNB' ? 'Wrapped' : 'Unwrapped';
    return { hashes, quote: q, detail: `${verb} ${fmt(p.amountIn, fi.decimals)} ${fi.symbol} for ${q.path ? 'about ' : ''}${fmt(q.amountOut, ti.decimals)} ${ti.symbol}` };
  }

  async function maxIn(subWallet: number, from: SwapToken): Promise<bigint> {
    const b = await balanceOf(subWallet, from);
    if (from !== 'BNB') return b;
    return b > GAS_RESERVE_WEI ? b - GAS_RESERVE_WEI : 0n;
  }

  async function revoke(subWallet: number, token: Exclude<SwapToken, 'BNB'>, opts?: ActionOptions): Promise<ActionResult> {
    const a = SWAP_TOKENS[token].address!;
    const me = ctx.address(subWallet);
    const intent: SignIntent = {
      title: `Remove PancakeSwap's ${token} allowance`,
      rows: [
        { label: 'Token', value: `${token} · ${a}` },
        { label: 'Spender', value: `PancakeSwap router · ${ROUTER}` },
        { label: 'New allowance', value: '0' },
        { label: 'From', value: me },
      ],
      private: ['That this sub-wallet is yours'],
      public: ['That this sub-wallet removed the allowance'],
      feePayer: 'Paid by the sub-wallet, in BNB',
      steps: [approveStep(a, 'Remove allowance')],
    };
    const { hash } = await ctx.send(subWallet, { address: a, abi: erc20Abi, functionName: 'approve', args: [ROUTER, 0n] }, { ...opts, intent: opts?.intent ?? intent });
    return { hashes: [hash], detail: `Removed the router's ${token} allowance` };
  }

  /** USD per whole token from the pools (USDC = 1), one unbatched read each. Null when a pool can't quote. */
  async function prices(): Promise<Record<SwapToken, number | null>> {
    const usdc = SWAP_TOKENS.USDC.address!;
    const one = async (t: SwapToken): Promise<number | null> => {
      const a = SWAP_TOKENS[t].address ?? WBNB;
      const unit = 10n ** BigInt(SWAP_TOKENS[t].decimals) / 100n; // 0.01 token: small enough to ignore impact
      try {
        const out = await ctx.client.readContract({ address: ROUTER, abi: pancakeRouterAbi, functionName: 'getAmountsOut', args: [unit, [a, usdc]] });
        return (Number(out[1]) / 10 ** SWAP_TOKENS.USDC.decimals) * 100;
      } catch {
        return null;
      }
    };
    const [bnb, nvda, tsla] = await Promise.all([one('WBNB'), one('NVDA'), one('TSLA')]);
    return { USDC: 1, BNB: bnb, WBNB: bnb, NVDA: nvda, TSLA: tsla };
  }

  async function state(subWallet: number): Promise<ProtocolState> {
    const list = PANCAKE_TOKENS.map((s) => SWAP_TOKENS[s]);
    const [raw, px] = await Promise.all([readTokens(ctx, subWallet, list), prices()]);
    return pancakeState(subWallet, ctx.address(subWallet), raw, px);
  }

  return { meta: PANCAKE_META, state, actions: { tokens: tokenList, quote, swap, maxIn, revoke } };
}

/** Balances with USD values, positions (one per held token) and alerts. Shared with the demo adapter. */
export function pancakeState(subWallet: number, address: Address, raw: TokenAmount[], px: Record<SwapToken, number | null>): ProtocolState {
  const balances = raw.map((b) => {
    const p = px[b.symbol as SwapToken];
    return { ...b, usd: p == null ? null : (Number(b.amount) / 10 ** b.decimals) * p };
  });
  const positions: ProtocolPosition[] = balances
    .filter((b) => b.amount > 0n)
    .map((b) => {
      const p = px[b.symbol as SwapToken];
      return {
        id: `token:${b.symbol}`,
        label: b.symbol === 'BNB' ? 'BNB (also pays network fees)' : b.symbol,
        kind: 'swap',
        rows: [
          { label: 'Amount', value: `${fmt(b.amount, b.decimals, 6)} ${b.symbol}` },
          ...(p != null ? [{ label: 'Pool price', value: `${p.toLocaleString('en-US', { maximumFractionDigits: p >= 100 ? 2 : 4 })} USDC` }] : []),
          ...(b.usd != null ? [{ label: 'Value', value: `$${b.usd.toLocaleString('en-US', { maximumFractionDigits: 2 })}` }] : []),
        ],
        valueUsd: b.usd ?? null,
        note: b.testOnly ? 'A test token with no real value' : b.symbol !== 'USDC' && b.symbol !== 'BNB' ? 'Swap back to USDC before returning funds' : undefined,
      };
    });
  const alerts: string[] = [];
  const gas = balances.find((b) => b.symbol === 'BNB')?.amount ?? 0n;
  if (gas < LOW_GAS_WEI) alerts.push(`Low on BNB for network fees (${fmt(gas, 18, 6)} BNB). Swap a little USDC to BNB.`);
  const stuck = balances.filter((b) => b.amount > 0n && (b.symbol === 'WBNB' || b.symbol === 'NVDA' || b.symbol === 'TSLA')).map((b) => b.symbol);
  if (stuck.length) alerts.push(`Only USDC goes back through the relay: swap ${stuck.join(', ')} to USDC before returning funds.`);
  return { subWallet, address, balances, positions, alerts, at: Date.now() };
}
