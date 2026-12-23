import { erc20Abi, getAddress, hashTypedData, parseAbi, parseUnits, zeroAddress, zeroHash, type TypedDataDefinition } from 'viem';

import type { ActionOptions, Address, Hex, PlannedSignature, SignIntent } from '../api.ts';
import { describeTypedData, type Draft } from '../confirm.ts';
import { testTokenAbi } from './abis.ts';
import { approvalIfShort, approveStep, claimTestToken, fmt, NATIVE_BNB, readTokens, sendAll, spendsOf, testTokenIntent, type TestTokenFaucet, type TokenInfo } from './shared.ts';
import { MAIN_ACCOUNT, ProtocolHttpError, type ActionResult, type AppRoute, type KnownContract, type ProtocolAdapter, type ProtocolContext, type ProtocolMeta, type ProtocolPosition, type ProtocolState, type SubWalletCall } from './types.ts';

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
 * Every request goes through ctx.json with its route named (AppRoute, types.ts): market data that names nobody
 * (markets, categories, tags, books, stats, charts) on the public route, so the markets show even when the Nym exit is
 * down; the login, JWT reads, an account's positions, fills, activity, profile and PnL, and the market reads made for
 * them or inside an account's action, on the account route, one sub-wallet per request. Every read naming a sub-wallet
 * goes through ctx.client (unbatched). Every signature passes the confirmation sheet, one per action.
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
  'function splitPosition(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] partition, uint256 amount)',
  'function mergePositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] partition, uint256 amount)',
]);
export const negRiskAdapterAbi = parseAbi([
  'function redeemPositions(bytes32 _conditionId, uint256[] _amounts)',
  'function splitPosition(bytes32 _conditionId, uint256 _amount)',
  'function mergePositions(bytes32 _conditionId, uint256 _amount)',
  'function convertPositions(bytes32 _marketId, uint256 _indexSet, uint256 _amount)',
  'function getFeeBips(bytes32 _marketId) view returns (uint256)',
  'function getDetermined(bytes32 _marketId) view returns (bool)',
]);
export const predictGatewayAbi = parseAbi([
  'function nonces(address user) view returns (uint256)',
  'function redeem(uint256[][] positionIds, uint256[][] amounts, (uint256 validFrom, uint256 refBlock, uint256 nonce, bytes signature) auth)',
  'function split(uint248 conditionId, uint256 amount, (uint256 validFrom, uint256 refBlock, uint256 nonce, bytes signature) auth)',
  'function merge(uint248 conditionId, uint256 amount, (uint256 validFrom, uint256 refBlock, uint256 nonce, bytes signature) auth)',
  'function convertNo(uint256 positionId, uint256 amount, (uint256 validFrom, uint256 refBlock, uint256 nonce, bytes signature) auth)',
  'function splitIntoYesSet(uint240 categoryId, uint256 amount, (uint256 validFrom, uint256 refBlock, uint256 nonce, bytes signature) auth)',
  'function mergeYesSet(uint240 categoryId, uint256 amount, (uint256 validFrom, uint256 refBlock, uint256 nonce, bytes signature) auth)',
  'function splitIntoNoSet(uint240 categoryId, uint256 amount, (uint256 validFrom, uint256 refBlock, uint256 nonce, bytes signature) auth)',
  'function mergeNoSet(uint240 categoryId, uint256 amount, (uint256 validFrom, uint256 refBlock, uint256 nonce, bytes signature) auth)',
]);
export const predictPositionAbi = parseAbi(['function balanceOf(address account, uint256 id) view returns (uint256)']);
/** The Predict-protocol Exchange: on-chain cancels and the self-exclusion switch (its orders are signed, not called). */
export const predictExchangeAbi = parseAbi([
  'function cancelOrders((uint256 salt, address maker, uint256 positionId, uint256 makerAmount, uint256 takerAmount, uint8 side, uint256 expiration, bytes32 builder, bytes signature)[] orders)',
  'function selfExclude()',
  'function cancelSelfExclusion()',
  'function getSelfExclusion(address user) view returns (uint256)',
  'function getSelfExclusionBlockDelay() view returns (uint16)',
]);
/** The four legacy exchanges: on-chain cancels and the nonce that cancels every order at once. */
export const legacyExchangeAbi = parseAbi([
  'function hashOrder((uint256 salt, address maker, address signer, address taker, uint256 tokenId, uint256 makerAmount, uint256 takerAmount, uint256 expiration, uint256 nonce, uint256 feeRateBps, uint8 side, uint8 signatureType, bytes signature) order) view returns (bytes32)',
  'function cancelOrders((uint256 salt, address maker, address signer, address taker, uint256 tokenId, uint256 makerAmount, uint256 takerAmount, uint256 expiration, uint256 nonce, uint256 feeRateBps, uint8 side, uint8 signatureType, bytes signature)[] orders)',
  'function incrementNonce()',
  'function nonces(address user) view returns (uint256)',
]);

export const PREDICT_CONTRACTS: KnownContract[] = [
  { address: PREDICT_USDT.address, name: 'Predict.fun test USDT (TUSD)', abi: testTokenAbi },
  { address: LEGACY.standard.exchange, name: 'Predict.fun CTF Exchange', abi: legacyExchangeAbi },
  { address: LEGACY.negRisk.exchange, name: 'Predict.fun NegRisk CTF Exchange', abi: legacyExchangeAbi },
  { address: LEGACY.ybStandard.exchange, name: 'Predict.fun yield-bearing CTF Exchange', abi: legacyExchangeAbi },
  { address: LEGACY.ybNegRisk.exchange, name: 'Predict.fun yield-bearing NegRisk CTF Exchange', abi: legacyExchangeAbi },
  { address: LEGACY.standard.ctf, name: 'Predict.fun ConditionalTokens', abi: ctfAbi },
  { address: LEGACY.ybStandard.ctf, name: 'Predict.fun yield-bearing ConditionalTokens', abi: ctfAbi },
  { address: LEGACY.ybNegRisk.ctf, name: 'Predict.fun NegRisk ConditionalTokens (yield-bearing)', abi: ctfAbi },
  { address: LEGACY.negRisk.adapter, name: 'Predict.fun NegRiskAdapter', abi: negRiskAdapterAbi },
  { address: LEGACY.ybNegRisk.adapter, name: 'Predict.fun yield-bearing NegRiskAdapter', abi: negRiskAdapterAbi },
  { address: PREDICT_EXCHANGE, name: 'Predict.fun Exchange', abi: predictExchangeAbi },
  { address: PREDICT_POSITION, name: 'Predict.fun Position', abi: predictPositionAbi },
  { address: PREDICT_GATEWAY, name: 'Predict.fun Gateway', abi: predictGatewayAbi },
];

/** The legacy contracts of a market type: its exchange, the ConditionalTokens holding its shares, and its adapter. */
export const LEGACY_SETS = LEGACY;

export const PREDICT_META: ProtocolMeta = {
  id: 'predictfun',
  name: 'Predict.fun',
  category: 'prediction',
  tab: 'Bet',
  network: 'BNB testnet',
  summary: "Bet on Predict.fun's markets from this account",
  notes: [
    'Testnet bets use Predict.fun\'s free test USDT, not your USDC: the account mints its own, and winnings can\'t come back through the relay.',
    'Predict.fun sees this account as one trader: its login, orders, fills and positions. It does not see your main account.',
    'Most testnet markets are test data. Prices and depth are thin and odd.',
    'A buy must be worth at least 1 USDT. Orders expire after at most 30 days on the new protocol.',
    "Predict.fun's search is down on testnet: a search filters its most traded markets here instead.",
    "On the new protocol, splitting needs Predict.fun's allowlist, and every split, merge, convert or redeem needs its authorization, valid about 10 seconds.",
  ],
  mainNotes: [
    "Testnet bets use Predict.fun's free test USDT, not your USDC: your main address mints its own.",
    'Predict.fun sees your main address as one trader, in public: its login, orders, fills and positions.',
    'Most testnet markets are test data. Prices and depth are thin and odd.',
    'A buy must be worth at least 1 USDT. Orders expire after at most 30 days on the new protocol.',
    "Predict.fun's search is down on testnet: a search filters its most traded markets here instead.",
    "On the new protocol, splitting needs Predict.fun's allowlist, and every split, merge, convert or redeem needs its authorization, valid about 10 seconds.",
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
  /** Since the market opened (null when Predict sent no stats). */
  volumeTotalUsd?: number | null;
  liquidityUsd: number | null;
  imageUrl?: string;
  /** Its category's title, end and tags, when they were read with it (markets(), market()). */
  category?: PredictCategoryInfo;
  /** The winning outcome's indexSet once resolved. */
  winner?: number;
  /** Its place in a negative-risk category (bit `questionIndex` of a legacy convert). */
  questionIndex?: number | null;
  /** What one share of each outcome pays once resolved (1, 0, or 0.5 on a 50-50), by indexSet. */
  payouts?: Record<number, number>;
  resolvedAt?: string | null;
}

/** What a list of markets shows of their category. */
export interface PredictCategoryInfo {
  title: string;
  endsAt: string | null;
  /** DEFAULT, CRYPTO_UP_DOWN, UP_DOWN, SPORTS_MATCH… */
  variant: string | null;
  tags: PredictTag[];
}

/** A category: one question (a binary market) or several linked ones (a negative-risk category). */
export interface PredictCategory {
  id: number;
  slug: string;
  title: string;
  protocol: PredictProtocol;
  isNegRisk: boolean;
  isYieldBearing: boolean;
  /** A negative-risk category's id on-chain (legacy convert, Predict set operations). */
  negRiskOnChainId: Hex | null;
  /** OPEN or RESOLVED. */
  status: string;
  tags: PredictTag[];
  markets: PredictMarket[];
  endsAt: string | null;
  variant?: string | null;
}

export interface PredictTag {
  id: string;
  name: string;
  parentId: string | null;
}

export type PredictSort = 'VOLUME_24H_DESC' | 'VOLUME_TOTAL_DESC' | 'CHANCE_24H_CHANGE_DESC' | 'VOLUME_24H_CHANGE_DESC';

/** One step of a market's resolution, oldest first. */
export interface PredictResolutionStep {
  /** REGISTERED, PRICE_PROPOSED, PRICE_DISPUTED, PAUSED, UNPAUSED, RESOLVED, REMOVED. */
  status: string;
  /** Plain words, e.g. "Result proposed: Yes". */
  label: string;
  at: string;
  tx?: Hex;
}

/** Where a market stands, in plain words. */
export interface PredictResolution {
  status: string;
  /** e.g. "Open: trading until it resolves", "Resolved: Yes won". */
  summary: string;
  steps: PredictResolutionStep[];
  /** The winning outcome's name once resolved (undefined on a 50-50 or while open). */
  winner?: string;
  redeemable: boolean;
}

export interface PredictMarketInfo {
  market: PredictMarket;
  stats: { volume24hUsd: number | null; volumeTotalUsd: number | null; liquidityUsd: number | null } | null;
  lastSale: { outcome: string; price: number; side: 'buy' | 'sell' } | null;
  resolution: PredictResolution;
  /** The market's bulletin board (clarifications posted by Predict.fun), newest first. */
  updates: { content: string; at: string }[];
}

/** The first outcome's chance (0..1) over time. */
export interface PredictHistory {
  points: { t: number; chance: number }[];
  period: '1d' | '7d' | '30d' | 'all';
}

/** One fill the sub-wallet took part in. */
export interface PredictTrade {
  marketId: number;
  question?: string;
  outcome?: string;
  side: 'buy' | 'sell';
  role: 'taker' | 'maker';
  /** Shares, plain number. */
  shares: number;
  /** 0..1 */
  price: number;
  fee: { amount: number; in: 'USDT' | 'shares' };
  at: number;
  tx?: Hex;
  protocol: PredictProtocol;
}

/** One entry of the sub-wallet's history: orders, fills, splits, merges, conversions, redemptions. */
export interface PredictActivity {
  /** CREATE, MATCH_SUCCESS, CANCEL, CANCEL_ONCHAIN, SPLIT, MERGE, CONVERT, REDEEM, YES_SET_SPLIT… */
  kind: string;
  /** Plain words, e.g. "Split 5 test USDT into Yes and No". */
  label: string;
  marketId?: number;
  question?: string;
  outcome?: string;
  shares?: number;
  price?: number;
  at: number;
  tx?: Hex;
  protocol: PredictProtocol;
}

/** Predict.fun's public profile of the sub-wallet (made at its first login). */
export interface PredictProfile {
  name: string | null;
  points: number | null;
  rank: number | null;
}

/** A negative-risk category's set operations (Predict protocol). */
export type PredictSetOp = 'SPLIT_YES_SET' | 'MERGE_YES_SET' | 'SPLIT_NO_SET' | 'MERGE_NO_SET';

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
  /** A market order: how far its average price is from the best price, 0..1 (0 for a limit order). */
  priceImpact: number;
}

/** The most a market order may move from the best price (thin testnet books): bigger ones are refused. */
export const MAX_PRICE_IMPACT = 0.1;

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
  /** What one share pays once resolved (1, 0, or 0.5 on a 50-50); null while open or unknown. */
  payout: number | null;
  /** The market's category (for converts and set operations). */
  categorySlug?: string;
}

export interface PredictSplitInput {
  marketId: number;
  /** Test USDT to split (a split) or shares of each outcome to merge (a merge), in wei. */
  amount: bigint;
}

export interface PredictConvertInput {
  categorySlug: string;
  /** The markets whose No shares to convert (legacy: one or more; new protocol: exactly one). */
  marketIds: number[];
  /** No shares of each, in wei. */
  amount: bigint;
}

export interface PredictMarketsOptions {
  cursor?: string;
  /** Free text. Predict's search endpoint answers 500 on testnet: then the most traded pages are filtered here. */
  search?: string;
  /** Include markets with an empty book (default: only markets with a price). */
  all?: boolean;
  /** Only markets whose category has this tag (from tags()). */
  tagId?: string;
  sort?: PredictSort;
  /** e.g. CRYPTO_UP_DOWN for the recurring up/down rounds. */
  variant?: string;
  /** RESOLVED lists resolved markets instead of open ones. */
  status?: 'OPEN' | 'RESOLVED';
  signal?: AbortSignal;
}

export interface PredictFunActions {
  /** Open markets with something in their book, most traded first. Address-free (shared routed fetch). */
  markets(opts?: PredictMarketsOptions): Promise<{ markets: PredictMarket[]; cursor?: string; searchFallback?: boolean }>;
  market(id: number, signal?: AbortSignal): Promise<PredictMarket>;
  /** Categories (events), with their markets and protocol. */
  categories(opts?: { cursor?: string; tagId?: string; status?: 'OPEN' | 'RESOLVED'; signal?: AbortSignal }): Promise<{ categories: PredictCategory[]; cursor?: string }>;
  /** One category with every market (hidden ones too: "No market resolved yes"). */
  category(slug: string, signal?: AbortSignal): Promise<PredictCategory>;
  /** Predict's tags (Crypto, Politics, Sports…), to filter markets and categories. */
  tags(signal?: AbortSignal): Promise<PredictTag[]>;
  /** Stats, last sale, resolution status and bulletin board of one market. */
  marketInfo(id: number, signal?: AbortSignal): Promise<PredictMarketInfo>;
  /** The first outcome's chance over a period. */
  history(id: number, period?: PredictHistory['period'], signal?: AbortSignal): Promise<PredictHistory>;
  /** One outcome's book (outcome 1 is the second outcome: Predict stores the first one's prices). */
  orderbook(marketId: number, outcome: number, signal?: AbortSignal): Promise<PredictBook>;
  /** What an order would sign. */
  quote(input: PredictOrderInput, signal?: AbortSignal): Promise<PredictOrderQuote>;
  /** Predict.fun's public profile of the sub-wallet (null before its first login). */
  profile(subWallet: number, signal?: AbortSignal): Promise<PredictProfile | null>;
  /** The sub-wallet's fills on both protocols, newest first. */
  trades(subWallet: number, signal?: AbortSignal): Promise<PredictTrade[]>;
  /** The sub-wallet's history (orders and fills while logged in; splits, merges, converts and redeems always). */
  activity(subWallet: number, signal?: AbortSignal): Promise<PredictActivity[]>;
  /** Cumulative profit and loss, as Predict.fun computes it (test USDT). */
  pnl(subWallet: number, period?: '1d' | '7d' | '30d' | 'all', signal?: AbortSignal): Promise<{ t: number; pnl: number }[]>;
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
  /** One order's status, by hash (logged in). */
  orderStatus(subWallet: number, order: { hash: Hex; protocol: PredictProtocol }, signal?: AbortSignal): Promise<PredictOrder | null>;
  /** Takes an order off Predict's book (free, through the API; nothing is signed). */
  cancelOrder(subWallet: number, order: { id: string; protocol: PredictProtocol }, opts?: ActionOptions): Promise<ActionResult>;
  /** Takes several orders off the book in one action (one request per protocol). */
  cancelOrders(subWallet: number, orders: { id: string; protocol: PredictProtocol }[], opts?: ActionOptions): Promise<ActionResult>;
  /** Cancels orders on-chain from their stored signatures, so they can never fill (a transaction per exchange). */
  cancelOnChain(subWallet: number, hashes: Hex[], opts?: ActionOptions): Promise<ActionResult>;
  /** Hashes of the orders whose signature this device kept (only those can be cancelled on-chain). */
  signedOrders(subWallet: number): Promise<Hex[]>;
  /** Raises the sub-wallet's nonce on legacy exchanges: every legacy order it signed there stops being valid. */
  cancelAllLegacyOnChain(subWallet: number, opts?: ActionOptions): Promise<ActionResult>;
  /** The sub-wallet's positions, resolved ones included. */
  positions(subWallet: number, signal?: AbortSignal): Promise<PredictPosition[]>;
  /** Redeems a resolved position for its payout in test USDT. */
  redeem(subWallet: number, position: PredictPosition, opts?: ActionOptions): Promise<ActionResult>;
  /** Redeems every resolved position that pays something, in one action. */
  redeemAll(subWallet: number, opts?: ActionOptions): Promise<ActionResult>;
  /** Whether the sub-wallet may split on the new protocol (Predict's allowlist; legacy markets need none). */
  canSplit(subWallet: number, signal?: AbortSignal): Promise<boolean>;
  /** Turns test USDT into the same number of shares of each outcome (1 USDT → 1 Yes + 1 No). */
  split(subWallet: number, input: PredictSplitInput, opts?: ActionOptions): Promise<ActionResult>;
  /** Turns equal Yes and No shares back into test USDT (1 Yes + 1 No → 1 USDT), before or after resolution. */
  merge(subWallet: number, input: PredictSplitInput, opts?: ActionOptions): Promise<ActionResult>;
  /** Negative-risk categories: No shares into Yes shares of every other market (and, on legacy, test USDT). */
  convert(subWallet: number, input: PredictConvertInput, opts?: ActionOptions): Promise<ActionResult>;
  /** Negative-risk categories on the new protocol: split or merge a Yes set or a No set across every market. */
  setOperation(subWallet: number, input: { categorySlug: string; op: PredictSetOp; amount: bigint }, opts?: ActionOptions): Promise<ActionResult>;
  /** The new protocol's self-exclusion: when set, none of the sub-wallet's orders can fill on its Exchange. */
  selfExclusion(subWallet: number): Promise<{ active: boolean; pending: boolean; fromBlock: bigint }>;
  selfExclude(subWallet: number, opts?: ActionOptions): Promise<ActionResult>;
  cancelSelfExclusion(subWallet: number, opts?: ActionOptions): Promise<ActionResult>;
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

/** How far `avg` (wei) is from the best price `best` (0..1), as a fraction of the best price. */
function impactOf(best: number, avg: bigint): number {
  if (best <= 0) return 0;
  return Math.abs(num(avg) - best) / best;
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
      ? { pricePerShare: price, lastPrice: price, makerAmount: usdt, takerAmount: shares, shares, usdt, slippageBps: 0, isMinAmountOut: false, priceImpact: 0 }
      : { pricePerShare: price, lastPrice: price, makerAmount: shares, takerAmount: usdt, shares, usdt, slippageBps: 0, isMinAmountOut: false, priceImpact: 0 };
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
      q = { pricePerShare: cost / got, lastPrice: last, makerAmount, takerAmount, shares: got, usdt: makerAmount, slippageBps: slippage, isMinAmountOut: true, priceImpact: impactOf(book.asks[0]![0], cost / got) };
    } else {
      const qty = sharesWei(input.shares ?? NaN);
      if (book.bids.length === 0) throw new Error('Nobody is buying this outcome right now');
      const { cost, got, last } = walk(book.bids, qty);
      if (got < qty) throw new Error(`The book only takes ${fmt(got, 18, 2)} shares right now`);
      const base = (last * got) / WEI;
      const takerAmount = (base * (10_000n - bps)) / 10_000n;
      q = { pricePerShare: cost / got, lastPrice: last, makerAmount: got, takerAmount, shares: got, usdt: takerAmount, slippageBps: slippage, isMinAmountOut: false, priceImpact: impactOf(book.bids[0]![0], cost / got) };
    }
    if (q.priceImpact > MAX_PRICE_IMPACT) {
      throw new Error(`This order would move the price ${(q.priceImpact * 100).toFixed(0)}% past the best ${input.side === 'buy' ? 'ask' : 'bid'} (most allowed: ${MAX_PRICE_IMPACT * 100}%). Make it smaller or use a limit order.`);
    }
  }
  if (input.side === 'buy' && q.usdt < WEI) throw new Error(input.type === 'market' && (input.spend ?? 0) >= 1 ? 'A buy must be worth at least 1 USDT: shares round down, so spend a little more (1.05 USDT)' : 'A buy must be worth at least 1 USDT');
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
export function orderTypedData(q: PredictOrderQuote, maker: Address, salt = randomSalt(), nonce = 0n): TypedDataDefinition {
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
      nonce,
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
    private: ['That this account is yours: the relay funded it, and it minted its own test USDT'],
    public: [
      'Predict.fun sees the order, and this account as its maker (it logs in with a signature)',
      'A fill settles on-chain: the trade, the shares and the account\'s balances are public',
    ],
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
  payoutPerShare?: number | null;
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
  stats?: { volume24hUsd?: number; volumeTotalUsd?: number; totalLiquidityUsd?: number } | null;
  questionIndex?: number | null;
  resolvedAt?: string | null;
}
interface ApiCategory {
  id: number;
  slug: string;
  title: string;
  protocol?: string;
  isNegRisk: boolean;
  isYieldBearing: boolean;
  negRiskOnChainId?: Hex | null;
  status: string;
  endsAt?: string | null;
  marketVariant?: string | null;
  tags?: { id: string; name: string; parentId?: string | null }[];
  markets: ApiMarket[];
}
/** A legacy fill (/v1/orders/matches): each side with its outcome. */
interface ApiMatchSideV1 {
  quoteType: 'Bid' | 'Ask';
  amount: string;
  price: string;
  outcome?: ApiOutcome;
  signer: Address;
  fee?: { amount: string; type: 'COLLATERAL' | 'SHARES' };
}
interface ApiMatchV1 {
  market?: { id: number; question?: string };
  taker: ApiMatchSideV1;
  makers: ApiMatchSideV1[];
  amountFilled: string;
  priceExecuted: string;
  transactionHash?: Hex;
  executedAt: string;
}
/** A Predict-protocol fill (/v2/orders/matches). */
interface ApiMatchSideV2 {
  amount: string;
  fee: string;
  positionId: string;
  price: string;
  side: 'BID' | 'ASK';
  signer: Address;
}
interface ApiMatchV2 {
  marketId: number;
  taker: ApiMatchSideV2;
  makers: ApiMatchSideV2[];
  transactionHash?: Hex;
  executedAt: string;
}
interface ApiActivityV1 {
  name: string;
  createdAt: string;
  market?: ApiMarket;
  outcome?: ApiOutcome | null;
  order?: { quoteType?: 'Bid' | 'Ask'; amount?: string; price?: string } | null;
  amountFilled?: string | null;
  priceExecuted?: string | null;
  transactionHash?: Hex | null;
}
interface ApiActivityV2 {
  name: string;
  createdAt: string;
  marketId?: number;
  positionId?: string;
  amount?: string;
  price?: string;
  collateralAmount?: string;
  transactionHash?: Hex;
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

/** Wei (decimal string) to a plain number, to 6 decimals. */
const weiNum = (v: string | null | undefined) => (v ? Number(BigInt(v) / 10n ** 12n) / 1e6 : 0);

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
    volumeTotalUsd: n(a.stats?.volumeTotalUsd),
    liquidityUsd: n(a.stats?.totalLiquidityUsd),
    imageUrl: a.imageUrl,
    winner: winner ?? undefined,
    questionIndex: a.questionIndex ?? null,
    payouts: Object.fromEntries(a.outcomes.filter((o) => typeof o.payoutPerShare === 'number').map((o) => [o.indexSet, o.payoutPerShare as number])),
    resolvedAt: a.resolvedAt ?? null,
  };
}

const toTags = (c: Pick<ApiCategory, 'tags'>): PredictTag[] => (c.tags ?? []).map((t) => ({ id: String(t.id), name: t.name, parentId: t.parentId ?? null }));

export function toCategory(c: ApiCategory): PredictCategory {
  const protocol: PredictProtocol = c.protocol === 'PREDICT' ? 'PREDICT' : 'LEGACY';
  return {
    id: c.id,
    slug: c.slug,
    title: c.title,
    protocol,
    isNegRisk: !!c.isNegRisk,
    isYieldBearing: !!c.isYieldBearing,
    negRiskOnChainId: c.negRiskOnChainId ?? null,
    status: c.status,
    tags: toTags(c),
    markets: (c.markets ?? []).map((m) => toMarket({ ...m, categorySlug: m.categorySlug ?? c.slug }, protocol)),
    endsAt: c.endsAt ?? null,
    variant: c.marketVariant ?? null,
  };
}

const STATUS_WORDS: Record<string, string> = {
  REGISTERED: 'Opened for trading',
  PRICE_PROPOSED: 'Result proposed',
  PRICE_DISPUTED: 'Result disputed',
  PAUSED: 'Paused',
  UNPAUSED: 'Unpaused',
  RESOLVED: 'Resolved',
  REMOVED: 'Removed',
};

/** A market's resolution in plain words, from its status and status log. */
export function resolutionOf(m: PredictMarket, logs: { status: string; timestamp: string; transactionHash?: Hex | null; proposedOutcomeLabel?: string | null }[]): PredictResolution {
  const steps = logs.map((l) => ({
    status: l.status,
    label: `${STATUS_WORDS[l.status] ?? l.status}${l.proposedOutcomeLabel ? `: ${l.proposedOutcomeLabel}` : ''}`,
    at: l.timestamp,
    tx: l.transactionHash ?? undefined,
  }));
  const winner = m.winner !== undefined ? m.outcomes.find((o) => o.indexSet === m.winner)?.name : undefined;
  const payouts = Object.values(m.payouts ?? {});
  const fifty = m.status === 'RESOLVED' && payouts.length > 1 && payouts.every((p) => p > 0 && p < 1);
  const summary =
    m.status === 'RESOLVED'
      ? fifty ? 'Resolved 50-50: every share pays half' : `Resolved: ${winner ?? 'one outcome'} won`
      : m.status === 'PRICE_PROPOSED'
        ? `Result proposed${steps.at(-1)?.label.includes(':') ? ` (${steps.at(-1)!.label.split(': ')[1]})` : ''}: final once the dispute window passes`
        : m.status === 'PRICE_DISPUTED'
          ? 'Result disputed: waiting for the oracle to settle it'
          : m.status === 'PAUSED'
            ? 'Paused by Predict.fun'
            : m.tradingStatus === 'MATCHING_NOT_ENABLED'
              ? 'Open, matching off: only post-only limit orders rest on the book'
              : m.tradingStatus === 'CANCEL_ONLY'
                ? 'Cancel only: orders can be removed, not placed'
                : m.tradingStatus === 'CLOSED'
                  ? 'Closed: waiting for the result'
                  : 'Open: trading until it resolves';
  return { status: m.status, summary, steps, winner: fifty ? undefined : winner, redeemable: m.status === 'RESOLVED' };
}

/** One page of markets worth showing: tradable, with at least one price in the book. */
const tradable = (m: PredictMarket) => (m.tradingStatus === 'OPEN' || m.tradingStatus === 'MATCHING_NOT_ENABLED') && m.outcomes.some((o) => o.bestAsk !== null || o.bestBid !== null);

/** Order errors that a few seconds fix: Predict's API reads balances and approvals slightly behind the chain. */
const LAGGING = new Set([
  'create_order_insufficient_collateral_allowance',
  'create_order_insufficient_collateral_balance',
  'create_order_insufficient_shares_balance',
  'create_order_exchange_not_approved',
  'create_order_neg_risk_adapter_not_approved',
]);

/** Readable error for Predict's API answers (their `error` code with `message`). */
function apiError(e: unknown): Error {
  if (e instanceof ProtocolHttpError) {
    const b = e.body as { error?: string; message?: string } | undefined;
    const code = typeof b?.error === 'string' ? b.error : '';
    const map: Record<string, string> = {
      create_order_min_order_value_not_met: 'A buy must be worth at least 1 USDT.',
      create_order_insufficient_collateral_balance: 'Not enough test USDT in this account.',
      create_order_insufficient_collateral_allowance: 'The exchange is not allowed to take enough test USDT yet.',
      create_order_insufficient_shares_balance: 'This account doesn\'t hold enough shares.',
      create_order_market_not_trading: 'This market is not trading right now.',
      create_order_trading_disabled: 'Matching is off on this market: only post-only limit orders are accepted.',
      create_order_market_orders_disabled: 'Matching is off on this market: market orders are not accepted.',
    };
    const text = map[code] ?? (b?.message ? `${b.message}${code ? ` (${code})` : ''}` : e.message);
    return Object.assign(new Error(`Predict.fun: ${text}`), { code, status: e.status });
  }
  return e instanceof Error ? e : new Error(String(e));
}

// ------------------------------------------------------------------ the live adapter

type Jwts = Record<string, { token: string; until: number }>;

/** A signed order kept on this device (the API does not return signatures; an on-chain cancel needs them). */
interface StoredOrder {
  subWallet: number;
  /** The sub-wallet that signed it (records are per wallet; the index alone could be reused). */
  maker?: Address;
  marketId: number;
  protocol: PredictProtocol;
  exchange: Address;
  message: Record<string, string | number>;
  signature: Hex;
  at: number;
}

/** A Gateway authorization from Predict's API (valid about 10 s). */
interface GatewayAuth {
  validFrom: string;
  refBlock: string;
  nonce: string;
  signature: Hex;
}

const SET_FN: Record<PredictSetOp, 'splitIntoYesSet' | 'mergeYesSet' | 'splitIntoNoSet' | 'mergeNoSet'> = {
  SPLIT_YES_SET: 'splitIntoYesSet',
  MERGE_YES_SET: 'mergeYesSet',
  SPLIT_NO_SET: 'splitIntoNoSet',
  MERGE_NO_SET: 'mergeNoSet',
};

/** "Split a Yes set" … for the sheet. */
export const SET_WORDS: Record<PredictSetOp, string> = {
  SPLIT_YES_SET: 'Split test USDT into a Yes share of every market',
  MERGE_YES_SET: 'Merge a Yes share of every market back into test USDT',
  SPLIT_NO_SET: 'Split test USDT into a No share of every market',
  MERGE_NO_SET: 'Merge a No share of every market back into test USDT',
};

/** The markets a set operation spans: every market but "No market resolved yes" (k in Predict's docs). */
export const setMarkets = (c: PredictCategory) => c.markets.filter((m) => !/^no market resolved yes$/i.test(m.question.trim()) && !/^no market resolved yes$/i.test(m.title.trim()));

const ACTIVITY_WORDS: Record<string, string> = {
  CREATE: 'Order placed',
  MATCH_SUCCESS: 'Filled',
  CANCEL: 'Order removed',
  CANCEL_ONCHAIN: 'Order cancelled on-chain',
  INVALIDATE: 'Order invalidated',
  NO_MARKET_MATCH: 'Market order found no match',
  EXPIRED: 'Order expired',
  REJECTED_POST_ONLY: 'Post-only order would have taken: rejected',
  SPLIT: 'Split test USDT into Yes and No',
  MERGE: 'Merged Yes and No into test USDT',
  CONVERT: 'Converted No shares',
  REDEEM: 'Redeemed',
  REFUND: 'Refunded',
  YES_SET_SPLIT: 'Split into a Yes set',
  YES_SET_MERGE: 'Merged a Yes set',
  NO_SET_SPLIT: 'Split into a No set',
  NO_SET_MERGE: 'Merged a No set',
};

export function createPredictFun(ctx: ProtocolContext): ProtocolAdapter<PredictFunActions> {
  const url = (path: string) => `${PREDICT_API}${path}`;
  /**
   * An unauthenticated read on `route`: 'public' for market data browsed in the panel; 'account' when the path names
   * the sub-wallet, or the read is made because of one (its positions' markets, an action's market and book).
   */
  const get = async <T>(route: AppRoute, path: string, signal?: AbortSignal) => {
    try {
      return await ctx.json<{ success: boolean; data: T; cursor?: string | null }>(route, url(path), { signal });
    } catch (e) {
      throw apiError(e);
    }
  };

  // A market's protocol comes from its category; cached for this session (it changes only at a migration), with the
  // category's title, end and tags from the same read.
  type CategoryHead = Pick<ApiCategory, 'protocol'> & Partial<ApiCategory>;
  interface CategoryFacts {
    protocol: PredictProtocol;
    info?: PredictCategoryInfo;
  }
  const facts = (c: CategoryHead): CategoryFacts => ({
    protocol: c.protocol === 'PREDICT' ? 'PREDICT' : 'LEGACY',
    info: c.title ? { title: c.title, endsAt: c.endsAt ?? null, variant: c.marketVariant ?? null, tags: toTags(c) } : undefined,
  });
  const categoryFacts = new Map<string, Promise<CategoryFacts>>();
  const keepFacts = (c: ApiCategory) => void categoryFacts.set(c.slug, Promise.resolve(facts(c)));
  const factsOf = (route: AppRoute, slug: string, signal?: AbortSignal) => {
    let p = categoryFacts.get(slug);
    if (!p) {
      p = get<CategoryHead>(route, `/v1/categories/${encodeURIComponent(slug)}`, signal).then((r) => facts(r.data));
      p.catch(() => categoryFacts.delete(slug));
      categoryFacts.set(slug, p);
    }
    return p;
  };
  const withProtocol = async (route: AppRoute, a: ApiMarket, signal?: AbortSignal): Promise<PredictMarket> => {
    const { protocol, info } = await factsOf(route, a.categorySlug, signal);
    const m = toMarket(a, protocol);
    return info ? { ...m, category: info } : m;
  };

  const names = new Map<number, Promise<PredictMarket>>();
  /** A market's name for an account's order, fill or activity: on the account route (only that account has it). */
  const marketName = (id: number, signal?: AbortSignal) => {
    let p = names.get(id);
    if (!p) {
      p = market('account', id, signal);
      p.catch(() => names.delete(id));
      names.set(id, p);
    }
    return p;
  };

  async function market(route: AppRoute, id: number, signal?: AbortSignal) {
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error('No such market');
    const r = await get<ApiMarket>(route, `/v1/markets/${id}`, signal);
    return withProtocol(route, r.data, signal);
  }

  async function category(route: AppRoute, slug: string, signal?: AbortSignal): Promise<PredictCategory> {
    const r = await get<ApiCategory>(route, `/v1/categories/${encodeURIComponent(slug)}?includeHidden=true`, signal);
    const c = toCategory(r.data);
    keepFacts(r.data);
    return c;
  }

  async function orderbook(route: AppRoute, marketId: number, outcome: number, signal?: AbortSignal) {
    const r = await get<{ asks: [number, number][]; bids: [number, number][] }>(route, `/v1/markets/${marketId}/orderbook`, signal);
    return bookFor(r.data, outcome);
  }

  /** The order ticket's preview (public: it names nobody); placeOrder reads the same on the account route. */
  async function quote(input: PredictOrderInput, signal?: AbortSignal) {
    const m = await market('public', input.marketId, signal);
    const book = input.type === 'market' ? await orderbook('public', m.id, input.outcome, signal) : undefined;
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
        private: ['Your main account and other accounts: this logs in one account only'],
        public: ['Predict.fun links its account to this account, and records that it accepted its terms'],
        feePayer: 'Nothing to pay: it is a signature, not a transaction',
        steps: [LOGIN_STEP],
      },
    };
    // On the account route: it is the first step of this account's login, seconds before the signed POST.
    const msg = await get<{ message: string }>('account', '/v1/auth/message', opts?.signal);
    const message = msg.data.message;
    if (typeof message !== 'string' || !/^Please sign this message to log in/.test(message)) throw new Error("Predict.fun sent an unexpected login message; nothing was signed");
    const signature = await ctx.signMessage(sub, message, o);
    let jwt: string;
    try {
      const r = await ctx.json<{ data: { token: string } }>('account', url('/v1/auth'), { body: { signer, message, signature }, signal: opts?.signal });
      jwt = r.data.token;
    } catch (e) {
      throw apiError(e);
    }
    const until = jwtExpiry(jwt) ?? Date.now() + 23 * 3_600_000;
    const key = jwtKey(sub);
    await ctx.store.update<Jwts>('jwt', {}, (all) => ({ ...all, [key]: { token: jwt, until } }));
    return { hashes: [], detail: 'Logged in to Predict.fun' };
  }
  const ensureLogin = async (sub: number, o: ActionOptions) => {
    if (!(await token(sub))) await login(sub, o);
  };

  /** A request with the sub-wallet's JWT; logs in first (inside the same action) when it has none or it expired. */
  async function authed<T>(sub: number, path: string, body: unknown, opts?: ActionOptions, method?: 'GET' | 'POST'): Promise<T> {
    let jwt = await token(sub);
    for (let attempt = 0; ; attempt++) {
      if (!jwt) {
        await login(sub, opts);
        jwt = await token(sub);
      }
      try {
        return await ctx.json<T>('account', url(path), { method: method ?? (body === undefined ? 'GET' : 'POST'), body, headers: { authorization: `Bearer ${jwt}` }, signal: opts?.signal });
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

  /** A read with the JWT if the sub-wallet has one; undefined when logged out (never logs in by itself). */
  async function readAuthed<T>(sub: number, path: string, signal?: AbortSignal): Promise<T | undefined> {
    const jwt = await token(sub);
    if (!jwt) return undefined;
    try {
      return await ctx.json<T>('account', url(path), { headers: { authorization: `Bearer ${jwt}` }, signal });
    } catch (e) {
      if (e instanceof ProtocolHttpError && e.status === 401) {
        await forget(sub);
        return undefined;
      }
      if (e instanceof ProtocolHttpError && (e.status === 404 || e.status === 410)) return undefined;
      throw apiError(e);
    }
  }

  // ---------------------------------------------------------------- orders

  async function orders(sub: number, o?: { all?: boolean; signal?: AbortSignal }): Promise<PredictOrder[]> {
    if (!(await token(sub))) return [];
    // One request at a time, never two sub-wallets in one.
    const out: PredictOrder[] = [];
    for (const status of o?.all ? (['OPEN', 'FILLED'] as const) : (['OPEN'] as const)) {
      for (const [path, protocol] of [['/v1/orders', 'LEGACY'], ['/v2/orders', 'PREDICT']] as const) {
        const r = await readAuthed<{ data: ApiOrderData[] }>(sub, `${path}?first=100&status=${status}`, o?.signal);
        for (const x of (r?.data ?? []).map((d) => toOrder(d, protocol))) if (!out.some((y) => y.hash === x.hash)) out.push(x);
      }
    }
    await nameOrders(out, o?.signal);
    return out;
  }

  /** Names from the market reads (account route: these are the account's markets), cached. */
  async function nameOrders(list: { marketId: number; question?: string; outcome?: string; tokenId?: string }[], signal?: AbortSignal) {
    for (const x of list) {
      const m = await marketName(x.marketId, signal).catch(() => undefined);
      if (m) {
        x.question = m.question;
        x.outcome = x.outcome ?? m.outcomes.find((oc) => oc.tokenId === x.tokenId)?.name;
      }
    }
  }

  async function orderStatus(sub: number, order: { hash: Hex; protocol: PredictProtocol }, signal?: AbortSignal): Promise<PredictOrder | null> {
    const r = await readAuthed<{ data: ApiOrderData }>(sub, `${order.protocol === 'PREDICT' ? '/v2' : '/v1'}/orders/${order.hash}`, signal);
    if (!r?.data) return null;
    const x = toOrder(r.data, order.protocol);
    await nameOrders([x], signal);
    return x;
  }

  async function cancelOrders(sub: number, list: { id: string; protocol: PredictProtocol }[], opts?: ActionOptions): Promise<ActionResult> {
    const me = ctx.address(sub);
    if (list.length === 0) throw new Error('No order to cancel');
    if (list.length > 100) throw new Error('At most 100 orders at once');
    const one = list.length === 1;
    const intent: SignIntent = opts?.intent ?? {
      title: one ? 'Cancel a Predict.fun order' : `Cancel ${list.length} Predict.fun orders`,
      rows: [
        { label: one ? 'Order' : 'Orders', value: list.map((x) => x.id).join(', ') },
        { label: 'From', value: me },
      ],
      private: ['Your main account'],
      public: ['Predict.fun sees this account remove the order'],
      feePayer: 'Free: Predict.fun takes it off its book (its signature stays valid on-chain until it expires)',
      steps: [LOGIN_STEP, { label: 'Remove the order', kind: 'message', functionName: 'Remove order' }],
    };
    const o = { ...opts, intent };
    const draft: Draft = {
      kind: 'message',
      functionName: 'Remove order',
      message: one ? `Remove order ${list[0]!.id} from Predict.fun's book` : `Remove orders ${list.map((x) => x.id).join(', ')} from Predict.fun's book`,
      notes: ['Nothing is signed: SNAP! asks Predict.fun\'s API, logged in as this account, to remove the order.'],
    };
    await ctx.confirm(sub, draft, o);
    const removed: string[] = [];
    const noop: string[] = [];
    const rejected: string[] = [];
    const pending: string[] = [];
    for (const protocol of ['LEGACY', 'PREDICT'] as const) {
      const ids = list.filter((x) => x.protocol === protocol).map((x) => x.id);
      if (ids.length === 0) continue;
      const path = protocol === 'PREDICT' ? '/v2/orders/remove' : '/v1/orders/remove';
      const body = protocol === 'PREDICT' ? { ids } : { data: { ids } };
      const r = await authed<{ removed?: string[]; noop?: string[]; rejected?: string[]; pending?: string[] }>(sub, path, body, o);
      removed.push(...(r.removed ?? []));
      noop.push(...(r.noop ?? []));
      rejected.push(...(r.rejected ?? []));
      pending.push(...(r.pending ?? []));
    }
    if (rejected.length === list.length) throw new Error('Predict.fun won\'t remove this order yet (a speed bump locks it for a moment). Try again shortly.');
    const detail = one
      ? noop.length ? 'The order was already filled or cancelled' : pending.length ? 'Order cancelled (Predict.fun is confirming it)' : 'Order cancelled'
      : `Cancelled ${removed.length + pending.length} of ${list.length} orders${noop.length ? `; ${noop.length} were already filled or cancelled` : ''}${rejected.length ? `; ${rejected.length} are locked for a moment` : ''}`;
    return { hashes: [], ids: list.map((x) => x.id), detail };
  }

  const loadSigned = async (sub: number) => {
    const me = getAddress(ctx.address(sub));
    const all = await ctx.store.load<Record<string, StoredOrder>>('signedOrders', {});
    return Object.fromEntries(Object.entries(all).filter(([, v]) => (v.maker ? getAddress(v.maker) === me : v.subWallet === sub)));
  };

  async function cancelOnChain(sub: number, hashes: Hex[], opts?: ActionOptions): Promise<ActionResult> {
    const me = ctx.address(sub);
    const stored = await loadSigned(sub);
    const picked = hashes.map((h) => [h, stored[h] ?? Object.entries(stored).find(([k]) => k.toLowerCase() === h.toLowerCase())?.[1]] as const);
    const missing = picked.filter(([, v]) => !v).map(([h]) => h);
    if (missing.length) throw new Error(`This device didn't keep the signature of ${missing.length === 1 ? 'that order' : `${missing.length} of those orders`}: remove it through Predict.fun instead (free), or wait for it to expire.`);
    const groups = new Map<Address, StoredOrder[]>();
    for (const [, v] of picked) groups.set(v!.exchange, [...(groups.get(v!.exchange) ?? []), v!]);
    const o: ActionOptions = {
      ...opts,
      intent: opts?.intent ?? {
        title: hashes.length === 1 ? 'Cancel a Predict.fun order on-chain' : `Cancel ${hashes.length} Predict.fun orders on-chain`,
        rows: [
          { label: 'Orders', value: hashes.map((h) => `${h.slice(0, 10)}…`).join(', ') },
          { label: 'Exchanges', value: [...groups.keys()].map(contractNameOf).join(', ') },
          { label: 'From', value: me },
        ],
        private: ['Your main account'],
        public: ['The cancellation, at this account\'s address: its signatures can never fill after this'],
        steps: [{ label: 'Cancel on-chain', functionName: 'cancelOrders', repeat: groups.size }],
      },
    };
    // Every exchange's cancelOrders in ONE transaction.
    const calls: SubWalletCall[] = [];
    for (const [exchange, list] of groups) {
      const predict = exchange === PREDICT_EXCHANGE;
      const orders = list.map((v) => {
        const m = v.message;
        const b = (k: string) => BigInt(String(m[k]));
        return predict
          ? { salt: b('salt'), maker: me, positionId: b('positionId'), makerAmount: b('makerAmount'), takerAmount: b('takerAmount'), side: Number(m.side), expiration: b('expiration'), builder: ZERO32, signature: v.signature }
          : { salt: b('salt'), maker: me, signer: me, taker: zeroAddress, tokenId: b('tokenId'), makerAmount: b('makerAmount'), takerAmount: b('takerAmount'), expiration: b('expiration'), nonce: b('nonce'), feeRateBps: b('feeRateBps'), side: Number(m.side), signatureType: 0, signature: v.signature };
      });
      calls.push({ address: exchange, abi: predict ? predictExchangeAbi : legacyExchangeAbi, functionName: 'cancelOrders', args: [orders] });
    }
    const out = await sendAll(ctx, sub, calls, o);
    return { hashes: out, detail: `Cancelled ${hashes.length === 1 ? 'the order' : `${hashes.length} orders`} on-chain${groups.has(PREDICT_EXCHANGE) ? ' (it takes effect 2 blocks later)' : ''}` };
  }

  async function cancelAllLegacyOnChain(sub: number, opts?: ActionOptions): Promise<ActionResult> {
    const me = ctx.address(sub);
    // The exchanges where the sub-wallet has open orders or kept signatures.
    const open = await orders(sub).catch(() => [] as PredictOrder[]);
    const exchanges = new Set<Address>();
    for (const x of open.filter((y) => y.protocol === 'LEGACY')) {
      const m = await marketName(x.marketId).catch(() => undefined);
      if (m) exchanges.add(exchangeOf(m));
    }
    for (const v of Object.values(await loadSigned(sub))) if (v.protocol === 'LEGACY' && Number(v.message.expiration) * 1000 > Date.now()) exchanges.add(v.exchange);
    if (exchanges.size === 0) throw new Error('This account has no legacy order to cancel');
    const o: ActionOptions = {
      ...opts,
      intent: opts?.intent ?? {
        title: 'Cancel every legacy order on-chain',
        rows: [
          { label: 'Exchanges', value: [...exchanges].map(contractNameOf).join(', ') },
          { label: 'How', value: 'Raises this account\'s nonce: every order it signed there before can never fill' },
          { label: 'From', value: me },
        ],
        private: ['Your main account'],
        public: ['That this account raised its nonce on these exchanges'],
        steps: [{ label: 'Raise the nonce', functionName: 'incrementNonce', repeat: exchanges.size }],
      },
    };
    // Every exchange's incrementNonce in ONE transaction.
    const hashes = await sendAll(ctx, sub, [...exchanges].map((exchange) => ({ address: exchange, abi: legacyExchangeAbi, functionName: 'incrementNonce', args: [] })), o);
    // Predict's book drops them when it sees the nonce; remove them through the API too, so the list is clean at once.
    const ids = open.filter((y) => y.protocol === 'LEGACY').map((y) => ({ id: y.id, protocol: y.protocol }));
    if (ids.length) {
      const body = { data: { ids: ids.map((x) => x.id) } };
      await authed(sub, '/v1/orders/remove', body, o).catch(() => undefined);
    }
    return { hashes, detail: `Every legacy order of this account is cancelled on-chain (${exchanges.size} exchange${exchanges.size > 1 ? 's' : ''})` };
  }

  /** The approval of the exchange for exactly what this order and the open buys on it need, if it isn't there already. */
  async function collateralApproval(sub: number, q: PredictOrderQuote, open: PredictOrder[], required?: bigint): Promise<SubWalletCall[]> {
    const me = ctx.address(sub);
    const need = required ?? q.usdt + (q.market.protocol === 'PREDICT' ? q.maxFee : 0n);
    const reserved = open
      .filter((x) => x.side === 'buy' && x.protocol === q.market.protocol)
      .reduce((s, x) => s + toWei(Math.max(0, x.shares - x.filled) * x.price), 0n);
    const target = need + reserved;
    const [balance, allowance] = await Promise.all([
      ctx.client.readContract({ address: PREDICT_USDT.address, abi: erc20Abi, functionName: 'balanceOf', args: [me] }),
      ctx.client.readContract({ address: PREDICT_USDT.address, abi: erc20Abi, functionName: 'allowance', args: [me, q.exchange] }),
    ]);
    if (balance < need) throw new Error(`This account has ${usd(balance)} of test USDT; the order needs ${usd(need)}. Get test USDT first.`);
    if (allowance >= target) return [];
    return [{ address: PREDICT_USDT.address, abi: erc20Abi, functionName: 'approve', args: [q.exchange, target] }];
  }

  /** Legacy: the operators that must move the sub-wallet's shares (approved once, as Predict's SDK does). */
  async function shareOperators(sub: number, ctf: Address, operators: Address[]): Promise<SubWalletCall[]> {
    const me = ctx.address(sub);
    const ok = await Promise.all(operators.map((operator) => ctx.client.readContract({ address: ctf, abi: ctfAbi, functionName: 'isApprovedForAll', args: [me, operator] })));
    return operators.filter((_, k) => !ok[k]).map((operator) => ({ address: ctf, abi: ctfAbi, functionName: 'setApprovalForAll', args: [operator, true] }));
  }

  /** Legacy sells: the exchange (and a neg-risk market's adapter) may move the sub-wallet's shares. */
  async function shareApprovals(sub: number, q: PredictOrderQuote): Promise<SubWalletCall[]> {
    const held = await sharesOf(sub, q.market, q.outcome.tokenId);
    if (held < q.makerAmount) throw new Error(`This account holds ${fmt(held, 18, 2)} ${q.outcome.name} shares`);
    if (q.market.protocol === 'PREDICT') return [];
    const set = legacySet(q.market);
    return shareOperators(sub, set.ctf, [set.exchange, set.adapter].filter((x): x is Address => !!x));
  }

  async function sharesOf(sub: number, m: Pick<PredictMarket, 'protocol' | 'isNegRisk' | 'isYieldBearing'>, tokenId: string) {
    const me = ctx.address(sub);
    return m.protocol === 'PREDICT'
      ? ctx.client.readContract({ address: PREDICT_POSITION, abi: predictPositionAbi, functionName: 'balanceOf', args: [me, BigInt(tokenId)] })
      : ctx.client.readContract({ address: legacySet(m).ctf, abi: ctfAbi, functionName: 'balanceOf', args: [me, BigInt(tokenId)] });
  }

  async function usdtOf(sub: number) {
    return ctx.client.readContract({ address: PREDICT_USDT.address, abi: erc20Abi, functionName: 'balanceOf', args: [ctx.address(sub)] });
  }

  /**
   * Predict.fun's new-protocol Exchange checks a maker that has code with ERC-1271 only, and SnapSubAccount (the
   * EIP-7702 code an account runs once SNAP! has sent a transaction for it) has no isValidSignature: checked on chain
   * 97 with eth_call, a correct signature from a delegated maker is refused. Until the account code answers ERC-1271,
   * a new-protocol order from such an account could never fill, so SNAP! refuses it up front. Legacy exchanges check
   * ECDSA only and are not affected.
   */
  const PREDICT_DELEGATED_OK = false;
  const DELEGATED_REFUSAL = "Predict.fun's new markets can't check signatures from an account that runs SNAP!'s account code yet (it gets it with its first transaction through SNAP!). Use a legacy market from this account, or your main account.";
  async function delegated(sub: number): Promise<boolean> {
    const code = await ctx.client.getCode({ address: ctx.address(sub) }).catch(() => undefined);
    return !!code && code !== '0x';
  }

  async function placeOrder(sub: number, input: PredictOrderInput, opts?: ActionOptions) {
    const me = ctx.address(sub);
    const m0 = await market('account', input.marketId, opts?.signal);
    if (m0.tradingStatus === 'MATCHING_NOT_ENABLED' && !(input.type === 'limit' && input.postOnly)) {
      throw new Error('Matching is off on this market: only post-only limit orders are accepted.');
    }
    if (m0.tradingStatus !== 'OPEN' && m0.tradingStatus !== 'MATCHING_NOT_ENABLED') throw new Error('This market is not trading right now.');
    const book = input.type === 'market' ? await orderbook('account', m0.id, input.outcome, opts?.signal) : undefined;
    const q = computeQuote(m0, input, book, exchangeOf(m0));
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? orderIntent(q, { address: me }) };
    const hashes: Hex[] = [];
    const newProtocol = q.market.protocol === 'PREDICT' && !PREDICT_DELEGATED_OK && sub !== MAIN_ACCOUNT;
    if (newProtocol && (await delegated(sub))) throw new Error(DELEGATED_REFUSAL);

    // Log in first (the first signature carries the whole plan), then approvals, then the order.
    await ensureLogin(sub, o);
    if (q.side === 'buy') {
      const open = await orders(sub, { signal: opts?.signal }).catch(() => []);
      // The new protocol charges its fee on top of a bid: ask Predict for the most it can be (requiredCollateral).
      let required: bigint | undefined;
      if (q.market.protocol === 'PREDICT') {
        const params = new URLSearchParams({
          positionId: q.outcome.tokenId,
          side: 'BID',
          price: String(q.type === 'limit' ? q.pricePerShare : q.lastPrice),
          shares: String(q.isMinAmountOut ? q.takerAmount : q.shares),
          timeInForce: q.type === 'limit' ? 'GTD' : 'FOK',
          ...(q.type === 'limit' && input.postOnly ? { isPostOnly: 'true' } : {}),
        });
        const est = await authed<{ data?: { requiredCollateral?: string } }>(sub, `/v2/orders/fee-estimate?${params}`, undefined, o).catch(() => undefined);
        if (est?.data?.requiredCollateral) required = BigInt(est.data.requiredCollateral) > q.usdt ? BigInt(est.data.requiredCollateral) : q.usdt + q.maxFee;
      }
      // The approval set goes out as ONE transaction (nothing when it's all there already). On the new protocol that
      // transaction would give the account its code, after which its order can't be checked: refused (see above).
      const approvals = await collateralApproval(sub, q, open, required);
      if (newProtocol && approvals.length) throw new Error(DELEGATED_REFUSAL);
      hashes.push(...(await sendAll(ctx, sub, approvals, o)));
    } else {
      hashes.push(...(await sendAll(ctx, sub, await shareApprovals(sub, q), o)));
    }

    // A legacy order carries the sub-wallet's nonce on its exchange (raised by "cancel every legacy order").
    const nonce = q.market.protocol === 'LEGACY' ? await ctx.client.readContract({ address: q.exchange, abi: legacyExchangeAbi, functionName: 'nonces', args: [me] }) : 0n;
    const def = orderTypedData(q, me, randomSalt(), nonce);
    const raw = describeTypedData(def, me);
    const signature = await ctx.signTypedData(sub, def, o, {
      args: [...orderRows(q), ...(raw.args ?? []).map((a) => ({ name: `signed ${a.name}`, value: a.value }))],
      notes: ['Predict.fun matches the order off-chain; a match settles on-chain from this account.'],
    });
    const hash = hashTypedData(def);
    const msg = def.message as Record<string, bigint | number | string>;
    const str = (k: string) => String(msg[k]);
    type Created = { data?: { orderId?: string; orderHash?: Hex; code?: string } };
    const post = (): Promise<Created> => (q.market.protocol === 'PREDICT'
      ? authed(sub, '/v2/orders', {
        order: { salt: str('salt'), maker: me, positionId: str('positionId'), makerAmount: str('makerAmount'), takerAmount: str('takerAmount'), side: Number(msg.side), expiration: Number(msg.expiration), builder: null, signature, hash },
        price: String(q.type === 'limit' ? q.pricePerShare : q.lastPrice),
        timeInForce: q.type === 'limit' ? 'GTD' : 'FOK',
        selfTradePrevention: 'CANCEL_MAKER',
        ...(q.type === 'limit' ? { isPostOnly: !!input.postOnly } : { slippageBps: q.slippageBps, isMinAmountOut: q.isMinAmountOut }),
      }, o)
      : authed(sub, '/v1/orders', {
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
            nonce: str('nonce'),
            feeRateBps: str('feeRateBps'),
            side: Number(msg.side),
            signatureType: 0,
            signature,
          },
          pricePerShare: String(q.pricePerShare),
          strategy: q.type === 'limit' ? 'LIMIT' : 'MARKET',
          ...(q.type === 'limit' ? (input.postOnly ? { isPostOnly: true } : {}) : { slippageBps: String(q.slippageBps), isMinAmountOut: q.isMinAmountOut }),
        },
      }, o));
    let res: Created;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await post();
        break;
      } catch (e) {
        // Predict reads balances and allowances a few seconds behind the chain: a fresh approval or mint isn't seen yet.
        if (attempt < 3 && LAGGING.has(String((e as { code?: string }).code))) {
          await new Promise((r) => setTimeout(r, 3_000));
          continue;
        }
        throw e;
      }
    }
    const orderId = String(res.data?.orderId ?? '');
    const orderHash = (res.data?.orderHash ?? hash) as Hex;
    // Keep the signed order: the API does not return it, and an on-chain cancel needs it.
    await ctx.store.update<Record<string, StoredOrder>>('signedOrders', {}, (all) => ({
      ...pruneSigned(all),
      [orderHash]: { subWallet: sub, maker: me, marketId: q.market.id, protocol: q.market.protocol, exchange: q.exchange, message: Object.fromEntries(Object.entries(msg).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : (v as string | number)])), signature, at: Date.now() },
    }));
    return { hashes, ids: [orderId], orderId, orderHash, detail: `${orderTitle(q)}: order placed` };
  }

  // ---------------------------------------------------------------- positions

  async function positions(sub: number, signal?: AbortSignal): Promise<PredictPosition[]> {
    const me = ctx.address(sub);
    const read = async (query: string) => {
      const r = await get<ApiPosition[]>('account', `/v1/positions/${me}?first=100&includeHidden=true${query}`, signal);
      return r.data ?? [];
    };
    const open = await read('');
    const resolved = await read('&isResolved=true');
    const seen = new Set<string>();
    const out: PredictPosition[] = [];
    for (const p of [...open, ...resolved]) {
      const m = await withProtocol('account', p.market, signal);
      const tokenId = String((m.protocol === 'PREDICT' ? p.outcome.positionId : p.outcome.onChainId) ?? p.outcome.onChainId ?? p.outcome.positionId);
      if (seen.has(tokenId)) continue;
      seen.add(tokenId);
      const isResolved = m.status === 'RESOLVED' || m.winner !== undefined;
      const payout = typeof p.outcome.payoutPerShare === 'number' ? p.outcome.payoutPerShare : isResolved && m.payouts?.[p.outcome.indexSet] !== undefined ? m.payouts[p.outcome.indexSet]! : null;
      const won = payout !== null && isResolved ? payout > 0 : p.outcome.status === 'WON' ? true : p.outcome.status === 'LOST' ? false : m.winner !== undefined ? m.winner === p.outcome.indexSet : null;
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
        payout: isResolved ? payout : null,
        categorySlug: m.categorySlug,
      });
    }
    return out;
  }

  /** A Gateway call with Predict's authorization: the sheet first, then authorize and send at once (it lives ~10 s). */
  async function gateway(sub: number, o: ActionOptions, title: string, functionName: string, draftArgs: { name: string; value: string }[], authorize: () => Promise<GatewayAuth>, args: (auth: { validFrom: bigint; refBlock: bigint; nonce: bigint; signature: Hex }) => readonly unknown[], pre: SubWalletCall[] = []): Promise<Hex> {
    await ctx.confirm(sub, { kind: 'transaction', contract: { address: PREDICT_GATEWAY, name: 'Predict.fun Gateway' }, functionName, args: draftArgs }, o);
    // `pre` (an approval) rides in the same transaction, before the Gateway call: one transaction, all or nothing.
    const preSteps = pre.map((c) => ({ label: c.functionName, functionName: c.functionName, contract: c.address, repeat: 3 }));
    for (let attempt = 0; ; attempt++) {
      const a = await authorize();
      try {
        const call: SubWalletCall = {
          address: PREDICT_GATEWAY,
          abi: predictGatewayAbi,
          functionName,
          args: args({ validFrom: BigInt(a.validFrom), refBlock: BigInt(a.refBlock), nonce: BigInt(a.nonce), signature: a.signature }),
        };
        const hashes = await sendAll(ctx, sub, [...pre, call], { ...o, spends: spendsOf(pre), intent: { title, preConfirmed: true, steps: [...preSteps, { label: title, functionName, contract: PREDICT_GATEWAY, repeat: 3 }] } });
        return hashes.at(-1)!;
      } catch (e) {
        // The authorization expired on the way (Nym is slow): ask again, at most twice.
        if (attempt < 2 && /Authorizer|InvalidTimestamp|InvalidBlock|InvalidNonce|expired/i.test(String((e as Error).message))) continue;
        throw e;
      }
    }
  }

  /** POST /v1/gateway/authorize for one operation; the answer may or may not be wrapped in `data`. */
  const authorizeOp = (sub: number, o: ActionOptions, operation: string, id: bigint, amount: bigint) => async (): Promise<GatewayAuth> => {
    const r = await authed<{ data?: GatewayAuth } & Partial<GatewayAuth>>(sub, '/v1/gateway/authorize', { operation, id: id.toString(), amount: amount.toString() }, o);
    return (r.data ?? r) as GatewayAuth;
  };

  function redeemSteps(p: PredictPosition): PlannedSignature[] {
    const set = p.protocol === 'LEGACY' ? legacySet(p) : undefined;
    return p.protocol === 'PREDICT'
      ? [LOGIN_STEP, { label: 'Redeem', functionName: 'redeem', contract: PREDICT_GATEWAY }]
      : p.isNegRisk
        ? [{ label: 'Allow the adapter to burn your shares', functionName: 'setApprovalForAll', contract: set!.ctf, optional: true }, { label: 'Redeem', functionName: 'redeemPositions', contract: set!.adapter }]
        : [{ label: 'Redeem', functionName: 'redeemPositions', contract: set!.ctf }];
  }

  /** One legacy redemption's calls: the adapter's share approval when a neg-risk market needs it, then redeem. */
  async function redeemLegacyCalls(sub: number, p: PredictPosition, amount: bigint): Promise<SubWalletCall[]> {
    const set = legacySet(p);
    if (p.isNegRisk) {
      const amounts = p.indexSet === 1 ? [amount, 0n] : [0n, amount];
      return [...(await shareOperators(sub, set.ctf, [set.adapter!])), { address: set.adapter!, abi: negRiskAdapterAbi, functionName: 'redeemPositions', args: [p.conditionId, amounts] }];
    }
    return [{ address: set.ctf, abi: ctfAbi, functionName: 'redeemPositions', args: [PREDICT_USDT.address, ZERO32, p.conditionId, [BigInt(p.indexSet)]] }];
  }

  /** Legacy redemptions as ONE transaction (the caller's intent covers it). */
  async function redeemLegacy(sub: number, list: { p: PredictPosition; amount: bigint }[], o: ActionOptions): Promise<Hex[]> {
    const parts = await Promise.all(list.map(({ p, amount }) => redeemLegacyCalls(sub, p, amount)));
    // A neg-risk market's share approval is asked once even when two of its positions redeem.
    const seen = new Set<string>();
    const calls = parts.map((g) => g.filter((c) => c.functionName !== 'setApprovalForAll' || (!seen.has(`${c.address}:${String(c.args?.[0])}`) && !!seen.add(`${c.address}:${String(c.args?.[0])}`))));
    return sendAll(ctx, sub, calls.flat(), { ...o, groups: calls.map((g) => g.length) });
  }

  /** Predict-protocol positions in one Gateway.redeem, grouped by engine (bits 240-247 of the position id). */
  async function redeemPredict(sub: number, list: { p: PredictPosition; amount: bigint }[], o: ActionOptions, title: string): Promise<Hex> {
    const groups = new Map<bigint, { ids: bigint[]; amounts: bigint[] }>();
    for (const { p, amount } of list) {
      const engine = (BigInt(p.tokenId) >> 240n) & 0xffn;
      const g = groups.get(engine) ?? { ids: [], amounts: [] };
      g.ids.push(BigInt(p.tokenId));
      g.amounts.push(amount);
      groups.set(engine, g);
    }
    const positionIds = [...groups.values()].map((g) => g.ids);
    const amounts = [...groups.values()].map((g) => g.amounts);
    await ensureLogin(sub, o);
    return gateway(
      sub, o, title, 'redeem',
      list.map(({ p, amount }) => ({ name: `${p.outcome} · ${p.question}`, value: `${fmt(amount, 18, 4)} shares` })),
      async () => {
        const r = await authed<{ data?: GatewayAuth } & Partial<GatewayAuth>>(sub, '/v1/gateway/authorize/redeem', { positionIds: positionIds.map((x) => x.map(String)), amounts: amounts.map((x) => x.map(String)) }, o);
        return (r.data ?? r) as GatewayAuth;
      },
      (auth) => [positionIds, amounts, auth],
    );
  }

  function redeemIntent(sub: number, list: { p: PredictPosition; amount: bigint }[], title: string): SignIntent {
    const me = ctx.address(sub);
    const pays = (p: PredictPosition, amount: bigint) => (p.payout === 0 || p.won === false ? 'nothing' : p.payout !== null ? `${fmt((amount * BigInt(Math.round(p.payout * 1e6))) / 1_000_000n, 18, 4)} test USDT` : 'its payout in test USDT');
    return {
      title,
      rows: list.length === 1
        ? [
            { label: 'Market', value: list[0]!.p.question },
            { label: 'Outcome', value: `${list[0]!.p.outcome}${list[0]!.p.won === true ? ' (won)' : list[0]!.p.won === false ? ' (lost: pays nothing)' : ''}` },
            { label: 'Shares', value: fmt(list[0]!.amount, 18, 4) },
            { label: 'Pays', value: `${pays(list[0]!.p, list[0]!.amount)}, to this account` },
            { label: 'From', value: me },
          ]
        : [...list.map(({ p, amount }) => ({ label: `${p.outcome}: ${p.question}`, value: `${fmt(amount, 18, 2)} shares, pays ${pays(p, amount)}` })), { label: 'From', value: me }],
      private: ['That this account is yours'],
      public: ['The redemption and the payout, at this account\'s address'],
      steps: list.some(({ p }) => p.protocol === 'PREDICT')
        ? [LOGIN_STEP, ...list.filter(({ p }) => p.protocol === 'LEGACY').flatMap(({ p }) => redeemSteps(p)), { label: 'Redeem', functionName: 'redeem', contract: PREDICT_GATEWAY }]
        : list.flatMap(({ p }) => redeemSteps(p)),
    };
  }

  async function redeem(sub: number, p: PredictPosition, opts?: ActionOptions): Promise<ActionResult> {
    if (!p.resolved) throw new Error('This market has not resolved yet');
    const amount = await sharesOf(sub, p, p.tokenId);
    if (amount === 0n) throw new Error('This account holds none of these shares');
    const title = `Redeem ${fmt(amount, 18, 2)} ${p.outcome} shares`;
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? redeemIntent(sub, [{ p, amount }], title) };
    const hashes = p.protocol === 'PREDICT' ? [await redeemPredict(sub, [{ p, amount }], o, title)] : await redeemLegacy(sub, [{ p, amount }], o);
    return { hashes, detail: `Redeemed ${fmt(amount, 18, 2)} ${p.outcome} shares` };
  }

  async function redeemAll(sub: number, opts?: ActionOptions): Promise<ActionResult> {
    const list: { p: PredictPosition; amount: bigint }[] = [];
    for (const p of await positions(sub, opts?.signal)) {
      if (!p.resolved || p.won === false || p.payout === 0) continue;
      const amount = await sharesOf(sub, p, p.tokenId);
      if (amount > 0n) list.push({ p, amount });
    }
    if (list.length === 0) throw new Error('Nothing to redeem: no resolved position here pays anything');
    if (list.length === 1) return redeem(sub, list[0]!.p, opts);
    const title = `Redeem ${list.length} resolved positions`;
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? redeemIntent(sub, list, title) };
    const hashes: Hex[] = [];
    const legacy = list.filter(({ p }) => p.protocol === 'LEGACY');
    if (legacy.length) hashes.push(...(await redeemLegacy(sub, legacy, o)));
    const predict = list.filter(({ p }) => p.protocol === 'PREDICT');
    if (predict.length) hashes.push(await redeemPredict(sub, predict, o, title));
    return { hashes, detail: `Redeemed ${list.length} positions` };
  }

  // ---------------------------------------------------------------- split, merge, convert

  async function canSplit(sub: number, signal?: AbortSignal) {
    const r = await readAuthed<{ data?: { isAllowlisted?: boolean } }>(sub, '/v1/gateway/split-allowlisted', signal);
    return !!r?.data?.isAllowlisted;
  }

  const outcomesOf = (m: PredictMarket) => {
    const yes = m.outcomes.find((x) => x.indexSet === 1) ?? m.outcomes[0]!;
    const no = m.outcomes.find((x) => x.indexSet === 2) ?? m.outcomes[1]!;
    return { yes, no };
  };

  function setIntent(sub: number, title: string, rows: { label: string; value: string }[], steps: PlannedSignature[], extraPublic?: string): SignIntent {
    const me = ctx.address(sub);
    return {
      title,
      rows: [...rows, { label: 'From', value: me }],
      private: ['That this account is yours: the relay funded it, and it minted its own test USDT'],
      public: [extraPublic ?? 'The transaction, its amounts and the account\'s new balances, at its address', 'Predict.fun lists it in the account\'s activity'],
      steps,
    };
  }

  async function split(sub: number, input: PredictSplitInput, opts?: ActionOptions): Promise<ActionResult> {
    const m = await market('account', input.marketId, opts?.signal);
    const amount = input.amount;
    if (amount < 10n ** 16n) throw new Error('Split at least 0.01 test USDT');
    if (m.status === 'RESOLVED') throw new Error('This market has resolved: redeem instead');
    const { yes, no } = outcomesOf(m);
    const balance = await usdtOf(sub);
    if (balance < amount) throw new Error(`This account has ${usd(balance)} of test USDT`);
    const title = `Split ${fmt(amount, 18, 2)} test USDT into ${yes.name} and ${no.name}`;
    const rows = [
      { label: 'Market', value: m.question },
      { label: 'Pays', value: usd(amount, 4) },
      { label: 'Gets', value: `${fmt(amount, 18, 4)} ${yes.name} + ${fmt(amount, 18, 4)} ${no.name} shares` },
    ];
    const hashes: Hex[] = [];
    if (m.protocol === 'PREDICT') {
      const o: ActionOptions = { ...opts, intent: opts?.intent ?? setIntent(sub, title, rows, [LOGIN_STEP, approveStep(PREDICT_USDT.address, 'Allow the Gateway to take the test USDT'), { label: 'Split', functionName: 'split', contract: PREDICT_GATEWAY }]) };
      await ensureLogin(sub, o);
      if (!(await canSplit(sub, opts?.signal))) throw new Error("Predict.fun lets only allowlisted wallets split on its new protocol, and this account isn't one. Buy both outcomes instead.");
      const pre = await approvalIfShort(ctx, sub, PREDICT_USDT.address, PREDICT_GATEWAY, amount);
      const id = BigInt(m.conditionId);
      hashes.push(await gateway(sub, o, title, 'split', rows.map((r) => ({ name: r.label, value: r.value })), authorizeOp(sub, o, 'SPLIT', id, amount), (auth) => [id, amount, auth], pre));
    } else {
      const set = legacySet(m);
      const spender = m.isNegRisk ? set.adapter! : set.ctf;
      const o: ActionOptions = { ...opts, intent: opts?.intent ?? setIntent(sub, title, rows, [approveStep(PREDICT_USDT.address, `Allow the ${m.isNegRisk ? 'adapter' : 'ConditionalTokens'} to take the test USDT`), { label: 'Split', functionName: 'splitPosition', contract: spender }]) };
      const pre = await approvalIfShort(ctx, sub, PREDICT_USDT.address, spender, amount);
      const call: SubWalletCall = m.isNegRisk
        ? { address: spender, abi: negRiskAdapterAbi, functionName: 'splitPosition', args: [m.conditionId, amount] }
        : { address: spender, abi: ctfAbi, functionName: 'splitPosition', args: [PREDICT_USDT.address, ZERO32, m.conditionId, [1n, 2n], amount] };
      hashes.push(...(await sendAll(ctx, sub, [...pre, call], { ...o, spends: [{ token: PREDICT_USDT.address, amount }] })));
    }
    return { hashes, detail: `Split ${fmt(amount, 18, 2)} test USDT into ${fmt(amount, 18, 2)} ${yes.name} and ${fmt(amount, 18, 2)} ${no.name}` };
  }

  async function merge(sub: number, input: PredictSplitInput, opts?: ActionOptions): Promise<ActionResult> {
    const m = await market('account', input.marketId, opts?.signal);
    const amount = input.amount;
    if (amount <= 0n) throw new Error('Enter a number of shares');
    const { yes, no } = outcomesOf(m);
    const [y, nn] = [await sharesOf(sub, m, yes.tokenId), await sharesOf(sub, m, no.tokenId)];
    const most = y < nn ? y : nn;
    if (most < amount) throw new Error(`This account can merge at most ${fmt(most, 18, 2)}: it holds ${fmt(y, 18, 2)} ${yes.name} and ${fmt(nn, 18, 2)} ${no.name}`);
    const title = `Merge ${fmt(amount, 18, 2)} ${yes.name} + ${no.name} into test USDT`;
    const rows = [
      { label: 'Market', value: m.question },
      { label: 'Gives', value: `${fmt(amount, 18, 4)} ${yes.name} + ${fmt(amount, 18, 4)} ${no.name} shares` },
      { label: 'Gets', value: usd(amount, 4) },
    ];
    const hashes: Hex[] = [];
    if (m.protocol === 'PREDICT') {
      const o: ActionOptions = { ...opts, intent: opts?.intent ?? setIntent(sub, title, rows, [LOGIN_STEP, { label: 'Merge', functionName: 'merge', contract: PREDICT_GATEWAY }]) };
      await ensureLogin(sub, o);
      const id = BigInt(m.conditionId);
      hashes.push(await gateway(sub, o, title, 'merge', rows.map((r) => ({ name: r.label, value: r.value })), authorizeOp(sub, o, 'MERGE', id, amount), (auth) => [id, amount, auth]));
    } else {
      const set = legacySet(m);
      if (m.isNegRisk) {
        const o: ActionOptions = { ...opts, intent: opts?.intent ?? setIntent(sub, title, rows, [{ label: 'Allow the adapter to move your shares', functionName: 'setApprovalForAll', contract: set.ctf, optional: true }, { label: 'Merge', functionName: 'mergePositions', contract: set.adapter }]) };
        const pre = await shareOperators(sub, set.ctf, [set.adapter!]);
        hashes.push(...(await sendAll(ctx, sub, [...pre, { address: set.adapter!, abi: negRiskAdapterAbi, functionName: 'mergePositions', args: [m.conditionId, amount] }], o)));
      } else {
        const o: ActionOptions = { ...opts, intent: opts?.intent ?? setIntent(sub, title, rows, [{ label: 'Merge', functionName: 'mergePositions', contract: set.ctf }]) };
        hashes.push(...(await sendAll(ctx, sub, [{ address: set.ctf, abi: ctfAbi, functionName: 'mergePositions', args: [PREDICT_USDT.address, ZERO32, m.conditionId, [1n, 2n], amount] }], o)));
      }
    }
    return { hashes, detail: `Merged ${fmt(amount, 18, 2)} ${yes.name} + ${no.name} into ${fmt(amount, 18, 2)} test USDT` };
  }

  async function convert(sub: number, input: PredictConvertInput, opts?: ActionOptions): Promise<ActionResult> {
    const c = await category('account', input.categorySlug, opts?.signal);
    const amount = input.amount;
    if (!c.isNegRisk || !c.negRiskOnChainId) throw new Error('Only a negative-risk category (one winner among several markets) can convert');
    if (c.markets.length < 2) throw new Error('A category needs more than one market to convert');
    if (amount <= 0n) throw new Error('Enter a number of shares');
    const picked = [...new Set(input.marketIds)].map((id) => c.markets.find((m) => m.id === id));
    if (picked.length === 0 || picked.some((m) => !m)) throw new Error('Pick markets of this category');
    const chosen = picked as PredictMarket[];
    if (chosen.some((m) => m.status === 'RESOLVED')) throw new Error('A picked market has resolved: redeem instead');
    for (const m of chosen) {
      const held = await sharesOf(sub, m, outcomesOf(m).no.tokenId);
      if (held < amount) throw new Error(`This account holds ${fmt(held, 18, 2)} No shares of "${m.title}"`);
    }
    const others = c.markets.filter((m) => !chosen.includes(m));
    const hashes: Hex[] = [];
    if (c.protocol === 'PREDICT') {
      if (chosen.length !== 1) throw new Error("On Predict.fun's new protocol, convert one market's No shares at a time");
      const m = chosen[0]!;
      const title = `Convert ${fmt(amount, 18, 2)} No of "${m.title}"`;
      const rows = [
        { label: 'Category', value: c.title },
        { label: 'Gives', value: `${fmt(amount, 18, 4)} No shares of "${m.title}"` },
        { label: 'Gets', value: `${fmt(amount, 18, 4)} Yes shares of each of the ${others.length} other markets` },
        { label: 'Fee', value: 'None (no test USDT moves)' },
      ];
      const o: ActionOptions = { ...opts, intent: opts?.intent ?? setIntent(sub, title, rows, [LOGIN_STEP, { label: 'Convert', functionName: 'convertNo', contract: PREDICT_GATEWAY }]) };
      await ensureLogin(sub, o);
      const id = BigInt(outcomesOf(m).no.tokenId);
      hashes.push(await gateway(sub, o, title, 'convertNo', rows.map((r) => ({ name: r.label, value: r.value })), authorizeOp(sub, o, 'CONVERT_NO', id, amount), (auth) => [id, amount, auth]));
    } else {
      if (chosen.some((m) => m.questionIndex === null || m.questionIndex === undefined)) throw new Error("Predict.fun didn't say where these markets sit in the category; can't convert");
      const set = legacySet(c);
      const indexSet = chosen.reduce((s, m) => s | (1n << BigInt(m.questionIndex!)), 0n);
      const feeBips = await ctx.client.readContract({ address: set.adapter!, abi: negRiskAdapterAbi, functionName: 'getFeeBips', args: [c.negRiskOnChainId] }).catch(() => 0n);
      const usdtOut = (amount * BigInt(chosen.length - 1) * (10_000n - feeBips)) / 10_000n;
      const title = `Convert ${fmt(amount, 18, 2)} No of ${chosen.length} market${chosen.length > 1 ? 's' : ''}`;
      const rows = [
        { label: 'Category', value: c.title },
        { label: 'Gives', value: `${fmt(amount, 18, 4)} No shares of each of: ${chosen.map((m) => m.title).join(', ')}` },
        { label: 'Gets', value: `${fmt((amount * (10_000n - feeBips)) / 10_000n, 18, 4)} Yes shares of each of the ${others.length} other markets${usdtOut > 0n ? `, and ${usd(usdtOut, 4)}` : ''}` },
        { label: 'Fee', value: feeBips > 0n ? `${Number(feeBips) / 100}% of what you get` : 'None' },
      ];
      const o: ActionOptions = { ...opts, intent: opts?.intent ?? setIntent(sub, title, rows, [{ label: 'Allow the adapter to move your shares', functionName: 'setApprovalForAll', contract: set.ctf, optional: true }, { label: 'Convert', functionName: 'convertPositions', contract: set.adapter }]) };
      const pre = await shareOperators(sub, set.ctf, [set.adapter!]);
      hashes.push(...(await sendAll(ctx, sub, [...pre, { address: set.adapter!, abi: negRiskAdapterAbi, functionName: 'convertPositions', args: [c.negRiskOnChainId, indexSet, amount] }], o)));
    }
    return { hashes, detail: `Converted ${fmt(amount, 18, 2)} No of ${chosen.map((m) => `"${m.title}"`).join(', ')}` };
  }

  async function setOperation(sub: number, input: { categorySlug: string; op: PredictSetOp; amount: bigint }, opts?: ActionOptions): Promise<ActionResult> {
    const c = await category('account', input.categorySlug, opts?.signal);
    if (c.protocol !== 'PREDICT') throw new Error('Set operations are on Predict.fun\'s new protocol only (legacy categories convert instead)');
    if (!c.isNegRisk || !c.negRiskOnChainId) throw new Error('Only a negative-risk category has sets');
    const amount = input.amount;
    if (amount <= 0n) throw new Error('Enter a number of shares');
    const fn = SET_FN[input.op];
    if (!fn) throw new Error('No such set operation');
    const k = BigInt(setMarkets(c).length);
    const splitting = input.op === 'SPLIT_YES_SET' || input.op === 'SPLIT_NO_SET';
    const yes = input.op === 'SPLIT_YES_SET' || input.op === 'MERGE_YES_SET';
    const usdt = yes ? amount : amount * k;
    // A set spans every market of the category, the extra one included (it costs k × amount for No).
    const legs = c.markets;
    if (!splitting) {
      for (const m of legs) {
        const t = yes ? outcomesOf(m).yes : outcomesOf(m).no;
        const held = await sharesOf(sub, m, t.tokenId);
        if (held < amount) throw new Error(`This account holds ${fmt(held, 18, 2)} ${yes ? 'Yes' : 'No'} shares of "${m.title}"; the set needs ${fmt(amount, 18, 2)} of every market`);
      }
    } else {
      const balance = await usdtOf(sub);
      if (balance < usdt) throw new Error(`This account has ${usd(balance)} of test USDT; the set costs ${usd(usdt)}`);
    }
    const title = `${SET_WORDS[input.op]}: ${fmt(amount, 18, 2)} each`;
    const rows = [
      { label: 'Category', value: `${c.title} (${c.markets.length} markets)` },
      { label: splitting ? 'Pays' : 'Gives', value: splitting ? usd(usdt, 4) : `${fmt(amount, 18, 4)} ${yes ? 'Yes' : 'No'} shares of every market` },
      { label: splitting ? 'Gets' : 'Gets back', value: splitting ? `${fmt(amount, 18, 4)} ${yes ? 'Yes' : 'No'} shares of every market` : usd(usdt, 4) },
    ];
    const steps: PlannedSignature[] = [LOGIN_STEP, ...(splitting ? [approveStep(PREDICT_USDT.address, 'Allow the Gateway to take the test USDT')] : []), { label: 'Set operation', functionName: fn, contract: PREDICT_GATEWAY }];
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? setIntent(sub, title, rows, steps) };
    await ensureLogin(sub, o);
    if (splitting && !(await canSplit(sub, opts?.signal))) throw new Error("Predict.fun lets only allowlisted wallets split on its new protocol, and this account isn't one.");
    const pre = splitting ? await approvalIfShort(ctx, sub, PREDICT_USDT.address, PREDICT_GATEWAY, usdt) : [];
    const id = BigInt(c.negRiskOnChainId);
    const hashes = [await gateway(sub, o, title, fn, rows.map((r) => ({ name: r.label, value: r.value })), authorizeOp(sub, o, input.op, id, amount), (auth) => [id, amount, auth], pre)];
    return { hashes, detail: title };
  }

  // ---------------------------------------------------------------- self-exclusion (new protocol)

  async function selfExclusion(sub: number) {
    const me = ctx.address(sub);
    const fromBlock = await ctx.client.readContract({ address: PREDICT_EXCHANGE, abi: predictExchangeAbi, functionName: 'getSelfExclusion', args: [me] });
    if (fromBlock === 0n) return { active: false, pending: false, fromBlock };
    const now = await ctx.client.getBlockNumber();
    return { active: now >= fromBlock, pending: now < fromBlock, fromBlock };
  }

  async function toggleExclusion(sub: number, on: boolean, opts?: ActionOptions): Promise<ActionResult> {
    const me = ctx.address(sub);
    const state = await selfExclusion(sub);
    if (on && state.fromBlock > 0n) throw new Error('This account is already self-excluded');
    if (!on && state.fromBlock === 0n) throw new Error('This account is not self-excluded');
    const fn = on ? 'selfExclude' : 'cancelSelfExclusion';
    const title = on ? 'Stop this account trading on Predict.fun' : 'Let this account trade on Predict.fun again';
    const o: ActionOptions = {
      ...opts,
      intent: opts?.intent ?? {
        title,
        rows: [
          { label: 'What', value: on ? 'A self-exclusion on Predict.fun\'s Exchange: none of this account\'s orders can fill there, a few blocks from now, until you lift it' : 'Lifts the self-exclusion on Predict.fun\'s Exchange' },
          { label: 'Applies to', value: 'Markets on Predict.fun\'s new protocol (legacy exchanges have no such switch)' },
          { label: 'From', value: me },
        ],
        private: ['Your main account'],
        public: [on ? 'That this account excluded itself from trading' : 'That this account lifted its self-exclusion'],
        steps: [{ label: on ? 'Self-exclude' : 'Lift the self-exclusion', functionName: fn, contract: PREDICT_EXCHANGE }],
      },
    };
    const { hash } = await ctx.send(sub, { address: PREDICT_EXCHANGE, abi: predictExchangeAbi, functionName: fn, args: [] }, o);
    return { hashes: [hash], detail: on ? 'Self-excluded: this account\'s orders on the new protocol can\'t fill' : 'Self-exclusion lifted' };
  }

  // ---------------------------------------------------------------- history

  async function trades(sub: number, signal?: AbortSignal): Promise<PredictTrade[]> {
    const me = getAddress(ctx.address(sub));
    const mine = (a: string) => getAddress(a) === me;
    const out: PredictTrade[] = [];
    // One request per protocol, each naming only this sub-wallet.
    const v1 = await get<ApiMatchV1[]>('account', `/v1/orders/matches?signerAddress=${me}&first=50`, signal).catch(() => undefined);
    for (const x of v1?.data ?? []) {
      const sides = [{ s: x.taker, role: 'taker' as const }, ...x.makers.map((s) => ({ s, role: 'maker' as const }))].filter(({ s }) => mine(s.signer));
      for (const { s, role } of sides) {
        out.push({
          marketId: x.market?.id ?? 0,
          question: x.market?.question,
          outcome: s.outcome?.name,
          side: s.quoteType === 'Bid' ? 'buy' : 'sell',
          role,
          shares: weiNum(s.amount),
          price: weiNum(s.price),
          fee: { amount: weiNum(s.fee?.amount ?? '0'), in: s.fee?.type === 'SHARES' ? 'shares' : 'USDT' },
          at: Date.parse(x.executedAt),
          tx: x.transactionHash,
          protocol: 'LEGACY',
        });
      }
    }
    const v2 = await get<ApiMatchV2[]>('account', `/v2/orders/matches?signerAddress=${me}&first=50`, signal).catch(() => undefined);
    const named: (PredictTrade & { tokenId?: string })[] = [];
    for (const x of v2?.data ?? []) {
      const sides = [{ s: x.taker, role: 'taker' as const }, ...x.makers.map((s) => ({ s, role: 'maker' as const }))].filter(({ s }) => mine(s.signer));
      for (const { s, role } of sides) {
        named.push({ marketId: x.marketId, side: s.side === 'BID' ? 'buy' : 'sell', role, shares: weiNum(s.amount), price: weiNum(s.price), fee: { amount: weiNum(s.fee), in: 'USDT' }, at: Date.parse(x.executedAt), tx: x.transactionHash, protocol: 'PREDICT', tokenId: s.positionId });
      }
    }
    await nameOrders(named, signal);
    for (const { tokenId: _t, ...t } of named) out.push(t);
    return out.sort((a, b) => b.at - a.at);
  }

  async function activity(sub: number, signal?: AbortSignal): Promise<PredictActivity[]> {
    const me = ctx.address(sub);
    const out: PredictActivity[] = [];
    const loggedIn = !!(await token(sub));
    // Logged in: the full legacy feed (orders too) and the new protocol's; else the public legacy feed.
    const v1 = loggedIn ? await readAuthed<{ data: ApiActivityV1[] }>(sub, '/v1/account/activity?first=50', signal) : (await get<ApiActivityV1[]>('account', `/v1/account/${me}/activity?first=50`, signal).catch(() => undefined));
    for (const a of v1?.data ?? []) {
      const shares = a.amountFilled ? weiNum(a.amountFilled) : a.order?.amount ? weiNum(a.order.amount) : undefined;
      const price = a.priceExecuted ? weiNum(a.priceExecuted) : a.order?.price ? weiNum(a.order.price) : undefined;
      const side = a.order?.quoteType === 'Bid' ? 'buy' : a.order?.quoteType === 'Ask' ? 'sell' : undefined;
      out.push({
        kind: a.name,
        label: `${ACTIVITY_WORDS[a.name] ?? a.name}${side ? ` (${side})` : ''}${shares !== undefined ? `: ${shares.toLocaleString('en-US', { maximumFractionDigits: 2 })}${a.outcome?.name ? ` ${a.outcome.name}` : ''}` : ''}${price !== undefined && a.name !== 'SPLIT' && a.name !== 'MERGE' ? ` at ${(price * 100).toFixed(1)}¢` : ''}`,
        marketId: a.market?.id,
        question: a.market?.question,
        outcome: a.outcome?.name,
        shares,
        price,
        at: Date.parse(a.createdAt),
        tx: a.transactionHash ?? undefined,
        protocol: 'LEGACY',
      });
    }
    if (loggedIn) {
      const v2 = await readAuthed<{ data: ApiActivityV2[] }>(sub, '/v2/account/activity?first=50', signal).catch(() => undefined);
      const named: (PredictActivity & { tokenId?: string; marketId: number })[] = [];
      for (const a of v2?.data ?? []) {
        const shares = a.amount ? weiNum(a.amount) : undefined;
        named.push({ kind: a.name, label: '', marketId: a.marketId ?? 0, shares, price: a.price ? weiNum(a.price) : undefined, at: Date.parse(a.createdAt), tx: a.transactionHash, protocol: 'PREDICT', tokenId: a.positionId });
      }
      await nameOrders(named.filter((x) => x.marketId > 0), signal);
      for (const { tokenId: _t, ...x } of named) {
        const words = ACTIVITY_WORDS[x.kind] ?? x.kind;
        x.label = `${words}${x.shares !== undefined ? `: ${x.shares.toLocaleString('en-US', { maximumFractionDigits: 2 })}${x.outcome ? ` ${x.outcome}` : ''}` : ''}${x.price !== undefined && x.kind !== 'SPLIT' && x.kind !== 'MERGE' ? ` at ${(x.price * 100).toFixed(1)}¢` : ''}`;
        out.push(x);
      }
    }
    return out.sort((a, b) => b.at - a.at);
  }

  // ---------------------------------------------------------------- state

  const TOKENS: TokenInfo[] = [{ symbol: 'USDT', address: PREDICT_USDT.address, decimals: 18, testOnly: true }, NATIVE_BNB];

  async function state(sub: number): Promise<ProtocolState> {
    const address = ctx.address(sub);
    const balances = await readTokens(ctx, sub, TOKENS);
    const alerts: string[] = [];
    const list: ProtocolPosition[] = [];
    try {
      for (const p of await positions(sub)) list.push(positionRow(p));
      const redeemable = list.filter((x) => x.rows.some((r) => r.label === 'Status' && r.value.startsWith('Won')));
      for (const x of redeemable) alerts.push(`"${x.label.split(': ').slice(0, -1).join(': ')}" resolved: redeem your shares`);
    } catch (e) {
      alerts.push(`Couldn't read positions from Predict.fun: ${(e as Error).message}`);
    }
    try {
      for (const o of await orders(sub)) list.push(orderRow(o));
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
        const q = o?.search?.trim();
        const keep = (a: ApiMarket) => o?.all || o?.status === 'RESOLVED' || tradable(toMarket(a, 'LEGACY'));
        // Predict's search first; it answers 500 on testnet, so the most traded pages are filtered here instead.
        if (q) {
          const params = new URLSearchParams({ query: q, limit: '50', includeStats: 'true', ...(o?.status === 'RESOLVED' ? { includeResolved: 'true' } : {}) });
          const s = await ctx.json<{ data?: { markets?: ApiMarket[]; categories?: ApiCategory[] } }>('public', url(`/v1/search?${params}`), { signal: o?.signal }).catch((e) => {
            if (e instanceof ProtocolHttpError && e.status >= 500) return undefined;
            throw apiError(e);
          });
          if (s?.data) {
            for (const c of s.data.categories ?? []) if (c.protocol) keepFacts(c);
            const markets: PredictMarket[] = [];
            for (const a of (s.data.markets ?? []).filter(keep)) markets.push(await withProtocol('public', a, o?.signal));
            return { markets };
          }
        }
        const words = q?.toLowerCase();
        const match = (a: ApiMarket) => keep(a) && (!words || `${a.question} ${a.title} ${a.categorySlug}`.toLowerCase().includes(words));
        let cursor = o?.cursor;
        const raw: ApiMarket[] = [];
        for (let page = 0; page < (words ? 3 : 1); page++) {
          const params = new URLSearchParams({ status: o?.status ?? 'OPEN', first: '100', sort: o?.sort ?? 'VOLUME_TOTAL_DESC', includeStats: 'true' });
          if (cursor) params.set('after', cursor);
          if (o?.tagId) params.set('tagIds', o.tagId);
          if (o?.variant) params.set('marketVariant', o.variant);
          const r = await get<ApiMarket[]>('public', `/v1/markets?${params}`, o?.signal);
          raw.push(...(r.data ?? []).filter(match));
          cursor = r.cursor ?? undefined;
          if (!cursor) break;
        }
        // Protocol per category, one request per new category, in sequence (rate limits).
        const markets: PredictMarket[] = [];
        for (const a of raw) markets.push(await withProtocol('public', a, o?.signal));
        return { markets, cursor, searchFallback: q ? true : undefined };
      },
      market: (id, signal) => market('public', id, signal),
      async categories(o) {
        const params = new URLSearchParams({ first: '50', status: o?.status ?? 'OPEN', sort: 'VOLUME_24H_DESC' });
        if (o?.cursor) params.set('after', o.cursor);
        if (o?.tagId) params.set('tagIds', o.tagId);
        const r = await get<ApiCategory[]>('public', `/v1/categories?${params}`, o?.signal);
        const categories = (r.data ?? []).map(toCategory);
        (r.data ?? []).forEach(keepFacts);
        return { categories, cursor: r.cursor ?? undefined };
      },
      category: (slug, signal) => category('public', slug, signal),
      async tags(signal) {
        const r = await get<{ id: string; name: string; parentId?: string | null }[]>('public', '/v1/tags', signal);
        return (r.data ?? []).map((t) => ({ id: String(t.id), name: t.name, parentId: t.parentId ?? null }));
      },
      async marketInfo(id, signal) {
        // Address-free reads: they may run side by side.
        const [m, stats, sale, logs, board] = await Promise.all([
          market('public', id, signal),
          get<{ volume24hUsd?: number; volumeTotalUsd?: number; totalLiquidityUsd?: number }>('public', `/v1/markets/${id}/stats`, signal).catch(() => undefined),
          get<{ outcome?: string; priceInCurrency?: string; quoteType?: string }>('public', `/v1/markets/${id}/last-sale`, signal).catch(() => undefined),
          get<{ marketId: number; logs: { status: string; timestamp: string; transactionHash?: Hex | null; proposedOutcomeLabel?: string | null }[] }[]>('public', `/v1/markets/status-logs?ids=${id}`, signal).catch(() => undefined),
          get<{ content: string; createdAt: string }[]>('public', `/v1/markets/${id}/bulletin-board-updates`, signal).catch(() => undefined),
        ]);
        const s = stats?.data;
        const l = sale?.data;
        return {
          market: m,
          stats: s ? { volume24hUsd: n(s.volume24hUsd), volumeTotalUsd: n(s.volumeTotalUsd), liquidityUsd: n(s.totalLiquidityUsd) } : null,
          lastSale: l?.priceInCurrency ? { outcome: l.outcome ?? '', price: weiNum(l.priceInCurrency), side: l.quoteType === 'Ask' ? 'sell' : 'buy' } : null,
          resolution: resolutionOf(m, logs?.data?.find((x) => x.marketId === id)?.logs ?? []),
          updates: (board?.data ?? []).map((u) => ({ content: u.content, at: u.createdAt })).reverse(),
        };
      },
      async history(id, period = '30d', signal) {
        const now = Math.floor(Date.now() / 1000);
        const spec = { '1d': ['1h', 86_400], '7d': ['1h', 7 * 86_400], '30d': ['1d', 30 * 86_400], all: ['1w', 364 * 86_400] } as const;
        const [resolution, span] = spec[period] ?? spec['30d'];
        const r = await get<{ series?: { x: number; y: number }[] }>('public', `/v1/markets/${id}/timeseries?metric=chance&resolution=${resolution}&from=${now - span}&limit=250`, signal);
        return { period, points: (r.data?.series ?? []).map((p) => ({ t: p.x * 1000, chance: p.y / 100 })) };
      },
      orderbook: (marketId, outcome, signal) => orderbook('public', marketId, outcome, signal),
      quote,
      async profile(sub, signal) {
        const me = ctx.address(sub);
        const r = await get<{ name?: string | null; points?: { total?: number; rank?: number | null } | null }>('account', `/v1/account/${me}`, signal).catch((e: Error) => {
          if (/not found|404/i.test(e.message)) return undefined;
          throw e;
        });
        return r?.data ? { name: r.data.name ?? null, points: n(r.data.points?.total), rank: n(r.data.points?.rank) } : null;
      },
      trades,
      activity,
      async pnl(sub, period = 'all', signal) {
        const me = ctx.address(sub);
        const r = await get<{ points?: { x: number; y: number }[] }>('account', `/v1/account/${me}/pnl?period=${period}`, signal);
        return (r.data?.points ?? []).map((p) => ({ t: p.x * 1000, pnl: p.y }));
      },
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
      orderStatus,
      cancelOrder: (sub, order, opts) => cancelOrders(sub, [order], opts),
      cancelOrders,
      cancelOnChain,
      signedOrders: async (sub) => Object.entries(await loadSigned(sub)).filter(([, v]) => Number(v.message.expiration) * 1000 > Date.now()).map(([h]) => h as Hex),
      cancelAllLegacyOnChain,
      positions,
      redeem,
      redeemAll,
      canSplit,
      split,
      merge,
      convert,
      setOperation,
      selfExclusion,
      selfExclude: (sub, opts) => toggleExclusion(sub, true, opts),
      cancelSelfExclusion: (sub, opts) => toggleExclusion(sub, false, opts),
    },
  };
}

/** Drops kept signatures of orders that expired a day ago or more (the records stay small). */
function pruneSigned<T extends { message: Record<string, string | number> }>(all: Record<string, T>): Record<string, T> {
  const cutoff = Date.now() / 1000 - 86_400;
  return Object.fromEntries(Object.entries(all).filter(([, v]) => Number(v.message?.expiration ?? 0) > cutoff));
}

const contractNameOf = (a: Address) => PREDICT_CONTRACTS.find((c) => getAddress(c.address) === getAddress(a))?.name ?? a;

/** A position as the panel's list shows it (live and demo). */
export function positionRow(p: PredictPosition): ProtocolPosition {
  const status = p.resolved
    ? p.payout !== null && p.payout > 0 && p.payout < 1
      ? 'Won half (50-50): redeem it'
      : p.won === true
        ? 'Won: redeem it'
        : p.won === false
          ? 'Lost'
          : 'Resolved'
    : 'Open';
  const t = (x: number) => `${x < 0 ? '−' : x > 0 ? '+' : ''}${Math.abs(x).toLocaleString('en-US', { maximumFractionDigits: 2, minimumFractionDigits: 2 })} test USDT`;
  return {
    id: `position:${p.marketId}:${p.tokenId}`,
    label: `${p.question}: ${p.outcome}`,
    kind: 'prediction',
    rows: [
      { label: 'Shares', value: fmt(p.amount, 18, 2) },
      ...(p.averagePrice !== null ? [{ label: 'Average price', value: `${(p.averagePrice * 100).toFixed(1)}¢` }] : []),
      ...(p.valueUsd !== null ? [{ label: 'Value now', value: t(p.valueUsd).replace(/^\+/, '') }] : []),
      ...(p.pnlUsd !== null ? [{ label: 'Profit and loss', value: t(p.pnlUsd) }] : []),
      { label: 'Status', value: status },
      { label: 'Protocol', value: p.protocol === 'PREDICT' ? 'New' : 'Legacy' },
    ],
    valueUsd: null,
    pnlUsd: null,
    note: 'Test USDT: worthless, and it cannot come back through the relay',
  };
}

/** An open order as the panel's list shows it (live and demo). */
export function orderRow(o: PredictOrder): ProtocolPosition {
  return {
    id: `order:${o.protocol}:${o.id}:${o.hash}`,
    label: `${o.side === 'buy' ? 'Buy' : 'Sell'} ${o.outcome ?? 'order'}${o.question ? `: ${o.question}` : ''}`,
    kind: 'order',
    rows: [
      { label: 'Price', value: `${(o.price * 100).toFixed(1)}¢` },
      { label: 'Shares', value: `${o.filled.toFixed(2)} of ${o.shares.toFixed(2)} filled` },
      { label: 'Status', value: o.status },
    ],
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
