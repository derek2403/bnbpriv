import { encodeFunctionData, erc20Abi, maxUint256 } from 'viem';

import type { ActionOptions, Address, AssetSymbol, Hex } from '../api.ts';
import { isAssetSymbol } from '../chain.ts';
import { MOCK_PRICES, fromLedger, toLedger } from './mock-shared.ts';
import {
  PANCAKE_TESTNET_TOKENS,
  PCS,
  USDC,
  V2_FARMS,
  V3_FARMS,
  WBNB,
  asAddress,
  atLeast,
  displayPrice,
  listedTokens,
  lpMinted,
  masterChefV2Abi,
  masterChefV3Abi,
  poolAddress,
  positionManagerAbi,
  sqrtAt,
  v2Out,
  v2Quote,
  v2RouterAbi,
  v3Amounts,
  v3Liquidity,
  type PcsToken,
  type V3Fee,
} from './pancakeswap-data.ts';
import {
  DEFAULT_SETTINGS,
  DEFAULT_SLIPPAGE_BPS,
  QUOTE_REUSE_MS,
  MAX_IMPACT_BPS,
  PANCAKE_META,
  addLiquidityIntent,
  candidatePaths,
  checkSettings,
  checkSlippage,
  deadlineIn,
  impactWarnings,
  pancakeIntent,
  pancakeState,
  priceOf,
  removeLiquidityIntent,
  revokeIntent,
  rewardText,
  simpleIntent,
  spenderName,
  swapCallFor,
  v3AddIntent,
  v3AddQuoteFrom,
  v3RemoveIntent,
  type ApprovalRow,
  type LpPosition,
  type PancakeOverview,
  type PancakeQuote,
  type PancakeQuoteParams,
  type PancakeSettings,
  type PancakeSwapActions,
  type PancakeSwapParams,
  type PairInfo,
  type TokenId,
  type V2FarmState,
  type V3AddParams,
  type V3Position,
} from './pancakeswap.ts';
import { approveStep, fmt } from './shared.ts';
import type { ActionResult, MockProtocolContext, ProtocolAdapter, SubWalletCall } from './types.ts';

/**
 * Demo PancakeSwap: constant-product v2 pools with the 0.25% fee, shaped like testnet's (a shallow USDC/WBNB pool,
 * deep stock pools, PancakeSwap's tokens against WBNB), v3 positions priced off the same pools, and farms that accrue
 * by the clock. USDC and the stocks come from the shared demo ledger; native BNB is the sub-wallet's gas plus what it
 * bought here; everything else lives in this adapter's memory. Same calls and sheets as live.
 */

const units = (n: number, decimals: number) => BigInt(Math.round(n * 1e6)) * 10n ** BigInt(decimals) / 1_000_000n;

/** Demo test prices (USDC per token) for PancakeSwap's tokens; worthless in fact. */
const PANCAKE_PRICES: Record<string, number> = { CAKE: 2.4, 'CAKE.old': 0.000000001, BUSD: 1, USDT: 1, DAI: 1, BTCB: 64_000, ETH: 3_100 };

interface Pool {
  /** Sorted pool addresses and reserves in that order. */
  t0: Address;
  t1: Address;
  r0: bigint;
  r1: bigint;
  total: bigint;
  address: Address;
}

interface Memory {
  /** Native BNB bought here, on top of the ledger's gas (wei). */
  bnb: bigint;
  /** Balances of tokens outside the ledger, by pool address. */
  held: Map<Address, bigint>;
  /** `${token}:${spender}` → amount. */
  allowance: Map<string, bigint>;
  /** Wallet LP by pool address. */
  lp: Map<Address, bigint>;
  farms: Map<number, { staked: bigint; since: number; owed: bigint }>;
  v3: { id: bigint; t0: Address; t1: Address; fee: V3Fee; tl: number; tu: number; liquidity: number; staked: boolean; since: number; feesSince: number; cakeOwed: bigint }[];
  pairs: Set<Address>;
}

let nextPosition = 90_000n;
const fakePair = (a: Address, b: Address): Address => `0x${(BigInt(a) ^ BigInt(b)).toString(16).padStart(40, '0').slice(-40)}` as Address;

export function createPancakeSwapMock(ctx: MockProtocolContext): ProtocolAdapter<PancakeSwapActions> {
  const custom: PcsToken[] = [];
  let settingsNow: PancakeSettings = { ...DEFAULT_SETTINGS };
  const allTokens = () => [...listedTokens(), ...custom.filter((c) => !listedTokens().some((t) => t.address === c.address))];
  const byAddr = (a: Address) => allTokens().find((t) => t.address === a) ?? listedTokens().find((t) => t.id === 'WBNB')!;
  const mem = (i: number) => ctx.memory<Memory>(i, () => ({ bnb: 0n, held: new Map(), allowance: new Map(), lp: new Map(), farms: new Map(), v3: [], pairs: new Set() }));

  // ---------------- pools

  const usdOf = (t: PcsToken): number => (t.id === 'USDC' ? 1 : t.id === 'BNB' || t.id === 'WBNB' ? MOCK_PRICES.BNB! : (MOCK_PRICES[t.id as AssetSymbol] ?? PANCAKE_PRICES[t.id] ?? 100));
  const pools = new Map<string, Pool>();
  const key = (a: Address, b: Address) => (a.toLowerCase() < b.toLowerCase() ? `${a}:${b}` : `${b}:${a}`);
  function seed(a: PcsToken, b: PcsToken, usdPerSide: number) {
    const [x, y] = poolAddress(a).toLowerCase() < poolAddress(b).toLowerCase() ? [a, b] : [b, a];
    const r0 = units(usdPerSide / usdOf(x), x.decimals);
    const r1 = units(usdPerSide / usdOf(y), y.decimals);
    const k = key(poolAddress(x), poolAddress(y));
    const address = V2_FARMS.find((f) => key(poolAddress(T(f.tokens[0])), poolAddress(T(f.tokens[1]))) === k)?.pair ?? fakePair(poolAddress(x), poolAddress(y));
    pools.set(k, { t0: poolAddress(x), t1: poolAddress(y), r0, r1, total: 10n ** 21n, address });
  }
  const T = (id: string) => listedTokens().find((t) => t.id === id)!;
  seed(T('USDC'), T('WBNB'), 1_058);
  for (const t of listedTokens()) if (t.source === 'snap' && t.address && t.id !== 'USDC' && t.id !== 'WBNB') seed(T('USDC'), t, 39_000);
  for (const t of PANCAKE_TESTNET_TOKENS) seed(t, T('WBNB'), t.id === 'CAKE.old' ? 50_000 : 5_000);
  const pool = (a: Address, b: Address) => pools.get(key(a, b));
  const poolByAddress = (address: Address) => [...pools.values()].find((p) => p.address === address);

  function outAlong(path: Address[], amountIn: bigint): bigint {
    let x = amountIn;
    for (let k = 0; k < path.length - 1; k++) {
      const p = pool(path[k]!, path[k + 1]!);
      if (!p) return 0n;
      const fwd = p.t0 === path[k];
      x = v2Out(x, fwd ? p.r0 : p.r1, fwd ? p.r1 : p.r0);
    }
    return x;
  }
  function applyAlong(path: Address[], amountIn: bigint) {
    let x = amountIn;
    for (let k = 0; k < path.length - 1; k++) {
      const p = pool(path[k]!, path[k + 1]!)!;
      const fwd = p.t0 === path[k];
      const out = v2Out(x, fwd ? p.r0 : p.r1, fwd ? p.r1 : p.r0);
      if (fwd) [p.r0, p.r1] = [p.r0 + x, p.r1 - out];
      else [p.r1, p.r0] = [p.r1 + x, p.r0 - out];
      x = out;
    }
  }
  function best(from: PcsToken, to: PcsToken, amountIn: bigint) {
    let r: { path: Address[]; out: bigint } | null = null;
    for (const path of candidatePaths(poolAddress(from), poolAddress(to))) {
      const out = outAlong(path, amountIn);
      if (out > 0n && (!r || out > r.out)) r = { path, out };
    }
    return r;
  }
  /** sqrt of the raw price token1/token0 of a pair, from its v2 pool. */
  function sqrtOf(t0: Address, t1: Address): number {
    const p = pool(t0, t1);
    if (!p) return 0;
    const [r0, r1] = p.t0 === t0 ? [p.r0, p.r1] : [p.r1, p.r0];
    return Math.sqrt(Number(r1) / Number(r0));
  }

  // ---------------- balances

  function balance(i: number, t: PcsToken): bigint {
    if (!t.address) return ctx.wallet.gas(i) + mem(i).bnb;
    if (isAssetSymbol(t.id) && t.source === 'snap') return fromLedger(ctx.wallet.balance(i, t.id), t.decimals);
    return mem(i).held.get(t.address) ?? 0n;
  }
  function adjust(i: number, t: PcsToken, delta: bigint) {
    const m = mem(i);
    if (!t.address) {
      // BNB received is the account's own BNB (native), the same balance every screen reads.
      if (delta >= 0n) ctx.wallet.addGas(i, delta);
      else {
        const take = -delta;
        if (take > m.bnb + ctx.wallet.gas(i)) throw new Error('Not enough BNB');
        const fromBought = take < m.bnb ? take : m.bnb;
        m.bnb -= fromBought;
        if (take > fromBought) ctx.wallet.spendGas(i, take - fromBought);
      }
    } else if (isAssetSymbol(t.id) && t.source === 'snap') {
      ctx.wallet.adjust(i, t.id, toLedger(delta, t.decimals));
    } else {
      const next = (m.held.get(t.address) ?? 0n) + delta;
      if (next < 0n) throw new Error(`Not enough ${t.symbol}`);
      m.held.set(t.address, next);
    }
  }
  const allowanceOf = (i: number, token: Address, spender: Address) => mem(i).allowance.get(`${token}:${spender}`) ?? 0n;
  /** The approve call when short (and records it), for ctx.send's list. */
  function approveCalls(i: number, token: Address | undefined, spender: Address, amount: bigint, unlimited = false): SubWalletCall[] {
    if (!token || allowanceOf(i, token, spender) >= amount) return [];
    return [{ address: token, abi: erc20Abi, functionName: 'approve', args: [spender, unlimited ? maxUint256 : amount] }];
  }
  function spend(i: number, token: Address | undefined, spender: Address, amount: bigint) {
    if (!token) return;
    const k = `${token}:${spender}`;
    const a = mem(i).allowance.get(k) ?? 0n;
    if (a !== maxUint256) mem(i).allowance.set(k, a > amount ? a - amount : 0n);
  }
  function grant(i: number, calls: SubWalletCall[]) {
    for (const c of calls) if (c.functionName === 'approve') mem(i).allowance.set(`${c.address}:${(c.args as [Address, bigint])[0]}`, (c.args as [Address, bigint])[1]);
  }
  const hashesOf = (r: { hash: Hex | string }[]) => [...new Set(r.map((x) => x.hash as Hex))];
  /** All of an action's calls as one transaction (one sheet, one demo fee), as live's ctx.sendCalls. */
  async function send(i: number, calls: SubWalletCall[], o: ActionOptions, spends?: { token: Address | 'native'; amount: bigint }[]): Promise<{ hash: Hex }[]> {
    const r = await ctx.sendCalls(i, calls, { ...o, spends });
    return (r.hashes?.length ? r.hashes : [r.hash]).map((hash) => ({ hash }));
  }

  async function resolve(id: TokenId): Promise<PcsToken> {
    const t = allTokens().find((x) => x.id === id) ?? (asAddress(id) ? allTokens().find((x) => x.address === asAddress(id)) : undefined);
    if (t) return t;
    if (asAddress(id)) return (await findToken(id)).token;
    throw new Error(`Unknown token ${id}`);
  }

  async function findToken(text: string) {
    const address = asAddress(text);
    if (!address) throw new Error('Paste a token contract address (0x followed by 40 characters)');
    await ctx.sleep(400);
    const listed = allTokens().find((t) => t.address === address);
    if (listed) return { token: listed, hasPool: true, warnings: listed.source === 'custom' ? ['Anyone can deploy a token with any name and symbol. Check the address is the one you mean.'] : [] };
    const token: PcsToken = { id: address, symbol: 'DEMO', name: 'A pasted token (demo)', address, decimals: 18, source: 'custom' };
    return { token, hasPool: false, warnings: ['Anyone can deploy a token with any name and symbol. Check the address is the one you mean.', 'No PancakeSwap v2 pool with WBNB or USDC: swaps may not be possible (a v3 pool may still work).'] };
  }

  // ---------------- swaps

  async function poolQuote(p: PancakeQuoteParams, signal?: AbortSignal) {
    if (p.from === p.to) throw new Error('Pick two different tokens');
    if (p.amountIn <= 0n) throw new Error('Enter an amount above zero');
    const slippageBps = p.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
    checkSlippage(slippageBps);
    await ctx.sleep(350, signal);
    const [from, to] = await Promise.all([resolve(p.from), resolve(p.to)]);
    const base = { from: p.from, to: p.to, fromToken: from, toToken: to, amountIn: p.amountIn, slippageBps };
    let q: Omit<PancakeQuote, 'needsApproval' | 'balance' | 'enough' | 'warnings' | 'at' | 'account'>;
    if (poolAddress(from) === poolAddress(to)) {
      q = { ...base, amountOut: p.amountIn, kind: from.address ? 'unwrap' : 'wrap', impactBps: 0, minOut: p.amountIn, price: 1, route: [from.symbol, to.symbol] };
    } else {
      const r = best(from, to, p.amountIn);
      if (!r) throw new Error(`No PancakeSwap pool route from ${from.symbol} to ${to.symbol} on testnet`);
      const small = p.amountIn / 1000n;
      const ref = small > 0n ? outAlong(r.path, small) * 1000n : 0n;
      const impactBps = ref > 0n ? Math.max(0, Number(((ref - r.out) * 10_000n) / ref)) : 0;
      q = {
        ...base,
        amountOut: r.out,
        kind: 'v2',
        path: r.path,
        impactBps,
        minOut: atLeast(r.out, slippageBps),
        price: priceOf(p.amountIn, r.out, from, to),
        route: r.path.map((a, k) => (k === 0 ? from.symbol : k === r.path.length - 1 ? to.symbol : byAddr(a).symbol)),
        spender: from.address ? PCS.v2Router : undefined,
      };
    }
    return q;
  }

  async function quote(i: number, p: PancakeQuoteParams, signal?: AbortSignal): Promise<PancakeQuote> {
    const q = await poolQuote(p, signal);
    const from = q.fromToken;
    const bal = balance(i, from);
    const reserve = from.address ? 0n : await ctx.feeReserve(i, 'native');
    const enough = bal >= p.amountIn + reserve;
    const warnings = impactWarnings(q.impactBps);
    if (!from.address && bal >= p.amountIn && !enough) warnings.push(`Keep about ${fmt(reserve, 18)} BNB for network fees.`);
    // The demo reads both parts at once: never provisional (live: accountPending until the account part answers).
    return { ...q, needsApproval: !!q.spender && allowanceOf(i, from.address!, q.spender) < p.amountIn, balance: bal, enough, warnings, at: Date.now(), account: ctx.address(i), accountPending: false };
  }

  async function swap(i: number, p: PancakeSwapParams, opts?: ActionOptions): Promise<ActionResult & { quote: PancakeQuote }> {
    const me = ctx.address(i);
    const reused = p.quote && Date.now() - p.quote.at <= QUOTE_REUSE_MS && p.quote.account === me && p.quote.from === p.from && p.quote.to === p.to && p.quote.amountIn === p.amountIn && (p.slippageBps ?? p.quote.slippageBps) === p.quote.slippageBps;
    const q = reused ? p.quote! : await quote(i, p, opts?.signal);
    if (!q.enough) throw new Error(!q.fromToken.address ? `Not enough BNB: this account holds ${fmt(q.balance, 18, 6)} BNB${q.balance >= q.amountIn ? ' and keeps a little for network fees' : ''}` : `This account holds only ${fmt(q.balance, q.fromToken.decimals)} ${q.fromToken.symbol}`);
    if (q.impactBps >= (p.maxImpactBps ?? MAX_IMPACT_BPS)) throw new Error(`Price impact ${(q.impactBps / 100).toFixed(1)}% is too high for this pool. Swap less.`);
    const deadlineMin = p.deadlineMin ?? DEFAULT_SETTINGS.deadlineMin;
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? pancakeIntent(q, { label: p.walletLabel, address: me }, p.approveUnlimited, deadlineMin) };
    const approvals = q.spender ? approveCalls(i, q.fromToken.address, q.spender, p.amountIn, p.approveUnlimited) : [];
    const r = await send(i, [...approvals, swapCallFor(q, me, deadlineIn(deadlineMin))], o, [{ token: q.fromToken.address ?? 'native', amount: p.amountIn }]);
    grant(i, approvals);
    if (q.path) applyAlong(q.path, p.amountIn);
    adjust(i, q.fromToken, -p.amountIn);
    adjust(i, q.toToken, q.amountOut);
    if (q.spender) spend(i, q.fromToken.address, q.spender, p.amountIn);
    const verb = q.kind === 'wrap' ? 'Wrapped' : q.kind === 'unwrap' ? 'Unwrapped' : 'Swapped';
    return { hashes: hashesOf(r), quote: q, detail: `${verb} ${fmt(p.amountIn, q.fromToken.decimals, 6)} ${q.fromToken.symbol} for ${fmt(q.amountOut, q.toToken.decimals, 6)} ${q.toToken.symbol}` };
  }

  async function maxIn(i: number, from: TokenId): Promise<bigint> {
    await ctx.sleep(100);
    const t = await resolve(from);
    const b = balance(i, t);
    if (t.address) return b;
    const reserve = await ctx.feeReserve(i, 'native');
    return b > reserve ? b - reserve : 0n;
  }

  async function toUsdc(i: number, p: { slippageBps?: number; deadlineMin?: number; walletLabel?: string } = {}, opts?: ActionOptions) {
    const me = ctx.address(i);
    const skipped: string[] = [];
    const quotes: PancakeQuote[] = [];
    for (const t of allTokens()) {
      if (!t.address || t.id === 'USDC' || balance(i, t) === 0n) continue;
      try {
        const q = await quote(i, { from: t.id, to: 'USDC', amountIn: balance(i, t), slippageBps: p.slippageBps }, opts?.signal);
        if (q.impactBps >= MAX_IMPACT_BPS) skipped.push(`${t.symbol} (price impact ${(q.impactBps / 100).toFixed(1)}%)`);
        else if (q.amountOut === 0n) skipped.push(`${t.symbol} (worth nothing in USDC)`);
        else quotes.push(q);
      } catch {
        skipped.push(`${t.symbol} (no route to USDC)`);
      }
    }
    if (!quotes.length) throw new Error(skipped.length ? `Nothing can be swapped to USDC: ${skipped.join(', ')}` : 'Nothing to swap: this account holds only USDC and BNB');
    const total = quotes.reduce((s, q) => s + q.amountOut, 0n);
    const intent = {
      title: `Swap ${quotes.length} token${quotes.length > 1 ? 's' : ''} to USDC`,
      rows: [
        ...quotes.map((q) => ({ label: q.fromToken.symbol, value: `${fmt(q.amountIn, q.fromToken.decimals, 6)} → about ${fmt(q.amountOut, 6, 2)} USDC (${q.route.join(' → ')})` })),
        { label: 'Receive about', value: `${fmt(total, 6, 2)} USDC in all` },
        ...(skipped.length ? [{ label: 'Left as they are', value: skipped.join(', ') }] : []),
        { label: 'From', value: p.walletLabel ? `${p.walletLabel} · ${me}` : me },
      ],
      private: ['That this account is yours: the relay funded it with no on-chain link to you'],
      public: ['Each swap, at the account address'],
      steps: quotes.flatMap((q) => [approveStep(q.fromToken.address!), { label: `Swap ${q.fromToken.symbol}`, contract: q.spender }]),
    };
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? intent };
    const calls = quotes.flatMap((q) => [...approveCalls(i, q.fromToken.address, q.spender!, q.amountIn), swapCallFor(q, me, deadlineIn(p.deadlineMin))]);
    const r = await send(i, calls, o, quotes.map((q) => ({ token: q.fromToken.address!, amount: q.amountIn })));
    for (const q of quotes) {
      applyAlong(q.path!, q.amountIn);
      adjust(i, q.fromToken, -q.amountIn);
      adjust(i, q.toToken, q.amountOut);
    }
    return { hashes: hashesOf(r), skipped, detail: `Swapped ${quotes.map((q) => q.fromToken.symbol).join(', ')} for about ${fmt(total, 6, 2)} USDC` };
  }

  // ---------------- v2 liquidity

  function pairInfo(i: number, A: PcsToken, B: PcsToken): PairInfo {
    if (poolAddress(A) === poolAddress(B)) throw new Error('Pick two different tokens (BNB and WBNB are the same in a pool)');
    const p = pool(poolAddress(A), poolAddress(B));
    const [balanceA, balanceB] = [balance(i, A), balance(i, B)];
    if (!p) return { pair: null, tokenA: A, tokenB: B, reserveA: 0n, reserveB: 0n, totalSupply: 0n, lp: 0n, balanceA, balanceB, price: 0 };
    const aFirst = p.t0 === poolAddress(A);
    const [reserveA, reserveB] = aFirst ? [p.r0, p.r1] : [p.r1, p.r0];
    return { pair: p.address, tokenA: A, tokenB: B, reserveA, reserveB, totalSupply: p.total, lp: mem(i).lp.get(p.address) ?? 0n, balanceA, balanceB, price: Number(reserveB) / 10 ** B.decimals / (Number(reserveA) / 10 ** A.decimals) };
  }

  async function addLiquidity(i: number, p: Parameters<PancakeSwapActions['addLiquidity']>[1], opts?: ActionOptions): Promise<ActionResult> {
    const me = ctx.address(i);
    const slippageBps = p.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
    checkSlippage(slippageBps);
    await ctx.sleep(300);
    const [A, B] = await Promise.all([resolve(p.a), resolve(p.b)]);
    const info = pairInfo(i, A, B);
    if (!info.pair) throw new Error('The demo has no pool for these tokens: pick tokens that trade against WBNB or USDC');
    if (p.amountA <= 0n) throw new Error('Enter an amount above zero');
    const amountB = v2Quote(p.amountA, info.reserveA, info.reserveB);
    if (amountB <= 0n) throw new Error('That amount is too small for this pool');
    const reserve = A.address && B.address ? 0n : await ctx.feeReserve(i, 'native');
    if (info.balanceA < (A.address ? p.amountA : p.amountA + reserve)) throw new Error(`Not enough ${A.symbol}: this account holds ${fmt(info.balanceA, A.decimals, 6)}`);
    if (info.balanceB < (B.address ? amountB : amountB + reserve)) throw new Error(`Not enough ${B.symbol}: you need ${fmt(amountB, B.decimals, 6)} and hold ${fmt(info.balanceB, B.decimals, 6)}`);
    const lp = lpMinted(p.amountA, amountB, info.reserveA, info.reserveB, info.totalSupply);
    const share = Number(lp) / Number(info.totalSupply + lp);
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? addLiquidityIntent({ tokenA: A, tokenB: B, amountA: p.amountA, amountB, lp, share, newPool: false, slippageBps }, { label: p.walletLabel, address: me }) };
    const approvals = [...approveCalls(i, A.address, PCS.v2Router, p.amountA), ...approveCalls(i, B.address, PCS.v2Router, amountB)];
    const until = deadlineIn(p.deadlineMin);
    const call: SubWalletCall =
      !A.address || !B.address
        ? { address: PCS.v2Router, abi: v2RouterAbi, functionName: 'addLiquidityETH', args: [(A.address ?? B.address)!, A.address ? p.amountA : amountB, 0n, 0n, me, until], value: A.address ? amountB : p.amountA }
        : { address: PCS.v2Router, abi: v2RouterAbi, functionName: 'addLiquidity', args: [A.address, B.address, p.amountA, amountB, atLeast(p.amountA, slippageBps), atLeast(amountB, slippageBps), me, until] };
    const r = await send(i, [...approvals, call], o);
    adjust(i, A, -p.amountA);
    adjust(i, B, -amountB);
    const pl = pool(poolAddress(A), poolAddress(B))!;
    if (pl.t0 === poolAddress(A)) [pl.r0, pl.r1] = [pl.r0 + p.amountA, pl.r1 + amountB];
    else [pl.r0, pl.r1] = [pl.r0 + amountB, pl.r1 + p.amountA];
    pl.total += lp;
    mem(i).lp.set(pl.address, (mem(i).lp.get(pl.address) ?? 0n) + lp);
    mem(i).pairs.add(pl.address);
    return { hashes: hashesOf(r), detail: `Added ${fmt(p.amountA, A.decimals, 6)} ${A.symbol} and ${fmt(amountB, B.decimals, 6)} ${B.symbol} to the pool` };
  }

  async function removeLiquidity(i: number, p: Parameters<PancakeSwapActions['removeLiquidity']>[1], opts?: ActionOptions): Promise<ActionResult> {
    const me = ctx.address(i);
    if (!(p.percent > 0 && p.percent <= 100)) throw new Error('Pick how much to remove, from 1% to 100%');
    const slippageBps = p.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
    await ctx.sleep(300);
    const [A, B] = await Promise.all([resolve(p.a), resolve(p.b)]);
    const info = pairInfo(i, A, B);
    if (!info.pair || info.lp === 0n) throw new Error(`This account has no ${A.symbol}-${B.symbol} liquidity in its wallet`);
    const lp = p.percent >= 100 ? info.lp : (info.lp * BigInt(Math.round(p.percent * 100))) / 10_000n;
    const amountA = (lp * info.reserveA) / info.totalSupply;
    const amountB = (lp * info.reserveB) / info.totalSupply;
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? removeLiquidityIntent({ tokenA: A, tokenB: B, pair: info.pair, lp, amountA, amountB, percent: p.percent, slippageBps }, { label: p.walletLabel, address: me }) };
    const approvals = approveCalls(i, info.pair, PCS.v2Router, lp);
    const fn = !A.address || !B.address ? 'removeLiquidityETH' : 'removeLiquidity';
    const args = fn === 'removeLiquidityETH' ? [(A.address ?? B.address)!, lp, 0n, 0n, me, deadlineIn(p.deadlineMin)] : [A.address, B.address, lp, atLeast(amountA, slippageBps), atLeast(amountB, slippageBps), me, deadlineIn(p.deadlineMin)];
    const r = await send(i, [...approvals, { address: PCS.v2Router, abi: v2RouterAbi, functionName: fn, args }], o);
    const pl = pool(poolAddress(A), poolAddress(B))!;
    if (pl.t0 === poolAddress(A)) [pl.r0, pl.r1] = [pl.r0 - amountA, pl.r1 - amountB];
    else [pl.r0, pl.r1] = [pl.r0 - amountB, pl.r1 - amountA];
    pl.total -= lp;
    mem(i).lp.set(pl.address, info.lp - lp);
    adjust(i, A, amountA);
    adjust(i, B, amountB);
    return { hashes: hashesOf(r), detail: `Removed ${p.percent}% of your ${A.symbol}-${B.symbol} liquidity: about ${fmt(amountA, A.decimals, 6)} ${A.symbol} and ${fmt(amountB, B.decimals, 6)} ${B.symbol}` };
  }

  // ---------------- farms and v3 (rewards accrue by the clock)

  const DAY = 86_400_000;
  const farmReward = (staked: bigint, since: number) => (staked > 0n ? (staked * BigInt(Math.floor(((Date.now() - since) / DAY) * 1e6))) / 1_000_000n / 10n : 0n);
  function farmState(i: number): V2FarmState[] {
    return V2_FARMS.map((f) => {
      const A = T(f.tokens[0]);
      const B = T(f.tokens[1]);
      const pl = pool(poolAddress(A), poolAddress(B))!;
      const st = mem(i).farms.get(f.pid) ?? { staked: 0n, since: Date.now(), owed: 0n };
      return { pid: f.pid, pair: pl.address, tokenA: A, tokenB: B, reward: T('CAKE.old'), lp: mem(i).lp.get(pl.address) ?? 0n, staked: st.staked, pending: st.owed + farmReward(st.staked, st.since), totalStaked: pl.total / 3n, rewardPerDay: 1_140_592_486_235n };
    });
  }
  function settleFarm(i: number, pid: number) {
    const st = mem(i).farms.get(pid) ?? { staked: 0n, since: Date.now(), owed: 0n };
    const paid = st.owed + farmReward(st.staked, st.since);
    st.owed = 0n;
    st.since = Date.now();
    mem(i).farms.set(pid, st);
    if (paid > 0n) adjust(i, T('CAKE.old'), paid);
    return paid;
  }

  function v3State(i: number): V3Position[] {
    return mem(i).v3.map((v) => {
      const sqrt = sqrtOf(v.t0, v.t1);
      const [x, y] = v3Amounts(v.liquidity, sqrt, v.tl, v.tu);
      const T0 = byAddr(v.t0);
      const T1 = byAddr(v.t1);
      const tick = Math.log(sqrt * sqrt) / Math.log(1.0001);
      const minutes = (Date.now() - v.feesSince) / 60_000;
      const inRange = tick >= v.tl && tick < v.tu;
      const feeShare = inRange && !v.staked ? Math.min(0.01, minutes * 0.00002) : 0;
      return {
        tokenId: v.id,
        token0: T0,
        token1: T1,
        fee: v.fee,
        tickLower: v.tl,
        tickUpper: v.tu,
        liquidity: BigInt(Math.floor(v.liquidity)),
        amount0: BigInt(Math.floor(x)),
        amount1: BigInt(Math.floor(y)),
        fees0: BigInt(Math.floor(x * feeShare)),
        fees1: BigInt(Math.floor(y * feeShare)),
        inRange,
        price: displayPrice(sqrt, T0.decimals, T1.decimals, true),
        priceLower: displayPrice(sqrtAt(v.tl), T0.decimals, T1.decimals, true),
        priceUpper: displayPrice(sqrtAt(v.tu), T0.decimals, T1.decimals, true),
        staked: v.staked,
        farmPid: V3_FARMS.find((f) => f.fee === v.fee && key(poolAddress(T(f.tokens[0])), poolAddress(T(f.tokens[1]))) === key(v.t0, v.t1))?.pid ?? 0,
        pendingCake: v.staked ? v.cakeOwed + BigInt(Math.floor(((Date.now() - v.since) / 60_000) * 1e15)) : v.cakeOwed,
      };
    });
  }
  const position = (i: number, id: bigint) => {
    const v = mem(i).v3.find((x) => x.id === id);
    const s = v3State(i).find((x) => x.tokenId === id);
    if (!v || !s) throw new Error(`Position #${id} is not this account's`);
    return { v, s };
  };

  function lpPositions(i: number): LpPosition[] {
    const m = mem(i);
    const farms = farmState(i);
    const addrs = new Set([...m.pairs, ...farms.map((f) => f.pair)]);
    const out: LpPosition[] = [];
    for (const address of addrs) {
      const pl = poolByAddress(address);
      if (!pl) continue;
      const lp = m.lp.get(address) ?? 0n;
      const farm = farms.find((f) => f.pair === address);
      const staked = farm?.staked ?? 0n;
      if (lp === 0n && staked === 0n) continue;
      const mine = lp + staked;
      const A = byAddr(pl.t0);
      const B = byAddr(pl.t1);
      const amountA = (mine * pl.r0) / pl.total;
      const amountB = (mine * pl.r1) / pl.total;
      const usd = A.source === 'snap' ? 2 * (Number(amountA) / 10 ** A.decimals) * usdOf(A) : B.source === 'snap' ? 2 * (Number(amountB) / 10 ** B.decimals) * usdOf(B) : null;
      out.push({ pair: address, tokenA: A, tokenB: B, lp, staked, totalSupply: pl.total, amountA, amountB, share: Number(mine) / Number(pl.total), valueUsd: usd, farmPid: farm?.pid });
    }
    return out;
  }

  async function overview(i: number): Promise<PancakeOverview> {
    await ctx.sleep(300);
    return { lp: lpPositions(i), farms: farmState(i), v3: v3State(i) };
  }

  function v3PoolsOf(A: PcsToken, B: PcsToken) {
    const sqrt = sqrtOf(poolAddress(A), poolAddress(B));
    if (!sqrt) return [];
    const aIs0 = poolAddress(A).toLowerCase() < poolAddress(B).toLowerCase();
    const [d0, d1] = aIs0 ? [A.decimals, B.decimals] : [B.decimals, A.decimals];
    const s = aIs0 ? sqrt : 1 / sqrt;
    // The demo has v3 pools only where testnet has a deep one: PancakeSwap's tokens against WBNB.
    if (!(A.source === 'pancake' || B.source === 'pancake') || !(poolAddress(A) === WBNB || poolAddress(B) === WBNB)) return [];
    return ([500, 2500] as V3Fee[]).map((fee) => {
      const farm = V3_FARMS.find((f) => f.fee === fee && key(poolAddress(T(f.tokens[0])), poolAddress(T(f.tokens[1]))) === key(poolAddress(A), poolAddress(B)));
      return { fee, pool: farm?.pool ?? fakePair(poolAddress(A), poolAddress(B)), price: displayPrice(s, d0, d1, aIs0), farmPid: farm?.pid ?? 0 };
    });
  }

  async function v3Quote(i: number, p: V3AddParams) {
    await ctx.sleep(300);
    const [A, B] = await Promise.all([resolve(p.a), resolve(p.b)]);
    if (poolAddress(A) === poolAddress(B)) throw new Error('Pick two different tokens');
    if (p.amountA <= 0n) throw new Error('Enter an amount above zero');
    const found = v3PoolsOf(A, B).find((x) => x.fee === p.fee);
    if (!found) throw new Error(`There is no ${A.symbol}-${B.symbol} v3 pool at ${p.fee / 10_000}%`);
    const aIs0 = poolAddress(A).toLowerCase() < poolAddress(B).toLowerCase();
    const sqrt = aIs0 ? sqrtOf(poolAddress(A), poolAddress(B)) : sqrtOf(poolAddress(B), poolAddress(A));
    const reserve = A.address && B.address ? 0n : await ctx.feeReserve(i, 'native');
    return v3AddQuoteFrom({ pool: found.pool, A, B, fee: p.fee, amountA: p.amountA, rangePct: p.rangePct, sqrt, farmPid: found.farmPid, balanceA: balance(i, A), balanceB: balance(i, B), reserve });
  }

  async function addV3(i: number, p: V3AddParams, opts?: ActionOptions): Promise<ActionResult> {
    const me = ctx.address(i);
    const slippageBps = p.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
    checkSlippage(slippageBps);
    const q = await v3Quote(i, p);
    if (!q.enough) throw new Error(`Not enough ${q.tokenA.symbol} or ${q.tokenB.symbol} for this position`);
    const aIs0 = poolAddress(q.tokenA).toLowerCase() < poolAddress(q.tokenB).toLowerCase();
    const [T0, T1, amt0, amt1] = aIs0 ? [q.tokenA, q.tokenB, q.amountA, q.amountB] : [q.tokenB, q.tokenA, q.amountB, q.amountA];
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? v3AddIntent(q, slippageBps, { label: p.walletLabel, address: me }) };
    const approvals = [...approveCalls(i, T0.address, PCS.positions, amt0), ...approveCalls(i, T1.address, PCS.positions, amt1)];
    const mint = encodeFunctionData({ abi: positionManagerAbi, functionName: 'mint', args: [{ token0: poolAddress(T0), token1: poolAddress(T1), fee: q.fee, tickLower: q.tickLower, tickUpper: q.tickUpper, amount0Desired: amt0, amount1Desired: amt1, amount0Min: 0n, amount1Min: 0n, recipient: me, deadline: deadlineIn(p.deadlineMin) }] });
    const native = !T0.address ? amt0 : !T1.address ? amt1 : 0n;
    const r = await send(i, [...approvals, { address: PCS.positions, abi: positionManagerAbi, functionName: 'multicall', args: [[mint]], value: native }], o);
    adjust(i, T0, -amt0);
    adjust(i, T1, -amt1);
    const sqrt = sqrtOf(poolAddress(T0), poolAddress(T1));
    mem(i).v3.push({ id: nextPosition++, t0: poolAddress(T0), t1: poolAddress(T1), fee: q.fee, tl: q.tickLower, tu: q.tickUpper, liquidity: v3Liquidity(amt0, amt1, sqrt, q.tickLower, q.tickUpper), staked: false, since: Date.now(), feesSince: Date.now(), cakeOwed: 0n });
    return { hashes: hashesOf(r), detail: `Added ${fmt(q.amountA, q.tokenA.decimals, 6)} ${q.tokenA.symbol} and about ${fmt(q.amountB, q.tokenB.decimals, 6)} ${q.tokenB.symbol} to a v3 position` };
  }

  /** Pays a v3 position's tokens (WBNB as native BNB) to the sub-wallet. */
  function payOut(i: number, s: V3Position, a0: bigint, a1: bigint) {
    adjust(i, s.token0.address === WBNB ? T('BNB') : s.token0, a0);
    adjust(i, s.token1.address === WBNB ? T('BNB') : s.token1, a1);
  }

  async function removeV3(i: number, p: Parameters<PancakeSwapActions['removeV3']>[1], opts?: ActionOptions): Promise<ActionResult> {
    const me = ctx.address(i);
    if (!(p.percent > 0 && p.percent <= 100)) throw new Error('Pick how much to remove, from 1% to 100%');
    await ctx.sleep(300);
    const { v, s } = position(i, p.tokenId);
    const frac = p.percent >= 100 ? 1 : p.percent / 100;
    const out0 = BigInt(Math.floor(Number(s.amount0) * frac));
    const out1 = BigInt(Math.floor(Number(s.amount1) * frac));
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? v3RemoveIntent(s, p.percent, out0, out1, p.slippageBps ?? DEFAULT_SLIPPAGE_BPS, { label: p.walletLabel, address: me }) };
    const calls: SubWalletCall[] = [...(s.staked ? [{ address: PCS.masterChefV3, abi: masterChefV3Abi, functionName: 'withdraw', args: [p.tokenId, me] }] : []), { address: PCS.positions, abi: positionManagerAbi, functionName: 'multicall', args: [[]] }];
    const r = await send(i, calls, o);
    if (s.staked) {
      adjust(i, T('CAKE'), s.pendingCake);
      v.staked = false;
      v.cakeOwed = 0n;
    }
    payOut(i, s, out0 + s.fees0, out1 + s.fees1);
    v.feesSince = Date.now();
    v.liquidity *= 1 - frac;
    if (p.percent >= 100) mem(i).v3 = mem(i).v3.filter((x) => x.id !== p.tokenId);
    return { hashes: hashesOf(r), detail: `Removed ${p.percent}% of position #${p.tokenId}: about ${fmt(out0, s.token0.decimals, 6)} ${s.token0.address === WBNB ? 'BNB' : s.token0.symbol} and ${fmt(out1, s.token1.decimals, 6)} ${s.token1.address === WBNB ? 'BNB' : s.token1.symbol}, plus fees` };
  }

  async function collectV3(i: number, id: bigint, opts?: ActionOptions): Promise<ActionResult> {
    const me = ctx.address(i);
    await ctx.sleep(200);
    const { v, s } = position(i, id);
    const target = s.staked ? PCS.masterChefV3 : PCS.positions;
    const o: ActionOptions = {
      ...opts,
      intent: opts?.intent ?? simpleIntent(`Collect the fees of v3 position #${id}`, [{ label: 'Fees', value: `${fmt(s.fees0, s.token0.decimals, 8)} ${s.token0.symbol} + ${fmt(s.fees1, s.token1.decimals, 8)} ${s.token1.symbol}` }], { address: me }, [{ label: 'Collect', functionName: 'collect', contract: target }], ['The fees collected, at the account address']),
    };
    const max = 2n ** 128n - 1n;
    const r = await send(i, [{ address: target, abi: s.staked ? masterChefV3Abi : positionManagerAbi, functionName: 'collect', args: [{ tokenId: id, recipient: me, amount0Max: max, amount1Max: max }] }], o);
    adjust(i, s.token0, s.fees0);
    adjust(i, s.token1, s.fees1);
    v.feesSince = Date.now();
    return { hashes: hashesOf(r), detail: `Collected the fees of position #${id}` };
  }

  async function stakeV3(i: number, id: bigint, opts?: ActionOptions): Promise<ActionResult> {
    const me = ctx.address(i);
    await ctx.sleep(200);
    const { v, s } = position(i, id);
    if (s.staked) throw new Error('This position is already in the farm');
    if (!s.farmPid) throw new Error('No PancakeSwap farm pays for this pool');
    const o: ActionOptions = {
      ...opts,
      intent:
        opts?.intent ??
        simpleIntent(`Stake v3 position #${id} in the farm`, [{ label: 'Farm', value: `MasterChef v3, pool ${s.farmPid}: earns CAKE while in range` }, { label: 'Note', value: 'MasterChef holds the position NFT until you unstake' }], { address: me }, [{ label: 'Stake', functionName: 'safeTransferFrom', contract: PCS.positions }], ['That this account farms this position']),
    };
    const r = await send(i, [{ address: PCS.positions, abi: positionManagerAbi, functionName: 'safeTransferFrom', args: [me, PCS.masterChefV3, id] }], o);
    if (s.fees0 > 0n || s.fees1 > 0n) payOut(i, s, s.fees0, s.fees1);
    v.staked = true;
    v.since = Date.now();
    v.feesSince = Date.now();
    return { hashes: hashesOf(r), detail: `Staked position #${id} in the farm` };
  }

  async function chefV3(i: number, id: bigint, fn: 'withdraw' | 'harvest', opts?: ActionOptions): Promise<ActionResult> {
    const me = ctx.address(i);
    await ctx.sleep(200);
    const { v, s } = position(i, id);
    if (!s.staked) throw new Error('This position is not in the farm');
    const title = fn === 'withdraw' ? `Unstake v3 position #${id}` : `Harvest the CAKE of position #${id}`;
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? simpleIntent(title, [{ label: 'Earned', value: rewardText(s.pendingCake, 'CAKE') }], { address: me }, [{ label: fn === 'withdraw' ? 'Unstake' : 'Harvest', functionName: fn, contract: PCS.masterChefV3 }], ['The CAKE paid, at the account address']) };
    const r = await send(i, [{ address: PCS.masterChefV3, abi: masterChefV3Abi, functionName: fn, args: [id, me] }], o);
    adjust(i, T('CAKE'), s.pendingCake);
    v.cakeOwed = 0n;
    v.since = Date.now();
    if (fn === 'withdraw') v.staked = false;
    return { hashes: hashesOf(r), detail: fn === 'withdraw' ? `Unstaked position #${id} and got ${rewardText(s.pendingCake, 'CAKE')}` : `Harvested ${rewardText(s.pendingCake, 'CAKE')}` };
  }

  async function farmAction(i: number, pid: number, kind: 'stake' | 'unstake' | 'harvest', amount: bigint, opts?: ActionOptions): Promise<ActionResult> {
    const me = ctx.address(i);
    await ctx.sleep(200);
    const f = farmState(i).find((x) => x.pid === pid);
    if (!f) throw new Error('No such farm');
    const name = `${f.tokenA.symbol}-${f.tokenB.symbol}`;
    if (kind === 'stake' && (amount <= 0n || amount > f.lp)) throw new Error(`This account holds only ${fmt(f.lp, 18, 8)} ${name} LP. Add liquidity first.`);
    if (kind === 'unstake' && (amount <= 0n || amount > f.staked)) throw new Error(`Enter up to ${fmt(f.staked, 18, 8)} LP (what is staked)`);
    if (kind === 'harvest' && f.staked === 0n) throw new Error('Nothing staked in this farm');
    const approvals = kind === 'stake' ? approveCalls(i, f.pair, PCS.masterChefV2, amount) : [];
    const fn = kind === 'unstake' ? 'withdraw' : 'deposit';
    const title = kind === 'stake' ? `Stake ${name} LP in the farm` : kind === 'unstake' ? `Unstake ${name} LP from the farm` : `Harvest ${f.reward.symbol} from the ${name} farm`;
    const rows = kind === 'harvest' ? [{ label: 'Earned', value: rewardText(f.pending, f.reward.symbol) }] : [{ label: kind === 'stake' ? 'Stake' : 'Unstake', value: `${fmt(amount, 18, 8)} LP` }, { label: kind === 'stake' ? 'Earns' : 'Also pays', value: kind === 'stake' ? `${f.reward.symbol} (${f.reward.name}); pending rewards are paid now` : rewardText(f.pending, f.reward.symbol) }];
    const steps = [...(kind === 'stake' ? [approveStep(f.pair, 'Allow LP')] : []), { label: kind === 'stake' ? 'Stake' : kind === 'unstake' ? 'Unstake' : 'Harvest', functionName: fn, contract: PCS.masterChefV2 }];
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? simpleIntent(title, rows, { address: me }, steps, ['The farm action, at the account address']) };
    const r = await send(i, [...approvals, { address: PCS.masterChefV2, abi: masterChefV2Abi, functionName: fn, args: [BigInt(pid), kind === 'harvest' ? 0n : amount] }], o);
    const paid = settleFarm(i, pid);
    const st = mem(i).farms.get(pid)!;
    if (kind === 'stake') {
      st.staked += amount;
      mem(i).lp.set(f.pair, f.lp - amount);
      mem(i).pairs.add(f.pair);
    }
    if (kind === 'unstake') {
      st.staked -= amount;
      mem(i).lp.set(f.pair, f.lp + amount);
    }
    const detail = kind === 'stake' ? `Staked ${fmt(amount, 18, 8)} ${name} LP` : kind === 'unstake' ? `Unstaked ${fmt(amount, 18, 8)} LP and got ${rewardText(paid, f.reward.symbol)}` : `Harvested ${rewardText(paid, f.reward.symbol)}`;
    return { hashes: hashesOf(r), detail };
  }

  async function approvals(i: number): Promise<ApprovalRow[]> {
    await ctx.sleep(300);
    const rows: ApprovalRow[] = [];
    for (const [k, amount] of mem(i).allowance) {
      if (amount === 0n) continue;
      const [token, spender] = k.split(':') as [Address, Address];
      const pl = poolByAddress(token);
      const t = pl ? ({ id: token, symbol: `${byAddr(pl.t0).symbol}-${byAddr(pl.t1).symbol} LP`, name: 'PancakeSwap v2 LP token', address: token, decimals: 18, source: 'custom' } as PcsToken) : byAddr(token);
      rows.push({ token: t, spender, spenderName: spenderName(spender), amount, unlimited: amount >= maxUint256 / 2n });
    }
    return rows;
  }

  async function revoke(i: number, token: TokenId | Address, spender: Address = PCS.v2Router, opts?: ActionOptions): Promise<ActionResult> {
    const address = asAddress(token) ?? (await resolve(token)).address;
    if (!address) throw new Error('Native BNB has no allowance');
    const pl = poolByAddress(address);
    const symbol = pl ? `${byAddr(pl.t0).symbol}-${byAddr(pl.t1).symbol} LP` : byAddr(address).symbol;
    const r = await send(i, [{ address, abi: erc20Abi, functionName: 'approve', args: [spender, 0n] }], { ...opts, intent: opts?.intent ?? revokeIntent({ symbol, address }, spender, { address: ctx.address(i) }) });
    mem(i).allowance.set(`${address}:${spender}`, 0n);
    return { hashes: hashesOf(r), detail: `Removed the ${spenderName(spender)}'s ${symbol} allowance` };
  }

  async function state(i: number) {
    const o = await overview(i);
    const held = allTokens().map((token) => {
      const r = token.id === 'USDC' || token.source === 'custom' ? null : best(token, T('USDC'), 10n ** BigInt(token.decimals) / 1000n || 1n);
      const price = token.id === 'USDC' ? 1 : r ? (Number(r.out) / 1e6) * (10 ** token.decimals / Number(10n ** BigInt(token.decimals) / 1000n || 1n)) : null;
      return { token, amount: balance(i, token), price };
    });
    return pancakeState(i, ctx.address(i), held, o, ctx.gasless(i));
  }

  return {
    meta: PANCAKE_META,
    state,
    actions: {
      tokens: async () => allTokens(),
      findToken,
      saveToken: async (t) => {
        if (t.source === 'custom' && t.address && !custom.some((c) => c.address === t.address)) custom.push(t);
      },
      forgetToken: async (id) => {
        const k = custom.findIndex((c) => c.id === id);
        if (k >= 0) custom.splice(k, 1);
      },
      settings: async () => settingsNow,
      saveSettings: async (s) => (settingsNow = checkSettings({ ...settingsNow, ...s })),
      poolQuote,
      quote,
      swap,
      maxIn,
      toUsdc,
      pair: async (i, a, b) => {
        await ctx.sleep(250);
        return pairInfo(i, await resolve(a), await resolve(b));
      },
      addLiquidity,
      removeLiquidity,
      importPool: async (i, a, b) => {
        await ctx.sleep(250);
        const info = pairInfo(i, await resolve(a), await resolve(b));
        if (!info.pair) throw new Error(`There is no ${info.tokenA.symbol}-${info.tokenB.symbol} pool on PancakeSwap v2`);
        mem(i).pairs.add(info.pair);
        return info;
      },
      overview,
      v3Pools: async (a, b) => {
        await ctx.sleep(250);
        return v3PoolsOf(await resolve(a), await resolve(b));
      },
      v3Quote,
      addV3,
      removeV3,
      collectV3,
      stakeV3,
      unstakeV3: (i, id, o) => chefV3(i, id, 'withdraw', o),
      harvestV3: (i, id, o) => chefV3(i, id, 'harvest', o),
      stakeLp: (i, pid, amount, o) => farmAction(i, pid, 'stake', amount, o),
      unstakeLp: (i, pid, amount, o) => farmAction(i, pid, 'unstake', amount, o),
      harvestLp: (i, pid, o) => farmAction(i, pid, 'harvest', 0n, o),
      approvals,
      revoke,
    },
  };
}

