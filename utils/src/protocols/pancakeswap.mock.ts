import { erc20Abi, maxUint256 } from 'viem';

import type { ActionOptions, AssetSymbol, Hex, SignIntent } from '../api.ts';
import { MOCK_PRICES, fromLedger, toLedger } from './mock-shared.ts';
import { pathFor, ROUTER, SWAP_TOKENS, swapCall, WBNB, type SwapToken } from './pancake-router.ts';
import {
  DEFAULT_SLIPPAGE_BPS,
  GAS_RESERVE_WEI,
  MAX_IMPACT_BPS,
  MAX_SLIPPAGE_BPS,
  PANCAKE_META,
  PANCAKE_TOKENS,
  WARN_IMPACT_BPS,
  pancakeIntent,
  pancakeState,
  priceOf,
  type PancakeQuote,
  type PancakeQuoteParams,
  type PancakeSwapActions,
  type PancakeSwapParams,
} from './pancakeswap.ts';
import { approveStep, fmt, minOut } from './shared.ts';
import type { ActionResult, MockProtocolContext, ProtocolAdapter, TokenAmount } from './types.ts';

/**
 * Demo PancakeSwap: constant-product v2 pools with the 0.25% fee, shaped like testnet's (a shallow USDC/WBNB pool,
 * deep NVDA and TSLA pools), so price impact reads the same as live. USDC, NVDA and TSLA come from the shared demo
 * ledger; native BNB is the sub-wallet's gas plus what it bought here; WBNB and allowances live in this adapter's memory.
 */

const FEE_NUM = 9975n;
const FEE_DEN = 10_000n;

interface Pool {
  usdc: bigint; // 6 decimals
  other: bigint; // 18 decimals
}

interface Memory {
  /** Native BNB bought here, on top of the ledger's gas (wei). */
  bnb: bigint;
  wbnb: bigint;
  allowance: Partial<Record<SwapToken, bigint>>;
}

const e18 = 10n ** 18n;
const usdcUnits = (n: number) => BigInt(Math.round(n * 1e6));
const pool = (usdc: number, price: number): Pool => ({ usdc: usdcUnits(usdc), other: (usdcUnits(usdc) * e18) / usdcUnits(price) });

/** amountOut on one v2 hop. */
function hop(amountIn: bigint, reserveIn: bigint, reserveOut: bigint): bigint {
  if (amountIn <= 0n) return 0n;
  const inWithFee = amountIn * FEE_NUM;
  return (inWithFee * reserveOut) / (reserveIn * FEE_DEN + inWithFee);
}

export function createPancakeSwapMock(ctx: MockProtocolContext): ProtocolAdapter<PancakeSwapActions> {
  const pools: Record<'WBNB' | 'NVDA' | 'TSLA', Pool> = {
    WBNB: pool(1_058, MOCK_PRICES.BNB),
    NVDA: pool(38_583, MOCK_PRICES.NVDA),
    TSLA: pool(39_263, MOCK_PRICES.TSLA),
  };
  const poolOf = (t: SwapToken) => pools[t === 'BNB' ? 'WBNB' : (t as 'WBNB' | 'NVDA' | 'TSLA')];
  const mem = (i: number) => ctx.memory<Memory>(i, () => ({ bnb: 0n, wbnb: 0n, allowance: {} }));

  function balance(i: number, t: SwapToken): bigint {
    switch (t) {
      case 'BNB':
        return ctx.wallet.gas(i) + mem(i).bnb;
      case 'WBNB':
        return mem(i).wbnb;
      default:
        return fromLedger(ctx.wallet.balance(i, t as AssetSymbol), SWAP_TOKENS[t].decimals);
    }
  }

  function adjust(i: number, t: SwapToken, delta: bigint) {
    const m = mem(i);
    if (t === 'WBNB') {
      if (m.wbnb + delta < 0n) throw new Error('Not enough WBNB');
      m.wbnb += delta;
    } else if (t === 'BNB') {
      if (delta >= 0n) m.bnb += delta;
      else {
        const take = -delta;
        if (take > m.bnb + ctx.wallet.gas(i)) throw new Error('Not enough BNB');
        const fromBought = take < m.bnb ? take : m.bnb;
        m.bnb -= fromBought;
        if (take > fromBought) ctx.wallet.spendGas(i, take - fromBought);
      }
    } else {
      ctx.wallet.adjust(i, t as AssetSymbol, toLedger(delta, SWAP_TOKENS[t].decimals));
    }
  }

  /** Amounts along the route (USDC hub), as getAmountsOut would return them. */
  function amountsOut(from: SwapToken, to: SwapToken, amountIn: bigint): bigint[] | undefined {
    const wrap = (from === 'BNB' && to === 'WBNB') || (from === 'WBNB' && to === 'BNB');
    if (wrap) return undefined;
    if (from === 'USDC') return [amountIn, hop(amountIn, poolOf(to).usdc, poolOf(to).other)];
    if (to === 'USDC') return [amountIn, hop(amountIn, poolOf(from).other, poolOf(from).usdc)];
    const mid = hop(amountIn, poolOf(from).other, poolOf(from).usdc);
    return [amountIn, mid, hop(mid, poolOf(to).usdc, poolOf(to).other)];
  }

  function apply(from: SwapToken, to: SwapToken, amounts: bigint[]) {
    const legs: [SwapToken, SwapToken, bigint, bigint][] = amounts.length === 2 ? [[from, to, amounts[0]!, amounts[1]!]] : [[from, 'USDC', amounts[0]!, amounts[1]!], ['USDC', to, amounts[1]!, amounts[2]!]];
    for (const [a, b, inn, out] of legs) {
      if (a === 'USDC') {
        poolOf(b).usdc += inn;
        poolOf(b).other -= out;
      } else {
        poolOf(a).other += inn;
        poolOf(a).usdc -= out;
      }
    }
  }

  async function quote(i: number, p: PancakeQuoteParams, signal?: AbortSignal): Promise<PancakeQuote> {
    if (!PANCAKE_TOKENS.includes(p.from) || !PANCAKE_TOKENS.includes(p.to)) throw new Error('PancakeSwap here swaps USDC, BNB, WBNB, NVDA and TSLA');
    if (p.from === p.to) throw new Error('Pick two different tokens');
    if (p.amountIn <= 0n) throw new Error('Enter an amount above zero');
    const slippageBps = p.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
    if (!Number.isFinite(slippageBps) || slippageBps < 0 || slippageBps > MAX_SLIPPAGE_BPS) throw new Error(`Slippage must be between 0% and ${MAX_SLIPPAGE_BPS / 100}%`);
    await ctx.sleep(350, signal);
    const amounts = amountsOut(p.from, p.to, p.amountIn);
    const amountOut = amounts ? amounts[amounts.length - 1]! : p.amountIn;
    let impactBps = 0;
    if (amounts) {
      const small = p.amountIn / 1000n;
      const ref = small > 0n ? amountsOut(p.from, p.to, small)! : undefined;
      const refOut = ref ? ref[ref.length - 1]! * 1000n : 0n;
      impactBps = refOut > 0n ? Math.max(0, Number(((refOut - amountOut) * 10_000n) / refOut)) : 0;
    }
    const path = amounts ? pathFor(p.from, p.to) : undefined;
    const route: SwapToken[] = amounts ? (amounts.length === 3 ? [p.from, 'USDC', p.to] : [p.from, p.to]) : [p.from, p.to];
    const bal = balance(i, p.from);
    const enough = p.from === 'BNB' ? bal >= p.amountIn + GAS_RESERVE_WEI : bal >= p.amountIn;
    const warnings: string[] = [];
    if (impactBps >= MAX_IMPACT_BPS) warnings.push(`Price impact is ${(impactBps / 100).toFixed(1)}%: this pool is too shallow for that amount. Swap less.`);
    else if (impactBps >= WARN_IMPACT_BPS) warnings.push(`Price impact is ${(impactBps / 100).toFixed(1)}%: you get noticeably less than the market price.`);
    if (p.from === 'BNB' && bal >= p.amountIn && !enough) warnings.push(`Keep about ${fmt(GAS_RESERVE_WEI, 18)} BNB for network fees.`);
    const needsApproval = p.from !== 'BNB' && !(p.from === 'WBNB' && p.to === 'BNB') && (mem(i).allowance[p.from] ?? 0n) < p.amountIn;
    return {
      amountIn: p.amountIn,
      amountOut,
      path,
      impactBps,
      from: p.from,
      to: p.to,
      slippageBps,
      minOut: amounts ? minOut(amountOut, slippageBps) : amountOut,
      price: priceOf(p.amountIn, amountOut, p.from, p.to),
      route,
      needsApproval,
      balance: bal,
      enough,
      warnings,
    };
  }

  async function swap(i: number, p: PancakeSwapParams, opts?: ActionOptions): Promise<ActionResult & { quote: PancakeQuote }> {
    const me = ctx.address(i);
    const q = await quote(i, p, opts?.signal);
    if (!q.enough) throw new Error(p.from === 'BNB' ? `Not enough BNB: keep about ${fmt(GAS_RESERVE_WEI, 18)} BNB for network fees` : `This sub-wallet holds only ${fmt(q.balance, SWAP_TOKENS[p.from].decimals)} ${p.from}`);
    if (q.impactBps >= (p.maxImpactBps ?? MAX_IMPACT_BPS)) throw new Error(`Price impact ${(q.impactBps / 100).toFixed(1)}% is too high for this pool. Swap less.`);
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? pancakeIntent(q, { label: p.walletLabel, address: me }, p.approveUnlimited) };
    const { call, approve } = swapCall(p.from, p.to, p.amountIn, q.minOut, me);
    const calls = [...(approve && q.needsApproval ? [{ address: approve, abi: erc20Abi, functionName: 'approve', args: [ROUTER, p.approveUnlimited ? maxUint256 : p.amountIn] }] : []), call];
    const results = await ctx.send(i, calls, o);
    const amounts = amountsOut(p.from, p.to, p.amountIn);
    const out = amounts ? amounts[amounts.length - 1]! : p.amountIn;
    if (amounts) apply(p.from, p.to, amounts);
    adjust(i, p.from, -p.amountIn);
    adjust(i, p.to, out);
    if (approve && q.needsApproval) {
      const m = mem(i);
      m.allowance[p.from] = p.approveUnlimited ? maxUint256 : p.amountIn;
    }
    if (approve) {
      const m = mem(i);
      const a = m.allowance[p.from] ?? 0n;
      if (a !== maxUint256) m.allowance[p.from] = a > p.amountIn ? a - p.amountIn : 0n;
    }
    const fi = SWAP_TOKENS[p.from];
    const ti = SWAP_TOKENS[p.to];
    const verb = amounts ? 'Swapped' : p.from === 'BNB' ? 'Wrapped' : 'Unwrapped';
    return { hashes: results.map((r) => r.hash as Hex), quote: q, detail: `${verb} ${fmt(p.amountIn, fi.decimals)} ${fi.symbol} for ${fmt(out, ti.decimals)} ${ti.symbol}` };
  }

  async function maxIn(i: number, from: SwapToken): Promise<bigint> {
    await ctx.sleep(100);
    const b = balance(i, from);
    if (from !== 'BNB') return b;
    return b > GAS_RESERVE_WEI ? b - GAS_RESERVE_WEI : 0n;
  }

  async function revoke(i: number, token: Exclude<SwapToken, 'BNB'>, opts?: ActionOptions): Promise<ActionResult> {
    const a = SWAP_TOKENS[token].address!;
    const intent: SignIntent = {
      title: `Remove PancakeSwap's ${token} allowance`,
      rows: [
        { label: 'Token', value: `${token} · ${a}` },
        { label: 'Spender', value: `PancakeSwap router · ${ROUTER}` },
        { label: 'New allowance', value: '0' },
      ],
      private: ['That this sub-wallet is yours'],
      public: ['That this sub-wallet removed the allowance'],
      feePayer: 'Paid by the sub-wallet, in BNB',
      steps: [approveStep(a, 'Remove allowance')],
    };
    const [r] = await ctx.send(i, [{ address: a, abi: erc20Abi, functionName: 'approve', args: [ROUTER, 0n] }], { ...opts, intent: opts?.intent ?? intent });
    mem(i).allowance[token] = 0n;
    return { hashes: [r!.hash as Hex], detail: `Removed the router's ${token} allowance` };
  }

  function prices(): Record<SwapToken, number | null> {
    const px = (t: 'WBNB' | 'NVDA' | 'TSLA') => Number(pools[t].usdc) / 1e6 / (Number(pools[t].other) / 1e18);
    const bnb = px('WBNB');
    return { USDC: 1, BNB: bnb, WBNB: bnb, NVDA: px('NVDA'), TSLA: px('TSLA') };
  }

  async function state(i: number) {
    await ctx.sleep(300);
    const raw: TokenAmount[] = PANCAKE_TOKENS.map((s) => ({ symbol: s, token: s === 'BNB' ? undefined : s === 'WBNB' ? WBNB : SWAP_TOKENS[s].address, decimals: SWAP_TOKENS[s].decimals, amount: balance(i, s), testOnly: SWAP_TOKENS[s].testOnly }));
    return pancakeState(i, ctx.address(i), raw, prices());
  }

  return {
    meta: PANCAKE_META,
    state,
    actions: {
      tokens: () => PANCAKE_TOKENS.map((s) => ({ symbol: s, decimals: SWAP_TOKENS[s].decimals, address: SWAP_TOKENS[s].address, testOnly: SWAP_TOKENS[s].testOnly })),
      quote,
      swap,
      maxIn,
      revoke,
    },
  };
}
