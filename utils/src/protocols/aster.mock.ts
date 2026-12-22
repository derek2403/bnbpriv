import { zeroAddress } from 'viem';

import type { ActionOptions } from '../api.ts';
import {
  agentIntent,
  agentTypedData,
  ASTER_META,
  ASTER_SYMBOLS,
  claimIntent,
  faucetTypedData,
  managementTypedData,
  orderIntent,
  orderQuantity,
  roundStep,
  seenLines,
  stateOf,
  type AsterAccount,
  type AsterActions,
  type AsterMarket,
  type AsterOrder,
  type AsterOrderInput,
  type AsterPosition,
  type AsterRequestLog,
} from './aster.ts';
import type { ActionResult, MockProtocolContext, ProtocolAdapter } from './types.ts';

/** Demo Aster: the same sheets as live, an in-memory account per sub-wallet, prices that drift. */

const BASE: Record<string, { price: number; step: string; tick: string; minQty: number; band: number }> = {
  BTCUSDT: { price: 45158, step: '0.001', tick: '0.10', minQty: 0.001, band: 0.02 },
  ETHUSDT: { price: 1468.1, step: '0.001', tick: '0.10', minQty: 0.001, band: 0.02 },
  SOLUSDT: { price: 98.42, step: '0.01', tick: '0.0100', minQty: 0.01, band: 0.05 },
  ASTERUSDT: { price: 0.7231, step: '0.01', tick: '0.00010', minQty: 0.01, band: 0.05 },
};
const FEE = 0.0004;
const HOUR = 3_600_000;

interface Book {
  approved: boolean;
  usdt: number;
  aster: number;
  lastClaim: number;
  leverage: Record<string, number>;
  /** Signed size: + long, - short. */
  positions: Record<string, { amt: number; entry: number }>;
  orders: AsterOrder[];
  log: AsterRequestLog[];
}

const started = Date.now();
/** A slow, repeatable drift so the demo's PnL moves. */
function mark(symbol: string) {
  const b = BASE[symbol]!;
  const t = (Date.now() - started) / 60_000;
  const k = symbol.length;
  return b.price * (1 + 0.004 * Math.sin(t / 3 + k) + 0.002 * Math.sin(t * 1.7 + k * 2));
}

function marketOf(symbol: string): AsterMarket {
  const b = BASE[symbol]!;
  const m = mark(symbol);
  return {
    symbol,
    base: symbol.replace(/USDT$/, ''),
    markPrice: m,
    indexPrice: m * 1.0002,
    fundingRate: 0.0001,
    nextFundingTime: Math.ceil(Date.now() / (8 * HOUR)) * 8 * HOUR,
    minQty: b.minQty,
    stepSize: b.step,
    tickSize: b.tick,
    minNotional: 5,
    priceBand: b.band,
  };
}

export function createAsterMock(ctx: MockProtocolContext): ProtocolAdapter<AsterActions> {
  const book = (i: number) => ctx.memory<Book>(i, () => ({ approved: false, usdt: 0, aster: 0, lastClaim: 0, leverage: {}, positions: {}, orders: [], log: [] }));
  // A stand-in trading key address per sub-wallet (demo only).
  const agentOf = (i: number) => `0x${ctx.address(i).slice(2).split('').reverse().join('')}` as `0x${string}`;
  const log = (i: number, method: string, path: string, params: Record<string, string>) => {
    const b = book(i);
    b.log.unshift({ at: Date.now(), method, path, params: { ...params, user: ctx.address(i), signer: agentOf(i), nonce: String(Date.now() * 1000) } });
    b.log = b.log.slice(0, 30);
  };
  let orderSeq = 2_690_600_000;

  /** Agent-signed write: the same sheet as live (shown as the sub-wallet's, with the trading key named). */
  async function agentWrite(i: number, path: string, params: Record<string, string>, o: ActionOptions) {
    const msg = new URLSearchParams(params).toString();
    await ctx.signTypedData(i, agentTypedData(msg), o, {
      functionName: 'Message',
      contract: { address: zeroAddress, name: `Aster API ${path} (off-chain, no contract)` },
      args: [{ name: 'for', value: 'AsterSignTransaction' }, ...Object.entries(params).map(([name, value]) => ({ name, value }))],
      notes: [`Signed by this sub-wallet's Aster trading key ${agentOf(i)}, which holds no funds and cannot withdraw.`],
    });
    o.onProgress?.({ step: 'sending' });
    await ctx.sleep(700, o.signal);
    log(i, path === '/fapi/v3/order' && params.orderId ? 'DELETE' : 'POST', path, params);
  }

  function fill(i: number, symbol: string, side: 'long' | 'short', qty: number, price: number) {
    const b = book(i);
    const p = b.positions[symbol] ?? { amt: 0, entry: 0 };
    const d = side === 'long' ? qty : -qty;
    const next = p.amt + d;
    if (p.amt === 0 || Math.sign(p.amt) === Math.sign(d)) {
      p.entry = (Math.abs(p.amt) * p.entry + qty * price) / Math.abs(next);
    } else {
      const closed = Math.min(Math.abs(d), Math.abs(p.amt));
      b.usdt += closed * (price - p.entry) * Math.sign(p.amt);
      if (Math.sign(next) !== Math.sign(p.amt) && next !== 0) p.entry = price;
    }
    p.amt = Math.round(next * 1e8) / 1e8;
    b.usdt -= qty * price * FEE;
    if (p.amt === 0) delete b.positions[symbol];
    else b.positions[symbol] = p;
  }

  async function account(i: number): Promise<AsterAccount> {
    await ctx.sleep(400);
    const b = book(i);
    // Limit orders fill once the mark crosses them.
    for (const o of [...b.orders]) {
      const m = mark(o.symbol);
      if ((o.side === 'long' && m <= o.price) || (o.side === 'short' && m >= o.price)) {
        fill(i, o.symbol, o.side, o.quantity, o.price);
        b.orders = b.orders.filter((x) => x !== o);
      }
    }
    const positions: AsterPosition[] = Object.entries(b.positions).map(([symbol, p]) => {
      const m = mark(symbol);
      const lev = b.leverage[symbol] ?? 20;
      const side = p.amt > 0 ? 'long' : 'short';
      const liq = side === 'long' ? p.entry * (1 - 1 / lev + 0.005) : p.entry * (1 + 1 / lev - 0.005);
      return { symbol, side, size: Math.abs(p.amt), entryPrice: p.entry, markPrice: m, liquidationPrice: lev > 1 ? liq : null, leverage: lev, pnl: p.amt * (m - p.entry), notional: Math.abs(p.amt) * m, marginType: 'cross' };
    });
    const pnl = positions.reduce((s, p) => s + p.pnl, 0);
    const used = positions.reduce((s, p) => s + p.notional / p.leverage, 0) + b.orders.reduce((s, o) => s + (o.price * o.quantity) / (b.leverage[o.symbol] ?? 20), 0);
    const nextAt = b.lastClaim && Date.now() - b.lastClaim < HOUR ? b.lastClaim + HOUR : null;
    return {
      address: ctx.address(i),
      agent: agentOf(i),
      agentApproved: b.approved,
      accountOpen: b.approved,
      faucet: b.approved ? { enabled: true, usdt: nextAt ? 0 : 1000, aster: nextAt ? 0 : 1000, nextAt, intervalSeconds: 3600, totalValue: b.usdt + b.aster * mark('ASTERUSDT'), maxValue: 10_000 } : null,
      balances: b.approved ? [{ asset: 'USDT', balance: b.usdt, available: Math.max(0, b.usdt + pnl - used) }, ...(b.aster ? [{ asset: 'ASTER', balance: b.aster, available: b.aster }] : [])] : [],
      availableUsd: Math.max(0, b.usdt + pnl - used),
      positions,
      orders: [...b.orders],
      at: Date.now(),
    };
  }

  async function approveAgent(i: number, opts?: ActionOptions): Promise<ActionResult> {
    const agent = agentOf(i);
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? agentIntent(agent) };
    const params: [string, string | boolean][] = [
      ['agentName', 'snap'], ['agentAddress', agent], ['ipWhitelist', ''], ['expired', String(Date.now() + 180 * 86_400_000)],
      ['canSpotTrade', false], ['canPerpTrade', true], ['canWithdraw', false], ['asterChain', 'Testnet'], ['user', ctx.address(i)], ['nonce', String(Date.now() * 1000)],
    ];
    await ctx.signTypedData(i, managementTypedData('ApproveAgent', params), o, { contract: { address: zeroAddress, name: 'Aster API (off-chain, no contract)' } });
    o.onProgress?.({ step: 'sending' });
    await ctx.sleep(900, o.signal);
    book(i).approved = true;
    log(i, 'POST', '/fapi/v3/approveAgent', Object.fromEntries(params.map(([k, v]) => [k, String(v)])));
    return { hashes: [], detail: `Approved trading key ${agent}`, ids: [agent] };
  }

  const market = async (symbol: string) => {
    if (!BASE[symbol]) throw new Error(`${symbol} is not offered`);
    await ctx.sleep(200);
    return marketOf(symbol);
  };

  async function placeOrder(i: number, input: AsterOrderInput, opts?: ActionOptions): Promise<ActionResult> {
    const b = book(i);
    if (!b.approved) throw new Error('Get test margin first: it opens the Aster account');
    const m = await market(input.symbol);
    const { qty, price, notional } = orderQuantity(m, input);
    if (input.type === 'limit' && Math.abs(price / m.markPrice - 1) > m.priceBand) throw new Error(`Limit price must be within ${Math.round(m.priceBand * 100)}% of the mark price`);
    const lev = input.leverage ?? b.leverage[m.symbol] ?? 20;
    const acct = await account(i);
    if (!input.reduceOnly && notional / lev > acct.availableUsd) throw new Error('Margin is insufficient');
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? orderIntent(m, input, qty, price, !!input.leverage) };
    if (input.leverage) {
      await agentWrite(i, '/fapi/v3/leverage', { symbol: m.symbol, leverage: String(input.leverage) }, o);
      b.leverage[m.symbol] = input.leverage;
    }
    const limitPrice = input.type === 'limit' ? roundStep(price, m.tickSize) : undefined;
    const params: Record<string, string> = {
      symbol: m.symbol, side: input.side === 'long' ? 'BUY' : 'SELL', type: input.type === 'limit' ? 'LIMIT' : 'MARKET', quantity: qty,
      ...(limitPrice ? { price: limitPrice, timeInForce: 'GTC' } : {}), ...(input.reduceOnly ? { reduceOnly: 'true' } : {}),
    };
    await agentWrite(i, '/fapi/v3/order', params, o);
    const orderId = String(orderSeq++);
    if (input.type === 'market') fill(i, m.symbol, input.side, Number(qty), m.markPrice);
    else b.orders.push({ orderId, symbol: m.symbol, side: input.side, type: 'LIMIT', price: Number(limitPrice), quantity: Number(qty), filled: 0, reduceOnly: !!input.reduceOnly, status: 'NEW', time: Date.now() });
    const what = `${input.side === 'long' ? 'Long' : 'Short'} ${qty} ${m.base}`;
    return { hashes: [], detail: input.reduceOnly ? `Closed ${qty} ${m.base}` : input.type === 'limit' ? `${what} limit order at ${limitPrice} placed` : `${what} opened at market`, ids: [orderId] };
  }

  return {
    meta: ASTER_META,
    async state(i) {
      return stateOf(i, await account(i));
    },
    actions: {
      async markets() {
        await ctx.sleep(300);
        return ASTER_SYMBOLS.map(marketOf);
      },
      account,
      approveAgent,
      async claimMargin(i, opts) {
        const b = book(i);
        const o: ActionOptions = { ...opts, intent: opts?.intent ?? claimIntent(!b.approved) };
        if (!b.approved) await approveAgent(i, o);
        if (b.lastClaim && Date.now() - b.lastClaim < HOUR) {
          throw new Error(`Already claimed. The next claim opens at ${new Date(b.lastClaim + HOUR).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}.`);
        }
        const n = Date.now();
        await ctx.signTypedData(i, faucetTypedData(1000, 1000, n), o, { contract: { address: zeroAddress, name: "Aster's testnet faucet (off-chain, no contract)" } });
        o.onProgress?.({ step: 'sending' });
        await ctx.sleep(900, o.signal);
        b.usdt += 1000;
        b.aster += 1000;
        b.lastClaim = n;
        log(i, 'POST', '/bapi/.../faucet/claim', { address: ctx.address(i), nonce: String(n), signatureChainId: '97' });
        return { hashes: [], detail: 'Got 1,000 test USDT and 1,000 test ASTER on Aster' };
      },
      async setLeverage(i, symbol, leverage, opts) {
        if (!Number.isInteger(leverage) || leverage < 1 || leverage > 125) throw new Error('Leverage is a whole number from 1 to 125');
        const o: ActionOptions = {
          ...opts,
          intent: opts?.intent ?? { title: `Set ${symbol} leverage to ${leverage}x on Aster`, feePayer: 'No network fee', steps: [{ label: 'Set leverage', kind: 'typed-data', functionName: 'Message' }] },
        };
        await agentWrite(i, '/fapi/v3/leverage', { symbol, leverage: String(leverage) }, o);
        book(i).leverage[symbol] = leverage;
        return { hashes: [], detail: `${symbol} leverage is ${leverage}x` };
      },
      placeOrder,
      async closePosition(i, symbol, opts) {
        const p = book(i).positions[symbol];
        if (!p) throw new Error(`No ${symbol} position to close`);
        const qty = Math.abs(p.amt).toFixed(BASE[symbol]!.step.split('.')[1]?.length ?? 0);
        // Read the side before the fill: it zeroes the position.
        const long = p.amt > 0;
        return placeOrder(i, { symbol, side: long ? 'short' : 'long', type: 'market', quantity: qty, reduceOnly: true }, opts).then((r) => ({ ...r, detail: `Closed the ${symbol} ${long ? 'long' : 'short'} (${qty} ${symbol.replace(/USDT$/, '')})` }));
      },
      async cancelOrder(i, symbol, orderId, opts) {
        const b = book(i);
        if (!b.orders.some((o) => o.orderId === orderId)) throw new Error('That order is no longer open');
        const o: ActionOptions = {
          ...opts,
          intent: opts?.intent ?? { title: `Cancel ${symbol} order ${orderId} on Aster`, feePayer: 'No network fee', steps: [{ label: 'Cancel order', kind: 'typed-data', functionName: 'Message' }] },
        };
        await agentWrite(i, '/fapi/v3/order', { symbol, orderId }, o);
        b.orders = b.orders.filter((x) => x.orderId !== orderId);
        return { hashes: [], detail: `Cancelled order ${orderId}`, ids: [orderId] };
      },
      async seen(i) {
        const address = ctx.address(i);
        const agent = agentOf(i);
        return { address, agent, ...seenLines(address, agent), requests: [...book(i).log] };
      },
    },
  };
}
