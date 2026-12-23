import { erc20Abi, formatUnits, parseUnits, zeroAddress } from 'viem';

import type { ActionOptions, Address } from '../api.ts';
import {
  agentIntent,
  agentParams,
  agentTypedData,
  ASTER_CHAIN_TOKENS,
  ASTER_META,
  ASTER_SPOT_SYMBOLS,
  ASTER_SYMBOLS,
  ASTER_VAULT,
  asterVaultAbi,
  buildOrder,
  buildSpotOrder,
  changeIntent,
  claimIntent,
  depositIntent,
  faucetTypedData,
  managementTypedData,
  orderIntent,
  priceText,
  seenLines,
  spotIntent,
  stateOf,
  withdrawIntent,
  withdrawTypedData,
  type AsterAccount,
  type AsterActions,
  type AsterHistoryRow,
  type AsterMarginType,
  type AsterMarket,
  type AsterOrder,
  type AsterOrderInput,
  type AsterPosition,
  type AsterPositionSide,
  type AsterRequestLog,
  type AsterSide,
  type AsterSpotMarket,
} from './aster.ts';
import { MAIN_ACCOUNT, type ActionResult, type MockProtocolContext, type ProtocolAdapter } from './types.ts';

/** Demo Aster: the same sheets as live, an in-memory account per sub-wallet, prices that drift. */

const BASE: Record<string, { price: number; step: string; tick: string; minQty: number; band: number }> = {
  BTCUSDT: { price: 45158, step: '0.001', tick: '0.10', minQty: 0.001, band: 0.02 },
  ETHUSDT: { price: 1468.1, step: '0.001', tick: '0.10', minQty: 0.001, band: 0.02 },
  SOLUSDT: { price: 98.42, step: '0.01', tick: '0.0100', minQty: 0.01, band: 0.05 },
  ASTERUSDT: { price: 0.7231, step: '0.01', tick: '0.00010', minQty: 0.01, band: 0.05 },
};
const SPOT: Record<string, { price: number; step: string; tick: string; minQty: number }> = {
  ASTERUSDT: { price: 0.3925, step: '0.01', tick: '0.00001', minQty: 0.01 },
  BTCUSDT: { price: 45328.5, step: '0.00001', tick: '0.01', minQty: 0.00001 },
  ETHUSDT: { price: 1473.9, step: '0.0001', tick: '0.01', minQty: 0.0001 },
};
const FEE = 0.0004;
const HOUR = 3_600_000;
const WITHDRAW_FEE: Record<string, number> = { USDT: 0.11, USDF: 0.11, ASTER: 0.26, BNB: 0.0005 };

interface MockPosition {
  amt: number;
  entry: number;
  /** Isolated margin set aside (0 when cross). */
  iso: number;
}
interface MockOrder extends AsterOrder {
  /** Trailing stop: the best price seen since it was placed. */
  extreme?: number;
}

interface Book {
  approved: boolean;
  spotEnabled: boolean;
  privacy: 'PUBLIC' | 'PRIVATE';
  hedge: boolean;
  multiAssets: boolean;
  lastClaim: number;
  /** Perps wallet balances by asset. */
  wallet: Record<string, number>;
  spot: Record<string, number>;
  /** Aster's test tokens held by the sub-wallet on BNB testnet (tBNB is the demo sub-wallet's gas). */
  chain: Record<string, number>;
  leverage: Record<string, number>;
  marginType: Record<string, AsterMarginType>;
  /** Keyed "SYMBOL:BOTH" (one-way) or "SYMBOL:LONG" / "SYMBOL:SHORT" (hedge). Signed size: + long, - short. */
  positions: Record<string, MockPosition>;
  orders: MockOrder[];
  spotOrders: AsterOrder[];
  history: Record<'orders' | 'trades' | 'income' | 'transfers' | 'margin' | 'spot-orders' | 'spot-trades', AsterHistoryRow[]>;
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
function spotPrice(symbol: string) {
  const b = SPOT[symbol]!;
  const t = (Date.now() - started) / 60_000;
  return b.price * (1 + 0.003 * Math.sin(t / 2 + symbol.length));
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
function spotMarketOf(symbol: string): AsterSpotMarket {
  const b = SPOT[symbol]!;
  const p = spotPrice(symbol);
  return { symbol, base: symbol.replace(/USDT$/, ''), price: p, bid: p * 0.9998, ask: p * 1.0002, change24h: 0.018, minQty: b.minQty, stepSize: b.step, tickSize: b.tick, minNotional: 5 };
}

const decimals = (step: string) => step.split('.')[1]?.replace(/0+$/, '').length ?? 0;

export function createAsterMock(ctx: MockProtocolContext): ProtocolAdapter<AsterActions> {
  const book = (i: number) =>
    ctx.memory<Book>(i, () => ({
      approved: false,
      spotEnabled: true,
      privacy: 'PUBLIC',
      hedge: false,
      multiAssets: true,
      lastClaim: 0,
      wallet: {},
      spot: {},
      chain: {},
      leverage: {},
      marginType: {},
      positions: {},
      orders: [],
      spotOrders: [],
      history: { orders: [], trades: [], income: [], transfers: [], margin: [], 'spot-orders': [], 'spot-trades': [] },
      log: [],
    }));
  // A stand-in trading key address per sub-wallet (demo only).
  const agentOf = (i: number) => `0x${ctx.address(i).slice(2).split('').reverse().join('')}` as Address;
  const log = (i: number, method: string, path: string, params: Record<string, string>) => {
    const b = book(i);
    b.log.unshift({ at: Date.now(), method, path, params: { ...params, user: ctx.address(i), signer: agentOf(i), nonce: String(Date.now() * 1000) } });
    b.log = b.log.slice(0, 30);
  };
  const record = (i: number, kind: keyof Book['history'], row: Omit<AsterHistoryRow, 'time' | 'id'> & { id?: string }) => {
    const h = book(i).history[kind];
    h.unshift({ id: row.id ?? `${Date.now()}:${h.length}`, time: Date.now(), ...row });
    if (h.length > 50) h.length = 50;
  };
  let orderSeq = 2_690_600_000;

  /** Agent-signed write: the same sheet as live (shown as the sub-wallet's, with the trading key named). */
  async function agentWrite(i: number, path: string, params: Record<string, string>, o: ActionOptions, method = 'POST') {
    const msg = new URLSearchParams(params).toString();
    await ctx.signTypedData(i, agentTypedData(msg), o, {
      functionName: 'Message',
      contract: { address: zeroAddress, name: `Aster API ${path} (off-chain, no contract)` },
      args: [{ name: 'for', value: 'AsterSignTransaction' }, ...Object.entries(params).map(([name, value]) => ({ name, value }))],
      notes: [`Signed by this account's Aster trading key ${agentOf(i)}, which holds no funds and cannot withdraw.`],
    });
    o.onProgress?.({ step: 'sending' });
    await ctx.sleep(700, o.signal);
    log(i, method, path, params);
  }
  /** A management signature by the sub-wallet itself (approve, update or revoke a key). */
  async function management(i: number, path: string, primaryType: string, params: [string, string | boolean][], o: ActionOptions, method = 'POST') {
    await ctx.signTypedData(i, managementTypedData(primaryType, params), o, { contract: { address: zeroAddress, name: 'Aster API (off-chain, no contract)' } });
    o.onProgress?.({ step: 'sending' });
    await ctx.sleep(600, o.signal);
    log(i, method, path, Object.fromEntries(params.map(([k, v]) => [k, String(v)])));
  }
  const need = (i: number) => {
    if (!book(i).approved) throw new Error('Get test margin first: it opens the Aster account');
  };

  const posKey = (symbol: string, ps: AsterPositionSide) => `${symbol}:${ps}`;

  function fill(i: number, symbol: string, side: AsterSide, qty: number, price: number, ps: AsterPositionSide = 'BOTH') {
    const b = book(i);
    const key = posKey(symbol, ps);
    const p = b.positions[key] ?? { amt: 0, entry: 0, iso: 0 };
    const d = side === 'long' ? qty : -qty;
    const next = p.amt + d;
    let realized = 0;
    if (p.amt === 0 || Math.sign(p.amt) === Math.sign(d)) {
      p.entry = (Math.abs(p.amt) * p.entry + qty * price) / Math.abs(next);
      if ((b.marginType[symbol] ?? 'cross') === 'isolated') {
        const add = (qty * price) / (b.leverage[symbol] ?? 20);
        p.iso += add;
        b.wallet.USDT = (b.wallet.USDT ?? 0) - add;
      }
    } else {
      const closed = Math.min(Math.abs(d), Math.abs(p.amt));
      realized = closed * (price - p.entry) * Math.sign(p.amt);
      b.wallet.USDT = (b.wallet.USDT ?? 0) + realized;
      if (p.iso) {
        const back = (p.iso * closed) / Math.abs(p.amt);
        p.iso -= back;
        b.wallet.USDT += back;
      }
      if (Math.sign(next) !== Math.sign(p.amt) && next !== 0) p.entry = price;
    }
    p.amt = Math.round(next * 1e8) / 1e8;
    const fee = qty * price * FEE;
    b.wallet.USDT = (b.wallet.USDT ?? 0) - fee;
    record(i, 'trades', { label: `${symbol} ${side === 'long' ? 'buy' : 'sell'} ${qty} at ${priceText(price)}`, detail: `Taker, fee ${fee.toFixed(4)} USDT${realized ? `, realized $${realized.toFixed(2)}` : ''}`, amount: qty * price, asset: 'USDT' });
    record(i, 'income', { label: `Trading fee on ${symbol}`, detail: 'commission', amount: -fee, asset: 'USDT' });
    if (realized) record(i, 'income', { label: `Realized profit and loss on ${symbol}`, detail: 'realized pnl', amount: realized, asset: 'USDT' });
    if (p.amt === 0) {
      if (p.iso) b.wallet.USDT += p.iso;
      delete b.positions[key];
      // Close-all exits of a closed position have nothing left to close.
      b.orders = b.orders.filter((o) => !(o.closePosition && o.symbol === symbol && (o.positionSide ?? 'BOTH') === ps));
    } else b.positions[key] = p;
  }

  /** Triggers and fills: limit orders fill once the mark crosses them; stops and take-profits fire. */
  function tick(i: number) {
    const b = book(i);
    for (const o of [...b.orders]) {
      const m = mark(o.symbol);
      const buy = o.side === 'long';
      const ps = o.positionSide ?? 'BOTH';
      const done = (price: number, qty: number) => {
        if (qty > 0) fill(i, o.symbol, o.side, qty, price, ps);
        b.orders = b.orders.filter((x) => x !== o);
        record(i, 'orders', { id: o.orderId, label: `${o.symbol} ${buy ? 'buy' : 'sell'} ${qty} ${o.type.toLowerCase().replace(/_/g, ' ')} at ${priceText(price)}`, detail: 'filled', amount: qty * price, asset: 'USDT' });
      };
      const position = b.positions[posKey(o.symbol, ps)];
      const closeQty = o.closePosition ? Math.abs(position?.amt ?? 0) : o.quantity;
      if (o.type === 'LIMIT') {
        if ((buy && m <= o.price) || (!buy && m >= o.price)) done(o.price, o.quantity);
      } else if (o.type === 'TRAILING_STOP_MARKET') {
        o.extreme = buy ? Math.min(o.extreme ?? m, m) : Math.max(o.extreme ?? m, m);
        const back = ((o.callbackRate ?? 1) / 100) * o.extreme;
        if ((buy && m >= o.extreme + back) || (!buy && m <= o.extreme - back)) done(m, o.quantity);
      } else if (o.stopPrice) {
        const stop = o.type.startsWith('STOP');
        const fires = stop === buy ? m >= o.stopPrice : m <= o.stopPrice;
        if (!fires) continue;
        if (o.type === 'STOP' || o.type === 'TAKE_PROFIT') {
          // A stop-limit becomes a resting limit order.
          o.type = 'LIMIT';
          o.stopPrice = undefined;
        } else done(m, closeQty);
      }
    }
    for (const o of [...b.spotOrders]) {
      const p = spotPrice(o.symbol);
      if (o.type === 'LIMIT' && ((o.side === 'long' && p <= o.price) || (o.side === 'short' && p >= o.price))) {
        spotFill(i, o.symbol, o.side === 'long', o.quantity, o.price, true);
        b.spotOrders = b.spotOrders.filter((x) => x !== o);
      }
    }
  }

  function spotFill(i: number, symbol: string, buy: boolean, qty: number, price: number, locked: boolean) {
    const b = book(i);
    const base = symbol.replace(/USDT$/, '');
    const quote = qty * price;
    const fee = quote * 0.001;
    if (buy) {
      if (!locked) b.spot.USDT = (b.spot.USDT ?? 0) - quote;
      b.spot[base] = (b.spot[base] ?? 0) + qty * 0.999;
    } else {
      if (!locked) b.spot[base] = (b.spot[base] ?? 0) - qty;
      b.spot.USDT = (b.spot.USDT ?? 0) + quote - fee;
    }
    record(i, 'spot-trades', { label: `${symbol} ${buy ? 'buy' : 'sell'} ${qty} at ${priceText(price)}`, detail: `Taker, fee ${fee.toFixed(4)}`, amount: quote, asset: 'USDT' });
  }

  async function account(i: number): Promise<AsterAccount> {
    await ctx.sleep(400);
    const b = book(i);
    tick(i);
    const positions: AsterPosition[] = Object.entries(b.positions).map(([key, p]) => {
      const [symbol, ps] = key.split(':') as [string, AsterPositionSide];
      const m = mark(symbol);
      const lev = b.leverage[symbol] ?? 20;
      const side: AsterSide = ps === 'LONG' ? 'long' : ps === 'SHORT' ? 'short' : p.amt > 0 ? 'long' : 'short';
      const iso = (b.marginType[symbol] ?? 'cross') === 'isolated';
      const cushion = iso ? p.iso / (Math.abs(p.amt) * p.entry) : 1 / lev;
      const liq = side === 'long' ? p.entry * (1 - cushion + 0.005) : p.entry * (1 + cushion - 0.005);
      return {
        symbol,
        side,
        positionSide: ps,
        size: Math.abs(p.amt),
        entryPrice: p.entry,
        markPrice: m,
        liquidationPrice: lev > 1 || iso ? liq : null,
        leverage: lev,
        pnl: p.amt * (m - p.entry),
        notional: Math.abs(p.amt) * m,
        marginType: iso ? 'isolated' : 'cross',
        isolatedMargin: p.iso,
      };
    });
    const pnl = positions.reduce((s, p) => s + p.pnl, 0);
    const used = positions.filter((p) => p.marginType === 'cross').reduce((s, p) => s + p.notional / p.leverage, 0) + b.orders.filter((o) => o.type === 'LIMIT').reduce((s, o) => s + (o.price * o.quantity) / (b.leverage[o.symbol] ?? 20), 0);
    const asterValue = b.multiAssets ? (b.wallet.ASTER ?? 0) * mark('ASTERUSDT') * 0.95 : 0;
    const usdt = b.wallet.USDT ?? 0;
    const available = Math.max(0, usdt + asterValue + pnl - used);
    const maint = positions.reduce((s, p) => s + p.notional * 0.005, 0);
    const nextAt = b.lastClaim && Date.now() - b.lastClaim < HOUR ? b.lastClaim + HOUR : null;
    const symbols = Object.fromEntries(ASTER_SYMBOLS.map((s) => [s, { leverage: b.leverage[s] ?? 20, marginType: b.marginType[s] ?? ('cross' as AsterMarginType) }]));
    return {
      address: ctx.address(i),
      agent: agentOf(i),
      agentApproved: b.approved,
      accountOpen: b.approved,
      faucet: b.approved ? { enabled: true, usdt: nextAt ? 0 : 1000, aster: nextAt ? 0 : 1000, nextAt, intervalSeconds: 3600, totalValue: usdt + (b.wallet.ASTER ?? 0) * mark('ASTERUSDT'), maxValue: 10_000 } : null,
      balances: b.approved
        ? Object.entries(b.wallet)
            .filter(([a, v]) => v > 0 || a === 'USDT')
            .map(([asset, balance]) => ({ asset, balance, available: asset === 'USDT' ? available : balance }))
        : [],
      availableUsd: available,
      positions,
      orders: b.orders.map(({ extreme: _e, ...o }) => o),
      summary: b.approved ? { equity: usdt + asterValue + pnl, walletBalance: usdt + asterValue, unrealizedPnl: pnl, available, initialMargin: used, maintMargin: maint, marginRatio: usdt + asterValue + pnl > 0 ? maint / (usdt + asterValue + pnl) : 0 } : null,
      hedgeMode: b.hedge,
      multiAssets: b.multiAssets,
      symbols,
      at: Date.now(),
    };
  }

  async function approveAgent(i: number, opts?: ActionOptions): Promise<ActionResult> {
    const agent = agentOf(i);
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? agentIntent(agent) };
    await management(i, '/fapi/v3/approveAgent', 'ApproveAgent', agentParams(agent, ctx.address(i), String(Date.now() * 1000), Date.now() + 180 * 86_400_000), o);
    const b = book(i);
    b.approved = true;
    b.spotEnabled = true;
    b.wallet.USDT ??= 0;
    await agentWrite(i, '/aster-chain/v3/account/modify-status', { status: 'PRIVATE' }, o);
    b.privacy = 'PRIVATE';
    return { hashes: [], detail: `Approved trading key ${agent}. Account privacy is on`, ids: [agent] };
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
    const plan = buildOrder(m, input, b.hedge);
    const lev = input.leverage ?? b.leverage[m.symbol] ?? 20;
    const acct = await account(i);
    if (!input.reduceOnly && !plan.closeAll && plan.notional / lev > acct.availableUsd) throw new Error('Margin is insufficient');
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? orderIntent(m, input, plan.qty, plan.price, !!input.leverage, plan.exits) };
    if (input.leverage) {
      await agentWrite(i, '/fapi/v3/leverage', { symbol: m.symbol, leverage: String(input.leverage) }, o);
      b.leverage[m.symbol] = input.leverage;
    }
    await agentWrite(i, '/fapi/v3/order', plan.params, o);
    const orderId = String(orderSeq++);
    const ps = (plan.params.positionSide as AsterPositionSide | undefined) ?? 'BOTH';
    const qty = Number(plan.qty || 0);
    if (input.type === 'market') {
      fill(i, m.symbol, input.side, qty, m.markPrice, ps);
      record(i, 'orders', { id: orderId, label: `${m.symbol} ${input.side === 'long' ? 'buy' : 'sell'} ${qty} market at ${priceText(m.markPrice)}`, detail: 'filled', amount: qty * m.markPrice, asset: 'USDT' });
    } else {
      b.orders.push({
        orderId,
        symbol: m.symbol,
        side: input.side,
        type: plan.params.type!,
        price: Number(plan.params.price ?? 0),
        quantity: qty,
        filled: 0,
        reduceOnly: !!input.reduceOnly,
        status: 'NEW',
        time: Date.now(),
        stopPrice: plan.params.stopPrice ? Number(plan.params.stopPrice) : undefined,
        timeInForce: plan.params.timeInForce,
        closePosition: plan.closeAll || undefined,
        positionSide: ps,
        callbackRate: input.callbackRate,
        activationPrice: input.activationPrice ? Number(input.activationPrice) : undefined,
      });
    }
    const ids = [orderId];
    for (const e of plan.exits) {
      await agentWrite(i, '/fapi/v3/order', e.params, o);
      const id = String(orderSeq++);
      ids.push(id);
      b.orders.push({ orderId: id, symbol: m.symbol, side: input.side === 'long' ? 'short' : 'long', type: e.params.type!, price: 0, quantity: 0, filled: 0, reduceOnly: true, status: 'NEW', time: Date.now(), stopPrice: Number(e.params.stopPrice), closePosition: true, positionSide: ps === 'BOTH' ? 'BOTH' : ps });
    }
    const what = `${input.side === 'long' ? 'Long' : 'Short'} ${plan.qty} ${m.base}`;
    const t = input.type;
    const detail = plan.closeAll
      ? `Close-all ${t === 'stop-market' ? 'stop' : 'take-profit'} set at ${priceText(plan.price)}`
      : input.reduceOnly && t === 'market'
        ? `Closed ${plan.qty} ${m.base}`
        : t === 'market'
          ? `${what} opened at market`
          : t === 'limit'
            ? `${what} limit order at ${plan.params.price} placed`
            : `${what} ${t.replace(/-/g, ' ')} order placed`;
    return { hashes: [], detail: `${detail}${plan.exits.length ? `, with ${plan.exits.map((e) => e.label.toLowerCase()).join(' and ')}` : ''}`, ids };
  }

  async function setting(i: number, path: string, params: Record<string, string>, intent: ReturnType<typeof changeIntent>, opts?: ActionOptions) {
    need(i);
    await agentWrite(i, path, params, { ...opts, intent: opts?.intent ?? intent });
  }

  async function chainOf(i: number) {
    await ctx.sleep(250);
    const b = book(i);
    return ASTER_CHAIN_TOKENS.map((t) => ({ ...t, amount: t.address ? parseUnits(String(Math.max(0, b.chain[t.asset] ?? 0).toFixed(8)), t.decimals) : ctx.wallet.gas(i) }));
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
      async settings(i) {
        need(i);
        await ctx.sleep(400);
        const b = book(i);
        return {
          hedgeMode: b.hedge,
          multiAssets: b.multiAssets,
          privacy: b.privacy,
          agents: [{ address: agentOf(i), name: 'snap', expired: Date.now() + 180 * 86_400_000, canSpotTrade: b.spotEnabled, canPerpTrade: true, canWithdraw: false, ours: true }],
          spotEnabled: b.spotEnabled,
          fees: { maker: 0, taker: FEE },
        };
      },
      async fees(i) {
        need(i);
        await ctx.sleep(200);
        return { maker: 0, taker: FEE, maxLeverage: 125 };
      },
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
        b.wallet.USDT = (b.wallet.USDT ?? 0) + 1000;
        b.wallet.ASTER = (b.wallet.ASTER ?? 0) + 1000;
        b.lastClaim = n;
        record(i, 'income', { label: 'Faucet claim', detail: 'transfer', amount: 1000, asset: 'USDT' });
        log(i, 'POST', '/bapi/.../faucet/claim', { address: ctx.address(i), nonce: String(n), signatureChainId: '97' });
        return { hashes: [], detail: 'Got 1,000 test USDT and 1,000 test ASTER on Aster' };
      },
      async setLeverage(i, symbol, leverage, opts) {
        if (!Number.isInteger(leverage) || leverage < 1 || leverage > 125) throw new Error('Leverage is a whole number from 1 to 125');
        await setting(i, '/fapi/v3/leverage', { symbol, leverage: String(leverage) }, changeIntent(`Set ${symbol} leverage to ${leverage}x on Aster`, [{ label: 'Market', value: `${symbol} perpetual` }, { label: 'Leverage', value: `${leverage}x` }], 'Set leverage'), opts);
        book(i).leverage[symbol] = leverage;
        return { hashes: [], detail: `${symbol} leverage is ${leverage}x` };
      },
      async setMarginType(i, symbol, type, opts) {
        const b = book(i);
        if (type === 'isolated' && b.multiAssets) throw new Error('Isolated margin needs single-asset mode: turn multi-assets mode off in Settings first');
        if (Object.keys(b.positions).some((k) => k.startsWith(`${symbol}:`)) || b.orders.some((o) => o.symbol === symbol)) throw new Error(`Close the ${symbol} position and orders first`);
        await setting(i, '/fapi/v3/marginType', { symbol, marginType: type === 'isolated' ? 'ISOLATED' : 'CROSSED' }, changeIntent(`Use ${type} margin on ${symbol}`, [{ label: 'Market', value: `${symbol} perpetual` }], 'Change margin type'), opts);
        b.marginType[symbol] = type;
        return { hashes: [], detail: `${symbol} uses ${type} margin` };
      },
      async adjustMargin(i, symbol, amount, direction, side, opts) {
        const b = book(i);
        const a = Number(amount);
        if (!(a > 0)) throw new Error('Enter an amount');
        const key = Object.keys(b.positions).find((k) => k.startsWith(`${symbol}:`) && (!b.hedge || k.endsWith(side === 'short' ? 'SHORT' : 'LONG')));
        const p = key ? b.positions[key] : undefined;
        if (!p || (b.marginType[symbol] ?? 'cross') !== 'isolated') throw new Error(`No isolated ${symbol} position`);
        if (direction === 'add' && a > (b.wallet.USDT ?? 0)) throw new Error('Not enough USDT in the perps account');
        if (direction === 'remove' && a > p.iso * 0.5) throw new Error(`At most ${(p.iso * 0.5).toFixed(2)} USDT can come out of this position now`);
        await setting(i, '/fapi/v3/positionMargin', { symbol, amount: String(a), type: direction === 'add' ? '1' : '2' }, changeIntent(`${direction === 'add' ? 'Add' : 'Remove'} ${a} USDT ${direction === 'add' ? 'to' : 'from'} the ${symbol} position`, [{ label: 'Market', value: `${symbol} perpetual (isolated)` }], 'Change position margin'), opts);
        p.iso += direction === 'add' ? a : -a;
        b.wallet.USDT = (b.wallet.USDT ?? 0) + (direction === 'add' ? -a : a);
        record(i, 'margin', { label: `${direction === 'add' ? 'Added' : 'Removed'} ${a} USDT ${direction === 'add' ? 'to' : 'from'} ${symbol}`, detail: 'manual', amount: direction === 'add' ? a : -a, asset: 'USDT' });
        return { hashes: [], detail: `${direction === 'add' ? 'Added' : 'Removed'} ${a} USDT ${direction === 'add' ? 'to' : 'from'} ${symbol}` };
      },
      async setPositionMode(i, on, opts) {
        const b = book(i);
        if (Object.keys(b.positions).length || b.orders.length) throw new Error('Close every position and order first: the mode only changes on an empty account');
        await setting(i, '/fapi/v3/positionSide/dual', { dualSidePosition: String(on) }, changeIntent(on ? 'Use hedge mode on Aster' : 'Use one-way mode on Aster', [], 'Change position mode'), opts);
        b.hedge = on;
        return { hashes: [], detail: on ? 'Hedge mode is on' : 'One-way mode is on' };
      },
      async setMultiAssets(i, on, opts) {
        const b = book(i);
        if (on && Object.values(b.marginType).includes('isolated')) throw new Error('Switch every market back to cross margin first');
        await setting(i, '/fapi/v3/multiAssetsMargin', { multiAssetsMargin: String(on) }, changeIntent(on ? 'Turn on multi-assets mode on Aster' : 'Turn off multi-assets mode on Aster', [], 'Change margin mode'), opts);
        b.multiAssets = on;
        return { hashes: [], detail: on ? 'Multi-assets mode is on' : 'Single-asset mode is on' };
      },
      async setPrivacy(i, hidden, opts) {
        await setting(i, '/aster-chain/v3/account/modify-status', { status: hidden ? 'PRIVATE' : 'PUBLIC' }, changeIntent(hidden ? 'Turn on account privacy on Aster Chain' : 'Turn off account privacy on Aster Chain', [], 'Change account privacy'), opts);
        book(i).privacy = hidden ? 'PRIVATE' : 'PUBLIC';
        return { hashes: [], detail: hidden ? 'Account privacy is on' : 'Account privacy is off' };
      },
      placeOrder,
      async modifyOrder(i, symbol, orderId, change, opts) {
        const b = book(i);
        const ord = b.orders.find((o) => o.orderId === orderId);
        if (!ord) throw new Error('That order is no longer open');
        if (ord.type !== 'LIMIT') throw new Error('Only limit orders can be changed: cancel and place it again');
        const m = await market(symbol);
        const price = Number(change.price);
        const qty = Number(change.quantity);
        if (!(price > 0) || Math.abs(price / m.markPrice - 1) > m.priceBand) throw new Error(`The limit price must be within ${Math.round(m.priceBand * 100)}% of the mark price`);
        if (!(qty >= m.minQty) || qty * price < m.minNotional) throw new Error(`Aster's smallest order is ${m.minNotional} USDT and ${m.minQty} ${m.base}`);
        await setting(i, '/fapi/v3/order', { symbol, orderId, quantity: String(qty), price: String(price) }, changeIntent(`Change ${symbol} order ${orderId} to ${qty} ${m.base} at ${priceText(price)}`, [], 'Change order'), opts);
        ord.price = price;
        ord.quantity = qty;
        return { hashes: [], detail: `Order ${orderId} is now ${qty} ${m.base} at ${price}`, ids: [orderId] };
      },
      async closePosition(i, id, opts) {
        const b = book(i);
        const [symbol, want] = id.split(':') as [string, AsterSide | undefined];
        const key = Object.keys(b.positions).find((k) => {
          if (!k.startsWith(`${symbol}:`)) return false;
          const p = b.positions[k]!;
          const side = k.endsWith(':LONG') ? 'long' : k.endsWith(':SHORT') ? 'short' : p.amt > 0 ? 'long' : 'short';
          return !want || side === want;
        });
        if (!key) throw new Error(`No ${symbol} position to close`);
        const p = b.positions[key]!;
        const ps = key.split(':')[1] as AsterPositionSide;
        const qty = Math.abs(p.amt).toFixed(decimals(BASE[symbol]!.step));
        // Read the side before the fill: it zeroes the position.
        const long = ps === 'LONG' || (ps === 'BOTH' && p.amt > 0);
        const m = await market(symbol);
        const input: AsterOrderInput = { symbol, side: long ? 'short' : 'long', type: 'market', quantity: qty, reduceOnly: true };
        const o: ActionOptions = { ...opts, intent: opts?.intent ?? orderIntent(m, input, qty, m.markPrice, false) };
        await agentWrite(i, '/fapi/v3/order', { symbol, side: long ? 'SELL' : 'BUY', type: 'MARKET', quantity: qty, ...(ps === 'BOTH' ? { reduceOnly: 'true' } : { positionSide: ps }) }, o);
        fill(i, symbol, long ? 'short' : 'long', Number(qty), m.markPrice, ps);
        return { hashes: [], detail: `Closed the ${symbol} ${long ? 'long' : 'short'} (${qty} ${symbol.replace(/USDT$/, '')})`, ids: [String(orderSeq++)] };
      },
      async cancelOrder(i, symbol, orderId, opts) {
        const b = book(i);
        if (!b.orders.some((o) => o.orderId === orderId)) throw new Error('That order is no longer open');
        await setting(i, '/fapi/v3/order', { symbol, orderId }, changeIntent(`Cancel ${symbol} order ${orderId} on Aster`, [{ label: 'Market', value: `${symbol} perpetual` }, { label: 'Order', value: orderId }], 'Cancel order'), opts);
        const o = b.orders.find((x) => x.orderId === orderId)!;
        b.orders = b.orders.filter((x) => x.orderId !== orderId);
        record(i, 'orders', { id: orderId, label: `${symbol} ${o.side === 'long' ? 'buy' : 'sell'} ${o.quantity || 'all'} ${o.type.toLowerCase().replace(/_/g, ' ')}`, detail: 'canceled' });
        return { hashes: [], detail: `Cancelled order ${orderId}`, ids: [orderId] };
      },
      async cancelAll(i, symbol, opts) {
        const b = book(i);
        if (!b.orders.some((o) => o.symbol === symbol)) throw new Error(`No open ${symbol} orders`);
        await setting(i, '/fapi/v3/allOpenOrders', { symbol }, changeIntent(`Cancel every open ${symbol} order on Aster`, [], 'Cancel orders'), opts);
        b.orders = b.orders.filter((o) => o.symbol !== symbol);
        return { hashes: [], detail: `Cancelled every open ${symbol} order` };
      },
      async transfer(i, asset, amount, to, opts) {
        const b = book(i);
        need(i);
        const a = Number(amount);
        if (!(a > 0)) throw new Error('Enter an amount');
        const from = to === 'spot' ? b.wallet : b.spot;
        if ((from[asset] ?? 0) < a) throw new Error(`The ${to === 'spot' ? 'perps' : 'spot'} account holds ${(from[asset] ?? 0).toFixed(4)} ${asset}`);
        await setting(i, '/fapi/v3/asset/wallet/transfer', { amount: String(a), asset, clientTranId: `snap${Date.now()}`, kindType: to === 'spot' ? 'FUTURE_SPOT' : 'SPOT_FUTURE' }, changeIntent(`Move ${a} ${asset} from ${to === 'spot' ? 'perps to spot' : 'spot to perps'} on Aster`, [], 'Transfer'), opts);
        from[asset] = (from[asset] ?? 0) - a;
        const into = to === 'spot' ? b.spot : b.wallet;
        into[asset] = (into[asset] ?? 0) + a;
        record(i, 'income', { label: `Transfer to ${to === 'spot' ? 'spot' : 'perps'}`, detail: 'transfer', amount: to === 'spot' ? -a : a, asset });
        return { hashes: [], detail: `Moved ${a} ${asset} to ${to === 'spot' ? 'spot' : 'perps'}` };
      },
      async spotMarkets() {
        await ctx.sleep(300);
        return ASTER_SPOT_SYMBOLS.map(spotMarketOf);
      },
      async spotAccount(i) {
        need(i);
        await ctx.sleep(300);
        tick(i);
        const b = book(i);
        const locked: Record<string, number> = {};
        for (const o of b.spotOrders) {
          const k = o.side === 'long' ? 'USDT' : o.symbol.replace(/USDT$/, '');
          locked[k] = (locked[k] ?? 0) + (o.side === 'long' ? o.price * o.quantity : o.quantity);
        }
        const assets = new Set([...Object.keys(b.spot), ...Object.keys(locked)]);
        return { enabled: b.spotEnabled, balances: [...assets].map((asset) => ({ asset, free: b.spot[asset] ?? 0, locked: locked[asset] ?? 0 })).filter((x) => x.free + x.locked > 1e-9), orders: [...b.spotOrders], at: Date.now() };
      },
      async enableSpot(i, opts) {
        need(i);
        const agent = agentOf(i);
        await management(i, '/fapi/v3/updateAgent', 'UpdateAgent', [['agentAddress', agent], ['ipWhitelist', ''], ['canSpotTrade', true], ['canPerpTrade', true], ['canWithdraw', false], ['asterChain', 'Testnet'], ['user', ctx.address(i)], ['nonce', String(Date.now() * 1000)]], {
          ...opts,
          intent: opts?.intent ?? { title: 'Let the trading key trade spot on Aster', feePayer: 'No network fee: this is a signature, not a transaction', steps: [{ label: 'Update trading key', kind: 'typed-data', functionName: 'UpdateAgent' }] },
        });
        book(i).spotEnabled = true;
        return { hashes: [], detail: 'The trading key can trade spot' };
      },
      async spotOrder(i, input, opts) {
        const b = book(i);
        need(i);
        if (!SPOT[input.symbol]) throw new Error(`${input.symbol} spot is not offered`);
        const m = spotMarketOf(input.symbol);
        const plan = buildSpotOrder(m, input);
        const buy = input.side === 'buy';
        const needAsset = buy ? 'USDT' : m.base;
        const needAmount = buy ? plan.notional : plan.qty;
        if ((b.spot[needAsset] ?? 0) < needAmount - 1e-9) throw new Error(`The spot account holds ${(b.spot[needAsset] ?? 0).toFixed(4)} ${needAsset}. Move some from perps first`);
        await agentWrite(i, '/api/v3/order', plan.params, { ...opts, intent: opts?.intent ?? spotIntent(m, input, plan.qty, plan.price, plan.notional) });
        const orderId = String(orderSeq++);
        if (input.type === 'market') {
          spotFill(i, m.symbol, buy, plan.qty, plan.price, false);
          return { hashes: [], detail: `${buy ? 'Bought' : 'Sold'} ${m.base} at market`, ids: [orderId] };
        }
        // Resting orders hold their funds.
        if (buy) b.spot.USDT = (b.spot.USDT ?? 0) - plan.notional;
        else b.spot[m.base] = (b.spot[m.base] ?? 0) - plan.qty;
        b.spotOrders.push({ orderId, symbol: m.symbol, side: buy ? 'long' : 'short', type: plan.params.type!, price: plan.price, quantity: plan.qty, filled: 0, reduceOnly: false, status: 'NEW', time: Date.now(), stopPrice: plan.params.stopPrice ? Number(plan.params.stopPrice) : undefined, timeInForce: plan.params.timeInForce });
        return { hashes: [], detail: `${buy ? 'Buy' : 'Sell'} order for ${plan.params.quantity ?? ''} ${m.base} placed`, ids: [orderId] };
      },
      async spotCancel(i, symbol, orderId, opts) {
        const b = book(i);
        const o = b.spotOrders.find((x) => x.orderId === orderId);
        if (!o) throw new Error('That order is no longer open');
        await setting(i, '/api/v3/order', { symbol, orderId }, changeIntent(`Cancel ${symbol} spot order ${orderId} on Aster`, [], 'Cancel order'), opts);
        if (o.side === 'long') b.spot.USDT = (b.spot.USDT ?? 0) + o.price * o.quantity;
        else b.spot[symbol.replace(/USDT$/, '')] = (b.spot[symbol.replace(/USDT$/, '')] ?? 0) + o.quantity;
        b.spotOrders = b.spotOrders.filter((x) => x !== o);
        return { hashes: [], detail: `Cancelled spot order ${orderId}`, ids: [orderId] };
      },
      async history(i, kind, symbol) {
        need(i);
        await ctx.sleep(300);
        const h = book(i).history;
        const bySymbol = (rows: AsterHistoryRow[]) => (symbol ? rows.filter((r) => r.label.includes(symbol)) : rows);
        switch (kind) {
          case 'funding':
            return h.income.filter((r) => r.label.startsWith('Funding'));
          case 'liquidations':
            return [];
          case 'trades':
          case 'spot-trades':
          case 'spot-orders':
          case 'margin':
            return bySymbol(h[kind]);
          default:
            return [...h[kind]];
        }
      },
      chainBalances: chainOf,
      async deposit(i, asset, amount, opts) {
        const t = ASTER_CHAIN_TOKENS.find((x) => x.asset === asset);
        if (!t) throw new Error(`Aster doesn't take ${asset} on BNB testnet`);
        const b = book(i);
        let wei: bigint;
        try {
          wei = parseUnits(amount.trim(), t.decimals);
        } catch {
          throw new Error('Enter an amount');
        }
        if (wei <= 0n) throw new Error('Enter an amount above zero');
        const held = (await chainOf(i)).find((x) => x.asset === asset)!.amount;
        if (wei > held) throw new Error(`This account holds ${formatUnits(held, t.decimals)} ${asset} on BNB testnet`);
        const o: ActionOptions = { ...opts, intent: opts?.intent ?? depositIntent(t, amount.trim(), ctx.address(i), i === MAIN_ACCOUNT) };
        const calls = t.address
          ? [
              { address: t.address, abi: erc20Abi, functionName: 'approve', args: [ASTER_VAULT, wei] },
              { address: ASTER_VAULT, abi: asterVaultAbi, functionName: 'deposit', args: [t.address, wei, 0n] },
            ]
          : [{ address: ASTER_VAULT, abi: asterVaultAbi, functionName: 'depositNative', args: [0n], value: wei }];
        const sent = await ctx.send(i, calls, o);
        const a = Number(amount);
        if (t.address) b.chain[asset] = (b.chain[asset] ?? 0) - a;
        else ctx.wallet.spendGas(i, wei);
        b.wallet[asset] = (b.wallet[asset] ?? 0) + a;
        record(i, 'transfers', { label: `Deposit of ${a} ${asset}`, detail: 'success, BNB testnet, perp', amount: a, asset, hash: sent.at(-1)?.hash });
        return { hashes: [...new Set(sent.map((s) => s.hash))], detail: `Deposited ${amount.trim()} ${asset} to Aster. It shows in the perps account once Aster sees the transaction` };
      },
      async withdrawInfo(i) {
        need(i);
        await ctx.sleep(300);
        const b = book(i);
        return { assets: ASTER_CHAIN_TOKENS.filter((t) => (b.wallet[t.asset] ?? 0) > 0).map((t) => ({ asset: t.asset, max: b.wallet[t.asset]!, fee: WITHDRAW_FEE[t.asset] ?? 0.1 })) };
      },
      async withdraw(i, asset, amount, opts) {
        need(i);
        const b = book(i);
        const a = Number(amount);
        const fee = WITHDRAW_FEE[asset] ?? 0.1;
        if (!(a > fee)) throw new Error(`Withdraw more than Aster's fee of ${fee} ${asset}`);
        if (a > (b.wallet[asset] ?? 0)) throw new Error(`At most ${b.wallet[asset] ?? 0} ${asset} can be withdrawn now`);
        const user = ctx.address(i);
        const o: ActionOptions = { ...opts, intent: opts?.intent ?? withdrawIntent(asset, String(a), fee, user) };
        const temp = `0x${'7e'.repeat(20)}` as Address;
        await management(i, '/fapi/v3/approveAgent', 'ApproveAgent', [['agentName', 'snapwithdraw'], ['agentAddress', temp], ['ipWhitelist', '203.0.113.7'], ['expired', String(Date.now() + 30 * 86_400_000)], ['canSpotTrade', false], ['canPerpTrade', false], ['canWithdraw', true], ['asterChain', 'Testnet'], ['user', user], ['nonce', String(Date.now() * 1000)]], o);
        await ctx.signTypedData(i, withdrawTypedData(user, asset, String(a), String(fee), BigInt(Date.now()) * 1000n), o, { contract: { address: zeroAddress, name: 'Aster withdrawal (off-chain, no contract)' } });
        await agentWrite(i, '/fapi/v3/aster/user-withdraw', { chainId: '97', asset, amount: String(a), fee: String(fee), receiver: user }, o);
        await management(i, '/fapi/v3/agent', 'DelAgent', [['agentAddress', temp], ['asterChain', 'Testnet'], ['user', user], ['nonce', String(Date.now() * 1000)]], o, 'DELETE');
        b.wallet[asset] = (b.wallet[asset] ?? 0) - a;
        if (asset === 'BNB') b.chain.BNB = 0;
        else b.chain[asset] = (b.chain[asset] ?? 0) + a - fee;
        record(i, 'transfers', { label: `Withdrawal of ${a} ${asset}`, detail: 'success, BNB testnet, perp', amount: -a, asset });
        return { hashes: [], detail: `Withdrawal of ${a} ${asset} sent: it arrives in this account on BNB testnet in about a minute`, ids: [String(orderSeq++)] };
      },
      async revokeAgent(i, agent, opts) {
        need(i);
        const target = agent ?? agentOf(i);
        await management(i, '/fapi/v3/agent', 'DelAgent', [['agentAddress', target], ['asterChain', 'Testnet'], ['user', ctx.address(i)], ['nonce', String(Date.now() * 1000)]], {
          ...opts,
          intent: opts?.intent ?? { title: "Revoke this device's Aster trading key", feePayer: 'No network fee: this is a signature, not a transaction', steps: [{ label: 'Revoke key', kind: 'typed-data', functionName: 'DelAgent' }] },
        }, 'DELETE');
        if (target === agentOf(i)) book(i).approved = false;
        return { hashes: [], detail: `Revoked key ${target}`, ids: [target] };
      },
      checkOrder: buildOrder,
      checkSpotOrder: buildSpotOrder,
      async seen(i) {
        const address = ctx.address(i);
        const agent = agentOf(i);
        return { address, agent, ...seenLines(address, agent, i === MAIN_ACCOUNT), requests: [...book(i).log] };
      },
    },
  };
}
