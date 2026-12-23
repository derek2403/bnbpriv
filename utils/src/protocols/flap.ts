import { keccak_256 } from '@noble/hashes/sha3.js';
import { BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError, bytesToHex, decodeEventLog, erc20Abi, getAddress, hexToBytes, isAddress, keccak256, parseAbi, zeroAddress, zeroHash, type PublicClient } from 'viem';

import type { ActionOptions, Address, Hex, PlannedSignature, SignIntent } from '../api.ts';
import type { Draft } from '../confirm.ts';
import { pancakeRouterAbi } from './abis.ts';
import { ROUTER, WBNB, quote as routerQuote, swapCall, swapSteps, type RouterQuote } from './pancake-router.ts';
import { SWAP_TOKENS } from './pancake-router.ts';
import { approvalIfShort, approveStep, balancesAt, deadline, fmt, lowGasAlert, minOut, passThrough, plainError, readTokens, sendAll, spendsOf } from './shared.ts';
import type { ActionResult, ProtocolAdapter, ProtocolContext, ProtocolPosition, ProtocolState, SubWalletCall, TokenAmount } from './types.ts';

/**
 * Flap (flap.sh), the meme-coin launchpad, on BNB testnet: everything a Flap user does, from a sub-wallet.
 *
 * - Trade: tokens on Flap's bonding curve trade through its Portal (swapExactInput). Tokens that graduated to a
 *   PancakeSwap v2 pool, and Pool Launch tokens (launched straight into a v2 pool), trade on the PancakeSwap v2 router
 *   with the fee-on-transfer swaps, since their tax is taken on transfer. Graduated tokens in other pools (PancakeSwap
 *   Infinity, for non-tax tokens) go through the Portal, which routes there. Pay BNB, or USDC swapped to BNB first.
 * - Launch: a standard token (newTokenV7, TOKEN_V3_PERMIT, address ending 8888) or a tax token (newTokenV6,
 *   TOKEN_TAXED_V3, ending 7777) with buy/sell tax, its split (creator, holders, burn, liquidity), an optional image and
 *   description on Flap's IPFS, an optional first buy, and an optional salt lock (reserves the address first).
 * - Look: Flap's board (paged), recent on-chain launches and trades (paged back as far as the RPC keeps logs), a
 *   token's details (curve, holders, tax split, Agent ID gate) and its full trade history from Flap's API.
 * - Earn: dividends on tax tokens (dispatch the tax, then withdraw), the creator's share, the creator's own tokens.
 *
 * Verified on chain 97 (Dec 2026): Portal v5.29.0 has newTokenV6/V7, lockSalt (0.01 BNB), getTokenV8Safe,
 * quoteExactInput, swapExactInput, nftGate, buyQuotaOf; launches, buys, sells, dividend dispatch and withdrawal
 * simulate from the throwaway key, and the PancakeSwap v2 router trades graduated tax tokens.
 */

/** Flap's Portal on BNB testnet (proxy). Tokens are CREATE2 clones deployed by it. */
export const FLAP_PORTAL: Address = getAddress('0x5bEacaF7ABCbB3aB280e80D007FD31fcE26510e9');
/** VaultPortal: launches with a revenue vault (not offered here; read for a token's vault). */
export const FLAP_VAULT_PORTAL: Address = getAddress('0x027e3704fC5C16522e9393d04C60A3ac5c0d775f');
/** TaxTokenHelper: a tax token's split, statistics, vault and a holder's dividends in one call. */
export const FLAP_TAX_HELPER: Address = getAddress('0xD64441e5FcD02D342B8cf6eBA10Ef6E40d0dA90f');
/** Token implementations the Portal clones: the address suffix the Portal requires depends on which. */
export const FLAP_STANDARD_IMPL: Address = getAddress('0x8888b50ecf597d1c00d51d33a55161095a793333');
export const FLAP_TAX_IMPL: Address = getAddress('0xE6Ff967a887084c16D0fD71548CF709542cc1557');
/** FlapDirectTaxToken implementations (Pool Launch tokens), as their minimal proxies point to them. */
export const FLAP_POOL_TOKEN_IMPLS: readonly Address[] = [getAddress('0x77770ef9c99a84b42cbf43344de96c6692ec2222'), getAddress('0x7777c57ff7dc441c1715b2e36fa581c48B782222')];
/** PancakeSwap v2 factory on testnet (the router's). */
export const PANCAKE_FACTORY: Address = getAddress('0x6725F303b657a9451d8BA641348b6761A6CC7a17');
/**
 * Flap's own backend for testnet (from its app config): boards, token details, trade history. Every read names a token
 * or nothing, never an account: the public route (direct in Balanced). The image upload of a launch is the account's.
 */
export const FLAP_TESTNET_API = 'https://j38mmv936j.execute-api.eu-west-3.amazonaws.com/v1';
/** Flap's upload API: pins the image and a metadata JSON on IPFS and returns the metadata CID (the launch's `meta`). */
export const FLAP_UPLOAD = 'https://funcs.flap.sh/api/upload';
/** Flap's IPFS gateway (images are fetched through the routed fetch, never by the page). */
export const FLAP_IPFS = 'https://flap.mypinata.cloud/ipfs/';
/** FlapTokenLocker (same address on mainnet and testnet): vesting locks that keep earning a tax token's dividends. */
export const FLAP_LOCKER: Address = getAddress('0x0000A8B6741441BB4Ba0DFE313a2bc7b2Cf10000');
/** Native BNB as the Portal names it. */
const NATIVE: Address = zeroAddress;

/** The Portal functions SNAP! uses, checked against the testnet implementation's selectors. */
export const flapPortalAbi = parseAbi([
  'struct TokenStateV8Safe { uint8 status; uint256 reserve; uint256 circulatingSupply; uint256 price; uint8 tokenVersion; uint256 r; uint256 h; uint256 k; uint256 dexSupplyThresh; address quoteTokenAddress; bool nativeToQuoteSwapEnabled; bytes32 extensionID; uint256 buyTaxRate; uint256 sellTaxRate; address pool; uint256 progress; uint8 lpFeeProfile; uint8 dexId; }',
  'function getTokenV8Safe(address token) view returns (TokenStateV8Safe state)',
  'struct QuoteExactInputParams { address inputToken; address outputToken; uint256 inputAmount; }',
  'function quoteExactInput(QuoteExactInputParams params) returns (uint256 outputAmount)',
  'struct ExactInputParams { address inputToken; address outputToken; uint256 inputAmount; uint256 minOutputAmount; bytes permitData; }',
  'function swapExactInput(ExactInputParams params) payable returns (uint256 outputAmount)',
  'struct NewTokenV6Params { string name; string symbol; string meta; uint8 dexThresh; bytes32 salt; uint8 migratorType; address quoteToken; uint256 quoteAmt; address beneficiary; bytes permitData; bytes32 extensionID; bytes extensionData; uint8 dexId; uint8 lpFeeProfile; uint16 buyTaxRate; uint16 sellTaxRate; uint64 taxDuration; uint64 antiFarmerDuration; uint16 mktBps; uint16 deflationBps; uint16 dividendBps; uint16 lpBps; uint256 minimumShareBalance; address dividendToken; address commissionReceiver; uint8 tokenVersion; }',
  'function newTokenV6(NewTokenV6Params params) payable returns (address token)',
  'struct FeeConfig { uint8 feeType; uint16 bps; address marketingAddress; address dividendToken; uint256 minimumShareBalance; }',
  'struct NewTokenV7Params { string name; string symbol; string meta; uint8 dexThresh; bytes32 salt; uint8 migratorType; address quoteToken; uint256 quoteAmt; bytes permitData; bytes32 extensionID; bytes extensionData; uint8 dexId; uint16 buyTaxRate; uint16 sellTaxRate; uint64 taxDuration; uint64 antiFarmerDuration; address commissionReceiver; uint8 tokenVersion; FeeConfig[4] feeConfigs; }',
  'function newTokenV7(NewTokenV7Params params) payable returns (address token)',
  'function lockSalt(bytes32 salt, uint8 tokenVersion) payable',
  'function SALT_LOCK_FEE() view returns (uint256)',
  'function nftGate(address token) view returns (address nft)',
  'function maxBuyPerOrigin(address token) view returns (uint16 bps, uint256 maxBuyAmount)',
  'function buyQuotaOf(address token, address origin) view returns (uint256 bought, uint256 remaining)',
  'event TokenCreated(uint256 ts, address creator, uint256 nonce, address token, string name, string symbol, string meta)',
  'event TokenBought(uint256 ts, address token, address buyer, uint256 amount, uint256 eth, uint256 fee, uint256 postPrice)',
  'event TokenSold(uint256 ts, address token, address seller, uint256 amount, uint256 eth, uint256 fee, uint256 postPrice)',
  'event LaunchedToDEX(address token, address pool, uint256 amount, uint256 eth)',
]);

/** PancakeSwap v2's fee-on-transfer swaps (tax tokens take their tax on transfer), with the router's usual reads. */
export const flapRouterAbi = [
  ...pancakeRouterAbi,
  ...parseAbi([
    'function swapExactETHForTokensSupportingFeeOnTransferTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable',
    'function swapExactTokensForETHSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)',
  ]),
] as const;

const pairAbi = parseAbi([
  'function factory() view returns (address)',
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)',
]);
const factoryAbi = parseAbi(['function getPair(address tokenA, address tokenB) view returns (address pair)']);
const taxTokenAbi = parseAbi([
  'function buyTaxRate() view returns (uint16)',
  'function sellTaxRate() view returns (uint16)',
  'function taxProcessor() view returns (address)',
  'function dividendContract() view returns (address)',
  'function totalSupply() view returns (uint256)',
]);
/** A tax token's Dividend contract: what a holder can withdraw, and the withdrawal. */
export const flapDividendAbi = parseAbi(['function withdrawableDividendOf(address owner) view returns (uint256)', 'function withdrawDividends()']);
/** A tax token's TaxProcessor: dispatch() pushes collected tax to the creator, holders, burn and liquidity (anyone may call it). */
export const flapProcessorAbi = parseAbi(['function dispatch()']);
/** The Dividend contract's total shares (holders of at least the minimum). */
const dividendSharesAbi = parseAbi(['function totalShares() view returns (uint256)']);
/** The processor's buckets of collected tax, in BNB (read only). */
const processorBucketsAbi = parseAbi([
  'function marketQuoteBalance() view returns (uint256)',
  'function dividendQuoteBalance() view returns (uint256)',
  'function lpQuoteBalance() view returns (uint256)',
  'function feeQuoteBalance() view returns (uint256)',
  'function commissionQuoteBalance() view returns (uint256)',
]);
export const flapTaxHelperAbi = parseAbi([
  'struct MarketingWalletInfo { address addr; address factory; uint8 riskLevel; bool isOfficialVault; bool isVault; bool isAIConsumer; }',
  'struct TaxTokenInfoV2 { uint16 marketBps; uint16 deflationBps; uint16 lpBps; uint16 dividendBps; uint16 buyTaxRate; uint16 sellTaxRate; uint256 burntTokenAmount; uint256 totalQuoteSentToDividend; uint256 totalQuoteAddedToLiquidity; uint256 totalTokenAddedToLiquidity; uint256 totalQuoteSentToMarketing; address dividendToken; address quoteToken; uint256 minimumShareBalance; MarketingWalletInfo vaultInfo; }',
  'function getTaxTokenInfoV2(address taxToken) view returns (TaxTokenInfoV2 info)',
  'function getDividendInfo(address taxToken, address user) view returns (uint256 claimed, uint256 pending)',
]);
const erc721BalanceAbi = parseAbi(['function balanceOf(address owner) view returns (uint256)']);
/** FlapTokenLocker, the functions a lock's owner uses (from Flap's published ABI). */
export const flapLockerAbi = parseAbi([
  'struct Schedule { uint64 tgeDate; uint16 tgeBps; uint64 cycle; uint16 cycleBps; }',
  'struct LockParams { address taxToken; address beneficiary; uint256 amount; Schedule schedule; }',
  'struct Lock { address taxToken; address beneficiary; uint256 locked; uint256 claimed; uint256 shares; uint256 rewardDebt; uint16 dividendBps; bool fromCustomFee; Schedule schedule; }',
  'function lock(LockParams params) payable returns (uint256 lockId)',
  'function claim(uint256 lockId) returns (uint256)',
  'function collect(uint256 lockId) returns (uint256, uint256)',
  'function transferBeneficiary(uint256 lockId, address newBeneficiary)',
  'function renounceBeneficiary(uint256 lockId)',
  'function getLock(uint256 lockId) view returns (Lock)',
  'function claimable(uint256 lockId) view returns (uint256)',
  'function unlockedAmount(uint256 lockId) view returns (uint256)',
  'function pendingDividend(uint256 lockId) view returns (uint256)',
  'function locksLength() view returns (uint256)',
  'function defaultFee() view returns (uint96 creationFee, uint16 principalBps, uint16 dividendBps)',
  'event FlapLockCreated(uint256 indexed lockId, address indexed taxToken, address indexed beneficiary, address creator, uint256 locked, Schedule schedule)',
]);
/** How many of the newest locks SNAP! scans (market-wide, no address in the query) for this sub-wallet's. */
const LOCK_SCAN = 600;
/** Multicall3 (same address on every chain): its getEthBalance reads BNB balances inside a simulation. */
const MULTICALL3: Address = getAddress('0xcA11bde05977b3631167028862bE2a173976CA11');
const multicallAbi = parseAbi(['function getEthBalance(address addr) view returns (uint256 balance)']);

/** Every Flap token has 18 decimals; curve tokens have a 1 billion supply. */
export const FLAP_DECIMALS = 18;
const SUPPLY = 1_000_000_000n * 10n ** 18n;
/**
 * BNB kept back for gas when buying with BNB (a buy, an approve and a sell at twice testnet's gas price, with room),
 * only by an account that pays its own network fees in BNB (ctx.feeReserve: 0 when SNAP! pays them).
 */
export const GAS_RESERVE = 300_000_000_000_000n; // 0.0003 BNB
/** Default slippage: meme curves move fast (Flap's own app defaults to 15%). */
export const DEFAULT_SLIPPAGE_BPS = 500;
/** The most a USDC<->BNB leg may move the PancakeSwap pool (as the PancakeSwap adapter). */
const SWAP_MAX_IMPACT_BPS = 300;
/** The most one Flap trade may move its curve or pool: past this SNAP! refuses (sell or buy in parts). */
export const MAX_IMPACT_BPS = 2000;
/** Gas a launch uses (measured on testnet: about 1.92M standard, 4.06M tax), with room. */
export const LAUNCH_GAS = { standard: 2_300_000n, tax: 4_600_000n } as const;
/** Fresh-curve constants on testnet (r virtual BNB, h virtual tokens, k), the same for both token types. */
export const CURVE = { r: 6.14, h: 107_036_752, k: 6.14 * (1_000_000_000 + 107_036_752) } as const;
/** Flap's dividend minimum share: at least 10,000 tokens to earn dividends. */
export const MIN_SHARE = 10_000n * 10n ** 18n;
/** The magic address Flap reads as "pay dividends in the token itself". */
export const DIVIDEND_SELF: Address = getAddress('0xfEEDFEEDfeEDFEedFEEdFEEDFeEdfEEdFeEdFEEd');
/** The biggest image SNAP! uploads (the mixnet is slow; Flap shows small images anyway). */
export const MAX_IMAGE_BYTES = 1_000_000;
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

/** Where a Flap token trades now. */
export type FlapStage = 'curve' | 'dex' | 'other';
/** How SNAP! trades it: the Portal on the curve, the PancakeSwap v2 router, or the Portal routing to Flap's DEX pool. */
export type FlapRoute = 'curve' | 'pancakeswap' | 'flap';

export interface FlapToken {
  address: Address;
  name: string;
  symbol: string;
  stage: FlapStage;
  /** Launched on Flap's bonding curve, or through Pool Launch (straight into a PancakeSwap pool). Default curve. */
  kind?: 'curve' | 'pool';
  /** Last price, BNB (wei) per whole token, scaled 1e18. */
  price: bigint;
  /** BNB on the curve, in wei. */
  reserve: bigint;
  circulating: bigint;
  /** 0 to 1: how far along the curve to graduation. */
  progress: number;
  /** Market cap in BNB (wei): price times the supply. */
  marketCap: bigint;
  /** Market cap in USD from Flap's board, for graduated tokens (testnet BNB at Flap's own reference price). */
  marketCapUsd?: number;
  /** The token's own tax on buys and sells, in basis points (Flap's 1% fee on the curve is separate). */
  buyTaxBps: number;
  sellTaxBps: number;
  /** Paid in BNB (the testnet curves SNAP! can use); tokens quoted in another token are listed but not tradable here. */
  nativeQuote: boolean;
  /** Seconds since epoch when SNAP! last saw it trade or launch (on-chain events), if known. */
  lastActive?: number;
  creator?: Address;
  /** Token implementation (6 tax token V3, 7 standard V3, older values for legacy tokens). */
  version?: number;
  /** The DEX pool once graduated (or a Pool Launch token's pool). */
  pool?: Address;
  /** How SNAP! trades it, once known (load() sets it for graduated tokens). */
  route?: FlapRoute;
}

export interface FlapQuote {
  side: 'buy' | 'sell';
  token: Address;
  /** BNB in (buy) or tokens in (sell), in wei. */
  amountIn: bigint;
  /** Tokens out (buy) or BNB out (sell), in wei, after Flap's fee and any token tax. */
  amountOut: bigint;
  /** How far this trade moves the price, in basis points (against a trade 1/1000 the size). */
  impactBps?: number;
  route?: FlapRoute;
}

export interface FlapBuyParams {
  token: Address;
  /** Pay with native BNB, or with USDC swapped to BNB on PancakeSwap first. */
  pay: 'BNB' | 'USDC';
  /** In wei for BNB, 6-decimal units for USDC. */
  amount: bigint;
  /** Default 500 (5%). */
  slippageBps?: number;
}

export interface FlapSellParams {
  token: Address;
  /** Tokens to sell, in wei (18 decimals). */
  amount: bigint;
  /** Keep the BNB, or swap it to USDC on PancakeSwap after (USDC can go back through the relay). Default 'BNB'. */
  receive?: 'BNB' | 'USDC';
  slippageBps?: number;
}

/** A tax token's tax and where it goes (shares in basis points of the tax, summing to 10,000). */
export interface FlapTaxConfig {
  /** 0, or 100 to 1,000 (1% to 10%). At least one side above 0. */
  buyBps: number;
  sellBps: number;
  /** How long the tax applies, in days (1 to 3,650). */
  days: number;
  /** To the creator (this sub-wallet), in BNB. */
  creatorBps: number;
  /** To holders of at least 10,000 tokens, in BNB, as dividends they withdraw. */
  holdersBps: number;
  /** Burned (bought back and destroyed). */
  burnBps: number;
  /** Added to the token's liquidity. */
  liquidityBps: number;
}

export interface FlapLaunchParams {
  name: string;
  symbol: string;
  /** Uploaded with the image to Flap's IPFS. Only with an image (Flap's upload takes both together). */
  description?: string;
  website?: string;
  twitter?: string;
  telegram?: string;
  /** PNG, JPEG, GIF or WebP up to 1 MB; none for a token without an image. */
  image?: { bytes: Uint8Array; type: string };
  kind: 'standard' | 'tax';
  tax?: FlapTaxConfig;
  /** The creator's first buy, in the launch transaction. Pay BNB, or USDC swapped to BNB first. None when 0 or absent. */
  initialBuy?: { pay: 'BNB' | 'USDC'; amount: bigint };
  /** Reserve the token address on the Portal first (0.01 BNB fee), so nobody can launch another token at it. */
  lockSalt?: boolean;
}

export interface FlapLaunchPlan {
  /** The address the token will have (CREATE2, mined to Flap's required suffix). */
  token: Address;
  salt: Hex;
  /** BNB into the first buy, and the tokens it should get (an estimate on the fresh curve). */
  bnbIn: bigint;
  tokensOut: bigint;
  /** BNB the launch needs for gas (twice the gas price), plus the salt lock fee if asked. */
  gas: bigint;
  lockFee: bigint;
}

export interface FlapTrade {
  tx: Hex;
  block?: number;
  /** Seconds since epoch. */
  time: number;
  side: 'buy' | 'sell';
  trader: Address;
  /** BNB in or out, and tokens, as decimal text (from Flap's API) or wei-exact text (from events). */
  bnb: string;
  amount: string;
}

export interface FlapLaunchEvent {
  token: Address;
  name: string;
  symbol: string;
  creator: Address;
  time: number;
  block: number;
}

export interface FlapActivityPage {
  /** Tokens launched or traded in this window, newest first. */
  tokens: FlapToken[];
  launches: FlapLaunchEvent[];
  trades: (FlapTrade & { token: Address })[];
  fromBlock: number;
  toBlock: number;
  /** The block to pass as `before` for the next older page; absent when the RPC keeps no older logs. */
  next?: number;
  /** Why there is no older page, in plain words. */
  note?: string;
}

export interface FlapTaxInfo {
  buyBps: number;
  sellBps: number;
  creatorBps: number;
  holdersBps: number;
  burnBps: number;
  liquidityBps: number;
  /** BNB (wei) the tax has paid out so far to the creator (or vault) and to holders; tokens burned. */
  sentToCreator: bigint;
  sentToHolders: bigint;
  burned: bigint;
  /** Who receives the creator's share; a vault when `vault` is set. */
  creatorShareTo: Address;
  vault?: { address: Address; riskLevel: number; official: boolean };
  /** Tokens a holder needs to earn dividends. */
  minimumShare: bigint;
  /** 'BNB', 'self' (the token itself) or another token's address. */
  dividendToken: 'BNB' | 'self' | Address;
}

export interface FlapDetails {
  token: FlapToken;
  description?: string;
  /** The image's IPFS CID (load it with image()). */
  imageCid?: string;
  links: { label: string; url: string }[];
  createdAt?: number;
  creator?: Address;
  /** Top holders from Flap's indexer. */
  holders?: { address: Address; amount: string }[];
  volume24h?: string;
  /** Tokens on the curve at which it graduates (Flap: 80% of the supply). */
  graduatesAt?: bigint;
  tax?: FlapTaxInfo;
  /** Agent ID gate: only holders of this NFT collection may trade on the curve, each up to `capBps` of the supply. */
  gate?: { nft: Address; capBps: number };
  /** What went wrong reading Flap's API (the rest comes from the chain). */
  apiError?: string;
}

export interface FlapDividends {
  token: Address;
  symbol: string;
  /** BNB (wei) ready to withdraw now, and withdrawn before. */
  pending: bigint;
  claimed: bigint;
  /** Tax waiting in the token's processor for a dispatch (shared by the creator, holders, burn, liquidity). */
  waiting: bigint;
  /** The sub-wallet's balance and the minimum to earn dividends. */
  balance: bigint;
  minimumShare: bigint;
}

export interface FlapLaunched {
  token: FlapToken;
  /** When SNAP! launched it (ms), if it did. */
  at?: number;
  hash?: Hex;
  /** BNB the tax sent to this sub-wallet as the creator so far (tax tokens). */
  earned?: bigint;
}

/** A vesting schedule: `firstBps` released at `start`, then `eachBps` every `everyDays` days. 10,000 first = full lock. */
export interface FlapLockSchedule {
  /** Unix seconds, in the future. */
  start: number;
  firstBps: number;
  everyDays: number;
  eachBps: number;
}

export interface FlapLockParams {
  token: Address;
  /** Tokens to lock, in wei (18 decimals). */
  amount: bigint;
  schedule: FlapLockSchedule;
}

export interface FlapLock {
  id: number;
  token: Address;
  symbol: string;
  beneficiary: Address;
  /** Principal held (after the locker's principal fee), claimed so far, released and not yet claimed. */
  locked: bigint;
  claimed: bigint;
  claimable: bigint;
  /** Dividends (BNB) the lock has earned and not collected; Flap keeps `dividendFeeBps` of them. */
  pendingDividends: bigint;
  dividendFeeBps: number;
  schedule: FlapLockSchedule;
  /** Unix seconds when everything is released. */
  fullyReleasedAt: number;
  transferable: boolean;
}

export interface FlapActions {
  /** Tokens trading on Flap testnet: recent launches and trades (on-chain), plus Flap's trending and Pool Launch boards. */
  tokens(opts?: { signal?: AbortSignal; includeBoard?: boolean }): Promise<FlapToken[]>;
  /** One page of Flap's board (trending by default, or by market cap), and the cursor for the next. */
  board(opts?: { cursor?: string; sort?: 'trending' | 'marketCap'; signal?: AbortSignal }): Promise<{ tokens: FlapToken[]; next?: string }>;
  /** On-chain launches and trades in about 75 minutes of blocks ending at `before` (default: now). Page back with `next`. */
  activity(opts?: { before?: number; signal?: AbortSignal }): Promise<FlapActivityPage>;
  /** One Flap token by address (a pasted contract), or an error when it isn't a Flap token. */
  token(address: string): Promise<FlapToken>;
  /** A token's details: curve, holders, description, links, tax split, gate. */
  details(token: Address, opts?: { signal?: AbortSignal }): Promise<FlapDetails>;
  /** A token's trades, newest first: Flap's API keeps every curve trade since launch; on-chain events cover the last hour. */
  history(token: Address, opts?: { signal?: AbortSignal }): Promise<{ trades: FlapTrade[]; source: 'flap' | 'chain' }>;
  /** A token image from Flap's IPFS gateway as a data: URL (fetched through the routed fetch, never by the page). */
  image(cid: string, opts?: { signal?: AbortSignal }): Promise<string>;
  quoteBuy(token: Address, bnbIn: bigint): Promise<FlapQuote>;
  /** With `subWallet`, a PancakeSwap sell is simulated from it (exact, tax sale included). */
  quoteSell(token: Address, amount: bigint, subWallet?: number): Promise<FlapQuote>;
  /** USDC to BNB on PancakeSwap v2 (6-decimal USDC in), for the panel's "pay with USDC" estimate. */
  quoteUsdcToBnb(usdcIn: bigint): Promise<bigint>;
  buy(subWallet: number, p: FlapBuyParams, opts?: ActionOptions): Promise<ActionResult & { tokensOut: bigint }>;
  sell(subWallet: number, p: FlapSellParams, opts?: ActionOptions): Promise<ActionResult & { bnbOut: bigint }>;
  /** Checks a launch and estimates it (first buy, gas) without sending anything. */
  planLaunch(subWallet: number, p: FlapLaunchParams): Promise<Omit<FlapLaunchPlan, 'token' | 'salt'>>;
  /** Launches a token from the sub-wallet (one sheet: lock, USDC swap, launch), uploading the image after the sheet. */
  launch(subWallet: number, p: FlapLaunchParams, opts?: ActionOptions): Promise<ActionResult & { token: Address; tokensOut: bigint }>;
  /** Tokens this sub-wallet launched (kept locally, plus any launch in the last hour of events). */
  launched(subWallet: number): Promise<FlapLaunched[]>;
  /** A tax token's dividends for this sub-wallet. */
  dividends(subWallet: number, token: Address): Promise<FlapDividends>;
  /** Passes on a tax token's collected tax (dispatch): the creator's share, holders' dividends, burn, liquidity. Anyone may. */
  distributeTax(subWallet: number, token: Address, opts?: ActionOptions): Promise<ActionResult & { waiting: bigint }>;
  /** Dispatches the token's collected tax if any is waiting, then withdraws this sub-wallet's dividends. */
  claimDividends(subWallet: number, token: Address, opts?: ActionOptions): Promise<ActionResult & { amount: bigint }>;
  /** Locks this sub-wallet is the beneficiary of (the newest locks on Flap's locker, plus the ones it made). */
  locks(subWallet: number): Promise<FlapLock[]>;
  /** Locks tokens under a vesting schedule in Flap's Token Locker (approve, lock: one sheet). They keep earning dividends. */
  lockTokens(subWallet: number, p: FlapLockParams, opts?: ActionOptions): Promise<ActionResult & { lockId: number }>;
  /** Claims a lock's released tokens (and settles its dividends). */
  claimLock(subWallet: number, lockId: number, opts?: ActionOptions): Promise<ActionResult & { amount: bigint }>;
  /** Collects a lock's dividends only. */
  collectLock(subWallet: number, lockId: number, opts?: ActionOptions): Promise<ActionResult & { amount: bigint }>;
  /** Hands the whole lock to another address (claim first to keep what's released). */
  transferLock(subWallet: number, lockId: number, to: string, opts?: ActionOptions): Promise<ActionResult>;
  /** Irreversible: settles dividends, then burns everything still in the lock, released or not. */
  renounceLock(subWallet: number, lockId: number, opts?: ActionOptions): Promise<ActionResult>;
  /** Stop showing a token this sub-wallet no longer cares about (sold out, dust). */
  forget(subWallet: number, token: Address): Promise<void>;
}

// ------------------------------------------------------------------ pure helpers (shared with the demo)

export const stageOf = (status: number): FlapStage => (status === 1 ? 'curve' : status === 4 ? 'dex' : 'other');

/** BNB for `tokens` at `price` (both 18 decimals). */
export const valueAt = (tokens: bigint, price: bigint) => (tokens * price) / 10n ** 18n;

export const stageLabel = (s: FlapStage) => (s === 'curve' ? 'On the bonding curve' : s === 'dex' ? 'Graduated to PancakeSwap' : 'Not trading');

export const routeLabel = (r: FlapRoute | undefined) =>
  r === 'pancakeswap' ? 'PancakeSwap v2 router (fee-on-transfer swap)' : r === 'flap' ? "Flap's Portal, which routes to the token's DEX pool" : "Flap's Portal, on the bonding curve";

/** The route a token trades on: the curve, PancakeSwap v2 (a v2 pool against WBNB) or Flap's Portal (other pools). */
export const routeOf = (t: Pick<FlapToken, 'stage' | 'route'>): FlapRoute => (t.stage === 'curve' ? 'curve' : (t.route ?? 'flap'));

export function portalCall(inputToken: Address, outputToken: Address, amountIn: bigint, minOutput: bigint) {
  return {
    address: FLAP_PORTAL,
    abi: flapPortalAbi,
    functionName: 'swapExactInput',
    args: [{ inputToken, outputToken, inputAmount: amountIn, minOutputAmount: minOutput, permitData: '0x' as Hex }],
    value: inputToken === NATIVE ? amountIn : undefined,
  } as const;
}

/** A PancakeSwap v2 fee-on-transfer buy (BNB in) or sell (tokens in) of a Flap token. */
export function routerCall(side: 'buy' | 'sell', token: Address, amountIn: bigint, minOutput: bigint, to: Address, until = deadline()) {
  return side === 'buy'
    ? ({ address: ROUTER, abi: flapRouterAbi, functionName: 'swapExactETHForTokensSupportingFeeOnTransferTokens', args: [minOutput, [WBNB, token], to, until], value: amountIn } as const)
    : ({ address: ROUTER, abi: flapRouterAbi, functionName: 'swapExactTokensForETHSupportingFeeOnTransferTokens', args: [amountIn, minOutput, [token, WBNB], to, until] } as const);
}

/** The trade call for a token on its route. */
export function tradeCall(t: Pick<FlapToken, 'address' | 'stage' | 'route'>, side: 'buy' | 'sell', amountIn: bigint, minOutput: bigint, to: Address) {
  if (routeOf(t) === 'pancakeswap') return routerCall(side, t.address, amountIn, minOutput, to);
  return side === 'buy' ? portalCall(NATIVE, t.address, amountIn, minOutput) : portalCall(t.address, NATIVE, amountIn, minOutput);
}

const tradeStep = (t: FlapToken, side: 'buy' | 'sell'): PlannedSignature => {
  const c = tradeCall(t, side, 1n, 0n, ROUTER);
  return { label: `${side === 'buy' ? 'Buy' : 'Sell'} ${t.symbol}`, functionName: c.functionName, contract: c.address };
};

/** Tokens a first buy of `bnbIn` gets on a fresh curve (Flap's 1% fee and the buy tax taken from the BNB). An estimate. */
export function freshCurveOut(bnbIn: bigint, buyTaxBps = 0): bigint {
  const net = (Number(bnbIn) / 1e18) * 0.99 * (1 - buyTaxBps / 10_000);
  const tokens = 1_000_000_000 + CURVE.h - CURVE.k / (CURVE.r + net);
  return BigInt(Math.max(0, Math.floor(tokens))) * 10n ** 18n;
}

/** The CREATE2 init-code hash of a Portal clone of `impl` (an EIP-1167 minimal proxy). */
export function cloneCodeHash(impl: Address): Hex {
  return keccak256(`0x3d602d80600a3d3981f3363d3d373d3d3d363d73${impl.slice(2).toLowerCase()}5af43d82803e903d91602b57fd5bf3`);
}

/**
 * A salt whose Portal clone address ends with `suffix` ("8888" standard, "7777" tax), as the Portal requires. About
 * 65,000 tries on average: raw keccak in chunks, yielding between them so the page stays responsive.
 */
export async function findSalt(kind: 'standard' | 'tax', signal?: AbortSignal): Promise<{ salt: Hex; token: Address }> {
  const want = kind === 'tax' ? 0x77 : 0x88;
  const buf = new Uint8Array(85);
  buf[0] = 0xff;
  buf.set(hexToBytes(FLAP_PORTAL), 1);
  const seed = new Uint8Array(32);
  globalThis.crypto.getRandomValues(seed);
  buf.set(seed, 21);
  buf.set(hexToBytes(cloneCodeHash(kind === 'tax' ? FLAP_TAX_IMPL : FLAP_STANDARD_IMPL)), 53);
  const view = new DataView(buf.buffer);
  for (let round = 0; round < 2_000; round++) {
    if (signal?.aborted) throw signal.reason;
    for (let n = 0; n < 20_000; n++) {
      view.setUint32(49, view.getUint32(49) + 1);
      const h = keccak_256(buf);
      // The address is the hash's last 20 bytes: its last two bytes are the four hex digits Flap requires.
      if (h[30] === want && h[31] === want) {
        return { salt: bytesToHex(buf.slice(21, 53)), token: getAddress(bytesToHex(h.slice(12))) };
      }
    }
    await new Promise((r) => setTimeout(r, 0));
  }
  throw new Error("Couldn't find an address for the token. Try again.");
}

/** The tax config checked against the Portal's rules (each rate 0 or 1% to 10%, shares summing to 100%). */
export function checkTax(t: FlapTaxConfig | undefined): FlapTaxConfig {
  if (!t) throw new Error('Set the tax for a tax token');
  const rate = (x: number, side: string) => {
    if (!Number.isInteger(x) || !(x === 0 || (x >= 100 && x <= 1000))) throw new Error(`The ${side} tax must be 0, or 1% to 10%`);
  };
  rate(t.buyBps, 'buy');
  rate(t.sellBps, 'sell');
  if (t.buyBps === 0 && t.sellBps === 0) throw new Error('A tax token needs a buy or sell tax (or launch a standard token)');
  if (!Number.isInteger(t.days) || t.days < 1 || t.days > 3650) throw new Error('The tax lasts 1 to 3,650 days');
  const shares = [t.creatorBps, t.holdersBps, t.burnBps, t.liquidityBps];
  if (shares.some((s) => !Number.isInteger(s) || s < 0)) throw new Error('Tax shares must be whole percentages');
  if (shares.reduce((a, b) => a + b, 0) !== 10_000) throw new Error('The tax shares must add up to 100%');
  return t;
}

/** Name and symbol as the launch takes them (trimmed, with Flap-like limits). */
export function checkNames(p: Pick<FlapLaunchParams, 'name' | 'symbol'>) {
  const name = p.name.trim();
  const symbol = p.symbol.trim();
  if (!name || name.length > 32) throw new Error('Give the token a name of 1 to 32 characters');
  if (!/^[A-Za-z0-9$_.-]{1,12}$/.test(symbol)) throw new Error('The symbol is 1 to 12 letters, digits or $ _ . -');
  return { name, symbol };
}

/** The launch call: newTokenV7 for a standard token, newTokenV6 for a tax token (the creator's share to `creator`). */
export function launchCall(p: FlapLaunchParams, salt: Hex, meta: string, quoteAmt: bigint, creator: Address) {
  const { name, symbol } = checkNames(p);
  if (p.kind === 'tax') {
    const t = checkTax(p.tax);
    return {
      address: FLAP_PORTAL,
      abi: flapPortalAbi,
      functionName: 'newTokenV6',
      args: [
        {
          name,
          symbol,
          meta,
          dexThresh: 1, // graduates at 80% of the supply sold (the only threshold open)
          salt,
          migratorType: 1, // a PancakeSwap v2 pool (required for tax tokens)
          quoteToken: NATIVE,
          quoteAmt,
          beneficiary: creator,
          permitData: '0x' as Hex,
          extensionID: zeroHash,
          extensionData: '0x' as Hex,
          dexId: 0,
          lpFeeProfile: 0,
          buyTaxRate: t.buyBps,
          sellTaxRate: t.sellBps,
          taxDuration: BigInt(t.days) * 86_400n,
          antiFarmerDuration: t.holdersBps > 0 ? 3_600n : 0n,
          mktBps: t.creatorBps,
          deflationBps: t.burnBps,
          dividendBps: t.holdersBps,
          lpBps: t.liquidityBps,
          minimumShareBalance: MIN_SHARE,
          dividendToken: NATIVE, // holders are paid in BNB
          commissionReceiver: NATIVE,
          tokenVersion: 6,
        },
      ],
      value: quoteAmt > 0n ? quoteAmt : undefined,
    } as const;
  }
  const none = { feeType: 0, bps: 0, marketingAddress: NATIVE, dividendToken: NATIVE, minimumShareBalance: 0n };
  return {
    address: FLAP_PORTAL,
    abi: flapPortalAbi,
    functionName: 'newTokenV7',
    args: [
      {
        name,
        symbol,
        meta,
        dexThresh: 1,
        salt,
        migratorType: 3, // PancakeSwap Infinity CL after graduation (the migrator for standard V3 tokens)
        quoteToken: NATIVE,
        quoteAmt,
        permitData: '0x' as Hex,
        extensionID: zeroHash,
        extensionData: '0x' as Hex,
        dexId: 0,
        buyTaxRate: 0,
        sellTaxRate: 0,
        taxDuration: 0n,
        antiFarmerDuration: 0n,
        commissionReceiver: NATIVE,
        tokenVersion: 7,
        // The only revenue mode open for standard tokens: the pool's LP fee after graduation, to holders in BNB.
        feeConfigs: [{ feeType: 2, bps: 10_000, marketingAddress: NATIVE, dividendToken: NATIVE, minimumShareBalance: MIN_SHARE }, none, none, none],
      },
    ],
    value: quoteAmt > 0n ? quoteAmt : undefined,
  } as const;
}

const who = (address: Address) => ({ label: 'From', value: address });
const taxRow = (t: FlapToken, side: 'buy' | 'sell') => {
  const bps = side === 'buy' ? t.buyTaxBps : t.sellTaxBps;
  const flapFee = routeOf(t) === 'pancakeswap' ? "PancakeSwap's 0.2% pool fee" : "Flap's 1% fee";
  return { label: 'Fees', value: `${flapFee}${bps > 0 ? ` and the token's ${bps / 100}% ${side} tax` : ''}, included in the estimate` };
};
const impactRow = (impactBps?: number) => (impactBps !== undefined ? [{ label: 'Price impact', value: `${(impactBps / 100).toFixed(2)}%` }] : []);

const PRIVATE = ['That this account is yours: the relay funded it with no on-chain link to you'];

export function buyIntent(t: FlapToken, p: FlapBuyParams, bnbIn: bigint, tokensOut: bigint, slippageBps: number, from: Address, impactBps?: number, note?: string): SignIntent {
  const steps: PlannedSignature[] = [...(p.pay === 'USDC' ? swapSteps('USDC', 'BNB') : []), tradeStep(t, 'buy')];
  return {
    title: `Buy ${t.symbol} on Flap`,
    rows: [
      { label: 'Token', value: `${t.name} (${t.symbol}) · ${t.address}` },
      ...(p.pay === 'USDC' ? [{ label: 'Pay', value: `${fmt(p.amount, 6, 2)} USDC, swapped to about ${fmt(bnbIn, 18, 6)} BNB on PancakeSwap` }] : [{ label: 'Pay', value: `${fmt(bnbIn, 18, 6)} BNB` }]),
      { label: 'Receive about', value: `${fmt(tokensOut, FLAP_DECIMALS, 2)} ${t.symbol}` },
      { label: 'At least', value: `${fmt(minOut(tokensOut, slippageBps), FLAP_DECIMALS, 2)} ${t.symbol} (${slippageBps / 100}% slippage)` },
      ...impactRow(impactBps),
      { label: 'Where', value: `${stageLabel(t.stage)}, through ${routeLabel(routeOf(t))}` },
      taxRow(t, 'buy'),
      ...(note ? [{ label: 'Note', value: note }] : []),
      who(from),
    ],
    private: PRIVATE,
    public: [`That this account bought ${t.symbol} on Flap, the amount and the price`, ...(p.pay === 'USDC' ? ['Its USDC to BNB swap on PancakeSwap'] : []), "Flap's site and API list every trader of a token by address"],
    steps,
  };
}

export function sellIntent(t: FlapToken, p: FlapSellParams, bnbOut: bigint, slippageBps: number, from: Address, usdcOut?: bigint, impactBps?: number): SignIntent {
  const toUsdc = p.receive === 'USDC';
  const spender = routeOf(t) === 'pancakeswap' ? 'PancakeSwap' : 'Flap';
  return {
    title: `Sell ${fmt(p.amount, FLAP_DECIMALS, 2)} ${t.symbol} on Flap`,
    rows: [
      { label: 'Token', value: `${t.name} (${t.symbol}) · ${t.address}` },
      { label: 'Sell', value: `${fmt(p.amount, FLAP_DECIMALS, 2)} ${t.symbol}` },
      { label: 'Receive about', value: toUsdc && usdcOut !== undefined ? `${fmt(usdcOut, 6, 2)} USDC (${fmt(bnbOut, 18, 6)} BNB swapped on PancakeSwap)` : `${fmt(bnbOut, 18, 6)} BNB` },
      { label: 'At least', value: `${fmt(minOut(bnbOut, slippageBps), 18, 6)} BNB from the sale (${slippageBps / 100}% slippage)` },
      ...impactRow(impactBps),
      { label: 'Where', value: `${stageLabel(t.stage)}, through ${routeLabel(routeOf(t))}` },
      taxRow(t, 'sell'),
      who(from),
    ],
    private: PRIVATE,
    public: [`That this account sold ${t.symbol} on Flap, the amount and the price`, ...(toUsdc ? ['Its BNB to USDC swap on PancakeSwap'] : [])],
    steps: [approveStep(t.address, `Allow ${spender} to take ${t.symbol}`), tradeStep(t, 'sell'), ...(toUsdc ? swapSteps('BNB', 'USDC') : [])],
  };
}

export function launchIntent(p: FlapLaunchParams, plan: FlapLaunchPlan, from: Address): SignIntent {
  const { name, symbol } = checkNames(p);
  const tax = p.kind === 'tax' ? checkTax(p.tax) : undefined;
  const buy = p.initialBuy && p.initialBuy.amount > 0n ? p.initialBuy : undefined;
  const pct = (bps: number) => `${bps / 100}%`;
  const fn = p.kind === 'tax' ? 'newTokenV6' : 'newTokenV7';
  return {
    title: `Launch ${symbol} on Flap`,
    rows: [
      { label: 'Token', value: `${name} (${symbol})` },
      { label: 'Address', value: `${plan.token} (fixed by the salt SNAP! found)` },
      {
        label: 'Type',
        value: tax
          ? `Tax token: ${pct(tax.buyBps)} on buys, ${pct(tax.sellBps)} on sells, for ${tax.days} days`
          : 'Standard token, no tax (after graduation its pool fee is paid to holders)',
      },
      ...(tax
        ? [
            {
              label: 'Tax goes',
              value: [
                tax.creatorBps && `${pct(tax.creatorBps)} to you (this account)`,
                tax.holdersBps && `${pct(tax.holdersBps)} to holders of 10,000+ tokens`,
                tax.burnBps && `${pct(tax.burnBps)} burned`,
                tax.liquidityBps && `${pct(tax.liquidityBps)} to liquidity`,
              ]
                .filter(Boolean)
                .join(', '),
            },
          ]
        : []),
      {
        label: 'Image',
        value: p.image ? "Uploaded with the description to Flap's IPFS after you confirm (public, permanent)" : 'None',
      },
      ...(buy
        ? [
            {
              label: 'First buy',
              value: `${buy.pay === 'USDC' ? `${fmt(buy.amount, 6, 2)} USDC, swapped to about ` : ''}${fmt(plan.bnbIn, 18, 6)} BNB for about ${fmt(plan.tokensOut, FLAP_DECIMALS, 0)} ${symbol}`,
            },
          ]
        : [{ label: 'First buy', value: 'None' }]),
      ...(p.lockSalt ? [{ label: 'Reserve address', value: `${fmt(plan.lockFee, 18, 4)} BNB to Flap, so nobody launches at this address first` }] : []),
      { label: 'Graduates', value: 'At 80% of the supply sold, to a PancakeSwap pool' },
      who(from),
    ],
    private: PRIVATE,
    public: [
      'That this account created the token, its name, symbol and settings',
      ...(p.image ? ['The image and description, on IPFS through Flap (Flap sees them, not your IP)'] : []),
      ...(buy ? ['The first buy, its amount and price'] : []),
      "Flap's site lists the token with this account as its creator",
    ],
    steps: [
      ...(p.lockSalt ? [{ label: 'Reserve the token address', functionName: 'lockSalt', contract: FLAP_PORTAL }] : []),
      ...(buy?.pay === 'USDC' ? swapSteps('USDC', 'BNB') : []),
      // Twice: the sheet is asked first (before the image upload), then the launch itself goes through.
      { label: `Launch ${symbol}`, functionName: fn, contract: FLAP_PORTAL, repeat: 2 },
    ],
  };
}

export function claimIntent(d: FlapDividends, from: Address, dispatch: boolean): SignIntent {
  return {
    title: `Claim ${d.symbol} dividends`,
    rows: [
      { label: 'Token', value: `${d.symbol} · ${d.token}` },
      { label: 'Ready now', value: `${fmt(d.pending, 18, 6)} BNB` },
      ...(dispatch ? [{ label: 'First', value: `Pass on ${fmt(d.waiting, 18, 6)} BNB of tax waiting in the token (shared by the creator, holders, burn and liquidity)` }] : []),
      { label: 'Your holding', value: `${fmt(d.balance, FLAP_DECIMALS, 2)} ${d.symbol} (at least ${fmt(d.minimumShare, FLAP_DECIMALS, 0)} earn dividends)` },
      who(from),
    ],
    private: PRIVATE,
    public: ['That this account withdrew its dividends from the token, and how much'],
    steps: [...(dispatch ? [{ label: 'Pass on the tax', functionName: 'dispatch', optional: true }] : []), { label: 'Withdraw dividends', functionName: 'withdrawDividends' }],
  };
}

export function distributeIntent(t: Pick<FlapToken, 'symbol' | 'address'>, waiting: bigint, tax: FlapTaxInfo | undefined, from: Address): SignIntent {
  const pct = (bps: number) => `${bps / 100}%`;
  const toYou = tax && tax.creatorShareTo === from && tax.creatorBps > 0;
  return {
    title: `Pass on ${t.symbol}'s collected tax`,
    rows: [
      { label: 'Token', value: `${t.symbol} · ${t.address}` },
      { label: 'Waiting', value: `${fmt(waiting, 18, 6)} BNB of tax in the token's processor` },
      ...(tax
        ? [
            {
              label: 'Goes',
              value: [
                tax.creatorBps && `${pct(tax.creatorBps)} to the creator${toYou ? ' (this account)' : tax.vault ? ' (its vault)' : ''}`,
                tax.holdersBps && `${pct(tax.holdersBps)} to holders as dividends`,
                tax.burnBps && `${pct(tax.burnBps)} to burn`,
                tax.liquidityBps && `${pct(tax.liquidityBps)} to liquidity`,
              ]
                .filter(Boolean)
                .join(', '),
            },
          ]
        : []),
      who(from),
    ],
    private: PRIVATE,
    public: ['That this account called dispatch on the token (anyone may)'],
    steps: [{ label: 'Pass on the tax', functionName: 'dispatch' }],
  };
}

/** The schedule as the locker takes it (its rules: start in the future, a partial first release needs a cycle). */
export function checkSchedule(sc: FlapLockSchedule, now = Math.floor(Date.now() / 1000)) {
  if (!Number.isInteger(sc.start) || sc.start <= now + 60) throw new Error('The first release must be at least a minute from now');
  if (!Number.isInteger(sc.firstBps) || sc.firstBps < 0 || sc.firstBps > 10_000) throw new Error('The first release is 0% to 100%');
  if (sc.firstBps < 10_000) {
    if (!Number.isInteger(sc.eachBps) || sc.eachBps <= 0 || sc.eachBps > 10_000) throw new Error('Release a share of 0.01% to 100% each period');
    if (!(sc.everyDays > 0) || sc.everyDays > 3650) throw new Error('Release every 1 to 3,650 days');
  }
  return {
    tgeDate: BigInt(sc.start),
    tgeBps: sc.firstBps,
    cycle: sc.firstBps < 10_000 ? BigInt(Math.round(sc.everyDays * 86_400)) : 0n,
    cycleBps: sc.firstBps < 10_000 ? sc.eachBps : 0,
  };
}

/** When everything is released. */
export function releasedAt(sc: FlapLockSchedule): number {
  if (sc.firstBps >= 10_000 || sc.eachBps <= 0) return sc.start;
  return sc.start + Math.ceil((10_000 - sc.firstBps) / sc.eachBps) * Math.round(sc.everyDays * 86_400);
}

const dateText = (s: number) => new Date(s * 1000).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
export const scheduleText = (sc: FlapLockSchedule) =>
  sc.firstBps >= 10_000
    ? `All released on ${dateText(sc.start)}`
    : `${sc.firstBps / 100}% on ${dateText(sc.start)}, then ${sc.eachBps / 100}% every ${sc.everyDays} day${sc.everyDays === 1 ? '' : 's'}; all released by ${dateText(releasedAt(sc))}`;

export function lockIntent(symbol: string, p: FlapLockParams, fee: { creationFee: bigint; principalBps: number; dividendBps: number }, from: Address): SignIntent {
  return {
    title: `Lock ${fmt(p.amount, FLAP_DECIMALS, 2)} ${symbol}`,
    rows: [
      { label: 'Token', value: `${symbol} · ${p.token}` },
      { label: 'Lock', value: `${fmt(p.amount, FLAP_DECIMALS, 2)} ${symbol} in Flap's Token Locker` },
      { label: 'Release', value: scheduleText(p.schedule) },
      { label: 'Flap keeps', value: `${fee.principalBps / 100}% of the tokens and ${fee.dividendBps / 100}% of their dividends${fee.creationFee > 0n ? `, plus ${fmt(fee.creationFee, 18, 4)} BNB` : ''}` },
      { label: 'Beneficiary', value: `${from} (this account)` },
    ],
    private: PRIVATE,
    public: ['That this account locked the tokens, how many and the schedule'],
    steps: [approveStep(p.token, `Allow the locker to take ${symbol}`), { label: 'Lock', functionName: 'lock', contract: FLAP_LOCKER }],
  };
}

export function lockActionIntent(l: FlapLock, kind: 'claim' | 'collect' | 'transfer' | 'renounce', from: Address, to?: Address): SignIntent {
  const head = { label: 'Lock', value: `#${l.id} · ${fmt(l.locked - l.claimed, FLAP_DECIMALS, 2)} ${l.symbol} still locked` };
  const rows =
    kind === 'claim'
      ? [head, { label: 'Claim', value: `${fmt(l.claimable, FLAP_DECIMALS, 2)} ${l.symbol} released so far` }, ...(l.pendingDividends > 0n ? [{ label: 'And', value: `about ${fmt(l.pendingDividends, 18, 9)} BNB of dividends` }] : [])]
      : kind === 'collect'
        ? [head, { label: 'Collect', value: `about ${fmt(l.pendingDividends, 18, 9)} BNB of dividends (Flap keeps ${l.dividendFeeBps / 100}%)` }]
        : kind === 'transfer'
          ? [head, { label: 'New beneficiary', value: `${to} (gets the whole lock, released tokens and unpaid dividends included)` }]
          : [head, { label: 'Burns', value: `Every ${l.symbol} still in the lock, released or not, sent to 0x…dead. This can't be undone.` }];
  return {
    title: kind === 'claim' ? `Claim ${l.symbol} from lock #${l.id}` : kind === 'collect' ? `Collect lock #${l.id} dividends` : kind === 'transfer' ? `Hand over lock #${l.id}` : `Burn lock #${l.id}`,
    rows: [...rows, who(from)],
    private: PRIVATE,
    public: [kind === 'transfer' ? 'That this account handed the lock to that address: the two are linked in public' : `That this account ${kind === 'renounce' ? 'burned' : kind === 'claim' ? 'claimed from' : 'collected from'} its lock`],
    steps: [{ label: kind === 'claim' ? 'Claim' : kind === 'collect' ? 'Collect' : kind === 'transfer' ? 'Hand over' : 'Burn', functionName: kind === 'claim' ? 'claim' : kind === 'collect' ? 'collect' : kind === 'transfer' ? 'transferBeneficiary' : 'renounceBeneficiary', contract: FLAP_LOCKER }],
  };
}

/** The image part of a launch: type and size SNAP! accepts. */
export function checkImage(img: FlapLaunchParams['image']) {
  if (!img) return;
  if (!IMAGE_TYPES.includes(img.type)) throw new Error('The image must be a PNG, JPEG, GIF or WebP');
  if (img.bytes.length === 0) throw new Error('That image is empty');
  if (img.bytes.length > MAX_IMAGE_BYTES) throw new Error('The image must be 1 MB or less');
}

/** A link as Flap's metadata takes it: https only, or nothing. */
const link = (u?: string) => {
  const s = u?.trim();
  if (!s) return null;
  if (!/^https:\/\/[^\s]+$/.test(s)) throw new Error(`Links must start with https:// (${s})`);
  return s;
};

/** Flap's upload request (GraphQL multipart): the form body and its content type. Built by hand so it is plain bytes. */
export function uploadBody(p: FlapLaunchParams): { body: Uint8Array; contentType: string } {
  const img = p.image!;
  const operations = JSON.stringify({
    query: 'mutation Create($file: Upload!, $meta: MetadataInput!) { create(file: $file, meta: $meta) }',
    variables: {
      file: null,
      meta: {
        description: (p.description ?? '').trim(),
        website: link(p.website),
        twitter: link(p.twitter),
        telegram: link(p.telegram),
        github: null,
        youtube: null,
        debox: null,
        ave_community: null,
        buy: null,
        sell: null,
        // Not the sub-wallet: the chain already says who created the token; the upload need not.
        creator: zeroAddress,
      },
    },
  });
  const boundary = `----snapflap${Math.random().toString(16).slice(2)}${Date.now().toString(16)}`;
  const ext = img.type.split('/')[1] === 'jpeg' ? 'jpg' : img.type.split('/')[1];
  const enc = new TextEncoder();
  const head = enc.encode(
    `--${boundary}\r\nContent-Disposition: form-data; name="operations"\r\n\r\n${operations}\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="map"\r\n\r\n{"0":["variables.file"]}\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="0"; filename="image.${ext}"\r\nContent-Type: ${img.type}\r\n\r\n`,
  );
  const tail = enc.encode(`\r\n--${boundary}--\r\n`);
  const body = new Uint8Array(head.length + img.bytes.length + tail.length);
  body.set(head, 0);
  body.set(img.bytes, head.length);
  body.set(tail, head.length + img.bytes.length);
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

// ------------------------------------------------------------------ the live adapter

type TokenState = {
  status: number;
  reserve: bigint;
  circulatingSupply: bigint;
  price: bigint;
  tokenVersion: number;
  dexSupplyThresh: bigint;
  quoteTokenAddress: Address;
  buyTaxRate: bigint;
  sellTaxRate: bigint;
  pool: Address;
  progress: bigint;
};

type TaxInfoRaw = {
  marketBps: number;
  deflationBps: number;
  lpBps: number;
  dividendBps: number;
  buyTaxRate: number;
  sellTaxRate: number;
  burntTokenAmount: bigint;
  totalQuoteSentToDividend: bigint;
  totalQuoteSentToMarketing: bigint;
  dividendToken: Address;
  quoteToken: Address;
  minimumShareBalance: bigint;
  vaultInfo: { addr: Address; factory: Address; riskLevel: number; isOfficialVault: boolean; isVault: boolean };
};

interface ApiCoin {
  name?: string;
  symbol?: string;
  address?: string;
  creator?: string;
  createdAt?: number;
  holders?: { holder?: string; amount?: string }[] | number;
  metadata?: { description?: string; image?: string; website?: string | null; twitter?: string | null; telegram?: string | null } | null;
  volume24h?: string | null;
  launchMode?: string;
}
interface ApiOrder {
  tx?: string;
  block?: number;
  address?: string;
  timestamp?: number;
  action?: number;
  eth?: string;
  amount?: string;
}
interface ApiBoardItem {
  coin?: { address?: string; name?: string; symbol?: string };
  marketCap?: string;
  createdAt?: number;
}

const EVENT_TOPICS = ['TokenCreated', 'TokenBought', 'TokenSold'] as const;
/** Public RPCs cap a log query at 5,000 blocks; publicnode keeps about 10,000 blocks (75 minutes) of logs. */
const LOG_WINDOW = 5_000n;

const isDividendInfo = (x: unknown): x is readonly [bigint, bigint] => Array.isArray(x) && x.length === 2;

export function createFlap(ctx: ProtocolContext): ProtocolAdapter<FlapActions> {
  const meta = {
    id: 'flap' as const,
    name: 'Flap',
    category: 'meme' as const,
    tab: 'Trade',
    network: 'BNB testnet' as const,
    summary: 'Trade, launch and track meme coins on Flap from this account',
    notes: [
      'Testnet meme coins are worthless. Selling pays BNB (or USDC if you choose), and both go back to your private balance from the Accounts page.',
      'On the curve Flap takes 1% of every trade; graduated tokens trade on PancakeSwap (0.2% on testnet). Some tokens add their own tax. The default slippage is 5%, and SNAP! refuses a trade that moves the price 20% or more.',
      "The token list comes from the last 75 minutes of on-chain activity (page further back as far as the RPC keeps logs) and Flap's own boards; paste any Flap token address to trade it.",
    ],
    mainNotes: [
      'Testnet meme coins are worthless. Selling pays BNB (or USDC if you choose), and both go back to your private balance with Shield.',
      'On the curve Flap takes 1% of every trade; graduated tokens trade on PancakeSwap (0.2% on testnet). Some tokens add their own tax. The default slippage is 5%, and SNAP! refuses a trade that moves the price 20% or more.',
      "The token list comes from the last 75 minutes of on-chain activity (page further back as far as the RPC keeps logs) and Flap's own boards; paste any Flap token address to trade it.",
    ],
    contracts: [
      { address: FLAP_PORTAL, name: 'Flap Portal', abi: flapPortalAbi },
      { address: ROUTER, name: 'PancakeSwap v2 router', abi: flapRouterAbi },
      { address: FLAP_TAX_HELPER, name: 'Flap TaxTokenHelper', abi: flapTaxHelperAbi },
      { address: FLAP_LOCKER, name: 'Flap Token Locker', abi: flapLockerAbi },
    ],
  };

  const names = new Map<Address, { name: string; symbol: string }>();
  const routes = new Map<Address, { route: FlapRoute; pool: Address }>();
  /** Launches seen in on-chain events this session (no address of the user's in the query). */
  const seenLaunches = new Map<Address, FlapLaunchEvent>();

  async function readState(client: PublicClient, token: Address): Promise<TokenState> {
    return (await client.readContract({ address: FLAP_PORTAL, abi: flapPortalAbi, functionName: 'getTokenV8Safe', args: [token] })) as unknown as TokenState;
  }

  async function nameOf(client: PublicClient, token: Address) {
    const known = names.get(token);
    if (known) return known;
    const [name, symbol] = await Promise.all([
      client.readContract({ address: token, abi: erc20Abi, functionName: 'name' }).catch(() => 'Unknown'),
      client.readContract({ address: token, abi: erc20Abi, functionName: 'symbol' }).catch(() => '???'),
    ]);
    const out = { name, symbol };
    names.set(token, out);
    return out;
  }

  function toToken(address: Address, s: TokenState, n: { name: string; symbol: string }, extra: Partial<FlapToken> = {}): FlapToken {
    const pool = s.pool && s.pool !== zeroAddress ? getAddress(s.pool) : undefined;
    return {
      address,
      name: n.name,
      symbol: n.symbol,
      stage: stageOf(Number(s.status)),
      kind: 'curve',
      price: s.price,
      reserve: s.reserve,
      circulating: s.circulatingSupply,
      progress: Math.min(1, Number(s.progress) / 1e18),
      marketCap: valueAt(SUPPLY, s.price),
      buyTaxBps: Number(s.buyTaxRate),
      sellTaxBps: Number(s.sellTaxRate),
      nativeQuote: s.quoteTokenAddress === zeroAddress,
      version: Number(s.tokenVersion),
      pool,
      route: routes.get(address)?.route,
      ...extra,
    };
  }

  /** A v2 pair of this token against WBNB on PancakeSwap's factory: its reserves (token, BNB), else undefined. */
  async function v2Pair(client: PublicClient, token: Address, pool: Address): Promise<{ token: bigint; bnb: bigint } | undefined> {
    try {
      const [factory, token0, token1, reserves] = await Promise.all([
        client.readContract({ address: pool, abi: pairAbi, functionName: 'factory' }),
        client.readContract({ address: pool, abi: pairAbi, functionName: 'token0' }),
        client.readContract({ address: pool, abi: pairAbi, functionName: 'token1' }),
        client.readContract({ address: pool, abi: pairAbi, functionName: 'getReserves' }),
      ]);
      if (getAddress(factory) !== PANCAKE_FACTORY) return undefined;
      const [t0, t1] = [getAddress(token0), getAddress(token1)];
      if (t0 === token && t1 === WBNB) return { token: reserves[0], bnb: reserves[1] };
      if (t1 === token && t0 === WBNB) return { token: reserves[1], bnb: reserves[0] };
      return undefined;
    } catch (e) {
      // Not a pair at all (no such functions) is "not v2"; a network error must not switch the route.
      if (e instanceof BaseError && e.walk((x) => x instanceof ContractFunctionRevertedError || x instanceof ContractFunctionZeroDataError)) return undefined;
      throw e;
    }
  }

  /** A graduated token's route and price: PancakeSwap v2 when its pool is a v2 WBNB pair there, else the Portal. */
  async function withRoute(client: PublicClient, t: FlapToken): Promise<FlapToken> {
    if (t.stage !== 'dex' || !t.pool) return t;
    const r = await v2Pair(client, t.address, t.pool);
    const route: FlapRoute = r ? 'pancakeswap' : 'flap';
    routes.set(t.address, { route, pool: t.pool });
    if (!r || r.token === 0n) return { ...t, route };
    const price = (r.bnb * 10n ** 18n) / r.token;
    return { ...t, route, price, marketCap: valueAt(SUPPLY, price), reserve: r.bnb };
  }

  /** A Pool Launch token (a FlapDirectTaxToken clone with a v2 WBNB pool), or undefined. */
  async function poolToken(client: PublicClient, token: Address): Promise<FlapToken | undefined> {
    const code = await client.getCode({ address: token }).catch(() => undefined);
    if (!code?.startsWith('0x363d3d373d3d3d363d73')) return undefined;
    const impl = getAddress(`0x${code.slice(22, 62)}`);
    if (!FLAP_POOL_TOKEN_IMPLS.includes(impl)) return undefined;
    const pool = await client.readContract({ address: PANCAKE_FACTORY, abi: factoryAbi, functionName: 'getPair', args: [token, WBNB] });
    if (pool === zeroAddress) return undefined;
    const [r, n, buy, sell, supply] = await Promise.all([
      v2Pair(client, token, getAddress(pool)),
      nameOf(client, token),
      client.readContract({ address: token, abi: taxTokenAbi, functionName: 'buyTaxRate' }).catch(() => 0),
      client.readContract({ address: token, abi: taxTokenAbi, functionName: 'sellTaxRate' }).catch(() => 0),
      client.readContract({ address: token, abi: taxTokenAbi, functionName: 'totalSupply' }),
    ]);
    if (!r) return undefined;
    const price = r.token > 0n ? (r.bnb * 10n ** 18n) / r.token : 0n;
    routes.set(token, { route: 'pancakeswap', pool: getAddress(pool) });
    return {
      address: token,
      name: n.name,
      symbol: n.symbol,
      stage: 'dex',
      kind: 'pool',
      price,
      reserve: r.bnb,
      circulating: supply,
      progress: 1,
      marketCap: valueAt(supply, price),
      buyTaxBps: Number(buy),
      sellTaxBps: Number(sell),
      nativeQuote: true,
      pool: getAddress(pool),
      route: 'pancakeswap',
    };
  }

  /** One token, on `client` (the unbatched one when a sub-wallet's action follows). */
  /**
   * A token's Flap state. The panel's quote loads it a moment before the buy or sell does: a load at most LOAD_REUSE_MS
   * old is reused, so the action reaches its sheet a few mixnet round trips sooner (the batch is simulated anyway).
   */
  const LOAD_REUSE_MS = 15_000;
  const loaded = new Map<string, { at: number; t: Promise<FlapToken> }>();
  async function load(client: PublicClient, raw: Address): Promise<FlapToken> {
    const token = getAddress(raw.toLowerCase());
    const hit = loaded.get(token);
    if (hit && Date.now() - hit.at < LOAD_REUSE_MS) return hit.t;
    const t = (async () => {
      const [s, n] = await Promise.all([readState(client, token).catch(() => undefined), nameOf(client, token)]);
      if (s && Number(s.status) !== 0) return withRoute(client, toToken(token, s, n));
      const pool = await poolToken(client, token);
      if (pool) return pool;
      throw new Error('That address is not a Flap token');
    })();
    loaded.set(token, { at: Date.now(), t });
    t.catch(() => loaded.delete(token));
    return t;
  }

  function decodeLogs(logs: { data: Hex; topics: [Hex, ...Hex[]]; blockNumber: bigint | null; transactionHash: Hex | null }[]) {
    const out: { name: (typeof EVENT_TOPICS)[number]; args: Record<string, unknown>; block: number; tx: Hex }[] = [];
    for (const l of logs) {
      try {
        const d = decodeEventLog({ abi: flapPortalAbi, data: l.data, topics: l.topics });
        if (!(EVENT_TOPICS as readonly string[]).includes(d.eventName)) continue;
        out.push({ name: d.eventName as (typeof EVENT_TOPICS)[number], args: d.args as unknown as Record<string, unknown>, block: Number(l.blockNumber ?? 0n), tx: l.transactionHash ?? '0x' });
      } catch {}
    }
    return out;
  }

  /** Portal events in [from, to], market-wide (no user address). Throws the RPC's refusal (pruned history). */
  async function portalLogs(from: bigint, to: bigint) {
    const logs = await ctx.sharedClient.getLogs({
      address: FLAP_PORTAL,
      events: flapPortalAbi.filter((x) => x.type === 'event' && (EVENT_TOPICS as readonly string[]).includes(x.name)) as never,
      fromBlock: from,
      toBlock: to,
    });
    return decodeLogs(logs as never);
  }

  /** On-chain activity in two 5,000-block windows ending at `before`. */
  async function activityPage(before?: number): Promise<{ events: ReturnType<typeof decodeLogs>; fromBlock: bigint; toBlock: bigint; next?: number; note?: string }> {
    const toBlock = before !== undefined ? BigInt(before) : await ctx.sharedClient.getBlockNumber();
    const events: ReturnType<typeof decodeLogs> = [];
    let fromBlock = toBlock + 1n;
    let note: string | undefined;
    for (let w = 0; w < 2; w++) {
      const hi = fromBlock - 1n;
      const lo = hi - LOG_WINDOW + 1n;
      if (hi < 0n) break;
      try {
        events.push(...(await portalLogs(lo < 0n ? 0n : lo, hi)));
        fromBlock = lo;
      } catch (e) {
        const why = `${(e as { details?: string }).details ?? ''} ${plainError(e)}`;
        note = /prun|history|missing|limit|range/i.test(why)
          ? 'The RPC keeps no older logs (about 75 minutes on publicnode). Older trades of a token are in its history, from Flap.'
          : `Couldn't read older blocks: ${why.trim()}`;
        break;
      }
    }
    for (const e of events) {
      if (e.name !== 'TokenCreated') continue;
      const a = e.args as { token: Address; name: string; symbol: string; creator: Address; ts: bigint };
      const token = getAddress(a.token);
      names.set(token, { name: a.name, symbol: a.symbol });
      seenLaunches.set(token, { token, name: a.name, symbol: a.symbol, creator: getAddress(a.creator), time: Number(a.ts), block: e.block });
    }
    return { events, fromBlock: fromBlock > toBlock ? toBlock : fromBlock, toBlock, next: note || fromBlock <= 0n ? undefined : Number(fromBlock - 1n), note };
  }

  /** Recent activity per token: last seen time, creator and name when launched in the window. */
  function summarize(events: ReturnType<typeof decodeLogs>) {
    const out = new Map<Address, { ts: number; creator?: Address }>();
    for (const e of events) {
      const a = e.args as { token: Address; ts: bigint; creator?: Address };
      const token = getAddress(a.token);
      const prev = out.get(token);
      out.set(token, { ...prev, ts: Math.max(prev?.ts ?? 0, Number(a.ts)), ...(e.name === 'TokenCreated' && a.creator ? { creator: getAddress(a.creator) } : {}) });
    }
    return out;
  }

  const boardItems = (items: ApiBoardItem[] | undefined) =>
    new Map(
      (items ?? []).flatMap((i) => {
        const a = i.coin?.address;
        if (!a || !isAddress(a, { strict: false })) return [];
        const token = getAddress(a.toLowerCase());
        if (i.coin?.name && i.coin.symbol) names.set(token, { name: i.coin.name, symbol: i.coin.symbol });
        const cap = Number(i.marketCap);
        return [[token, Number.isFinite(cap) ? cap : undefined] as const];
      }),
    );

  /** One page of a Flap board (names nobody: the public route). */
  async function boardPage(path: string, signal?: AbortSignal): Promise<{ items: Map<Address, number | undefined>; next?: string }> {
    const b = await ctx.json<{ items?: ApiBoardItem[]; nextCursor?: string | null }>('public', `${FLAP_TESTNET_API}${path}`, { signal, timeoutMs: 45_000 });
    return { items: boardItems(b.items), next: b.nextCursor ?? undefined };
  }

  /** Market-wide token reads (no user address): the batched client is fine. */
  async function loadMany(addresses: Address[], extra: (a: Address) => Partial<FlapToken>): Promise<FlapToken[]> {
    const list = await Promise.all(
      addresses.map(async (address) => {
        try {
          const [s, n] = await Promise.all([readState(ctx.sharedClient, address).catch(() => undefined), nameOf(ctx.sharedClient, address)]);
          if (!s || Number(s.status) === 0) return await poolToken(ctx.sharedClient, address);
          return toToken(address, s, n, extra(address));
        } catch {
          return undefined;
        }
      }),
    );
    return list.filter((t): t is FlapToken => !!t && t.stage !== 'other' && t.nativeQuote);
  }

  const order = (list: FlapToken[]) =>
    list.sort((a, b) => (a.stage !== b.stage ? (a.stage === 'curve' ? -1 : 1) : a.stage === 'curve' ? (b.lastActive ?? 0) - (a.lastActive ?? 0) : (b.marketCapUsd ?? 0) - (a.marketCapUsd ?? 0)));

  /** The tokens this sub-wallet has touched or launched, kept locally (encrypted) so they show after the logs pass. */
  const heldKey = (i: number) => String(i);
  /** One balance of the account (native BNB without `token`): one unbatched read. */
  const readAt = async (owner: Address, token?: Address): Promise<bigint> => (await balancesAt(ctx.client, owner, [{ address: token }]))[0]!;

  /**
   * An action's calls as ONE transaction (one sheet, one fee) through ctx.sendCalls. Reverts come back in plain words;
   * cancels, a locked wallet and "no fee payer" pass through as they are.
   */
  async function batch(i: number, calls: SubWalletCall[], o: ActionOptions, spends?: { token: Address | 'native'; amount: bigint }[], nativeIn?: bigint): Promise<Hex[]> {
    try {
      return await sendAll(ctx, i, calls, { ...o, spends: spends ?? spendsOf(calls), ...(nativeIn ? { nativeIn } : {}) });
    } catch (e) {
      if (passThrough(e)) throw e;
      throw new Error(plainError(e), { cause: e });
    }
  }

  async function remember(list: 'held' | 'launched', i: number, token: Address, extra?: { at: number; hash: Hex }) {
    if (list === 'held') {
      await ctx.store.update<Record<string, Address[]>>('held', {}, (m) => ({ ...m, [heldKey(i)]: [...new Set([...(m[heldKey(i)] ?? []), token])] }));
      return;
    }
    await ctx.store.update<Record<string, { token: Address; at: number; hash: Hex }[]>>('launched', {}, (m) => ({
      ...m,
      [heldKey(i)]: [...(m[heldKey(i)] ?? []).filter((x) => x.token !== token), { token, at: extra!.at, hash: extra!.hash }],
    }));
  }
  async function held(i: number): Promise<Address[]> {
    return (await ctx.store.load<Record<string, Address[]>>('held', {}))[heldKey(i)] ?? [];
  }
  async function launchedRecords(i: number) {
    return (await ctx.store.load<Record<string, { token: Address; at: number; hash: Hex }[]>>('launched', {}))[heldKey(i)] ?? [];
  }

  async function portalQuote(client: PublicClient, input: Address, output: Address, amount: bigint): Promise<bigint> {
    try {
      const { result } = await client.simulateContract({ address: FLAP_PORTAL, abi: flapPortalAbi, functionName: 'quoteExactInput', args: [{ inputToken: input, outputToken: output, inputAmount: amount }] });
      return result;
    } catch (e) {
      throw new Error(`Flap can't quote this: ${plainError(e)}`);
    }
  }

  /** PancakeSwap v2 output after the token's tax (taken from the tokens: out on a buy, in on a sell). */
  async function routerOut(client: PublicClient, t: FlapToken, side: 'buy' | 'sell', amount: bigint): Promise<bigint> {
    try {
      if (side === 'buy') {
        const out = await client.readContract({ address: ROUTER, abi: pancakeRouterAbi, functionName: 'getAmountsOut', args: [amount, [WBNB, t.address]] });
        return (out[1]! * BigInt(10_000 - t.buyTaxBps)) / 10_000n;
      }
      const net = (amount * BigInt(10_000 - t.sellTaxBps)) / 10_000n;
      if (net === 0n) return 0n;
      const out = await client.readContract({ address: ROUTER, abi: pancakeRouterAbi, functionName: 'getAmountsOut', args: [net, [t.address, WBNB]] });
      return out[1]!;
    } catch (e) {
      throw new Error(`PancakeSwap can't quote this: ${plainError(e)}`);
    }
  }

  /**
   * A PancakeSwap sell from the sub-wallet, simulated (eth_simulateV1): the BNB it would get. Exact for tax tokens,
   * which sell their collected tax into the pool during a sell, before this one. Undefined when it can't be simulated.
   */
  async function simulatedSell(seller: Address, t: FlapToken, amount: bigint): Promise<bigint | undefined> {
    try {
      const { results } = await ctx.client.simulateCalls({
        account: seller,
        calls: [
          { to: MULTICALL3, abi: multicallAbi, functionName: 'getEthBalance', args: [seller] },
          { to: t.address, abi: erc20Abi, functionName: 'approve', args: [ROUTER, amount] },
          { to: ROUTER, abi: flapRouterAbi, functionName: 'swapExactTokensForETHSupportingFeeOnTransferTokens', args: [amount, 0n, [t.address, WBNB], seller, deadline()] },
          { to: MULTICALL3, abi: multicallAbi, functionName: 'getEthBalance', args: [seller] },
        ],
      });
      if (results.some((r) => r.status !== 'success')) return undefined;
      const [before, after] = [results[0]!.result as bigint, results[3]!.result as bigint];
      return after > before ? after - before : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The quote on the token's route, and its price impact against a trade 1/1000 the size. A PancakeSwap sell is priced
   * with the token's own tax sale in it: simulated from `seller` when given, else Flap's Portal quote (graduated curve
   * tokens), else the pool's math.
   */
  async function quoteOn(client: PublicClient, t: FlapToken, side: 'buy' | 'sell', amount: bigint, seller?: Address): Promise<{ out: bigint; impactBps: number }> {
    if (amount <= 0n) throw new Error('Enter an amount above zero');
    const dex = routeOf(t) === 'pancakeswap';
    const raw = (x: bigint) => (dex ? routerOut(client, t, side, x) : side === 'buy' ? portalQuote(client, NATIVE, t.address, x) : portalQuote(client, t.address, NATIVE, x));
    const small = amount / 1000n;
    const [base, ref] = await Promise.all([raw(amount), small > 0n ? raw(small).catch(() => 0n) : Promise.resolve(0n)]);
    const refOut = ref * 1000n;
    const impactBps = refOut > 0n && refOut > base ? Number(((refOut - base) * 10_000n) / refOut) : 0;
    let out = base;
    if (dex && side === 'sell') {
      const exact = seller ? await simulatedSell(seller, t, amount) : undefined;
      out = exact ?? (t.kind === 'curve' ? await portalQuote(client, t.address, NATIVE, amount).catch(() => base) : base);
    }
    return { out, impactBps };
  }

  function impactGuard(impactBps: number) {
    if (impactBps >= MAX_IMPACT_BPS) throw new Error(`This trade would move the price ${(impactBps / 100).toFixed(1)}%. Trade a smaller amount (SNAP! stops at ${MAX_IMPACT_BPS / 100}%).`);
  }

  /** The USDC/WBNB pool is shallow and shared with the private-swap batches: refuse a leg that moves it 3% or more. */
  function swapGuard(q: RouterQuote) {
    if (q.impactBps >= SWAP_MAX_IMPACT_BPS) throw new Error(`The USDC/BNB swap would move PancakeSwap's shallow testnet pool by ${(q.impactBps / 100).toFixed(1)}%. Use a smaller amount.`);
  }

  function tradable(t: FlapToken) {
    if (t.stage === 'other') throw new Error(`${t.symbol} isn't trading on Flap right now`);
    if (!t.nativeQuote) throw new Error(`${t.symbol} trades against another token, not BNB; SNAP! only trades BNB pairs on Flap`);
  }

  /** Agent ID gate and buy cap (curve only): who may buy, and how much more this sub-wallet may. Reads name the sub-wallet. */
  async function gateCheck(t: FlapToken, me: Address): Promise<string | undefined> {
    if (t.stage !== 'curve') return undefined;
    const nft = await ctx.client.readContract({ address: FLAP_PORTAL, abi: flapPortalAbi, functionName: 'nftGate', args: [t.address] }).catch(() => zeroAddress);
    if (nft !== zeroAddress) {
      const n = await ctx.client.readContract({ address: nft, abi: erc721BalanceAbi, functionName: 'balanceOf', args: [me] }).catch(() => 0n);
      if (n === 0n) throw new Error(`${t.symbol} is Agent ID-gated: only wallets holding an NFT of ${nft} can trade it on the curve`);
    }
    const quota = await ctx.client.readContract({ address: FLAP_PORTAL, abi: flapPortalAbi, functionName: 'buyQuotaOf', args: [t.address, me] }).catch(() => undefined);
    if (quota && quota[1] !== 2n ** 256n - 1n) {
      if (quota[1] === 0n) throw new Error(`This account reached ${t.symbol}'s buy cap`);
      return `Capped at ${fmt(quota[1], FLAP_DECIMALS, 0)} more ${t.symbol} for this account; Flap fills up to the cap and refunds the rest`;
    }
    return undefined;
  }

  /** Flap's API details for a token (no user address in the request: the public route). */
  async function apiCoin(token: Address, signal?: AbortSignal): Promise<ApiCoin> {
    return ctx.json<ApiCoin>('public', `${FLAP_TESTNET_API}/v3/coin/${token.toLowerCase()}`, { signal, timeoutMs: 45_000 });
  }

  async function taxInfo(client: PublicClient, token: Address): Promise<FlapTaxInfo | undefined> {
    try {
      const i = (await client.readContract({ address: FLAP_TAX_HELPER, abi: flapTaxHelperAbi, functionName: 'getTaxTokenInfoV2', args: [token] })) as unknown as TaxInfoRaw;
      const div = getAddress(i.dividendToken);
      return {
        buyBps: Number(i.buyTaxRate),
        sellBps: Number(i.sellTaxRate),
        creatorBps: Number(i.marketBps),
        holdersBps: Number(i.dividendBps),
        burnBps: Number(i.deflationBps),
        liquidityBps: Number(i.lpBps),
        sentToCreator: i.totalQuoteSentToMarketing,
        sentToHolders: i.totalQuoteSentToDividend,
        burned: i.burntTokenAmount,
        creatorShareTo: getAddress(i.vaultInfo.addr),
        vault: i.vaultInfo.isVault ? { address: getAddress(i.vaultInfo.addr), riskLevel: Number(i.vaultInfo.riskLevel), official: i.vaultInfo.isOfficialVault } : undefined,
        minimumShare: i.minimumShareBalance,
        dividendToken: div === WBNB || div === zeroAddress ? 'BNB' : div === token ? 'self' : div,
      };
    } catch {
      return undefined;
    }
  }

  /**
   * What the token's tax processor holds for a dispatch: its per-share buckets (creator, holders, liquidity, Flap's fee,
   * commission) when it reports them, else its BNB and WBNB balances.
   */
  async function waitingTax(token: Address): Promise<{ processor: Address; amount: bigint } | undefined> {
    try {
      const processor = await ctx.client.readContract({ address: token, abi: taxTokenAbi, functionName: 'taxProcessor' });
      const buckets = await Promise.all(
        (['marketQuoteBalance', 'dividendQuoteBalance', 'lpQuoteBalance', 'feeQuoteBalance', 'commissionQuoteBalance'] as const).map((f) =>
          ctx.client.readContract({ address: processor, abi: processorBucketsAbi, functionName: f }),
        ),
      ).catch(() => undefined);
      if (buckets) return { processor, amount: buckets.reduce((a, b) => a + b, 0n) };
      const [bnb, wbnb] = await Promise.all([
        ctx.client.getBalance({ address: processor }),
        ctx.client.readContract({ address: WBNB, abi: erc20Abi, functionName: 'balanceOf', args: [processor] }),
      ]);
      return { processor, amount: bnb + wbnb };
    } catch {
      return undefined;
    }
  }

  async function dividendsOf(i: number, token: Address): Promise<FlapDividends & { processor?: Address; dividend?: Address }> {
    const me = ctx.address(i);
    const t = await load(ctx.client, token);
    if (t.version !== 6) throw new Error(`${t.symbol} isn't a Flap tax token: it pays no dividends to claim`);
    const [info, mine, bal, waiting, dividend] = await Promise.all([
      taxInfo(ctx.client, token),
      ctx.client.readContract({ address: FLAP_TAX_HELPER, abi: flapTaxHelperAbi, functionName: 'getDividendInfo', args: [token, me] }),
      ctx.client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [me] }),
      waitingTax(token),
      ctx.client.readContract({ address: token, abi: taxTokenAbi, functionName: 'dividendContract' }).catch(() => undefined),
    ]);
    const [claimed, pending] = isDividendInfo(mine) ? mine : [0n, 0n];
    return {
      token,
      symbol: t.symbol,
      pending,
      claimed,
      waiting: waiting?.amount ?? 0n,
      balance: bal,
      minimumShare: info?.minimumShare ?? MIN_SHARE,
      processor: waiting?.processor,
      dividend: dividend ? getAddress(dividend) : undefined,
    };
  }

  /** One of this sub-wallet's locks, fresh (unbatched: it is about the sub-wallet). */
  async function myLock(i: number, lockId: number): Promise<FlapLock> {
    const me = ctx.address(i);
    if (!Number.isInteger(lockId) || lockId < 0) throw new Error('No such lock');
    const n = BigInt(lockId);
    const [l, claimable, pending] = await Promise.all([
      ctx.client.readContract({ address: FLAP_LOCKER, abi: flapLockerAbi, functionName: 'getLock', args: [n] }),
      ctx.client.readContract({ address: FLAP_LOCKER, abi: flapLockerAbi, functionName: 'claimable', args: [n] }),
      ctx.client.readContract({ address: FLAP_LOCKER, abi: flapLockerAbi, functionName: 'pendingDividend', args: [n] }).catch(() => 0n),
    ]);
    if (getAddress(l.beneficiary) !== me) throw new Error(`Lock #${lockId} doesn't belong to this account`);
    const token = getAddress(l.taxToken);
    const sc: FlapLockSchedule = { start: Number(l.schedule.tgeDate), firstBps: Number(l.schedule.tgeBps), everyDays: Number(l.schedule.cycle) / 86_400, eachBps: Number(l.schedule.cycleBps) };
    return { id: lockId, token, symbol: (await nameOf(ctx.client, token)).symbol, beneficiary: me, locked: l.locked, claimed: l.claimed, claimable, pendingDividends: pending, dividendFeeBps: Number(l.dividendBps), schedule: sc, fullyReleasedAt: releasedAt(sc), transferable: !l.fromCustomFee };
  }

  const actions: FlapActions = {
    async tokens(opts) {
      const withBoard = opts?.includeBoard !== false;
      const [page, trending, pools] = await Promise.all([
        activityPage().catch(() => ({ events: [] as ReturnType<typeof decodeLogs> })),
        withBoard ? boardPage('/v3/board', opts?.signal).catch(() => ({ items: new Map<Address, number | undefined>() })) : { items: new Map<Address, number | undefined>() },
        withBoard ? boardPage('/v3/board/poollauncher', opts?.signal).catch(() => ({ items: new Map<Address, number | undefined>() })) : { items: new Map<Address, number | undefined>() },
      ]);
      const activity = summarize(page.events);
      const all = [...new Set([...activity.keys(), ...trending.items.keys(), ...pools.items.keys()])];
      const list = await loadMany(all, (a) => ({ lastActive: activity.get(a)?.ts, creator: activity.get(a)?.creator, marketCapUsd: trending.items.get(a) ?? pools.items.get(a) }));
      return order(list);
    },

    async board(opts) {
      const q = new URLSearchParams();
      if (opts?.sort === 'marketCap') {
        q.set('sortBy', 'marketCap');
        q.set('order', 'desc');
      }
      if (opts?.cursor) q.set('cursor', opts.cursor);
      const page = await boardPage(`/v3/board${q.size ? `?${q}` : ''}`, opts?.signal);
      const list = await loadMany([...page.items.keys()], (a) => ({ marketCapUsd: page.items.get(a) }));
      // Keep the board's own order.
      const rank = [...page.items.keys()];
      return { tokens: list.sort((a, b) => rank.indexOf(a.address) - rank.indexOf(b.address)), next: page.next };
    },

    async activity(opts) {
      const page = await activityPage(opts?.before);
      const seen = summarize(page.events);
      const list = await loadMany([...seen.keys()], (a) => ({ lastActive: seen.get(a)?.ts, creator: seen.get(a)?.creator }));
      const trades = page.events
        .filter((e) => e.name !== 'TokenCreated')
        .map((e) => {
          const a = e.args as { ts: bigint; token: Address; buyer?: Address; seller?: Address; amount: bigint; eth: bigint };
          return { tx: e.tx, block: e.block, time: Number(a.ts), side: e.name === 'TokenBought' ? ('buy' as const) : ('sell' as const), trader: getAddress((a.buyer ?? a.seller)!), bnb: fmt(a.eth, 18, 6), amount: fmt(a.amount, 18, 2), token: getAddress(a.token) };
        })
        .reverse();
      const launches = page.events
        .filter((e) => e.name === 'TokenCreated')
        .map((e) => seenLaunches.get(getAddress((e.args as { token: Address }).token))!)
        .reverse();
      return {
        tokens: list.sort((a, b) => (b.lastActive ?? 0) - (a.lastActive ?? 0)),
        launches,
        trades,
        fromBlock: Number(page.fromBlock),
        toBlock: Number(page.toBlock),
        next: page.next,
        note: page.note,
      };
    },

    async token(address) {
      if (!isAddress(address.trim(), { strict: false })) throw new Error('Enter a token contract address (0x…)');
      return load(ctx.client, getAddress(address.trim().toLowerCase()));
    },

    async details(token, opts) {
      const t = await load(ctx.sharedClient, getAddress(token));
      const [coin, tax, nft, cap] = await Promise.all([
        apiCoin(t.address, opts?.signal).then(
          (c) => ({ c, error: undefined as string | undefined }),
          (e) => ({ c: undefined, error: plainError(e) }),
        ),
        t.version === 6 ? taxInfo(ctx.sharedClient, t.address) : Promise.resolve(undefined),
        t.stage === 'curve' ? ctx.sharedClient.readContract({ address: FLAP_PORTAL, abi: flapPortalAbi, functionName: 'nftGate', args: [t.address] }).catch(() => zeroAddress) : Promise.resolve(zeroAddress),
        t.stage === 'curve' ? ctx.sharedClient.readContract({ address: FLAP_PORTAL, abi: flapPortalAbi, functionName: 'maxBuyPerOrigin', args: [t.address] }).catch(() => undefined) : Promise.resolve(undefined),
      ]);
      const c = coin.c;
      const m = c?.metadata ?? undefined;
      const links = (
        [
          ['Website', m?.website],
          ['X', m?.twitter],
          ['Telegram', m?.telegram],
        ] as const
      ).flatMap(([label, url]) => (url && /^https:\/\//.test(url) ? [{ label, url }] : []));
      const holders = Array.isArray(c?.holders)
        ? c.holders.flatMap((h) => (h.holder && isAddress(h.holder, { strict: false }) ? [{ address: getAddress(h.holder.toLowerCase()), amount: String(h.amount ?? '') }] : []))
        : undefined;
      const s = t.kind === 'curve' ? await readState(ctx.sharedClient, t.address).catch(() => undefined) : undefined;
      return {
        token: t,
        description: m?.description || undefined,
        imageCid: m?.image || undefined,
        links,
        createdAt: c?.createdAt,
        creator: c?.creator && isAddress(c.creator, { strict: false }) ? getAddress(c.creator.toLowerCase()) : seenLaunches.get(t.address)?.creator,
        holders,
        volume24h: c?.volume24h ?? undefined,
        graduatesAt: s?.dexSupplyThresh,
        tax,
        gate: nft !== zeroAddress ? { nft: getAddress(nft), capBps: cap ? Number(cap[0]) : 0 } : undefined,
        apiError: coin.error,
      };
    },

    async history(token, opts) {
      const t = getAddress(token);
      try {
        // A token's trades, everyone's: the public route.
        const orders = await ctx.json<ApiOrder[]>('public', `${FLAP_TESTNET_API}/v2/coin/${t.toLowerCase()}/orders`, { signal: opts?.signal, timeoutMs: 45_000 });
        const trades = (Array.isArray(orders) ? orders : []).flatMap((o): FlapTrade[] =>
          o.tx && o.address && isAddress(o.address, { strict: false })
            ? [{ tx: o.tx as Hex, block: o.block, time: Number(o.timestamp ?? 0), side: o.action === 1 ? 'sell' : 'buy', trader: getAddress(o.address.toLowerCase()), bnb: String(o.eth ?? ''), amount: String(o.amount ?? '') }]
            : [],
        );
        return { trades: trades.sort((a, b) => b.time - a.time), source: 'flap' };
      } catch {
        // Flap's API is down: the last hour or so from the chain.
        const page = await actions.activity();
        return { trades: page.trades.filter((x) => x.token === t), source: 'chain' };
      }
    },

    async image(cid, opts) {
      if (!/^[A-Za-z0-9]{20,100}$/.test(cid)) throw new Error('Not an IPFS CID');
      // A token's picture, names nobody: the public route.
      const res = await ctx.fetch('public', `${FLAP_IPFS}${cid}`, { signal: opts?.signal ?? AbortSignal.timeout(60_000), headers: { accept: 'image/*' } });
      if (!res.ok) throw new Error(`Flap's IPFS gateway answered ${res.status}`);
      const type = (res.headers.get('content-type') ?? '').split(';')[0]!.trim();
      if (!IMAGE_TYPES.includes(type) && type !== 'image/svg+xml') throw new Error('Not an image');
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.length > 4 * MAX_IMAGE_BYTES) throw new Error('Image too large');
      let bin = '';
      for (let k = 0; k < bytes.length; k += 0x8000) bin += String.fromCharCode(...bytes.subarray(k, k + 0x8000));
      return `data:${type};base64,${btoa(bin)}`;
    },

    async quoteBuy(token, bnbIn) {
      const t = await load(ctx.client, token);
      const q = await quoteOn(ctx.client, t, 'buy', bnbIn);
      return { side: 'buy', token, amountIn: bnbIn, amountOut: q.out, impactBps: q.impactBps, route: routeOf(t) };
    },

    async quoteSell(token, amount, subWallet) {
      const t = await load(ctx.client, token);
      const q = await quoteOn(ctx.client, t, 'sell', amount, subWallet !== undefined ? ctx.address(subWallet) : undefined);
      return { side: 'sell', token, amountIn: amount, amountOut: q.out, impactBps: q.impactBps, route: routeOf(t) };
    },

    async quoteUsdcToBnb(usdcIn) {
      return (await routerQuote(ctx.sharedClient, 'USDC', 'BNB', usdcIn)).amountOut;
    },

    async buy(i, p, opts) {
      const slippage = p.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
      const me = ctx.address(i);
      const t = await load(ctx.client, p.token);
      tradable(t);
      if (p.amount <= 0n) throw new Error('Enter an amount above zero');
      const note = await gateCheck(t, me);

      let bnbIn: bigint;
      let swap: RouterQuote | undefined;
      // The paying balance, the coin's balance (to tell what the buy gave) and, for USDC, the router's allowance: one read.
      const usdcToken = SWAP_TOKENS.USDC.address!;
      const [paying, before, allowed, reserve] = await Promise.all([
        p.pay === 'USDC' ? readAt(me, usdcToken) : readAt(me),
        readAt(me, t.address),
        p.pay === 'USDC' ? approvalIfShort(ctx, i, usdcToken, ROUTER, p.amount) : Promise.resolve([] as SubWalletCall[]),
        p.pay === 'USDC' ? Promise.resolve(0n) : ctx.feeReserve(i, 'native'),
      ]);
      if (p.pay === 'USDC') {
        if (paying < p.amount) throw new Error(`This account has ${fmt(paying, 6, 2)} USDC`);
        swap = await routerQuote(ctx.sharedClient, 'USDC', 'BNB', p.amount);
        swapGuard(swap);
        // Buy with what the swap is sure to give; anything above it stays in the account.
        bnbIn = minOut(swap.amountOut, 100);
      } else {
        if (paying < p.amount + reserve) throw new Error(`Not enough BNB: this account has ${fmt(paying, 18, 6)} BNB${reserve > 0n ? ` and keeps ${fmt(reserve, 18, 4)} for network fees` : ''}. Pay with USDC instead.`);
        bnbIn = p.amount;
      }
      const q = await quoteOn(ctx.client, t, 'buy', bnbIn);
      impactGuard(q.impactBps);
      const o: ActionOptions = { ...opts, intent: opts?.intent ?? buyIntent(t, p, bnbIn, q.out, slippage, me, q.impactBps, note) };

      // ONE transaction: [approve USDC, swap USDC to BNB, buy with that BNB]. The buy's value comes from the BNB the
      // swap delivers earlier in the same transaction (at least bnbIn, its minimum out); all or nothing.
      const calls: SubWalletCall[] = [];
      if (swap) calls.push(...allowed, swapCall('USDC', 'BNB', p.amount, bnbIn, me).call);
      calls.push(tradeCall(t, 'buy', bnbIn, minOut(q.out, slippage), me));
      // Paid with USDC: the swap delivers the buy's BNB (nativeIn), so none of the account's own BNB or WBNB is used.
      const hashes = await batch(i, calls, o, p.pay === 'USDC' ? [{ token: usdcToken, amount: p.amount }] : [{ token: 'native', amount: bnbIn }], swap ? bnbIn : undefined);
      loaded.delete(t.address);
      await remember('held', i, t.address);
      const after = await readAt(me, t.address);
      const got = after - before;
      return { hashes, tokensOut: got, detail: `Bought ${fmt(got, FLAP_DECIMALS, 2)} ${t.symbol} for ${fmt(bnbIn, 18, 6)} BNB${swap ? ` (from ${fmt(p.amount, 6, 2)} USDC)` : ''}` };
    },

    async sell(i, p, opts) {
      const slippage = p.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
      const me = ctx.address(i);
      const t = await load(ctx.client, p.token);
      tradable(t);
      if (p.amount <= 0n) throw new Error('Enter an amount above zero');
      const bal = await ctx.client.readContract({ address: t.address, abi: erc20Abi, functionName: 'balanceOf', args: [me] });
      if (bal < p.amount) throw new Error(`This account has ${fmt(bal, FLAP_DECIMALS, 2)} ${t.symbol}`);
      const q = await quoteOn(ctx.client, t, 'sell', p.amount, me);
      impactGuard(q.impactBps);
      const back = p.receive === 'USDC' ? await routerQuote(ctx.sharedClient, 'BNB', 'USDC', q.out) : undefined;
      if (back) swapGuard(back);
      const o: ActionOptions = { ...opts, intent: opts?.intent ?? sellIntent(t, p, q.out, slippage, me, back?.amountOut, q.impactBps) };

      const spender = routeOf(t) === 'pancakeswap' ? ROUTER : FLAP_PORTAL;
      const least = minOut(q.out, slippage);
      const [allowed, before] = await Promise.all([approvalIfShort(ctx, i, t.address, spender, p.amount), readAt(me)]);
      // ONE transaction: [approve, sell] and, for USDC, a swap of the BNB the sell is sure to pay (its minimum out) in
      // the same transaction. Anything the sell pays above that minimum stays as BNB.
      const calls: SubWalletCall[] = [...allowed, tradeCall(t, 'sell', p.amount, least, me)];
      const swapIn = back ? least : 0n;
      if (back) calls.push(swapCall('BNB', 'USDC', swapIn, minOut((back.amountOut * least) / (q.out || 1n), 100), me).call);
      const hashes = await batch(i, calls, o, [{ token: t.address, amount: p.amount }]);
      loaded.delete(t.address);
      // What the sell paid: the BNB the account gained, plus what the swap took, plus the fee when the account sent it itself.
      const last = hashes.at(-1)!;
      const [receipt, after] = await Promise.all([ctx.client.getTransactionReceipt({ hash: last }), readAt(me)]);
      const selfPaid = receipt.from && getAddress(receipt.from) === me ? receipt.gasUsed * receipt.effectiveGasPrice : 0n;
      const got = after - before + swapIn + selfPaid;
      let detail = `Sold ${fmt(p.amount, FLAP_DECIMALS, 2)} ${t.symbol} for ${fmt(got, 18, 6)} BNB`;
      if (back) detail += `, swapped ${fmt(swapIn, 18, 6)} BNB of it to about ${fmt((back.amountOut * least) / (q.out || 1n), 6, 2)} USDC`;
      return { hashes, bnbOut: got, detail };
    },

    async planLaunch(i, p) {
      checkNames(p);
      if (p.kind === 'tax') checkTax(p.tax);
      checkImage(p.image);
      link(p.website);
      link(p.twitter);
      link(p.telegram);
      const me = ctx.address(i);
      const buy = p.initialBuy && p.initialBuy.amount > 0n ? p.initialBuy : undefined;
      const [gasPrice, bal, lockFee] = await Promise.all([
        ctx.client.getGasPrice(),
        ctx.client.getBalance({ address: me }),
        p.lockSalt ? ctx.client.readContract({ address: FLAP_PORTAL, abi: flapPortalAbi, functionName: 'SALT_LOCK_FEE' }) : Promise.resolve(0n),
      ]);
      const gas = LAUNCH_GAS[p.kind] * gasPrice * 2n + (p.lockSalt ? 80_000n * gasPrice * 2n : 0n) + (buy?.pay === 'USDC' ? 250_000n * gasPrice * 2n : 0n);
      let bnbIn = 0n;
      if (buy?.pay === 'USDC') {
        const usdc = await ctx.client.readContract({ address: SWAP_TOKENS.USDC.address!, abi: erc20Abi, functionName: 'balanceOf', args: [me] });
        if (usdc < buy.amount) throw new Error(`This account has ${fmt(usdc, 6, 2)} USDC`);
        const s = await routerQuote(ctx.sharedClient, 'USDC', 'BNB', buy.amount);
        swapGuard(s);
        bnbIn = minOut(s.amountOut, 100);
      } else if (buy) bnbIn = buy.amount;
      // When SNAP! pays the fee (or the gas account does), only the BNB the launch sends must be there.
      const selfPaidGas = ctx.gasless(i) ? 0n : gas;
      const needBnb = selfPaidGas + lockFee + (buy?.pay === 'BNB' ? bnbIn : 0n);
      if (bal < needBnb) {
        const parts = [...(selfPaidGas ? [`${fmt(selfPaidGas, 18, 5)} for network fees`] : []), ...(lockFee ? [`${fmt(lockFee, 18, 3)} to reserve the address`] : []), ...(buy?.pay === 'BNB' ? ['the first buy'] : [])];
        throw new Error(
          `Not enough BNB: this launch needs about ${fmt(needBnb, 18, 5)} BNB (${parts.join(', ')}) and the account has ${fmt(bal, 18, 5)}. Swap some USDC to BNB in the PancakeSwap app, or fund the account again.`,
        );
      }
      const tokensOut = bnbIn > 0n ? freshCurveOut(bnbIn, p.kind === 'tax' ? (p.tax?.buyBps ?? 0) : 0) : 0n;
      if (tokensOut > (SUPPLY * 8n) / 10n) throw new Error('That first buy would take the whole curve. Buy less.');
      return { bnbIn, tokensOut, gas, lockFee };
    },

    async launch(i, p, opts) {
      const me = ctx.address(i);
      const est = await actions.planLaunch(i, p);
      opts?.onProgress?.({ step: 'signing', detail: `Finding an address ending in ${p.kind === 'tax' ? '7777' : '8888'} (Flap requires it)…` });
      const { salt, token } = await findSalt(p.kind, opts?.signal);
      const plan: FlapLaunchPlan = { ...est, salt, token };
      const buy = p.initialBuy && p.initialBuy.amount > 0n ? p.initialBuy : undefined;
      const quoteAmt = plan.bnbIn;

      // Check it would go through (no first buy: the BNB may come from a swap that hasn't happened yet).
      const probe = launchCall(p, salt, '', 0n, me);
      try {
        await ctx.client.simulateContract({ account: me, address: probe.address, abi: probe.abi, functionName: probe.functionName, args: probe.args as never });
      } catch (e) {
        throw new Error(`Flap would refuse this launch: ${plainError(e)}`);
      }

      const o: ActionOptions = { ...opts, intent: opts?.intent ?? launchIntent(p, plan, me) };
      // The sheet first: nothing (not even the image) leaves the wallet before the user confirms.
      const draft: Draft = {
        kind: 'transaction',
        contract: { address: FLAP_PORTAL, name: 'Flap Portal' },
        functionName: probe.functionName,
        args: [
          { name: 'name', value: checkNames(p).name },
          { name: 'symbol', value: checkNames(p).symbol },
          { name: 'meta', value: p.image ? 'the metadata CID, after the upload' : '(none)' },
          { name: 'salt', value: salt },
          { name: 'quoteAmt', value: `${fmt(quoteAmt, 18, 6)} BNB` },
        ],
        value: quoteAmt,
        ...(ctx.gasless(i) ? {} : { fee: plan.gas }),
      };
      await ctx.confirm(i, draft, o);

      let metaCid = '';
      if (p.image) {
        opts?.onProgress?.({ step: 'sending', detail: "Uploading the image to Flap's IPFS…" });
        const { body, contentType } = uploadBody(p);
        let res: Response;
        try {
          // The account's launch, seconds before its transaction: the account route.
          res = await ctx.fetch('account', FLAP_UPLOAD, {
            method: 'POST',
            headers: { 'content-type': contentType, accept: 'application/json' },
            body: body as unknown as BodyInit,
            signal: opts?.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000),
          });
        } catch (e) {
          throw new Error(`The image upload failed, so nothing was launched: ${plainError(e)}`);
        }
        const j = (await res.json().catch(() => undefined)) as { data?: { create?: string }; errors?: { message?: string }[] } | undefined;
        metaCid = j?.data?.create ?? '';
        if (!res.ok || !/^[A-Za-z0-9]{20,100}$/.test(metaCid)) throw new Error(`Flap didn't take the image (${j?.errors?.[0]?.message ?? `HTTP ${res.status}`}), so nothing was launched`);
      }

      // ONE transaction: [lockSalt, approve USDC, swap USDC to BNB, launch with the first buy]. The first buy's BNB comes
      // from the swap earlier in the same transaction (at least quoteAmt, its minimum out).
      const calls: SubWalletCall[] = [];
      if (p.lockSalt) calls.push({ address: FLAP_PORTAL, abi: flapPortalAbi, functionName: 'lockSalt', args: [salt, p.kind === 'tax' ? 6 : 7], value: plan.lockFee });
      if (buy?.pay === 'USDC') {
        const [s, allowed] = await Promise.all([routerQuote(ctx.sharedClient, 'USDC', 'BNB', buy.amount), approvalIfShort(ctx, i, SWAP_TOKENS.USDC.address!, ROUTER, buy.amount)]);
        swapGuard(s);
        calls.push(...allowed, swapCall('USDC', 'BNB', buy.amount, quoteAmt, me).call);
      }
      calls.push(launchCall(p, salt, metaCid, quoteAmt, me));
      const hashes = await batch(
        i,
        calls,
        o,
        buy?.pay === 'USDC' ? [{ token: SWAP_TOKENS.USDC.address!, amount: buy.amount }, ...(plan.lockFee ? [{ token: 'native' as const, amount: plan.lockFee }] : [])] : undefined,
        buy?.pay === 'USDC' ? quoteAmt : undefined,
      );
      const hash = hashes.at(-1)!;
      await remember('launched', i, token, { at: Date.now(), hash });
      const got = quoteAmt > 0n ? await ctx.client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [me] }) : 0n;
      if (got > 0n) await remember('held', i, token);
      const { symbol } = checkNames(p);
      return { hashes, token, tokensOut: got, detail: `Launched ${symbol} at ${token}${got > 0n ? ` and bought ${fmt(got, FLAP_DECIMALS, 0)} ${symbol}` : ''}` };
    },

    async launched(i) {
      const me = ctx.address(i);
      // The last 75 minutes of launches, market-wide (the query names no address), for launches made elsewhere.
      await activityPage().catch(() => undefined);
      const records = await launchedRecords(i);
      const fromEvents = [...seenLaunches.values()].filter((l) => l.creator === me).map((l) => ({ token: l.token, at: l.time * 1000, hash: undefined as Hex | undefined }));
      const all = new Map<Address, { at?: number; hash?: Hex }>();
      for (const r of [...fromEvents, ...records]) all.set(r.token, { at: r.at, hash: r.hash });
      const out: FlapLaunched[] = [];
      for (const [token, r] of all) {
        try {
          const t = await load(ctx.client, token);
          const tax = t.version === 6 ? await taxInfo(ctx.client, token) : undefined;
          out.push({ token: t, at: r.at, hash: r.hash, earned: tax && tax.creatorShareTo === me ? tax.sentToCreator : undefined });
        } catch {}
      }
      return out.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
    },

    async dividends(i, token) {
      const { processor: _p, dividend: _d, ...d } = await dividendsOf(i, getAddress(token));
      return d;
    },

    async distributeTax(i, token, opts) {
      const me = ctx.address(i);
      const t = await load(ctx.client, token);
      if (t.version !== 6) throw new Error(`${t.symbol} isn't a Flap tax token`);
      const [w, tax] = await Promise.all([waitingTax(t.address), taxInfo(ctx.client, t.address)]);
      if (!w || w.amount === 0n) throw new Error(`No tax is waiting in ${t.symbol} right now`);
      // Only the holders' share waiting, and no holder qualifies: a dispatch would change nothing.
      const [forHolders, shares] = await Promise.all([
        ctx.client.readContract({ address: w.processor, abi: processorBucketsAbi, functionName: 'dividendQuoteBalance' }).catch(() => undefined),
        ctx.client
          .readContract({ address: t.address, abi: taxTokenAbi, functionName: 'dividendContract' })
          .then((d) => ctx.client.readContract({ address: d, abi: dividendSharesAbi, functionName: 'totalShares' }))
          .catch(() => undefined),
      ]);
      if (forHolders === w.amount && shares === 0n) {
        throw new Error(`The ${fmt(w.amount, 18, 6)} BNB waiting is the holders' share, and nobody holds ${fmt(tax?.minimumShare ?? MIN_SHARE, FLAP_DECIMALS, 0)}+ ${t.symbol} yet: it stays until someone does`);
      }
      const o: ActionOptions = { ...opts, intent: opts?.intent ?? distributeIntent(t, w.amount, tax, me) };
      const [hash] = await batch(i, [{ address: w.processor, abi: flapProcessorAbi, functionName: 'dispatch' }], o);
      const left = (await waitingTax(t.address))?.amount ?? 0n;
      const passed = w.amount > left ? w.amount - left : 0n;
      const kept = left > 0n ? `; ${fmt(left, 18, 6)} BNB stays for holders until someone holds ${fmt(tax?.minimumShare ?? MIN_SHARE, FLAP_DECIMALS, 0)}+ ${t.symbol}` : '';
      return { hashes: [hash!], waiting: left, detail: `Passed on ${fmt(passed, 18, 6)} BNB of ${t.symbol} tax${kept}` };
    },

    async claimDividends(i, token, opts) {
      const me = ctx.address(i);
      const d = await dividendsOf(i, getAddress(token));
      if (!d.dividend) throw new Error(`${d.symbol} has no dividend contract`);
      if (d.balance < d.minimumShare && d.pending === 0n) throw new Error(`Hold at least ${fmt(d.minimumShare, FLAP_DECIMALS, 0)} ${d.symbol} to earn dividends`);
      const dispatch = d.waiting > 0n && !!d.processor;
      if (d.pending === 0n && !dispatch) throw new Error('No dividends to claim yet');
      const o: ActionOptions = { ...opts, intent: opts?.intent ?? claimIntent(d, me, dispatch) };
      // ONE transaction: pass the waiting tax on (when there is some), then withdraw. What it paid: the BNB gained.
      const before = await readAt(me);
      const calls: SubWalletCall[] = [...(dispatch ? [{ address: d.processor!, abi: flapProcessorAbi, functionName: 'dispatch' }] : []), { address: d.dividend, abi: flapDividendAbi, functionName: 'withdrawDividends' }];
      const hashes = await batch(i, calls, o);
      const [receipt, after] = await Promise.all([ctx.client.getTransactionReceipt({ hash: hashes.at(-1)! }), readAt(me)]);
      const selfPaid = receipt.from && getAddress(receipt.from) === me ? receipt.gasUsed * receipt.effectiveGasPrice : 0n;
      const ready = after - before + selfPaid > 0n ? after - before + selfPaid : 0n;
      if (ready === 0n) return { hashes, amount: 0n, detail: dispatch ? 'Passed on the waiting tax; no dividends for this account yet' : 'No dividends to claim yet' };
      return { hashes, amount: ready, detail: `Claimed ${fmt(ready, 18, 6)} BNB of ${d.symbol} dividends` };
    },

    async locks(i) {
      const me = ctx.address(i);
      const total = Number(await ctx.sharedClient.readContract({ address: FLAP_LOCKER, abi: flapLockerAbi, functionName: 'locksLength' }));
      const mine = new Set((await ctx.store.load<Record<string, number[]>>('locks', {}))[heldKey(i)] ?? []);
      // Every recent lock, market-wide (the query names no address); this sub-wallet's are picked out here.
      const ids = Array.from({ length: Math.min(total, LOCK_SCAN) }, (_, k) => total - 1 - k);
      const all = await Promise.all(ids.map((id) => ctx.sharedClient.readContract({ address: FLAP_LOCKER, abi: flapLockerAbi, functionName: 'getLock', args: [BigInt(id)] }).then((l) => ({ id, l }), () => undefined)));
      for (const x of all) if (x && getAddress(x.l.beneficiary) === me) mine.add(x.id);
      const out: FlapLock[] = [];
      for (const id of [...mine].sort((a, b) => b - a)) {
        try {
          out.push(await myLock(i, id));
        } catch {}
      }
      return out;
    },

    async lockTokens(i, p, opts) {
      const me = ctx.address(i);
      if (p.amount <= 0n) throw new Error('Enter an amount above zero');
      const schedule = checkSchedule(p.schedule);
      const token = getAddress(p.token);
      const [bal, n, fee] = await Promise.all([
        ctx.client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [me] }),
        nameOf(ctx.client, token),
        ctx.client.readContract({ address: FLAP_LOCKER, abi: flapLockerAbi, functionName: 'defaultFee' }),
      ]);
      if (bal < p.amount) throw new Error(`This account has ${fmt(bal, FLAP_DECIMALS, 2)} ${n.symbol}`);
      const [creationFee, principalBps, dividendBps] = fee;
      const o: ActionOptions = { ...opts, intent: opts?.intent ?? lockIntent(n.symbol, { ...p, token }, { creationFee: BigInt(creationFee), principalBps: Number(principalBps), dividendBps: Number(dividendBps) }, me) };
      const allowed = await approvalIfShort(ctx, i, token, FLAP_LOCKER, p.amount);
      const hashes = await batch(i, [...allowed, { address: FLAP_LOCKER, abi: flapLockerAbi, functionName: 'lock', args: [{ taxToken: token, beneficiary: me, amount: p.amount, schedule }], value: creationFee > 0n ? BigInt(creationFee) : undefined }], o);
      const hash = hashes.at(-1)!;
      const receipt = await ctx.client.getTransactionReceipt({ hash });
      let lockId = -1;
      for (const log of receipt.logs) {
        try {
          const d = decodeEventLog({ abi: flapLockerAbi, data: log.data, topics: log.topics });
          if (d.eventName === 'FlapLockCreated') lockId = Number(d.args.lockId);
        } catch {}
      }
      if (lockId >= 0) await ctx.store.update<Record<string, number[]>>('locks', {}, (m) => ({ ...m, [heldKey(i)]: [...new Set([...(m[heldKey(i)] ?? []), lockId])] }));
      return { hashes, lockId, ids: lockId >= 0 ? [String(lockId)] : undefined, detail: `Locked ${fmt(p.amount, FLAP_DECIMALS, 2)} ${n.symbol}${lockId >= 0 ? ` (lock #${lockId})` : ''}` };
    },

    async claimLock(i, lockId, opts) {
      const l = await myLock(i, lockId);
      if (l.claimable === 0n) throw new Error(`Nothing released yet: ${scheduleText(l.schedule)}`);
      const o: ActionOptions = { ...opts, intent: opts?.intent ?? lockActionIntent(l, 'claim', l.beneficiary) };
      const hashes = await batch(i, [{ address: FLAP_LOCKER, abi: flapLockerAbi, functionName: 'claim', args: [BigInt(lockId)] }], o);
      return { hashes, amount: l.claimable, detail: `Claimed ${fmt(l.claimable, FLAP_DECIMALS, 2)} ${l.symbol} from lock #${lockId}` };
    },

    async collectLock(i, lockId, opts) {
      const l = await myLock(i, lockId);
      if (l.pendingDividends === 0n) throw new Error('No dividends for this lock yet');
      const o: ActionOptions = { ...opts, intent: opts?.intent ?? lockActionIntent(l, 'collect', l.beneficiary) };
      const hashes = await batch(i, [{ address: FLAP_LOCKER, abi: flapLockerAbi, functionName: 'collect', args: [BigInt(lockId)] }], o);
      return { hashes, amount: l.pendingDividends, detail: `Collected about ${fmt(l.pendingDividends, 18, 9)} BNB of dividends from lock #${lockId}` };
    },

    async transferLock(i, lockId, to, opts) {
      if (!isAddress(to.trim(), { strict: false })) throw new Error('Enter the new beneficiary address (0x…)');
      const target = getAddress(to.trim().toLowerCase());
      const l = await myLock(i, lockId);
      if (!l.transferable) throw new Error('This lock was made with a custom fee: Flap does not allow handing it over');
      if (target === l.beneficiary) throw new Error('That is this account already');
      if (target === zeroAddress) throw new Error('To burn the lock, use Burn');
      const o: ActionOptions = { ...opts, intent: opts?.intent ?? lockActionIntent(l, 'transfer', l.beneficiary, target) };
      const hashes = await batch(i, [{ address: FLAP_LOCKER, abi: flapLockerAbi, functionName: 'transferBeneficiary', args: [BigInt(lockId), target] }], o);
      return { hashes, detail: `Handed lock #${lockId} to ${target}` };
    },

    async renounceLock(i, lockId, opts) {
      const l = await myLock(i, lockId);
      const o: ActionOptions = { ...opts, intent: opts?.intent ?? lockActionIntent(l, 'renounce', l.beneficiary) };
      const hashes = await batch(i, [{ address: FLAP_LOCKER, abi: flapLockerAbi, functionName: 'renounceBeneficiary', args: [BigInt(lockId)] }], o);
      return { hashes, detail: `Burned the ${fmt(l.locked - l.claimed, FLAP_DECIMALS, 2)} ${l.symbol} left in lock #${lockId}` };
    },

    async forget(i, token) {
      await ctx.store.update<Record<string, Address[]>>('held', {}, (m) => ({ ...m, [heldKey(i)]: (m[heldKey(i)] ?? []).filter((a) => a !== token) }));
    },
  };

  return {
    meta,
    async state(i): Promise<ProtocolState> {
      const me = ctx.address(i);
      const [base, mine, launchedList] = await Promise.all([readTokens(ctx, i, [SWAP_TOKENS.USDC, SWAP_TOKENS.BNB]), held(i), launchedRecords(i)]);
      const positions: ProtocolPosition[] = [];
      const extra: TokenAmount[] = [];
      // One unbatched read per token: these name the sub-wallet.
      for (const token of [...new Set([...mine, ...launchedList.map((l) => l.token)])]) {
        try {
          const [bal, t] = await Promise.all([ctx.client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [me] }), load(ctx.client, token)]);
          const div =
            t.version === 6
              ? await ctx.client.readContract({ address: FLAP_TAX_HELPER, abi: flapTaxHelperAbi, functionName: 'getDividendInfo', args: [token, me] }).catch(() => undefined)
              : undefined;
          const pending = isDividendInfo(div) ? div[1] : 0n;
          if (bal === 0n && pending === 0n) continue;
          if (bal > 0n) extra.push({ symbol: t.symbol, token, decimals: FLAP_DECIMALS, amount: bal, usd: null, testOnly: true });
          let worth: bigint | undefined;
          try {
            worth = t.stage === 'other' || bal === 0n ? undefined : (await quoteOn(ctx.client, t, 'sell', bal, me)).out;
          } catch {}
          positions.push({
            id: token,
            label: `${t.symbol} · ${t.name}`,
            kind: 'other',
            rows: [
              { label: 'Holding', value: `${fmt(bal, FLAP_DECIMALS, 2)} ${t.symbol}` },
              { label: 'Sells for about', value: worth !== undefined ? `${fmt(worth, 18, 6)} BNB` : 'No quote' },
              { label: 'Where', value: t.kind === 'pool' ? 'Pool Launch token on PancakeSwap' : stageLabel(t.stage) },
              ...(t.stage === 'curve' ? [{ label: 'Curve progress', value: `${(t.progress * 100).toFixed(2)}%` }] : []),
              ...(pending > 0n ? [{ label: 'Dividends to claim', value: `${fmt(pending, 18, 6)} BNB` }] : []),
            ],
            valueUsd: null,
            note: 'A testnet meme coin: worthless outside testnet. Sell it for BNB or USDC to move funds back.',
          });
        } catch {}
      }
      const bnb = base.find((b) => b.symbol === 'BNB')?.amount ?? 0n;
      const alerts = !ctx.gasless(i) && bnb < GAS_RESERVE / 3n ? [lowGasAlert(i, bnb)] : undefined;
      return { subWallet: i, address: me, balances: [...base, ...extra], positions, alerts, at: Date.now() };
    },
    actions,
  };
}
