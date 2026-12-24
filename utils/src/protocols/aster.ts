import { erc20Abi, formatUnits, parseAbi, parseUnits, zeroAddress, type LocalAccount, type TypedDataDefinition } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import type { ActionOptions, Address, PlannedSignature, SignIntent } from '../api.ts';
import type { Draft } from '../confirm.ts';
import { addr, approvalIfShort, approveStep, balancesAt, sendAll } from './shared.ts';
import { MAIN_ACCOUNT, ProtocolHttpError, type ActionResult, type AppRoute, type ProtocolAdapter, type ProtocolContext, type ProtocolMeta, type ProtocolPosition, type ProtocolState, type SubWalletCall } from './types.ts';

/**
 * Aster, on Aster's testnet, from a sub-wallet: perpetual futures, spot, and moving funds between Aster and the
 * sub-wallet on BNB testnet. API calls name their route (AppRoute, types.ts): market data (exchange info, mark prices,
 * tickers) the panel browses goes on the public route (direct in Balanced); every signed request, the faucet, the IP
 * echo, Aster's clock (read only to sign) and the market reads inside an action on the account route (Nym in Balanced
 * and Maximum). Deposits are sub-wallet transactions.
 *
 * - The sub-wallet signs once to approve a local trading key (its "agent", ctx.agent): perps and spot, no
 *   withdrawals. That first signature is also what creates the sub-wallet's Aster account.
 * - The sub-wallet signs a faucet claim for Aster's free test margin (1,000 USDT and 1,000 ASTER, once an hour).
 * - The trading key signs every order, cancel, setting and read (EIP-712 Message{msg: querystring}, domain
 *   AsterSignTransaction, chain 714 on testnet). Writes ask the confirmation sheet first; reads move nothing and
 *   don't ask.
 * - Withdrawals: Aster only lets an API key withdraw from one fixed IP. So a withdrawal approves a throwaway key
 *   locked to the mixnet exit's IP, sends the sub-wallet's signed withdrawal through it, and revokes it: one sheet.
 * - Deposits: the sub-wallet sends Aster's test tokens or tBNB to Aster's vault on BNB testnet.
 *
 * Every account request names exactly one sub-wallet and goes out on its own; a public one names none.
 */

export const ASTER_API = 'https://fapi.asterdex-testnet.com';
export const ASTER_SPOT_API = 'https://sapi.asterdex-testnet.com';
/** Aster Chain's account API (account privacy). */
export const ASTER_CHAIN_API = 'https://chainapi.asterdex-testnet.com';
export const ASTER_BAPI = 'https://www.asterdex-testnet.com/bapi/futures/v1/public/future';
export const ASTER_FAUCET = `${ASTER_BAPI}/faucet`;
/** The echo service that tells the withdrawal which IP Aster will see (the mixnet exit's, never the user's). */
export const ASTER_IP_ECHO = 'https://api.ipify.org?format=json';
/** The EIP-712 chain id of agent-signed requests on Aster's testnet (1666 on mainnet). */
export const ASTER_AGENT_CHAIN_ID = 714;
/** The chain the sub-wallet signs management requests on (its own chain: BNB testnet). */
export const ASTER_SIGNATURE_CHAIN_ID = 97;
/** Aster's deposit vault on BNB testnet (an ERC-1967 proxy; not paused). */
export const ASTER_VAULT: Address = '0x62904590b575ea1C3F4aC411EB6A5A3140d6956e';
/** The name Aster's withdrawal signature uses for BNB testnet (found by a live withdrawal; undocumented). */
export const ASTER_WITHDRAW_CHAIN = 'BSC testnet';
/** The perps markets the panel offers (testnet also lists test junk and settling markets). */
export const ASTER_SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'ASTERUSDT'] as const;
/** The spot markets the panel offers (testnet spot also lists event and up-down markets). */
export const ASTER_SPOT_SYMBOLS = ['ASTERUSDT', 'BTCUSDT', 'ETHUSDT'] as const;
/** A market order may not move the price more than this (from the order book), like the swap's limit. */
export const ASTER_MAX_IMPACT = 0.03;
/** How long an approved trading key stays valid. */
const AGENT_DAYS = 180;
const AGENT_NAME = 'snap';
/** The withdrawal key's expiry (Aster refuses short ones); it is revoked right after the withdrawal anyway. */
const WITHDRAW_KEY_DAYS = 30;
/** How long to let Aster learn a new key before the first request it signs. */
export let PRIVACY_WAIT_MS = 3000;
/** For tests: no wait. */
export const setAsterWait = (ms: number) => {
  PRIVACY_WAIT_MS = ms;
};

export const asterVaultAbi = parseAbi(['function deposit(address currency, uint256 amount, uint256 broker)', 'function depositNative(uint256 broker) payable']);

/** Aster's deposit assets on BNB testnet (from its deposit-assets endpoint). All 18 decimals; only Aster can mint them. */
export interface AsterChainToken {
  asset: string;
  /** Undefined for native tBNB. */
  address?: Address;
  decimals: number;
}
export const ASTER_CHAIN_TOKENS: readonly AsterChainToken[] = [
  { asset: 'USDT', address: addr('0x7037bf0500e9f5e277c6562ff593f0f9ab432bf7'), decimals: 18 },
  { asset: 'USDF', address: addr('0x28b289AAE276347cb9D32B3e444DBe352166Bc04'), decimals: 18 },
  { asset: 'ASTER', address: addr('0xb6c2c7773f08690ac16971b84f003a92f6dcb705'), decimals: 18 },
  { asset: 'BNB', decimals: 18 },
];

export type AsterSide = 'long' | 'short';
export type AsterOrderType = 'market' | 'limit' | 'stop-market' | 'stop-limit' | 'take-profit-market' | 'take-profit-limit' | 'trailing-stop';
/** GTC rests until filled or cancelled, IOC fills what it can now, GTX is post-only, HIDDEN stays off the public book. */
export type AsterTimeInForce = 'GTC' | 'IOC' | 'GTX' | 'HIDDEN';
export type AsterMarginType = 'cross' | 'isolated';
export type AsterPositionSide = 'BOTH' | 'LONG' | 'SHORT';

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
  /** BOTH in one-way mode; LONG or SHORT in hedge mode. */
  positionSide: AsterPositionSide;
  /** In the base asset, always positive. */
  size: number;
  entryPrice: number;
  markPrice: number;
  liquidationPrice: number | null;
  leverage: number;
  pnl: number;
  notional: number;
  marginType: AsterMarginType;
  /** Margin set aside for an isolated position (0 when cross). */
  isolatedMargin: number;
}

export interface AsterOrder {
  orderId: string;
  symbol: string;
  side: AsterSide;
  /** Aster's type: LIMIT, MARKET, STOP, STOP_MARKET, TAKE_PROFIT, TAKE_PROFIT_MARKET, TRAILING_STOP_MARKET. */
  type: string;
  price: number;
  quantity: number;
  filled: number;
  reduceOnly: boolean;
  status: string;
  time: number;
  /** Trigger price of a stop or take-profit (0 when none). */
  stopPrice?: number;
  timeInForce?: string;
  /** Closes the whole position when it triggers. */
  closePosition?: boolean;
  positionSide?: AsterPositionSide;
  /** Trailing stop: callback rate in percent, and its activation price. */
  callbackRate?: number;
  activationPrice?: number;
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

/** The perps account as a whole (multi-assets: every margin asset counted at its USD value). */
export interface AsterSummary {
  /** Wallet balance plus unrealized profit and loss. */
  equity: number;
  walletBalance: number;
  unrealizedPnl: number;
  /** Free for new orders and transfers out. */
  available: number;
  initialMargin: number;
  maintMargin: number;
  /** Maintenance margin over equity: liquidation at 100%. */
  marginRatio: number;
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
  /** Equity, margin and margin ratio; null until the account holds something. */
  summary?: AsterSummary | null;
  /** Hedge mode: a long and a short can be open on the same market. */
  hedgeMode?: boolean;
  /** Multi-assets mode: USDT, ASTER and the other margin assets all count as margin (isolated margin is off). */
  multiAssets?: boolean | null;
  /** Each offered market's leverage and margin type. */
  symbols?: Record<string, { leverage: number; marginType: AsterMarginType }>;
  at: number;
}

export interface AsterOrderInput {
  symbol: string;
  side: AsterSide;
  type: AsterOrderType;
  /** Size in the base asset; or give `usd` (order value) and the size follows from the price. */
  quantity?: string;
  usd?: number;
  /** Limit price (limit, stop-limit, take-profit-limit). */
  price?: string;
  /** Trigger price (stop and take-profit types). */
  stopPrice?: string;
  /** Trailing stop: how far behind the best price it follows, in percent (0.1 to 5). */
  callbackRate?: number;
  /** Trailing stop: the price at which it starts following (default: now). */
  activationPrice?: string;
  /** Limit types only; default GTC. */
  timeInForce?: AsterTimeInForce;
  /** What a trigger watches: the mark price (default, harder to wick) or the last traded price. */
  trigger?: 'mark' | 'last';
  /** Stop-market or take-profit-market: close the whole position when it triggers (no size). */
  closePosition?: boolean;
  /** Sets the market's leverage first when given. */
  leverage?: number;
  reduceOnly?: boolean;
  /** Attached exits for a new position: a take-profit and a stop-loss that close the whole position at market. */
  takeProfit?: string;
  stopLoss?: string;
}

export interface AsterSpotMarket {
  symbol: string;
  base: string;
  price: number;
  bid: number;
  ask: number;
  change24h: number;
  minQty: number;
  stepSize: string;
  tickSize: string;
  minNotional: number;
}

export interface AsterSpotOrderInput {
  symbol: string;
  side: 'buy' | 'sell';
  type: 'market' | 'limit' | 'stop-market' | 'stop-limit' | 'take-profit-market' | 'take-profit-limit';
  /** Base amount; or, for a market buy, `quote` (USDT to spend). */
  quantity?: string;
  quote?: string;
  price?: string;
  stopPrice?: string;
  timeInForce?: AsterTimeInForce;
}

export interface AsterSpotAccount {
  /** The trading key may trade spot (keys approved before spot was added need one more signature). */
  enabled: boolean;
  balances: { asset: string; free: number; locked: number }[];
  orders: AsterOrder[];
  at: number;
}

export interface AsterAgentInfo {
  address: Address;
  name: string;
  expired: number;
  canSpotTrade: boolean;
  canPerpTrade: boolean;
  canWithdraw: boolean;
  /** This device's key for this sub-wallet. */
  ours: boolean;
}

export interface AsterSettings {
  hedgeMode: boolean;
  multiAssets: boolean;
  /** Aster Chain account privacy: PRIVATE hides balances and positions from Aster Chain's public explorer. */
  privacy: 'PUBLIC' | 'PRIVATE' | null;
  agents: AsterAgentInfo[];
  spotEnabled: boolean;
  fees: { maker: number; taker: number } | null;
}

export type AsterHistoryKind = 'orders' | 'trades' | 'funding' | 'income' | 'transfers' | 'liquidations' | 'margin' | 'spot-orders' | 'spot-trades';

export interface AsterHistoryRow {
  id: string;
  time: number;
  /** e.g. "ETHUSDT buy 0.013 at 1,464.7". */
  label: string;
  /** e.g. "Filled", "Funding fee", "Withdrawal to BNB testnet". */
  detail: string;
  amount?: number;
  asset?: string;
  /** An on-chain hash (BNB testnet deposits and withdrawals; Aster Chain order records). */
  hash?: string;
  /** The chain `hash` is on, when Aster says (deposits and withdrawals): only BNB testnet's get a BscScan link. */
  chainId?: number;
}

export interface AsterChainBalance extends AsterChainToken {
  amount: bigint;
}

export interface AsterWithdrawInfo {
  assets: { asset: string; max: number; fee: number }[];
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
  /** The offered markets with mark price and funding (market-wide, names no address: the public route). */
  markets(): Promise<AsterMarket[]>;
  /** The sub-wallet's Aster account: trading key, faucet, margin, positions and open orders. */
  account(subWallet: number): Promise<AsterAccount>;
  /** Position mode, multi-assets mode, account privacy, approved keys and fees. */
  settings(subWallet: number): Promise<AsterSettings>;
  /** The sub-wallet's fee rates and the market's highest leverage. */
  fees(subWallet: number, symbol: string): Promise<{ maker: number; taker: number; maxLeverage: number }>;
  /** The sub-wallet approves its trading key (perps and spot, no withdrawals). Creates the Aster account. */
  approveAgent(subWallet: number, opts?: ActionOptions): Promise<ActionResult>;
  /** Claims Aster's free test margin (approving the trading key first when needed). */
  claimMargin(subWallet: number, opts?: ActionOptions): Promise<ActionResult>;
  setLeverage(subWallet: number, symbol: string, leverage: number, opts?: ActionOptions): Promise<ActionResult>;
  setMarginType(subWallet: number, symbol: string, type: AsterMarginType, opts?: ActionOptions): Promise<ActionResult>;
  /** Adds margin to, or takes it from, an isolated position. `side` picks the hedge-mode leg. */
  adjustMargin(subWallet: number, symbol: string, amount: string, direction: 'add' | 'remove', side?: AsterSide, opts?: ActionOptions): Promise<ActionResult>;
  /** Hedge mode (a long and a short per market) or one-way. Needs no open positions or orders. */
  setPositionMode(subWallet: number, hedge: boolean, opts?: ActionOptions): Promise<ActionResult>;
  /** Multi-assets mode: every margin asset counts (needed off for isolated margin). */
  setMultiAssets(subWallet: number, on: boolean, opts?: ActionOptions): Promise<ActionResult>;
  /** Aster Chain account privacy: hide balances and positions from its public explorer. */
  setPrivacy(subWallet: number, hidden: boolean, opts?: ActionOptions): Promise<ActionResult>;
  placeOrder(subWallet: number, order: AsterOrderInput, opts?: ActionOptions): Promise<ActionResult>;
  /** Changes a resting limit order's price and size (it moves to the back of the queue). */
  modifyOrder(subWallet: number, symbol: string, orderId: string, change: { price: string; quantity: string }, opts?: ActionOptions): Promise<ActionResult>;
  /** Closes the whole position at market. `symbol` may be a position id ("ETHUSDT:long") to pick a hedge-mode leg. */
  closePosition(subWallet: number, symbol: string, opts?: ActionOptions): Promise<ActionResult>;
  cancelOrder(subWallet: number, symbol: string, orderId: string, opts?: ActionOptions): Promise<ActionResult>;
  /** Cancels every open order on one market. */
  cancelAll(subWallet: number, symbol: string, opts?: ActionOptions): Promise<ActionResult>;
  /** Moves an asset between the perps and spot accounts at Aster (off-chain). */
  transfer(subWallet: number, asset: string, amount: string, to: 'spot' | 'perp', opts?: ActionOptions): Promise<ActionResult>;
  /** Spot markets with 24 h tickers (market-wide, names no address: the public route). */
  spotMarkets(): Promise<AsterSpotMarket[]>;
  spotAccount(subWallet: number): Promise<AsterSpotAccount>;
  /** Lets a trading key approved before spot was added trade spot too. */
  enableSpot(subWallet: number, opts?: ActionOptions): Promise<ActionResult>;
  spotOrder(subWallet: number, order: AsterSpotOrderInput, opts?: ActionOptions): Promise<ActionResult>;
  spotCancel(subWallet: number, symbol: string, orderId: string, opts?: ActionOptions): Promise<ActionResult>;
  /** Order, trade, funding, income, transfer, liquidation and margin history (newest first). */
  history(subWallet: number, kind: AsterHistoryKind, symbol?: string): Promise<AsterHistoryRow[]>;
  /** Aster's deposit assets held by the sub-wallet on BNB testnet. */
  chainBalances(subWallet: number): Promise<AsterChainBalance[]>;
  /** Sends Aster test tokens or tBNB from the sub-wallet to Aster's vault on BNB testnet. */
  deposit(subWallet: number, asset: string, amount: string, opts?: ActionOptions): Promise<ActionResult>;
  /** What can be withdrawn to BNB testnet, and the fee. */
  withdrawInfo(subWallet: number): Promise<AsterWithdrawInfo>;
  /** Withdraws to this same sub-wallet on BNB testnet (a throwaway key locked to the mixnet exit, revoked after). */
  withdraw(subWallet: number, asset: string, amount: string, opts?: ActionOptions): Promise<ActionResult>;
  /** Revokes a trading key (this device's by default): it can no longer trade or read. */
  revokeAgent(subWallet: number, agent?: Address, opts?: ActionOptions): Promise<ActionResult>;
  /** What Aster sees of this sub-wallet. */
  seen(subWallet: number): Promise<AsterSeen>;
  /** For the ticket, no request: the order checked and built as placeOrder would (throws a plain message). */
  checkOrder(market: AsterMarket, order: AsterOrderInput, hedge?: boolean): AsterOrderPlan;
  checkSpotOrder(market: AsterSpotMarket, order: AsterSpotOrderInput): { params: Record<string, string>; qty: number; price: number; notional: number };
}

export const ASTER_META: ProtocolMeta = {
  id: 'aster',
  name: 'Aster',
  category: 'perps',
  tab: 'Trade',
  network: 'BNB testnet',
  summary: "Trade perpetual futures and spot on Aster's testnet from this account",
  notes: [
    "Margin is Aster's free test USDT and ASTER from its faucet, not your USDC. It has no value; Aster does not accept SNAP!'s test USDC.",
    'Testnet prices are not real market prices.',
    'Smallest order: 5 USDT of value. Limit prices must sit within about 2% of the mark price.',
    'Trading needs no gas: the account and its trading key only sign. Deposits to Aster are BNB testnet transactions.',
  ],
  mainNotes: [
    "Margin is Aster's free test USDT and ASTER from its faucet, not your USDC. It has no value; Aster does not accept SNAP!'s test USDC.",
    'Testnet prices are not real market prices.',
    'Smallest order: 5 USDT of value. Limit prices must sit within about 2% of the mark price.',
    'Aster sees your main address as one trader, in public. Trading needs no gas: your main address and its trading key only sign. Deposits to Aster are public BNB testnet transactions.',
  ],
  contracts: [
    { address: ASTER_VAULT, name: "Aster's vault (deposits)", abi: asterVaultAbi },
    ...ASTER_CHAIN_TOKENS.filter((t) => t.address).map((t) => ({ address: t.address!, name: `Aster test ${t.asset}`, abi: erc20Abi })),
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
const pctText = (f: number) => `${Math.round(f * 1000) / 10}%`;
const baseOf = (symbol: string) => symbol.replace(/USDT$/, '');
/** Trims "1.2300" to "1.23" (Aster's withdrawal signature compares amounts as text). */
const plainAmount = (s: string) => (s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s);

/** The size in the base asset for an order, rounded down to the market's step, checked against its minimums. */
export function orderQuantity(m: AsterMarket, o: Pick<AsterOrderInput, 'quantity' | 'usd' | 'price' | 'type' | 'reduceOnly'>): { qty: string; price: number; notional: number } {
  const price = o.type !== 'market' && o.price ? num(o.price) : m.markPrice;
  if (!(price > 0)) throw new Error('Enter a price');
  const raw = o.quantity !== undefined ? num(o.quantity) : num(o.usd) / price;
  const qty = floorStep(raw, m.stepSize);
  const notional = num(qty) * price;
  if (!(num(qty) > 0) || num(qty) < m.minQty) throw new Error(`The smallest ${m.base} order is ${m.minQty} ${m.base}`);
  // Reduce-only orders may be smaller: a position must always be closable.
  if (!o.reduceOnly && notional < m.minNotional) throw new Error(`Aster's smallest order is ${m.minNotional} USDT of value`);
  return { qty, price, notional };
}

const ASTER_TYPE: Record<AsterOrderType, string> = {
  market: 'MARKET',
  limit: 'LIMIT',
  'stop-market': 'STOP_MARKET',
  'stop-limit': 'STOP',
  'take-profit-market': 'TAKE_PROFIT_MARKET',
  'take-profit-limit': 'TAKE_PROFIT',
  'trailing-stop': 'TRAILING_STOP_MARKET',
};
const hasLimitPrice = (t: string) => t === 'limit' || t === 'stop-limit' || t === 'take-profit-limit';
const hasTrigger = (t: string) => t.startsWith('stop') || t.startsWith('take-profit');
export const TIF_TEXT: Record<AsterTimeInForce, string> = {
  GTC: 'Until cancelled',
  IOC: 'Fill now or cancel the rest',
  GTX: 'Post-only: cancelled if it would fill at once',
  HIDDEN: "Hidden: not shown in Aster's public order book",
};

/** An order ready to sign: the entry's parameters, its attached exits, and what the sheet shows. */
export interface AsterOrderPlan {
  params: Record<string, string>;
  /** Take-profit and stop-loss orders that close the whole position (placed right after the entry). */
  exits: { label: string; params: Record<string, string> }[];
  /** Empty for a close-all trigger. */
  qty: string;
  /** The price the order is sized and shown at: limit, trigger, activation or mark. */
  price: number;
  notional: number;
  closeAll: boolean;
}

/**
 * Checks an order against the market and builds Aster's parameters: trigger direction (a stop or take-profit that
 * would fire at once is refused here), the limit band, the trailing range, sizes and minimums, attached exits on
 * the right sides of the entry. In hedge mode it names the position side and leaves reduce-only out.
 */
export function buildOrder(m: AsterMarket, o: AsterOrderInput, hedge = false): AsterOrderPlan {
  const buy = o.side === 'long';
  const t = o.type;
  let stop: string | undefined;
  if (hasTrigger(t)) {
    const s = num(o.stopPrice);
    if (!(s > 0)) throw new Error('Enter a trigger price');
    stop = roundStep(s, m.tickSize);
    // A stop buy fires when the price rises to it, a take-profit buy when it falls to it (and the reverse to sell).
    const above = t.startsWith('stop') === buy;
    if (above && num(stop) <= m.markPrice) throw new Error(`For this order the trigger must be above the mark price (${priceText(m.markPrice)}), or it would fire at once`);
    if (!above && num(stop) >= m.markPrice) throw new Error(`For this order the trigger must be below the mark price (${priceText(m.markPrice)}), or it would fire at once`);
  }
  let limit: string | undefined;
  if (hasLimitPrice(t)) {
    const p = num(o.price);
    if (!(p > 0)) throw new Error('Enter a limit price');
    limit = roundStep(p, m.tickSize);
    const ref = t === 'limit' ? m.markPrice : num(stop);
    if (Math.abs(num(limit) / ref - 1) > m.priceBand) throw new Error(`The limit price must be within ${pctText(m.priceBand)} of ${t === 'limit' ? 'the mark price' : 'the trigger price'}`);
  }
  let activation: string | undefined;
  if (t === 'trailing-stop') {
    const r = o.callbackRate ?? 0;
    if (!(r >= 0.1 && r <= 5)) throw new Error('The trailing distance is 0.1% to 5%');
    if (o.activationPrice) {
      activation = roundStep(num(o.activationPrice), m.tickSize);
      // It starts following once the price passes the activation price: below now to buy, above now to sell.
      if (buy && num(activation) >= m.markPrice) throw new Error('To buy, the activation price must be below the mark price');
      if (!buy && num(activation) <= m.markPrice) throw new Error('To sell, the activation price must be above the mark price');
    }
  }
  const closeAll = !!o.closePosition && (t === 'stop-market' || t === 'take-profit-market');
  if (closeAll && o.reduceOnly) throw new Error('A close-all order is already reduce-only');
  const price = limit ? num(limit) : stop ? num(stop) : activation ? num(activation) : m.markPrice;
  let qty = '';
  let notional = 0;
  if (!closeAll) {
    const q = orderQuantity(m, { quantity: o.quantity, usd: o.usd, price: String(price), type: 'limit', reduceOnly: o.reduceOnly });
    qty = q.qty;
    notional = q.notional;
  }
  const reducing = !!o.reduceOnly || closeAll;
  // Hedge mode: a buy opens a long or closes a short; the position side says which.
  const positionSide = hedge ? (reducing ? (buy ? 'SHORT' : 'LONG') : buy ? 'LONG' : 'SHORT') : undefined;
  const params: Record<string, string> = { symbol: m.symbol, side: buy ? 'BUY' : 'SELL', type: ASTER_TYPE[t] };
  if (positionSide) params.positionSide = positionSide;
  if (qty) params.quantity = qty;
  if (limit) {
    params.price = limit;
    const tif = o.timeInForce ?? 'GTC';
    if (t !== 'limit' && (tif === 'GTX' || tif === 'HIDDEN')) throw new Error('Post-only and hidden apply to plain limit orders');
    params.timeInForce = tif;
  } else if (o.timeInForce && o.timeInForce !== 'GTC') {
    throw new Error('Only limit orders take a time-in-force');
  }
  if (stop) params.stopPrice = stop;
  if (t === 'trailing-stop') {
    params.callbackRate = String(o.callbackRate);
    if (activation) params.activationPrice = activation;
  }
  if (stop || t === 'trailing-stop') params.workingType = o.trigger === 'last' ? 'CONTRACT_PRICE' : 'MARK_PRICE';
  if (closeAll) params.closePosition = 'true';
  else if (o.reduceOnly && !hedge) params.reduceOnly = 'true';

  const exits: AsterOrderPlan['exits'] = [];
  if (o.takeProfit || o.stopLoss) {
    if (reducing) throw new Error('Take-profit and stop-loss attach to orders that open a position');
    const exit = (kind: 'TAKE_PROFIT_MARKET' | 'STOP_MARKET', at: string) => {
      const p = roundStep(num(at), m.tickSize);
      if (!(num(p) > 0)) throw new Error('Enter a price');
      const tp = kind === 'TAKE_PROFIT_MARKET';
      // A long's take-profit sits above the entry and its stop-loss below (the reverse for a short).
      if (tp === buy ? num(p) <= price : num(p) >= price) {
        throw new Error(`The ${tp ? 'take-profit' : 'stop-loss'} must be ${tp === buy ? 'above' : 'below'} the entry price (${priceText(price)})`);
      }
      const ps: Record<string, string> = { symbol: m.symbol, side: buy ? 'SELL' : 'BUY', type: kind };
      if (hedge) ps.positionSide = buy ? 'LONG' : 'SHORT';
      Object.assign(ps, { stopPrice: p, closePosition: 'true', workingType: 'MARK_PRICE' });
      exits.push({ label: tp ? `Take profit at ${priceText(num(p))}` : `Stop loss at ${priceText(num(p))}`, params: ps });
    };
    if (o.takeProfit) exit('TAKE_PROFIT_MARKET', o.takeProfit);
    if (o.stopLoss) exit('STOP_MARKET', o.stopLoss);
  }
  return { params, exits, qty, price, notional, closeAll };
}

/**
 * How far a market order of `qty` would move the price, walking the book's levels ([price, size], best first):
 * the average fill against the best price. Infinity when the book can't fill it.
 */
export function impactOf(levels: [string, string][], qty: number): number {
  if (!levels.length || !(qty > 0)) return levels.length ? 0 : Infinity;
  const best = num(levels[0]![0]);
  let left = qty;
  let cost = 0;
  for (const [p, s] of levels) {
    const take = Math.min(left, num(s));
    cost += take * num(p);
    left -= take;
    if (left <= 1e-12) break;
  }
  if (left > 1e-12) return Infinity;
  return Math.abs(cost / qty / best - 1);
}

const typeWords: Record<AsterOrderType, string> = {
  market: 'Market',
  limit: 'Limit',
  'stop-market': 'Stop market',
  'stop-limit': 'Stop limit',
  'take-profit-market': 'Take-profit market',
  'take-profit-limit': 'Take-profit limit',
  'trailing-stop': 'Trailing stop',
};

/** The sheet for one order (with its leverage change and attached exits, all on the same sheet). */
export function orderIntent(m: AsterMarket, o: AsterOrderInput, qty: string, price: number, leverageStep: boolean, exits: { label: string }[] = []): SignIntent {
  const value = num(qty) * price;
  const what = `${o.side === 'long' ? 'Long' : 'Short'} ${qty} ${m.base}`;
  const steps: PlannedSignature[] = [];
  if (leverageStep) steps.push({ label: `Set leverage to ${o.leverage}x`, kind: 'typed-data', functionName: 'Message' });
  steps.push({ label: o.reduceOnly ? 'Close' : 'Place order', kind: 'typed-data', functionName: 'Message' });
  for (const e of exits) steps.push({ label: e.label, kind: 'typed-data', functionName: 'Message' });
  const t = o.type;
  const closing = o.side === 'long' ? 'short' : 'long';
  const closeAll = !!o.closePosition && (t === 'stop-market' || t === 'take-profit-market');
  const title = closeAll
    ? `Close the ${m.base} ${closing} at market if the price reaches ${priceText(price)}`
    : o.reduceOnly && t === 'market'
      ? `Close ${qty} ${m.base} ${closing} at market`
      : t === 'market'
        ? `${what} on Aster at market`
        : t === 'limit'
          ? `${what} on Aster at ${priceText(price)}`
          : t === 'trailing-stop'
            ? `${what} on Aster with a ${o.callbackRate}% trailing stop`
            : `${what} on Aster if the price reaches ${priceText(num(o.stopPrice))}`;
  const tif = o.timeInForce && hasLimitPrice(t) ? o.timeInForce : undefined;
  return {
    title,
    rows: [
      { label: 'Market', value: `${m.symbol} perpetual` },
      { label: 'Side', value: o.side === 'long' ? 'Long (buy)' : 'Short (sell)' },
      ...(t !== 'market' && t !== 'limit' ? [{ label: 'Type', value: typeWords[t] }] : []),
      ...(closeAll ? [{ label: 'Size', value: 'The whole position, when it triggers' }] : [{ label: 'Size', value: `${qty} ${m.base} ≈ ${usdText(value)}` }]),
      ...(hasTrigger(t) ? [{ label: 'Trigger', value: `${priceText(num(o.stopPrice))} (${o.trigger === 'last' ? 'last price' : 'mark price'})` }] : []),
      ...(t === 'trailing-stop'
        ? [{ label: 'Trailing', value: `${o.callbackRate}% behind the best price${o.activationPrice ? `, from ${priceText(num(o.activationPrice))}` : ''}` }]
        : []),
      {
        label: 'Price',
        value: hasLimitPrice(t) ? `Limit ${priceText(num(o.price))}` : t === 'market' ? `Market, about ${priceText(price)}` : 'Market, when it triggers',
      },
      ...(tif && tif !== 'GTC' ? [{ label: 'Time in force', value: TIF_TEXT[tif] }] : []),
      ...(o.leverage ? [{ label: 'Leverage', value: `${o.leverage}x, margin ≈ ${usdText(value / o.leverage)}` }] : []),
      ...(o.reduceOnly ? [{ label: 'Reduce only', value: 'Yes: it can only shrink the position' }] : []),
      ...exits.map((e) => ({ label: e.label.startsWith('Take') ? 'Take profit' : 'Stop loss', value: `${e.label.replace(/^(Take profit|Stop loss) at /, '')}, closes the whole position at market` })),
    ],
    private: ["Any link to you: the account trades with test margin from Aster's faucet, and the request names only this account"],
    public: [
      tif === 'HIDDEN'
        ? "Aster sees the order under this account's address; it stays off the public order book"
        : "Aster sees the order under this account's address and records it on Aster Chain, its own ledger",
    ],
    feePayer: 'No network fee. Aster takes its trading fee from the test margin',
    steps,
  };
}

/** The sheet for a simple agent-signed change (leverage, margin type, modes, cancel, transfer). */
export function changeIntent(title: string, rows: { label: string; value: string }[], label: string, extra: Partial<SignIntent> = {}): SignIntent {
  return {
    title,
    rows,
    public: ["Aster sees the change under this account's address"],
    feePayer: 'No network fee: the trading key signs, nothing goes on BNB Chain',
    steps: [{ label, kind: 'typed-data', functionName: 'Message' }],
    ...extra,
  };
}

/** The sheet's Draft for an agent-signed request: the parsed request, not the raw querystring. */
function agentDraft(path: string, params: Record<string, string>, agent: Address, note?: string): Draft {
  return {
    kind: 'typed-data',
    functionName: 'Message',
    contract: { address: zeroAddress, name: `Aster API ${path} (off-chain, no contract)` },
    args: [{ name: 'for', value: 'AsterSignTransaction' }, ...Object.entries(params).map(([name, value]) => ({ name, value }))],
    notes: [note ?? `Signed by this account's Aster trading key ${agent}, which holds no funds and cannot withdraw.`],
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

/**
 * The sub-wallet's withdrawal signature (Aster's "Action"). On testnet Aster still wants "aster chain": "Mainnet" (as
 * its own front end sends) and "BSC testnet" as the destination chain: both found by a live withdrawal.
 */
export function withdrawTypedData(destination: Address, asset: string, amount: string, fee: string, nonce: bigint): TypedDataDefinition {
  return {
    domain: zeroDomain('Aster', ASTER_SIGNATURE_CHAIN_ID),
    types: {
      Action: [
        { name: 'type', type: 'string' },
        { name: 'destination', type: 'address' },
        { name: 'destination Chain', type: 'string' },
        { name: 'token', type: 'string' },
        { name: 'amount', type: 'string' },
        { name: 'fee', type: 'string' },
        { name: 'nonce', type: 'uint256' },
        { name: 'aster chain', type: 'string' },
      ],
    },
    primaryType: 'Action',
    message: { type: 'Withdraw', destination, 'destination Chain': ASTER_WITHDRAW_CHAIN, token: asset, amount, fee, nonce, 'aster chain': 'Mainnet' },
  } as TypedDataDefinition;
}

export const agentTypedData = (msg: string): TypedDataDefinition =>
  ({ domain: zeroDomain('AsterSignTransaction', ASTER_AGENT_CHAIN_ID), types: { Message: [{ name: 'msg', type: 'string' }] }, primaryType: 'Message', message: { msg } }) as TypedDataDefinition;

/** The parameters of a trading-key approval: perps and spot, never withdrawals, no IP lock. */
export const agentParams = (agent: Address, user: Address, nonce: string, expired: number): [string, string | boolean][] => [
  ['agentName', AGENT_NAME],
  ['agentAddress', agent],
  ['ipWhitelist', ''],
  ['expired', String(expired)],
  ['canSpotTrade', true],
  ['canPerpTrade', true],
  ['canWithdraw', false],
  ['asterChain', 'Testnet'],
  ['user', user],
  ['nonce', nonce],
];

const privacyStep: PlannedSignature = { label: 'Turn on account privacy', kind: 'typed-data', functionName: 'Message', optional: true, repeat: 2 };

export const claimIntent = (approve: boolean, usdt = 1000, aster = 1000): SignIntent => ({
  title: `Get free test margin on Aster`,
  rows: [
    { label: 'Amount', value: `${usdt.toLocaleString('en-US')} test USDT and ${aster.toLocaleString('en-US')} test ASTER` },
    { label: 'From', value: "Aster's testnet faucet (once an hour)" },
    ...(approve
      ? [
          { label: 'First', value: 'Approve a trading key for this account: perps and spot, no withdrawals' },
          { label: 'Privacy', value: "Turn on Aster Chain account privacy: balances and positions off its public explorer" },
        ]
      : []),
  ],
  private: ["Any link to you: the margin comes from Aster's faucet, not from your wallet, and nothing goes on BNB Chain"],
  public: ["Aster sees this account's address and credits the test margin to its Aster account"],
  feePayer: 'No network fee: these are signatures, not transactions',
  steps: [
    ...(approve ? [{ label: 'Approve trading key', kind: 'typed-data' as const, functionName: 'ApproveAgent', optional: true, repeat: 2 }, privacyStep] : []),
    { label: 'Claim test margin', kind: 'typed-data', functionName: 'ClaimTestnetToken', repeat: 2 },
  ],
});

export const agentIntent = (agent: Address): SignIntent => ({
  title: 'Approve a trading key on Aster',
  rows: [
    { label: 'Trading key', value: agent },
    { label: 'Can', value: 'Place and cancel perpetual and spot orders, change settings, move funds between perps and spot' },
    { label: 'Cannot', value: 'Withdraw' },
    { label: 'Valid for', value: `${AGENT_DAYS} days` },
    { label: 'Privacy', value: 'Also turns on Aster Chain account privacy' },
  ],
  private: ['Any link to you: the key is derived on this device for this account only'],
  public: ["Aster sees this account's address and its trading key, and opens an Aster account for it"],
  feePayer: 'No network fee: this is a signature, not a transaction',
  steps: [{ label: 'Approve trading key', kind: 'typed-data', functionName: 'ApproveAgent', repeat: 2 }, privacyStep],
});

export function withdrawIntent(asset: string, amount: string, fee: number, to: Address): SignIntent {
  const get = Math.max(0, num(amount) - fee);
  return {
    title: `Withdraw ${amount} ${asset} from Aster to this account`,
    rows: [
      { label: 'Amount', value: `${amount} test ${asset}` },
      { label: 'Fee', value: `${fee} ${asset} (Aster's)` },
      { label: 'You receive', value: `≈ ${get.toLocaleString('en-US', { maximumFractionDigits: 6 })} ${asset} on BNB testnet` },
      { label: 'To', value: `${to} (this account only)` },
      { label: 'How', value: "Aster only lets a withdrawal key work from one IP: a throwaway key locked to the mixnet exit's IP sends it, then is revoked" },
    ],
    private: ["Your IP: Aster sees the mixnet exit's IP, which other Nym users share", 'Your main account and other accounts'],
    public: [`Aster's transfer of ${asset} to this account on BNB testnet`, 'The withdrawal on Aster Chain'],
    feePayer: `No BNB: Aster takes ${fee} ${asset} from the amount`,
    steps: [
      { label: 'Approve a one-time withdrawal key', kind: 'typed-data', functionName: 'ApproveAgent' },
      { label: 'Sign the withdrawal', kind: 'typed-data', functionName: 'Action' },
      { label: 'Send it', kind: 'typed-data', functionName: 'Message' },
      { label: 'Revoke the withdrawal key', kind: 'typed-data', functionName: 'DelAgent', optional: true },
    ],
  };
}

/** `main`: the main account, in public (MAIN_ACCOUNT): no relay stands between it and the deposit. */
export function depositIntent(t: AsterChainToken, amount: string, from: Address, main = false): SignIntent {
  const who = main ? 'your main address' : 'this account';
  return {
    title: `Deposit ${amount} ${t.asset} to Aster`,
    rows: [
      { label: 'Amount', value: `${amount} ${t.asset === 'BNB' ? 'tBNB' : `test ${t.asset}`}` },
      { label: 'From', value: `${from} (${who})` },
      { label: 'To', value: `Aster's vault ${ASTER_VAULT}` },
      { label: 'Credited', value: `To ${main ? "your main address's" : "this account's"} Aster perps account, once Aster sees the transaction` },
    ],
    ...(main ? {} : { private: ['Your main account: the account was funded through the relay'] }),
    public: [`That ${who} deposited ${amount} ${t.asset} to Aster, on BNB testnet`],
    steps: [...(t.address ? [approveStep(t.address)] : []), { label: 'Deposit', functionName: t.asset === 'BNB' ? 'depositNative' : 'deposit', contract: ASTER_VAULT }],
  };
}

/** `main`: the main account, in public (MAIN_ACCOUNT): Aster's account is under the main address itself. */
export function seenLines(address: Address, agent: Address, main = false): Pick<AsterSeen, 'sees' | 'hidden'> {
  return {
    sees: [
      main ? `Your main address ${address}: Aster's account is under it` : `This account's address ${address}: Aster's account is under it`,
      `Its trading key ${agent}, allowed to trade perps and spot`,
      `Every order, position, balance, transfer and faucet claim of ${main ? 'your main address' : 'this account'}`,
      'Orders and fills, which Aster writes to Aster Chain, its own ledger (hidden from its public explorer when account privacy is on)',
      'Deposits and withdrawals, which are also public on BNB testnet',
      'The network address each request comes from: a Nym exit node when Nym routing is on',
    ],
    hidden: main
      ? ['Your accounts: each request names your main address only', "Your private balance: the margin is from Aster's own faucet"]
      : [
          'Your main account and your other accounts: each request names this account only',
          "Where the money came from: the margin is from Aster's own faucet, and the account was funded through the relay",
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
        ...(p.marginType === 'isolated' ? [{ label: 'Margin', value: usdText(p.isolatedMargin) }] : []),
        { label: 'Liquidation', value: p.liquidationPrice ? priceText(p.liquidationPrice) : 'None at this margin' },
      ],
      valueUsd: p.notional,
      pnlUsd: p.pnl,
      risk: p.liquidationPrice ? Math.min(1, Math.max(0, 1 - Math.abs(p.markPrice - p.liquidationPrice) / p.markPrice)) : 0,
      note: 'Test margin at testnet prices',
    })),
    ...orders.map((o): ProtocolPosition => ({
      id: `order:${o.orderId}`,
      label: `${o.symbol} ${o.side} ${o.type.toLowerCase().replace(/_/g, ' ')} order`,
      kind: 'order',
      rows: [
        { label: 'Size', value: o.closePosition ? 'Whole position' : `${o.quantity} ${baseOf(o.symbol)}${o.filled ? ` (${o.filled} filled)` : ''}` },
        ...(o.price ? [{ label: 'Price', value: priceText(o.price) }] : []),
        ...(o.stopPrice ? [{ label: 'Trigger', value: priceText(o.stopPrice) }] : []),
        { label: 'Status', value: o.status.toLowerCase() },
      ],
      valueUsd: o.price * o.quantity || null,
    })),
  ];
}

export function stateOf(subWallet: number, a: AsterAccount): ProtocolState {
  const alerts: string[] = [];
  if (!a.agentApproved) alerts.push("Get test margin to open this account's Aster account");
  for (const p of a.positions) if (p.liquidationPrice && Math.abs(p.markPrice - p.liquidationPrice) / p.markPrice < 0.05) alerts.push(`${p.symbol} ${p.side} is within 5% of liquidation`);
  if (a.summary && a.summary.marginRatio >= 0.8) alerts.push(`Margin ratio ${pctText(a.summary.marginRatio)}: at 100% Aster liquidates. Add margin or reduce positions`);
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

// ------------------------------------------------------------------ raw shapes and parsers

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
interface RawRisk {
  symbol: string;
  positionAmt: string;
  entryPrice: string;
  markPrice: string;
  unRealizedProfit: string;
  liquidationPrice: string;
  leverage: string;
  notional: string;
  marginType: string;
  isolatedMargin?: string;
  positionSide?: AsterPositionSide;
}
interface RawOrder {
  orderId: number;
  symbol: string;
  side: string;
  type: string;
  price: string;
  avgPrice?: string;
  origQty: string;
  executedQty: string;
  cumQuote?: string;
  reduceOnly?: boolean;
  status: string;
  time: number;
  updateTime?: number;
  stopPrice?: string;
  timeInForce?: string;
  closePosition?: boolean;
  positionSide?: AsterPositionSide;
  activatePrice?: string;
  priceRate?: string;
  newChainData?: { hash?: string };
}
interface RawAccount {
  totalWalletBalance: string;
  totalUnrealizedProfit: string;
  totalMarginBalance: string;
  totalInitialMargin: string;
  totalMaintMargin: string;
  availableBalance: string;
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

const sideOf = (s: string): AsterSide => (s === 'BUY' ? 'long' : 'short');
/** An API error's words: Aster answers some failures with {"error": ...} and no "msg". */
const errorText = (e: unknown) => {
  if (!(e instanceof Error)) return String(e);
  const body = e instanceof ProtocolHttpError ? (e.body as { error?: unknown; msg?: unknown } | undefined) : undefined;
  return [e.message, typeof body?.error === 'string' ? body.error : '', typeof body?.msg === 'string' ? body.msg : ''].join(' ');
};
const marginTypeOf = (s: string | undefined): AsterMarginType => (/iso/i.test(s ?? '') ? 'isolated' : 'cross');

export function positionOf(p: RawRisk): AsterPosition {
  const amt = num(p.positionAmt);
  const ps = p.positionSide ?? 'BOTH';
  return {
    symbol: p.symbol,
    side: ps === 'LONG' ? 'long' : ps === 'SHORT' ? 'short' : amt > 0 ? 'long' : 'short',
    positionSide: ps,
    size: Math.abs(amt),
    entryPrice: num(p.entryPrice),
    markPrice: num(p.markPrice),
    liquidationPrice: num(p.liquidationPrice) || null,
    leverage: num(p.leverage),
    pnl: num(p.unRealizedProfit),
    notional: Math.abs(num(p.notional)),
    marginType: marginTypeOf(p.marginType),
    isolatedMargin: num(p.isolatedMargin),
  };
}

export function orderOf(o: RawOrder): AsterOrder {
  return {
    orderId: String(o.orderId),
    symbol: o.symbol,
    side: sideOf(o.side),
    type: o.type,
    price: num(o.price),
    quantity: num(o.origQty),
    filled: num(o.executedQty),
    reduceOnly: !!o.reduceOnly,
    status: o.status,
    time: o.time,
    stopPrice: num(o.stopPrice) || undefined,
    timeInForce: o.timeInForce,
    closePosition: o.closePosition || undefined,
    positionSide: o.positionSide,
    callbackRate: num(o.priceRate) || undefined,
    activationPrice: num(o.activatePrice) || undefined,
  };
}

export function summaryOf(a: RawAccount): AsterSummary {
  const equity = num(a.totalMarginBalance);
  const maint = num(a.totalMaintMargin);
  return {
    equity,
    walletBalance: num(a.totalWalletBalance),
    unrealizedPnl: num(a.totalUnrealizedProfit),
    available: num(a.availableBalance),
    initialMargin: num(a.totalInitialMargin),
    maintMargin: maint,
    marginRatio: equity > 0 ? maint / equity : 0,
  };
}

/** Each offered market's leverage and margin type, from positionRisk (it lists every market, open or not). */
export function symbolsOf(risk: RawRisk[]): Record<string, { leverage: number; marginType: AsterMarginType }> {
  const out: Record<string, { leverage: number; marginType: AsterMarginType }> = {};
  for (const p of risk) if ((ASTER_SYMBOLS as readonly string[]).includes(p.symbol) && !out[p.symbol]) out[p.symbol] = { leverage: num(p.leverage), marginType: marginTypeOf(p.marginType) };
  return out;
}

const INCOME_WORDS: Record<string, string> = {
  FUNDING_FEE: 'Funding payment',
  REALIZED_PNL: 'Realized profit and loss',
  COMMISSION: 'Trading fee',
  TRANSFER: 'Transfer',
  INSURANCE_CLEAR: 'Liquidation clearance',
  WELCOME_BONUS: 'Bonus',
};

/** History rows in plain words. */
export function historyRows(kind: AsterHistoryKind, raw: unknown[]): AsterHistoryRow[] {
  const rows = raw.map((x): AsterHistoryRow => {
    const r = x as Record<string, unknown>;
    const s = (k: string) => String(r[k] ?? '');
    if (kind === 'orders' || kind === 'spot-orders' || kind === 'liquidations') {
      const qty = num(r.executedQty) || num(r.origQty);
      const avg = num(r.avgPrice) || num(r.price);
      return {
        id: s('orderId'),
        time: num(r.updateTime) || num(r.time),
        label: `${s('symbol')} ${s('side').toLowerCase()} ${r.closePosition ? 'whole position' : qty} ${(s('origType') || s('type')).toLowerCase().replace(/_/g, ' ')}${avg ? ` at ${priceText(avg)}` : num(r.stopPrice) ? ` trigger ${priceText(num(r.stopPrice))}` : ''}`,
        detail: kind === 'liquidations' ? 'Liquidation' : s('status').toLowerCase().replace(/_/g, ' '),
        amount: num(r.cumQuote) || undefined,
        asset: 'USDT',
        hash: (r.newChainData as { hash?: string } | undefined)?.hash,
      };
    }
    if (kind === 'trades' || kind === 'spot-trades') {
      return {
        id: s('id'),
        time: num(r.time),
        label: `${s('symbol')} ${s('side').toLowerCase()} ${s('qty')} at ${priceText(num(r.price))}`,
        detail: `${r.maker ? 'Maker' : 'Taker'}, fee ${s('commission')} ${s('commissionAsset')}${num(r.realizedPnl) ? `, realized ${usdText(num(r.realizedPnl))}` : ''}`,
        amount: num(r.quoteQty),
        asset: 'USDT',
      };
    }
    if (kind === 'transfers') {
      const out = s('type') === 'WITHDRAW';
      return {
        id: s('id'),
        time: num(r.time),
        label: `${out ? 'Withdrawal' : 'Deposit'} of ${s('amount')} ${s('asset')}`,
        detail: `${s('state').toLowerCase()}, ${num(r.chainId) === 97 ? 'BNB testnet' : `chain ${s('chainId')}`}, ${s('accountType')}`,
        amount: num(r.amount) * (out ? -1 : 1),
        asset: s('asset'),
        hash: s('txHash') || undefined,
        ...(num(r.chainId) ? { chainId: num(r.chainId) } : {}),
      };
    }
    if (kind === 'margin') {
      // Aster signs the amount (negative when margin left the position); type 1 adds, 2 removes.
      const amount = num(r.amount);
      const add = r.type !== undefined && r.type !== null ? num(r.type) === 1 && amount >= 0 : amount > 0;
      const trade = /trade/i.test(s('deltaType'));
      return {
        id: `${s('time')}:${s('amount')}`,
        time: num(r.time),
        label: `${add ? 'Added' : trade ? 'Released' : 'Removed'} ${Math.abs(amount)} ${s('asset')} ${add ? 'to' : 'from'} ${s('symbol')}`,
        detail: trade ? 'By a trade' : 'By you',
        amount: add ? Math.abs(amount) : -Math.abs(amount),
        asset: s('asset'),
      };
    }
    // income and funding
    return {
      id: `${s('tranId')}:${s('incomeType')}:${s('asset')}`,
      time: num(r.time),
      label: `${INCOME_WORDS[s('incomeType')] ?? s('incomeType').toLowerCase().replace(/_/g, ' ')}${s('symbol') ? ` on ${s('symbol')}` : ''}`,
      detail: s('incomeType') === 'FUNDING_FEE' ? (num(r.income) >= 0 ? 'Received' : 'Paid') : /^\d+$/.test(s('info')) ? `Trade ${s('info')}` : s('info').toLowerCase().replace(/_/g, ' '),
      amount: num(r.income),
      asset: s('asset'),
    };
  });
  return rows.sort((a, b) => b.time - a.time);
}

export function spotMarketOf(s: RawSymbol, t: { lastPrice?: string; bidPrice?: string; askPrice?: string; priceChangePercent?: string } | undefined): AsterSpotMarket {
  const f = (x: string) => s.filters.find((y) => y.filterType === x) ?? ({} as Record<string, string>);
  const lot = f('LOT_SIZE');
  return {
    symbol: s.symbol,
    base: s.baseAsset || baseOf(s.symbol),
    price: num(t?.lastPrice),
    bid: num(t?.bidPrice),
    ask: num(t?.askPrice),
    change24h: num(t?.priceChangePercent) / 100,
    minQty: num(lot.minQty),
    stepSize: lot.stepSize ?? '0.01',
    tickSize: f('PRICE_FILTER').tickSize ?? '0.01',
    minNotional: num(f('MIN_NOTIONAL').minNotional) || 5,
  };
}

const SPOT_TYPE: Record<AsterSpotOrderInput['type'], string> = {
  market: 'MARKET',
  limit: 'LIMIT',
  'stop-market': 'STOP_MARKET',
  'stop-limit': 'STOP',
  'take-profit-market': 'TAKE_PROFIT_MARKET',
  'take-profit-limit': 'TAKE_PROFIT',
};

/** A spot order's parameters, checked: sizes, minimums, trigger direction (spot-market price as the reference). */
export function buildSpotOrder(m: AsterSpotMarket, o: AsterSpotOrderInput): { params: Record<string, string>; qty: number; price: number; notional: number } {
  const buy = o.side === 'buy';
  const t = o.type;
  const params: Record<string, string> = { symbol: m.symbol, side: buy ? 'BUY' : 'SELL', type: SPOT_TYPE[t] };
  let stop: number | undefined;
  if (hasTrigger(t)) {
    stop = num(roundStep(num(o.stopPrice), m.tickSize));
    if (!(stop > 0)) throw new Error('Enter a trigger price');
    const above = t.startsWith('stop') === buy;
    if (above ? stop <= m.price : stop >= m.price) throw new Error(`For this order the trigger must be ${above ? 'above' : 'below'} the last price (${priceText(m.price)}), or it would fire at once`);
    params.stopPrice = String(stop);
  }
  let price = stop ?? (buy ? m.ask || m.price : m.bid || m.price);
  if (hasLimitPrice(t)) {
    price = num(roundStep(num(o.price), m.tickSize));
    if (!(price > 0)) throw new Error('Enter a limit price');
    params.price = roundStep(price, m.tickSize);
    params.timeInForce = o.timeInForce ?? 'GTC';
  }
  // A market buy may name the USDT to spend; everything else names the base amount.
  if (t === 'market' && buy && o.quote !== undefined && o.quantity === undefined) {
    const quote = num(o.quote);
    if (quote < m.minNotional) throw new Error(`Aster's smallest spot order is ${m.minNotional} USDT`);
    params.quoteOrderQty = String(Math.floor(quote * 1e6) / 1e6);
    return { params, qty: quote / price, price, notional: quote };
  }
  const raw = o.quantity !== undefined ? num(o.quantity) : num(o.quote) / price;
  const qty = floorStep(raw, m.stepSize);
  if (!(num(qty) >= m.minQty) || !(num(qty) > 0)) throw new Error(`The smallest ${m.base} order is ${m.minQty} ${m.base}`);
  const notional = num(qty) * price;
  if (notional < m.minNotional) throw new Error(`Aster's smallest spot order is ${m.minNotional} USDT`);
  params.quantity = qty;
  return { params, qty: num(qty), price, notional };
}

export function spotIntent(m: AsterSpotMarket, o: AsterSpotOrderInput, qty: number, price: number, notional: number): SignIntent {
  const verb = o.side === 'buy' ? 'Buy' : 'Sell';
  const amount = `${Number(qty.toFixed(8))} ${m.base}`;
  return {
    title:
      o.type === 'market'
        ? `${verb} ${o.quote !== undefined && o.quantity === undefined ? `${usdText(notional)} of ${m.base}` : amount} on Aster spot at market`
        : o.type === 'limit'
          ? `${verb} ${amount} on Aster spot at ${priceText(price)}`
          : `${verb} ${amount} on Aster spot if the price reaches ${priceText(num(o.stopPrice))}`,
    rows: [
      { label: 'Market', value: `${m.base}/USDT spot` },
      { label: 'Amount', value: `${amount} ≈ ${usdText(notional)}` },
      { label: 'Price', value: hasLimitPrice(o.type) ? `Limit ${priceText(num(o.price))}` : o.type === 'market' ? `Market, about ${priceText(price)}` : 'Market, when it triggers' },
      ...(o.timeInForce && o.timeInForce !== 'GTC' ? [{ label: 'Time in force', value: TIF_TEXT[o.timeInForce] }] : []),
      { label: 'Account', value: "This account's Aster spot account (test assets)" },
    ],
    private: ['Any link to you: the request names only this account'],
    public: [o.timeInForce === 'HIDDEN' ? "Aster sees the order under this account's address; it stays off the public order book" : "Aster sees the order under this account's address and records it on Aster Chain"],
    feePayer: 'No network fee. Aster takes its trading fee from the traded asset',
    steps: [{ label: 'Place order', kind: 'typed-data', functionName: 'Message' }],
  };
}

interface AgentRecord {
  agent: Address;
  /** When Aster stops accepting the key (ms). */
  expired: number;
  /** When it was approved (ms). */
  at: number;
  /** The key may trade spot (keys approved before spot was added may not). */
  spot?: boolean;
}

// ------------------------------------------------------------------ live

export function createAster(ctx: ProtocolContext): ProtocolAdapter<AsterActions> {
  let offset: { ms: number; at: number } | undefined;
  let lastNonce = 0n;
  let info: { symbols: RawSymbol[]; at: number } | undefined;
  let spotInfo: { symbols: RawSymbol[]; at: number } | undefined;
  /** Per sub-wallet address (not index: another wallet's sub-wallet 0 is someone else). */
  const logs = new Map<Address, AsterRequestLog[]>();
  const hedge = new Map<Address, boolean>();

  const log = (i: number, method: string, path: string, params: Record<string, string>) => {
    const key = ctx.address(i);
    const list = logs.get(key) ?? [];
    list.unshift({ at: Date.now(), method, path, params });
    logs.set(key, list.slice(0, 30));
  };

  /**
   * Aster's clock minus ours (nonces must be within 60 s of Aster's time; the mixnet adds seconds). On the account route:
   * it is read only right before an account signs, and through the same exit, so its offset matches what Aster sees.
   */
  async function serverOffset() {
    if (offset && Date.now() - offset.at < 10 * 60_000) return offset.ms;
    const t0 = Date.now();
    const { serverTime } = await ctx.json<{ serverTime: number }>('account', `${ASTER_API}/fapi/v3/time`);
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

  /**
   * A request signed by a trading key (this sub-wallet's, or the one-time withdrawal key). Writes pass the
   * confirmation sheet first (with `write`), then sign with a fresh nonce.
   */
  async function signedBy<T>(key: LocalAccount, i: number, base: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, params: Record<string, string>, write?: ActionOptions, note?: string): Promise<T> {
    const user = ctx.address(i);
    if (write) await ctx.confirm(i, agentDraft(path, params, key.address, note), write);
    const qs = new URLSearchParams({ ...params, user, signer: key.address, nonce: (await nonce()).toString() });
    const msg = qs.toString();
    const signature = await key.signTypedData(agentTypedData(msg) as Parameters<typeof key.signTypedData>[0]);
    log(i, method, path, Object.fromEntries(qs));
    write?.onProgress?.({ step: 'sending' });
    return ctx.json<T>('account', `${base}${path}?${msg}&signature=${signature}`, { method, signal: write?.signal });
  }
  const signed = <T>(i: number, method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, params: Record<string, string>, write?: ActionOptions) =>
    signedBy<T>(ctx.agent(i), i, ASTER_API, method, path, params, write);
  const signedSpot = <T>(i: number, method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, params: Record<string, string>, write?: ActionOptions) =>
    signedBy<T>(ctx.agent(i), i, ASTER_SPOT_API, method, path, params, write);

  /** A management request signed by the sub-wallet itself (approve, update or revoke a key). */
  async function management<T>(i: number, method: 'POST' | 'DELETE', path: string, primaryType: string, params: [string, string | boolean][], o: ActionOptions): Promise<T> {
    const def = managementTypedData(primaryType, params);
    const signature = await ctx.signTypedData(i, def, o, { contract: { address: zeroAddress, name: 'Aster API (off-chain, no contract)' } });
    const qs = new URLSearchParams(params.map(([k, v]) => [k, String(v)]));
    log(i, method, path, Object.fromEntries(qs));
    qs.set('signature', signature);
    qs.set('signatureChainId', String(ASTER_SIGNATURE_CHAIN_ID));
    o.onProgress?.({ step: 'sending' });
    return ctx.json<T>('account', `${ASTER_API}${path}?${qs}`, { method, signal: o.signal });
  }

  /** Market data names nobody: `route` is 'public' when the panel browses, 'account' inside an account's action. */
  async function exchangeInfo(route: AppRoute) {
    if (info && Date.now() - info.at < 30 * 60_000) return info.symbols;
    const r = await ctx.json<{ symbols: RawSymbol[] }>(route, `${ASTER_API}/fapi/v3/exchangeInfo`);
    info = { symbols: r.symbols.filter((s) => (ASTER_SYMBOLS as readonly string[]).includes(s.symbol) && s.status === 'TRADING'), at: Date.now() };
    return info.symbols;
  }

  async function markets(): Promise<AsterMarket[]> {
    const [symbols, premium] = await Promise.all([exchangeInfo('public'), ctx.json<RawPremium[]>('public', `${ASTER_API}/fapi/v3/premiumIndex`)]);
    return symbols.map((s) => marketOf(s, premium.find((p) => p.symbol === s.symbol)));
  }
  /** One market, read inside an account's action (account route). */
  async function market(symbol: string) {
    const s = (await exchangeInfo('account')).find((x) => x.symbol === symbol);
    if (!s) throw new Error(`${symbol} is not offered`);
    const p = await ctx.json<RawPremium>('account', `${ASTER_API}/fapi/v3/premiumIndex?symbol=${encodeURIComponent(symbol)}`);
    return marketOf(s, p);
  }

  async function faucetInfo(i: number): Promise<AsterFaucet | null> {
    const r = await ctx.json<RawFaucet>('account', `${ASTER_FAUCET}/info?address=${ctx.address(i)}`);
    // 099050: no Aster account yet (it opens with the first trading-key approval).
    return r.success ? faucetOf(r.data) : null;
  }

  /** This device's record of the approved trading key (Aster can't be asked before it is approved: see account()). */
  async function agentRecord(i: number): Promise<AgentRecord | undefined> {
    const all = await ctx.store.load<Record<string, AgentRecord>>('agents', {});
    const r = all[ctx.address(i)];
    return r && r.agent === ctx.agent(i).address && r.expired > Date.now() + 60_000 ? r : undefined;
  }
  const updateRecord = (i: number, change: (r: AgentRecord | undefined) => AgentRecord | undefined) =>
    ctx.store.update<Record<string, AgentRecord>>('agents', {}, (m) => {
      const { [ctx.address(i)]: old, ...rest } = m;
      const next = change(old);
      return next ? { ...rest, [ctx.address(i)]: next } : rest;
    });
  const forgetAgent = (i: number) => updateRecord(i, () => undefined);

  async function needKey(i: number) {
    if (!(await agentRecord(i))) throw new Error('Get test margin first: it opens the Aster account and approves a trading key');
  }

  /** One-way or hedge: known from the last account read, else asked. */
  async function hedgeOf(i: number) {
    const known = hedge.get(ctx.address(i));
    if (known !== undefined) return known;
    const r = await signed<{ dualSidePosition: boolean }>(i, 'GET', '/fapi/v3/positionSide/dual', {});
    hedge.set(ctx.address(i), r.dualSidePosition);
    return r.dualSidePosition;
  }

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
      if (e instanceof ProtocolHttpError && /no agent|agent.*(expired|not found)/i.test(errorText(e))) {
        // Right after approval Aster can take a few seconds to know the key: keep it, show an empty account.
        if (Date.now() - (rec.at ?? 0) < 60_000) return { ...base, agentApproved: true, accountOpen: true, faucet, ...empty };
        await forgetAgent(i);
        return { ...base, agentApproved: false, accountOpen: !!faucet, faucet, ...empty };
      }
      throw e;
    }
    const [risk, open, acct, multi] = await Promise.all([
      signed<RawRisk[]>(i, 'GET', '/fapi/v3/positionRisk', {}),
      signed<RawOrder[]>(i, 'GET', '/fapi/v3/openOrders', {}),
      signed<RawAccount>(i, 'GET', '/fapi/v3/accountWithJoinMargin', {}).catch(() => null),
      signed<{ multiAssetsMargin: boolean }>(i, 'GET', '/fapi/v3/multiAssetsMargin', {}).catch(() => null),
    ]);
    const hedgeMode = risk.some((p) => p.positionSide === 'LONG' || p.positionSide === 'SHORT');
    hedge.set(address, hedgeMode);
    const usdt = balances.find((b) => b.asset === 'USDT');
    return {
      ...base,
      agentApproved: true,
      accountOpen: true,
      faucet,
      balances: balances.filter((b) => num(b.balance) > 0 || b.asset === 'USDT').map((b) => ({ asset: b.asset, balance: num(b.balance), available: num(b.availableBalance) })),
      availableUsd: num(usdt?.availableBalance),
      positions: risk.filter((p) => num(p.positionAmt) !== 0).map(positionOf),
      orders: open.map(orderOf),
      summary: acct ? summaryOf(acct) : null,
      hedgeMode,
      multiAssets: multi ? multi.multiAssetsMargin : null,
      symbols: symbolsOf(risk),
    };
  }

  async function settings(i: number): Promise<AsterSettings> {
    await needKey(i);
    const ours = ctx.agent(i).address;
    const [dual, multi, privacy, agents, fee] = await Promise.all([
      signed<{ dualSidePosition: boolean }>(i, 'GET', '/fapi/v3/positionSide/dual', {}),
      signed<{ multiAssetsMargin: boolean }>(i, 'GET', '/fapi/v3/multiAssetsMargin', {}),
      signedBy<{ status: 'PUBLIC' | 'PRIVATE' }>(ctx.agent(i), i, ASTER_CHAIN_API, 'GET', '/aster-chain/v3/account/status', {}).then((r) => r.status).catch(() => null),
      signed<{ agentAddress: Address; agentName: string; expired: number; canSpotTrade: boolean; canPerpTrade: boolean; canWithdraw: boolean }[]>(i, 'GET', '/fapi/v3/agent', {}).catch(() => []),
      signed<{ makerCommissionRate: string; takerCommissionRate: string }>(i, 'GET', '/fapi/v3/commissionRate', { symbol: 'ETHUSDT' }).catch(() => null),
    ]);
    hedge.set(ctx.address(i), dual.dualSidePosition);
    const list = agents.map((a) => ({ address: a.agentAddress, name: a.agentName, expired: a.expired, canSpotTrade: a.canSpotTrade, canPerpTrade: a.canPerpTrade, canWithdraw: a.canWithdraw, ours: a.agentAddress.toLowerCase() === ours.toLowerCase() }));
    const mine = list.find((a) => a.ours);
    if (mine) await updateRecord(i, (r) => (r ? { ...r, spot: mine.canSpotTrade } : r));
    return {
      hedgeMode: dual.dualSidePosition,
      multiAssets: multi.multiAssetsMargin,
      privacy,
      agents: list,
      spotEnabled: mine?.canSpotTrade ?? !!(await agentRecord(i))?.spot,
      fees: fee ? { maker: num(fee.makerCommissionRate), taker: num(fee.takerCommissionRate) } : null,
    };
  }

  async function fees(i: number, symbol: string) {
    await needKey(i);
    const [fee, brackets] = await Promise.all([
      signed<{ makerCommissionRate: string; takerCommissionRate: string }>(i, 'GET', '/fapi/v3/commissionRate', { symbol }),
      signed<{ symbol: string; brackets: { initialLeverage: number | string }[] }[] | { symbol: string; brackets: { initialLeverage: number | string }[] }>(i, 'GET', '/fapi/v3/leverageBrackets', { symbol }),
    ]);
    const b = Array.isArray(brackets) ? brackets.find((x) => x.symbol === symbol) : brackets;
    return { maker: num(fee.makerCommissionRate), taker: num(fee.takerCommissionRate), maxLeverage: Math.max(1, ...(b?.brackets ?? []).map((x) => num(x.initialLeverage))) };
  }

  /** Aster Chain account privacy, signed by the trading key. */
  async function privacyRequest(i: number, hidden: boolean, o?: ActionOptions) {
    await signedBy(ctx.agent(i), i, ASTER_CHAIN_API, 'POST', '/aster-chain/v3/account/modify-status', { status: hidden ? 'PRIVATE' : 'PUBLIC' }, o);
  }

  /** The sub-wallet signs ApproveAgent; retried once with a fresh nonce when Aster says it went stale. */
  async function approveAgent(i: number, opts?: ActionOptions): Promise<ActionResult> {
    const agent = ctx.agent(i).address;
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? agentIntent(agent) };
    for (let attempt = 0; ; attempt++) {
      const expired = Date.now() + AGENT_DAYS * 86_400_000;
      try {
        await management(i, 'POST', '/fapi/v3/approveAgent', 'ApproveAgent', agentParams(agent, ctx.address(i), (await nonce()).toString(), expired), o);
      } catch (e) {
        if (attempt === 0 && e instanceof ProtocolHttpError && /nonce|time|window/i.test(errorText(e))) continue;
        // Approved before (e.g. on another device with the same recovery phrase): the same key, so it is fine.
        if (!(e instanceof ProtocolHttpError && /already|exist/i.test(errorText(e)))) throw e;
      }
      await updateRecord(i, () => ({ agent, expired, at: Date.now(), spot: true }));
      // Best effort: hide the account on Aster Chain's explorer. Aster can take a few seconds to know a new key.
      let privacy = false;
      for (let t = 0; t < 2 && !privacy; t++) {
        try {
          await new Promise((r) => setTimeout(r, PRIVACY_WAIT_MS));
          await privacyRequest(i, true, o);
          privacy = true;
        } catch (e) {
          if (e instanceof Error && e.name === 'UserRejectedError') throw e;
        }
      }
      return { hashes: [], detail: `Approved trading key ${agent}${privacy ? '. Account privacy is on' : ". Turn on account privacy in Settings: Aster didn't take it yet"}`, ids: [agent] };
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
      if (!faucet) throw new Error("Aster didn't open an account for this account. Try again in a minute.");
    }
    if (!faucet.enabled) throw new Error("Aster's faucet is closed for this account");
    if (!faucet.usdt && !faucet.aster) throw new Error(`Already claimed. ${cooldown(faucet)}`);
    const n = Date.now();
    const signature = await ctx.signTypedData(i, faucetTypedData(faucet.usdt, faucet.aster, n), o, { contract: { address: zeroAddress, name: "Aster's testnet faucet (off-chain, no contract)" } });
    const body = { address: ctx.address(i), nonce: n, signatureChainId: ASTER_SIGNATURE_CHAIN_ID, signature };
    log(i, 'POST', '/bapi/.../faucet/claim', { address: body.address, nonce: String(n), signatureChainId: String(ASTER_SIGNATURE_CHAIN_ID) });
    o.onProgress?.({ step: 'sending' });
    const r = await ctx.json<RawFaucet>('account', `${ASTER_FAUCET}/claim`, { method: 'POST', body, signal: o.signal });
    if (!r.success) throw new Error(`Aster's faucet said no (${r.code})`);
    return { hashes: [], detail: `Got ${faucet.usdt.toLocaleString('en-US')} test USDT and ${faucet.aster.toLocaleString('en-US')} test ASTER on Aster` };
  }

  async function setLeverage(i: number, symbol: string, leverage: number, opts?: ActionOptions): Promise<ActionResult> {
    if (!Number.isInteger(leverage) || leverage < 1 || leverage > 125) throw new Error('Leverage is a whole number from 1 to 125');
    const o: ActionOptions = {
      ...opts,
      intent: opts?.intent ?? changeIntent(`Set ${symbol} leverage to ${leverage}x on Aster`, [{ label: 'Market', value: `${symbol} perpetual` }, { label: 'Leverage', value: `${leverage}x` }], 'Set leverage'),
    };
    await signed(i, 'POST', '/fapi/v3/leverage', { symbol, leverage: String(leverage) }, o);
    return { hashes: [], detail: `${symbol} leverage is ${leverage}x` };
  }

  async function setMarginType(i: number, symbol: string, type: AsterMarginType, opts?: ActionOptions): Promise<ActionResult> {
    const o: ActionOptions = {
      ...opts,
      intent:
        opts?.intent ??
        changeIntent(`Use ${type} margin on ${symbol}`, [
          { label: 'Market', value: `${symbol} perpetual` },
          { label: 'Margin', value: type === 'isolated' ? 'Isolated: only the margin you give this position can be lost' : 'Cross: the whole account backs this position' },
        ], 'Change margin type'),
    };
    try {
      await signed(i, 'POST', '/fapi/v3/marginType', { symbol, marginType: type === 'isolated' ? 'ISOLATED' : 'CROSSED' }, o);
    } catch (e) {
      if (e instanceof ProtocolHttpError && /Multi-Assets/i.test(errorText(e))) throw new Error('Isolated margin needs single-asset mode: turn multi-assets mode off in Settings first');
      if (e instanceof ProtocolHttpError && /No need to change/i.test(errorText(e))) return { hashes: [], detail: `${symbol} already uses ${type} margin` };
      throw e;
    }
    return { hashes: [], detail: `${symbol} uses ${type} margin` };
  }

  async function adjustMargin(i: number, symbol: string, amount: string, direction: 'add' | 'remove', side?: AsterSide, opts?: ActionOptions): Promise<ActionResult> {
    const a = num(amount);
    if (!(a > 0)) throw new Error('Enter an amount');
    const h = await hedgeOf(i);
    const o: ActionOptions = {
      ...opts,
      intent:
        opts?.intent ??
        changeIntent(`${direction === 'add' ? 'Add' : 'Remove'} ${a} USDT ${direction === 'add' ? 'to' : 'from'} the ${symbol} position`, [
          { label: 'Market', value: `${symbol} perpetual (isolated)` },
          { label: direction === 'add' ? 'Add' : 'Remove', value: `${a} USDT` },
          { label: 'Effect', value: direction === 'add' ? 'Moves the liquidation price away' : 'Moves the liquidation price closer' },
        ], 'Change position margin'),
    };
    const params: Record<string, string> = { symbol, amount: String(a), type: direction === 'add' ? '1' : '2' };
    if (h) params.positionSide = side === 'short' ? 'SHORT' : 'LONG';
    await signed(i, 'POST', '/fapi/v3/positionMargin', params, o);
    return { hashes: [], detail: `${direction === 'add' ? 'Added' : 'Removed'} ${a} USDT ${direction === 'add' ? 'to' : 'from'} ${symbol}` };
  }

  async function setPositionMode(i: number, on: boolean, opts?: ActionOptions): Promise<ActionResult> {
    const o: ActionOptions = {
      ...opts,
      intent:
        opts?.intent ??
        changeIntent(on ? 'Use hedge mode on Aster' : 'Use one-way mode on Aster', [
          { label: 'Mode', value: on ? 'Hedge: a long and a short can be open on the same market' : 'One-way: one position per market' },
          { label: 'Needs', value: 'No open positions or orders' },
        ], 'Change position mode'),
    };
    await signed(i, 'POST', '/fapi/v3/positionSide/dual', { dualSidePosition: String(on) }, o);
    hedge.set(ctx.address(i), on);
    return { hashes: [], detail: on ? 'Hedge mode is on' : 'One-way mode is on' };
  }

  async function setMultiAssets(i: number, on: boolean, opts?: ActionOptions): Promise<ActionResult> {
    const o: ActionOptions = {
      ...opts,
      intent:
        opts?.intent ??
        changeIntent(on ? 'Turn on multi-assets mode on Aster' : 'Turn off multi-assets mode on Aster', [
          { label: 'Mode', value: on ? 'Multi-assets: USDT, ASTER and the other margin assets all count as margin' : 'Single-asset: only USDT counts; isolated margin becomes available' },
        ], 'Change margin mode'),
    };
    await signed(i, 'POST', '/fapi/v3/multiAssetsMargin', { multiAssetsMargin: String(on) }, o);
    return { hashes: [], detail: on ? 'Multi-assets mode is on' : 'Single-asset mode is on' };
  }

  async function setPrivacy(i: number, hidden: boolean, opts?: ActionOptions): Promise<ActionResult> {
    await needKey(i);
    const o: ActionOptions = {
      ...opts,
      intent:
        opts?.intent ??
        changeIntent(hidden ? 'Turn on account privacy on Aster Chain' : 'Turn off account privacy on Aster Chain', [
          {
            label: 'Effect',
            value: hidden
              ? "Balances and positions leave Aster Chain's public explorer; each trade uses a one-time address there"
              : "Every trade, balance and position of this account becomes public on Aster Chain's explorer",
          },
        ], 'Change account privacy', { public: ['Aster itself still sees everything under this account'] }),
    };
    await privacyRequest(i, hidden, o);
    return { hashes: [], detail: hidden ? 'Account privacy is on' : 'Account privacy is off' };
  }

  /** The book a market order is checked against: read inside the account's action, so on the account route. */
  async function guardImpact(base: string, symbol: string, buy: boolean, qty: number) {
    const book = await ctx.json<{ bids: [string, string][]; asks: [string, string][] }>('account', `${base}${base === ASTER_API ? '/fapi/v3' : '/api/v3'}/depth?symbol=${encodeURIComponent(symbol)}&limit=50`);
    const impact = impactOf(buy ? book.asks : book.bids, qty);
    if (impact > ASTER_MAX_IMPACT) {
      throw new Error(impact === Infinity ? "Aster's order book is too thin for this size. Use a limit order or a smaller size" : `This market order would move the price ${pctText(impact)} (limit ${pctText(ASTER_MAX_IMPACT)}). Use a limit order or a smaller size`);
    }
  }

  async function placeOrder(i: number, input: AsterOrderInput, opts?: ActionOptions): Promise<ActionResult> {
    const m = await market(input.symbol);
    const h = await hedgeOf(i);
    const plan = buildOrder(m, input, h);
    if (input.type === 'market' && !input.reduceOnly) await guardImpact(ASTER_API, m.symbol, input.side === 'long', num(plan.qty));
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? orderIntent(m, input, plan.qty, plan.price, !!input.leverage, plan.exits) };
    if (input.leverage) await signed(i, 'POST', '/fapi/v3/leverage', { symbol: m.symbol, leverage: String(input.leverage) }, o);
    const r = await signed<RawOrder>(i, 'POST', '/fapi/v3/order', plan.params, o);
    const ids = [String(r.orderId), ...(r.newChainData?.hash ? [r.newChainData.hash] : [])];
    const failed: string[] = [];
    for (const e of plan.exits) {
      try {
        const x = await signed<RawOrder>(i, 'POST', '/fapi/v3/order', e.params, o);
        ids.push(String(x.orderId));
      } catch (err) {
        if (err instanceof Error && err.name === 'UserRejectedError') throw err;
        failed.push(`${e.label} (${err instanceof Error ? err.message : 'failed'})`);
      }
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
            : `${what} ${typeWords[t].toLowerCase()} order placed`;
    return {
      hashes: [],
      detail: `${detail}${plan.exits.length && !failed.length ? `, with ${plan.exits.map((e) => e.label.toLowerCase()).join(' and ')}` : ''}${failed.length ? `. Not placed: ${failed.join('; ')}` : ''}`,
      ids,
    };
  }

  async function modifyOrder(i: number, symbol: string, orderId: string, change: { price: string; quantity: string }, opts?: ActionOptions): Promise<ActionResult> {
    const m = await market(symbol);
    const price = roundStep(num(change.price), m.tickSize);
    const qty = floorStep(num(change.quantity), m.stepSize);
    if (!(num(price) > 0)) throw new Error('Enter a limit price');
    if (Math.abs(num(price) / m.markPrice - 1) > m.priceBand) throw new Error(`The limit price must be within ${pctText(m.priceBand)} of the mark price`);
    if (num(qty) < m.minQty || num(qty) * num(price) < m.minNotional) throw new Error(`Aster's smallest order is ${m.minNotional} USDT and ${m.minQty} ${m.base}`);
    const o: ActionOptions = {
      ...opts,
      intent:
        opts?.intent ??
        changeIntent(`Change ${symbol} order ${orderId} to ${qty} ${m.base} at ${priceText(num(price))}`, [
          { label: 'Market', value: `${symbol} perpetual` },
          { label: 'New price', value: priceText(num(price)) },
          { label: 'New size', value: `${qty} ${m.base}` },
          { label: 'Queue', value: 'The order moves to the back of the queue at its price' },
        ], 'Change order'),
    };
    await signed(i, 'PUT', '/fapi/v3/order', { symbol, orderId, quantity: qty, price }, o);
    return { hashes: [], detail: `Order ${orderId} is now ${qty} ${m.base} at ${price}`, ids: [orderId] };
  }

  async function closePosition(i: number, id: string, opts?: ActionOptions): Promise<ActionResult> {
    const [symbol, want] = id.split(':') as [string, AsterSide | undefined];
    const risk = await signed<RawRisk[]>(i, 'GET', '/fapi/v3/positionRisk', { symbol });
    const p = risk.map(positionOf).find((x) => x.symbol === symbol && x.size > 0 && (!want || x.side === want));
    if (!p) throw new Error(`No ${symbol} position to close`);
    const m = await market(symbol);
    const qty = p.size.toFixed(Math.max(0, decimalsOf(m.stepSize)));
    const long = p.side === 'long';
    // The opposite side, reduce-only (or, in hedge mode, the same position side): it can only shrink the position.
    const input: AsterOrderInput = { symbol, side: long ? 'short' : 'long', type: 'market', quantity: qty, reduceOnly: true };
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? orderIntent(m, input, qty, m.markPrice, false) };
    const params: Record<string, string> = { symbol, side: long ? 'SELL' : 'BUY', type: 'MARKET', quantity: qty };
    if (p.positionSide === 'BOTH') params.reduceOnly = 'true';
    else params.positionSide = p.positionSide;
    const r = await signed<RawOrder>(i, 'POST', '/fapi/v3/order', params, o);
    return { hashes: [], detail: `Closed the ${symbol} ${p.side} (${qty} ${m.base})`, ids: [String(r.orderId), ...(r.newChainData?.hash ? [r.newChainData.hash] : [])] };
  }

  async function cancelOrder(i: number, symbol: string, orderId: string, opts?: ActionOptions): Promise<ActionResult> {
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? changeIntent(`Cancel ${symbol} order ${orderId} on Aster`, [{ label: 'Market', value: `${symbol} perpetual` }, { label: 'Order', value: orderId }], 'Cancel order') };
    await signed(i, 'DELETE', '/fapi/v3/order', { symbol, orderId }, o);
    return { hashes: [], detail: `Cancelled order ${orderId}`, ids: [orderId] };
  }

  async function cancelAll(i: number, symbol: string, opts?: ActionOptions): Promise<ActionResult> {
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? changeIntent(`Cancel every open ${symbol} order on Aster`, [{ label: 'Market', value: `${symbol} perpetual` }, { label: 'Orders', value: 'All open ones, stops and take-profits included' }], 'Cancel orders') };
    await signed(i, 'DELETE', '/fapi/v3/allOpenOrders', { symbol }, o);
    return { hashes: [], detail: `Cancelled every open ${symbol} order` };
  }

  async function transfer(i: number, asset: string, amount: string, to: 'spot' | 'perp', opts?: ActionOptions): Promise<ActionResult> {
    await needKey(i);
    const a = num(amount);
    if (!(a > 0)) throw new Error('Enter an amount');
    const from = to === 'spot' ? 'perps' : 'spot';
    const o: ActionOptions = {
      ...opts,
      intent: opts?.intent ?? changeIntent(`Move ${a} ${asset} from ${from} to ${to === 'spot' ? 'spot' : 'perps'} on Aster`, [{ label: 'Asset', value: `${a} test ${asset}` }, { label: 'From', value: `Aster ${from}` }, { label: 'To', value: `Aster ${to === 'spot' ? 'spot' : 'perps'}` }], 'Transfer'),
    };
    const r = await signed<{ tranId: number; status: string }>(i, 'POST', '/fapi/v3/asset/wallet/transfer', { amount: String(a), asset, clientTranId: `snap${Date.now()}`, kindType: to === 'spot' ? 'FUTURE_SPOT' : 'SPOT_FUTURE' }, o);
    return { hashes: [], detail: `Moved ${a} ${asset} to ${to === 'spot' ? 'spot' : 'perps'}`, ids: [String(r.tranId)] };
  }

  async function spotExchangeInfo(route: AppRoute) {
    if (spotInfo && Date.now() - spotInfo.at < 30 * 60_000) return spotInfo.symbols;
    const r = await ctx.json<{ symbols: RawSymbol[] }>(route, `${ASTER_SPOT_API}/api/v3/exchangeInfo`);
    spotInfo = { symbols: r.symbols.filter((s) => (ASTER_SPOT_SYMBOLS as readonly string[]).includes(s.symbol) && s.status === 'TRADING'), at: Date.now() };
    return spotInfo.symbols;
  }
  /** Spot markets with tickers: 'public' when the panel browses, 'account' inside a spot order. */
  async function spotMarkets(route: AppRoute): Promise<AsterSpotMarket[]> {
    const symbols = await spotExchangeInfo(route);
    const tickers = await Promise.all(symbols.map((s) => ctx.json<{ lastPrice: string; bidPrice: string; askPrice: string; priceChangePercent: string }>(route, `${ASTER_SPOT_API}/api/v3/ticker/24hr?symbol=${s.symbol}`).catch(() => undefined)));
    return symbols.map((s, k) => spotMarketOf(s, tickers[k]));
  }

  async function spotAccount(i: number): Promise<AsterSpotAccount> {
    await needKey(i);
    try {
      const [acct, open] = await Promise.all([
        signedSpot<{ balances: { asset: string; free: string; locked: string }[] }>(i, 'GET', '/api/v3/account', {}),
        signedSpot<RawOrder[]>(i, 'GET', '/api/v3/openOrders', {}),
      ]);
      return { enabled: true, balances: acct.balances.map((b) => ({ asset: b.asset, free: num(b.free), locked: num(b.locked) })).filter((b) => b.free + b.locked > 0), orders: open.map(orderOf), at: Date.now() };
    } catch (e) {
      if (e instanceof ProtocolHttpError && /permission|not allowed|spot/i.test(errorText(e))) return { enabled: false, balances: [], orders: [], at: Date.now() };
      throw e;
    }
  }

  async function enableSpot(i: number, opts?: ActionOptions): Promise<ActionResult> {
    await needKey(i);
    const agent = ctx.agent(i).address;
    const o: ActionOptions = {
      ...opts,
      intent: opts?.intent ?? {
        title: 'Let the trading key trade spot on Aster',
        rows: [{ label: 'Trading key', value: agent }, { label: 'Can', value: 'Perps and spot' }, { label: 'Cannot', value: 'Withdraw' }],
        public: ["Aster sees the key's new permission under this account's address"],
        feePayer: 'No network fee: this is a signature, not a transaction',
        steps: [{ label: 'Update trading key', kind: 'typed-data', functionName: 'UpdateAgent' }],
      },
    };
    await management(i, 'POST', '/fapi/v3/updateAgent', 'UpdateAgent', [
      ['agentAddress', agent],
      ['ipWhitelist', ''],
      ['canSpotTrade', true],
      ['canPerpTrade', true],
      ['canWithdraw', false],
      ['asterChain', 'Testnet'],
      ['user', ctx.address(i)],
      ['nonce', (await nonce()).toString()],
    ], o);
    await updateRecord(i, (r) => (r ? { ...r, spot: true } : r));
    return { hashes: [], detail: 'The trading key can trade spot' };
  }

  async function spotOrder(i: number, input: AsterSpotOrderInput, opts?: ActionOptions): Promise<ActionResult> {
    const m = (await spotMarkets('account')).find((x) => x.symbol === input.symbol);
    if (!m) throw new Error(`${input.symbol} spot is not offered`);
    const plan = buildSpotOrder(m, input);
    if (input.type === 'market') await guardImpact(ASTER_SPOT_API, m.symbol, input.side === 'buy', plan.qty);
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? spotIntent(m, input, plan.qty, plan.price, plan.notional) };
    const r = await signedSpot<RawOrder>(i, 'POST', '/api/v3/order', plan.params, o);
    const verb = input.side === 'buy' ? 'Bought' : 'Sold';
    return {
      hashes: [],
      detail: input.type === 'market' ? `${verb} ${m.base} at market` : `${input.side === 'buy' ? 'Buy' : 'Sell'} order for ${plan.params.quantity ?? ''} ${m.base} placed`,
      ids: [String(r.orderId)],
    };
  }

  async function spotCancel(i: number, symbol: string, orderId: string, opts?: ActionOptions): Promise<ActionResult> {
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? changeIntent(`Cancel ${symbol} spot order ${orderId} on Aster`, [{ label: 'Market', value: `${symbol} spot` }, { label: 'Order', value: orderId }], 'Cancel order') };
    await signedSpot(i, 'DELETE', '/api/v3/order', { symbol, orderId }, o);
    return { hashes: [], detail: `Cancelled spot order ${orderId}`, ids: [orderId] };
  }

  async function history(i: number, kind: AsterHistoryKind, symbol = 'ETHUSDT'): Promise<AsterHistoryRow[]> {
    await needKey(i);
    const get = (path: string, params: Record<string, string>) => signed<unknown[]>(i, 'GET', path, params);
    switch (kind) {
      case 'orders':
        return historyRows(kind, await get('/fapi/v3/allOrders', { limit: '50' }));
      case 'trades':
        return historyRows(kind, await get('/fapi/v3/userTrades', { symbol, limit: '50' }));
      case 'funding':
        return historyRows(kind, await get('/fapi/v3/income', { incomeType: 'FUNDING_FEE', limit: '50' }));
      case 'income':
        return historyRows(kind, await get('/fapi/v3/income', { limit: '50' }));
      case 'liquidations':
        return historyRows(kind, await get('/fapi/v3/forceOrders', { limit: '50' }));
      case 'margin':
        return historyRows(kind, await get('/fapi/v3/positionMargin/history', { symbol, limit: '50' }));
      case 'transfers':
        return historyRows(kind, await signed<unknown[]>(i, 'POST', '/fapi/v3/aster/deposit-withdraw-history', {}));
      case 'spot-orders':
        return historyRows(kind, await signedSpot<unknown[]>(i, 'GET', '/api/v3/allOrders', { symbol, limit: '50' }));
      case 'spot-trades':
        return historyRows(kind, await signedSpot<unknown[]>(i, 'GET', '/api/v3/userTrades', { symbol, limit: '50' }));
    }
  }

  /** The account's BNB-testnet balances of Aster's tokens, in one unbatched multicall (it names this account only). */
  async function chainBalances(i: number): Promise<AsterChainBalance[]> {
    const amounts = await balancesAt(ctx.client, ctx.address(i), ASTER_CHAIN_TOKENS);
    return ASTER_CHAIN_TOKENS.map((t, k) => ({ ...t, amount: amounts[k]! }));
  }

  async function deposit(i: number, asset: string, amount: string, opts?: ActionOptions): Promise<ActionResult> {
    const t = ASTER_CHAIN_TOKENS.find((x) => x.asset === asset);
    if (!t) throw new Error(`Aster doesn't take ${asset} on BNB testnet. It takes ${ASTER_CHAIN_TOKENS.map((x) => x.asset).join(', ')}`);
    let wei: bigint;
    try {
      wei = parseUnits(amount.trim(), t.decimals);
    } catch {
      throw new Error('Enter an amount');
    }
    if (wei <= 0n) throw new Error('Enter an amount above zero');
    const held = (await chainBalances(i)).find((b) => b.asset === asset)!.amount;
    if (wei > held) throw new Error(`This account holds ${formatUnits(held, t.decimals)} ${asset} on BNB testnet`);
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? depositIntent(t, amount.trim(), ctx.address(i), i === MAIN_ACCOUNT) };
    // ONE transaction: the approval (when the allowance is short) and the deposit.
    const calls: SubWalletCall[] = t.address
      ? [...(await approvalIfShort(ctx, i, t.address, ASTER_VAULT, wei)), { address: ASTER_VAULT, abi: asterVaultAbi, functionName: 'deposit', args: [t.address, wei, 0n] }]
      : [{ address: ASTER_VAULT, abi: asterVaultAbi, functionName: 'depositNative', args: [0n], value: wei }];
    const hashes = await sendAll(ctx, i, calls, { ...o, spends: [{ token: t.address ?? 'native', amount: wei }] });
    return { hashes, detail: `Deposited ${amount.trim()} ${asset} to Aster. It shows in the perps account once Aster sees the transaction` };
  }

  async function withdrawInfo(i: number): Promise<AsterWithdrawInfo> {
    await needKey(i);
    const r = await signed<{ balances?: Record<string, { currency: string; chainBalances?: Record<string, { perpMaxWithdrawAmount: number | string; withdrawFee: number | string }> }> }>(i, 'POST', '/fapi/v3/aster/user-withdraw-info', {});
    const assets = Object.values(r.balances ?? {})
      .map((b) => ({ asset: b.currency, max: num(b.chainBalances?.['97']?.perpMaxWithdrawAmount), fee: num(b.chainBalances?.['97']?.withdrawFee) }))
      .filter((a) => ASTER_CHAIN_TOKENS.some((t) => t.asset === a.asset) && a.max > 0);
    return { assets };
  }

  async function withdraw(i: number, asset: string, amount: string, opts?: ActionOptions): Promise<ActionResult> {
    const user = ctx.address(i);
    const info = (await withdrawInfo(i)).assets.find((a) => a.asset === asset);
    if (!info) throw new Error(`No ${asset} to withdraw to BNB testnet`);
    const amt = plainAmount(amount.trim());
    if (!(num(amt) > info.fee)) throw new Error(`Withdraw more than Aster's fee of ${info.fee} ${asset}`);
    if (num(amt) > info.max) throw new Error(`At most ${info.max} ${asset} can be withdrawn now`);
    const fee = plainAmount(String(info.fee));
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? withdrawIntent(asset, amt, info.fee, user) };
    // Which IP Aster will see: the mixnet exit's (the routed fetch), never the user's own.
    // On the account route: the IP Aster will see from this account's requests (the exit's outside Fast).
    const { ip } = await ctx.json<{ ip: string }>('account', ASTER_IP_ECHO);
    if (!/^[\d.:a-fA-F]+$/.test(ip ?? '')) throw new Error("Couldn't learn the mixnet exit's IP for the withdrawal key");
    const temp = privateKeyToAccount(generatePrivateKey());
    const tempParams: [string, string | boolean][] = [
      ['agentName', 'snapwithdraw'],
      ['agentAddress', temp.address],
      ['ipWhitelist', ip],
      ['expired', String(Date.now() + WITHDRAW_KEY_DAYS * 86_400_000)],
      ['canSpotTrade', false],
      ['canPerpTrade', false],
      ['canWithdraw', true],
      ['asterChain', 'Testnet'],
      ['user', user],
      ['nonce', (await nonce()).toString()],
    ];
    await management(i, 'POST', '/fapi/v3/approveAgent', 'ApproveAgent', tempParams, o);
    const revoke = async () =>
      management(i, 'DELETE', '/fapi/v3/agent', 'DelAgent', [['agentAddress', temp.address], ['asterChain', 'Testnet'], ['user', user], ['nonce', (await nonce()).toString()]], o).then(
        () => true,
        () => false,
      );
    try {
      const userNonce = (await nonce()) + 1n;
      const userSignature = await ctx.signTypedData(i, withdrawTypedData(user, asset, amt, fee, userNonce), o, { contract: { address: zeroAddress, name: 'Aster withdrawal (off-chain, no contract)' } });
      const r = await signedBy<{ withdrawId: string; hash: string }>(
        temp,
        i,
        ASTER_API,
        'POST',
        '/fapi/v3/aster/user-withdraw',
        { chainId: String(ASTER_SIGNATURE_CHAIN_ID), asset, amount: amt, fee, receiver: user, userNonce: userNonce.toString(), userSignature },
        o,
        `Sent with a one-time withdrawal key ${temp.address}, locked to the mixnet exit's IP and revoked right after.`,
      );
      const revoked = await revoke();
      return {
        hashes: [],
        detail: `Withdrawal of ${amt} ${asset} sent: it arrives in this account on BNB testnet in about a minute${revoked ? '' : ". The one-time key wasn't revoked; it only works from that exit's IP and nobody holds it"}`,
        ids: [r.withdrawId],
      };
    } catch (e) {
      await revoke();
      if (e instanceof ProtocolHttpError && /whitelist/i.test(errorText(e))) throw new Error('The mixnet exit changed during the withdrawal. Nothing was withdrawn; try again');
      throw e;
    }
  }

  async function revokeAgent(i: number, agent?: Address, opts?: ActionOptions): Promise<ActionResult> {
    const target = agent ?? ctx.agent(i).address;
    const ours = target.toLowerCase() === ctx.agent(i).address.toLowerCase();
    const o: ActionOptions = {
      ...opts,
      intent: opts?.intent ?? {
        title: ours ? "Revoke this device's Aster trading key" : `Revoke Aster key ${target}`,
        rows: [
          { label: 'Key', value: target },
          { label: 'Effect', value: ours ? 'It can no longer trade or read. Open orders stay; approve a key again to trade' : 'It can no longer act for this account' },
        ],
        public: ["Aster sees the revocation under this account's address"],
        feePayer: 'No network fee: this is a signature, not a transaction',
        steps: [{ label: 'Revoke key', kind: 'typed-data', functionName: 'DelAgent' }],
      },
    };
    await management(i, 'DELETE', '/fapi/v3/agent', 'DelAgent', [['agentAddress', target], ['asterChain', 'Testnet'], ['user', ctx.address(i)], ['nonce', (await nonce()).toString()]], o);
    if (ours) await forgetAgent(i);
    return { hashes: [], detail: `Revoked key ${target}`, ids: [target] };
  }

  return {
    meta: ASTER_META,
    async state(i) {
      return stateOf(i, await account(i));
    },
    actions: {
      markets,
      account,
      settings,
      fees,
      approveAgent,
      claimMargin,
      setLeverage,
      setMarginType,
      adjustMargin,
      setPositionMode,
      setMultiAssets,
      setPrivacy,
      placeOrder,
      modifyOrder,
      closePosition,
      cancelOrder,
      cancelAll,
      transfer,
      spotMarkets: () => spotMarkets('public'),
      spotAccount,
      enableSpot,
      spotOrder,
      spotCancel,
      history,
      chainBalances,
      deposit,
      withdrawInfo,
      withdraw,
      revokeAgent,
      checkOrder: buildOrder,
      checkSpotOrder: buildSpotOrder,
      async seen(i) {
        const address = ctx.address(i);
        const agent = ctx.agent(i).address;
        return { address, agent, ...seenLines(address, agent, i === MAIN_ACCOUNT), requests: [...(logs.get(address) ?? [])] };
      },
    },
  };
}
