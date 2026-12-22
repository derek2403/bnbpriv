import { zeroAddress, type TypedDataDefinition } from 'viem';

import type { ActionOptions, Address, PlannedSignature, SignIntent } from '../api.ts';
import type { Draft } from '../confirm.ts';
import { ProtocolHttpError, type ActionResult, type ProtocolAdapter, type ProtocolContext, type ProtocolMeta, type ProtocolPosition, type ProtocolState } from './types.ts';

/**
 * Aster perpetual futures, on Aster's testnet, from a sub-wallet. Everything is off-chain API calls through the
 * routed fetch (Nym): no transaction, no gas.
 *
 * - The sub-wallet signs once to approve a local trading key (its "agent", ctx.agent): perps only, no withdrawals.
 *   That first signature is also what creates the sub-wallet's Aster account.
 * - The sub-wallet signs a faucet claim for Aster's free test margin (1,000 USDT and 1,000 ASTER, once an hour).
 * - The trading key signs every order, cancel and read (EIP-712 Message{msg: querystring}, domain
 *   AsterSignTransaction, chain 714 on testnet). Writes ask the confirmation sheet first; reads move nothing and
 *   don't ask.
 *
 * Every request names exactly one sub-wallet and goes out on its own.
 */

export const ASTER_API = 'https://fapi.asterdex-testnet.com';
export const ASTER_FAUCET = 'https://www.asterdex-testnet.com/bapi/futures/v1/public/future/faucet';
/** The EIP-712 chain id of agent-signed requests on Aster's testnet (1666 on mainnet). */
export const ASTER_AGENT_CHAIN_ID = 714;
/** The chain the sub-wallet signs management requests on (its own chain: BNB testnet). */
export const ASTER_SIGNATURE_CHAIN_ID = 97;
/** The markets the panel offers (testnet also lists test junk and settling markets). */
export const ASTER_SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'ASTERUSDT'] as const;
/** How long an approved trading key stays valid. */
const AGENT_DAYS = 180;
const AGENT_NAME = 'snap';

export type AsterSide = 'long' | 'short';

export interface AsterMarket {
  symbol: string;
  base: string;
  markPrice: number;
  indexPrice: number;
  /** Per funding interval, e.g. 0.0001 = 0.01%. */
  fundingRate: number;
  nextFundingTime: number;
  minQty: number;
  stepSize: string;
  tickSize: string;
  /** Smallest order value in USDT. */
  minNotional: number;
  /** How far a limit price may sit from the mark price, e.g. 0.02 = 2%. */
  priceBand: number;
}

export interface AsterPosition {
  symbol: string;
  side: AsterSide;
  /** In the base asset, always positive. */
  size: number;
  entryPrice: number;
  markPrice: number;
  liquidationPrice: number | null;
  leverage: number;
  pnl: number;
  notional: number;
  marginType: string;
}

export interface AsterOrder {
  orderId: string;
  symbol: string;
  side: AsterSide;
  type: string;
  price: number;
  quantity: number;
  filled: number;
  reduceOnly: boolean;
  status: string;
  time: number;
}

export interface AsterFaucet {
  enabled: boolean;
  usdt: number;
  aster: number;
  /** When the next claim opens (ms), null when one is open now. */
  nextAt: number | null;
  intervalSeconds: number;
  /** The account's value and the most it may hold before the faucet stops. */
  totalValue: number;
  maxValue: number;
}

export interface AsterAccount {
  address: Address;
  agent: Address;
  /** This device approved the trading key (so the Aster account exists). */
  agentApproved: boolean;
  /** The sub-wallet has an Aster account (it opens with the first trading-key approval). */
  accountOpen: boolean;
  faucet: AsterFaucet | null;
  balances: { asset: string; balance: number; available: number }[];
  /** Margin free for new orders, in USD. */
  availableUsd: number;
  positions: AsterPosition[];
  orders: AsterOrder[];
  at: number;
}

export interface AsterOrderInput {
  symbol: string;
  side: AsterSide;
  type: 'market' | 'limit';
  /** Size in the base asset; or give `usd` (order value) and the size follows from the mark price. */
  quantity?: string;
  usd?: number;
  /** Limit price (limit orders). */
  price?: string;
  /** Sets the market's leverage first when given. */
  leverage?: number;
  reduceOnly?: boolean;
}

/** One request Aster received from this sub-wallet (signature left out). */
export interface AsterRequestLog {
  at: number;
  method: string;
  path: string;
  params: Record<string, string>;
}

export interface AsterSeen {
  address: Address;
  agent: Address;
  /** What Aster sees, in plain words. */
  sees: string[];
  /** What it doesn't. */
  hidden: string[];
  /** The requests sent this session, newest first. */
  requests: AsterRequestLog[];
}

export interface AsterActions {
  /** The offered markets with mark price and funding (market-wide, names no address). */
  markets(): Promise<AsterMarket[]>;
  /** The sub-wallet's Aster account: trading key, faucet, margin, positions and open orders. */
  account(subWallet: number): Promise<AsterAccount>;
  /** The sub-wallet approves its trading key (perps only, no withdrawals). Creates the Aster account. */
  approveAgent(subWallet: number, opts?: ActionOptions): Promise<ActionResult>;
  /** Claims Aster's free test margin (approving the trading key first when needed). */
  claimMargin(subWallet: number, opts?: ActionOptions): Promise<ActionResult>;
  setLeverage(subWallet: number, symbol: string, leverage: number, opts?: ActionOptions): Promise<ActionResult>;
  placeOrder(subWallet: number, order: AsterOrderInput, opts?: ActionOptions): Promise<ActionResult>;
  /** Closes the whole position at market (reduce-only). */
  closePosition(subWallet: number, symbol: string, opts?: ActionOptions): Promise<ActionResult>;
  cancelOrder(subWallet: number, symbol: string, orderId: string, opts?: ActionOptions): Promise<ActionResult>;
  /** What Aster sees of this sub-wallet. */
  seen(subWallet: number): Promise<AsterSeen>;
}

export const ASTER_META: ProtocolMeta = {
  id: 'aster',
  name: 'Aster',
  category: 'perps',
  tab: 'Trade',
  network: 'BNB testnet',
  summary: "Trade perpetual futures on Aster's testnet from this sub-wallet",
  notes: [
    "Margin is Aster's free test USDT and ASTER from its faucet, not your USDC. It has no value and stays at Aster.",
    'Testnet prices are not real market prices.',
    'Smallest order: 5 USDT of value. Limit prices must sit within about 2% of the mark price.',
    'No gas: the sub-wallet and its trading key only sign. Aster matches and liquidates.',
  ],
};

// ------------------------------------------------------------------ helpers (pure, shared with the mock)

const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const decimalsOf = (step: string) => {
  const s = step.replace(/0+$/, '');
  const i = s.indexOf('.');
  return i < 0 ? 0 : s.length - i - 1;
};
/** Rounds `value` down to a multiple of `step`, as text with the step's decimals. */
export function floorStep(value: number, step: string): string {
  const d = decimalsOf(step);
  const st = Number(step);
  const n = Math.floor(value / st + 1e-9) * st;
  return n.toFixed(d);
}
/** Rounds `value` to the nearest multiple of `step`. */
export function roundStep(value: number, step: string): string {
  const d = decimalsOf(step);
  const st = Number(step);
  return (Math.round(value / st) * st).toFixed(d);
}
export const usdText = (n: number, digits = 2) =>
  `${n < 0 ? '-' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
export const priceText = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: n >= 100 ? 2 : n >= 1 ? 4 : 6 });
const baseOf = (symbol: string) => symbol.replace(/USDT$/, '');

/** The size in the base asset for an order, rounded down to the market's step, checked against its minimums. */
export function orderQuantity(m: AsterMarket, o: Pick<AsterOrderInput, 'quantity' | 'usd' | 'price' | 'type'>): { qty: string; price: number; notional: number } {
  const price = o.type === 'limit' && o.price ? num(o.price) : m.markPrice;
  if (!(price > 0)) throw new Error('Enter a price');
  const raw = o.quantity !== undefined ? num(o.quantity) : num(o.usd) / price;
  const qty = floorStep(raw, m.stepSize);
  const notional = num(qty) * price;
  if (!(num(qty) > 0) || num(qty) < m.minQty) throw new Error(`The smallest ${m.base} order is ${m.minQty} ${m.base}`);
  if (notional < m.minNotional) throw new Error(`Aster's smallest order is ${m.minNotional} USDT of value`);
  return { qty, price, notional };
}

/** The sheet for one order. */
export function orderIntent(m: AsterMarket, o: AsterOrderInput, qty: string, price: number, leverageStep: boolean): SignIntent {
  const value = num(qty) * price;
  const what = `${o.side === 'long' ? 'Long' : 'Short'} ${qty} ${m.base}`;
  const steps: PlannedSignature[] = [];
  if (leverageStep) steps.push({ label: `Set leverage to ${o.leverage}x`, kind: 'typed-data', functionName: 'Message' });
  steps.push({ label: o.reduceOnly ? 'Close' : 'Place order', kind: 'typed-data', functionName: 'Message' });
  return {
    title: o.reduceOnly ? `Close ${qty} ${m.base} ${o.side === 'long' ? 'short' : 'long'} at market` : `${what} on Aster${o.type === 'limit' ? ` at ${priceText(price)}` : ' at market'}`,
    rows: [
      { label: 'Market', value: `${m.symbol} perpetual` },
      { label: 'Side', value: o.side === 'long' ? 'Long (buy)' : 'Short (sell)' },
      { label: 'Size', value: `${qty} ${m.base} ≈ ${usdText(value)}` },
      { label: 'Price', value: o.type === 'limit' ? `Limit ${priceText(price)}` : `Market, about ${priceText(price)}` },
      ...(o.leverage ? [{ label: 'Leverage', value: `${o.leverage}x, margin ≈ ${usdText(value / o.leverage)}` }] : []),
      ...(o.reduceOnly ? [{ label: 'Reduce only', value: 'Yes: it can only shrink the position' }] : []),
    ],
    private: ['Any link to you: the sub-wallet trades with test margin from Aster\'s faucet, and the request names only this sub-wallet'],
    public: ["Aster sees the order under this sub-wallet's address and records it on Aster Chain, its own ledger"],
    feePayer: "No network fee. Aster takes its trading fee from the test margin",
    steps,
  };
}

/** The sheet's Draft for an agent-signed request: the parsed request, not the raw querystring. */
function agentDraft(path: string, params: Record<string, string>, agent: Address): Draft {
  return {
    kind: 'typed-data',
    functionName: 'Message',
    contract: { address: zeroAddress, name: `Aster API ${path} (off-chain, no contract)` },
    args: [{ name: 'for', value: 'AsterSignTransaction' }, ...Object.entries(params).map(([name, value]) => ({ name, value }))],
    notes: [`Signed by this sub-wallet's Aster trading key ${agent}, which holds no funds and cannot withdraw.`],
  };
}

const zeroDomain = (name: string, chainId: number) => ({ name, version: '1', chainId, verifyingContract: zeroAddress }) as const;

/**
 * The sub-wallet's management signature (approveAgent and the like): every request parameter becomes a field, its
 * first letter capitalized, in order; true/false are bool, whole numbers uint256, anything else string.
 */
export function managementTypedData(primaryType: string, params: [string, string | boolean][]): TypedDataDefinition {
  const fields: { name: string; type: string }[] = [];
  const message: Record<string, unknown> = {};
  for (const [k, v] of params) {
    const name = k[0]!.toUpperCase() + k.slice(1);
    const type = typeof v === 'boolean' ? 'bool' : /^\d+$/.test(v) ? 'uint256' : 'string';
    fields.push({ name, type });
    message[name] = type === 'uint256' ? BigInt(v as string) : v;
  }
  return { domain: zeroDomain('AsterSignTransaction', ASTER_SIGNATURE_CHAIN_ID), types: { [primaryType]: fields }, primaryType, message } as unknown as TypedDataDefinition;
}

export function faucetTypedData(usdt: number, aster: number, nonce: number): TypedDataDefinition {
  return {
    domain: zeroDomain('Aster', ASTER_SIGNATURE_CHAIN_ID),
    types: { ClaimTestnetToken: [{ name: 'AsterChain', type: 'string' }, { name: 'AsterAmount', type: 'string' }, { name: 'USDTAmount', type: 'string' }, { name: 'Nonce', type: 'uint256' }] },
    primaryType: 'ClaimTestnetToken',
    message: { AsterChain: 'Testnet', AsterAmount: String(aster), USDTAmount: String(usdt), Nonce: BigInt(nonce) },
  } as TypedDataDefinition;
}

export const agentTypedData = (msg: string): TypedDataDefinition =>
  ({ domain: zeroDomain('AsterSignTransaction', ASTER_AGENT_CHAIN_ID), types: { Message: [{ name: 'msg', type: 'string' }] }, primaryType: 'Message', message: { msg } }) as TypedDataDefinition;

export const claimIntent = (approve: boolean, usdt = 1000, aster = 1000): SignIntent => ({
  title: `Get free test margin on Aster`,
  rows: [
    { label: 'Amount', value: `${usdt.toLocaleString('en-US')} test USDT and ${aster.toLocaleString('en-US')} test ASTER` },
    { label: 'From', value: "Aster's testnet faucet (once an hour)" },
    ...(approve ? [{ label: 'First', value: 'Approve a trading key for this sub-wallet: perps only, no withdrawals' }] : []),
  ],
  private: ['Any link to you: the margin comes from Aster\'s faucet, not from your wallet, and nothing goes on BNB Chain'],
  public: ["Aster sees this sub-wallet's address and credits the test margin to its Aster account"],
  feePayer: 'No network fee: these are signatures, not transactions',
  steps: [
    ...(approve ? [{ label: 'Approve trading key', kind: 'typed-data' as const, functionName: 'ApproveAgent', optional: true, repeat: 2 }] : []),
    { label: 'Claim test margin', kind: 'typed-data', functionName: 'ClaimTestnetToken', repeat: 2 },
  ],
});

export const agentIntent = (agent: Address): SignIntent => ({
  title: 'Approve a trading key on Aster',
  rows: [
    { label: 'Trading key', value: agent },
    { label: 'Can', value: 'Place and cancel perpetual orders for this sub-wallet' },
    { label: 'Cannot', value: 'Withdraw, or trade spot' },
    { label: 'Valid for', value: `${AGENT_DAYS} days` },
  ],
  private: ['Any link to you: the key is derived on this device for this sub-wallet only'],
  public: ["Aster sees this sub-wallet's address and its trading key, and opens an Aster account for it"],
  feePayer: 'No network fee: this is a signature, not a transaction',
  steps: [{ label: 'Approve trading key', kind: 'typed-data', functionName: 'ApproveAgent', repeat: 2 }],
});

export function seenLines(address: Address, agent: Address): Pick<AsterSeen, 'sees' | 'hidden'> {
  return {
    sees: [
      `This sub-wallet's address ${address}: Aster's account is under it`,
      `Its trading key ${agent}, allowed to trade perps only`,
      'Every order, position, balance and faucet claim of this account',
      'Orders and fills, which Aster also writes to Aster Chain, its own public ledger',
      'The network address each request comes from: a Nym exit node when Nym routing is on',
    ],
    hidden: [
      'Your main account and your other sub-wallets: each request names this sub-wallet only',
      'Where the money came from: the margin is from Aster\'s own faucet, and nothing touches BNB Chain',
    ],
  };
}

export function positionsOf(positions: AsterPosition[], orders: AsterOrder[]): ProtocolPosition[] {
  return [
    ...positions.map((p): ProtocolPosition => ({
      id: `${p.symbol}:${p.side}`,
      label: `${p.symbol} ${p.side}`,
      kind: 'perp',
      rows: [
        { label: 'Size', value: `${p.size} ${baseOf(p.symbol)}` },
        { label: 'Entry', value: priceText(p.entryPrice) },
        { label: 'Mark', value: priceText(p.markPrice) },
        { label: 'Leverage', value: `${p.leverage}x ${p.marginType}` },
        { label: 'Liquidation', value: p.liquidationPrice ? priceText(p.liquidationPrice) : 'None at this margin' },
      ],
      valueUsd: p.notional,
      pnlUsd: p.pnl,
      risk: p.liquidationPrice ? Math.min(1, Math.max(0, 1 - Math.abs(p.markPrice - p.liquidationPrice) / p.markPrice)) : 0,
      note: 'Test margin at testnet prices',
    })),
    ...orders.map((o): ProtocolPosition => ({
      id: `order:${o.orderId}`,
      label: `${o.symbol} ${o.side} ${o.type.toLowerCase()} order`,
      kind: 'order',
      rows: [
        { label: 'Size', value: `${o.quantity} ${baseOf(o.symbol)}${o.filled ? ` (${o.filled} filled)` : ''}` },
        { label: 'Price', value: priceText(o.price) },
        { label: 'Status', value: o.status.toLowerCase() },
      ],
      valueUsd: o.price * o.quantity,
    })),
  ];
}

export function stateOf(subWallet: number, a: AsterAccount): ProtocolState {
  const alerts: string[] = [];
  if (!a.agentApproved) alerts.push('Get test margin to open this sub-wallet\'s Aster account');
  for (const p of a.positions) if (p.liquidationPrice && Math.abs(p.markPrice - p.liquidationPrice) / p.markPrice < 0.05) alerts.push(`${p.symbol} ${p.side} is within 5% of liquidation`);
  return {
    subWallet,
    address: a.address,
    balances: a.balances
      .filter((b) => b.balance > 0 || b.asset === 'USDT')
      .map((b) => ({ symbol: `${b.asset} (Aster)`, decimals: 8, amount: BigInt(Math.round(b.balance * 1e8)), usd: b.asset === 'USDT' ? b.balance : null, testOnly: true })),
    positions: positionsOf(a.positions, a.orders),
    alerts,
    at: a.at,
  };
}

// ------------------------------------------------------------------ live

interface RawSymbol {
  symbol: string;
  baseAsset: string;
  status: string;
  filters: { filterType: string; [k: string]: string }[];
}
interface RawPremium {
  symbol: string;
  markPrice: string;
  indexPrice: string;
  lastFundingRate: string;
  nextFundingTime: number;
}
interface RawFaucet {
  code: string;
  message?: string | null;
  success: boolean;
  data: null | { enable: boolean; intervalSecond: number; totalValue: number; maxValue: number; claimInfoList: { asset: string; maxAvailable: number; claimAmount: number; lastClaimTime: number | null }[] };
}

export function marketOf(s: RawSymbol, p: RawPremium | undefined): AsterMarket {
  const f = (t: string) => s.filters.find((x) => x.filterType === t) ?? ({} as Record<string, string>);
  const lot = f('LOT_SIZE');
  const band = f('PERCENT_PRICE');
  return {
    symbol: s.symbol,
    base: s.baseAsset || baseOf(s.symbol),
    markPrice: num(p?.markPrice),
    indexPrice: num(p?.indexPrice),
    fundingRate: num(p?.lastFundingRate),
    nextFundingTime: num(p?.nextFundingTime),
    minQty: num(lot.minQty),
    stepSize: lot.stepSize ?? '0.001',
    tickSize: f('PRICE_FILTER').tickSize ?? '0.01',
    minNotional: num(f('MIN_NOTIONAL').notional) || 5,
    priceBand: band.multiplierUp ? Math.min(num(band.multiplierUp) - 1, 1 - num(band.multiplierDown)) : 0.02,
  };
}

export function faucetOf(raw: RawFaucet['data']): AsterFaucet | null {
  if (!raw) return null;
  const usdt = raw.claimInfoList.find((x) => x.asset === 'USDT');
  const aster = raw.claimInfoList.find((x) => x.asset === 'ASTER');
  const last = Math.max(usdt?.lastClaimTime ?? 0, aster?.lastClaimTime ?? 0);
  const open = (usdt?.maxAvailable ?? 0) > 0 || (aster?.maxAvailable ?? 0) > 0;
  return {
    enabled: raw.enable,
    usdt: usdt?.maxAvailable ?? 0,
    aster: aster?.maxAvailable ?? 0,
    nextAt: open ? null : last ? last + raw.intervalSecond * 1000 : null,
    intervalSeconds: raw.intervalSecond,
    totalValue: num(raw.totalValue),
    maxValue: num(raw.maxValue),
  };
}

interface AgentRecord {
  agent: Address;
  /** When Aster stops accepting the key (ms). */
  expired: number;
  /** When it was approved (ms). */
  at: number;
}

const sideOf = (s: string): AsterSide => (s === 'BUY' ? 'long' : 'short');

export function createAster(ctx: ProtocolContext): ProtocolAdapter<AsterActions> {
  let offset: { ms: number; at: number } | undefined;
  let lastNonce = 0n;
  let info: { symbols: RawSymbol[]; at: number } | undefined;
  /** Per sub-wallet address (not index: another wallet's sub-wallet 0 is someone else). */
  const logs = new Map<Address, AsterRequestLog[]>();

  const log = (i: number, method: string, path: string, params: Record<string, string>) => {
    const key = ctx.address(i);
    const list = logs.get(key) ?? [];
    list.unshift({ at: Date.now(), method, path, params });
    logs.set(key, list.slice(0, 30));
  };

  /** Aster's clock minus ours (nonces must be within 60 s of Aster's time; the mixnet adds seconds). */
  async function serverOffset() {
    if (offset && Date.now() - offset.at < 10 * 60_000) return offset.ms;
    const t0 = Date.now();
    const { serverTime } = await ctx.json<{ serverTime: number }>(`${ASTER_API}/fapi/v3/time`);
    const t1 = Date.now();
    offset = { ms: serverTime - (t0 + t1) / 2, at: t1 };
    return offset.ms;
  }
  /** A fresh microsecond nonce, strictly increasing. */
  async function nonce() {
    const n = BigInt(Math.floor(Date.now() + (await serverOffset()))) * 1000n;
    lastNonce = n > lastNonce ? n : lastNonce + 1n;
    return lastNonce;
  }

  /** An agent-signed request. Writes pass the confirmation sheet first (with `draft`), then sign with a fresh nonce. */
  async function signed<T>(i: number, method: 'GET' | 'POST' | 'DELETE', path: string, params: Record<string, string>, write?: ActionOptions): Promise<T> {
    const agent = ctx.agent(i);
    const user = ctx.address(i);
    if (write) await ctx.confirm(i, agentDraft(path, params, agent.address), write);
    const qs = new URLSearchParams({ ...params, user, signer: agent.address, nonce: (await nonce()).toString() });
    const msg = qs.toString();
    const signature = await agent.signTypedData(agentTypedData(msg) as Parameters<typeof agent.signTypedData>[0]);
    log(i, method, path, Object.fromEntries(qs));
    write?.onProgress?.({ step: 'sending' });
    return ctx.json<T>(`${ASTER_API}${path}?${msg}&signature=${signature}`, { method, signal: write?.signal });
  }

  async function exchangeInfo() {
    if (info && Date.now() - info.at < 30 * 60_000) return info.symbols;
    const r = await ctx.json<{ symbols: RawSymbol[] }>(`${ASTER_API}/fapi/v3/exchangeInfo`);
    info = { symbols: r.symbols.filter((s) => (ASTER_SYMBOLS as readonly string[]).includes(s.symbol) && s.status === 'TRADING'), at: Date.now() };
    return info.symbols;
  }

  async function markets(): Promise<AsterMarket[]> {
    const [symbols, premium] = await Promise.all([exchangeInfo(), ctx.json<RawPremium[]>(`${ASTER_API}/fapi/v3/premiumIndex`)]);
    return symbols.map((s) => marketOf(s, premium.find((p) => p.symbol === s.symbol)));
  }
  async function market(symbol: string) {
    const s = (await exchangeInfo()).find((x) => x.symbol === symbol);
    if (!s) throw new Error(`${symbol} is not offered`);
    const p = await ctx.json<RawPremium>(`${ASTER_API}/fapi/v3/premiumIndex?symbol=${encodeURIComponent(symbol)}`);
    return marketOf(s, p);
  }

  async function faucetInfo(i: number): Promise<AsterFaucet | null> {
    const r = await ctx.json<RawFaucet>(`${ASTER_FAUCET}/info?address=${ctx.address(i)}`);
    // 099050: no Aster account yet (it opens with the first trading-key approval).
    return r.success ? faucetOf(r.data) : null;
  }

  /** This device's record of the approved trading key (Aster can't be asked before it is approved: see account()). */
  async function agentRecord(i: number): Promise<AgentRecord | undefined> {
    const all = await ctx.store.load<Record<string, AgentRecord>>('agents', {});
    const r = all[ctx.address(i)];
    return r && r.agent === ctx.agent(i).address && r.expired > Date.now() + 60_000 ? r : undefined;
  }
  const forgetAgent = (i: number) => ctx.store.update<Record<string, AgentRecord>>('agents', {}, (m) => {
    const { [ctx.address(i)]: _gone, ...rest } = m;
    return rest;
  });

  async function account(i: number): Promise<AsterAccount> {
    const address = ctx.address(i);
    const agent = ctx.agent(i).address;
    const base = { address, agent, at: Date.now() };
    const empty = { balances: [], availableUsd: 0, positions: [], orders: [] };
    // Only read with the trading key once it is approved: a read by a key Aster doesn't know yet makes Aster answer
    // "No agent found" to that key's reads for a while even after it is approved (orders are not affected).
    const [rec, faucet] = await Promise.all([agentRecord(i), faucetInfo(i).catch(() => null)]);
    if (!rec) return { ...base, agentApproved: false, accountOpen: !!faucet, faucet, ...empty };
    let balances: { asset: string; balance: string; availableBalance: string }[];
    try {
      balances = await signed(i, 'GET', '/fapi/v3/balance', {});
    } catch (e) {
      const code = e instanceof ProtocolHttpError ? (e.body as { code?: number } | undefined)?.code : undefined;
      // -5050: approved, but nothing claimed or deposited yet.
      if (code === -5050) return { ...base, agentApproved: true, accountOpen: true, faucet, ...empty };
      if (e instanceof ProtocolHttpError && /no agent|agent.*(expired|not found)/i.test(e.message)) {
        // Right after approval Aster can take a few seconds to know the key: keep it, show an empty account.
        if (Date.now() - (rec.at ?? 0) < 60_000) return { ...base, agentApproved: true, accountOpen: true, faucet, ...empty };
        await forgetAgent(i);
        return { ...base, agentApproved: false, accountOpen: !!faucet, faucet, ...empty };
      }
      throw e;
    }
    const [risk, open] = await Promise.all([
      signed<{ symbol: string; positionAmt: string; entryPrice: string; markPrice: string; unRealizedProfit: string; liquidationPrice: string; leverage: string; notional: string; marginType: string }[]>(i, 'GET', '/fapi/v3/positionRisk', {}),
      signed<{ orderId: number; symbol: string; side: string; type: string; price: string; origQty: string; executedQty: string; reduceOnly: boolean; status: string; time: number }[]>(i, 'GET', '/fapi/v3/openOrders', {}),
    ]);
    const usdt = balances.find((b) => b.asset === 'USDT');
    return {
      ...base,
      agentApproved: true,
      accountOpen: true,
      faucet,
      balances: balances.filter((b) => num(b.balance) > 0 || b.asset === 'USDT').map((b) => ({ asset: b.asset, balance: num(b.balance), available: num(b.availableBalance) })),
      availableUsd: num(usdt?.availableBalance),
      positions: risk
        .filter((p) => num(p.positionAmt) !== 0)
        .map((p) => ({
          symbol: p.symbol,
          side: num(p.positionAmt) > 0 ? 'long' : 'short',
          size: Math.abs(num(p.positionAmt)),
          entryPrice: num(p.entryPrice),
          markPrice: num(p.markPrice),
          liquidationPrice: num(p.liquidationPrice) || null,
          leverage: num(p.leverage),
          pnl: num(p.unRealizedProfit),
          notional: Math.abs(num(p.notional)),
          marginType: p.marginType,
        })),
      orders: open.map((o) => ({
        orderId: String(o.orderId),
        symbol: o.symbol,
        side: sideOf(o.side),
        type: o.type,
        price: num(o.price),
        quantity: num(o.origQty),
        filled: num(o.executedQty),
        reduceOnly: o.reduceOnly,
        status: o.status,
        time: o.time,
      })),
    };
  }

  /** The sub-wallet signs ApproveAgent; retried once with a fresh nonce when Aster says it went stale. */
  async function approveAgent(i: number, opts?: ActionOptions): Promise<ActionResult> {
    const agent = ctx.agent(i).address;
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? agentIntent(agent) };
    for (let attempt = 0; ; attempt++) {
      const expired = Date.now() + AGENT_DAYS * 86_400_000;
      const params: [string, string | boolean][] = [
        ['agentName', AGENT_NAME],
        ['agentAddress', agent],
        ['ipWhitelist', ''],
        ['expired', String(expired)],
        ['canSpotTrade', false],
        ['canPerpTrade', true],
        ['canWithdraw', false],
        ['asterChain', 'Testnet'],
        ['user', ctx.address(i)],
        ['nonce', (await nonce()).toString()],
      ];
      const def = managementTypedData('ApproveAgent', params);
      const signature = await ctx.signTypedData(i, def, o, { contract: { address: zeroAddress, name: 'Aster API (off-chain, no contract)' } });
      const qs = new URLSearchParams(params.map(([k, v]) => [k, String(v)]));
      log(i, 'POST', '/fapi/v3/approveAgent', Object.fromEntries(qs));
      qs.set('signature', signature);
      qs.set('signatureChainId', String(ASTER_SIGNATURE_CHAIN_ID));
      o.onProgress?.({ step: 'sending' });
      try {
        await ctx.json(`${ASTER_API}/fapi/v3/approveAgent?${qs}`, { method: 'POST', signal: o.signal });
      } catch (e) {
        if (attempt === 0 && e instanceof ProtocolHttpError && /nonce|time|window/i.test(e.message)) continue;
        // Approved before (e.g. on another device with the same recovery phrase): the same key, so it is fine.
        if (!(e instanceof ProtocolHttpError && /already|exist/i.test(e.message))) throw e;
      }
      await ctx.store.update<Record<string, AgentRecord>>('agents', {}, (m) => ({ ...m, [ctx.address(i)]: { agent, expired, at: Date.now() } }));
      return { hashes: [], detail: `Approved trading key ${agent}`, ids: [agent] };
    }
  }

  async function claimMargin(i: number, opts?: ActionOptions): Promise<ActionResult> {
    const [rec, known] = await Promise.all([agentRecord(i), faucetInfo(i)]);
    let faucet = known;
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? claimIntent(!rec, faucet?.usdt || 1000, faucet?.aster || 1000) };
    const cooldown = (f: AsterFaucet) =>
      f.nextAt ? `The next faucet claim opens at ${new Date(f.nextAt).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}.` : "Nothing to claim: the account is at the faucet's limit.";
    if (faucet && !faucet.usdt && !faucet.aster) {
      if (rec) throw new Error(`Already claimed. ${cooldown(faucet)}`);
      // An existing Aster account (e.g. restored on this device) with the faucet on cooldown: approve the key only.
      const r = await approveAgent(i, o);
      return { ...r, detail: `Approved trading key. ${cooldown(faucet)}` };
    }
    if (!rec) await approveAgent(i, o);
    if (!faucet) {
      faucet = await faucetInfo(i);
      if (!faucet) throw new Error("Aster didn't open an account for this sub-wallet. Try again in a minute.");
    }
    if (!faucet.enabled) throw new Error("Aster's faucet is closed for this account");
    if (!faucet.usdt && !faucet.aster) throw new Error(`Already claimed. ${cooldown(faucet)}`);
    const n = Date.now();
    const signature = await ctx.signTypedData(i, faucetTypedData(faucet.usdt, faucet.aster, n), o, { contract: { address: zeroAddress, name: "Aster's testnet faucet (off-chain, no contract)" } });
    const body = { address: ctx.address(i), nonce: n, signatureChainId: ASTER_SIGNATURE_CHAIN_ID, signature };
    log(i, 'POST', '/bapi/.../faucet/claim', { address: body.address, nonce: String(n), signatureChainId: String(ASTER_SIGNATURE_CHAIN_ID) });
    o.onProgress?.({ step: 'sending' });
    const r = await ctx.json<RawFaucet>(`${ASTER_FAUCET}/claim`, { method: 'POST', body, signal: o.signal });
    if (!r.success) throw new Error(`Aster's faucet said no (${r.code})`);
    return { hashes: [], detail: `Got ${faucet.usdt.toLocaleString('en-US')} test USDT and ${faucet.aster.toLocaleString('en-US')} test ASTER on Aster` };
  }

  async function setLeverage(i: number, symbol: string, leverage: number, opts?: ActionOptions): Promise<ActionResult> {
    if (!Number.isInteger(leverage) || leverage < 1 || leverage > 125) throw new Error('Leverage is a whole number from 1 to 125');
    const o: ActionOptions = {
      ...opts,
      intent: opts?.intent ?? {
        title: `Set ${symbol} leverage to ${leverage}x on Aster`,
        rows: [{ label: 'Market', value: `${symbol} perpetual` }, { label: 'Leverage', value: `${leverage}x` }],
        public: ["Aster sees the change under this sub-wallet's address"],
        feePayer: 'No network fee',
        steps: [{ label: 'Set leverage', kind: 'typed-data', functionName: 'Message' }],
      },
    };
    await signed(i, 'POST', '/fapi/v3/leverage', { symbol, leverage: String(leverage) }, o);
    return { hashes: [], detail: `${symbol} leverage is ${leverage}x` };
  }

  async function placeOrder(i: number, input: AsterOrderInput, opts?: ActionOptions): Promise<ActionResult> {
    const m = await market(input.symbol);
    const { qty, price } = orderQuantity(m, input);
    const limitPrice = input.type === 'limit' ? roundStep(price, m.tickSize) : undefined;
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? orderIntent(m, input, qty, limitPrice ? num(limitPrice) : price, !!input.leverage) };
    if (input.leverage) await signed(i, 'POST', '/fapi/v3/leverage', { symbol: m.symbol, leverage: String(input.leverage) }, o);
    const params: Record<string, string> = {
      symbol: m.symbol,
      side: input.side === 'long' ? 'BUY' : 'SELL',
      type: input.type === 'limit' ? 'LIMIT' : 'MARKET',
      quantity: qty,
      ...(limitPrice ? { price: limitPrice, timeInForce: 'GTC' } : {}),
      ...(input.reduceOnly ? { reduceOnly: 'true' } : {}),
    };
    const r = await signed<{ orderId: number; status: string; newChainData?: { hash?: string } }>(i, 'POST', '/fapi/v3/order', params, o);
    const what = `${input.side === 'long' ? 'Long' : 'Short'} ${qty} ${m.base}`;
    return {
      hashes: [],
      detail: input.reduceOnly ? `Closed ${qty} ${m.base}` : input.type === 'limit' ? `${what} limit order at ${limitPrice} placed` : `${what} opened at market`,
      ids: [String(r.orderId), ...(r.newChainData?.hash ? [r.newChainData.hash] : [])],
    };
  }

  async function closePosition(i: number, symbol: string, opts?: ActionOptions): Promise<ActionResult> {
    const risk = await signed<{ symbol: string; positionAmt: string }[]>(i, 'GET', '/fapi/v3/positionRisk', { symbol });
    const amt = num(risk.find((p) => p.symbol === symbol)?.positionAmt);
    if (!amt) throw new Error(`No ${symbol} position to close`);
    const m = await market(symbol);
    const qty = Math.abs(amt).toFixed(Math.max(0, decimalsOf(m.stepSize)));
    // The opposite side, reduce-only: it can only shrink the position, never flip it.
    const input: AsterOrderInput = { symbol, side: amt > 0 ? 'short' : 'long', type: 'market', quantity: qty, reduceOnly: true };
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? orderIntent(m, input, qty, m.markPrice, false) };
    const r = await signed<{ orderId: number; newChainData?: { hash?: string } }>(i, 'POST', '/fapi/v3/order', { symbol, side: amt > 0 ? 'SELL' : 'BUY', type: 'MARKET', quantity: qty, reduceOnly: 'true' }, o);
    return { hashes: [], detail: `Closed the ${symbol} ${amt > 0 ? 'long' : 'short'} (${qty} ${m.base})`, ids: [String(r.orderId), ...(r.newChainData?.hash ? [r.newChainData.hash] : [])] };
  }

  async function cancelOrder(i: number, symbol: string, orderId: string, opts?: ActionOptions): Promise<ActionResult> {
    const o: ActionOptions = {
      ...opts,
      intent: opts?.intent ?? {
        title: `Cancel ${symbol} order ${orderId} on Aster`,
        rows: [{ label: 'Market', value: `${symbol} perpetual` }, { label: 'Order', value: orderId }],
        public: ["Aster sees the cancel under this sub-wallet's address"],
        feePayer: 'No network fee',
        steps: [{ label: 'Cancel order', kind: 'typed-data', functionName: 'Message' }],
      },
    };
    await signed(i, 'DELETE', '/fapi/v3/order', { symbol, orderId }, o);
    return { hashes: [], detail: `Cancelled order ${orderId}`, ids: [orderId] };
  }

  return {
    meta: ASTER_META,
    async state(i) {
      return stateOf(i, await account(i));
    },
    actions: {
      markets,
      account,
      approveAgent,
      claimMargin,
      setLeverage,
      placeOrder,
      closePosition,
      cancelOrder,
      async seen(i) {
        const address = ctx.address(i);
        const agent = ctx.agent(i).address;
        return { address, agent, ...seenLines(address, agent), requests: [...(logs.get(address) ?? [])] };
      },
    },
  };
}
