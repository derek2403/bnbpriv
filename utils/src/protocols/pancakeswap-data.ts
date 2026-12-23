import { getAddress, parseAbi } from 'viem';

import type { Address } from '../api.ts';
import { ASSETS, CONTRACTS } from '../chain.ts';
import { pancakeRouterAbi, wethAbi } from './abis.ts';

/**
 * PancakeSwap on BNB testnet (chain 97): the contracts, the tokens a sub-wallet can trade, the farms that exist there,
 * and the pure math the live adapter and the demo share. Every address below was read on chain 97 on 22 Dec 2026
 * (code present, factory()/WETH9() pointing where the docs say). Sources: developer.pancake.xyz (v2, v3, MasterChef,
 * universal router pages) and @pancakeswap/tokens and @pancakeswap/pools (bscTestnet entries).
 */

const a = (x: string): Address => getAddress(x.toLowerCase());

export const PCS = {
  v2Router: a(CONTRACTS.pancakeRouter),
  v2Factory: a('0x6725F303b657a9451d8BA641348b6761A6CC7a17'),
  v3Factory: a('0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865'),
  /** v3 SwapRouter (exactInputSingle with a deadline in its params). */
  v3Router: a('0x1b81D678ffb9C0263b24A97847620C99d213eB14'),
  quoterV2: a('0xbC203d7f83677c7ed3F7acEc959963E7F4ECC5C2'),
  /** v3 NonfungiblePositionManager (testnet column of the v3 address table). */
  positions: a('0x427bF5b37357632377eCbEC9de3626C71A5396c1'),
  /** MasterChef v2: farms for v2 LP tokens; pays the older testnet CAKE. */
  masterChefV2: a('0xB4A466911556e39210a6bB2FaECBB59E4eB7E43d'),
  /** MasterChef v3: farms for v3 positions; pays CAKE. */
  masterChefV3: a('0x4c650FB471fe4e0f476fD3437C3411B1122c4e3B'),
  /** The CAKE pool (CakePool, "Syrup pool"): flexible CAKE staking. */
  cakePool: a('0x1088Fb24053F03802F673b84d16AE1A7023E400b'),
} as const;

export const WBNB: Address = a(ASSETS.BNB.underlying);
export const USDC: Address = a(ASSETS.USDC.underlying);

// ------------------------------------------------------------------ tokens

/** Where a token comes from: SNAP!'s own assets, PancakeSwap's testnet list, or an address the user pasted. */
export type TokenSource = 'snap' | 'pancake' | 'custom';

/** A token the PancakeSwap panel can trade. `id` is the symbol for listed tokens and the address for pasted ones. */
export interface PcsToken {
  id: string;
  symbol: string;
  name: string;
  /** Undefined for native BNB. */
  address?: Address;
  decimals: number;
  source: TokenSource;
  /** A worthless test token (every PancakeSwap testnet token, and SNAP!'s stocks). */
  testOnly?: boolean;
  /** Plain words shown with the token, e.g. which farm pays it. */
  note?: string;
}

/**
 * SNAP!'s own assets, read from ASSETS so stocks added there appear here too: USDC, native BNB, WBNB (BNB's
 * underlying), then every other asset's ERC-20.
 */
export function snapTokens(): PcsToken[] {
  const out: PcsToken[] = [];
  for (const asset of Object.values(ASSETS)) {
    if (asset.symbol === 'BNB') {
      out.push({ id: 'BNB', symbol: 'BNB', name: 'BNB', decimals: 18, source: 'snap' });
      out.push({ id: 'WBNB', symbol: 'WBNB', name: 'Wrapped BNB', address: WBNB, decimals: 18, source: 'snap' });
      continue;
    }
    out.push({ id: asset.symbol, symbol: asset.symbol, name: asset.name, address: a(asset.underlying), decimals: asset.underlyingDecimals, source: 'snap', testOnly: asset.testOnly || undefined });
  }
  // USDC first, then BNB and WBNB, then the rest in ASSETS order.
  const rank = (t: PcsToken) => (t.id === 'USDC' ? 0 : t.id === 'BNB' ? 1 : t.id === 'WBNB' ? 2 : 3);
  return out.map((t, i) => [t, i] as const).sort((x, y) => rank(x[0]) - rank(y[0]) || x[1] - y[1]).map(([t]) => t);
}

/**
 * PancakeSwap testnet tokens with real v2 liquidity against WBNB (checked on chain 97): from @pancakeswap/tokens'
 * bscTestnet list and the testnet farms. All are free test tokens with no value.
 */
export const PANCAKE_TESTNET_TOKENS: readonly PcsToken[] = [
  { id: 'CAKE', symbol: 'CAKE', name: 'PancakeSwap Token (testnet)', address: a('0x8d008B313C1d6C7fE2982F62d32Da7507cF43551'), decimals: 18, source: 'pancake', testOnly: true, note: 'The CAKE the v3 farms and the CAKE pool pay' },
  { id: 'CAKE.old', symbol: 'CAKE.old', name: 'Older testnet CAKE', address: a('0xFa60D973F7642B748046464e165A65B7323b0DEE'), decimals: 18, source: 'pancake', testOnly: true, note: 'The CAKE the v2 farms pay' },
  { id: 'BUSD', symbol: 'BUSD', name: 'Binance USD (testnet)', address: a('0x78867BbEeF44f2326bF8DDd1941a4439382EF2A7'), decimals: 18, source: 'pancake', testOnly: true },
  { id: 'USDT', symbol: 'USDT', name: 'Tether USD (testnet)', address: a('0x7ef95a0FEE0Dd31b22626fA2e10Ee6A223F8a684'), decimals: 18, source: 'pancake', testOnly: true },
  { id: 'DAI', symbol: 'DAI', name: 'Dai (testnet)', address: a('0x8a9424745056Eb399FD19a0EC26A14316684e274'), decimals: 18, source: 'pancake', testOnly: true },
  { id: 'BTCB', symbol: 'BTCB', name: 'Bitcoin BEP2 (testnet)', address: a('0x6ce8dA28E2f864420840cF74474eFf5fD80E65B8'), decimals: 18, source: 'pancake', testOnly: true },
  { id: 'ETH', symbol: 'ETH', name: 'Ethereum (testnet)', address: a('0x8BaBbB98678facC7342735486C851ABD7A0d17Ca'), decimals: 18, source: 'pancake', testOnly: true },
];

/** The listed tokens (SNAP!'s, then PancakeSwap's), without pasted ones. */
export const listedTokens = (): PcsToken[] => [...snapTokens(), ...PANCAKE_TESTNET_TOKENS];

/** The ERC-20 a token trades as on the pools (WBNB for native BNB). */
export const poolAddress = (t: PcsToken): Address => t.address ?? WBNB;

/** A pasted address as a token id (checksummed), or null when it isn't an address. */
export function asAddress(text: string): Address | null {
  const t = text.trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(t)) return null;
  return a(t);
}

// ------------------------------------------------------------------ farms

/** A MasterChef v2 farm for a v2 LP token. Testnet's live ones with a pair we can build (others have dead LP tokens). */
export interface V2Farm {
  pid: number;
  pair: Address;
  /** Token ids, as the pair's token0 and token1 sort them is not needed: these name the LP. */
  tokens: [string, string];
}
export const V2_FARMS: readonly V2Farm[] = [{ pid: 4, pair: a('0xa96818CA65B57bEc2155Ba5c81a70151f63300CD'), tokens: ['CAKE.old', 'BNB'] }];

/** A MasterChef v3 farm: positions in this pool can be staked for CAKE. */
export interface V3Farm {
  pid: number;
  pool: Address;
  tokens: [string, string];
  fee: number;
}
export const V3_FARMS: readonly V3Farm[] = [{ pid: 2, pool: a('0xe62C422c1E8083CE3b4526Ff0b16388354AB6E64'), tokens: ['CAKE', 'BNB'], fee: 2500 }];

export const V3_FEES = [100, 500, 2500, 10_000] as const;
export type V3Fee = (typeof V3_FEES)[number];
export const TICK_SPACING: Record<V3Fee, number> = { 100: 1, 500: 10, 2500: 50, 10_000: 200 };
export const MIN_TICK = -887_272;
export const MAX_TICK = 887_272;

// ------------------------------------------------------------------ ABIs

export { pancakeRouterAbi, wethAbi };

/** The v2 router functions beyond swaps: liquidity. */
export const v2RouterAbi = [
  ...pancakeRouterAbi,
  ...parseAbi([
    'function addLiquidity(address tokenA, address tokenB, uint256 amountADesired, uint256 amountBDesired, uint256 amountAMin, uint256 amountBMin, address to, uint256 deadline) returns (uint256 amountA, uint256 amountB, uint256 liquidity)',
    'function addLiquidityETH(address token, uint256 amountTokenDesired, uint256 amountTokenMin, uint256 amountETHMin, address to, uint256 deadline) payable returns (uint256 amountToken, uint256 amountETH, uint256 liquidity)',
    'function removeLiquidity(address tokenA, address tokenB, uint256 liquidity, uint256 amountAMin, uint256 amountBMin, address to, uint256 deadline) returns (uint256 amountA, uint256 amountB)',
    'function removeLiquidityETH(address token, uint256 liquidity, uint256 amountTokenMin, uint256 amountETHMin, address to, uint256 deadline) returns (uint256 amountToken, uint256 amountETH)',
  ]),
] as const;

export const v2FactoryAbi = parseAbi(['function getPair(address tokenA, address tokenB) view returns (address pair)']);

export const v2PairAbi = parseAbi([
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)',
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
]);

export const erc20MetaAbi = parseAbi(['function symbol() view returns (string)', 'function name() view returns (string)', 'function decimals() view returns (uint8)']);

export const v3FactoryAbi = parseAbi(['function getPool(address tokenA, address tokenB, uint24 fee) view returns (address pool)']);

export const v3PoolAbi = parseAbi([
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint32 feeProtocol, bool unlocked)',
  'function liquidity() view returns (uint128)',
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function fee() view returns (uint24)',
]);

export const quoterV2Abi = parseAbi([
  'function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
]);

export const v3RouterAbi = parseAbi([
  'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)',
]);

export const positionManagerAbi = parseAbi([
  'function balanceOf(address owner) view returns (uint256)',
  'function tokenOfOwnerByIndex(address owner, uint256 index) view returns (uint256)',
  'function positions(uint256 tokenId) view returns (uint96 nonce, address operator, address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)',
  'function mint((address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint256 amount0Desired, uint256 amount1Desired, uint256 amount0Min, uint256 amount1Min, address recipient, uint256 deadline) params) payable returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
  'function decreaseLiquidity((uint256 tokenId, uint128 liquidity, uint256 amount0Min, uint256 amount1Min, uint256 deadline) params) payable returns (uint256 amount0, uint256 amount1)',
  'function collect((uint256 tokenId, address recipient, uint128 amount0Max, uint128 amount1Max) params) payable returns (uint256 amount0, uint256 amount1)',
  'function burn(uint256 tokenId) payable',
  'function multicall(bytes[] data) payable returns (bytes[] results)',
  'function refundETH() payable',
  'function unwrapWETH9(uint256 amountMinimum, address recipient) payable',
  'function sweepToken(address token, uint256 amountMinimum, address recipient) payable',
  'function safeTransferFrom(address from, address to, uint256 tokenId)',
]);

export const masterChefV2Abi = parseAbi([
  'function poolInfo(uint256 pid) view returns (uint256 accCakePerShare, uint256 lastRewardBlock, uint256 allocPoint, uint256 totalBoostedShare, bool isRegular)',
  'function userInfo(uint256 pid, address user) view returns (uint256 amount, uint256 rewardDebt, uint256 boostMultiplier)',
  'function pendingCake(uint256 pid, address user) view returns (uint256)',
  'function cakePerBlock(bool isRegular) view returns (uint256)',
  'function totalRegularAllocPoint() view returns (uint256)',
  'function deposit(uint256 pid, uint256 amount)',
  'function withdraw(uint256 pid, uint256 amount)',
  'function emergencyWithdraw(uint256 pid)',
]);

export const masterChefV3Abi = parseAbi([
  'function balanceOf(address owner) view returns (uint256)',
  'function tokenOfOwnerByIndex(address owner, uint256 index) view returns (uint256)',
  'function pendingCake(uint256 tokenId) view returns (uint256)',
  'function v3PoolAddressPid(address pool) view returns (uint256)',
  'function harvest(uint256 tokenId, address to) returns (uint256 reward)',
  'function withdraw(uint256 tokenId, address to) returns (uint256 reward)',
  'function collect((uint256 tokenId, address recipient, uint128 amount0Max, uint128 amount1Max) params) returns (uint256 amount0, uint256 amount1)',
]);

export const cakePoolAbi = parseAbi([
  'function userInfo(address user) view returns (uint256 shares, uint256 lastDepositedTime, uint256 cakeAtLastUserAction, uint256 lastUserActionTime, uint256 lockStartTime, uint256 lockEndTime, uint256 userBoostedShare, bool locked, uint256 lockedAmount)',
  'function getPricePerFullShare() view returns (uint256)',
  'function withdrawFee() view returns (uint256)',
  'function withdrawFeePeriod() view returns (uint256)',
  'function MIN_DEPOSIT_AMOUNT() view returns (uint256)',
  'function deposit(uint256 amount, uint256 lockDuration)',
  'function withdrawByAmount(uint256 amount)',
  'function withdrawAll()',
]);

// ------------------------------------------------------------------ pure math (shared with the demo)

/**
 * The testnet v2 router's fee in basis points, as it computes amounts: 0.2% (20), not mainnet's 0.25%. Pinned by a test
 * fixture from one BNB testnet read of getAmountsOut and getReserves (block 150118160, USDC/WBNB); the device computes
 * quotes from reserves with it (pancakeswap.ts).
 */
export const PANCAKE_V2_FEE_BPS = 20;
const FEE_DEN = 10_000n;
const FEE_NUM = FEE_DEN - BigInt(PANCAKE_V2_FEE_BPS);

/** amountOut on one v2 hop, as the testnet router computes it: amountIn·9980·rOut / (rIn·10000 + amountIn·9980). */
export function v2Out(amountIn: bigint, reserveIn: bigint, reserveOut: bigint): bigint {
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n) return 0n;
  const inWithFee = amountIn * FEE_NUM;
  return (inWithFee * reserveOut) / (reserveIn * FEE_DEN + inWithFee);
}

/** The other side of a v2 deposit at the pool's ratio (router.quote). */
export const v2Quote = (amountA: bigint, reserveA: bigint, reserveB: bigint) => (reserveA > 0n ? (amountA * reserveB) / reserveA : 0n);

/** Integer square root (for a new pair's first LP mint). */
export function sqrtBig(n: bigint): bigint {
  if (n < 2n) return n;
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }
  return x;
}

/** LP tokens minted for a deposit (Uniswap v2 math, 1,000 locked on the first mint). */
export function lpMinted(amountA: bigint, amountB: bigint, reserveA: bigint, reserveB: bigint, totalSupply: bigint): bigint {
  if (totalSupply === 0n) {
    const root = sqrtBig(amountA * amountB);
    return root > 1000n ? root - 1000n : 0n;
  }
  const la = (amountA * totalSupply) / reserveA;
  const lb = (amountB * totalSupply) / reserveB;
  return la < lb ? la : lb;
}

/** The least acceptable amount at `slippageBps`. */
export const atLeast = (amount: bigint, slippageBps: number) => (amount * BigInt(10_000 - Math.round(slippageBps))) / 10_000n;

/** Full-range ticks for a fee tier. */
export function fullRange(fee: V3Fee): [number, number] {
  const s = TICK_SPACING[fee];
  return [Math.ceil(MIN_TICK / s) * s, Math.floor(MAX_TICK / s) * s];
}

/** The tick for a raw price (token1 units per token0 unit), rounded down to the spacing and kept in range. */
export function tickAt(rawPrice: number, fee: V3Fee, roundUp = false): number {
  const s = TICK_SPACING[fee];
  const t = Math.log(rawPrice) / Math.log(1.0001);
  const aligned = (roundUp ? Math.ceil(t / s) : Math.floor(t / s)) * s;
  const [lo, hi] = fullRange(fee);
  return Math.min(hi, Math.max(lo, aligned));
}

/** sqrt(1.0001^tick), as a float. */
export const sqrtAt = (tick: number) => Math.pow(1.0001, tick / 2);

/** sqrtPriceX96 as a float sqrt(price). */
export const sqrtFromX96 = (x96: bigint) => Number(x96) / 2 ** 96;

/** A range of ticks around the current price: `pct` = 0 is full range, otherwise ± pct percent. */
export function rangeAround(sqrtPrice: number, fee: V3Fee, pct: number): [number, number] {
  if (!pct) return fullRange(fee);
  const p = sqrtPrice * sqrtPrice;
  const lo = tickAt(p * (1 - pct / 100), fee);
  let hi = tickAt(p * (1 + pct / 100), fee, true);
  if (hi <= lo) hi = lo + TICK_SPACING[fee];
  return [lo, hi];
}

/** Token amounts a v3 position of `liquidity` holds at `sqrtPrice` (floats in raw units). */
export function v3Amounts(liquidity: number, sqrtPrice: number, tickLower: number, tickUpper: number): [number, number] {
  const sa = sqrtAt(tickLower);
  const sb = sqrtAt(tickUpper);
  if (sqrtPrice <= sa) return [(liquidity * (sb - sa)) / (sa * sb), 0];
  if (sqrtPrice >= sb) return [0, liquidity * (sb - sa)];
  return [(liquidity * (sb - sqrtPrice)) / (sqrtPrice * sb), liquidity * (sqrtPrice - sa)];
}

/**
 * The amounts of a new v3 position given one side: `side` 0 means amount is token0's. Returns [amount0, amount1] in raw
 * units (one side may be 0 when the range is entirely above or below the price).
 */
export function v3Pair(amount: bigint, side: 0 | 1, sqrtPrice: number, tickLower: number, tickUpper: number): [bigint, bigint] {
  const sa = sqrtAt(tickLower);
  const sb = sqrtAt(tickUpper);
  const x = Number(amount);
  if (sqrtPrice <= sa) return side === 0 ? [amount, 0n] : [0n, 0n];
  if (sqrtPrice >= sb) return side === 1 ? [0n, amount] : [0n, 0n];
  if (side === 0) {
    const L = (x * sqrtPrice * sb) / (sb - sqrtPrice);
    return [amount, BigInt(Math.floor(L * (sqrtPrice - sa)))];
  }
  const L = x / (sqrtPrice - sa);
  return [BigInt(Math.floor((L * (sb - sqrtPrice)) / (sqrtPrice * sb))), amount];
}

/** v3 liquidity (float) a deposit of [amount0, amount1] gives. */
export function v3Liquidity(amount0: bigint, amount1: bigint, sqrtPrice: number, tickLower: number, tickUpper: number): number {
  const sa = sqrtAt(tickLower);
  const sb = sqrtAt(tickUpper);
  const x = Number(amount0);
  const y = Number(amount1);
  if (sqrtPrice <= sa) return (x * sa * sb) / (sb - sa);
  if (sqrtPrice >= sb) return y / (sb - sa);
  return Math.min((x * sqrtPrice * sb) / (sb - sqrtPrice), y / (sqrtPrice - sa));
}

/** "1 A = p B" from a raw v3 price (token1 per token0) for display, oriented A → B. */
export function displayPrice(sqrtPrice: number, dec0: number, dec1: number, aIsToken0: boolean): number {
  const p = sqrtPrice * sqrtPrice * 10 ** (dec0 - dec1);
  return aIsToken0 ? p : 1 / p;
}

/** A price as text: more decimals for small numbers. */
export function priceText(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '–';
  if (n >= 1e9) return n.toExponential(3);
  return n.toLocaleString('en-US', { maximumFractionDigits: n >= 100 ? 2 : n >= 1 ? 4 : n >= 0.0001 ? 8 : 12 });
}
