import { erc20Abi, getAddress, hashTypedData, parseAbi, parseUnits, zeroAddress, zeroHash, type TypedDataDefinition } from 'viem';

import type { ActionOptions, Address, Hex, PlannedSignature, SignIntent } from '../api.ts';
import { describeTypedData, type Draft } from '../confirm.ts';
import { testTokenAbi } from './abis.ts';
import { claimTestToken, fmt, NATIVE_BNB, readTokens, testTokenIntent, type TestTokenFaucet, type TokenInfo } from './shared.ts';
import { ProtocolHttpError, type ActionResult, type KnownContract, type ProtocolAdapter, type ProtocolContext, type ProtocolMeta, type ProtocolPosition, type ProtocolState } from './types.ts';

/**
 * Predict.fun on BNB testnet: binary and multi-outcome prediction markets with an off-chain order book and on-chain
 * settlement. A sub-wallet logs in with a signed message (a JWT per sub-wallet, kept in the protocol's encrypted
 * records), signs EIP-712 orders that Predict's API matches, and redeems resolved positions on-chain.
 *
 * Two protocols run side by side during Predict's migration: LEGACY (Polymarket-style CTF exchanges, where every
 * testnet market with liquidity trades today) and PREDICT (one Exchange, a Gateway that needs an API authorization
 * for redeems). A market's protocol comes from its category. Collateral on testnet is Predict's "USDT", really a
 * TrueUSD mock (18 decimals) with a public faucet: the sub-wallet mints its own, so nothing links it to the user.
 *
 * Every request goes through ctx.json (the routed fetch), one sub-wallet per request; every read naming a
 * sub-wallet through ctx.client (unbatched). Every signature passes the confirmation sheet, one per action.
 */

export const PREDICT_API = 'https://api-testnet.predict.fun';
const CHAIN_ID = 97;

// ------------------------------------------------------------------ contracts (chain 97)

export const PREDICT_USDT: TestTokenFaucet = {
  symbol: 'USDT',
  address: getAddress('0xB32171ecD878607FFc4F8FC0bCcE6852BB3149E0'),
  decimals: 18,
  testOnly: true,
  method: 'allocateTo',
  protocol: 'Predict.fun',
};

/** Legacy contracts, per market type. */
const LEGACY = {
  standard: { exchange: getAddress('0x2A6413639BD3d73a20ed8C95F634Ce198ABbd2d7'), ctf: getAddress('0x2827AAef52D71910E8FBad2FfeBC1B6C2DA37743'), adapter: undefined },
  negRisk: { exchange: getAddress('0xd690b2bd441bE36431F6F6639D7Ad351e7B29680'), ctf: getAddress('0x2827AAef52D71910E8FBad2FfeBC1B6C2DA37743'), adapter: getAddress('0x285c1B939380B130D7EBd09467b93faD4BA623Ed') },
  ybStandard: { exchange: getAddress('0x8a6B4Fa700A1e310b106E7a48bAFa29111f66e89'), ctf: getAddress('0x38BF1cbD66d174bb5F3037d7068E708861D68D7f'), adapter: undefined },
  ybNegRisk: { exchange: getAddress('0x95D5113bc50eD201e319101bbca3e0E250662fCC'), ctf: getAddress('0x26e865CbaAe99b62fbF9D18B55c25B5E079A93D5'), adapter: getAddress('0xb74aea04bdeBE912Aa425bC9173F9668e6f11F99') },
} as const;

/** Predict-protocol contracts (one Exchange for every market). */
export const PREDICT_EXCHANGE = getAddress('0x888888aE7C528E2Cff3118c9035AF526829Ddb5D');
export const PREDICT_POSITION = getAddress('0x888888679f1b49EfB69977d4B8a10a488F006086');
export const PREDICT_GATEWAY = getAddress('0x888888Cc78Dd186D233dc9A25E309B2acaBf9411');

export const ctfAbi = parseAbi([
  'function balanceOf(address account, uint256 id) view returns (uint256)',
  'function isApprovedForAll(address account, address operator) view returns (bool)',
  'function setApprovalForAll(address operator, bool approved)',
  'function payoutDenominator(bytes32 conditionId) view returns (uint256)',
  'function redeemPositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] indexSets)',
]);
export const negRiskAdapterAbi = parseAbi(['function redeemPositions(bytes32 _conditionId, uint256[] _amounts)']);
export const predictGatewayAbi = parseAbi([
  'function nonces(address user) view returns (uint256)',
  'function redeem(uint256[][] positionIds, uint256[][] amounts, (uint256 validFrom, uint256 refBlock, uint256 nonce, bytes signature) auth)',
]);
export const predictPositionAbi = parseAbi(['function balanceOf(address account, uint256 id) view returns (uint256)']);
/** Only for naming the exchanges on the sheet (their orders are signed, not called). */
const exchangeAbi = parseAbi(['function hashOrder((uint256 salt, address maker, address signer, address taker, uint256 tokenId, uint256 makerAmount, uint256 takerAmount, uint256 expiration, uint256 nonce, uint256 feeRateBps, uint8 side, uint8 signatureType, bytes signature) order) view returns (bytes32)']);

export const PREDICT_CONTRACTS: KnownContract[] = [
  { address: PREDICT_USDT.address, name: 'Predict.fun test USDT (TUSD)', abi: testTokenAbi },
  { address: LEGACY.standard.exchange, name: 'Predict.fun CTF Exchange', abi: exchangeAbi },
  { address: LEGACY.negRisk.exchange, name: 'Predict.fun NegRisk CTF Exchange', abi: exchangeAbi },
  { address: LEGACY.ybStandard.exchange, name: 'Predict.fun yield-bearing CTF Exchange', abi: exchangeAbi },
  { address: LEGACY.ybNegRisk.exchange, name: 'Predict.fun yield-bearing NegRisk CTF Exchange', abi: exchangeAbi },
  { address: LEGACY.standard.ctf, name: 'Predict.fun ConditionalTokens', abi: ctfAbi },
  { address: LEGACY.ybStandard.ctf, name: 'Predict.fun yield-bearing ConditionalTokens', abi: ctfAbi },
  { address: LEGACY.ybNegRisk.ctf, name: 'Predict.fun NegRisk ConditionalTokens (yield-bearing)', abi: ctfAbi },
  { address: LEGACY.negRisk.adapter, name: 'Predict.fun NegRiskAdapter', abi: negRiskAdapterAbi },
  { address: LEGACY.ybNegRisk.adapter, name: 'Predict.fun yield-bearing NegRiskAdapter', abi: negRiskAdapterAbi },
  { address: PREDICT_EXCHANGE, name: 'Predict.fun Exchange' },
  { address: PREDICT_POSITION, name: 'Predict.fun Position', abi: predictPositionAbi },
  { address: PREDICT_GATEWAY, name: 'Predict.fun Gateway', abi: predictGatewayAbi },
];

export const PREDICT_META: ProtocolMeta = {
  id: 'predictfun',
  name: 'Predict.fun',
  category: 'prediction',
  tab: 'Bet',
  network: 'BNB testnet',
  summary: "Bet on Predict.fun's markets from this sub-wallet",
  notes: [
    'Testnet bets use Predict.fun\'s free test USDT, not your USDC: the sub-wallet mints its own, and winnings can\'t come back through the relay.',
    'Predict.fun sees this sub-wallet as one trader: its login, orders, fills and positions. It does not see your main account.',
    'Most testnet markets are test data. Prices and depth are thin and odd.',
    'A buy must be worth at least 1 USDT. Orders expire after at most 30 days on the new protocol.',
  ],
  contracts: PREDICT_CONTRACTS,
};

// ------------------------------------------------------------------ types

export type PredictProtocol = 'LEGACY' | 'PREDICT';

export interface PredictOutcome {
  name: string;
  /** 1 for the first outcome (Yes), 2 for the second (No). */
  indexSet: number;
  /** The outcome token: `tokenId` of a legacy order, `positionId` of a Predict order. A decimal string (it exceeds JS numbers). */
  tokenId: string;
  bestBid: number | null;
  bestAsk: number | null;
}

export interface PredictMarket {
  id: number;
  title: string;
  question: string;
  categorySlug: string;
  protocol: PredictProtocol;
  isNegRisk: boolean;
  isYieldBearing: boolean;
  /** Taker fee in basis points (makers pay nothing on legacy markets). */
  feeRateBps: number;
  makerFeeBps: number;
  feeExponent: number;
  /** Price decimals: 2 (steps of 0.01) or 3. */
  decimalPrecision: number;
  /** OPEN, MATCHING_NOT_ENABLED (post-only only), CLOSED… */
  tradingStatus: string;
  /** REGISTERED, RESOLVED… */
  status: string;
  conditionId: Hex;
  outcomes: PredictOutcome[];
  volume24hUsd: number | null;
  liquidityUsd: number | null;
  imageUrl?: string;
  /** The winning outcome's indexSet once resolved. */
  winner?: number;
}

/** Price levels, [price 0..1, shares], for one outcome. Asks ascending, bids descending. */
export interface PredictBook {
  asks: [number, number][];
  bids: [number, number][];
  at: number;
}

export interface PredictOrderInput {
  marketId: number;
  /** Index into market.outcomes (0 = Yes, 1 = No on a binary market). */
  outcome: number;
  side: 'buy' | 'sell';
  type: 'limit' | 'market';
  /** Limit orders: the price per share, above 0 and below 1. */
  price?: number;
  /** Limit orders, and market sells: the number of shares. */
  shares?: number;
  /** Market buys: the most test USDT to spend. */
  spend?: number;
  /** Market orders, default 200 (2%). */
  slippageBps?: number;
  /** Limit orders: only add liquidity (needed while a market's matching is off). */
  postOnly?: boolean;
  /** Limit orders: seconds until it expires (default 7 days, at least 2 min, at most 30 days). */
  expiresIn?: number;
}

/** What an order will sign, in plain units, before the user confirms. */
export interface PredictOrderQuote {
  market: PredictMarket;
  outcome: PredictOutcome;
  side: 'buy' | 'sell';
  type: 'limit' | 'market';
  /** wei (1e18 = 1.00). For a market order, the average price expected from the book. */
  pricePerShare: bigint;
  /** The worst price of a market order. */
  lastPrice: bigint;
  makerAmount: bigint;
  takerAmount: bigint;
  /** Shares the order is for, in wei. */
  shares: bigint;
  /** A buy's most USDT (with a Predict-protocol fee on top); a sell's least USDT. In wei. */
  usdt: bigint;
  /** The most the fee could be, in wei of USDT. */
  maxFee: bigint;
  slippageBps: number;
  isMinAmountOut: boolean;
  expiration: bigint;
  exchange: Address;
}

export interface PredictOrder {
  id: string;
  hash: Hex;
  marketId: number;
  question?: string;
  outcome?: string;
  side: 'buy' | 'sell';
  /** 0..1 */
  price: number;
  /** Shares, plain number. */
  shares: number;
  filled: number;
  status: string;
  protocol: PredictProtocol;
  strategy?: string;
  /** The outcome token. */
  tokenId?: string;
}

export interface PredictPosition {
  marketId: number;
  question: string;
  outcome: string;
  indexSet: number;
  tokenId: string;
  conditionId: Hex;
  protocol: PredictProtocol;
  isNegRisk: boolean;
  isYieldBearing: boolean;
  /** Shares in wei. */
  amount: bigint;
  valueUsd: number | null;
  averagePrice: number | null;
  pnlUsd: number | null;
  /** The market resolved; `won` says whether this outcome won (null when it isn't known). */
  resolved: boolean;
  won: boolean | null;
}

export interface PredictFunActions {
  /** Open markets with something in their book, most traded first. Address-free (shared routed fetch). */
  markets(opts?: { cursor?: string; search?: string; all?: boolean; signal?: AbortSignal }): Promise<{ markets: PredictMarket[]; cursor?: string }>;
  market(id: number, signal?: AbortSignal): Promise<PredictMarket>;
  /** One outcome's book (outcome 1 is the second outcome: Predict stores the first one's prices). */
  orderbook(marketId: number, outcome: number, signal?: AbortSignal): Promise<PredictBook>;
  /** What an order would sign. */
  quote(input: PredictOrderInput, signal?: AbortSignal): Promise<PredictOrderQuote>;
  /** Whether the sub-wallet has a JWT that hasn't expired. */
  isLoggedIn(subWallet: number): Promise<boolean>;
  /** Signs Predict's login message (accepting its terms) and keeps the JWT, 24 hours. */
  login(subWallet: number, opts?: ActionOptions): Promise<ActionResult>;
  /** Forgets the sub-wallet's JWT on this device. */
  logout(subWallet: number): Promise<void>;
  /** Mints Predict's free test USDT to the sub-wallet (public faucet). Amount in wei (18 decimals). */
  getTestUsdt(subWallet: number, amount: bigint, opts?: ActionOptions): Promise<ActionResult>;
  /** Logs in if needed, approves exactly what the order needs, signs the order and sends it. One sheet. */
  placeOrder(subWallet: number, input: PredictOrderInput, opts?: ActionOptions): Promise<ActionResult & { orderId: string; orderHash: Hex }>;
  /** The sub-wallet's open orders (empty while logged out). */
  orders(subWallet: number, opts?: { all?: boolean; signal?: AbortSignal }): Promise<PredictOrder[]>;
  /** Takes an order off Predict's book (free, through the API; nothing is signed). */
  cancelOrder(subWallet: number, order: { id: string; protocol: PredictProtocol }, opts?: ActionOptions): Promise<ActionResult>;
  /** The sub-wallet's positions, resolved ones included. */
  positions(subWallet: number, signal?: AbortSignal): Promise<PredictPosition[]>;
  /** Redeems a resolved position for its payout in test USDT. */
  redeem(subWallet: number, position: PredictPosition, opts?: ActionOptions): Promise<ActionResult>;
}

// ------------------------------------------------------------------ pure helpers (shared with the mock and tests)

const WEI = 10n ** 18n;
const ZERO32 = zeroHash;

/** Keeps the `digits` most significant digits (as Predict's SDK does before computing amounts). */
export function retainSignificant(n: bigint, digits: number): bigint {
  if (n <= 0n) return n;
  const len = n.toString().length;
  if (len <= digits) return n;
  const f = 10n ** BigInt(len - digits);
  return (n / f) * f;
}

/** A price 0..1 to wei, rounded to the market's decimals. */
export function priceWei(price: number, decimals: number): bigint {
  if (!Number.isFinite(price) || price <= 0 || price >= 1) throw new Error('Pick a price above 0 and below 1');
  const steps = Math.round(price * 10 ** decimals);
  if (steps <= 0 || steps >= 10 ** decimals) throw new Error(`Pick a price between ${1 / 10 ** decimals} and ${1 - 1 / 10 ** decimals}`);
  return BigInt(steps) * 10n ** BigInt(18 - decimals);
}

/** Shares to wei, to 2 decimals (so price × shares always divides 1e18), 5 significant digits. */
export function sharesWei(shares: number): bigint {
  if (!Number.isFinite(shares) || shares <= 0) throw new Error('Enter a number of shares');
  return retainSignificant(parseUnits(shares.toFixed(2), 18), 5);
}

export const num = (wei: bigint) => Number(wei) / 1e18;

/** The book for one outcome: Predict stores the first outcome's prices; the second's are 1 − p, sides swapped. */
export function bookFor(raw: { asks: [number, number][]; bids: [number, number][] }, outcome: number): PredictBook {
  const flip = (p: number) => Math.round((1 - p) * 1e6) / 1e6;
  if (outcome === 0) return { asks: [...raw.asks].sort((a, b) => a[0] - b[0]), bids: [...raw.bids].sort((a, b) => b[0] - a[0]), at: Date.now() };
  return {
    asks: raw.bids.map(([p, q]): [number, number] => [flip(p), q]).sort((a, b) => a[0] - b[0]),
    bids: raw.asks.map(([p, q]): [number, number] => [flip(p), q]).sort((a, b) => b[0] - a[0]),
    at: Date.now(),
  };
}

/** A JSON number (a price or a size) to wei, from its shortest decimal form (0.63, not 0.630000000000000004). */
const toWei = (x: number) => {
  const t = String(x);
  return parseUnits(/e/i.test(t) ? x.toFixed(18).replace(/\.?0+$/, '') || '0' : t, 18);
};

/** Walks `levels` for `qty` shares: total cost (sum price × qty, in wei²), shares found, worst price. */
function walk(levels: [number, number][], qty: bigint) {
  let cost = 0n;
  let got = 0n;
  let last = 0n;
  for (const [p, q] of levels) {
    if (got >= qty) break;
    const pw = toWei(p);
    const take = qty - got < toWei(q) ? qty - got : toWei(q);
    cost += pw * take;
    got += take;
    last = pw;
  }
  return { cost, got, last };
}

/** Shares a market buy of `spend` wei buys from `asks`. */
function sharesForSpend(asks: [number, number][], spend: bigint): bigint {
  let left = spend;
  let shares = 0n;
  for (const [p, q] of asks) {
    if (left <= 0n) break;
    const pw = toWei(p);
    const qw = toWei(q);
    const tier = (pw * qw) / WEI;
    if (tier <= left) {
      shares += qw;
      left -= tier;
    } else {
      shares += (left * WEI) / pw;
      left = 0n;
    }
  }
  return retainSignificant(shares, 5);
}

/** The most fee an order can pay, in USDT wei. */
export function maxFeeOf(m: PredictMarket, side: 'buy' | 'sell', usdt: bigint, price: bigint): bigint {
  const rate = BigInt(m.feeRateBps);
  if (m.protocol === 'LEGACY') {
    // Taken from what the taker receives: shares on a buy, USDT on a sell. min(p, 1 − p) × shares × rate.
    const p = price < WEI - price ? price : WEI - price;
    return price > 0n ? (((usdt * p) / price) * rate) / 10_000n : 0n;
  }
  // Predict protocol: rate × (p(1 − p))^e × shares ≤ rate × p × shares, paid on top of a bid.
  return (usdt * rate) / 10_000n;
}

/** Order amounts from the input, the market and (for market orders) the outcome's book. */
export function computeQuote(m: PredictMarket, input: PredictOrderInput, book: PredictBook | undefined, exchange: Address, now = Date.now()): PredictOrderQuote {
  const outcome = m.outcomes[input.outcome];
  if (!outcome) throw new Error('No such outcome');
  const slippage = input.type === 'market' ? Math.max(0, Math.min(5000, Math.round(input.slippageBps ?? 200))) : 0;
  const nowS = BigInt(Math.floor(now / 1000));
  let q: Omit<PredictOrderQuote, 'market' | 'outcome' | 'side' | 'type' | 'maxFee' | 'expiration' | 'exchange'>;
  if (input.type === 'limit') {
    const price = priceWei(input.price ?? NaN, m.decimalPrecision);
    const shares = sharesWei(input.shares ?? NaN);
    if (shares < 10n ** 16n) throw new Error('At least 0.01 share');
    const usdt = (price * shares) / WEI;
    q = input.side === 'buy'
      ? { pricePerShare: price, lastPrice: price, makerAmount: usdt, takerAmount: shares, shares, usdt, slippageBps: 0, isMinAmountOut: false }
      : { pricePerShare: price, lastPrice: price, makerAmount: shares, takerAmount: usdt, shares, usdt, slippageBps: 0, isMinAmountOut: false };
  } else {
    if (!book) throw new Error('No order book');
    const bps = BigInt(slippage);
    if (input.side === 'buy') {
      const spend = parseUnits(String(input.spend ?? 0), 18);
      if (spend < WEI) throw new Error('A buy must be worth at least 1 USDT');
      if (book.asks.length === 0) throw new Error('Nobody is selling this outcome right now');
      const qty = sharesForSpend(book.asks, spend);
      const { cost, got, last } = walk(book.asks, qty);
      if (got === 0n || last === 0n) throw new Error('Nobody is selling this outcome right now');
      // As Predict's SDK with isMinAmountOut: pay the expected cost, accept fewer shares by the slippage.
      const makerAmount = cost / WEI;
      const signedShares = (cost / last) as bigint;
      const takerAmount = (signedShares * (10_000n - bps)) / 10_000n;
      q = { pricePerShare: cost / got, lastPrice: last, makerAmount, takerAmount, shares: got, usdt: makerAmount, slippageBps: slippage, isMinAmountOut: true };
    } else {
      const qty = sharesWei(input.shares ?? NaN);
      if (book.bids.length === 0) throw new Error('Nobody is buying this outcome right now');
      const { cost, got, last } = walk(book.bids, qty);
      if (got < qty) throw new Error(`The book only takes ${fmt(got, 18, 2)} shares right now`);
      const base = (last * got) / WEI;
      const takerAmount = (base * (10_000n - bps)) / 10_000n;
      q = { pricePerShare: cost / got, lastPrice: last, makerAmount: got, takerAmount, shares: got, usdt: takerAmount, slippageBps: slippage, isMinAmountOut: false };
    }
  }
  if (input.side === 'buy' && q.usdt < WEI) throw new Error('A buy must be worth at least 1 USDT');
  if (input.side === 'sell' && input.type === 'limit' && q.shares < WEI) throw new Error('A limit sell must be at least 1 share');
  const lifetime = input.type === 'market' ? 300 : Math.max(180, Math.min(30 * 86_400 - 60, Math.round(input.expiresIn ?? 7 * 86_400)));
  return { ...q, market: m, outcome, side: input.side, type: input.type, maxFee: maxFeeOf(m, input.side, q.usdt, q.pricePerShare || q.lastPrice), expiration: nowS + BigInt(lifetime), exchange };
}

/** The exchange an order is signed for. */
export function exchangeOf(m: Pick<PredictMarket, 'protocol' | 'isNegRisk' | 'isYieldBearing'>): Address {
  return m.protocol === 'PREDICT' ? PREDICT_EXCHANGE : legacySet(m).exchange;
}

function legacySet(m: { isNegRisk: boolean; isYieldBearing: boolean }) {
  return m.isYieldBearing ? (m.isNegRisk ? LEGACY.ybNegRisk : LEGACY.ybStandard) : m.isNegRisk ? LEGACY.negRisk : LEGACY.standard;
}

const LEGACY_ORDER_TYPES = {
  Order: [
    { name: 'salt', type: 'uint256' },
    { name: 'maker', type: 'address' },
    { name: 'signer', type: 'address' },
    { name: 'taker', type: 'address' },
    { name: 'tokenId', type: 'uint256' },
    { name: 'makerAmount', type: 'uint256' },
    { name: 'takerAmount', type: 'uint256' },
    { name: 'expiration', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'feeRateBps', type: 'uint256' },
    { name: 'side', type: 'uint8' },
    { name: 'signatureType', type: 'uint8' },
  ],
} as const;

const PREDICT_ORDER_TYPES = {
  Order: [
    { name: 'salt', type: 'uint256' },
    { name: 'maker', type: 'address' },
    { name: 'positionId', type: 'uint256' },
    { name: 'makerAmount', type: 'uint256' },
    { name: 'takerAmount', type: 'uint256' },
    { name: 'side', type: 'uint8' },
    { name: 'expiration', type: 'uint256' },
    { name: 'builder', type: 'bytes32' },
  ],
} as const;

/** A random salt below 2^63. */
export function randomSalt(): bigint {
  const b = new BigUint64Array(1);
  globalThis.crypto.getRandomValues(b);
  return b[0]! >> 1n;
}

/** The EIP-712 order for a quote. */
export function orderTypedData(q: PredictOrderQuote, maker: Address, salt = randomSalt()): TypedDataDefinition {
  const side = q.side === 'buy' ? 0 : 1;
  if (q.market.protocol === 'PREDICT') {
    return {
      domain: { name: 'predict.fun Exchange', version: '1', chainId: CHAIN_ID, verifyingContract: q.exchange },
      types: PREDICT_ORDER_TYPES,
      primaryType: 'Order',
      message: { salt, maker, positionId: BigInt(q.outcome.tokenId), makerAmount: q.makerAmount, takerAmount: q.takerAmount, side, expiration: q.expiration, builder: ZERO32 },
    };
  }
  return {
    domain: { name: 'predict.fun CTF Exchange', version: '1', chainId: CHAIN_ID, verifyingContract: q.exchange },
    types: LEGACY_ORDER_TYPES,
    primaryType: 'Order',
    message: {
      salt,
      maker,
      signer: maker,
      taker: zeroAddress,
      tokenId: BigInt(q.outcome.tokenId),
      makerAmount: q.makerAmount,
      takerAmount: q.takerAmount,
      expiration: q.expiration,
      nonce: 0n,
      feeRateBps: BigInt(q.market.feeRateBps),
      side,
      signatureType: 0,
    },
  };
}

const usd = (wei: bigint, max = 2) => `${fmt(wei, 18, max)} USDT`;
const pct = (wei: bigint) => `${(num(wei) * 100).toFixed(1)}¢`;
const timeOf = (s: bigint) => new Date(Number(s) * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

/** The sheet's readable rows for an order, shown before the raw signed fields. */
export function orderRows(q: PredictOrderQuote): { name: string; value: string }[] {
  const buy = q.side === 'buy';
  return [
    { name: 'Market', value: q.market.question },
    { name: 'Outcome', value: q.outcome.name },
    { name: 'Side', value: `${buy ? 'Buy' : 'Sell'} (${q.type === 'limit' ? 'limit' : 'market'} order)` },
    { name: q.type === 'limit' ? 'Price' : 'Average price', value: `${pct(q.pricePerShare)} per share` },
    { name: 'Shares', value: `${buy && q.isMinAmountOut ? 'at least ' : ''}${fmt(buy ? q.takerAmount : q.makerAmount, 18, 2)}` },
    { name: buy ? 'Pays' : 'Receives at least', value: usd(q.usdt, 4) },
    { name: 'Fee', value: q.market.protocol === 'LEGACY' ? `up to ${usd(q.maxFee, 4)} (${q.market.feeRateBps / 100}% taker fee; nothing when it rests as a maker)` : `up to ${usd(q.maxFee, 4)} on top` },
    { name: 'Expires', value: timeOf(q.expiration) },
    { name: 'Settles on', value: `${q.market.protocol === 'LEGACY' ? 'Predict.fun legacy exchange' : 'Predict.fun Exchange'} ${q.exchange}` },
  ];
}

/** "Buy 10 Yes at 40¢" */
export function orderTitle(q: PredictOrderQuote): string {
  const shares = fmt(q.side === 'buy' ? (q.isMinAmountOut ? q.takerAmount : q.shares) : q.makerAmount, 18, 2);
  return q.type === 'limit'
    ? `${q.side === 'buy' ? 'Buy' : 'Sell'} ${shares} ${q.outcome.name} at ${pct(q.pricePerShare)}`
    : q.side === 'buy'
      ? `Buy ${q.outcome.name} for ${usd(q.usdt, 4)}`
      : `Sell ${shares} ${q.outcome.name}`;
}

const LOGIN_STEP: PlannedSignature = { label: 'Log in to Predict.fun', kind: 'message', functionName: 'personal_sign', optional: true };

/** The planned signatures of an order. */
export function orderSteps(q: Pick<PredictOrderQuote, 'side' | 'market' | 'exchange'>): PlannedSignature[] {
  const steps: PlannedSignature[] = [LOGIN_STEP];
  if (q.side === 'buy') steps.push({ label: 'Allow the exchange to take the test USDT', functionName: 'approve', contract: PREDICT_USDT.address, optional: true });
  else if (q.market.protocol === 'LEGACY') {
    const set = legacySet(q.market);
    steps.push({ label: 'Allow the exchange to move your shares', functionName: 'setApprovalForAll', contract: set.ctf, optional: true, repeat: set.adapter ? 2 : 1 });
  }
  steps.push({ label: 'Sign the order', kind: 'typed-data', functionName: 'Order', contract: q.exchange });
  return steps;
}

/** The sheet for placing an order. */
export function orderIntent(q: PredictOrderQuote, wallet: { label?: string; address: Address }): SignIntent {
  return {
    title: orderTitle(q),
    rows: [
      ...orderRows(q).map((r) => ({ label: r.name, value: r.value })),
      { label: 'From', value: wallet.label ? `${wallet.label} · ${wallet.address}` : wallet.address },
    ],
    private: ['That this sub-wallet is yours: the relay funded it, and it minted its own test USDT'],
    public: [
      'Predict.fun sees the order, and this sub-wallet as its maker (it logs in with a signature)',
      'A fill settles on-chain: the trade, the shares and the sub-wallet\'s balances are public',
    ],
    feePayer: 'No network fee for the order itself; an approval is paid by the sub-wallet, in BNB',
    steps: orderSteps(q),
  };
}

/** A JWT's expiry (ms), from its payload; undefined when unreadable. */
export function jwtExpiry(token: string): number | undefined {
  try {
    const part = token.split('.')[1];
    if (!part) return undefined;
    const json = JSON.parse(globalThis.atob(part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '='))) as { exp?: number };
    return typeof json.exp === 'number' ? json.exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

// ------------------------------------------------------------------ API shapes

interface ApiOutcome {
  name: string;
  indexSet: number;
  onChainId?: string;
  positionId?: string;
  status?: string | null;
  bestBid?: { price: number; size: number } | null;
  bestAsk?: { price: number; size: number } | null;
}
interface ApiMarket {
  id: number;
  title: string;
  question: string;
  categorySlug: string;
  imageUrl?: string;
  tradingStatus: string;
  status: string;
  isNegRisk: boolean;
  isYieldBearing: boolean;
  feeRateBps: number;
  makerFeeBps?: number;
  feeExponent?: number;
  decimalPrecision?: number;
  conditionId: Hex;
  resolution?: { indexSet?: number; name?: string } | null;
  outcomes: ApiOutcome[];
  stats?: { volume24hUsd?: number; totalLiquidityUsd?: number } | null;
}
interface ApiOrderData {
  id: string;
  marketId: number;
  amount?: string;
  amountFilled?: string;
  isNegRisk?: boolean;
  isYieldBearing?: boolean;
  strategy?: string;
  status: string;
  /** Legacy (/v1/orders): the signed order. */
  order?: { hash: Hex; side: number; makerAmount: string; takerAmount: string; tokenId?: string; positionId?: string };
  /** Predict protocol (/v2/orders): flat fields. */
  hash?: Hex;
  side?: 'BID' | 'ASK';
  positionId?: string;
  timeInForce?: string;
  price?: string;
}
interface ApiPosition {
  id?: string;
  market: ApiMarket;
  outcome: ApiOutcome;
  amount: string;
  valueUsd?: number | string | null;
  averageBuyPriceUsd?: number | string | null;
  pnlUsd?: number | string | null;
}

const n = (v: unknown): number | null => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

export function toMarket(a: ApiMarket, protocol: PredictProtocol): PredictMarket {
  const winner = a.resolution?.indexSet ?? a.outcomes.find((o) => o.status === 'WON')?.indexSet;
  return {
    id: a.id,
    title: a.title,
    question: a.question,
    categorySlug: a.categorySlug,
    protocol,
    isNegRisk: !!a.isNegRisk,
    isYieldBearing: !!a.isYieldBearing,
    feeRateBps: a.feeRateBps,
    makerFeeBps: a.makerFeeBps ?? 0,
    feeExponent: a.feeExponent ?? 1,
    decimalPrecision: a.decimalPrecision ?? 2,
    tradingStatus: a.tradingStatus,
    status: a.status,
    conditionId: a.conditionId,
    outcomes: a.outcomes.map((o) => ({ name: o.name, indexSet: o.indexSet, tokenId: String((protocol === 'PREDICT' ? o.positionId : o.onChainId) ?? o.onChainId ?? o.positionId), bestBid: o.bestBid?.price ?? null, bestAsk: o.bestAsk?.price ?? null })),
    volume24hUsd: n(a.stats?.volume24hUsd),
    liquidityUsd: n(a.stats?.totalLiquidityUsd),
    imageUrl: a.imageUrl,
    winner: winner ?? undefined,
  };
}

/** One page of markets worth showing: tradable, with at least one price in the book. */
const tradable = (m: PredictMarket) => (m.tradingStatus === 'OPEN' || m.tradingStatus === 'MATCHING_NOT_ENABLED') && m.outcomes.some((o) => o.bestAsk !== null || o.bestBid !== null);

/** Readable error for Predict's API answers (their `error` code with `message`). */
function apiError(e: unknown): Error {
  if (e instanceof ProtocolHttpError) {
    const b = e.body as { error?: string; message?: string } | undefined;
    const code = typeof b?.error === 'string' ? b.error : '';
    const map: Record<string, string> = {
      create_order_min_order_value_not_met: 'A buy must be worth at least 1 USDT.',
      create_order_insufficient_collateral_balance: 'Not enough test USDT in this sub-wallet.',
      create_order_insufficient_collateral_allowance: 'The exchange is not allowed to take enough test USDT yet.',
      create_order_insufficient_shares_balance: 'This sub-wallet doesn\'t hold enough shares.',
      create_order_market_not_trading: 'This market is not trading right now.',
      create_order_trading_disabled: 'Matching is off on this market: only post-only limit orders are accepted.',
      create_order_market_orders_disabled: 'Matching is off on this market: market orders are not accepted.',
    };
    const text = map[code] ?? (b?.message ? `${b.message}${code ? ` (${code})` : ''}` : e.message);
    return new Error(`Predict.fun: ${text}`);
  }
  return e instanceof Error ? e : new Error(String(e));
}

// ------------------------------------------------------------------ the live adapter

type Jwts = Record<string, { token: string; until: number }>;

export function createPredictFun(ctx: ProtocolContext): ProtocolAdapter<PredictFunActions> {
  const url = (path: string) => `${PREDICT_API}${path}`;
  /** Address-free reads (markets, categories, books). */
  const get = async <T>(path: string, signal?: AbortSignal) => {
    try {
      return await ctx.json<{ success: boolean; data: T; cursor?: string | null }>(url(path), { signal });
    } catch (e) {
      throw apiError(e);
    }
  };

  // A market's protocol comes from its category; cached for this session (it changes only at a migration).
  const protocols = new Map<string, Promise<PredictProtocol>>();
  const protocolOf = (slug: string, signal?: AbortSignal) => {
    let p = protocols.get(slug);
    if (!p) {
      p = get<{ protocol?: string }>(`/v1/categories/${encodeURIComponent(slug)}`, signal).then((r) => (r.data.protocol === 'PREDICT' ? 'PREDICT' : 'LEGACY'));
      p.catch(() => protocols.delete(slug));
      protocols.set(slug, p);
    }
    return p;
  };
  const withProtocol = async (a: ApiMarket, signal?: AbortSignal) => toMarket(a, await protocolOf(a.categorySlug, signal));

  const names = new Map<number, Promise<PredictMarket>>();
  const marketName = (id: number, signal?: AbortSignal) => {
    let p = names.get(id);
    if (!p) {
      p = market(id, signal);
      p.catch(() => names.delete(id));
      names.set(id, p);
    }
    return p;
  };

  async function market(id: number, signal?: AbortSignal) {
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error('No such market');
    const r = await get<ApiMarket>(`/v1/markets/${id}`, signal);
    return withProtocol(r.data, signal);
  }

  async function orderbook(marketId: number, outcome: number, signal?: AbortSignal) {
    const r = await get<{ asks: [number, number][]; bids: [number, number][] }>(`/v1/markets/${marketId}/orderbook`, signal);
    return bookFor(r.data, outcome);
  }

  async function quote(input: PredictOrderInput, signal?: AbortSignal) {
    const m = await market(input.marketId, signal);
    const book = input.type === 'market' ? await orderbook(m.id, input.outcome, signal) : undefined;
    return computeQuote(m, input, book, exchangeOf(m));
  }

  // ---------------------------------------------------------------- login

  const jwtKey = (sub: number) => getAddress(ctx.address(sub));
  async function token(sub: number): Promise<string | undefined> {
    const all = await ctx.store.load<Jwts>('jwt', {});
    const t = all[jwtKey(sub)];
    return t && t.until > Date.now() + 60_000 ? t.token : undefined;
  }
  async function forget(sub: number) {
    const key = jwtKey(sub);
    await ctx.store.update<Jwts>('jwt', {}, (all) => {
      const { [key]: _drop, ...rest } = all;
      return rest;
    });
  }
  async function login(sub: number, opts?: ActionOptions): Promise<ActionResult> {
    const signer = ctx.address(sub);
    const o: ActionOptions = {
      ...opts,
      intent: opts?.intent ?? {
        title: 'Log in to Predict.fun',
        rows: [{ label: 'As', value: signer }],
        private: ['Your main account and other sub-wallets: this logs in one sub-wallet only'],
        public: ['Predict.fun links its account to this sub-wallet, and records that it accepted its terms'],
        feePayer: 'Nothing to pay: it is a signature, not a transaction',
        steps: [LOGIN_STEP],
      },
    };
    const msg = await get<{ message: string }>('/v1/auth/message', opts?.signal);
    const message = msg.data.message;
    if (typeof message !== 'string' || !/^Please sign this message to log in/.test(message)) throw new Error("Predict.fun sent an unexpected login message; nothing was signed");
    const signature = await ctx.signMessage(sub, message, o);
    let jwt: string;
    try {
      const r = await ctx.json<{ data: { token: string } }>(url('/v1/auth'), { body: { signer, message, signature }, signal: opts?.signal });
      jwt = r.data.token;
    } catch (e) {
      throw apiError(e);
    }
    const until = jwtExpiry(jwt) ?? Date.now() + 23 * 3_600_000;
    const key = jwtKey(sub);
    await ctx.store.update<Jwts>('jwt', {}, (all) => ({ ...all, [key]: { token: jwt, until } }));
    return { hashes: [], detail: 'Logged in to Predict.fun' };
  }

  /** A request with the sub-wallet's JWT; logs in first (inside the same action) when it has none or it expired. */
  async function authed<T>(sub: number, path: string, body: unknown, opts?: ActionOptions, method?: 'GET' | 'POST'): Promise<T> {
    let jwt = await token(sub);
    for (let attempt = 0; ; attempt++) {
      if (!jwt) {
        await login(sub, opts);
        jwt = await token(sub);
      }
      try {
        return await ctx.json<T>(url(path), { method: method ?? (body === undefined ? 'GET' : 'POST'), body, headers: { authorization: `Bearer ${jwt}` }, signal: opts?.signal });
      } catch (e) {
        if (e instanceof ProtocolHttpError && e.status === 401 && attempt === 0) {
          await forget(sub);
          jwt = undefined;
          continue;
        }
        throw apiError(e);
      }
    }
  }

  // ---------------------------------------------------------------- orders

  async function orders(sub: number, o?: { all?: boolean; signal?: AbortSignal }): Promise<PredictOrder[]> {
    const jwt = await token(sub);
    if (!jwt) return [];
    const read = async (path: string, protocol: PredictProtocol, status: 'OPEN' | 'FILLED') => {
      try {
        const r = await ctx.json<{ data: ApiOrderData[] }>(url(`${path}?first=100&status=${status}`), { headers: { authorization: `Bearer ${jwt}` }, signal: o?.signal });
        return (r.data ?? []).map((d) => toOrder(d, protocol));
      } catch (e) {
        if (e instanceof ProtocolHttpError && e.status === 401) {
          await forget(sub);
          return [];
        }
        if (e instanceof ProtocolHttpError && (e.status === 404 || e.status === 410)) return [];
        throw apiError(e);
      }
    };
    // One request at a time, never two sub-wallets in one.
    const out: PredictOrder[] = [];
    for (const status of o?.all ? (['OPEN', 'FILLED'] as const) : (['OPEN'] as const)) {
      for (const [path, protocol] of [['/v1/orders', 'LEGACY'], ['/v2/orders', 'PREDICT']] as const) {
        for (const x of await read(path, protocol, status)) if (!out.some((y) => y.hash === x.hash)) out.push(x);
      }
    }
    // Names from the (address-free) market reads, cached.
    for (const x of out) {
      const m = await marketName(x.marketId, o?.signal).catch(() => undefined);
      if (m) {
        x.question = m.question;
        x.outcome = m.outcomes.find((oc) => oc.tokenId === x.tokenId)?.name;
      }
    }
    return out;
  }

  async function cancelOrder(sub: number, order: { id: string; protocol: PredictProtocol }, opts?: ActionOptions): Promise<ActionResult> {
    const me = ctx.address(sub);
    const intent: SignIntent = opts?.intent ?? {
      title: 'Cancel a Predict.fun order',
      rows: [
        { label: 'Order', value: order.id },
        { label: 'From', value: me },
      ],
      private: ['Your main account'],
      public: ['Predict.fun sees this sub-wallet remove the order'],
      feePayer: 'Free: Predict.fun takes it off its book (its signature stays valid on-chain until it expires)',
      steps: [LOGIN_STEP, { label: 'Remove the order', kind: 'message', functionName: 'Remove order' }],
    };
    const o = { ...opts, intent };
    const draft: Draft = {
      kind: 'message',
      functionName: 'Remove order',
      message: `Remove order ${order.id} from Predict.fun's book`,
      notes: ['Nothing is signed: SNAP! asks Predict.fun\'s API, logged in as this sub-wallet, to remove the order.'],
    };
    await ctx.confirm(sub, draft, o);
    const path = order.protocol === 'PREDICT' ? '/v2/orders/remove' : '/v1/orders/remove';
    const body = order.protocol === 'PREDICT' ? { ids: [order.id] } : { data: { ids: [order.id] } };
    const r = await authed<{ removed?: string[]; noop?: string[]; rejected?: string[] }>(sub, path, body, o);
    if (r.rejected?.includes(order.id)) throw new Error('Predict.fun won\'t remove this order yet (a speed bump locks it for a moment). Try again shortly.');
    return { hashes: [], ids: [order.id], detail: r.noop?.includes(order.id) ? 'The order was already filled or cancelled' : 'Order cancelled' };
  }

  /** Approves the exchange for exactly what this order and the open buys on it need, if it isn't already. */
  async function collateralApproval(sub: number, q: PredictOrderQuote, open: PredictOrder[], opts: ActionOptions): Promise<Hex | undefined> {
    const me = ctx.address(sub);
    const need = q.usdt + (q.market.protocol === 'PREDICT' ? q.maxFee : 0n);
    const reserved = open
      .filter((x) => x.side === 'buy' && x.protocol === q.market.protocol)
      .reduce((s, x) => s + toWei(Math.max(0, x.shares - x.filled) * x.price), 0n);
    const target = need + reserved;
    const balance = await ctx.client.readContract({ address: PREDICT_USDT.address, abi: erc20Abi, functionName: 'balanceOf', args: [me] });
    if (balance < need) throw new Error(`This sub-wallet has ${usd(balance)} of test USDT; the order needs ${usd(need)}. Get test USDT first.`);
    const allowance = await ctx.client.readContract({ address: PREDICT_USDT.address, abi: erc20Abi, functionName: 'allowance', args: [me, q.exchange] });
    if (allowance >= target) return undefined;
    const { hash } = await ctx.send(sub, { address: PREDICT_USDT.address, abi: erc20Abi, functionName: 'approve', args: [q.exchange, target] }, opts);
    return hash;
  }

  /** Legacy sells: the exchange (and a neg-risk market's adapter) may move the sub-wallet's shares. */
  async function shareApprovals(sub: number, q: PredictOrderQuote, opts: ActionOptions): Promise<Hex[]> {
    const me = ctx.address(sub);
    const held = await sharesOf(sub, q.market, q.outcome.tokenId);
    if (held < q.makerAmount) throw new Error(`This sub-wallet holds ${fmt(held, 18, 2)} ${q.outcome.name} shares`);
    if (q.market.protocol === 'PREDICT') return [];
    const set = legacySet(q.market);
    const hashes: Hex[] = [];
    for (const operator of [set.exchange, set.adapter].filter((x): x is Address => !!x)) {
      const ok = await ctx.client.readContract({ address: set.ctf, abi: ctfAbi, functionName: 'isApprovedForAll', args: [me, operator] });
      if (!ok) hashes.push((await ctx.send(sub, { address: set.ctf, abi: ctfAbi, functionName: 'setApprovalForAll', args: [operator, true] }, opts)).hash);
    }
    return hashes;
  }

  async function sharesOf(sub: number, m: Pick<PredictMarket, 'protocol' | 'isNegRisk' | 'isYieldBearing'>, tokenId: string) {
    const me = ctx.address(sub);
    return m.protocol === 'PREDICT'
      ? ctx.client.readContract({ address: PREDICT_POSITION, abi: predictPositionAbi, functionName: 'balanceOf', args: [me, BigInt(tokenId)] })
      : ctx.client.readContract({ address: legacySet(m).ctf, abi: ctfAbi, functionName: 'balanceOf', args: [me, BigInt(tokenId)] });
  }

  async function placeOrder(sub: number, input: PredictOrderInput, opts?: ActionOptions) {
    const me = ctx.address(sub);
    const m0 = await market(input.marketId, opts?.signal);
    if (m0.tradingStatus === 'MATCHING_NOT_ENABLED' && !(input.type === 'limit' && input.postOnly)) {
      throw new Error('Matching is off on this market: only post-only limit orders are accepted.');
    }
    if (m0.tradingStatus !== 'OPEN' && m0.tradingStatus !== 'MATCHING_NOT_ENABLED') throw new Error('This market is not trading right now.');
    const book = input.type === 'market' ? await orderbook(m0.id, input.outcome, opts?.signal) : undefined;
    const q = computeQuote(m0, input, book, exchangeOf(m0));
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? orderIntent(q, { address: me }) };
    const hashes: Hex[] = [];

    // Log in first (the first signature carries the whole plan), then approvals, then the order.
    if (!(await token(sub))) await login(sub, o);
    if (q.side === 'buy') {
      const open = await orders(sub, { signal: opts?.signal }).catch(() => []);
      const h = await collateralApproval(sub, q, open, o);
      if (h) hashes.push(h);
    } else {
      hashes.push(...(await shareApprovals(sub, q, o)));
    }

    const def = orderTypedData(q, me);
    const raw = describeTypedData(def, me);
    const signature = await ctx.signTypedData(sub, def, o, {
      args: [...orderRows(q), ...(raw.args ?? []).map((a) => ({ name: `signed ${a.name}`, value: a.value }))],
      notes: ['Predict.fun matches the order off-chain; a match settles on-chain from this sub-wallet.'],
    });
    const hash = hashTypedData(def);
    const msg = def.message as Record<string, bigint | number | string>;
    const str = (k: string) => String(msg[k]);
    let res: { data?: { orderId?: string; orderHash?: Hex; code?: string } };
    if (q.market.protocol === 'PREDICT') {
      res = await authed(sub, '/v2/orders', {
        order: { salt: str('salt'), maker: me, positionId: str('positionId'), makerAmount: str('makerAmount'), takerAmount: str('takerAmount'), side: Number(msg.side), expiration: Number(msg.expiration), builder: null, signature, hash },
        price: String(q.type === 'limit' ? q.pricePerShare : q.lastPrice),
        timeInForce: q.type === 'limit' ? 'GTD' : 'FOK',
        selfTradePrevention: 'CANCEL_MAKER',
        ...(q.type === 'limit' ? { isPostOnly: !!input.postOnly } : { slippageBps: q.slippageBps, isMinAmountOut: q.isMinAmountOut }),
      }, o);
    } else {
      res = await authed(sub, '/v1/orders', {
        data: {
          order: {
            hash,
            salt: str('salt'),
            maker: me,
            signer: me,
            taker: zeroAddress,
            tokenId: str('tokenId'),
            makerAmount: str('makerAmount'),
            takerAmount: str('takerAmount'),
            expiration: str('expiration'),
            nonce: '0',
            feeRateBps: str('feeRateBps'),
            side: Number(msg.side),
            signatureType: 0,
            signature,
          },
          pricePerShare: String(q.pricePerShare),
          strategy: q.type === 'limit' ? 'LIMIT' : 'MARKET',
          ...(q.type === 'limit' ? (input.postOnly ? { isPostOnly: true } : {}) : { slippageBps: String(q.slippageBps), isMinAmountOut: q.isMinAmountOut }),
        },
      }, o);
    }
    const orderId = String(res.data?.orderId ?? '');
    const orderHash = (res.data?.orderHash ?? hash) as Hex;
    // Keep the signed order: the API does not return it, and an on-chain cancel needs it.
    await ctx.store.update<Record<string, unknown>>('signedOrders', {}, (all) => ({
      ...all,
      [orderHash]: { subWallet: sub, marketId: q.market.id, protocol: q.market.protocol, exchange: q.exchange, message: Object.fromEntries(Object.entries(msg).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v])), signature, at: Date.now() },
    }));
    return { hashes, ids: [orderId], orderId, orderHash, detail: `${orderTitle(q)}: order placed` };
  }

  // ---------------------------------------------------------------- positions

  async function positions(sub: number, signal?: AbortSignal): Promise<PredictPosition[]> {
    const me = ctx.address(sub);
    const read = async (query: string) => {
      const r = await get<ApiPosition[]>(`/v1/positions/${me}?first=100${query}`, signal);
      return r.data ?? [];
    };
    const open = await read('');
    const resolved = await read('&isResolved=true');
    const seen = new Set<string>();
    const out: PredictPosition[] = [];
    for (const p of [...open, ...resolved]) {
      const m = await withProtocol(p.market, signal);
      const tokenId = String((m.protocol === 'PREDICT' ? p.outcome.positionId : p.outcome.onChainId) ?? p.outcome.onChainId ?? p.outcome.positionId);
      if (seen.has(tokenId)) continue;
      seen.add(tokenId);
      const isResolved = m.status === 'RESOLVED' || m.winner !== undefined;
      const won = p.outcome.status === 'WON' ? true : p.outcome.status === 'LOST' ? false : m.winner !== undefined ? m.winner === p.outcome.indexSet : null;
      out.push({
        marketId: m.id,
        question: m.question,
        outcome: p.outcome.name,
        indexSet: p.outcome.indexSet,
        tokenId,
        conditionId: m.conditionId,
        protocol: m.protocol,
        isNegRisk: m.isNegRisk,
        isYieldBearing: m.isYieldBearing,
        amount: BigInt(p.amount),
        valueUsd: n(p.valueUsd),
        averagePrice: n(p.averageBuyPriceUsd),
        pnlUsd: n(p.pnlUsd),
        resolved: isResolved,
        won,
      });
    }
    return out;
  }

  async function redeem(sub: number, p: PredictPosition, opts?: ActionOptions): Promise<ActionResult> {
    const me = ctx.address(sub);
    if (!p.resolved) throw new Error('This market has not resolved yet');
    const held = await sharesOf(sub, p, p.tokenId);
    if (held === 0n) throw new Error('This sub-wallet holds none of these shares');
    const amount = held;
    const title = `Redeem ${fmt(amount, 18, 2)} ${p.outcome} shares`;
    const set = p.protocol === 'LEGACY' ? legacySet(p) : undefined;
    const steps: PlannedSignature[] = p.protocol === 'PREDICT'
      ? [LOGIN_STEP, { label: 'Redeem', functionName: 'redeem', contract: PREDICT_GATEWAY }]
      : p.isNegRisk
        ? [{ label: 'Allow the adapter to burn your shares', functionName: 'setApprovalForAll', contract: set!.ctf, optional: true }, { label: 'Redeem', functionName: 'redeemPositions', contract: set!.adapter }]
        : [{ label: 'Redeem', functionName: 'redeemPositions', contract: set!.ctf }];
    const o: ActionOptions = {
      ...opts,
      intent: opts?.intent ?? {
        title,
        rows: [
          { label: 'Market', value: p.question },
          { label: 'Outcome', value: `${p.outcome}${p.won === true ? ' (won)' : p.won === false ? ' (lost: pays nothing)' : ''}` },
          { label: 'Shares', value: fmt(amount, 18, 4) },
          { label: 'Pays', value: p.won === false ? 'nothing' : 'its payout in test USDT, to this sub-wallet' },
          { label: 'From', value: me },
        ],
        private: ['That this sub-wallet is yours'],
        public: ['The redemption and the payout, at this sub-wallet\'s address'],
        feePayer: 'Paid by the sub-wallet, in BNB',
        steps,
      },
    };
    const hashes: Hex[] = [];
    if (p.protocol === 'PREDICT') {
      // The Gateway needs Predict's authorization, valid about 10 s: the sheet first, then authorize and send at once.
      await ctx.confirm(sub, { kind: 'transaction', contract: { address: PREDICT_GATEWAY, name: 'Predict.fun Gateway' }, functionName: 'redeem', args: [{ name: 'position', value: p.tokenId }, { name: 'amount', value: fmt(amount, 18, 4) }] }, o);
      // One position is one engine group (the engine is bits 240-247 of its id).
      const positionIds = [[p.tokenId]];
      const amounts = [[amount.toString()]];
      for (let attempt = 0; ; attempt++) {
        const auth = await authed<{ data?: { validFrom: string; refBlock: string; nonce: string; signature: Hex } } & { validFrom?: string; refBlock?: string; nonce?: string; signature?: Hex }>(
          sub, '/v1/gateway/authorize/redeem', { positionIds, amounts }, o);
        const a = auth.data ?? (auth as { validFrom: string; refBlock: string; nonce: string; signature: Hex });
        try {
          const { hash } = await ctx.send(sub, {
            address: PREDICT_GATEWAY,
            abi: predictGatewayAbi,
            functionName: 'redeem',
            args: [[[BigInt(p.tokenId)]], [[amount]], { validFrom: BigInt(a.validFrom), refBlock: BigInt(a.refBlock), nonce: BigInt(a.nonce), signature: a.signature }],
          }, { ...o, intent: { title, preConfirmed: true, steps: [{ label: 'Redeem', functionName: 'redeem', contract: PREDICT_GATEWAY, repeat: 3 }] } });
          hashes.push(hash);
          break;
        } catch (e) {
          // The authorization expired on the way (Nym is slow): ask again, at most twice.
          if (attempt < 2 && /Authorizer|InvalidTimestamp|InvalidBlock|expired/i.test(String((e as Error).message))) continue;
          throw e;
        }
      }
    } else if (p.isNegRisk) {
      const ok = await ctx.client.readContract({ address: set!.ctf, abi: ctfAbi, functionName: 'isApprovedForAll', args: [me, set!.adapter!] });
      if (!ok) hashes.push((await ctx.send(sub, { address: set!.ctf, abi: ctfAbi, functionName: 'setApprovalForAll', args: [set!.adapter!, true] }, o)).hash);
      const amounts = p.indexSet === 1 ? [amount, 0n] : [0n, amount];
      hashes.push((await ctx.send(sub, { address: set!.adapter!, abi: negRiskAdapterAbi, functionName: 'redeemPositions', args: [p.conditionId, amounts] }, o)).hash);
    } else {
      hashes.push((await ctx.send(sub, { address: set!.ctf, abi: ctfAbi, functionName: 'redeemPositions', args: [PREDICT_USDT.address, ZERO32, p.conditionId, [BigInt(p.indexSet)]] }, o)).hash);
    }
    return { hashes, detail: `Redeemed ${fmt(amount, 18, 2)} ${p.outcome} shares` };
  }

  // ---------------------------------------------------------------- state

  const TOKENS: TokenInfo[] = [{ symbol: 'USDT', address: PREDICT_USDT.address, decimals: 18, testOnly: true }, NATIVE_BNB];

  async function state(sub: number): Promise<ProtocolState> {
    const address = ctx.address(sub);
    const balances = await readTokens(ctx, sub, TOKENS);
    const alerts: string[] = [];
    const list: ProtocolPosition[] = [];
    try {
      for (const p of await positions(sub)) {
        list.push({
          id: `position:${p.marketId}:${p.tokenId}`,
          label: `${p.question}: ${p.outcome}`,
          kind: 'prediction',
          rows: [
            { label: 'Shares', value: fmt(p.amount, 18, 2) },
            ...(p.averagePrice !== null ? [{ label: 'Average price', value: `${(p.averagePrice * 100).toFixed(1)}¢` }] : []),
            { label: 'Status', value: p.resolved ? (p.won === true ? 'Won: redeem it' : p.won === false ? 'Lost' : 'Resolved') : 'Open' },
          ],
          valueUsd: null,
          pnlUsd: null,
          note: 'Test USDT: worthless, and it cannot come back through the relay',
        });
        if (p.resolved && p.won) alerts.push(`"${p.question}" resolved: redeem your ${p.outcome} shares`);
      }
    } catch (e) {
      alerts.push(`Couldn't read positions from Predict.fun: ${(e as Error).message}`);
    }
    try {
      for (const o of await orders(sub)) {
        list.push({
          id: `order:${o.protocol}:${o.id}`,
          label: `${o.side === 'buy' ? 'Buy' : 'Sell'} ${o.outcome ?? 'order'}${o.question ? `: ${o.question}` : ''}`,
          kind: 'order',
          rows: [
            { label: 'Price', value: `${(o.price * 100).toFixed(1)}¢` },
            { label: 'Shares', value: `${o.filled.toFixed(2)} of ${o.shares.toFixed(2)} filled` },
            { label: 'Status', value: o.status },
          ],
        });
      }
    } catch (e) {
      alerts.push(`Couldn't read orders from Predict.fun: ${(e as Error).message}`);
    }
    return { subWallet: sub, address, balances, positions: list, alerts: alerts.length ? alerts : undefined, at: Date.now() };
  }

  return {
    meta: PREDICT_META,
    state,
    actions: {
      async markets(o) {
        // Predict's search endpoint is down on testnet: a search filters the most traded pages here instead.
        const q = o?.search?.trim().toLowerCase();
        const keep = (a: ApiMarket) => (o?.all || tradable(toMarket(a, 'LEGACY'))) && (!q || `${a.question} ${a.title}`.toLowerCase().includes(q));
        let cursor = o?.cursor;
        const raw: ApiMarket[] = [];
        for (let page = 0; page < (q ? 3 : 1); page++) {
          const params = new URLSearchParams({ status: 'OPEN', first: '100', sort: 'VOLUME_TOTAL_DESC', includeStats: 'true' });
          if (cursor) params.set('after', cursor);
          const r = await get<ApiMarket[]>(`/v1/markets?${params}`, o?.signal);
          raw.push(...(r.data ?? []).filter(keep));
          cursor = r.cursor ?? undefined;
          if (!cursor) break;
        }
        // Protocol per category, one request per new category, in sequence (rate limits).
        const markets: PredictMarket[] = [];
        for (const a of raw) markets.push(await withProtocol(a, o?.signal));
        return { markets, cursor };
      },
      market,
      orderbook,
      quote,
      isLoggedIn: async (sub) => !!(await token(sub)),
      login,
      logout: forget,
      getTestUsdt: async (sub, amount, opts) => {
        if (amount <= 0n || amount > parseUnits('10000', 18)) throw new Error('Pick between 1 and 10,000 test USDT');
        const intent = testTokenIntent(PREDICT_USDT, amount, { address: ctx.address(sub) });
        intent.title = `Get ${fmt(amount, 18)} test USDT from Predict.fun's faucet`;
        intent.rows = [...(intent.rows ?? []), { label: 'Note', value: "Predict.fun's testnet USDT is a TrueUSD mock (TUSD): free, worthless, and not returnable through the relay" }];
        return claimTestToken(ctx, sub, PREDICT_USDT, amount, { ...opts, intent: opts?.intent ?? intent });
      },
      placeOrder,
      orders,
      cancelOrder,
      positions,
      redeem,
    },
  };
}

function toOrder(d: ApiOrderData, protocol: PredictProtocol): PredictOrder {
  const wei = (v: string | undefined) => (v ? Number(BigInt(v) / 10n ** 12n) / 1e6 : 0);
  if (!d.order) {
    // Predict protocol (/v2/orders): flat, side BID or ASK, price in wei.
    return {
      id: String(d.id),
      hash: d.hash!,
      marketId: d.marketId,
      side: d.side === 'ASK' ? 'sell' : 'buy',
      price: d.price ? wei(d.price) : 0,
      shares: wei(d.amount),
      filled: wei(d.amountFilled),
      status: d.status,
      protocol,
      strategy: d.timeInForce,
      tokenId: d.positionId,
    };
  }
  const side = d.order.side === 0 ? 'buy' : 'sell';
  const maker = BigInt(d.order.makerAmount);
  const taker = BigInt(d.order.takerAmount);
  const shares = side === 'buy' ? taker : maker;
  const usdt = side === 'buy' ? maker : taker;
  return {
    id: String(d.id),
    hash: d.order.hash,
    marketId: d.marketId,
    side,
    price: shares > 0n ? Number((usdt * 1_000_000n) / shares) / 1e6 : 0,
    shares: d.amount ? wei(d.amount) : num(shares),
    filled: wei(d.amountFilled),
    status: d.status,
    protocol,
    strategy: d.strategy,
    tokenId: d.order.tokenId ?? d.order.positionId,
  };
}

