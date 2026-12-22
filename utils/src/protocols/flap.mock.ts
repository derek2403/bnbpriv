import { erc20Abi, getAddress, isAddress } from 'viem';

import type { ActionOptions, Address } from '../api.ts';
import {
  DEFAULT_SLIPPAGE_BPS,
  FLAP_DECIMALS,
  FLAP_PORTAL,
  buyIntent,
  flapPortalAbi,
  portalCall,
  sellIntent,
  stageLabel,
  type FlapActions,
  type FlapStage,
  type FlapToken,
} from './flap.ts';
import { MOCK_PRICES, mockBalances } from './mock-shared.ts';
import { pancakeRouterAbi } from './abis.ts';
import { ROUTER, swapCall } from './pancake-router.ts';
import { fmt, minOut } from './shared.ts';
import type { MockProtocolContext, ProtocolAdapter, ProtocolState, SubWalletCall, TokenAmount } from './types.ts';

/**
 * Flap in demo mode: a handful of sample meme coins on Flap's curve shape ((reserve + r) * (supply + h - circulating)
 * = k, with testnet's r, h and k), a 1% fee, and the same confirmation sheets as live. Prices move as the demo trades.
 */

const R = 6.14;
const H = 107_036_752;
const K = R * (1_000_000_000 + H);
const TOTAL = 1_000_000_000;
const GRADUATE = 800_000_000; // circulating supply at which a token leaves the curve

interface Coin {
  address: Address;
  name: string;
  symbol: string;
  reserve: number; // BNB
  circ: number; // tokens
  buyTax: number;
  sellTax: number;
  stage: FlapStage;
  lastActive: number;
}

const fake = (n: number) => getAddress(`0x${(0xf1a9_0000 + n).toString(16).padStart(8, '0')}${'0'.repeat(28)}7777`);
const now = () => Math.floor(Date.now() / 1000);

function seedCoins(): Coin[] {
  const t = now();
  const mk = (n: number, name: string, symbol: string, reserve: number, ago: number, tax = 0, stage: FlapStage = 'curve'): Coin => ({
    address: fake(n),
    name,
    symbol,
    reserve,
    circ: circFor(reserve),
    buyTax: tax,
    sellTax: tax,
    stage,
    lastActive: t - ago,
  });
  return [
    mk(1, 'Loose Goose', 'LGOOSE', 0.42, 90),
    mk(2, 'Testnet Frog', 'TFROG', 2.8, 400, 100),
    mk(3, 'Snap Cat', 'SCAT', 0.05, 30),
    mk(4, 'Moon Mochi', 'MOCHI', 9.6, 1500),
    mk(5, 'Old Doge', 'ODOGE', 24, 86_400, 0, 'dex'),
  ];
}

/** Circulating supply for a curve reserve. */
const circFor = (reserve: number) => TOTAL + H - K / (reserve + R);
const priceOf = (c: Coin) => (c.reserve + R) / (TOTAL + H - c.circ);
const wei = (bnb: number) => BigInt(Math.max(0, Math.floor(bnb * 1e18)));
const num = (x: bigint, d = 18) => Number(x) / 10 ** d;

function buyOut(c: Coin, bnbIn: number) {
  const net = bnbIn * 0.99 * (1 - c.buyTax / 10_000);
  const before = TOTAL + H - c.circ;
  const after = K / (c.reserve + net + R);
  return { tokens: before - after, net };
}
function sellOut(c: Coin, tokens: number) {
  const net = tokens * (1 - c.sellTax / 10_000);
  const remaining = TOTAL + H - c.circ + net;
  const newReserve = K / remaining - R;
  return { bnb: Math.max(0, (c.reserve - newReserve) * 0.99), newReserve, net };
}

function asToken(c: Coin): FlapToken {
  const price = priceOf(c);
  return {
    address: c.address,
    name: c.name,
    symbol: c.symbol,
    stage: c.stage,
    price: wei(price),
    reserve: wei(c.reserve),
    circulating: wei(c.circ),
    progress: Math.min(1, c.circ / GRADUATE),
    marketCap: wei(price * TOTAL),
    buyTaxBps: c.buyTax,
    sellTaxBps: c.sellTax,
    nativeQuote: true,
    lastActive: c.lastActive,
  };
}

interface Memory {
  tokens: Record<string, bigint>;
  /** BNB from sales (wei), on top of the ledger's gas BNB. */
  bnb: bigint;
}

export function createFlapMock(ctx: MockProtocolContext): ProtocolAdapter<FlapActions> {
  const coins = seedCoins();
  const mem = (i: number) => ctx.memory<Memory>(i, () => ({ tokens: {}, bnb: 0n }));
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

  const meta = {
    id: 'flap' as const,
    name: 'Flap',
    category: 'meme' as const,
    tab: 'Trade',
    network: 'BNB testnet' as const,
    summary: "Buy and sell meme coins on Flap's bonding curves from this sub-wallet",
    notes: ['Demo: sample meme coins and a simulated curve. Nothing is sent.', 'Flap takes 1% of every trade; some tokens add their own tax.'],
    contracts: [
      { address: FLAP_PORTAL, name: 'Flap Portal', abi: flapPortalAbi },
      { address: ROUTER, name: 'PancakeSwap v2 router', abi: pancakeRouterAbi },
    ],
  };

  const actions: FlapActions = {
    async tokens(opts) {
      await ctx.sleep(500, opts?.signal);
      return coins.map(asToken).sort((a, b) => (a.stage !== b.stage ? (a.stage === 'curve' ? -1 : 1) : (b.lastActive ?? 0) - (a.lastActive ?? 0)));
    },
    async token(address) {
      await ctx.sleep(200);
      return asToken(find(address));
    },
    async quoteBuy(token, bnbIn) {
      await ctx.sleep(150);
      if (bnbIn <= 0n) throw new Error('Enter an amount above zero');
      return { side: 'buy', token, amountIn: bnbIn, amountOut: wei(buyOut(find(token), num(bnbIn)).tokens) };
    },
    async quoteSell(token, amount) {
      await ctx.sleep(150);
      if (amount <= 0n) throw new Error('Enter an amount above zero');
      return { side: 'sell', token, amountIn: amount, amountOut: wei(sellOut(find(token), num(amount)).bnb) };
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
      if (p.pay === 'USDC' && ctx.wallet.balance(i, 'USDC') < p.amount) throw new Error(`This sub-wallet has ${fmt(ctx.wallet.balance(i, 'USDC'), 6, 2)} USDC`);
      if (p.pay === 'BNB' && bnbOf(i) < p.amount) throw new Error(`Not enough BNB: this sub-wallet has ${fmt(bnbOf(i), 18, 6)} BNB. Pay with USDC instead.`);
      const q = buyOut(c, num(bnbIn));
      const out = wei(q.tokens);
      const t = asToken(c);
      const o: ActionOptions = { ...opts, intent: opts?.intent ?? buyIntent(t, p, bnbIn, out, slippage, me) };
      const calls: SubWalletCall[] = [];
      if (p.pay === 'USDC') {
        const { call, approve } = swapCall('USDC', 'BNB', p.amount, minOut(bnbIn, 100), me);
        calls.push({ address: approve!, abi: erc20Abi, functionName: 'approve', args: [ROUTER, p.amount] }, call);
      }
      calls.push(portalCall('0x0000000000000000000000000000000000000000', c.address, bnbIn, minOut(out, slippage)));
      const results = await ctx.send(i, calls, o);
      if (p.pay === 'USDC') ctx.wallet.adjust(i, 'USDC', -p.amount);
      else spendBnb(i, p.amount);
      c.reserve += q.net;
      c.circ += q.tokens;
      c.lastActive = now();
      const m = mem(i);
      m.tokens[c.address] = (m.tokens[c.address] ?? 0n) + out;
      return { hashes: results.map((r) => r.hash), tokensOut: out, detail: `Bought ${fmt(out, FLAP_DECIMALS, 2)} ${c.symbol} for ${fmt(bnbIn, 18, 6)} BNB` };
    },

    async sell(i, p, opts) {
      const c = find(p.token);
      const me = ctx.address(i);
      const slippage = p.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
      const m = mem(i);
      const have = m.tokens[c.address] ?? 0n;
      if (p.amount <= 0n) throw new Error('Enter an amount above zero');
      if (have < p.amount) throw new Error(`This sub-wallet has ${fmt(have, FLAP_DECIMALS, 2)} ${c.symbol}`);
      const q = sellOut(c, num(p.amount));
      const bnbOut = wei(q.bnb);
      const usdcOut = p.receive === 'USDC' ? bnbToUsdc(bnbOut) : undefined;
      const o: ActionOptions = { ...opts, intent: opts?.intent ?? sellIntent(asToken(c), p, bnbOut, slippage, me, usdcOut) };
      const calls: SubWalletCall[] = [
        { address: c.address, abi: erc20Abi, functionName: 'approve', args: [FLAP_PORTAL, p.amount] },
        portalCall(c.address, '0x0000000000000000000000000000000000000000', p.amount, minOut(bnbOut, slippage)),
      ];
      if (p.receive === 'USDC') calls.push(swapCall('BNB', 'USDC', bnbOut, minOut(usdcOut!, 100), me).call);
      const results = await ctx.send(i, calls, o);
      m.tokens[c.address] = have - p.amount;
      c.reserve = q.newReserve;
      c.circ -= q.net;
      c.lastActive = now();
      if (p.receive === 'USDC') ctx.wallet.adjust(i, 'USDC', usdcOut!);
      else m.bnb += bnbOut;
      return {
        hashes: results.map((r) => r.hash),
        bnbOut,
        detail: `Sold ${fmt(p.amount, FLAP_DECIMALS, 2)} ${c.symbol} for ${fmt(bnbOut, 18, 6)} BNB${usdcOut !== undefined ? `, swapped to about ${fmt(usdcOut, 6, 2)} USDC` : ''}`,
      };
    },

    async forget(i, token) {
      delete mem(i).tokens[getAddress(token)];
    },
  };

  return {
    meta,
    async state(i): Promise<ProtocolState> {
      await ctx.sleep(300);
      const m = mem(i);
      const [usdc, gas] = mockBalances(ctx, i);
      const extra: TokenAmount[] = [];
      const positions = [];
      for (const c of coins) {
        const bal = m.tokens[c.address] ?? 0n;
        if (bal === 0n) continue;
        const worth = wei(sellOut(c, num(bal)).bnb);
        extra.push({ symbol: c.symbol, token: c.address, decimals: FLAP_DECIMALS, amount: bal, usd: null, testOnly: true });
        positions.push({
          id: c.address,
          label: `${c.symbol} · ${c.name}`,
          kind: 'other' as const,
          rows: [
            { label: 'Holding', value: `${fmt(bal, FLAP_DECIMALS, 2)} ${c.symbol}` },
            { label: 'Sells for about', value: `${fmt(worth, 18, 6)} BNB` },
            { label: 'Where', value: stageLabel(c.stage) },
            ...(c.stage === 'curve' ? [{ label: 'Curve progress', value: `${Math.min(100, (c.circ / GRADUATE) * 100).toFixed(2)}%` }] : []),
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
