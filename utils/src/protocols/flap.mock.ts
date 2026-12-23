import { erc20Abi, getAddress, isAddress, keccak256, toHex, type Hex } from 'viem';

import type { ActionOptions, Address } from '../api.ts';
import type { Draft } from '../confirm.ts';
import {
  DEFAULT_SLIPPAGE_BPS,
  FLAP_DECIMALS,
  FLAP_LOCKER,
  FLAP_PORTAL,
  FLAP_TAX_HELPER,
  LAUNCH_GAS,
  MAX_IMPACT_BPS,
  MIN_SHARE,
  buyIntent,
  checkImage,
  checkNames,
  checkSchedule,
  checkTax,
  claimIntent,
  distributeIntent,
  flapProcessorAbi,
  flapDividendAbi,
  flapLockerAbi,
  flapPortalAbi,
  flapRouterAbi,
  flapTaxHelperAbi,
  freshCurveOut,
  launchCall,
  launchIntent,
  lockActionIntent,
  lockIntent,
  releasedAt,
  scheduleText,
  routeOf,
  sellIntent,
  stageLabel,
  tradeCall,
  type FlapActions,
  type FlapDetails,
  type FlapDividends,
  type FlapLaunchParams,
  type FlapLock,
  type FlapLockSchedule,
  type FlapStage,
  type FlapTaxInfo,
  type FlapToken,
  type FlapTrade,
} from './flap.ts';
import { MOCK_PRICES, mockBalances } from './mock-shared.ts';
import { ROUTER, swapCall } from './pancake-router.ts';
import { fmt, minOut } from './shared.ts';
import type { MockProtocolContext, ProtocolAdapter, ProtocolPosition, ProtocolState, SubWalletCall, TokenAmount } from './types.ts';

/**
 * Flap in demo mode: sample meme coins on Flap's curve shape ((reserve + r) * (supply + h - circulating) = k, with
 * testnet's r, h and k), a 1% fee, a graduated coin and a Pool Launch coin on a PancakeSwap pool, launches (standard
 * and tax tokens), dividends, and the same confirmation sheets as live. Prices move as the demo trades.
 */

const R = 6.14;
const H = 107_036_752;
const K = R * (1_000_000_000 + H);
const TOTAL = 1_000_000_000;
const GRADUATE = 800_000_000; // circulating supply at which a token leaves the curve
/** The demo's gas price (testnet's 0.1 gwei, sent at twice). */
const GAS_PRICE = 100_000_000n;

interface Coin {
  address: Address;
  name: string;
  symbol: string;
  reserve: number; // BNB on the curve (or in the pool)
  circ: number; // tokens
  buyTax: number;
  sellTax: number;
  stage: FlapStage;
  kind: 'curve' | 'pool';
  lastActive: number;
  createdAt: number;
  creator: Address;
  description?: string;
  /** Tax split for tax tokens (bps of the tax). */
  split?: { creator: number; holders: number; burn: number; liquidity: number };
  /** Dividends paid in per token held, BNB (accumulated). */
  perToken: number;
  trades: FlapTrade[];
  /** Pool tokens: tokens in the pool (reserve is its BNB). */
  poolTokens?: number;
}

const fake = (n: number, suffix = '7777') => getAddress(`0x${(0xf1a9_0000 + n).toString(16).padStart(8, '0')}${'0'.repeat(28)}${suffix}`);
const now = () => Math.floor(Date.now() / 1000);
const OTHER = (n: number) => getAddress(`0x${n.toString(16).padStart(4, '0')}${'ab'.repeat(18)}`);

/** Circulating supply for a curve reserve. */
const circFor = (reserve: number) => TOTAL + H - K / (reserve + R);
const wei = (bnb: number) => BigInt(Math.max(0, Math.floor(bnb * 1e18)));
const num = (x: bigint, d = 18) => Number(x) / 10 ** d;

function seedCoins(): Coin[] {
  const t = now();
  const mk = (n: number, name: string, symbol: string, reserve: number, ago: number, tax = 0, stage: FlapStage = 'curve', description?: string): Coin => ({
    address: fake(n, tax ? '7777' : '8888'),
    name,
    symbol,
    reserve,
    circ: stage === 'dex' ? TOTAL : circFor(reserve),
    buyTax: tax,
    sellTax: tax,
    stage,
    kind: 'curve',
    lastActive: t - ago,
    createdAt: t - ago - 3_600,
    creator: OTHER(n),
    description,
    split: tax ? { creator: 5_000, holders: 5_000, burn: 0, liquidity: 0 } : undefined,
    perToken: 0,
    trades: [
      { tx: keccak256(toHex(`seed-${n}-1`)), time: t - ago - 600, side: 'buy', trader: OTHER(n + 10), bnb: '0.05', amount: '7,900,000' },
      { tx: keccak256(toHex(`seed-${n}-2`)), time: t - ago, side: 'sell', trader: OTHER(n + 20), bnb: '0.01', amount: '1,500,000' },
    ],
  });
  return [
    mk(1, 'Loose Goose', 'LGOOSE', 0.42, 90, 0, 'curve', 'A goose that got loose on testnet.'),
    mk(2, 'Testnet Frog', 'TFROG', 2.8, 400, 100, 'curve', 'Ribbit. 1% tax, half to holders.'),
    mk(3, 'Snap Cat', 'SCAT', 0.05, 30),
    mk(4, 'Moon Mochi', 'MOCHI', 9.6, 1500),
    { ...mk(5, 'Old Doge', 'ODOGE', 24, 86_400, 300, 'dex', 'Graduated long ago.'), poolTokens: 200_000_000 },
    { ...mk(6, 'Pool Duck', 'PDUCK', 3, 7_200, 200, 'dex', 'Launched straight into a PancakeSwap pool.'), kind: 'pool' as const, poolTokens: 400_000_000 },
  ];
}

const priceOf = (c: Coin) => (c.stage === 'dex' ? c.reserve / (c.poolTokens ?? 1) : (c.reserve + R) / (TOTAL + H - c.circ));

function buyOut(c: Coin, bnbIn: number) {
  if (c.stage === 'dex') {
    const x = bnbIn * 0.9975;
    const out = (c.poolTokens! * x) / (c.reserve + x);
    return { tokens: out * (1 - c.buyTax / 10_000), net: bnbIn, pool: out };
  }
  const net = bnbIn * 0.99 * (1 - c.buyTax / 10_000);
  const before = TOTAL + H - c.circ;
  const after = K / (c.reserve + net + R);
  return { tokens: before - after, net, pool: 0 };
}
function sellOut(c: Coin, tokens: number) {
  const net = tokens * (1 - c.sellTax / 10_000);
  if (c.stage === 'dex') {
    const x = net * 0.9975;
    const bnb = (c.reserve * x) / (c.poolTokens! + x);
    return { bnb, newReserve: c.reserve - bnb, net };
  }
  const remaining = TOTAL + H - c.circ + net;
  const newReserve = K / remaining - R;
  return { bnb: Math.max(0, (c.reserve - newReserve) * 0.99), newReserve, net };
}
const impactOf = (out: number, small: number) => (small > 0 && small * 1000 > out ? Math.round(((small * 1000 - out) / (small * 1000)) * 10_000) : 0);

function asToken(c: Coin): FlapToken {
  const price = priceOf(c);
  return {
    address: c.address,
    name: c.name,
    symbol: c.symbol,
    stage: c.stage,
    kind: c.kind,
    price: wei(price),
    reserve: wei(c.reserve),
    circulating: wei(c.circ),
    progress: c.stage === 'dex' ? 1 : Math.min(1, c.circ / GRADUATE),
    marketCap: wei(price * TOTAL),
    buyTaxBps: c.buyTax,
    sellTaxBps: c.sellTax,
    nativeQuote: true,
    lastActive: c.lastActive,
    creator: c.creator,
    version: c.buyTax || c.sellTax ? 6 : 7,
    pool: c.stage === 'dex' ? fake(900 + c.address.charCodeAt(9), '0000') : undefined,
    route: c.stage === 'dex' ? 'pancakeswap' : undefined,
  };
}

interface Memory {
  tokens: Record<string, bigint>;
  /** BNB from sales (wei), on top of the ledger's gas BNB. */
  bnb: bigint;
  launched: { token: Address; at: number; hash: Hex }[];
  /** Dividends withdrawn, per token (BNB). */
  claimed: Record<string, number>;
  /** perToken already credited, per token. */
  credited: Record<string, number>;
  locks: { id: number; token: Address; locked: bigint; claimed: bigint; schedule: FlapLockSchedule }[];
}

/** Tokens a schedule has released by `at` (unix seconds), as the locker computes it. */
function unlockedBy(locked: bigint, sc: FlapLockSchedule, at: number): bigint {
  if (at < sc.start) return 0n;
  const cycles = sc.firstBps >= 10_000 || sc.everyDays <= 0 ? 0 : Math.floor((at - sc.start) / (sc.everyDays * 86_400));
  const bps = Math.min(10_000, sc.firstBps + cycles * sc.eachBps);
  return (locked * BigInt(bps)) / 10_000n;
}

export function createFlapMock(ctx: MockProtocolContext): ProtocolAdapter<FlapActions> {
  const coins = seedCoins();
  let launches = 0;
  const mem = (i: number) => ctx.memory<Memory>(i, () => ({ tokens: {}, bnb: 0n, launched: [], claimed: {}, credited: {}, locks: [] }));
  let nextLock = 161;
  const find = (a: string) => {
    const c = isAddress(a.trim(), { strict: false }) ? coins.find((x) => x.address.toLowerCase() === a.trim().toLowerCase()) : undefined;
    if (!c) throw new Error('That address is not a Flap token');
    return c;
  };
  const bnbOf = (i: number) => ctx.wallet.gas(i) + mem(i).bnb;
  const spendBnb = (i: number, x: bigint) => {
    const m = mem(i);
    const fromSales = x < m.bnb ? x : m.bnb;
    m.bnb -= fromSales;
    if (x > fromSales) ctx.wallet.spendGas(i, x - fromSales);
  };
  const usdcToBnb = (usdc: bigint) => wei((num(usdc, 6) / MOCK_PRICES.BNB) * 0.9975);
  const bnbToUsdc = (bnb: bigint) => BigInt(Math.floor(num(bnb) * MOCK_PRICES.BNB * 0.9975 * 1e6));
  const holding = (i: number, c: Coin) => mem(i).tokens[c.address] ?? 0n;
  /** Dividends the sub-wallet can withdraw now from a tax coin (BNB). */
  const pendingOf = (i: number, c: Coin) => Math.max(0, (c.perToken - (mem(i).credited[c.address] ?? 0)) * num(holding(i, c)));
  /** A trade's tax, split: the holders' share raises every holder's dividends (the demo's holders hold `circ`). */
  const taxed = (c: Coin, bnb: number, bps: number) => {
    if (!c.split || bps === 0) return;
    const holders = bnb * (bps / 10_000) * (c.split.holders / 10_000);
    if (c.circ > 0) c.perToken += holders / c.circ;
  };

  const meta = {
    id: 'flap' as const,
    name: 'Flap',
    category: 'meme' as const,
    tab: 'Trade',
    network: 'BNB testnet' as const,
    summary: 'Trade, launch and track meme coins on Flap from this account',
    notes: [
      'Demo: sample meme coins and a simulated curve. Nothing is sent.',
      'On the curve Flap takes 1% of every trade; graduated tokens trade on PancakeSwap (0.2% on testnet). Some tokens add their own tax.',
    ],
    contracts: [
      { address: FLAP_PORTAL, name: 'Flap Portal', abi: flapPortalAbi },
      { address: ROUTER, name: 'PancakeSwap v2 router', abi: flapRouterAbi },
      { address: FLAP_TAX_HELPER, name: 'Flap TaxTokenHelper', abi: flapTaxHelperAbi },
      { address: FLAP_LOCKER, name: 'Flap Token Locker', abi: flapLockerAbi },
    ],
  };

  const quote = (c: Coin, side: 'buy' | 'sell', amount: bigint) => {
    const x = num(amount);
    const out = side === 'buy' ? buyOut(c, x).tokens : sellOut(c, x).bnb;
    const small = side === 'buy' ? buyOut(c, x / 1000).tokens : sellOut(c, x / 1000).bnb;
    return { out: wei(out), impactBps: impactOf(out, small) };
  };
  const guard = (impactBps: number) => {
    if (impactBps >= MAX_IMPACT_BPS) throw new Error(`This trade would move the price ${(impactBps / 100).toFixed(1)}%. Trade a smaller amount (SNAP! stops at ${MAX_IMPACT_BPS / 100}%).`);
  };
  const credit = (i: number, c: Coin) => {
    // Settle what the sub-wallet earned before its holding changes.
    const m = mem(i);
    const earned = pendingOf(i, c);
    m.claimed[`${c.address}:owed`] = (m.claimed[`${c.address}:owed`] ?? 0) + earned;
    m.credited[c.address] = c.perToken;
  };
  const owed = (i: number, c: Coin) => (mem(i).claimed[`${c.address}:owed`] ?? 0) + pendingOf(i, c);
  const taxInfo = (c: Coin): FlapTaxInfo | undefined =>
    c.split
      ? {
          buyBps: c.buyTax,
          sellBps: c.sellTax,
          creatorBps: c.split.creator,
          holdersBps: c.split.holders,
          burnBps: c.split.burn,
          liquidityBps: c.split.liquidity,
          sentToCreator: 0n,
          sentToHolders: wei(c.perToken * c.circ),
          burned: 0n,
          creatorShareTo: c.creator,
          minimumShare: MIN_SHARE,
          dividendToken: 'BNB',
        }
      : undefined;

  const actions: FlapActions = {
    async tokens(opts) {
      await ctx.sleep(500, opts?.signal);
      return coins.map(asToken).sort((a, b) => (a.stage !== b.stage ? (a.stage === 'curve' ? -1 : 1) : (b.lastActive ?? 0) - (a.lastActive ?? 0)));
    },
    async board(opts) {
      await ctx.sleep(400, opts?.signal);
      const list = coins.map(asToken).sort((a, b) => (opts?.sort === 'marketCap' ? Number(b.marketCap - a.marketCap) : (b.lastActive ?? 0) - (a.lastActive ?? 0)));
      return opts?.cursor ? { tokens: list.slice(3) } : { tokens: list.slice(0, 3), next: 'page-2' };
    },
    async activity(opts) {
      await ctx.sleep(400, opts?.signal);
      const head = 80_000_000;
      if (opts?.before !== undefined && opts.before < head - 10_000) {
        return { tokens: [], launches: [], trades: [], fromBlock: opts.before - 9_999, toBlock: opts.before, note: 'The RPC keeps no older logs (about 75 minutes on publicnode). Older trades of a token are in its history, from Flap.' };
      }
      const older = opts?.before !== undefined;
      const span = older ? [now() - 9_000, now() - 4_500] : [now() - 4_500, now() + 1];
      const recent = coins.filter((c) => c.lastActive >= span[0]! && c.lastActive < span[1]!);
      const trades = coins.flatMap((c) => c.trades.filter((t) => t.time >= span[0]! && t.time < span[1]!).map((t) => ({ ...t, token: c.address }))).sort((a, b) => b.time - a.time);
      const launches = coins
        .filter((c) => c.createdAt >= span[0]! && c.createdAt < span[1]!)
        .map((c) => ({ token: c.address, name: c.name, symbol: c.symbol, creator: c.creator, time: c.createdAt, block: head - 100 }));
      const toBlock = older ? opts!.before! : head;
      return { tokens: recent.map(asToken), launches, trades, fromBlock: toBlock - 9_999, toBlock, next: toBlock - 10_000 };
    },
    async token(address) {
      await ctx.sleep(200);
      return asToken(find(address));
    },
    async details(token, opts) {
      await ctx.sleep(400, opts?.signal);
      const c = find(token);
      const holders = [
        { address: OTHER(77), amount: Math.round(c.circ * 0.12).toLocaleString('en-US') },
        { address: OTHER(78), amount: Math.round(c.circ * 0.05).toLocaleString('en-US') },
      ];
      const d: FlapDetails = {
        token: asToken(c),
        description: c.description,
        imageCid: `demo${c.symbol}`.padEnd(24, 'x'),
        links: c.description ? [{ label: 'Website', url: 'https://example.com' }] : [],
        createdAt: c.createdAt,
        creator: c.creator,
        holders,
        volume24h: c.trades.reduce((s, t) => s + Number(t.bnb), 0).toFixed(4),
        graduatesAt: c.kind === 'curve' ? wei(GRADUATE) : undefined,
        tax: taxInfo(c),
      };
      return d;
    },
    async history(token, opts) {
      await ctx.sleep(300, opts?.signal);
      return { trades: [...find(token).trades].sort((a, b) => b.time - a.time), source: 'flap' };
    },
    async image(cid) {
      await ctx.sleep(150);
      const c = coins.find((x) => `demo${x.symbol}`.padEnd(24, 'x') === cid);
      const letters = (c?.symbol ?? '?').slice(0, 2);
      const hue = [...letters].reduce((h, ch) => h + ch.charCodeAt(0) * 37, 0) % 360;
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96"><rect width="96" height="96" rx="20" fill="hsl(${hue},70%,55%)"/><text x="48" y="60" font-size="34" text-anchor="middle" fill="white" font-family="sans-serif">${letters}</text></svg>`;
      return `data:image/svg+xml;base64,${btoa(svg)}`;
    },
    async quoteBuy(token, bnbIn) {
      await ctx.sleep(150);
      if (bnbIn <= 0n) throw new Error('Enter an amount above zero');
      const c = find(token);
      const q = quote(c, 'buy', bnbIn);
      return { side: 'buy', token, amountIn: bnbIn, amountOut: q.out, impactBps: q.impactBps, route: routeOf(asToken(c)) };
    },
    async quoteSell(token, amount) {
      await ctx.sleep(150);
      if (amount <= 0n) throw new Error('Enter an amount above zero');
      const c = find(token);
      const q = quote(c, 'sell', amount);
      return { side: 'sell', token, amountIn: amount, amountOut: q.out, impactBps: q.impactBps, route: routeOf(asToken(c)) };
    },
    async quoteUsdcToBnb(usdcIn) {
      await ctx.sleep(100);
      return usdcToBnb(usdcIn);
    },

    async buy(i, p, opts) {
      const c = find(p.token);
      const me = ctx.address(i);
      const slippage = p.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
      if (p.amount <= 0n) throw new Error('Enter an amount above zero');
      const bnbIn = p.pay === 'USDC' ? minOut(usdcToBnb(p.amount), 100) : p.amount;
      if (p.pay === 'USDC' && ctx.wallet.balance(i, 'USDC') < p.amount) throw new Error(`This account has ${fmt(ctx.wallet.balance(i, 'USDC'), 6, 2)} USDC`);
      if (p.pay === 'BNB' && bnbOf(i) < p.amount) throw new Error(`Not enough BNB: this account has ${fmt(bnbOf(i), 18, 6)} BNB. Pay with USDC instead.`);
      const q = quote(c, 'buy', bnbIn);
      guard(q.impactBps);
      const t = asToken(c);
      const o: ActionOptions = { ...opts, intent: opts?.intent ?? buyIntent(t, p, bnbIn, q.out, slippage, me, q.impactBps) };
      const calls: SubWalletCall[] = [];
      if (p.pay === 'USDC') {
        const { call, approve } = swapCall('USDC', 'BNB', p.amount, minOut(bnbIn, 100), me);
        calls.push({ address: approve!, abi: erc20Abi, functionName: 'approve', args: [ROUTER, p.amount] }, call);
      }
      calls.push(tradeCall(t, 'buy', bnbIn, minOut(q.out, slippage), me));
      const results = await ctx.send(i, calls, o);
      if (p.pay === 'USDC') ctx.wallet.adjust(i, 'USDC', -p.amount);
      else spendBnb(i, p.amount);
      credit(i, c);
      const b = buyOut(c, num(bnbIn));
      taxed(c, num(bnbIn), c.buyTax);
      if (c.stage === 'dex') {
        c.reserve += num(bnbIn);
        c.poolTokens! -= b.pool;
      } else {
        c.reserve += b.net;
        c.circ += b.tokens;
        if (c.circ >= GRADUATE) c.stage = 'dex';
      }
      c.lastActive = now();
      const m = mem(i);
      m.tokens[c.address] = (m.tokens[c.address] ?? 0n) + q.out;
      c.trades.push({ tx: results[results.length - 1]!.hash, time: now(), side: 'buy', trader: me, bnb: fmt(bnbIn, 18, 6), amount: fmt(q.out, 18, 2) });
      return { hashes: [...new Set(results.map((r) => r.hash))], tokensOut: q.out, detail: `Bought ${fmt(q.out, FLAP_DECIMALS, 2)} ${c.symbol} for ${fmt(bnbIn, 18, 6)} BNB` };
    },

    async sell(i, p, opts) {
      const c = find(p.token);
      const me = ctx.address(i);
      const slippage = p.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
      const m = mem(i);
      const have = m.tokens[c.address] ?? 0n;
      if (p.amount <= 0n) throw new Error('Enter an amount above zero');
      if (have < p.amount) throw new Error(`This account has ${fmt(have, FLAP_DECIMALS, 2)} ${c.symbol}`);
      const q = quote(c, 'sell', p.amount);
      guard(q.impactBps);
      const bnbOut = q.out;
      const usdcOut = p.receive === 'USDC' ? bnbToUsdc(bnbOut) : undefined;
      const t = asToken(c);
      const o: ActionOptions = { ...opts, intent: opts?.intent ?? sellIntent(t, p, bnbOut, slippage, me, usdcOut, q.impactBps) };
      const calls: SubWalletCall[] = [
        { address: c.address, abi: erc20Abi, functionName: 'approve', args: [routeOf(t) === 'pancakeswap' ? ROUTER : FLAP_PORTAL, p.amount] },
        tradeCall(t, 'sell', p.amount, minOut(bnbOut, slippage), me),
      ];
      if (p.receive === 'USDC') calls.push(swapCall('BNB', 'USDC', bnbOut, minOut(usdcOut!, 100), me).call);
      const results = await ctx.send(i, calls, o);
      credit(i, c);
      const s = sellOut(c, num(p.amount));
      taxed(c, s.bnb, c.sellTax);
      m.tokens[c.address] = have - p.amount;
      if (c.stage === 'dex') c.poolTokens! += s.net;
      else c.circ -= s.net;
      c.reserve = s.newReserve;
      c.lastActive = now();
      if (p.receive === 'USDC') ctx.wallet.adjust(i, 'USDC', usdcOut!);
      // BNB received is the account's own BNB (native), the same balance every screen reads.
      else ctx.wallet.addGas(i, bnbOut);
      c.trades.push({ tx: results.at(-1)!.hash, time: now(), side: 'sell', trader: me, bnb: fmt(bnbOut, 18, 6), amount: fmt(p.amount, 18, 2) });
      return {
        hashes: [...new Set(results.map((r) => r.hash))],
        bnbOut,
        detail: `Sold ${fmt(p.amount, FLAP_DECIMALS, 2)} ${c.symbol} for ${fmt(bnbOut, 18, 6)} BNB${usdcOut !== undefined ? `, swapped to about ${fmt(usdcOut, 6, 2)} USDC` : ''}`,
      };
    },

    async planLaunch(i, p) {
      await ctx.sleep(200);
      return plan(i, p);
    },

    async launch(i, p, opts) {
      const me = ctx.address(i);
      const est = plan(i, p);
      opts?.onProgress?.({ step: 'signing', detail: `Finding an address ending in ${p.kind === 'tax' ? '7777' : '8888'} (Flap requires it)…` });
      await ctx.sleep(600, opts?.signal);
      const n = 100 + ++launches;
      const token = fake(n, p.kind === 'tax' ? '7777' : '8888');
      const salt = keccak256(toHex(`demo-salt-${n}`));
      const full = { ...est, token, salt };
      const o: ActionOptions = { ...opts, intent: opts?.intent ?? launchIntent(p, full, me) };
      const call = launchCall(p, salt, '', est.bnbIn, me);
      const { name, symbol } = checkNames(p);
      const draft: Draft = {
        kind: 'transaction',
        contract: { address: FLAP_PORTAL, name: 'Flap Portal' },
        functionName: call.functionName,
        args: [
          { name: 'name', value: name },
          { name: 'symbol', value: symbol },
          { name: 'meta', value: p.image ? 'the metadata CID, after the upload' : '(none)' },
        ],
        value: est.bnbIn,
      };
      await ctx.confirm(i, draft, o);
      if (p.image) {
        opts?.onProgress?.({ step: 'sending', detail: "Uploading the image to Flap's IPFS…" });
        await ctx.sleep(800, opts?.signal);
      }
      const calls: SubWalletCall[] = [];
      if (p.lockSalt) calls.push({ address: FLAP_PORTAL, abi: flapPortalAbi, functionName: 'lockSalt', args: [salt, p.kind === 'tax' ? 6 : 7], value: est.lockFee });
      const buy = p.initialBuy && p.initialBuy.amount > 0n ? p.initialBuy : undefined;
      if (buy?.pay === 'USDC') {
        const { call: sw, approve } = swapCall('USDC', 'BNB', buy.amount, est.bnbIn, me);
        calls.push({ address: approve!, abi: erc20Abi, functionName: 'approve', args: [ROUTER, buy.amount] }, sw);
      }
      calls.push(launchCall(p, salt, p.image ? 'bafkreidemometadata' : '', est.bnbIn, me));
      const results = await ctx.send(i, calls, o);
      ctx.wallet.spendGas(i, est.gas / 3n + est.lockFee);
      if (buy?.pay === 'USDC') ctx.wallet.adjust(i, 'USDC', -buy.amount);
      else if (buy) spendBnb(i, buy.amount);
      const tax = p.kind === 'tax' ? checkTax(p.tax) : undefined;
      const coin: Coin = {
        address: token,
        name,
        symbol,
        reserve: 0,
        circ: 0,
        buyTax: tax?.buyBps ?? 0,
        sellTax: tax?.sellBps ?? 0,
        stage: 'curve',
        kind: 'curve',
        lastActive: now(),
        createdAt: now(),
        creator: me,
        description: p.description?.trim() || undefined,
        split: tax ? { creator: tax.creatorBps, holders: tax.holdersBps, burn: tax.burnBps, liquidity: tax.liquidityBps } : undefined,
        perToken: 0,
        trades: [],
      };
      if (est.bnbIn > 0n) {
        const b = buyOut(coin, num(est.bnbIn));
        coin.reserve += b.net;
        coin.circ += b.tokens;
        mem(i).tokens[token] = wei(b.tokens);
        coin.trades.push({ tx: results[results.length - 1]!.hash, time: now(), side: 'buy', trader: me, bnb: fmt(est.bnbIn, 18, 6), amount: fmt(wei(b.tokens), 18, 2) });
      }
      coins.unshift(coin);
      mem(i).credited[token] = 0;
      mem(i).launched.push({ token, at: Date.now(), hash: results[results.length - 1]!.hash });
      const got = mem(i).tokens[token] ?? 0n;
      return { hashes: [...new Set(results.map((r) => r.hash))], token, tokensOut: got, detail: `Launched ${symbol} at ${token}${got > 0n ? ` and bought ${fmt(got, FLAP_DECIMALS, 0)} ${symbol}` : ''}` };
    },

    async launched(i) {
      await ctx.sleep(250);
      return mem(i)
        .launched.map((l) => ({ token: asToken(find(l.token)), at: l.at, hash: l.hash, earned: find(l.token).split ? 0n : undefined }))
        .sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
    },

    async dividends(i, token) {
      await ctx.sleep(200);
      return dividendsOf(i, find(token));
    },

    async distributeTax(i, token, opts) {
      const c = find(token);
      if (!c.split) throw new Error(`${c.symbol} isn't a Flap tax token`);
      const waiting = wei(Math.max(0, c.trades.length * 0.00002));
      if (waiting === 0n) throw new Error(`No tax is waiting in ${c.symbol} right now`);
      const o: ActionOptions = { ...opts, intent: opts?.intent ?? distributeIntent(c, waiting, taxInfo(c), ctx.address(i)) };
      const results = await ctx.send(i, [{ address: fake(960 + coins.indexOf(c), '0bad'), abi: flapProcessorAbi, functionName: 'dispatch' }], o);
      if (c.creator === ctx.address(i)) ctx.wallet.addGas(i, (waiting * BigInt(c.split.creator)) / 10_000n);
      return { hashes: [...new Set(results.map((r) => r.hash))], waiting, detail: `Passed on ${fmt(waiting, 18, 6)} BNB of ${c.symbol} tax` };
    },

    async claimDividends(i, token, opts) {
      const c = find(token);
      const d = dividendsOf(i, c);
      if (d.pending === 0n) throw new Error(d.balance < d.minimumShare ? `Hold at least ${fmt(d.minimumShare, FLAP_DECIMALS, 0)} ${c.symbol} to earn dividends` : 'No dividends to claim yet');
      const o: ActionOptions = { ...opts, intent: opts?.intent ?? claimIntent(d, ctx.address(i), false) };
      const results = await ctx.send(i, [{ address: fake(950 + coins.indexOf(c), '0d1d'), abi: flapDividendAbi, functionName: 'withdrawDividends' }], o);
      const m = mem(i);
      credit(i, c);
      m.claimed[`${c.address}:owed`] = 0;
      m.claimed[c.address] = (m.claimed[c.address] ?? 0) + num(d.pending);
      ctx.wallet.addGas(i, d.pending);
      return { hashes: [...new Set(results.map((r) => r.hash))], amount: d.pending, detail: `Claimed ${fmt(d.pending, 18, 6)} BNB of ${c.symbol} dividends` };
    },

    async locks(i) {
      await ctx.sleep(300);
      return mem(i).locks.map((l) => lockView(i, l.id));
    },

    async lockTokens(i, p, opts) {
      const c = find(p.token);
      if (p.amount <= 0n) throw new Error('Enter an amount above zero');
      checkSchedule(p.schedule);
      const m = mem(i);
      const have = m.tokens[c.address] ?? 0n;
      if (have < p.amount) throw new Error(`This account has ${fmt(have, FLAP_DECIMALS, 2)} ${c.symbol}`);
      const o: ActionOptions = { ...opts, intent: opts?.intent ?? lockIntent(c.symbol, { ...p, token: c.address }, { creationFee: 0n, principalBps: 0, dividendBps: 500 }, ctx.address(i)) };
      const results = await ctx.send(
        i,
        [
          { address: c.address, abi: erc20Abi, functionName: 'approve', args: [FLAP_LOCKER, p.amount] },
          { address: FLAP_LOCKER, abi: flapLockerAbi, functionName: 'lock', args: [{ taxToken: c.address, beneficiary: ctx.address(i), amount: p.amount, schedule: checkSchedule(p.schedule) }] },
        ],
        o,
      );
      credit(i, c);
      m.tokens[c.address] = have - p.amount;
      const id = nextLock++;
      m.locks.unshift({ id, token: c.address, locked: p.amount, claimed: 0n, schedule: p.schedule });
      return { hashes: [...new Set(results.map((r) => r.hash))], lockId: id, ids: [String(id)], detail: `Locked ${fmt(p.amount, FLAP_DECIMALS, 2)} ${c.symbol} (lock #${id})` };
    },

    async claimLock(i, lockId, opts) {
      const l = lockView(i, lockId);
      if (l.claimable === 0n) throw new Error(`Nothing released yet: ${scheduleText(l.schedule)}`);
      const o: ActionOptions = { ...opts, intent: opts?.intent ?? lockActionIntent(l, 'claim', l.beneficiary) };
      const results = await ctx.send(i, [{ address: FLAP_LOCKER, abi: flapLockerAbi, functionName: 'claim', args: [BigInt(lockId)] }], o);
      const rec = mem(i).locks.find((x) => x.id === lockId)!;
      rec.claimed += l.claimable;
      mem(i).tokens[l.token] = (mem(i).tokens[l.token] ?? 0n) + l.claimable;
      return { hashes: [...new Set(results.map((r) => r.hash))], amount: l.claimable, detail: `Claimed ${fmt(l.claimable, FLAP_DECIMALS, 2)} ${l.symbol} from lock #${lockId}` };
    },

    async collectLock(i, lockId) {
      lockView(i, lockId);
      throw new Error('No dividends for this lock yet');
    },

    async transferLock(i, lockId, to, opts) {
      if (!isAddress(to.trim(), { strict: false })) throw new Error('Enter the new beneficiary address (0x…)');
      const target = getAddress(to.trim().toLowerCase());
      const l = lockView(i, lockId);
      if (target === l.beneficiary) throw new Error('That is this account already');
      const o: ActionOptions = { ...opts, intent: opts?.intent ?? lockActionIntent(l, 'transfer', l.beneficiary, target) };
      const results = await ctx.send(i, [{ address: FLAP_LOCKER, abi: flapLockerAbi, functionName: 'transferBeneficiary', args: [BigInt(lockId), target] }], o);
      mem(i).locks = mem(i).locks.filter((x) => x.id !== lockId);
      return { hashes: [...new Set(results.map((r) => r.hash))], detail: `Handed lock #${lockId} to ${target}` };
    },

    async renounceLock(i, lockId, opts) {
      const l = lockView(i, lockId);
      const o: ActionOptions = { ...opts, intent: opts?.intent ?? lockActionIntent(l, 'renounce', l.beneficiary) };
      const results = await ctx.send(i, [{ address: FLAP_LOCKER, abi: flapLockerAbi, functionName: 'renounceBeneficiary', args: [BigInt(lockId)] }], o);
      mem(i).locks = mem(i).locks.filter((x) => x.id !== lockId);
      return { hashes: [...new Set(results.map((r) => r.hash))], detail: `Burned the ${fmt(l.locked - l.claimed, FLAP_DECIMALS, 2)} ${l.symbol} left in lock #${lockId}` };
    },

    async forget(i, token) {
      delete mem(i).tokens[getAddress(token)];
    },
  };

  function lockView(i: number, lockId: number): FlapLock {
    const l = mem(i).locks.find((x) => x.id === lockId);
    if (!l) throw new Error(`Lock #${lockId} doesn't belong to this account`);
    const unlocked = unlockedBy(l.locked, l.schedule, now());
    return {
      id: l.id,
      token: l.token,
      symbol: find(l.token).symbol,
      beneficiary: ctx.address(i),
      locked: l.locked,
      claimed: l.claimed,
      claimable: unlocked > l.claimed ? unlocked - l.claimed : 0n,
      pendingDividends: 0n,
      dividendFeeBps: 500,
      schedule: l.schedule,
      fullyReleasedAt: releasedAt(l.schedule),
      transferable: true,
    };
  }

  function dividendsOf(i: number, c: Coin): FlapDividends {
    if (!c.split) throw new Error(`${c.symbol} isn't a Flap tax token: it pays no dividends to claim`);
    const bal = holding(i, c);
    const pending = bal >= MIN_SHARE || (mem(i).claimed[`${c.address}:owed`] ?? 0) > 0 ? wei(owed(i, c)) : 0n;
    return { token: c.address, symbol: c.symbol, pending, claimed: wei(mem(i).claimed[c.address] ?? 0), waiting: 0n, balance: bal, minimumShare: MIN_SHARE };
  }

  function plan(i: number, p: FlapLaunchParams) {
    checkNames(p);
    if (p.kind === 'tax') checkTax(p.tax);
    checkImage(p.image);
    const buy = p.initialBuy && p.initialBuy.amount > 0n ? p.initialBuy : undefined;
    const lockFee = p.lockSalt ? 10_000_000_000_000_000n : 0n;
    const gas = LAUNCH_GAS[p.kind] * GAS_PRICE * 2n;
    if (buy?.pay === 'USDC' && ctx.wallet.balance(i, 'USDC') < buy.amount) throw new Error(`This account has ${fmt(ctx.wallet.balance(i, 'USDC'), 6, 2)} USDC`);
    const bnbIn = buy ? (buy.pay === 'USDC' ? minOut(usdcToBnb(buy.amount), 100) : buy.amount) : 0n;
    const need = gas + lockFee + (buy?.pay === 'BNB' ? bnbIn : 0n);
    if (bnbOf(i) < need) throw new Error(`Not enough BNB: this launch needs about ${fmt(need, 18, 5)} BNB and the account has ${fmt(bnbOf(i), 18, 5)}.`);
    const tokensOut = bnbIn > 0n ? freshCurveOut(bnbIn, p.kind === 'tax' ? (p.tax?.buyBps ?? 0) : 0) : 0n;
    return { bnbIn, tokensOut, gas, lockFee };
  }

  return {
    meta,
    async state(i): Promise<ProtocolState> {
      await ctx.sleep(300);
      const m = mem(i);
      const [usdc, gas] = mockBalances(ctx, i);
      const extra: TokenAmount[] = [];
      const positions: ProtocolPosition[] = [];
      for (const c of coins) {
        const bal = m.tokens[c.address] ?? 0n;
        const pending = c.split && (bal >= MIN_SHARE || (m.claimed[`${c.address}:owed`] ?? 0) > 0) ? wei(owed(i, c)) : 0n;
        if (bal === 0n && pending === 0n) continue;
        const worth = wei(sellOut(c, num(bal)).bnb);
        if (bal > 0n) extra.push({ symbol: c.symbol, token: c.address, decimals: FLAP_DECIMALS, amount: bal, usd: null, testOnly: true });
        positions.push({
          id: c.address,
          label: `${c.symbol} · ${c.name}`,
          kind: 'other' as const,
          rows: [
            { label: 'Holding', value: `${fmt(bal, FLAP_DECIMALS, 2)} ${c.symbol}` },
            { label: 'Sells for about', value: `${fmt(worth, 18, 6)} BNB` },
            { label: 'Where', value: c.kind === 'pool' ? 'Pool Launch token on PancakeSwap' : stageLabel(c.stage) },
            ...(c.stage === 'curve' ? [{ label: 'Curve progress', value: `${Math.min(100, (c.circ / GRADUATE) * 100).toFixed(2)}%` }] : []),
            ...(pending > 0n ? [{ label: 'Dividends to claim', value: `${fmt(pending, 18, 6)} BNB` }] : []),
          ],
          valueUsd: num(worth) * MOCK_PRICES.BNB,
          note: 'A testnet meme coin: worthless outside testnet. Sell it for BNB or USDC to move funds back.',
        });
      }
      const bnb = gas!.amount + m.bnb;
      return {
        subWallet: i,
        address: ctx.address(i),
        balances: [usdc!, { ...gas!, amount: bnb, usd: num(bnb) * MOCK_PRICES.BNB }, ...extra],
        positions,
        at: Date.now(),
      };
    },
    actions,
  };
}
