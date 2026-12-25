import { encodeFunctionData, erc20Abi, getAddress, maxUint256, multicall3Abi, zeroAddress } from 'viem';

import type { ActionOptions, Address, Hex, PlannedSignature, SignIntent } from '../api.ts';
import {
  PANCAKE_TESTNET_TOKENS,
  PCS,
  USDC,
  V2_FARMS,
  V3_FARMS,
  V3_FEES,
  WBNB,
  asAddress,
  atLeast,
  displayPrice,
  erc20MetaAbi,
  listedTokens,
  lpMinted,
  masterChefV2Abi,
  masterChefV3Abi,
  poolAddress,
  positionManagerAbi,
  priceText,
  quoterV2Abi,
  rangeAround,
  sqrtAt,
  sqrtFromX96,
  v2FactoryAbi,
  v2PairAbi,
  v2Out,
  v2Quote,
  v2RouterAbi,
  v3Amounts,
  v3FactoryAbi,
  v3Pair,
  v3PoolAbi,
  v3RouterAbi,
  wethAbi,
  type PcsToken,
  type V3Fee,
} from './pancakeswap-data.ts';
import { relayOf } from '../chain.ts';
import { MULTICALL3 } from '../live/quickList.ts';
import { approveCall, approveStep, balancesAt, feeReserve, fmt, gasless, lowGasAlert, passThrough, plainError, sendAll, SELF_PAID_BNB_KEEP, type TokenSpend } from './shared.ts';
import type { ActionResult, ProtocolAdapter, ProtocolContext, ProtocolMeta, ProtocolPosition, ProtocolState, SubWalletCall, TokenAmount } from './types.ts';

/**
 * PancakeSwap inside SNAP!, on BNB testnet: everything PancakeSwap's contracts offer there, used from a sub-wallet.
 *
 * - Swaps among SNAP!'s assets (read from ASSETS), PancakeSwap's testnet tokens and any pasted token address: the best
 *   v2 route through WBNB or USDC, or a v3 pool when it pays more; a price-impact limit, slippage and a deadline.
 * - v2 liquidity: add, remove, import a pool; LP positions with pool share and value.
 * - v3 positions: add (full range or around the price), remove, collect fees.
 * - Farms: v2 LP in MasterChef v2, v3 positions in MasterChef v3 (stake, harvest, unstake). The CAKE pool is not
 *   here: PancakeSwap deprecated it, and testnet's CakePool reverts every deposit inside its own reward hooks.
 * - Approvals: list and revoke; "swap everything to USDC" before returning funds through the relay.
 *
 * No PancakeSwap server is involved (its routing API refuses chain 97): every read and send is RPC through ctx. Reads
 * that name nobody (pool reserves, the v3 quoter, pair addresses, token metadata) go on ctx.sharedClient (the public
 * route: direct in Balanced); anything naming the account (its balances, allowances, positions, sends) on ctx.client
 * (the account route: through Nym in Balanced). SNAP!'s tokens trade near the oracle (the backend re-pegs their pools);
 * PancakeSwap's own test tokens have no real price, so the panel calls theirs test prices.
 */

export { PANCAKE_TESTNET_TOKENS, PANCAKE_V2_FEE_BPS, PCS, type PcsToken } from './pancakeswap-data.ts';

/** A token id: a listed token's symbol ("USDC", "CAKE") or a pasted token's address. */
export type TokenId = string;

/** Default slippage (1%) and the most the adapter accepts (50%). */
export const DEFAULT_SLIPPAGE_BPS = 100;
export const MAX_SLIPPAGE_BPS = 5_000;
/** Default and allowed transaction deadline, in minutes. */
export const DEFAULT_DEADLINE_MIN = 10;
export const MAX_DEADLINE_MIN = 60;
/** Above this the panel warns about price impact. */
export const WARN_IMPACT_BPS = 100;
/** Above this a swap is refused unless the caller raises `maxImpactBps`. */
export const MAX_IMPACT_BPS = 300;
/**
 * BNB kept back whenever native BNB is spent, only by an account that pays its own network fees in BNB (ctx.feeReserve
 * says how much; 0 when SNAP! pays them and the account pays back in USDC or WBNB).
 */
export const GAS_RESERVE_WEI = SELF_PAID_BNB_KEEP; // 0.0003 BNB
/** Below this the state warns that gas is low (only for an account that pays its fees in BNB). */
export const LOW_GAS_WEI = 200_000_000_000_000n; // 0.0002 BNB
/** The panel's quote is reused by swap() when it is at most this old (and for the same tokens and amount). */
export const QUOTE_REUSE_MS = 30_000;
/** Pool reserves and v3 quoter answers are kept this long: another amount within it needs no v2 request. */
export const PUBLIC_TTL_MS = 15_000;
/** ctx.store key of the v2 pair addresses (by token pair). */
const PAIR_BOOK_KEY = 'pairAddresses';
/** A v2 pair's address (zeroAddress: none) and token0, once read. */
interface PairRecord {
  pair: Address;
  token0?: Address;
  /** For a missing pair: when that was read (ms). Someone may create it, so it is asked again after MISSING_PAIR_TTL_MS. */
  checkedAt?: number;
}
/** A pair found missing is asked again after this long. */
const MISSING_PAIR_TTL_MS = 24 * 3_600_000;
/** The pair book's key for two tokens (either order). */
const pairKey = (a: Address, b: Address) => (a.toLowerCase() < b.toLowerCase() ? `${a}|${b}` : `${b}|${a}`);

export interface PancakeSettings {
  slippageBps: number;
  deadlineMin: number;
}
export const DEFAULT_SETTINGS: PancakeSettings = { slippageBps: DEFAULT_SLIPPAGE_BPS, deadlineMin: DEFAULT_DEADLINE_MIN };

export interface PancakeQuoteParams {
  from: TokenId;
  to: TokenId;
  /** In `from`'s own units. */
  amountIn: bigint;
  /** Default 100 (1%). */
  slippageBps?: number;
}

export interface PancakeQuote {
  from: TokenId;
  to: TokenId;
  fromToken: PcsToken;
  toToken: PcsToken;
  amountIn: bigint;
  amountOut: bigint;
  /** Where the swap goes: the v2 router over `path`, one v3 pool (`fee`), or WBNB itself. */
  kind: 'v2' | 'v3' | 'wrap' | 'unwrap';
  path?: Address[];
  fee?: number;
  /** Price impact in basis points, against a quote 1/1000 the size (the pool fee is not in it). */
  impactBps: number;
  slippageBps: number;
  /** The least the swap accepts. */
  minOut: bigint;
  /** `to` per one `from`, as display numbers (after fee and impact). */
  price: number;
  /** Symbols along the route, e.g. ["USDC", "WBNB", "CAKE"]. */
  route: string[];
  /** The contract to approve (none for native BNB in, wrap and unwrap). */
  spender?: Address;
  needsApproval: boolean;
  balance: bigint;
  enough: boolean;
  warnings: string[];
  /** When it was read (ms since epoch): swap() reuses a quote at most QUOTE_REUSE_MS old. */
  at: number;
  /** The account it was read for (balance and allowance are that account's). */
  account?: Address;
  /**
   * The account part (balance and allowances, read through Nym in Balanced) hadn't answered when the public part did:
   * `balance`, `enough` and `needsApproval` are placeholders until quote()'s `onAccount` brings the completed quote.
   */
  accountPending?: boolean;
}

export interface PancakeSwapParams extends PancakeQuoteParams {
  /** The quote the panel shows: reused when it is for the same from, to and amount and at most QUOTE_REUSE_MS old. */
  quote?: PancakeQuote;
  /** Approve the router for every future swap of this token (unlimited) instead of this amount only. */
  approveUnlimited?: boolean;
  /** Refuse above this price impact, in bps. Default MAX_IMPACT_BPS. */
  maxImpactBps?: number;
  /** Default DEFAULT_DEADLINE_MIN. */
  deadlineMin?: number;
  /** The sub-wallet's label, for the sheet's From row. */
  walletLabel?: string;
}

/** What a pasted address turned out to be. */
export interface TokenLookup {
  token: PcsToken;
  /** A v2 pool against WBNB or USDC exists. */
  hasPool: boolean;
  warnings: string[];
}

export interface PairInfo {
  pair: Address | null;
  tokenA: PcsToken;
  tokenB: PcsToken;
  /** Reserves in A's and B's order (0 when there is no pair yet). */
  reserveA: bigint;
  reserveB: bigint;
  totalSupply: bigint;
  /** The sub-wallet's LP tokens (in the wallet, not staked). */
  lp: bigint;
  balanceA: bigint;
  balanceB: bigint;
  /** B per one A at the pool's price (0 without a pair). */
  price: number;
}

export interface LiquidityParams {
  a: TokenId;
  b: TokenId;
  amountA: bigint;
  /** Needed only for a new pool; otherwise the pool's ratio sets it. */
  amountB?: bigint;
  slippageBps?: number;
  deadlineMin?: number;
  walletLabel?: string;
}

export interface RemoveLiquidityParams {
  a: TokenId;
  b: TokenId;
  /** 1 to 100: the share of the sub-wallet's (unstaked) LP tokens to remove. */
  percent: number;
  slippageBps?: number;
  deadlineMin?: number;
  walletLabel?: string;
}

export interface LpPosition {
  pair: Address;
  tokenA: PcsToken;
  tokenB: PcsToken;
  /** In the wallet. */
  lp: bigint;
  /** In the MasterChef v2 farm. */
  staked: bigint;
  totalSupply: bigint;
  /** What wallet + staked LP is worth now, in each token. */
  amountA: bigint;
  amountB: bigint;
  /** 0 to 1. */
  share: number;
  valueUsd: number | null;
  farmPid?: number;
}

export interface V2FarmState {
  pid: number;
  pair: Address;
  tokenA: PcsToken;
  tokenB: PcsToken;
  reward: PcsToken;
  lp: bigint;
  staked: bigint;
  pending: bigint;
  totalStaked: bigint;
  /** The farm's whole emission per day, in the reward token. */
  rewardPerDay: bigint;
}

export interface V3Position {
  tokenId: bigint;
  token0: PcsToken;
  token1: PcsToken;
  fee: number;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  amount0: bigint;
  amount1: bigint;
  /** Fees earned and not collected (0 while staked: MasterChef holds the position). */
  fees0: bigint;
  fees1: bigint;
  inRange: boolean;
  /** token1 per token0, display units. */
  price: number;
  priceLower: number;
  priceUpper: number;
  staked: boolean;
  /** The MasterChef v3 pid of its pool, 0 when the pool has no farm. */
  farmPid: number;
  pendingCake: bigint;
}

export interface PancakeOverview {
  lp: LpPosition[];
  farms: V2FarmState[];
  v3: V3Position[];
}

export interface V3AddParams {
  a: TokenId;
  b: TokenId;
  fee: V3Fee;
  amountA: bigint;
  /** 0 = full range, else ± this percent around the price. */
  rangePct: number;
  slippageBps?: number;
  deadlineMin?: number;
  walletLabel?: string;
}

export interface V3AddQuote {
  pool: Address;
  tokenA: PcsToken;
  tokenB: PcsToken;
  fee: V3Fee;
  amountA: bigint;
  amountB: bigint;
  tickLower: number;
  tickUpper: number;
  /** B per A now, and the range's bounds as B per A. */
  price: number;
  priceLower: number;
  priceUpper: number;
  balanceA: bigint;
  balanceB: bigint;
  enough: boolean;
  /** A farm pays CAKE for positions in this pool. */
  farmPid: number;
  /** BNB kept back for network fees when one side is native BNB (0 when SNAP! pays this account's fees). */
  reserve: bigint;
  warnings: string[];
}

export interface ApprovalRow {
  token: PcsToken;
  spender: Address;
  spenderName: string;
  amount: bigint;
  unlimited: boolean;
}

export type PoolQuote = Pick<PancakeQuote, 'amountOut' | 'minOut' | 'impactBps' | 'route' | 'kind' | 'fee'>;

export interface PancakeSwapActions {
  /** Pool pricing only. Never resolve or read a user account. */
  poolQuote(p: PancakeQuoteParams, signal?: AbortSignal): Promise<PoolQuote>;
  /** Every token the panel offers: SNAP!'s (from ASSETS), PancakeSwap's testnet list, and pasted ones saved here. */
  tokens(): Promise<PcsToken[]>;
  /** Reads a pasted address on chain: symbol, decimals, whether a pool exists, and warnings. */
  findToken(address: string): Promise<TokenLookup>;
  /** Saves a pasted token to the list (local, encrypted). */
  saveToken(token: PcsToken): Promise<void>;
  forgetToken(id: TokenId): Promise<void>;
  settings(): Promise<PancakeSettings>;
  saveSettings(s: Partial<PancakeSettings>): Promise<PancakeSettings>;
  /**
   * A quote for the sub-wallet: the best route, output, minimum, price impact, approval and balance. Returns once the
   * public part (routes, amounts) is in; with `accountPending`, `o.onAccount` gets the completed quote.
   */
  quote(subWallet: number, p: PancakeQuoteParams, signal?: AbortSignal, o?: { onAccount?(q: PancakeQuote): void }): Promise<PancakeQuote>;
  /** Quotes again, approves if needed and swaps, with one confirmation sheet. */
  swap(subWallet: number, p: PancakeSwapParams, opts?: ActionOptions): Promise<ActionResult & { quote: PancakeQuote }>;
  /** The most of `from` the sub-wallet can swap (less a gas reserve for native BNB). */
  maxIn(subWallet: number, from: TokenId): Promise<bigint>;
  /** Swaps every other token the sub-wallet holds to USDC (one sheet), so the relay can return it. */
  toUsdc(subWallet: number, p?: { slippageBps?: number; deadlineMin?: number; walletLabel?: string }, opts?: ActionOptions): Promise<ActionResult & { skipped: string[] }>;
  /** The v2 pool of two tokens and the sub-wallet's share of it. */
  pair(subWallet: number, a: TokenId, b: TokenId): Promise<PairInfo>;
  addLiquidity(subWallet: number, p: LiquidityParams, opts?: ActionOptions): Promise<ActionResult>;
  removeLiquidity(subWallet: number, p: RemoveLiquidityParams, opts?: ActionOptions): Promise<ActionResult>;
  /** Adds a pool to the sub-wallet's tracked LP positions (PancakeSwap's "Import pool"). */
  importPool(subWallet: number, a: TokenId, b: TokenId): Promise<PairInfo>;
  /** LP positions, farms and v3 positions, for the panel. */
  overview(subWallet: number): Promise<PancakeOverview>;
  /** Pools of two tokens at each v3 fee tier that has one, with its price (B per A). */
  v3Pools(a: TokenId, b: TokenId): Promise<{ fee: V3Fee; pool: Address; price: number; farmPid: number }[]>;
  v3Quote(subWallet: number, p: V3AddParams): Promise<V3AddQuote>;
  addV3(subWallet: number, p: V3AddParams, opts?: ActionOptions): Promise<ActionResult>;
  /** Removes `percent` of a v3 position (unstaking it first when it is farmed) and collects; at 100% burns the NFT. */
  removeV3(subWallet: number, p: { tokenId: bigint; percent: number; slippageBps?: number; deadlineMin?: number; walletLabel?: string }, opts?: ActionOptions): Promise<ActionResult>;
  collectV3(subWallet: number, tokenId: bigint, opts?: ActionOptions): Promise<ActionResult>;
  stakeV3(subWallet: number, tokenId: bigint, opts?: ActionOptions): Promise<ActionResult>;
  unstakeV3(subWallet: number, tokenId: bigint, opts?: ActionOptions): Promise<ActionResult>;
  harvestV3(subWallet: number, tokenId: bigint, opts?: ActionOptions): Promise<ActionResult>;
  stakeLp(subWallet: number, pid: number, amount: bigint, opts?: ActionOptions): Promise<ActionResult>;
  unstakeLp(subWallet: number, pid: number, amount: bigint, opts?: ActionOptions): Promise<ActionResult>;
  harvestLp(subWallet: number, pid: number, opts?: ActionOptions): Promise<ActionResult>;
  /** Allowances this sub-wallet gave PancakeSwap's contracts (the ones above zero). */
  approvals(subWallet: number): Promise<ApprovalRow[]>;
  /** Sets one allowance back to zero. `token` is a token id or a token/LP address. */
  revoke(subWallet: number, token: TokenId | Address, spender?: Address, opts?: ActionOptions): Promise<ActionResult>;
}

export const SPENDER_NAMES: Record<string, string> = {
  [PCS.v2Router]: 'PancakeSwap v2 router',
  [PCS.v3Router]: 'PancakeSwap v3 router',
  [PCS.positions]: 'PancakeSwap v3 positions',
  [PCS.masterChefV2]: 'PancakeSwap farms (MasterChef v2)',
  [PCS.masterChefV3]: 'PancakeSwap v3 farms (MasterChef v3)',
  [PCS.cakePool]: 'PancakeSwap CAKE pool',
};
export const spenderName = (s: Address) => SPENDER_NAMES[s] ?? s;

export const PANCAKE_META: ProtocolMeta = {
  id: 'pancakeswap',
  name: 'PancakeSwap',
  category: 'swap',
  tab: 'Swap',
  network: 'BNB testnet',
  summary: 'Swap, provide liquidity and farm on PancakeSwap from this account',
  notes: [
    "USDC, BNB and the SNAP! stocks trade near the SNAP! oracle price: SNAP! keeps their thin testnet pools in line. PancakeSwap's own test tokens (CAKE, BUSD…) and pasted tokens have no real price.",
    "SNAP!'s USDC trades through one shallow USDC/WBNB pool (about 1,000 USDC): swaps above about 30 USDC are refused for price impact.",
    'PancakeSwap tokens (CAKE, BUSD, USDT, DAI, BTCB, ETH) are free testnet tokens. A pasted token can be anything: check its address.',
    'Testnet farm rewards are tiny: the mechanics are real, the yield is not.',
    'Every SNAP! token (USDC, BNB, the stocks) goes back to your private balance from the Accounts page. Other tokens (CAKE, BUSD, pasted tokens) must be swapped first.',
  ],
  mainNotes: [
    "USDC, BNB and the SNAP! stocks trade near the SNAP! oracle price: SNAP! keeps their thin testnet pools in line. PancakeSwap's own test tokens (CAKE, BUSD…) and pasted tokens have no real price.",
    "SNAP!'s USDC trades through one shallow USDC/WBNB pool (about 1,000 USDC): swaps above about 30 USDC are refused for price impact.",
    'PancakeSwap tokens (CAKE, BUSD, USDT, DAI, BTCB, ETH) are free testnet tokens. A pasted token can be anything: check its address.',
    'Testnet farm rewards are tiny: the mechanics are real, the yield is not.',
    'Every SNAP! token (USDC, BNB, the stocks) goes back to your private balance with Shield. Other tokens (CAKE, BUSD, pasted tokens) must be swapped first.',
  ],
  contracts: [
    { address: PCS.v2Router, name: 'PancakeSwap v2 router', abi: v2RouterAbi },
    { address: PCS.v3Router, name: 'PancakeSwap v3 router', abi: v3RouterAbi },
    { address: PCS.positions, name: 'PancakeSwap v3 positions', abi: positionManagerAbi },
    { address: PCS.masterChefV2, name: 'PancakeSwap farms (MasterChef v2)', abi: masterChefV2Abi },
    { address: PCS.masterChefV3, name: 'PancakeSwap v3 farms (MasterChef v3)', abi: masterChefV3Abi },
    { address: WBNB, name: 'WBNB', abi: wethAbi },
  ],
};

// ------------------------------------------------------------------ helpers shared with the demo

export function checkSlippage(bps: number) {
  if (!Number.isFinite(bps) || bps < 0 || bps > MAX_SLIPPAGE_BPS) throw new Error(`Slippage must be between 0% and ${MAX_SLIPPAGE_BPS / 100}%`);
}

export function checkSettings(s: PancakeSettings): PancakeSettings {
  checkSlippage(s.slippageBps);
  if (!Number.isFinite(s.deadlineMin) || s.deadlineMin < 1 || s.deadlineMin > MAX_DEADLINE_MIN) throw new Error(`The deadline must be between 1 and ${MAX_DEADLINE_MIN} minutes`);
  return { slippageBps: Math.round(s.slippageBps), deadlineMin: Math.round(s.deadlineMin) };
}

/** A unix deadline `minutes` from now. */
export const deadlineIn = (minutes = DEFAULT_DEADLINE_MIN) => BigInt(Math.floor(Date.now() / 1000) + Math.round(minutes * 60));

/** `to` per `from` as a display number. */
export function priceOf(amountIn: bigint, amountOut: bigint, from: PcsToken, to: PcsToken): number {
  if (amountIn === 0n) return 0;
  return Number(amountOut) / 10 ** to.decimals / (Number(amountIn) / 10 ** from.decimals);
}

/** Every v2 path from A to B with at most two hubs among WBNB and USDC. */
export function candidatePaths(a: Address, b: Address): Address[][] {
  const hubs: Address[][] = [[], [WBNB], [USDC], [WBNB, USDC], [USDC, WBNB]];
  const seen = new Set<string>();
  const out: Address[][] = [];
  for (const h of hubs) {
    const path = [a, ...h, b];
    if (new Set(path).size !== path.length) continue;
    const k = path.join();
    if (!seen.has(k)) {
      seen.add(k);
      out.push(path);
    }
  }
  return out;
}

/** v3 is tried only between tokens that have v3 pools on testnet (PancakeSwap's tokens, pasted ones and WBNB). */
export const v3Candidate = (from: PcsToken, to: PcsToken) =>
  !!from.address && !!to.address && (from.source !== 'snap' || from.id === 'WBNB') && (to.source !== 'snap' || to.id === 'WBNB');

/** A plain-words version of the routers' and pools' revert reasons. */
export function swapError(e: unknown): string {
  const raw = plainError(e);
  if (/INSUFFICIENT_OUTPUT_AMOUNT|Too little received/.test(raw)) return 'The price moved past your slippage setting. Quote again or allow more slippage.';
  if (/EXPIRED|Transaction too old/.test(raw)) return 'The transaction took longer than your deadline and expired. Try again.';
  if (/TRANSFER_FROM_FAILED|transfer amount exceeds balance|insufficient balance|\bSTF\b/i.test(raw)) return 'This account does not hold enough of that token.';
  if (/insufficient funds/i.test(raw)) return 'This account does not have enough BNB for the network fee.';
  if (/INSUFFICIENT_LIQUIDITY|INSUFFICIENT_A_AMOUNT|INSUFFICIENT_B_AMOUNT|Price slippage check/.test(raw)) return 'The pool moved or is too thin for these amounts. Try again or allow more slippage.';
  if (/INSUFFICIENT_LIQUIDITY_BURNED/.test(raw)) return 'That is too little liquidity to remove.';
  if (/withdraw: not good|Withdraw amount exceeds/.test(raw)) return 'That is more than this account has staked.';
  return raw;
}

/** A reward amount in words: testnet farms pay dust, so say so rather than "0". */
export const rewardText = (x: bigint, symbol: string) => (x === 0n ? `no ${symbol} yet` : fmt(x, 18, 8) === '0' ? `a tiny amount of ${symbol}` : `about ${fmt(x, 18, 8)} ${symbol}`);

const who = (wallet: { label?: string; address: Address }) => (wallet.label ? `${wallet.label} · ${wallet.address}` : wallet.address);
const tok = (t: PcsToken) => (t.address ? `${t.symbol} · ${t.address}` : t.symbol);
const PRIVATE = ['That this account is yours: the relay funded it with no on-chain link to you'];
const testNote = (ts: PcsToken[]) => (ts.some((t) => t.testOnly || t.source === 'custom') ? [{ label: 'Note', value: ts.some((t) => t.source === 'custom') ? 'Includes a pasted token: anyone can deploy a token with any name' : 'Test tokens with no real value' }] : []);

/** The sheet for a swap, with an unlimited approval named when the user chose it. */
export function pancakeIntent(q: PancakeQuote, wallet: { label?: string; address: Address }, approveUnlimited = false, deadlineMin = DEFAULT_DEADLINE_MIN): SignIntent {
  const f = q.fromToken;
  const t = q.toToken;
  const wrap = q.kind === 'wrap' || q.kind === 'unwrap';
  const rows = [
    { label: 'Pay', value: `${fmt(q.amountIn, f.decimals, 6)} ${f.symbol}` },
    { label: wrap ? 'Receive' : 'Receive about', value: `${fmt(q.amountOut, t.decimals, 6)} ${t.symbol}` },
    ...(wrap
      ? []
      : [
          { label: 'At least', value: `${fmt(q.minOut, t.decimals, 6)} ${t.symbol} (${q.slippageBps / 100}% slippage)` },
          { label: 'Price impact', value: `${(q.impactBps / 100).toFixed(2)}%, plus the pool fee` },
          { label: 'Route', value: `${q.route.join(' → ')} on PancakeSwap ${q.kind === 'v3' ? `v3 (${(q.fee ?? 0) / 10_000}% pool)` : 'v2'}` },
          { label: 'Deadline', value: `${deadlineMin} minutes` },
        ]),
    { label: 'From', value: who(wallet) },
    ...(q.needsApproval ? [{ label: 'Allowance', value: approveUnlimited ? `Unlimited ${f.symbol} for the ${spenderName(q.spender!)} (you can revoke it)` : `Exactly ${fmt(q.amountIn, f.decimals, 6)} ${f.symbol} for the ${spenderName(q.spender!)}` }] : []),
    ...testNote([f, t]),
  ];
  const call = swapCallFor(q, wallet.address, 0n);
  return {
    title: wrap ? `${q.kind === 'wrap' ? 'Wrap' : 'Unwrap'} ${fmt(q.amountIn, 18, 6)} ${f.symbol}` : `Swap ${fmt(q.amountIn, f.decimals, 6)} ${f.symbol} for ${t.symbol}`,
    rows,
    private: PRIVATE,
    public: ["The swap's tokens, amounts and route, at the account's address", "The account's balances afterwards", ...(q.needsApproval ? ["The router's allowance for this token"] : [])],
    steps: [...(q.spender ? [approveStep(f.address!)] : []), { label: wrap ? (q.kind === 'wrap' ? 'Wrap' : 'Unwrap') : 'Swap', functionName: call.functionName, contract: call.address }],
  };
}

/** The call a quote describes, paying out to `recipient`. */
export function swapCallFor(q: PancakeQuote, recipient: Address, until: bigint): SubWalletCall {
  if (q.kind === 'wrap') return { address: WBNB, abi: wethAbi, functionName: 'deposit', value: q.amountIn };
  if (q.kind === 'unwrap') return { address: WBNB, abi: wethAbi, functionName: 'withdraw', args: [q.amountIn] };
  if (q.kind === 'v3') {
    return {
      address: PCS.v3Router,
      abi: v3RouterAbi,
      functionName: 'exactInputSingle',
      args: [{ tokenIn: q.fromToken.address!, tokenOut: q.toToken.address!, fee: q.fee!, recipient, deadline: until, amountIn: q.amountIn, amountOutMinimum: q.minOut, sqrtPriceLimitX96: 0n }],
    };
  }
  if (!q.fromToken.address) return { address: PCS.v2Router, abi: v2RouterAbi, functionName: 'swapExactETHForTokens', args: [q.minOut, q.path!, recipient, until], value: q.amountIn };
  const fn = q.toToken.address ? 'swapExactTokensForTokens' : 'swapExactTokensForETH';
  return { address: PCS.v2Router, abi: v2RouterAbi, functionName: fn, args: [q.amountIn, q.minOut, q.path!, recipient, until] };
}

export function impactWarnings(impactBps: number): string[] {
  if (impactBps >= MAX_IMPACT_BPS) return [`Price impact is ${(impactBps / 100).toFixed(1)}%: this pool is too shallow for that amount. Swap less.`];
  if (impactBps >= WARN_IMPACT_BPS) return [`Price impact is ${(impactBps / 100).toFixed(1)}%: you get noticeably less than the pool price.`];
  return [];
}

export function addLiquidityIntent(p: { tokenA: PcsToken; tokenB: PcsToken; amountA: bigint; amountB: bigint; lp: bigint; share: number; newPool: boolean; slippageBps: number }, wallet: { label?: string; address: Address }): SignIntent {
  const { tokenA: A, tokenB: B } = p;
  return {
    title: `Add ${A.symbol} and ${B.symbol} liquidity on PancakeSwap`,
    rows: [
      { label: 'Deposit', value: `${fmt(p.amountA, A.decimals, 6)} ${A.symbol} and ${fmt(p.amountB, B.decimals, 6)} ${B.symbol}` },
      { label: 'Receive about', value: `${fmt(p.lp, 18, 8)} ${A.symbol}-${B.symbol} LP (${(p.share * 100).toFixed(4)}% of the pool)` },
      ...(p.newPool ? [{ label: 'New pool', value: 'You are the first: your amounts set its price' }] : [{ label: 'Slippage', value: `${p.slippageBps / 100}%` }]),
      { label: 'From', value: who(wallet) },
      ...testNote([A, B]),
    ],
    private: PRIVATE,
    public: ['The deposit and the LP tokens, at the account address', 'The pool share it holds from now on'],
    steps: [...[A, B].filter((t) => t.address).map((t) => approveStep(t.address!, `Allow ${t.symbol}`)), { label: 'Add liquidity', contract: PCS.v2Router }],
  };
}

export function removeLiquidityIntent(p: { tokenA: PcsToken; tokenB: PcsToken; pair: Address; lp: bigint; amountA: bigint; amountB: bigint; percent: number; slippageBps: number }, wallet: { label?: string; address: Address }): SignIntent {
  const { tokenA: A, tokenB: B } = p;
  return {
    title: `Remove ${p.percent}% of your ${A.symbol}-${B.symbol} liquidity`,
    rows: [
      { label: 'Burn', value: `${fmt(p.lp, 18, 8)} ${A.symbol}-${B.symbol} LP` },
      { label: 'Receive about', value: `${fmt(p.amountA, A.decimals, 6)} ${A.symbol} and ${fmt(p.amountB, B.decimals, 6)} ${B.symbol}` },
      { label: 'Slippage', value: `${p.slippageBps / 100}%` },
      { label: 'From', value: who(wallet) },
    ],
    private: PRIVATE,
    public: ['The withdrawal and the tokens received, at the account address'],
    steps: [approveStep(p.pair, 'Allow LP'), { label: 'Remove liquidity', contract: PCS.v2Router }],
  };
}

export function simpleIntent(title: string, rows: { label: string; value: string }[], wallet: { label?: string; address: Address }, steps: PlannedSignature[], publicText: string[]): SignIntent {
  return { title, rows: [...rows, { label: 'From', value: who(wallet) }], private: PRIVATE, public: publicText, steps };
}

export function revokeIntent(token: { symbol: string; address: Address }, spender: Address, wallet: { label?: string; address: Address }): SignIntent {
  return simpleIntent(
    `Remove ${spenderName(spender)}'s ${token.symbol} allowance`,
    [
      { label: 'Token', value: `${token.symbol} · ${token.address}` },
      { label: 'Spender', value: `${spenderName(spender)} · ${spender}` },
      { label: 'New allowance', value: '0' },
    ],
    wallet,
    [approveStep(token.address, 'Remove allowance')],
    ['That this account removed the allowance'],
  );
}

/** LP value in USD when either side has a USD price (both sides are worth the same in a v2 pool). */
export function lpUsd(amountA: bigint, amountB: bigint, a: PcsToken, b: PcsToken, usd: (t: PcsToken) => number | null): number | null {
  const pa = usd(a);
  if (pa != null) return 2 * (Number(amountA) / 10 ** a.decimals) * pa;
  const pb = usd(b);
  if (pb != null) return 2 * (Number(amountB) / 10 ** b.decimals) * pb;
  return null;
}

/** The state shared by both modes: balances (USD only for SNAP!'s assets), holdings and positions as rows, and alerts. */
/** A SNAP! token the relays move back to the private balance (WBNB goes back as BNB). */
export const hasRelay = (t: PcsToken) => t.source === 'snap' && !!relayOf(t.id === 'WBNB' ? 'BNB' : t.id);

export function pancakeState(
  subWallet: number,
  address: Address,
  held: { token: PcsToken; amount: bigint; price: number | null }[],
  o: PancakeOverview,
  /** SNAP! pays this account's network fees (ctx.gasless): no "Low on BNB" then. */
  feesCovered = false,
): ProtocolState {
  const usdOf = (t: PcsToken, amount: bigint, price: number | null) => (t.source === 'snap' && price != null ? (Number(amount) / 10 ** t.decimals) * price : null);
  const balances: TokenAmount[] = held
    .filter((h) => h.token.source === 'snap' || h.amount > 0n)
    .map((h) => ({ symbol: h.token.symbol, token: h.token.address, decimals: h.token.decimals, amount: h.amount, usd: usdOf(h.token, h.amount, h.price), testOnly: h.token.testOnly }));
  const positions: ProtocolPosition[] = held
    .filter((h) => h.amount > 0n)
    .map((h) => ({
      id: `token:${h.token.id}`,
      label: h.token.symbol,
      kind: 'swap' as const,
      rows: [
        { label: 'Amount', value: `${fmt(h.amount, h.token.decimals, 6)} ${h.token.symbol}` },
        // SNAP!'s tokens: their pools are kept near the oracle (backend jobs/pools.ts). Others: whatever a testnet pool says.
        ...(h.price != null && h.token.id !== 'USDC' ? [{ label: h.token.source === 'snap' ? 'Price' : 'Test price', value: `${priceText(h.price)} USDC` }] : []),
      ],
      valueUsd: usdOf(h.token, h.amount, h.price),
      note: h.token.source === 'custom' ? 'A pasted token: no price shown. No relay for this token: swap it to USDC to move it back' : !hasRelay(h.token) ? `${h.token.testOnly ? 'A test token with no real value. ' : ''}No relay for this token: swap it to USDC to move it back` : h.token.testOnly ? 'A test token with no real value' : undefined,
    }));
  for (const l of o.lp) {
    positions.push({
      id: `lp:${l.pair}`,
      label: `${l.tokenA.symbol}-${l.tokenB.symbol} liquidity (v2)`,
      kind: 'other',
      rows: [
        { label: 'Pooled', value: `${fmt(l.amountA, l.tokenA.decimals, 6)} ${l.tokenA.symbol} + ${fmt(l.amountB, l.tokenB.decimals, 6)} ${l.tokenB.symbol}` },
        { label: 'Pool share', value: `${(l.share * 100).toFixed(l.share < 0.0001 ? 6 : 4)}%` },
        ...(l.staked > 0n ? [{ label: 'In the farm', value: `${fmt(l.staked, 18, 8)} of ${fmt(l.lp + l.staked, 18, 8)} LP` }] : []),
      ],
      valueUsd: l.valueUsd,
    });
  }
  for (const f of o.farms) {
    if (f.staked === 0n && f.pending === 0n) continue;
    positions.push({
      id: `farm:${f.pid}`,
      label: `${f.tokenA.symbol}-${f.tokenB.symbol} farm`,
      kind: 'staking',
      rows: [
        { label: 'Staked', value: `${fmt(f.staked, 18, 8)} LP` },
        { label: 'Earned', value: rewardText(f.pending, f.reward.symbol) },
      ],
      note: 'Testnet farm rewards are tiny',
    });
  }
  for (const v of o.v3) {
    positions.push({
      id: `v3:${v.tokenId}`,
      label: `${v.token0.symbol}-${v.token1.symbol} ${v.fee / 10_000}% (v3 #${v.tokenId})`,
      kind: v.staked ? 'staking' : 'other',
      rows: [
        { label: 'Pooled', value: `${fmt(v.amount0, v.token0.decimals, 6)} ${v.token0.symbol} + ${fmt(v.amount1, v.token1.decimals, 6)} ${v.token1.symbol}` },
        { label: 'Range', value: `${priceText(v.priceLower)} – ${priceText(v.priceUpper)} ${v.token1.symbol} per ${v.token0.symbol}${v.inRange ? '' : ' (out of range: earning nothing)'}` },
        ...(v.fees0 > 0n || v.fees1 > 0n ? [{ label: 'Fees to collect', value: `${fmt(v.fees0, v.token0.decimals, 8)} ${v.token0.symbol} + ${fmt(v.fees1, v.token1.decimals, 8)} ${v.token1.symbol}` }] : []),
        ...(v.staked ? [{ label: 'Farm', value: `Staked, ${rewardText(v.pendingCake, 'CAKE')} earned` }] : []),
      ],
    });
  }
  const alerts: string[] = [];
  const gas = held.find((h) => h.token.id === 'BNB')?.amount ?? 0n;
  if (!feesCovered && gas < LOW_GAS_WEI) alerts.push(lowGasAlert(subWallet, gas));
  const stuck = held.filter((h) => h.amount > 0n && !hasRelay(h.token)).map((h) => h.token.symbol);
  if (stuck.length) alerts.push(`${stuck.join(', ')} can't move back privately: swap to USDC or another SNAP! token first.`);
  if (o.lp.length || o.v3.length) alerts.push('Liquidity and staked tokens stay at PancakeSwap: remove them before returning funds.');
  return { subWallet, address, balances, positions, alerts, at: Date.now() };
}

// ------------------------------------------------------------------ the live adapter

interface Stored {
  tokens: PcsToken[];
  /** Per sub-wallet: v2 pairs it added to or imported. */
  pairs: Record<string, Address[]>;
  /** Per sub-wallet: token/spender allowances it gave through SNAP!. */
  approvals: Record<string, [Address, Address][]>;
}

export function createPancakeSwap(ctx: ProtocolContext): ProtocolAdapter<PancakeSwapActions> {
  /** The account route: reads and sends naming the account. */
  const c = ctx.client;
  /** The public route: reads naming nobody (pool state, quoter, pair addresses, token metadata). */
  const pub = ctx.sharedClient;
  const read = <T>(address: Address, abi: readonly unknown[], functionName: string, args: readonly unknown[] = []) =>
    c.readContract({ address, abi: abi as never, functionName, args } as never) as Promise<T>;
  const readPub = <T>(address: Address, abi: readonly unknown[], functionName: string, args: readonly unknown[] = []) =>
    pub.readContract({ address, abi: abi as never, functionName, args } as never) as Promise<T>;

  // ---------------- tokens and settings

  let customCache: PcsToken[] | null = null;
  async function custom(): Promise<PcsToken[]> {
    if (!customCache) customCache = await ctx.store.load<PcsToken[]>('tokens', []);
    return customCache;
  }
  async function tokens(): Promise<PcsToken[]> {
    const listed = listedTokens();
    const known = new Set(listed.map((t) => t.address));
    return [...listed, ...(await custom()).filter((t) => !known.has(t.address))];
  }
  const metaCache = new Map<string, PcsToken>();
  async function resolve(id: TokenId): Promise<PcsToken> {
    const listed = listedTokens().find((t) => t.id === id);
    if (listed) return listed;
    const address = asAddress(id);
    if (!address) throw new Error(`Unknown token ${id}`);
    const byAddress = (await tokens()).find((t) => t.address === address);
    if (byAddress) return byAddress;
    return (await findToken(address)).token;
  }
  /** A token by its pool address (WBNB shows as WBNB), from the lists or read on chain. */
  async function byAddress(address: Address): Promise<PcsToken> {
    const t = (await tokens()).find((x) => x.address === address);
    if (t) return t;
    return (await findToken(address)).token;
  }

  async function findToken(text: string): Promise<TokenLookup> {
    const address = asAddress(text);
    if (!address) throw new Error('Paste a token contract address (0x followed by 40 characters)');
    const listed = (await tokens()).find((t) => t.address === address);
    let token = listed ?? metaCache.get(address);
    if (!token) {
      // Token metadata names nobody: the public route.
      const code = await pub.getCode({ address });
      if (!code || code === '0x') throw new Error('No contract at that address on BNB testnet');
      const [symbol, name, decimals] = await Promise.all([
        readPub<string>(address, erc20MetaAbi, 'symbol').catch(() => ''),
        readPub<string>(address, erc20MetaAbi, 'name').catch(() => ''),
        readPub<number>(address, erc20MetaAbi, 'decimals').catch(() => -1),
      ]);
      if (decimals < 0 || decimals > 36 || !symbol) throw new Error('That contract is not an ERC-20 token');
      token = { id: address, symbol: symbol.slice(0, 16), name: name.slice(0, 48) || symbol, address, decimals: Number(decimals), source: 'custom' };
      metaCache.set(address, token);
    }
    const [pw, pu] = await Promise.all([
      address === WBNB ? zeroAddress : readPub<Address>(PCS.v2Factory, v2FactoryAbi, 'getPair', [address, WBNB]),
      address === USDC ? zeroAddress : readPub<Address>(PCS.v2Factory, v2FactoryAbi, 'getPair', [address, USDC]),
    ]);
    const hasPool = pw !== zeroAddress || pu !== zeroAddress || !!listed;
    const warnings: string[] = [];
    if (token.source === 'custom') warnings.push('Anyone can deploy a token with any name and symbol. Check the address is the one you mean.');
    if (!hasPool) warnings.push('No PancakeSwap v2 pool with WBNB or USDC: swaps may not be possible (a v3 pool may still work).');
    return { token, hasPool, warnings };
  }

  async function saveToken(t: PcsToken) {
    if (t.source !== 'custom' || !t.address) return;
    customCache = await ctx.store.update<PcsToken[]>('tokens', [], (list) => [...list.filter((x) => x.address !== t.address), t]);
  }
  async function forgetToken(id: TokenId) {
    customCache = await ctx.store.update<PcsToken[]>('tokens', [], (list) => list.filter((x) => x.id !== id));
  }
  async function settings(): Promise<PancakeSettings> {
    return { ...DEFAULT_SETTINGS, ...(await ctx.store.load<Partial<PancakeSettings>>('settings', {})) };
  }
  async function saveSettings(s: Partial<PancakeSettings>): Promise<PancakeSettings> {
    const next = checkSettings({ ...(await settings()), ...s });
    await ctx.store.update('settings', DEFAULT_SETTINGS, () => next);
    return next;
  }
  async function remember<K extends 'pairs' | 'approvals'>(kind: K, subWallet: number, item: Stored[K][string][number]) {
    await ctx.store.update<Stored[K]>(kind, {} as Stored[K], (all) => {
      const list = (all[String(subWallet)] ?? []) as unknown[];
      const key = JSON.stringify(item);
      if (list.some((x) => JSON.stringify(x) === key)) return all;
      return { ...all, [String(subWallet)]: [...list, item] };
    });
  }

  // ---------------- balances and allowances (unbatched: they name the account)

  async function balanceOf(subWallet: number, t: PcsToken): Promise<bigint> {
    return (await balancesOf(subWallet, [t]))[0]!;
  }
  /** Every token's balance in one multicall (unbatched client: the eth_call names only this account). */
  const balancesOf = (subWallet: number, list: readonly PcsToken[]) => balancesAt(c, ctx.address(subWallet), list);

  /**
   * The approvals an action needs, read in one multicall: an exact (or unlimited) approve call for each allowance that
   * is short, to put first in the action's batch.
   */
  async function approvalsFor(subWallet: number, needs: { token: Address; spender: Address; amount: bigint; unlimited?: boolean }[]): Promise<SubWalletCall[]> {
    const list = needs.filter((n) => n.amount > 0n);
    if (!list.length) return [];
    const me = ctx.address(subWallet);
    const res = (await c.multicall({ allowFailure: true, batchSize: 0, contracts: list.map((n) => ({ address: n.token, abi: erc20Abi, functionName: 'allowance', args: [me, n.spender] })) } as never)) as { status: string; result?: unknown }[];
    return list.flatMap((n, i) => {
      const have = res[i]?.status === 'success' ? (res[i]!.result as bigint) : 0n;
      return have >= n.amount ? [] : [approveCall(n.token, n.spender, n.unlimited ? maxUint256 : n.amount)];
    });
  }

  /**
   * Sends an action's calls as ONE transaction (ctx.sendCalls through sendAll), turning reverts into plain words, and
   * records the approvals it gave for the approvals list. Cancels, a locked wallet and "no fee payer" pass through.
   */
  async function batch(subWallet: number, calls: SubWalletCall[], o: ActionOptions, extra: { spends?: TokenSpend[]; groups?: number[] } = {}): Promise<Hex[]> {
    let hashes: Hex[];
    try {
      hashes = await sendAll(ctx, subWallet, calls, { ...o, ...extra });
    } catch (e) {
      if (passThrough(e)) throw e;
      throw Object.assign(new Error(swapError(e), { cause: e }), { hashes: [] as Hex[] });
    }
    for (const call of calls) {
      const [spender, amount] = (call.args ?? []) as [Address, bigint];
      if (call.functionName === 'approve' && typeof amount === 'bigint' && amount > 0n) await remember('approvals', subWallet, [call.address, spender]);
    }
    return hashes;
  }

  // ---------------- swaps
  //
  // A quote has two parts, read at once on two routes (routing.ts):
  // - the public part names nobody (pool reserves, the v3 quoter, pair addresses): ctx.sharedClient, direct in Balanced.
  //   v2 amounts are computed on the device from the reserves (one multicall, kept PUBLIC_TTL_MS), so another amount
  //   within that time costs no request; v3 answers are kept per amount.
  // - the account part names the account (its balance of `from`, its allowances for the routers): ctx.client, through
  //   Nym in Balanced. The quote returns as soon as the public part is in (accountPending), and `onAccount` brings the
  //   completed one. No single request carries both.

  /** getAmountsOut's last amount (v2) or quoteExactInputSingle's amountOut (v3) from a multicall result, null where it failed. */
  const outOf = (r: { status: string; result?: unknown } | undefined, v3 = false): bigint | null => {
    if (!r || r.status !== 'success') return null;
    const v = r.result as readonly bigint[] | bigint;
    if (typeof v === 'bigint') return v;
    if (!Array.isArray(v)) return null;
    const list = v as readonly bigint[];
    return (v3 ? list[0] : list.at(-1)) ?? null;
  };
  const v2Read = (amountIn: bigint, path: Address[]) => ({ address: PCS.v2Router, abi: v2RouterAbi, functionName: 'getAmountsOut', args: [amountIn, path] });
  // QuoterV2's quote isn't a view (it swaps and reverts inside), but inside an eth_call through Multicall3 it answers.
  const v3Read = (from: Address, to: Address, fee: number, amountIn: bigint) => ({ address: PCS.quoterV2, abi: quoterV2Abi, functionName: 'quoteExactInputSingle', args: [{ tokenIn: from, tokenOut: to, amountIn, fee, sqrtPriceLimitX96: 0n }] });
  const multicallOf = (client: typeof c) => (client.chain?.contracts?.multicall3?.address as Address | undefined) ?? MULTICALL3;
  const pubMulticall = (contracts: unknown[]) => pub.multicall({ allowFailure: true, batchSize: 0, multicallAddress: multicallOf(pub), contracts } as never) as Promise<{ status: string; result?: unknown }[]>;

  /** v2 pair addresses by token pair (and token0 once read): they never change, so kept in memory and ctx.store. */
  let pairBook: Record<string, PairRecord> | null = null;
  async function book(): Promise<Record<string, PairRecord>> {
    pairBook ??= { ...(await ctx.store.load<Record<string, PairRecord>>(PAIR_BOOK_KEY, {}).catch(() => ({}))) };
    return pairBook;
  }
  /** Learns pairs, in memory and in ctx.store (a missing one with the time it was read: it is asked again a day later). */
  async function learn(entries: Record<string, PairRecord>) {
    const all = await book();
    Object.assign(all, entries);
    await ctx.store.update<Record<string, PairRecord>>(PAIR_BOOK_KEY, {}, (x) => ({ ...x, ...entries })).catch(() => undefined);
  }
  /** Reserves per pair, kept PUBLIC_TTL_MS. */
  const reservesKept = new Map<Address, { at: number; r: readonly [bigint, bigint] }>();
  /** A reserves read started in the background (after a first quote learned its pairs): the next quote waits for it. */
  let prefetching: Promise<void> | null = null;

  /** Reads the reserves (and token0, once) of `live` pairs not read in the last PUBLIC_TTL_MS, plus `extra` reads. */
  async function readReserves(live: PairRecord[], extra: unknown[] = []): Promise<{ status: string; result?: unknown }[]> {
    const now = Date.now();
    const pairs = await book();
    const stale = live.filter((r) => {
      const k = reservesKept.get(r.pair);
      return !k || now - k.at >= PUBLIC_TTL_MS;
    });
    const noToken0 = live.filter((r) => !r.token0);
    const reads = [
      ...stale.map((r) => ({ address: r.pair, abi: v2PairAbi, functionName: 'getReserves' })),
      ...noToken0.map((r) => ({ address: r.pair, abi: v2PairAbi, functionName: 'token0' })),
      ...extra,
    ];
    const res = reads.length ? await pubMulticall(reads) : [];
    stale.forEach((r, i) => {
      const x = res[i];
      if (x?.status === 'success') {
        const [r0, r1] = x.result as readonly [bigint, bigint, number];
        reservesKept.set(r.pair, { at: now, r: [r0, r1] });
      } else reservesKept.delete(r.pair);
    });
    const learned: Record<string, PairRecord> = {};
    noToken0.forEach((r, i) => {
      const x = res[stale.length + i];
      if (x?.status !== 'success') return;
      const k = Object.keys(pairs).find((key) => pairs[key]!.pair === r.pair);
      if (k) learned[k] = { ...r, token0: getAddress(x.result as Address) };
    });
    if (Object.keys(learned).length) await learn(learned);
    return res.slice(stale.length + noToken0.length);
  }
  /** v3 quoter answers per (from, to, fee, amount), kept PUBLIC_TTL_MS (null: no pool there). */
  const v3Kept = new Map<string, { at: number; out: bigint | null }>();

  /** The existing pairs among `hops` (once each). */
  const livePairs = (hops: string[], pairs: Record<string, PairRecord>) => [...new Set(hops.map((k) => pairs[k]).filter((r): r is PairRecord => !!r && r.pair !== zeroAddress))];

  /** The output along `path` from kept reserves (the router's math, PANCAKE_V2_FEE_BPS a hop); null where a pool is missing or empty. */
  function localOut(amountIn: bigint, path: Address[], pairs: Record<string, PairRecord>): bigint | null {
    let x = amountIn;
    for (let i = 1; i < path.length; i++) {
      const rec = pairs[pairKey(path[i - 1]!, path[i]!)];
      const kept = rec && rec.pair !== zeroAddress ? reservesKept.get(rec.pair) : undefined;
      if (!rec?.token0 || !kept) return null;
      const aIs0 = rec.token0.toLowerCase() === path[i - 1]!.toLowerCase();
      const [rIn, rOut] = aIs0 ? kept.r : [kept.r[1], kept.r[0]];
      if (rIn === 0n || rOut === 0n) return null;
      x = v2Out(x, rIn, rOut);
    }
    return x;
  }

  /** The public part of a quote: every v2 path's and v3 fee tier's output at the amount and at 1/1000 of it. */
  async function publicPart(from: PcsToken, to: PcsToken, amountIn: bigint) {
    const small = amountIn / 1000n;
    const amounts = [amountIn, ...(small > 0n ? [small] : [])];
    const paths = candidatePaths(poolAddress(from), poolAddress(to));
    const fees = v3Candidate(from, to) ? V3_FEES : [];
    const now = Date.now();
    const pairs = await book();
    const hops = [...new Set(paths.flatMap((path) => path.slice(1).map((b, i) => pairKey(path[i]!, b))))];
    const unknown = hops.filter((k) => !pairs[k] || (pairs[k]!.pair === zeroAddress && now - (pairs[k]!.checkedAt ?? 0) >= MISSING_PAIR_TTL_MS));
    const v3Key = (fee: number, x: bigint) => `${from.address}|${to.address}|${fee}|${x}`;
    const v3Need = fees.flatMap((fee) => amounts.map((x) => ({ fee, x }))).filter(({ fee, x }) => {
      const k = v3Kept.get(v3Key(fee, x));
      return !k || now - k.at >= PUBLIC_TTL_MS;
    });
    const v3Reads = v3Need.map(({ fee, x }) => v3Read(from.address!, to.address!, fee, x));
    let v2: { full: bigint | null; ref: bigint | null }[];
    let res: { status: string; result?: unknown }[];
    if (unknown.length) {
      // Tokens not seen before: the router's own amounts for every path (right now) and the pair addresses (the
      // device computes from reserves after this), in one call.
      const v2Reads = paths.flatMap((path) => amounts.map((x) => v2Read(x, path)));
      res = await pubMulticall([...unknown.map((k) => ({ address: PCS.v2Factory, abi: v2FactoryAbi, functionName: 'getPair', args: k.split('|') })), ...v2Reads, ...v3Reads]);
      await learn(
        Object.fromEntries(
          unknown.flatMap((k, i): [string, PairRecord][] => {
            // A failed read teaches nothing: it is asked again next time.
            if (res[i]?.status !== 'success') return [];
            const pair = getAddress(res[i]!.result as Address);
            return [[k, pair === zeroAddress ? { pair, checkedAt: now } : { pair }]];
          }),
        ),
      );
      const at = unknown.length;
      v2 = paths.map((_, i) => ({ full: outOf(res[at + i * amounts.length]), ref: amounts.length > 1 ? outOf(res[at + i * amounts.length + 1]) : null }));
      res = res.slice(at + v2Reads.length);
      // The pools' reserves in the background (public, one call): the next amount is computed here with no request.
      const live = livePairs(hops, pairs);
      if (live.length) {
        const p = readReserves(live).then(() => undefined, () => undefined);
        prefetching = p;
        void p.finally(() => {
          if (prefetching === p) prefetching = null;
        });
      }
    } else {
      // Known pairs: their reserves (kept PUBLIC_TTL_MS) and token0 (once), with the v3 answers, in one call at most.
      if (prefetching) await prefetching;
      res = await readReserves(livePairs(hops, pairs), v3Reads);
      v2 = paths.map((path) => ({ full: localOut(amountIn, path, pairs), ref: amounts.length > 1 ? localOut(small, path, pairs) : null }));
    }
    v3Need.forEach(({ fee, x }, i) => v3Kept.set(v3Key(fee, x), { at: now, out: outOf(res[i], true) }));
    const v3 = fees.map((fee) => ({ full: v3Kept.get(v3Key(fee, amountIn))?.out ?? null, ref: amounts.length > 1 ? (v3Kept.get(v3Key(fee, small))?.out ?? null) : null }));
    return { paths, v2, fees, v3 };
  }

  /** The best v2 route (public reads only: no address of the user in them). */
  async function bestV2(from: PcsToken, to: PcsToken, amountIn: bigint): Promise<{ path: Address[]; out: bigint } | null> {
    const { paths, v2 } = await publicPart(from, to, amountIn);
    let best = -1;
    v2.forEach((o, i) => {
      if (o.full !== null && (best < 0 || o.full > v2[best]!.full!)) best = i;
    });
    return best < 0 ? null : { path: paths[best]!, out: v2[best]!.full! };
  }

  /** Symbols along a route from the known lists (the hubs are WBNB and USDC): no reads. */
  async function routeSymbols(path: Address[], from: PcsToken, to: PcsToken): Promise<string[]> {
    const known = await tokens();
    return Promise.all(path.map(async (a, i) => (i === 0 ? from.symbol : i === path.length - 1 ? to.symbol : (known.find((t) => t.address === a)?.symbol ?? (await byAddress(a)).symbol))));
  }

  /** The routers a swap of `from` may need an allowance for (none for native BNB in, wrap and unwrap). */
  const spendersFor = (from: PcsToken, to: PcsToken) =>
    from.address && poolAddress(from) !== poolAddress(to) ? [PCS.v2Router, ...(v3Candidate(from, to) ? [PCS.v3Router] : [])] : [];

  /** The account part: its balance of `from` and allowances for `spenders` (one multicall naming it alone), kept QUOTE_REUSE_MS. */
  interface AccountPart {
    balance: bigint;
    allowed: Map<Address, bigint>;
    /** BNB kept for network fees when `from` is native BNB (ctx.feeReserve). */
    reserve: bigint;
  }
  const accountKept = new Map<string, { at: number; p: Promise<AccountPart> }>();
  function accountPart(subWallet: number, from: PcsToken, spenders: Address[], fresh = false): Promise<AccountPart> {
    const me = ctx.address(subWallet);
    const key = `${me}|${from.address ?? 'native'}|${spenders.join()}`;
    const kept = accountKept.get(key);
    if (!fresh && kept && Date.now() - kept.at <= QUOTE_REUSE_MS) return kept.p;
    const contracts = [
      from.address ? { address: from.address, abi: erc20Abi, functionName: 'balanceOf', args: [me] } : { address: multicallOf(c), abi: multicall3Abi, functionName: 'getEthBalance', args: [me] },
      ...spenders.map((s) => ({ address: from.address!, abi: erc20Abi, functionName: 'allowance', args: [me, s] })),
    ];
    const p = Promise.all([
      c.multicall({ allowFailure: true, batchSize: 0, contracts } as never) as Promise<{ status: string; result?: unknown }[]>,
      from.address ? Promise.resolve(0n) : feeReserve(ctx, subWallet, 'native'),
    ]).then(([res, reserve]) => {
      if (res[0]?.status !== 'success') throw new Error(`Couldn't read this account's ${from.symbol}. Try again.`);
      return { balance: res[0].result as bigint, allowed: new Map(spenders.map((s, i) => [s, res[1 + i]?.status === 'success' ? (res[1 + i]!.result as bigint) : 0n])), reserve };
    });
    const entry = { at: Date.now(), p };
    accountKept.set(key, entry);
    p.catch(() => {
      if (accountKept.get(key) === entry) accountKept.delete(key);
    });
    return p;
  }

  type QuoteCore = Omit<PancakeQuote, 'needsApproval' | 'balance' | 'enough' | 'warnings' | 'at' | 'account' | 'accountPending'>;

  /** Checks the request and resolves its tokens (no request for listed tokens). */
  async function prepare(p: PancakeQuoteParams) {
    if (p.from === p.to) throw new Error('Pick two different tokens');
    if (p.amountIn <= 0n) throw new Error('Enter an amount above zero');
    const slippageBps = p.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
    checkSlippage(slippageBps);
    const [from, to] = await Promise.all([resolve(p.from), resolve(p.to)]);
    if (from.address === to.address || poolAddress(from) === poolAddress(to)) {
      if (!((from.id === 'BNB' && to.id === 'WBNB') || (from.id === 'WBNB' && to.id === 'BNB'))) throw new Error('Pick two different tokens');
    }
    return { from, to, slippageBps };
  }

  /** The route and amounts from the public part alone. */
  async function quoteCore(p: PancakeQuoteParams, from: PcsToken, to: PcsToken, slippageBps: number): Promise<QuoteCore> {
    const base = { from: p.from, to: p.to, fromToken: from, toToken: to, amountIn: p.amountIn, slippageBps };
    if (poolAddress(from) === poolAddress(to)) {
      return { ...base, amountOut: p.amountIn, kind: from.id === 'BNB' ? 'wrap' : 'unwrap', impactBps: 0, minOut: p.amountIn, price: 1, route: [from.symbol, to.symbol] };
    }
    let pub0: Awaited<ReturnType<typeof publicPart>>;
    try {
      pub0 = await publicPart(from, to, p.amountIn);
    } catch (e) {
      throw new Error(swapError(e));
    }
    const { paths, v2: v2Outs, fees, v3: v3Outs } = pub0;
    let b2 = -1;
    v2Outs.forEach((o, i) => {
      if (o.full !== null && (b2 < 0 || o.full > v2Outs[b2]!.full!)) b2 = i;
    });
    let b3 = -1;
    v3Outs.forEach((o, i) => {
      if (o.full !== null && o.full > 0n && (b3 < 0 || o.full > v3Outs[b3]!.full!)) b3 = i;
    });
    if (b2 < 0 && b3 < 0) throw new Error(`No PancakeSwap pool route from ${from.symbol} to ${to.symbol} on testnet`);
    const v2Out = b2 >= 0 ? v2Outs[b2]!.full! : 0n;
    const v3Out = b3 >= 0 ? v3Outs[b3]!.full! : 0n;
    if (v2Out === 0n && v3Out === 0n) throw new Error('That amount is too small to swap');
    const useV3 = b3 >= 0 && (b2 < 0 || v3Out > v2Out);
    const amountOut = useV3 ? v3Out : v2Out;
    const ref = (useV3 ? v3Outs[b3]!.ref : v2Outs[b2]!.ref) ?? 0n;
    const refOut = ref * 1000n;
    const impactBps = refOut > 0n ? Math.max(0, Number(((refOut - amountOut) * 10_000n) / refOut)) : 0;
    const path = useV3 ? undefined : paths[b2]!;
    return {
      ...base,
      amountOut,
      kind: useV3 ? 'v3' : 'v2',
      path,
      fee: useV3 ? fees[b3]! : undefined,
      impactBps,
      minOut: atLeast(amountOut, slippageBps),
      price: priceOf(p.amountIn, amountOut, from, to),
      route: useV3 ? [from.symbol, to.symbol] : await routeSymbols(path!, from, to),
      spender: from.address ? (useV3 ? PCS.v3Router : PCS.v2Router) : undefined,
    };
  }

  /** The quote with the account part in. */
  function finalize(q: QuoteCore, a: AccountPart, account: Address, at: number): PancakeQuote {
    const warnings = impactWarnings(q.impactBps);
    const native = !q.fromToken.address;
    const enough = native ? a.balance >= q.amountIn + a.reserve : a.balance >= q.amountIn;
    if (native && a.balance >= q.amountIn && !enough) warnings.push(`Keep about ${fmt(a.reserve, 18)} BNB for network fees.`);
    if (q.toToken.source === 'custom') warnings.push(`${q.toToken.symbol} is a pasted token: check its address before buying.`);
    const { accountPending: _p, needsApproval: _n, balance: _b, enough: _e, warnings: _w, at: _a, account: _c, ...core } = q as PancakeQuote;
    return { ...core, needsApproval: !!q.spender && (a.allowed.get(q.spender) ?? 0n) < q.amountIn, balance: a.balance, enough, warnings, at, account, accountPending: false };
  }

  /** The quote before the account part: balance, enough and needsApproval are placeholders until onAccount. */
  function provisional(q: QuoteCore, account: Address, at: number): PancakeQuote {
    const warnings = impactWarnings(q.impactBps);
    if (q.toToken.source === 'custom') warnings.push(`${q.toToken.symbol} is a pasted token: check its address before buying.`);
    return { ...q, needsApproval: false, balance: 0n, enough: true, warnings, at, account, accountPending: true };
  }

  /**
   * A quote: the public part (routes and amounts, direct in Balanced) and the account part (balance and allowances,
   * through Nym) read at once. It returns as soon as the public part is in; when the account part is still on its way
   * the quote says accountPending and `o.onAccount` gets the completed one (or, if the account can't be read, one
   * with enough: false and a warning). A swap never goes on a provisional quote (swap() completes it first).
   */
  async function quote(subWallet: number, p: PancakeQuoteParams, signal?: AbortSignal, o: { onAccount?(q: PancakeQuote): void } = {}): Promise<PancakeQuote> {
    const { from, to, slippageBps } = await prepare(p);
    signal?.throwIfAborted();
    const me = ctx.address(subWallet);
    const acct = accountPart(subWallet, from, spendersFor(from, to));
    let got: AccountPart | undefined;
    let failed: unknown;
    acct.then((a) => void (got = a), (e: unknown) => void (failed = e ?? new Error('failed')));
    const core = await quoteCore(p, from, to, slippageBps);
    signal?.throwIfAborted();
    const at = Date.now();
    if (got) return finalize(core, got, me, at);
    if (failed) throw failed;
    const early = provisional(core, me, at);
    acct.then(
      (a) => o.onAccount?.(finalize(core, a, me, at)),
      (e: unknown) => o.onAccount?.({ ...early, accountPending: false, enough: false, warnings: [...early.warnings, e instanceof Error ? e.message : `Couldn't read this account's ${from.symbol}. Try again.`] }),
    );
    return early;
  }

  /** A quote with both parts in (swaps and "everything to USDC"). */
  async function quoteFull(subWallet: number, p: PancakeQuoteParams, signal?: AbortSignal): Promise<PancakeQuote> {
    const { from, to, slippageBps } = await prepare(p);
    signal?.throwIfAborted();
    const [core, a] = await Promise.all([quoteCore(p, from, to, slippageBps), accountPart(subWallet, from, spendersFor(from, to))]);
    signal?.throwIfAborted();
    return finalize(core, a, ctx.address(subWallet), Date.now());
  }

  /** The panel's quote when it is the same swap and at most QUOTE_REUSE_MS old (the swap then reads nothing first). */
  function reusable(subWallet: number, p: PancakeSwapParams): PancakeQuote | null {
    const q = p.quote;
    if (!q || Date.now() - q.at > QUOTE_REUSE_MS || q.from !== p.from || q.to !== p.to || q.amountIn !== p.amountIn || q.account !== ctx.address(subWallet)) return null;
    const slippageBps = p.slippageBps ?? q.slippageBps;
    checkSlippage(slippageBps);
    return slippageBps === q.slippageBps ? q : { ...q, slippageBps, minOut: q.kind === 'wrap' || q.kind === 'unwrap' ? q.amountIn : atLeast(q.amountOut, slippageBps) };
  }

  async function swap(subWallet: number, p: PancakeSwapParams, opts?: ActionOptions): Promise<ActionResult & { quote: PancakeQuote }> {
    const me = ctx.address(subWallet);
    let q = reusable(subWallet, p) ?? (await quoteFull(subWallet, p, opts?.signal));
    // Never on a provisional balance: the account part (kept QUOTE_REUSE_MS, else read now) completes it first.
    if (q.accountPending) q = finalize(q, await accountPart(subWallet, q.fromToken, spendersFor(q.fromToken, q.toToken)), me, q.at);
    if (!q.enough) throw new Error(!q.fromToken.address ? `Not enough BNB: this account holds ${fmt(q.balance, 18, 6)} BNB${q.balance >= q.amountIn ? ' and keeps a little for network fees' : ''}` : `This account holds only ${fmt(q.balance, q.fromToken.decimals)} ${q.fromToken.symbol}`);
    if (q.impactBps >= (p.maxImpactBps ?? MAX_IMPACT_BPS)) throw new Error(`Price impact ${(q.impactBps / 100).toFixed(1)}% is too high for this pool. Swap less.`);
    const deadlineMin = p.deadlineMin ?? DEFAULT_DEADLINE_MIN;
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? pancakeIntent(q, { label: p.walletLabel, address: me }, p.approveUnlimited, deadlineMin) };
    const calls = [...(q.spender && q.needsApproval ? [approveCall(q.fromToken.address!, q.spender, p.approveUnlimited ? maxUint256 : p.amountIn)] : []), swapCallFor(q, me, deadlineIn(deadlineMin))];
    const hashes = await batch(subWallet, calls, o, { spends: [{ token: q.fromToken.address ?? 'native', amount: p.amountIn }] });
    // The account's balance and allowance changed: the next quote reads them again.
    for (const k of [...accountKept.keys()]) if (k.startsWith(`${me}|`)) accountKept.delete(k);
    const verb = q.kind === 'wrap' ? 'Wrapped' : q.kind === 'unwrap' ? 'Unwrapped' : 'Swapped';
    const approx = q.kind === 'v2' || q.kind === 'v3' ? 'about ' : '';
    return { hashes, quote: q, detail: `${verb} ${fmt(p.amountIn, q.fromToken.decimals, 6)} ${q.fromToken.symbol} for ${approx}${fmt(q.amountOut, q.toToken.decimals, 6)} ${q.toToken.symbol}` };
  }

  async function maxIn(subWallet: number, from: TokenId): Promise<bigint> {
    const t = await resolve(from);
    const [b, reserve] = await Promise.all([balanceOf(subWallet, t), t.address ? Promise.resolve(0n) : feeReserve(ctx, subWallet, 'native')]);
    return b > reserve ? b - reserve : 0n;
  }

  async function toUsdc(subWallet: number, p: { slippageBps?: number; deadlineMin?: number; walletLabel?: string } = {}, opts?: ActionOptions): Promise<ActionResult & { skipped: string[] }> {
    const me = ctx.address(subWallet);
    const all = (await tokens()).filter((t) => t.address && t.id !== 'USDC');
    const bals = await balancesOf(subWallet, all);
    const skipped: string[] = [];
    const quotes: PancakeQuote[] = [];
    // One quote (one multicall) per token held, all at once.
    const held = all.map((t, i) => [t, bals[i]!] as const).filter(([, b]) => b > 0n);
    const answers = await Promise.all(held.map(([t, b]) => quoteFull(subWallet, { from: t.id, to: 'USDC', amountIn: b, slippageBps: p.slippageBps }, opts?.signal).catch(() => null)));
    held.forEach(([t], i) => {
      const q = answers[i];
      if (!q) skipped.push(`${t.symbol} (no route to USDC)`);
      else if (q.impactBps >= MAX_IMPACT_BPS) skipped.push(`${t.symbol} (price impact ${(q.impactBps / 100).toFixed(1)}%)`);
      else if (q.amountOut === 0n) skipped.push(`${t.symbol} (worth nothing in USDC)`);
      else quotes.push(q);
    });
    if (!quotes.length) throw new Error(skipped.length ? `Nothing can be swapped to USDC: ${skipped.join(', ')}` : 'Nothing to swap: this account holds only USDC and BNB');
    const deadlineMin = p.deadlineMin ?? DEFAULT_DEADLINE_MIN;
    const total = quotes.reduce((s, q) => s + q.amountOut, 0n);
    const intent: SignIntent = {
      title: `Swap ${quotes.length} token${quotes.length > 1 ? 's' : ''} to USDC`,
      rows: [
        ...quotes.map((q) => ({ label: q.fromToken.symbol, value: `${fmt(q.amountIn, q.fromToken.decimals, 6)} → about ${fmt(q.amountOut, 6, 2)} USDC (${q.route.join(' → ')})` })),
        { label: 'Receive about', value: `${fmt(total, 6, 2)} USDC in all (${quotes[0]!.slippageBps / 100}% slippage each)` },
        ...(skipped.length ? [{ label: 'Left as they are', value: skipped.join(', ') }] : []),
        { label: 'From', value: who({ label: p.walletLabel, address: me }) },
      ],
      private: PRIVATE,
      public: ['Each swap, at the account address'],
      steps: quotes.flatMap((q) => [approveStep(q.fromToken.address!), { label: `Swap ${q.fromToken.symbol}`, contract: q.spender }]),
    };
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? intent };
    const until = deadlineIn(deadlineMin);
    // One transaction for every swap; a split (over the sponsor's limits) never separates a token's approve from its swap.
    const groups = quotes.map((q) => [...(q.needsApproval ? [approveCall(q.fromToken.address!, q.spender!, q.amountIn)] : []), swapCallFor(q, me, until)]);
    const hashes = await batch(subWallet, groups.flat(), o, { groups: groups.map((g) => g.length), spends: quotes.map((q) => ({ token: q.fromToken.address!, amount: q.amountIn })) });
    return { hashes, skipped, detail: `Swapped ${quotes.map((q) => q.fromToken.symbol).join(', ')} for about ${fmt(total, 6, 2)} USDC` };
  }

  // ---------------- v2 liquidity

  async function pairAddress(a: PcsToken, b: PcsToken): Promise<Address | null> {
    const p = await readPub<Address>(PCS.v2Factory, v2FactoryAbi, 'getPair', [poolAddress(a), poolAddress(b)]);
    return p === zeroAddress ? null : p;
  }

  async function pairOf(subWallet: number, a: PcsToken, b: PcsToken): Promise<PairInfo> {
    if (poolAddress(a) === poolAddress(b)) throw new Error('Pick two different tokens (BNB and WBNB are the same in a pool)');
    const pair = await pairAddress(a, b);
    const me = ctx.address(subWallet);
    if (!pair) {
      const [balanceA, balanceB] = await balancesOf(subWallet, [a, b]);
      return { pair: null, tokenA: a, tokenB: b, reserveA: 0n, reserveB: 0n, totalSupply: 0n, lp: 0n, balanceA: balanceA!, balanceB: balanceB!, price: 0 };
    }
    // The pool and the account's balances in one eth_call (it names this account only).
    const multicall3 = (c.chain?.contracts?.multicall3?.address as Address | undefined) ?? MULTICALL3;
    const bal = (t: PcsToken) => (t.address ? { address: t.address, abi: erc20Abi, functionName: 'balanceOf', args: [me] } : { address: multicall3, abi: multicall3Abi, functionName: 'getEthBalance', args: [me] });
    const [reserves, token0, totalSupply, lp, balanceA, balanceB] = (await c.multicall({
      allowFailure: false,
      batchSize: 0,
      contracts: [
        { address: pair, abi: v2PairAbi, functionName: 'getReserves' },
        { address: pair, abi: v2PairAbi, functionName: 'token0' },
        { address: pair, abi: v2PairAbi, functionName: 'totalSupply' },
        { address: pair, abi: v2PairAbi, functionName: 'balanceOf', args: [me] },
        bal(a),
        bal(b),
      ],
    } as never)) as unknown as [readonly [bigint, bigint, number], Address, bigint, bigint, bigint, bigint];
    const aFirst = token0 === poolAddress(a);
    const reserveA = aFirst ? reserves[0] : reserves[1];
    const reserveB = aFirst ? reserves[1] : reserves[0];
    const price = reserveA > 0n ? Number(reserveB) / 10 ** b.decimals / (Number(reserveA) / 10 ** a.decimals) : 0;
    return { pair, tokenA: a, tokenB: b, reserveA, reserveB, totalSupply, lp, balanceA, balanceB, price };
  }

  async function addLiquidity(subWallet: number, p: LiquidityParams, opts?: ActionOptions): Promise<ActionResult> {
    const me = ctx.address(subWallet);
    const slippageBps = p.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
    checkSlippage(slippageBps);
    const [A, B] = await Promise.all([resolve(p.a), resolve(p.b)]);
    if (!A.address && !B.address) throw new Error('Pick two different tokens');
    const info = await pairOf(subWallet, A, B);
    const newPool = !info.pair || info.reserveA === 0n;
    if (p.amountA <= 0n) throw new Error('Enter an amount above zero');
    const amountB = newPool ? (p.amountB ?? 0n) : v2Quote(p.amountA, info.reserveA, info.reserveB);
    if (amountB <= 0n) throw new Error(newPool ? `This is a new pool: enter how much ${B.symbol} to add too` : 'That amount is too small for this pool');
    const reserve = await feeReserve(ctx, subWallet, 'native');
    const keeps = reserve > 0n ? ' (and keeps some BNB for fees)' : '';
    const needA = A.address ? p.amountA : p.amountA + reserve;
    const needB = B.address ? amountB : amountB + reserve;
    if (info.balanceA < needA) throw new Error(`Not enough ${A.symbol}: this account holds ${fmt(info.balanceA, A.decimals, 6)}${A.address ? '' : keeps}`);
    if (info.balanceB < needB) throw new Error(`Not enough ${B.symbol}: you need ${fmt(amountB, B.decimals, 6)} and hold ${fmt(info.balanceB, B.decimals, 6)}${B.address ? '' : keeps}`);
    const lp = lpMinted(p.amountA, amountB, info.reserveA, info.reserveB, info.totalSupply);
    const share = newPool ? 1 : Number(lp) / Number(info.totalSupply + lp);
    const deadlineMin = p.deadlineMin ?? DEFAULT_DEADLINE_MIN;
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? addLiquidityIntent({ tokenA: A, tokenB: B, amountA: p.amountA, amountB, lp, share, newPool, slippageBps }, { label: p.walletLabel, address: me }) };
    const minA = newPool ? p.amountA : atLeast(p.amountA, slippageBps);
    const minB = newPool ? amountB : atLeast(amountB, slippageBps);
    const until = deadlineIn(deadlineMin);
    let call: SubWalletCall;
    if (!A.address || !B.address) {
      const [T, amtT, minT, amtE, minE] = A.address ? [A, p.amountA, minA, amountB, minB] : [B, amountB, minB, p.amountA, minA];
      call = { address: PCS.v2Router, abi: v2RouterAbi, functionName: 'addLiquidityETH', args: [T.address!, amtT, minT, minE, me, until], value: amtE };
    } else {
      call = { address: PCS.v2Router, abi: v2RouterAbi, functionName: 'addLiquidity', args: [A.address, B.address, p.amountA, amountB, minA, minB, me, until] };
    }
    const sides = [[A, p.amountA], [B, amountB]] as const;
    const approvals = await approvalsFor(subWallet, sides.filter(([t]) => t.address).map(([t, amount]) => ({ token: t.address!, spender: PCS.v2Router, amount })));
    const hashes = await batch(subWallet, [...approvals, call], o, { spends: sides.map(([t, amount]) => ({ token: t.address ?? 'native', amount })) });
    const pair = info.pair ?? (await pairAddress(A, B));
    if (pair) await remember('pairs', subWallet, pair);
    return { hashes, detail: `Added ${fmt(p.amountA, A.decimals, 6)} ${A.symbol} and ${fmt(amountB, B.decimals, 6)} ${B.symbol} to the pool` };
  }

  async function removeLiquidity(subWallet: number, p: RemoveLiquidityParams, opts?: ActionOptions): Promise<ActionResult> {
    const me = ctx.address(subWallet);
    if (!(p.percent > 0 && p.percent <= 100)) throw new Error('Pick how much to remove, from 1% to 100%');
    const slippageBps = p.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
    checkSlippage(slippageBps);
    const [A, B] = await Promise.all([resolve(p.a), resolve(p.b)]);
    const info = await pairOf(subWallet, A, B);
    if (!info.pair || info.lp === 0n) throw new Error(`This account has no ${A.symbol}-${B.symbol} liquidity in its wallet${V2_FARMS.some((f) => f.pair === info.pair) ? ' (unstake it from the farm first)' : ''}`);
    const lp = p.percent >= 100 ? info.lp : (info.lp * BigInt(Math.round(p.percent * 100))) / 10_000n;
    if (lp === 0n) throw new Error('That is too little liquidity to remove');
    const amountA = (lp * info.reserveA) / info.totalSupply;
    const amountB = (lp * info.reserveB) / info.totalSupply;
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? removeLiquidityIntent({ tokenA: A, tokenB: B, pair: info.pair, lp, amountA, amountB, percent: p.percent, slippageBps }, { label: p.walletLabel, address: me }) };
    const until = deadlineIn(p.deadlineMin ?? DEFAULT_DEADLINE_MIN);
    let call: SubWalletCall;
    if (!A.address || !B.address) {
      const [T, amtT, amtE] = A.address ? [A, amountA, amountB] : [B, amountB, amountA];
      call = { address: PCS.v2Router, abi: v2RouterAbi, functionName: 'removeLiquidityETH', args: [T.address!, lp, atLeast(amtT, slippageBps), atLeast(amtE, slippageBps), me, until] };
    } else {
      call = { address: PCS.v2Router, abi: v2RouterAbi, functionName: 'removeLiquidity', args: [A.address, B.address, lp, atLeast(amountA, slippageBps), atLeast(amountB, slippageBps), me, until] };
    }
    const approvals = await approvalsFor(subWallet, [{ token: info.pair, spender: PCS.v2Router, amount: lp }]);
    const hashes = await batch(subWallet, [...approvals, call], o, { spends: [{ token: info.pair, amount: lp }] });
    return { hashes, detail: `Removed ${p.percent}% of your ${A.symbol}-${B.symbol} liquidity: about ${fmt(amountA, A.decimals, 6)} ${A.symbol} and ${fmt(amountB, B.decimals, 6)} ${B.symbol}` };
  }

  async function importPool(subWallet: number, a: TokenId, b: TokenId): Promise<PairInfo> {
    const [A, B] = await Promise.all([resolve(a), resolve(b)]);
    const info = await pairOf(subWallet, A, B);
    if (!info.pair) throw new Error(`There is no ${A.symbol}-${B.symbol} pool on PancakeSwap v2`);
    await remember('pairs', subWallet, info.pair);
    return info;
  }

  // ---------------- prices (test prices: what the testnet pools say)

  const priceCache = new Map<string, { at: number; price: number | null }>();
  /** USDC per whole token on the pools, small enough to ignore impact. Null when no route. */
  async function testPrice(t: PcsToken): Promise<number | null> {
    if (t.id === 'USDC') return 1;
    const key = poolAddress(t);
    const hit = priceCache.get(key);
    if (hit && Date.now() - hit.at < 60_000) return hit.price;
    const unit = 10n ** BigInt(t.decimals) / 1000n || 1n;
    const usdc = listedTokens().find((x) => x.id === 'USDC')!;
    const best = await bestV2(t, usdc, unit).catch(() => null);
    const price = best ? (Number(best.out) / 1e6) * (10 ** t.decimals / Number(unit)) : null;
    priceCache.set(key, { at: Date.now(), price });
    return price;
  }

  // ---------------- overview: LP, farms, v3

  async function lpPositions(subWallet: number, stakedBy: Map<Address, { pid: number; staked: bigint }>): Promise<LpPosition[]> {
    const stored = (await ctx.store.load<Stored['pairs']>('pairs', {}))[String(subWallet)] ?? [];
    const pairs = [...new Set([...stored, ...V2_FARMS.map((f) => f.pair)])];
    const me = ctx.address(subWallet);
    const out = await Promise.all(
      pairs.map(async (pair): Promise<LpPosition | null> => {
        const lp = await read<bigint>(pair, v2PairAbi, 'balanceOf', [me]);
        const staked = stakedBy.get(pair)?.staked ?? 0n;
        if (lp === 0n && staked === 0n) return null;
        const [reserves, t0, t1, totalSupply] = await Promise.all([
          read<readonly [bigint, bigint, number]>(pair, v2PairAbi, 'getReserves'),
          read<Address>(pair, v2PairAbi, 'token0'),
          read<Address>(pair, v2PairAbi, 'token1'),
          read<bigint>(pair, v2PairAbi, 'totalSupply'),
        ]);
        const [A, B] = await Promise.all([byAddress(t0), byAddress(t1)]);
        const mine = lp + staked;
        const amountA = totalSupply > 0n ? (mine * reserves[0]) / totalSupply : 0n;
        const amountB = totalSupply > 0n ? (mine * reserves[1]) / totalSupply : 0n;
        const prices = new Map<string, number | null>();
        for (const t of [A, B]) if (t.source === 'snap') prices.set(t.id, await testPrice(t));
        return { pair, tokenA: A, tokenB: B, lp, staked, totalSupply, amountA, amountB, share: totalSupply > 0n ? Number(mine) / Number(totalSupply) : 0, valueUsd: lpUsd(amountA, amountB, A, B, (t) => prices.get(t.id) ?? null), farmPid: stakedBy.get(pair)?.pid };
      }),
    );
    return out.filter((x): x is LpPosition => !!x);
  }

  async function farmsOf(subWallet: number): Promise<V2FarmState[]> {
    const me = ctx.address(subWallet);
    const reward = PANCAKE_TESTNET_TOKENS.find((t) => t.id === 'CAKE.old')!;
    const [perBlock, totalAlloc] = await Promise.all([read<bigint>(PCS.masterChefV2, masterChefV2Abi, 'cakePerBlock', [true]), read<bigint>(PCS.masterChefV2, masterChefV2Abi, 'totalRegularAllocPoint')]);
    return Promise.all(
      V2_FARMS.map(async (f) => {
        const [info, user, pending, lp, totalStaked, A, B] = await Promise.all([
          read<readonly [bigint, bigint, bigint, bigint, boolean]>(PCS.masterChefV2, masterChefV2Abi, 'poolInfo', [BigInt(f.pid)]),
          read<readonly [bigint, bigint, bigint]>(PCS.masterChefV2, masterChefV2Abi, 'userInfo', [BigInt(f.pid), me]),
          read<bigint>(PCS.masterChefV2, masterChefV2Abi, 'pendingCake', [BigInt(f.pid), me]),
          read<bigint>(f.pair, v2PairAbi, 'balanceOf', [me]),
          read<bigint>(f.pair, v2PairAbi, 'balanceOf', [PCS.masterChefV2]),
          resolve(f.tokens[0]),
          resolve(f.tokens[1]),
        ]);
        const rewardPerDay = totalAlloc > 0n ? (perBlock * info[2] * 28_800n) / totalAlloc : 0n; // about 28,800 blocks a day at 3 s
        return { pid: f.pid, pair: f.pair, tokenA: A, tokenB: B, reward, lp, staked: user[0], pending, totalStaked, rewardPerDay };
      }),
    );
  }

  async function v3Positions(subWallet: number): Promise<V3Position[]> {
    const me = ctx.address(subWallet);
    const [nOwn, nStaked] = await Promise.all([read<bigint>(PCS.positions, positionManagerAbi, 'balanceOf', [me]), read<bigint>(PCS.masterChefV3, masterChefV3Abi, 'balanceOf', [me])]);
    const ids: { id: bigint; staked: boolean }[] = [];
    const own = await Promise.all(Array.from({ length: Math.min(Number(nOwn), 20) }, (_, i) => read<bigint>(PCS.positions, positionManagerAbi, 'tokenOfOwnerByIndex', [me, BigInt(i)])));
    const staked = await Promise.all(Array.from({ length: Math.min(Number(nStaked), 20) }, (_, i) => read<bigint>(PCS.masterChefV3, masterChefV3Abi, 'tokenOfOwnerByIndex', [me, BigInt(i)])));
    own.forEach((id) => ids.push({ id, staked: false }));
    staked.forEach((id) => ids.push({ id, staked: true }));
    const pools = new Map<string, Promise<{ pool: Address; sqrt: number; tick: number; pid: number }>>();
    const poolOf = (t0: Address, t1: Address, fee: number) => {
      const k = `${t0}:${t1}:${fee}`;
      if (!pools.has(k)) {
        pools.set(
          k,
          (async () => {
            const pool = await read<Address>(PCS.v3Factory, v3FactoryAbi, 'getPool', [t0, t1, fee]);
            const [slot0, pid] = await Promise.all([read<readonly [bigint, number]>(pool, v3PoolAbi, 'slot0'), read<bigint>(PCS.masterChefV3, masterChefV3Abi, 'v3PoolAddressPid', [pool]).catch(() => 0n)]);
            return { pool, sqrt: sqrtFromX96(slot0[0]), tick: Number(slot0[1]), pid: Number(pid) };
          })(),
        );
      }
      return pools.get(k)!;
    };
    const out = await Promise.all(
      ids.map(async ({ id, staked }): Promise<V3Position | null> => {
        const pos = await read<readonly [bigint, Address, Address, Address, number, number, number, bigint, bigint, bigint, bigint, bigint]>(PCS.positions, positionManagerAbi, 'positions', [id]);
        const [, , t0, t1, fee, tl, tu, liquidity, , , owed0, owed1] = pos;
        if (liquidity === 0n && owed0 === 0n && owed1 === 0n && !staked) return null;
        const [T0, T1, pool] = await Promise.all([byAddress(t0), byAddress(t1), poolOf(t0, t1, fee)]);
        const [x, y] = v3Amounts(Number(liquidity), pool.sqrt, tl, tu);
        let fees0 = owed0;
        let fees1 = owed1;
        let pendingCake = 0n;
        if (staked) {
          pendingCake = await read<bigint>(PCS.masterChefV3, masterChefV3Abi, 'pendingCake', [id]).catch(() => 0n);
        } else {
          try {
            const max = 2n ** 128n - 1n;
            const { result } = await c.simulateContract({ account: me, address: PCS.positions, abi: positionManagerAbi, functionName: 'collect', args: [{ tokenId: id, recipient: me, amount0Max: max, amount1Max: max }] });
            fees0 = result[0];
            fees1 = result[1];
          } catch {}
        }
        const d = (tick: number) => displayPrice(sqrtAt(tick), T0.decimals, T1.decimals, true);
        return {
          tokenId: id,
          token0: T0,
          token1: T1,
          fee,
          tickLower: tl,
          tickUpper: tu,
          liquidity,
          amount0: BigInt(Math.floor(x)),
          amount1: BigInt(Math.floor(y)),
          fees0,
          fees1,
          inRange: pool.tick >= tl && pool.tick < tu,
          price: displayPrice(pool.sqrt, T0.decimals, T1.decimals, true),
          priceLower: d(tl),
          priceUpper: d(tu),
          staked,
          farmPid: pool.pid,
          pendingCake,
        };
      }),
    );
    return out.filter((x): x is V3Position => !!x);
  }

  async function overview(subWallet: number): Promise<PancakeOverview> {
    const [farms, v3] = await Promise.all([farmsOf(subWallet), v3Positions(subWallet)]);
    const stakedBy = new Map(farms.map((f) => [f.pair, { pid: f.pid, staked: f.staked }] as const));
    const lp = await lpPositions(subWallet, stakedBy);
    return { lp, farms, v3 };
  }

  // ---------------- v3 positions

  async function v3Pools(a: TokenId, b: TokenId) {
    const [A, B] = await Promise.all([resolve(a), resolve(b)]);
    if (poolAddress(A) === poolAddress(B)) throw new Error('Pick two different tokens');
    const aIs0 = poolAddress(A).toLowerCase() < poolAddress(B).toLowerCase();
    const [d0, d1] = aIs0 ? [A.decimals, B.decimals] : [B.decimals, A.decimals];
    const found = await Promise.all(
      V3_FEES.map(async (fee) => {
        // Pool state names nobody: the public route.
        const pool = await readPub<Address>(PCS.v3Factory, v3FactoryAbi, 'getPool', [poolAddress(A), poolAddress(B), fee]);
        if (pool === zeroAddress) return null;
        const [slot0, liq, pid] = await Promise.all([readPub<readonly [bigint]>(pool, v3PoolAbi, 'slot0'), readPub<bigint>(pool, v3PoolAbi, 'liquidity'), readPub<bigint>(PCS.masterChefV3, masterChefV3Abi, 'v3PoolAddressPid', [pool]).catch(() => 0n)]);
        if (liq === 0n || slot0[0] === 0n) return null;
        return { fee, pool, price: displayPrice(sqrtFromX96(slot0[0]), d0, d1, aIs0), farmPid: Number(pid) };
      }),
    );
    return found.filter((x): x is NonNullable<typeof x> => !!x);
  }

  async function v3Quote(subWallet: number, p: V3AddParams): Promise<V3AddQuote> {
    const [A, B] = await Promise.all([resolve(p.a), resolve(p.b)]);
    if (poolAddress(A) === poolAddress(B)) throw new Error('Pick two different tokens');
    if (p.amountA <= 0n) throw new Error('Enter an amount above zero');
    if (!(p.rangePct >= 0 && p.rangePct < 100)) throw new Error('Pick a price range');
    const pool = await read<Address>(PCS.v3Factory, v3FactoryAbi, 'getPool', [poolAddress(A), poolAddress(B), p.fee]);
    if (pool === zeroAddress) throw new Error(`There is no ${A.symbol}-${B.symbol} v3 pool at ${p.fee / 10_000}%`);
    const [slot0, pid, balanceA, balanceB] = await Promise.all([
      read<readonly [bigint]>(pool, v3PoolAbi, 'slot0'),
      read<bigint>(PCS.masterChefV3, masterChefV3Abi, 'v3PoolAddressPid', [pool]).catch(() => 0n),
      balanceOf(subWallet, A),
      balanceOf(subWallet, B),
    ]);
    const reserve = !A.address || !B.address ? await feeReserve(ctx, subWallet, 'native') : 0n;
    return v3AddQuoteFrom({ pool, A, B, fee: p.fee, amountA: p.amountA, rangePct: p.rangePct, sqrt: sqrtFromX96(slot0[0]), farmPid: Number(pid), balanceA, balanceB, reserve });
  }

  async function addV3(subWallet: number, p: V3AddParams, opts?: ActionOptions): Promise<ActionResult> {
    const me = ctx.address(subWallet);
    const slippageBps = p.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
    checkSlippage(slippageBps);
    const q = await v3Quote(subWallet, p);
    if (!q.enough) throw new Error(`Not enough ${q.balanceA < q.amountA ? q.tokenA.symbol : q.balanceB < q.amountB ? q.tokenB.symbol : 'BNB'} for this position${(!q.tokenA.address || !q.tokenB.address) && q.reserve > 0n ? ' (BNB keeps a reserve for fees)' : ''}`);
    const aIs0 = poolAddress(q.tokenA).toLowerCase() < poolAddress(q.tokenB).toLowerCase();
    const [T0, T1, amt0, amt1] = aIs0 ? [q.tokenA, q.tokenB, q.amountA, q.amountB] : [q.tokenB, q.tokenA, q.amountB, q.amountA];
    const native = !T0.address ? amt0 : !T1.address ? amt1 : 0n;
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? v3AddIntent(q, slippageBps, { label: p.walletLabel, address: me }) };
    const mint = encodeFunctionData({
      abi: positionManagerAbi,
      functionName: 'mint',
      args: [{ token0: poolAddress(T0), token1: poolAddress(T1), fee: q.fee, tickLower: q.tickLower, tickUpper: q.tickUpper, amount0Desired: amt0, amount1Desired: amt1, amount0Min: atLeast(amt0, slippageBps), amount1Min: atLeast(amt1, slippageBps), recipient: me, deadline: deadlineIn(p.deadlineMin) }],
    });
    const sides = [[T0, amt0], [T1, amt1]] as const;
    const approvals = await approvalsFor(subWallet, sides.filter(([t]) => t.address).map(([t, amount]) => ({ token: t.address!, spender: PCS.positions, amount })));
    const data = native > 0n ? [mint, encodeFunctionData({ abi: positionManagerAbi, functionName: 'refundETH' })] : [mint];
    const hashes = await batch(subWallet, [...approvals, { address: PCS.positions, abi: positionManagerAbi, functionName: 'multicall', args: [data], value: native }], o, {
      spends: sides.filter(([, amount]) => amount > 0n).map(([t, amount]) => ({ token: t.address ?? 'native', amount })),
    });
    return { hashes, detail: `Added ${fmt(q.amountA, q.tokenA.decimals, 6)} ${q.tokenA.symbol} and about ${fmt(q.amountB, q.tokenB.decimals, 6)} ${q.tokenB.symbol} to a v3 position` };
  }

  async function positionOf(subWallet: number, tokenId: bigint): Promise<V3Position> {
    const p = (await v3Positions(subWallet)).find((x) => x.tokenId === tokenId);
    if (!p) throw new Error(`Position #${tokenId} is not this account's`);
    return p;
  }

  async function removeV3(subWallet: number, p: { tokenId: bigint; percent: number; slippageBps?: number; deadlineMin?: number; walletLabel?: string }, opts?: ActionOptions): Promise<ActionResult> {
    const me = ctx.address(subWallet);
    if (!(p.percent > 0 && p.percent <= 100)) throw new Error('Pick how much to remove, from 1% to 100%');
    const slippageBps = p.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
    const pos = await positionOf(subWallet, p.tokenId);
    const liquidity = p.percent >= 100 ? pos.liquidity : (pos.liquidity * BigInt(Math.round(p.percent * 100))) / 10_000n;
    const share = (x: bigint) => (pos.liquidity > 0n ? (x * liquidity) / pos.liquidity : 0n);
    const out0 = share(pos.amount0);
    const out1 = share(pos.amount1);
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? v3RemoveIntent(pos, p.percent, out0, out1, slippageBps, { label: p.walletLabel, address: me }) };
    const until = deadlineIn(p.deadlineMin);
    const max = 2n ** 128n - 1n;
    const nativeSide = !pos.token0.address || pos.token0.address === WBNB ? 0 : !pos.token1.address || pos.token1.address === WBNB ? 1 : -1;
    const data: Hex[] = [];
    if (liquidity > 0n) data.push(encodeFunctionData({ abi: positionManagerAbi, functionName: 'decreaseLiquidity', args: [{ tokenId: p.tokenId, liquidity, amount0Min: atLeast(out0, slippageBps), amount1Min: atLeast(out1, slippageBps), deadline: until }] }));
    // Collect to the manager, then pay WBNB out as BNB and the other token as is.
    data.push(encodeFunctionData({ abi: positionManagerAbi, functionName: 'collect', args: [{ tokenId: p.tokenId, recipient: nativeSide >= 0 ? zeroAddress : me, amount0Max: max, amount1Max: max }] }));
    if (nativeSide >= 0) {
      const other = nativeSide === 0 ? pos.token1 : pos.token0;
      data.push(encodeFunctionData({ abi: positionManagerAbi, functionName: 'unwrapWETH9', args: [0n, me] }));
      data.push(encodeFunctionData({ abi: positionManagerAbi, functionName: 'sweepToken', args: [other.address!, 0n, me] }));
    }
    if (p.percent >= 100) data.push(encodeFunctionData({ abi: positionManagerAbi, functionName: 'burn', args: [p.tokenId] }));
    const hashes = await batch(subWallet, [
      ...(pos.staked ? [{ address: PCS.masterChefV3, abi: masterChefV3Abi, functionName: 'withdraw', args: [p.tokenId, me] }] : []),
      { address: PCS.positions, abi: positionManagerAbi, functionName: 'multicall', args: [data] },
    ], o);
    const sym = (t: PcsToken) => (t.address === WBNB ? 'BNB' : t.symbol);
    return { hashes, detail: `Removed ${p.percent}% of position #${p.tokenId}: about ${fmt(out0, pos.token0.decimals, 6)} ${sym(pos.token0)} and ${fmt(out1, pos.token1.decimals, 6)} ${sym(pos.token1)}, plus fees` };
  }

  async function collectV3(subWallet: number, tokenId: bigint, opts?: ActionOptions): Promise<ActionResult> {
    const me = ctx.address(subWallet);
    const pos = await positionOf(subWallet, tokenId);
    const max = 2n ** 128n - 1n;
    const target = pos.staked ? PCS.masterChefV3 : PCS.positions;
    const abi = pos.staked ? masterChefV3Abi : positionManagerAbi;
    const o: ActionOptions = {
      ...opts,
      intent:
        opts?.intent ??
        simpleIntent(
          `Collect the fees of v3 position #${tokenId}`,
          [
            { label: 'Position', value: `${pos.token0.symbol}-${pos.token1.symbol} ${pos.fee / 10_000}%` },
            { label: 'Fees', value: pos.staked ? 'Whatever it earned (the farm holds it)' : `${fmt(pos.fees0, pos.token0.decimals, 8)} ${pos.token0.symbol} + ${fmt(pos.fees1, pos.token1.decimals, 8)} ${pos.token1.symbol}` },
          ],
          { address: me },
          [{ label: 'Collect', functionName: 'collect', contract: target }],
          ['The fees collected, at the account address'],
        ),
    };
    const hashes = await batch(subWallet, [{ address: target, abi, functionName: 'collect', args: [{ tokenId, recipient: me, amount0Max: max, amount1Max: max }] }], o);
    return { hashes, detail: `Collected the fees of position #${tokenId}` };
  }

  async function stakeV3(subWallet: number, tokenId: bigint, opts?: ActionOptions): Promise<ActionResult> {
    const me = ctx.address(subWallet);
    const pos = await positionOf(subWallet, tokenId);
    if (pos.staked) throw new Error('This position is already in the farm');
    if (!pos.farmPid) throw new Error('No PancakeSwap farm pays for this pool');
    if (pos.liquidity === 0n) throw new Error('This position is empty');
    const o: ActionOptions = {
      ...opts,
      intent:
        opts?.intent ??
        simpleIntent(
          `Stake v3 position #${tokenId} in the farm`,
          [
            { label: 'Position', value: `${pos.token0.symbol}-${pos.token1.symbol} ${pos.fee / 10_000}%` },
            { label: 'Farm', value: `MasterChef v3, pool ${pos.farmPid}: earns CAKE while in range` },
            { label: 'Note', value: 'MasterChef holds the position NFT until you unstake' },
          ],
          { address: me },
          [{ label: 'Stake', functionName: 'safeTransferFrom', contract: PCS.positions }],
          ['That this account farms this position'],
        ),
    };
    const hashes = await batch(subWallet, [{ address: PCS.positions, abi: positionManagerAbi, functionName: 'safeTransferFrom', args: [me, PCS.masterChefV3, tokenId] }], o);
    return { hashes, detail: `Staked position #${tokenId} in the farm` };
  }

  async function chefV3(subWallet: number, tokenId: bigint, fn: 'withdraw' | 'harvest', opts?: ActionOptions): Promise<ActionResult> {
    const me = ctx.address(subWallet);
    const pos = await positionOf(subWallet, tokenId);
    if (!pos.staked) throw new Error('This position is not in the farm');
    const title = fn === 'withdraw' ? `Unstake v3 position #${tokenId}` : `Harvest the CAKE of position #${tokenId}`;
    const o: ActionOptions = {
      ...opts,
      intent:
        opts?.intent ??
        simpleIntent(title, [{ label: 'Earned', value: `${rewardText(pos.pendingCake, 'CAKE')} (paid ${fn === 'withdraw' ? 'with the position' : 'now'})` }], { address: me }, [{ label: fn === 'withdraw' ? 'Unstake' : 'Harvest', functionName: fn, contract: PCS.masterChefV3 }], ['The CAKE paid, at the account address']),
    };
    const hashes = await batch(subWallet, [{ address: PCS.masterChefV3, abi: masterChefV3Abi, functionName: fn, args: [tokenId, me] }], o);
    return { hashes, detail: fn === 'withdraw' ? `Unstaked position #${tokenId} and got ${rewardText(pos.pendingCake, 'CAKE')}` : `Harvested ${rewardText(pos.pendingCake, 'CAKE')}` };
  }

  // ---------------- v2 farms

  async function farmOf(subWallet: number, pid: number) {
    const f = (await farmsOf(subWallet)).find((x) => x.pid === pid);
    if (!f) throw new Error('No such farm');
    return f;
  }

  async function stakeLp(subWallet: number, pid: number, amount: bigint, opts?: ActionOptions): Promise<ActionResult> {
    const me = ctx.address(subWallet);
    const f = await farmOf(subWallet, pid);
    if (amount <= 0n) throw new Error('Enter an amount above zero');
    if (amount > f.lp) throw new Error(`This account holds only ${fmt(f.lp, 18, 8)} ${f.tokenA.symbol}-${f.tokenB.symbol} LP. Add liquidity first.`);
    const o: ActionOptions = {
      ...opts,
      intent:
        opts?.intent ??
        simpleIntent(
          `Stake ${f.tokenA.symbol}-${f.tokenB.symbol} LP in the farm`,
          [
            { label: 'Stake', value: `${fmt(amount, 18, 8)} LP` },
            { label: 'Earns', value: `${f.reward.symbol} (${f.reward.name}); pending rewards are paid now` },
          ],
          { address: me },
          [approveStep(f.pair, 'Allow LP'), { label: 'Stake', functionName: 'deposit', contract: PCS.masterChefV2 }],
          ['The stake, at the account address'],
        ),
    };
    const approvals = await approvalsFor(subWallet, [{ token: f.pair, spender: PCS.masterChefV2, amount }]);
    const hashes = await batch(subWallet, [...approvals, { address: PCS.masterChefV2, abi: masterChefV2Abi, functionName: 'deposit', args: [BigInt(pid), amount] }], o, { spends: [{ token: f.pair, amount }] });
    await remember('pairs', subWallet, f.pair);
    return { hashes, detail: `Staked ${fmt(amount, 18, 8)} ${f.tokenA.symbol}-${f.tokenB.symbol} LP` };
  }

  async function unstakeLp(subWallet: number, pid: number, amount: bigint, opts?: ActionOptions): Promise<ActionResult> {
    const me = ctx.address(subWallet);
    const f = await farmOf(subWallet, pid);
    if (amount <= 0n || amount > f.staked) throw new Error(`Enter up to ${fmt(f.staked, 18, 8)} LP (what is staked)`);
    const o: ActionOptions = {
      ...opts,
      intent:
        opts?.intent ??
        simpleIntent(
          `Unstake ${f.tokenA.symbol}-${f.tokenB.symbol} LP from the farm`,
          [
            { label: 'Unstake', value: `${fmt(amount, 18, 8)} LP` },
            { label: 'Also pays', value: rewardText(f.pending, f.reward.symbol) },
          ],
          { address: me },
          [{ label: 'Unstake', functionName: 'withdraw', contract: PCS.masterChefV2 }],
          ['The withdrawal, at the account address'],
        ),
    };
    const hashes = await batch(subWallet, [{ address: PCS.masterChefV2, abi: masterChefV2Abi, functionName: 'withdraw', args: [BigInt(pid), amount] }], o);
    return { hashes, detail: `Unstaked ${fmt(amount, 18, 8)} LP and got ${rewardText(f.pending, f.reward.symbol)}` };
  }

  async function harvestLp(subWallet: number, pid: number, opts?: ActionOptions): Promise<ActionResult> {
    const me = ctx.address(subWallet);
    const f = await farmOf(subWallet, pid);
    if (f.staked === 0n) throw new Error('Nothing staked in this farm');
    const o: ActionOptions = {
      ...opts,
      intent: opts?.intent ?? simpleIntent(`Harvest ${f.reward.symbol} from the ${f.tokenA.symbol}-${f.tokenB.symbol} farm`, [{ label: 'Earned', value: rewardText(f.pending, f.reward.symbol) }], { address: me }, [{ label: 'Harvest', functionName: 'deposit', contract: PCS.masterChefV2 }], ['The reward paid, at the account address']),
    };
    const hashes = await batch(subWallet, [{ address: PCS.masterChefV2, abi: masterChefV2Abi, functionName: 'deposit', args: [BigInt(pid), 0n] }], o);
    return { hashes, detail: `Harvested ${rewardText(f.pending, f.reward.symbol)}` };
  }


  // ---------------- approvals

  async function approvals(subWallet: number): Promise<ApprovalRow[]> {
    const stored = (await ctx.store.load<Stored['approvals']>('approvals', {}))[String(subWallet)] ?? [];
    const base: [Address, Address][] = listedTokens()
      .filter((t) => t.source === 'snap' && t.address)
      .map((t) => [t.address!, PCS.v2Router]);
    const seen = new Set<string>();
    const pairs = [...stored, ...base].filter(([t, s]) => {
      const k = `${t}:${s}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    // Every allowance in one multicall (it names this account only).
    const me = ctx.address(subWallet);
    const res = pairs.length ? ((await c.multicall({ allowFailure: true, batchSize: 0, contracts: pairs.map(([token, spender]) => ({ address: token, abi: erc20Abi, functionName: 'allowance', args: [me, spender] })) } as never)) as { status: string; result?: unknown }[]) : [];
    const rows = await Promise.all(
      pairs.map(async ([token, spender], i): Promise<ApprovalRow | null> => {
        const amount = res[i]?.status === 'success' ? (res[i]!.result as bigint) : 0n;
        if (amount === 0n) return null;
        const known = (await tokens()).find((t) => t.address === token);
        const t: PcsToken = known ?? (await lpOrToken(token));
        return { token: t, spender, spenderName: spenderName(spender), amount, unlimited: amount >= maxUint256 / 2n };
      }),
    );
    return rows.filter((x): x is ApprovalRow => !!x);
  }

  /** A token address that may be a v2 LP token: named "A-B LP" then. */
  async function lpOrToken(address: Address): Promise<PcsToken> {
    const [t0, t1] = await Promise.all([read<Address>(address, v2PairAbi, 'token0').catch(() => null), read<Address>(address, v2PairAbi, 'token1').catch(() => null)]);
    if (t0 && t1) {
      const [A, B] = await Promise.all([byAddress(t0), byAddress(t1)]);
      return { id: address, symbol: `${A.symbol}-${B.symbol} LP`, name: 'PancakeSwap v2 LP token', address, decimals: 18, source: 'custom' };
    }
    return byAddress(address);
  }

  async function revoke(subWallet: number, token: TokenId | Address, spender: Address = PCS.v2Router, opts?: ActionOptions): Promise<ActionResult> {
    const me = ctx.address(subWallet);
    const address = asAddress(token) ?? (await resolve(token)).address;
    if (!address) throw new Error('Native BNB has no allowance');
    const t = (await tokens()).find((x) => x.address === address) ?? (await lpOrToken(address));
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? revokeIntent({ symbol: t.symbol, address }, spender, { address: me }) };
    const hashes = await batch(subWallet, [approveCall(address, spender, 0n)], o);
    return { hashes, detail: `Removed the ${spenderName(spender)}'s ${t.symbol} allowance` };
  }

  // ---------------- state

  async function state(subWallet: number): Promise<ProtocolState> {
    const all = await tokens();
    const [amounts, o] = await Promise.all([balancesOf(subWallet, all), overview(subWallet)]);
    const held = await Promise.all(all.map(async (token, i) => ({ token, amount: amounts[i]!, price: amounts[i]! > 0n || token.id === 'BNB' ? await testPrice(token).catch(() => null) : null })));
    return pancakeState(subWallet, ctx.address(subWallet), held.map((h) => ({ ...h, price: h.token.source === 'custom' ? null : h.price })), o, gasless(ctx, subWallet));
  }

  return {
    meta: PANCAKE_META,
    state,
    actions: {
      tokens,
      findToken,
      saveToken,
      forgetToken,
      settings,
      saveSettings,
      async poolQuote(p, signal) {
        const { from, to, slippageBps } = await prepare(p);
        signal?.throwIfAborted();
        return quoteCore(p, from, to, slippageBps);
      },
      quote,
      swap,
      maxIn,
      toUsdc,
      pair: async (i, a, b) => pairOf(i, await resolve(a), await resolve(b)),
      addLiquidity,
      removeLiquidity,
      importPool,
      overview,
      v3Pools,
      v3Quote,
      addV3,
      removeV3,
      collectV3,
      stakeV3,
      unstakeV3: (i, id, o) => chefV3(i, id, 'withdraw', o),
      harvestV3: (i, id, o) => chefV3(i, id, 'harvest', o),
      stakeLp,
      unstakeLp,
      harvestLp,
      approvals,
      revoke,
    },
  };
}

// ------------------------------------------------------------------ v3 helpers shared with the demo

export function v3AddQuoteFrom(x: { pool: Address; A: PcsToken; B: PcsToken; fee: V3Fee; amountA: bigint; rangePct: number; sqrt: number; farmPid: number; balanceA: bigint; balanceB: bigint; reserve?: bigint }): V3AddQuote {
  const reserve = x.reserve ?? 0n;
  const aIs0 = poolAddress(x.A).toLowerCase() < poolAddress(x.B).toLowerCase();
  const [d0, d1] = aIs0 ? [x.A.decimals, x.B.decimals] : [x.B.decimals, x.A.decimals];
  const [tickLower, tickUpper] = rangeAround(x.sqrt, x.fee, x.rangePct);
  const [a0, a1] = v3Pair(x.amountA, aIs0 ? 0 : 1, x.sqrt, tickLower, tickUpper);
  const amountB = aIs0 ? a1 : a0;
  const needA = x.A.address ? x.amountA : x.amountA + reserve;
  const needB = x.B.address ? amountB : amountB + reserve;
  const bound = (t: number) => displayPrice(sqrtAt(t), d0, d1, aIs0);
  const [pl, pu] = [bound(tickLower), bound(tickUpper)];
  const warnings: string[] = [];
  if (amountB === 0n) warnings.push(`The price is outside this range: only ${x.A.symbol} would go in, and it would earn nothing until the price moves into the range.`);
  if (!x.farmPid) warnings.push('No farm pays CAKE for this pool: the position earns trading fees only.');
  return {
    pool: x.pool,
    tokenA: x.A,
    tokenB: x.B,
    fee: x.fee,
    amountA: x.amountA,
    amountB,
    tickLower,
    tickUpper,
    price: displayPrice(x.sqrt, d0, d1, aIs0),
    priceLower: Math.min(pl, pu),
    priceUpper: Math.max(pl, pu),
    balanceA: x.balanceA,
    balanceB: x.balanceB,
    enough: x.balanceA >= needA && x.balanceB >= needB,
    farmPid: x.farmPid,
    reserve,
    warnings,
  };
}

export function v3AddIntent(q: V3AddQuote, slippageBps: number, wallet: { label?: string; address: Address }): SignIntent {
  const { tokenA: A, tokenB: B } = q;
  const full = q.priceUpper > 1e30 || q.priceLower < 1e-30;
  return {
    title: `Add a ${A.symbol}-${B.symbol} v3 position`,
    rows: [
      { label: 'Deposit', value: `${fmt(q.amountA, A.decimals, 6)} ${A.symbol} and up to ${fmt(q.amountB, B.decimals, 6)} ${B.symbol}` },
      { label: 'Pool', value: `${q.fee / 10_000}% fee tier` },
      { label: 'Price range', value: full ? 'Full range' : `${priceText(q.priceLower)} – ${priceText(q.priceUpper)} ${B.symbol} per ${A.symbol} (now ${priceText(q.price)})` },
      { label: 'Slippage', value: `${slippageBps / 100}%` },
      { label: 'From', value: who(wallet) },
      ...testNote([A, B]),
    ],
    private: PRIVATE,
    public: ['The position (an NFT), its range and amounts, at the account address'],
    steps: [...[A, B].filter((t) => t.address).map((t) => approveStep(t.address!, `Allow ${t.symbol}`)), { label: 'Add position', functionName: 'multicall', contract: PCS.positions }],
  };
}

export function v3RemoveIntent(pos: V3Position, percent: number, out0: bigint, out1: bigint, slippageBps: number, wallet: { label?: string; address: Address }): SignIntent {
  const sym = (t: PcsToken) => (t.address === WBNB ? 'BNB' : t.symbol);
  return {
    title: `Remove ${percent}% of v3 position #${pos.tokenId}`,
    rows: [
      { label: 'Position', value: `${pos.token0.symbol}-${pos.token1.symbol} ${pos.fee / 10_000}%` },
      { label: 'Receive about', value: `${fmt(out0, pos.token0.decimals, 6)} ${sym(pos.token0)} and ${fmt(out1, pos.token1.decimals, 6)} ${sym(pos.token1)}, plus uncollected fees` },
      ...(pos.staked ? [{ label: 'First', value: `Unstake it from the farm (pays ${rewardText(pos.pendingCake, 'CAKE')})` }] : []),
      ...(percent >= 100 ? [{ label: 'Then', value: 'Burn the empty position NFT' }] : []),
      { label: 'Slippage', value: `${slippageBps / 100}%` },
      { label: 'From', value: who(wallet) },
    ],
    private: PRIVATE,
    public: ['The withdrawal, at the account address'],
    steps: [...(pos.staked ? [{ label: 'Unstake', functionName: 'withdraw', contract: PCS.masterChefV3 }] : []), { label: 'Remove', functionName: 'multicall', contract: PCS.positions }],
  };
}
