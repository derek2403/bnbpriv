import { BaseError, erc20Abi, getAddress, isAddress, maxUint256, multicall3Abi, type Abi, type PublicClient } from 'viem';

import type { ActionOptions, Address, Hex, PlannedSignature, SignIntent } from '../api.ts';
import { MULTICALL3 } from '../live/quickList.ts';
import { approveStep, fmt, passThrough, plainError, sendAll, spendsOf } from './shared.ts';
import type { ActionResult, ProtocolAdapter, ProtocolContext, ProtocolMeta, ProtocolPosition, ProtocolState, SubWalletCall, TokenAmount } from './types.ts';
import {
  ACTION,
  comptrollerAbi,
  faucetTokenAbi,
  gatewayAbi,
  governorAbi,
  hubAbi,
  leverageAbi,
  ilComptrollerAbi,
  marketsOf,
  poolLensAbi,
  primeAbi,
  psmAbi,
  rewardsDistributorAbi,
  vaiControllerAbi,
  vaiVaultAbi,
  vBnbAbi,
  VENUS_API,
  VENUS_COLLATERAL_GATEWAY,
  VENUS_COMPTROLLER,
  VENUS_GOVERNOR,
  VENUS_LENS,
  VENUS_LEVERAGE,
  VENUS_MARKET_LIST,
  VENUS_MARKETS,
  VENUS_ORACLE,
  VENUS_POOL_IDS,
  VENUS_POOL_LENS,
  VENUS_POOLS,
  VENUS_PRIME,
  VENUS_PSM,
  VENUS_VAI,
  VENUS_VAI_CONTROLLER,
  VENUS_VAI_VAULT,
  VENUS_XVS,
  VENUS_XVS_VAULT,
  venusLensAbi,
  venusOracleAbi,
  vTokenAbi,
  wethAbi,
  WBNB,
  xvsVaultAbi,
  type VenusMarketInfo,
  type VenusPoolId,
  type VenusPoolInfo,
} from './venus-data.ts';

export * from './venus-data.ts';

/**
 * Venus on BNB testnet, the whole user surface that works on chain 97, from one sub-wallet:
 *
 * - Lending in the core pool and three isolated pools (DeFi, GameFi, Liquid Staked BNB): supply (also BNB, and WBNB
 *   wrapped from BNB), withdraw, collateral on/off, borrow, repay, supply or repay on behalf of another address.
 * - Core pool E-mode groups (enterPool), with the health factor before and after.
 * - Rewards: XVS from the core pool (claimVenus) and each isolated pool's reward distributors (claimRewardToken).
 * - VAI: mint (Venus allows it only for Prime holders), repay, and the Peg Stability Module (test USDT to VAI and back).
 * - Vaults: the XVS Vault's pools (stake, request withdrawal, withdraw after the lock, claim XVS), the VAI Vault, vote
 *   delegation, Prime (start the countdown, claim the token, claim its interest), and voting on active proposals.
 * - Boost: a leveraged position in one asset in one transaction (a flash loan supplies and borrows the same asset),
 *   and its exit; the Liquidity Hub (test USDT into Hub shares supplied as core collateral, and back) in one call.
 * - Liquidation prices for each position, and interest earned or paid since SNAP! started tracking it.
 *
 * Testnet quirks: Venus's test tokens come from public faucets (worthless, can't go back through the relay), the oracle
 * prices test USDT at $0.50, and some markets are supply-only or closed for borrowing (read live).
 *
 * Health factor = sum(collateral x price x liquidation threshold) / sum(debt x price), VAI debt included at $1.
 * Venus liquidates below 1; SNAP! refuses any borrow, withdrawal, collateral or E-mode change, or VAI mint that would
 * leave it under 1.1.
 */

// ------------------------------------------------------------------ meta

/** Health under which SNAP! refuses to borrow, withdraw, turn collateral off, switch E-mode or mint VAI. */
export const MIN_HEALTH = 1.1;
/** Health under which the panel warns. */
export const WARN_HEALTH = 1.2;
/**
 * BNB kept back for gas when supplying or wrapping BNB (about one borrow and one repay), only by an account that pays
 * its own network fees in BNB. VenusAccount.gasReserve carries what applies (0 when SNAP! pays its fees).
 */
export const GAS_RESERVE = 200_000_000_000_000n; // 0.0002 BNB

export const VENUS_META: ProtocolMeta = {
  id: 'venus',
  name: 'Venus',
  category: 'lending',
  tab: 'Lend',
  network: 'BNB testnet',
  summary: 'Lend, borrow, earn XVS and mint VAI on Venus from this account',
  notes: [
    "Venus on testnet uses its own test tokens (USDC, USDT, stocks, BNB tokens), minted free from public faucets. They are worthless and can't go back through the relay.",
    'Testnet prices are odd: Venus prices its test USDT at $0.50, and some markets are supply-only or closed for borrowing.',
    'Each action is one transaction: SNAP! pays its network fee and the account pays it back in USDC (or WBNB), so it needs no BNB.',
    `SNAP! refuses a borrow, withdrawal, collateral or E-mode change that would leave the health factor under ${MIN_HEALTH}. Below 1, Venus liquidates part of the position, and nobody watches it while the app is closed.`,
  ],
  mainNotes: [
    'Venus on testnet uses its own test tokens (USDC, USDT, stocks, BNB tokens), minted free from public faucets. They are worthless.',
    'Testnet prices are odd: Venus prices its test USDT at $0.50, and some markets are supply-only or closed for borrowing.',
    'Each action is a public transaction from your main address: its network fee is paid in BNB (your gas account sends that BNB when Cover network fees automatically is on).',
    `SNAP! refuses a borrow, withdrawal, collateral or E-mode change that would leave the health factor under ${MIN_HEALTH}. Below 1, Venus liquidates part of the position, and nobody watches it while the app is closed.`,
  ],
  contracts: [
    { address: VENUS_COMPTROLLER, name: 'Venus Comptroller (core pool)', abi: comptrollerAbi },
    ...(['defi', 'gamefi', 'lsbnb'] as const).map((p) => ({ address: VENUS_POOLS[p].comptroller, name: `Venus Comptroller (${VENUS_POOLS[p].name} pool)`, abi: ilComptrollerAbi })),
    ...VENUS_MARKET_LIST.map((x) => ({ address: x.vToken, name: `Venus v${x.symbol}${x.pool === 'core' ? '' : ` (${VENUS_POOLS[x.pool].name} pool)`}`, abi: x.underlying ? vTokenAbi : vBnbAbi })),
    ...VENUS_MARKET_LIST.filter((x) => x.faucet).map((x) => ({ address: x.underlying!, name: `${x.symbol} (Venus test token)`, abi: faucetTokenAbi })),
    { address: WBNB, name: 'WBNB', abi: wethAbi },
    { address: VENUS_VAI_CONTROLLER, name: 'Venus VAI Controller', abi: vaiControllerAbi },
    { address: VENUS_VAI, name: 'VAI (Venus test stablecoin)', abi: erc20Abi },
    { address: VENUS_PSM, name: 'Venus Peg Stability Module (USDT)', abi: psmAbi },
    { address: VENUS_XVS, name: 'XVS (Venus test token)', abi: erc20Abi },
    { address: VENUS_XVS_VAULT, name: 'Venus XVS Vault', abi: xvsVaultAbi },
    { address: VENUS_VAI_VAULT, name: 'Venus VAI Vault', abi: vaiVaultAbi },
    { address: VENUS_PRIME, name: 'Venus Prime', abi: primeAbi },
    { address: VENUS_GOVERNOR, name: 'Venus Governor', abi: governorAbi },
    { address: VENUS_LEVERAGE, name: 'Venus leverage manager (Boost)', abi: leverageAbi },
    { address: VENUS_COLLATERAL_GATEWAY, name: 'Venus Collateral Gateway (Liquidity Hub)', abi: gatewayAbi },
  ],
};

// ------------------------------------------------------------------ account math (pure, shared with the demo)

/** A market id: 'USDC' in the core pool, 'defi:USDT' in an isolated pool. */
export type VenusAsset = string;

/** Core pool values, before an E-mode group overrides them. */
export interface VenusFactors {
  collateralFactor: number;
  liquidationThreshold: number;
  /** Venus allows borrowing it (isBorrowAllowed). */
  borrowAllowed: boolean;
}

/** Market-wide data for one market (names no user). */
export interface VenusMarketData {
  id: string;
  /** Oracle price in USD per whole token. */
  priceUsd: number;
  /** In effect for this account (after its E-mode group). */
  collateralFactor: number;
  liquidationThreshold: number;
  /** Percent a year, compounded daily as Venus's app shows it. */
  supplyApy: number;
  borrowApy: number;
  /** Venus allows borrowing it now for this account (caps, pauses, E-mode, cash). */
  canBorrow: boolean;
  /** Supply open (not paused, under the supply cap). */
  canSupply: boolean;
  /** Borrowing open apart from E-mode: not paused, cap above zero. */
  borrowOpen: boolean;
  /** Underlying the market holds now: the most anyone can borrow or withdraw. */
  cash: bigint;
  /**
   * Withdrawals can't be paid now: the market's cash is below its reserves (some testnet markets are lent out past
   * their cash). SNAP! won't supply to it, since the supply couldn't come back out.
   */
  illiquid?: boolean;
  /** Room under the supply cap, in the underlying's units; null without a cap. */
  supplyCapLeft: bigint | null;
  borrowCapLeft: bigint | null;
  /** The core pool earns XVS on this market. */
  xvsRewards: boolean;
  base: VenusFactors;
}

/** A market as anyone sees it (VenusActions.markets): no account's balances in it. */
export type VenusPublicMarket = VenusMarketInfo & VenusMarketData;

/** One market as one sub-wallet sees it. */
export interface VenusMarket extends VenusMarketInfo, VenusMarketData {
  /** In the wallet (for BNB: the sub-wallet's BNB, which also pays gas). */
  wallet: bigint;
  /** Supplied, in the underlying's units (interest included). */
  supplied: bigint;
  /** vTokens held (for "withdraw all"). */
  vTokens: bigint;
  /** Owed, in the underlying's units (interest included). */
  borrowed: bigint;
  /** Allowance the vToken has on the underlying. */
  allowance: bigint;
  /** Entered as collateral. */
  collateral: boolean;
}

/** A core pool E-mode group (Venus calls them pools inside the core pool): its own factors for a few markets. */
export interface VenusEModeGroup {
  id: number;
  label: string;
  active: boolean;
  /** Markets outside the group keep their core values (otherwise they count for nothing). */
  fallback: boolean;
  /** By vToken (lower case): the group's factors. */
  markets: Record<string, VenusFactors>;
}

export interface VenusAccount {
  address: Address;
  pool: VenusPoolId;
  markets: VenusMarket[];
  /** Native BNB in the wallet. */
  gas: bigint;
  /** BNB to keep back for network fees (0 when SNAP! pays this account's fees; undefined: GAS_RESERVE). */
  gasReserve?: bigint;
  suppliedUsd: number;
  /** Debt, VAI included. */
  borrowedUsd: number;
  /** What Venus lets the account borrow in total: collateral x collateral factor. */
  borrowLimitUsd: number;
  /** Collateral x liquidation threshold: liquidation when debt goes above it. */
  liquidationUsd: number;
  /** Infinity without debt. */
  health: number;
  /** Venus's own shortfall (getAccountLiquidity), in USD; above 0 means the position can be liquidated now. */
  shortfallUsd: number;
  /** VAI owed (core pool only), interest included, 18 decimals. */
  vaiDebt: bigint;
  /** The E-mode group the account is in (core pool only), 0 for none. */
  eMode: number;
  /** The core pool's E-mode groups (empty elsewhere). */
  eModeGroups: VenusEModeGroup[];
  at: number;
}

const usdOf = (amount: bigint, decimals: number, price: number) => (Number(amount) / 10 ** decimals) * price;
/** Units of a token for `usd`, rounded down. */
const unitsOf = (usd: number, decimals: number, price: number): bigint => (usd > 0 && price > 0 && Number.isFinite(usd) ? BigInt(Math.floor((usd / price) * 10 ** decimals)) : 0n);
const VAI_USD = (debt: bigint) => Number(debt) / 1e18;

/** Totals and health from per-market numbers. */
export function summarize(
  address: Address,
  markets: VenusMarket[],
  gas: bigint,
  shortfallUsd = 0,
  at = Date.now(),
  extra: { pool?: VenusPoolId; vaiDebt?: bigint; eMode?: number; eModeGroups?: VenusEModeGroup[]; gasReserve?: bigint } = {},
): VenusAccount {
  let suppliedUsd = 0;
  let borrowedUsd = VAI_USD(extra.vaiDebt ?? 0n);
  let borrowLimitUsd = 0;
  let liquidationUsd = 0;
  for (const m of markets) {
    const s = usdOf(m.supplied, m.decimals, m.priceUsd);
    suppliedUsd += s;
    borrowedUsd += usdOf(m.borrowed, m.decimals, m.priceUsd);
    if (m.collateral) {
      borrowLimitUsd += s * m.collateralFactor;
      liquidationUsd += s * m.liquidationThreshold;
    }
  }
  const health = borrowedUsd > 0 ? liquidationUsd / borrowedUsd : Infinity;
  return {
    address,
    pool: extra.pool ?? markets[0]?.pool ?? 'core',
    markets,
    gas,
    ...(extra.gasReserve !== undefined ? { gasReserve: extra.gasReserve } : {}),
    suppliedUsd,
    borrowedUsd,
    borrowLimitUsd,
    liquidationUsd,
    health,
    shortfallUsd,
    vaiDebt: extra.vaiDebt ?? 0n,
    eMode: extra.eMode ?? 0,
    eModeGroups: extra.eModeGroups ?? [],
    at,
  };
}

const extraOf = (a: VenusAccount) => ({ pool: a.pool, vaiDebt: a.vaiDebt, eMode: a.eMode, eModeGroups: a.eModeGroups, gasReserve: a.gasReserve });
/** The BNB this account keeps back for network fees: 0 when SNAP! pays them. */
export const reserveOf = (a: Pick<VenusAccount, 'gasReserve'>) => a.gasReserve ?? GAS_RESERVE;

/** A market's factors and borrowability under an E-mode group (0 = none), as Venus's getLiquidationParams does it. */
export function inGroup(m: VenusMarketData & { vToken: Address }, group: VenusEModeGroup | undefined): Pick<VenusMarketData, 'collateralFactor' | 'liquidationThreshold' | 'canBorrow'> {
  if (!group || !group.active) return { collateralFactor: m.base.collateralFactor, liquidationThreshold: m.base.liquidationThreshold, canBorrow: m.borrowOpen && m.base.borrowAllowed };
  const g = group.markets[m.vToken.toLowerCase()];
  const f = g ?? (group.fallback ? m.base : { collateralFactor: 0, liquidationThreshold: 0, borrowAllowed: false });
  // Borrowing in a group needs the group's own permission: a market outside it can't be borrowed even with fallback.
  return { collateralFactor: f.collateralFactor, liquidationThreshold: f.liquidationThreshold, canBorrow: m.borrowOpen && !!g?.borrowAllowed };
}

export type VenusChange =
  | { kind: 'supply' | 'withdraw' | 'borrow' | 'repay'; asset: VenusAsset; amount: bigint }
  | { kind: 'collateral'; asset: VenusAsset; enabled: boolean }
  | { kind: 'emode'; group: number }
  | { kind: 'vai-mint'; amount: bigint }
  | { kind: 'vai-repay'; amount: bigint };

/** The account as it would be after `change` (no interest, no fees). */
export function applyChange(a: VenusAccount, change: VenusChange): VenusAccount {
  if (change.kind === 'emode') {
    const group = a.eModeGroups.find((g) => g.id === change.group);
    const markets = a.markets.map((m) => ({ ...m, ...inGroup(m, change.group === 0 ? undefined : group) }));
    return summarize(a.address, markets, a.gas, 0, a.at, { ...extraOf(a), eMode: change.group });
  }
  if (change.kind === 'vai-mint' || change.kind === 'vai-repay') {
    const vaiDebt = change.kind === 'vai-mint' ? a.vaiDebt + change.amount : a.vaiDebt > change.amount ? a.vaiDebt - change.amount : 0n;
    return summarize(a.address, a.markets, a.gas, 0, a.at, { ...extraOf(a), vaiDebt });
  }
  const asset = change.asset;
  const markets = a.markets.map((m) => {
    if (m.id !== asset) return m;
    const n = { ...m };
    switch (change.kind) {
      case 'supply':
        n.supplied += change.amount;
        break;
      case 'withdraw':
        n.supplied = n.supplied > change.amount ? n.supplied - change.amount : 0n;
        break;
      case 'borrow':
        n.borrowed += change.amount;
        break;
      case 'repay':
        n.borrowed = n.borrowed > change.amount ? n.borrowed - change.amount : 0n;
        break;
      case 'collateral':
        n.collateral = change.enabled;
        break;
    }
    return n;
  });
  return summarize(a.address, markets, a.gas, 0, a.at, extraOf(a));
}

export interface VenusPreview {
  after: VenusAccount;
  /** Null when the change is allowed; else why SNAP! refuses it, in plain words. */
  refusal: string | null;
  /** A warning to show even when allowed. */
  warning: string | null;
}

export const healthText = (h: number) => (Number.isFinite(h) ? h.toFixed(2) : 'No debt');

/** What the account can put in for a supply: its tokens, plus BNB it can wrap (keeping any fee reserve) for WBNB markets. */
export const supplyRoom = (a: VenusAccount, m: VenusMarket) => m.wallet + (m.wrapped && a.gas > reserveOf(a) ? a.gas - reserveOf(a) : 0n);

/** VAI-specific facts preview() needs for a VAI mint (from vai()). */
export interface VaiLimits {
  mintable: bigint;
  primeOnly: boolean;
  isPrime: boolean;
  wallet: bigint;
}

/**
 * What a change would do and whether SNAP! allows it: health stays at or above MIN_HEALTH, within Venus's own
 * limits (borrow limit, caps, cash, pauses, E-mode rules).
 */
export function preview(a: VenusAccount, change: VenusChange, vai?: VaiLimits): VenusPreview {
  if (change.kind === 'emode') return previewEMode(a, change.group);
  if (change.kind === 'vai-mint' || change.kind === 'vai-repay') return previewVai(a, change, vai);
  const asset = change.asset;
  const m = a.markets.find((x) => x.id === asset);
  if (!m) return { after: a, refusal: 'Unknown market', warning: null };
  if (change.kind !== 'collateral' && change.amount <= 0n) return { after: a, refusal: 'Enter an amount above zero', warning: null };
  const after = applyChange(a, change);
  let refusal: string | null = null;
  switch (change.kind) {
    case 'supply': {
      const room = supplyRoom(a, m);
      if (m.illiquid) refusal = `Venus's ${m.symbol} market here can't pay out withdrawals right now (lent out past its cash on testnet), so SNAP! won't supply to it`;
      else if (!m.canSupply) refusal = `Venus isn't taking ${m.symbol} supply right now (paused or at its cap)`;
      else if (m.supplyCapLeft !== null && change.amount > m.supplyCapLeft) refusal = `Venus's supply cap leaves room for only ${fmt(m.supplyCapLeft, m.decimals)} ${m.symbol}`;
      else if (!m.underlying && reserveOf(a) > 0n && m.wallet - change.amount < reserveOf(a)) refusal = m.wallet <= reserveOf(a) ? `Keep at least ${fmt(reserveOf(a), 18)} BNB for network fees` : `Keep at least ${fmt(reserveOf(a), 18)} BNB for network fees: you can supply up to ${fmt(m.wallet - reserveOf(a), 18)} BNB`;
      else if (change.amount > room) refusal = m.wrapped ? `This account has only ${fmt(room, m.decimals)} ${m.symbol} and BNB to wrap${reserveOf(a) > 0n ? ' (keeping some for network fees)' : ''}` : `This account has only ${fmt(m.wallet, m.decimals)} ${m.symbol}`;
      break;
    }
    case 'withdraw':
      if (change.amount > m.supplied) refusal = `Only ${fmt(m.supplied, m.decimals)} ${m.symbol} is supplied`;
      else if (change.amount > m.cash) refusal = `Venus has only ${fmt(m.cash, m.decimals)} ${m.symbol} on hand to pay out right now`;
      break;
    case 'borrow':
      if (!m.canBorrow) refusal = a.eMode && m.borrowOpen ? `${m.symbol} can't be borrowed in this E-mode group: leave E-mode first` : `Venus doesn't allow borrowing ${m.symbol} right now`;
      else if (a.liquidationUsd <= 0) refusal = 'Supply something and turn it on as collateral first';
      else if (change.amount > m.cash) refusal = `Venus has only ${fmt(m.cash, m.decimals)} ${m.symbol} to lend right now`;
      else if (m.borrowCapLeft !== null && change.amount > m.borrowCapLeft) refusal = `Venus's borrow cap leaves room for only ${fmt(m.borrowCapLeft, m.decimals)} ${m.symbol}`;
      else if (after.borrowedUsd > a.borrowLimitUsd) refusal = `Over Venus's borrow limit of $${a.borrowLimitUsd.toFixed(2)}`;
      break;
    case 'repay':
      if (change.amount > m.wallet) refusal = `This account has only ${fmt(m.wallet, m.decimals)} ${m.symbol}`;
      break;
    case 'collateral':
      if (!change.enabled && after.borrowedUsd > after.borrowLimitUsd) refusal = 'Your borrow needs this collateral: repay first';
      break;
  }
  const risky = change.kind === 'borrow' || change.kind === 'withdraw' || (change.kind === 'collateral' && !change.enabled);
  if (!refusal && risky && after.borrowedUsd > 0 && after.health < MIN_HEALTH) {
    refusal = `That would leave the health factor at ${healthText(after.health)}. SNAP! keeps it at ${MIN_HEALTH} or more (liquidation at 1).`;
    if (change.kind === 'borrow') refusal += ` You can borrow up to ${fmt(maxBorrow(a, m.id), m.decimals)} ${m.symbol}.`;
    if (change.kind === 'withdraw') refusal += ` You can withdraw up to ${fmt(maxWithdraw(a, m.id), m.decimals)} ${m.symbol}.`;
  }
  return { after, refusal, warning: warningOf(refusal, after) };
}

const warningOf = (refusal: string | null, after: VenusAccount) =>
  !refusal && after.borrowedUsd > 0 && after.health < WARN_HEALTH ? `Health would be ${healthText(after.health)}: a small price move could get this position liquidated.` : null;

function previewEMode(a: VenusAccount, group: number): VenusPreview {
  const after = applyChange(a, { kind: 'emode', group });
  const g = a.eModeGroups.find((x) => x.id === group);
  let refusal: string | null = null;
  if (a.pool !== 'core') refusal = 'E-mode is only in the core pool';
  else if (group === a.eMode) refusal = group === 0 ? 'Already out of E-mode' : `Already in ${g?.label ?? 'this'} E-mode`;
  else if (group !== 0 && !g) refusal = 'Unknown E-mode group';
  else if (group !== 0 && !g!.active) refusal = `Venus has turned the ${g!.label} group off`;
  else if (group !== 0 && a.vaiDebt > 0n) refusal = 'Repay your VAI first: Venus allows E-mode only without VAI debt';
  else {
    const stuck = a.markets.filter((m) => m.borrowed > 0n && !(group === 0 ? m.base.borrowAllowed : !!g!.markets[m.vToken.toLowerCase()]?.borrowAllowed));
    if (stuck.length) refusal = `Repay your ${stuck.map((m) => m.symbol).join(' and ')} first: ${group === 0 ? 'the core pool' : `the ${g!.label} group`} doesn't allow borrowing it`;
    else if (after.borrowedUsd > after.borrowLimitUsd + 1e-9) refusal = `Your debt would be over the new borrow limit of $${after.borrowLimitUsd.toFixed(2)}: repay first`;
    else if (after.borrowedUsd > 0 && after.health < MIN_HEALTH) refusal = `That would leave the health factor at ${healthText(after.health)}. SNAP! keeps it at ${MIN_HEALTH} or more.`;
  }
  return { after, refusal, warning: warningOf(refusal, after) };
}

function previewVai(a: VenusAccount, change: { kind: 'vai-mint' | 'vai-repay'; amount: bigint }, vai?: VaiLimits): VenusPreview {
  const after = applyChange(a, change);
  let refusal: string | null = null;
  if (change.amount <= 0n) refusal = 'Enter an amount above zero';
  else if (a.pool !== 'core') refusal = 'VAI is minted against the core pool only';
  else if (change.kind === 'vai-mint') {
    if (a.eMode !== 0) refusal = 'Leave E-mode first: Venus mints VAI only outside E-mode';
    else if (vai?.primeOnly && !vai.isPrime) refusal = 'Venus mints VAI only for Prime holders (stake 1,000 XVS in the XVS Vault, then claim Prime)';
    else if (vai && change.amount > vai.mintable) refusal = `Venus lets this account mint up to ${fmt(vai.mintable, 18)} VAI`;
    else if (after.health < MIN_HEALTH) refusal = `That would leave the health factor at ${healthText(after.health)}. SNAP! keeps it at ${MIN_HEALTH} or more.`;
  } else {
    if (a.vaiDebt === 0n) refusal = 'No VAI to repay';
    else if (vai && change.amount > vai.wallet) refusal = `This account has only ${fmt(vai.wallet, 18)} VAI`;
  }
  return { after, refusal, warning: warningOf(refusal, after) };
}

/** The most SNAP! lets the account borrow of `asset`: health stays >= MIN_HEALTH, within Venus's limit, cash and cap (0.5% margin for interest). */
export function maxBorrow(a: VenusAccount, asset: VenusAsset): bigint {
  const m = a.markets.find((x) => x.id === asset);
  if (!m || !m.canBorrow) return 0n;
  const room = Math.min(a.liquidationUsd / MIN_HEALTH - a.borrowedUsd, a.borrowLimitUsd - a.borrowedUsd) * 0.995;
  let units = unitsOf(room, m.decimals, m.priceUsd);
  if (units > m.cash) units = m.cash;
  if (m.borrowCapLeft !== null && units > m.borrowCapLeft) units = m.borrowCapLeft;
  return units;
}

/** The most SNAP! lets the account withdraw of `asset` (all of it when it isn't collateral or there's no debt). */
export function maxWithdraw(a: VenusAccount, asset: VenusAsset): bigint {
  const m = a.markets.find((x) => x.id === asset);
  if (!m) return 0n;
  let units = m.supplied;
  if (m.collateral && a.borrowedUsd > 0) {
    const byHealth = m.liquidationThreshold > 0 ? (a.liquidationUsd - MIN_HEALTH * a.borrowedUsd) / m.liquidationThreshold : Infinity;
    const byLimit = m.collateralFactor > 0 ? (a.borrowLimitUsd - a.borrowedUsd) / m.collateralFactor : Infinity;
    const bound = Math.min(byHealth, byLimit);
    if (Number.isFinite(bound)) {
      const u = unitsOf(bound * 0.995, m.decimals, m.priceUsd);
      if (u < units) units = u;
    }
  }
  return units > m.cash ? m.cash : units;
}

/** The most VAI SNAP! lets the account mint: Venus's mintable, and health stays >= MIN_HEALTH. */
export function maxVaiMint(a: VenusAccount, vai: VaiLimits): bigint {
  if (a.pool !== 'core' || a.eMode !== 0 || (vai.primeOnly && !vai.isPrime)) return 0n;
  const byHealth = unitsOf((a.liquidationUsd / MIN_HEALTH - a.borrowedUsd) * 0.995, 18, 1);
  return byHealth < vai.mintable ? byHealth : vai.mintable;
}

/** 0 (safe) to 1 (liquidation). */
export const riskOf = (health: number) => (Number.isFinite(health) ? Math.max(0, Math.min(1, 1 / health)) : 0);

/** The price of one market at which the account would reach health 1, all other prices unchanged. */
export interface VenusLiquidationPrice {
  id: string;
  symbol: string;
  priceUsd: number;
  /** Null when no price of this asset alone can liquidate the position. */
  liquidationPriceUsd: number | null;
  /** Percent move from today's price to it (negative: a fall). */
  movePct: number | null;
  /** 'collateral': liquidation if it falls; 'debt': if it rises. */
  side: 'collateral' | 'debt';
}

/**
 * For each collateral and each debt: the price that liquidates. Solves
 * collateral x price x LT + rest of liquidation value = debt x price + rest of debt for the price.
 */
export function liquidationPrices(a: VenusAccount): VenusLiquidationPrice[] {
  if (a.borrowedUsd <= 0) return [];
  const out: VenusLiquidationPrice[] = [];
  for (const m of a.markets) {
    const coll = m.collateral ? Number(m.supplied) / 10 ** m.decimals : 0;
    const debt = Number(m.borrowed) / 10 ** m.decimals;
    if (coll * m.liquidationThreshold <= 0 && debt <= 0) continue;
    const restLiq = a.liquidationUsd - coll * m.priceUsd * m.liquidationThreshold;
    const restDebt = a.borrowedUsd - debt * m.priceUsd;
    const slope = coll * m.liquidationThreshold - debt;
    const p = slope !== 0 ? (restDebt - restLiq) / slope : NaN;
    const side = slope > 0 ? 'collateral' : 'debt';
    const valid = Number.isFinite(p) && p > 0;
    out.push({ id: m.id, symbol: m.symbol, priceUsd: m.priceUsd, liquidationPriceUsd: valid ? p : null, movePct: valid && m.priceUsd > 0 ? ((p - m.priceUsd) / m.priceUsd) * 100 : null, side });
  }
  return out;
}

/** A sensible faucet amount: 100 units of a stablecoin, else about $100 worth rounded to a plain number. */
export function faucetAmount(m: Pick<VenusMarketInfo, 'decimals' | 'kind'> & { priceUsd: number }): bigint {
  const one = 10n ** BigInt(m.decimals);
  if (m.kind === 'stable' || !(m.priceUsd > 0)) return 100n * one;
  const units = 100 / m.priceUsd;
  const mag = 10 ** Math.floor(Math.log10(units));
  const nice = Math.max(1, Math.round(units / mag)) * mag;
  return BigInt(Math.round(nice * 1e6)) * one / 1_000_000n;
}

/** The panel's state from an account. */
export function venusState(subWallet: number, a: VenusAccount): ProtocolState {
  const balances: TokenAmount[] = a.markets
    .filter((m) => m.wallet > 0n || !m.underlying || m.id === 'USDC' || m.id === 'USDT')
    .map((m) => ({ symbol: m.symbol, token: m.underlying, decimals: m.decimals, amount: m.wallet, usd: usdOf(m.wallet, m.decimals, m.priceUsd), testOnly: !!m.faucet }));
  const positions: ProtocolPosition[] = [];
  const pool = a.pool === 'core' ? '' : ` (${VENUS_POOLS[a.pool].name})`;
  for (const m of a.markets) {
    if (m.supplied > 0n)
      positions.push({
        id: `supply-${m.id}`,
        label: `${m.symbol} supplied${pool}`,
        kind: 'lending',
        rows: [
          { label: 'Supplied', value: `${fmt(m.supplied, m.decimals)} ${m.symbol}` },
          { label: 'Earning', value: `${m.supplyApy.toFixed(2)}% APY` },
          { label: 'Collateral', value: m.collateral ? `On (${Math.round(m.collateralFactor * 100)}% borrowable)` : 'Off' },
        ],
        valueUsd: usdOf(m.supplied, m.decimals, m.priceUsd),
      });
    if (m.borrowed > 0n)
      positions.push({
        id: `borrow-${m.id}`,
        label: `${m.symbol} borrowed${pool}`,
        kind: 'borrow',
        rows: [
          { label: 'Owed', value: `${fmt(m.borrowed, m.decimals)} ${m.symbol}` },
          { label: 'Paying', value: `${m.borrowApy.toFixed(2)}% APY` },
          { label: 'Health', value: healthText(a.health) },
        ],
        valueUsd: -usdOf(m.borrowed, m.decimals, m.priceUsd),
        risk: riskOf(a.health),
        note: 'Liquidated in part if health falls below 1',
      });
  }
  if (a.vaiDebt > 0n)
    positions.push({
      id: 'vai-debt',
      label: 'VAI minted',
      kind: 'borrow',
      rows: [
        { label: 'Owed', value: `${fmt(a.vaiDebt, 18)} VAI` },
        { label: 'Health', value: healthText(a.health) },
      ],
      valueUsd: -VAI_USD(a.vaiDebt),
      risk: riskOf(a.health),
      note: 'Counts as debt against your core pool collateral',
    });
  return { subWallet, address: a.address, balances, positions, alerts: alertsOf(a), at: a.at };
}

export function alertsOf(a: VenusAccount): string[] {
  const alerts: string[] = [];
  if (a.shortfallUsd > 0) alerts.push(`Venus can liquidate this position now (short by $${a.shortfallUsd.toFixed(2)}): repay or add collateral`);
  else if (a.borrowedUsd > 0 && a.health < WARN_HEALTH) alerts.push(`Health ${healthText(a.health)}: repay or add collateral`);
  if (reserveOf(a) > 0n && a.gas < reserveOf(a)) alerts.push(`Low on BNB for network fees (${fmt(a.gas, 18, 6)} BNB). Add USDC to this account so SNAP! can pay its fees.`);
  return alerts;
}

// ------------------------------------------------------------------ interest history (local records)

/** One action SNAP! recorded for a market. Amounts in the underlying's units, as decimal strings (JSON-safe). */
export interface VenusLedgerEvent {
  at: number;
  kind: 'supply' | 'withdraw' | 'borrow' | 'repay';
  amount: string;
  hash?: Hex;
  /** On someone else's behalf (supply or repay for another address): not part of this sub-wallet's position. */
  for?: Address;
}

/** Per market: principal put in or taken out since SNAP! started tracking, so interest = position − principal. */
export interface VenusLedgerEntry {
  netSupplied: string;
  netBorrowed: string;
  /** SNAP! saw the supply (borrow) start from zero, so its principal is known. */
  supplyKnown: boolean;
  borrowKnown: boolean;
  /** Interest already paid out by withdrawing or repaying everything (known positions only). */
  earnedRealized: string;
  paidRealized: string;
  events: VenusLedgerEvent[];
}

/** Ledgers by sub-wallet address (lower case), then market id. */
export type VenusLedger = Record<string, Record<string, VenusLedgerEntry>>;

const emptyEntry = (): VenusLedgerEntry => ({ netSupplied: '0', netBorrowed: '0', supplyKnown: false, borrowKnown: false, earnedRealized: '0', paidRealized: '0', events: [] });

/**
 * Records one action. `position` is the market's supplied (or borrowed) amount just before it: a position SNAP! sees
 * start from zero has a known principal; one opened elsewhere stays unknown until it is closed.
 */
export function recordEvent(ledger: VenusLedger, who: Address, marketId: string, ev: VenusLedgerEvent, position: bigint, all: boolean): VenusLedger {
  const key = who.toLowerCase();
  const e: VenusLedgerEntry = { ...emptyEntry(), ...ledger[key]?.[marketId] };
  const amt = BigInt(ev.amount);
  if (!ev.for) {
    const supply = ev.kind === 'supply' || ev.kind === 'withdraw';
    const net = supply ? 'netSupplied' : 'netBorrowed';
    const known = supply ? 'supplyKnown' : 'borrowKnown';
    const real = supply ? 'earnedRealized' : 'paidRealized';
    if (ev.kind === 'supply' || ev.kind === 'borrow') {
      if (position === 0n) {
        e[known] = true;
        e[net] = amt.toString();
      } else if (e[known]) e[net] = (BigInt(e[net]) + amt).toString();
    } else if (all) {
      // Everything out: what came out above the principal was interest.
      if (e[known]) e[real] = (BigInt(e[real]) + (position > BigInt(e[net]) ? position - BigInt(e[net]) : 0n)).toString();
      e[net] = '0';
      e[known] = false;
    } else if (e[known]) {
      const n = BigInt(e[net]);
      e[net] = (n > amt ? n - amt : 0n).toString();
    }
  }
  e.events = [...e.events, ev].slice(-50);
  return { ...ledger, [key]: { ...ledger[key], [marketId]: e } };
}

export interface VenusInterestRow {
  id: string;
  symbol: string;
  decimals: number;
  /** Interest earned on supply since SNAP! saw it start (null when the open position predates SNAP!'s records). */
  earned: bigint | null;
  /** Interest owed on the borrow since SNAP! saw it start. */
  paid: bigint | null;
  events: VenusLedgerEvent[];
}

/** Interest per market from the records and the account's current balances. */
export function interestRows(a: VenusAccount, ledger: VenusLedger): VenusInterestRow[] {
  const mine = ledger[a.address.toLowerCase()] ?? {};
  const rows: VenusInterestRow[] = [];
  const side = (now: bigint, e: VenusLedgerEntry | undefined, net: 'netSupplied' | 'netBorrowed', known: 'supplyKnown' | 'borrowKnown', real: 'earnedRealized' | 'paidRealized') => {
    const realized = BigInt(e?.[real] ?? '0');
    if (now === 0n) return realized;
    if (!e?.[known]) return null;
    const open = now - BigInt(e[net]);
    return (open > 0n ? open : 0n) + realized;
  };
  for (const m of a.markets) {
    const e = mine[m.id];
    if (!e && m.supplied === 0n && m.borrowed === 0n) continue;
    rows.push({
      id: m.id,
      symbol: m.symbol,
      decimals: m.decimals,
      earned: side(m.supplied, e, 'netSupplied', 'supplyKnown', 'earnedRealized'),
      paid: side(m.borrowed, e, 'netBorrowed', 'borrowKnown', 'paidRealized'),
      events: e?.events ?? [],
    });
  }
  return rows;
}

// ------------------------------------------------------------------ sheets

/** Gas each call uses (measured on chain 97, rounded up). */
export const GAS: Record<string, bigint> = {
  allocateTo: 70_000n,
  faucet: 70_000n,
  approve: 60_000n,
  deposit: 380_000n,
  withdraw: 300_000n,
  mint: 320_000n,
  mintBNB: 220_000n,
  mintBehalf: 330_000n,
  enterMarkets: 130_000n,
  exitMarket: 320_000n,
  enterPool: 450_000n,
  borrow: 620_000n,
  repayBorrow: 230_000n,
  repayBorrowBehalf: 250_000n,
  redeem: 250_000n,
  redeemUnderlying: 250_000n,
  claimVenus: 1_500_000n,
  claimRewardToken: 350_000n,
  mintVAI: 500_000n,
  repayVAI: 300_000n,
  swapStableForVAI: 250_000n,
  swapVAIForStable: 250_000n,
  requestWithdrawal: 350_000n,
  executeWithdrawal: 250_000n,
  claim: 500_000n,
  delegate: 200_000n,
  xvsUpdated: 250_000n,
  claimInterest: 400_000n,
  castVote: 200_000n,
  updateDelegate: 80_000n,
  enterSingleAssetLeverage: 1_200_000n,
  exitSingleAssetLeverage: 800_000n,
  supplyFromWallet: 1_900_000n,
  withdrawPosition: 1_500_000n,
};

type Wallet = { label?: string; address: Address };
const fromRow = (w: Wallet) => ({ label: 'From', value: w.label ? `${w.label} · ${w.address}` : w.address });
const PRIVATE = ['That this account is yours: the relay funded it with no on-chain link to you'];
const healthRow = (before: VenusAccount, after: VenusAccount) => ({ label: 'Health factor', value: `${healthText(before.health)} → ${healthText(after.health)} (liquidation below 1)` });
const poolText = (m: VenusMarketInfo) => (m.pool === 'core' ? 'Venus' : `Venus's ${VENUS_POOLS[m.pool].name} pool`);
const testTag = (m: VenusMarketInfo) => (m.faucet ? ' (Venus test token)' : '');

export function faucetIntent(m: VenusMarketInfo, amount: bigint, w: Wallet): SignIntent {
  const what = `${fmt(amount, m.decimals)} ${m.symbol}`;
  return {
    title: `Get ${what} of test tokens from Venus`,
    rows: [
      { label: 'Token', value: `${m.symbol} · ${getAddress(m.underlying!)}` },
      { label: 'Amount', value: what },
      { label: 'To', value: w.label ? `${w.label} · ${w.address}` : w.address },
    ],
    private: ['Any link to you: the account mints them itself, from a public faucet anyone can call'],
    public: [`That this account minted ${what} from Venus's test faucet`],
    steps: [{ label: 'Get test tokens', functionName: m.faucet!, contract: m.underlying! }],
  };
}

export function supplyIntent(a: VenusAccount, asset: VenusAsset, amount: bigint, collateral: boolean, w: Wallet, opts: { wrap?: bigint; onBehalfOf?: Address } = {}): SignIntent {
  const m = VENUS_MARKETS[asset]!;
  const cur = a.markets.find((x) => x.id === asset);
  const behalf = opts.onBehalfOf;
  const after = behalf ? a : applyChange(applyChange(a, { kind: 'supply', asset, amount }), { kind: 'collateral', asset, enabled: collateral || !!cur?.collateral });
  const what = `${fmt(amount, m.decimals)} ${m.symbol}`;
  const steps: PlannedSignature[] = [];
  if (opts.wrap) steps.push({ label: `Wrap ${fmt(opts.wrap, 18)} BNB into WBNB`, functionName: 'deposit', contract: WBNB });
  if (m.underlying) steps.push(approveStep(m.underlying, `Allow ${poolText(m)} to use ${what}`));
  steps.push(behalf ? { label: 'Supply for them', functionName: 'mintBehalf', contract: m.vToken } : { label: 'Supply', functionName: 'mint', contract: m.vToken });
  if (collateral && !behalf) steps.push({ label: 'Use as collateral', functionName: 'enterMarkets', contract: VENUS_POOLS[m.pool].comptroller, optional: true });
  return {
    title: behalf ? `Supply ${what} to ${poolText(m)} for ${short(behalf)}` : `Supply ${what} to ${poolText(m)}${collateral ? ' as collateral' : ''}`,
    rows: [
      { label: 'Supply', value: `${what}${testTag(m)}` },
      ...(opts.wrap ? [{ label: 'Wrap first', value: `${fmt(opts.wrap, 18)} BNB into WBNB` }] : []),
      ...(behalf ? [{ label: 'For', value: `${behalf}: the supply and its interest are theirs, not this account's` }] : []),
      { label: 'Earning', value: `${(cur?.supplyApy ?? 0).toFixed(2)}% APY` },
      ...(collateral && !behalf ? [{ label: 'Collateral', value: `On: borrow up to ${Math.round((cur?.collateralFactor ?? 0) * 100)}% of its value` }] : []),
      ...(!behalf && after.borrowedUsd > 0 ? [healthRow(a, after)] : []),
      fromRow(w),
    ],
    private: behalf ? ['That this account is yours'] : PRIVATE,
    public: behalf ? [`That this account supplied ${what} for ${behalf}, which links the two addresses on chain`] : [`That this account supplied ${what} to ${poolText(m)}${collateral ? ' as collateral' : ''}`],
    steps,
  };
}

export function withdrawIntent(a: VenusAccount, asset: VenusAsset, amount: bigint, all: boolean, w: Wallet): SignIntent {
  const m = VENUS_MARKETS[asset]!;
  const after = applyChange(a, { kind: 'withdraw', asset, amount });
  const what = `${fmt(amount, m.decimals)} ${m.symbol}`;
  return {
    title: `Withdraw ${all ? 'all ' : ''}${what} from ${poolText(m)}`,
    rows: [{ label: 'Withdraw', value: all ? `${what} (everything supplied, with interest)` : what }, ...(a.borrowedUsd > 0 ? [healthRow(a, after)] : []), fromRow(w)],
    private: PRIVATE,
    public: [`That this account withdrew ${what} from ${poolText(m)}`],
    steps: [{ label: 'Withdraw', functionName: all ? 'redeem' : 'redeemUnderlying', contract: m.vToken }],
  };
}

export function collateralIntent(a: VenusAccount, asset: VenusAsset, enabled: boolean, w: Wallet): SignIntent {
  const m = VENUS_MARKETS[asset]!;
  const after = applyChange(a, { kind: 'collateral', asset, enabled });
  const comptroller = VENUS_POOLS[m.pool].comptroller;
  return {
    title: enabled ? `Use supplied ${m.symbol} as collateral on ${poolText(m)}` : `Stop using ${m.symbol} as collateral on ${poolText(m)}`,
    rows: [
      { label: 'Market', value: `Venus v${m.symbol}${m.pool === 'core' ? '' : ` (${VENUS_POOLS[m.pool].name} pool)`}` },
      { label: 'Borrow limit', value: `$${a.borrowLimitUsd.toFixed(2)} → $${after.borrowLimitUsd.toFixed(2)}` },
      ...(a.borrowedUsd > 0 ? [healthRow(a, after)] : []),
      ...(enabled ? [{ label: 'Risk', value: 'Collateral can be liquidated in part if health falls below 1' }] : []),
      fromRow(w),
    ],
    private: PRIVATE,
    public: [`That this account ${enabled ? 'uses' : 'stopped using'} ${m.symbol} as collateral on ${poolText(m)}`],
    steps: [enabled ? { label: 'Use as collateral', functionName: 'enterMarkets', contract: comptroller } : { label: 'Stop using as collateral', functionName: 'exitMarket', contract: comptroller }],
  };
}

export function borrowIntent(a: VenusAccount, asset: VenusAsset, amount: bigint, w: Wallet): SignIntent {
  const m = a.markets.find((x) => x.id === asset)!;
  const after = applyChange(a, { kind: 'borrow', asset, amount });
  const what = `${fmt(amount, m.decimals)} ${m.symbol}`;
  return {
    title: `Borrow ${what} from ${poolText(m)}`,
    rows: [
      { label: 'Borrow', value: `${what}${testTag(m)}` },
      { label: 'Interest', value: `${m.borrowApy.toFixed(2)}% APY, added to the debt` },
      healthRow(a, after),
      { label: 'Liquidation', value: `If the debt passes $${after.liquidationUsd.toFixed(2)}, Venus sells part of the collateral at a discount` },
      fromRow(w),
    ],
    private: PRIVATE,
    public: [`That this account borrowed ${what} from ${poolText(m)}, and its collateral`],
    steps: [{ label: 'Borrow', functionName: 'borrow', contract: m.vToken }],
  };
}

export function repayIntent(a: VenusAccount, asset: VenusAsset, amount: bigint, all: boolean, topUp: bigint, w: Wallet, onBehalfOf?: Address): SignIntent {
  const m = VENUS_MARKETS[asset]!;
  const after = onBehalfOf ? a : applyChange(a, { kind: 'repay', asset, amount });
  const what = `${fmt(amount, m.decimals)} ${m.symbol}`;
  const steps: PlannedSignature[] = [];
  if (topUp > 0n && m.faucet) steps.push({ label: `Get ${fmt(topUp, m.decimals)} ${m.symbol} of test tokens for interest`, functionName: m.faucet, contract: m.underlying!, optional: true });
  if (m.underlying) steps.push(approveStep(m.underlying, `Allow ${poolText(m)} to take up to ${fmt(amount + (all ? repayBuffer(amount) : 0n), m.decimals)} ${m.symbol}`));
  steps.push({ label: onBehalfOf ? 'Repay for them' : 'Repay', functionName: onBehalfOf ? 'repayBorrowBehalf' : 'repayBorrow', contract: m.vToken });
  return {
    title: onBehalfOf ? `Repay ${all ? 'all ' : ''}${what} of ${short(onBehalfOf)}'s debt to ${poolText(m)}` : `Repay ${all ? 'all ' : ''}${what} to ${poolText(m)}`,
    rows: [
      { label: 'Repay', value: all ? `${what} (the whole debt, with interest to the block)` : what },
      ...(onBehalfOf ? [{ label: 'Their debt', value: `${onBehalfOf} owes it; this account pays` }] : []),
      ...(topUp > 0n ? [{ label: 'Interest top-up', value: `${fmt(topUp, m.decimals)} ${m.symbol} from Venus's test faucet` }] : []),
      ...(onBehalfOf ? [] : [healthRow(a, after)]),
      fromRow(w),
    ],
    private: onBehalfOf ? ['That this account is yours'] : PRIVATE,
    public: onBehalfOf ? [`That this account paid ${what} of ${onBehalfOf}'s debt, which links the two addresses on chain`] : [`That this account repaid ${what} to ${poolText(m)}`],
    steps,
  };
}

/** Extra allowance for interest accrued between the read and the repay block. */
export const repayBuffer = (debt: bigint) => debt / 1000n + 10n;

export function unwrapIntent(amount: bigint, w: Wallet): SignIntent {
  const what = `${fmt(amount, 18)} WBNB`;
  return {
    title: `Unwrap ${what} into BNB`,
    rows: [{ label: 'Unwrap', value: `${what} → ${fmt(amount, 18)} BNB` }, fromRow(w)],
    private: PRIVATE,
    public: [`That this account unwrapped ${what}`],
    steps: [{ label: 'Unwrap', functionName: 'withdraw', contract: WBNB }],
  };
}

export function eModeIntent(a: VenusAccount, group: number, w: Wallet): SignIntent {
  const g = a.eModeGroups.find((x) => x.id === group);
  const after = applyChange(a, { kind: 'emode', group });
  const label = group === 0 ? 'Leave E-mode' : `Turn on ${g?.label ?? ''} E-mode`;
  return {
    title: `${label} on Venus`,
    rows: [
      { label: 'E-mode', value: group === 0 ? 'Off: every market at its core pool factors' : `${g?.label}: higher factors for ${Object.keys(g?.markets ?? {}).length} markets; borrowing only what the group allows` },
      { label: 'Borrow limit', value: `$${a.borrowLimitUsd.toFixed(2)} → $${after.borrowLimitUsd.toFixed(2)}` },
      ...(a.borrowedUsd > 0 ? [healthRow(a, after)] : []),
      fromRow(w),
    ],
    private: PRIVATE,
    public: [`That this account ${group === 0 ? 'left E-mode' : `chose the ${g?.label} E-mode group`} on Venus`],
    steps: [{ label, functionName: 'enterPool', contract: VENUS_COMPTROLLER }],
  };
}

export interface VenusRewardItem {
  /** The Comptroller (core XVS) or the isolated pool's RewardsDistributor. */
  distributor: Address;
  token: Address;
  symbol: string;
  decimals: number;
  amount: bigint;
  /** The distributor holds enough to pay it now (testnet's core pool holds no XVS, so its claims pay nothing). */
  funded: boolean;
  /** Core pool: the markets with XVS waiting (the claim names them). */
  markets?: Address[];
}

/** The markets a core XVS claim names: those with rewards waiting and those the account uses (at least one). */
export function claimMarkets(pending: Address[] | undefined, a: VenusAccount): Address[] {
  const set = new Set((pending ?? []).map((x) => getAddress(x)));
  for (const m of a.markets) if (m.supplied > 0n || m.borrowed > 0n || m.collateral) set.add(getAddress(m.vToken));
  if (!set.size) set.add(getAddress(VENUS_MARKETS.USDC!.vToken));
  return [...set];
}

export interface VenusRewards {
  pool: VenusPoolId;
  items: VenusRewardItem[];
  at: number;
}

export function claimIntent(r: VenusRewards, w: Wallet): SignIntent {
  const pool = VENUS_POOLS[r.pool];
  const items = r.items.filter((x) => x.amount > 0n);
  const what = items.length ? items.map((x) => `${tiny(x.amount, x.decimals)} ${x.symbol}`).join(', ') : 'nothing accrued yet';
  const unfunded = items.filter((x) => !x.funded);
  return {
    title: `Claim Venus rewards (${pool.name}${pool.isolated ? ' pool' : ''})`,
    rows: [
      { label: 'Rewards', value: what },
      ...(unfunded.length ? [{ label: 'Note', value: `Venus's testnet ${unfunded.map((x) => x.symbol).join(', ')} reward ${unfunded.length > 1 ? 'pots are' : 'pot is'} empty: the claim records them, but pays nothing now` }] : []),
      fromRow(w),
    ],
    private: PRIVATE,
    public: ['That this account claimed its Venus rewards, and how much'],
    steps: pool.isolated ? [{ label: 'Claim', functionName: 'claimRewardToken', repeat: Math.max(1, items.length) }] : [{ label: 'Claim XVS', functionName: 'claimVenus', contract: VENUS_COMPTROLLER }],
  };
}

export function vaiMintIntent(a: VenusAccount, amount: bigint, feePct: number, w: Wallet): SignIntent {
  const after = applyChange(a, { kind: 'vai-mint', amount });
  const what = `${fmt(amount, 18)} VAI`;
  return {
    title: `Mint ${what} on Venus`,
    rows: [
      { label: 'Mint', value: `${what} (Venus test stablecoin), added to your debt` },
      ...(feePct > 0 ? [{ label: 'Mint fee', value: `${feePct}%: part of the VAI goes to Venus's treasury` }] : []),
      healthRow(a, after),
      fromRow(w),
    ],
    private: PRIVATE,
    public: [`That this account minted ${what} against its Venus collateral`],
    steps: [{ label: 'Mint VAI', functionName: 'mintVAI', contract: VENUS_VAI_CONTROLLER }],
  };
}

export function vaiRepayIntent(a: VenusAccount, amount: bigint, all: boolean, w: Wallet): SignIntent {
  const after = applyChange(a, { kind: 'vai-repay', amount });
  const what = `${fmt(amount, 18)} VAI`;
  return {
    title: `Repay ${all ? 'all ' : ''}${what} to Venus`,
    rows: [{ label: 'Repay', value: all ? `${what} (the whole VAI debt, with interest)` : what }, healthRow(a, after), fromRow(w)],
    private: PRIVATE,
    public: [`That this account repaid ${what}`],
    steps: [approveStep(VENUS_VAI, `Allow Venus to take up to ${fmt(amount + (all ? repayBuffer(amount) : 0n), 18)} VAI`), { label: 'Repay VAI', functionName: 'repayVAI', contract: VENUS_VAI_CONTROLLER }],
  };
}

export function psmIntent(direction: 'toVai' | 'toUsdt', usdt: bigint, vai: bigint, feePct: number, w: Wallet): SignIntent {
  const u = `${fmt(usdt, 6)} USDT`;
  const v = `${fmt(vai, 18)} VAI`;
  return {
    title: direction === 'toVai' ? `Swap ${u} for ${v} on Venus's Peg Stability Module` : `Swap ${v} for ${u} on Venus's Peg Stability Module`,
    rows: [
      { label: 'You pay', value: direction === 'toVai' ? `${u} (Venus test token)` : v },
      { label: 'You get', value: direction === 'toVai' ? v : u },
      { label: 'Price', value: "Venus's oracle price (test USDT is priced at $0.50), no slippage" },
      ...(feePct > 0 ? [{ label: 'Fee', value: `${feePct}%` }] : []),
      fromRow(w),
    ],
    private: PRIVATE,
    public: [`That this account swapped ${direction === 'toVai' ? `${u} for VAI` : `VAI for ${u}`}`],
    steps: [
      approveStep(direction === 'toVai' ? VENUS_MARKETS.USDT!.underlying! : VENUS_VAI, 'Allow the Peg Stability Module'),
      { label: 'Swap', functionName: direction === 'toVai' ? 'swapStableForVAI' : 'swapVAIForStable', contract: VENUS_PSM },
    ],
  };
}

const short = (a: Address) => `${a.slice(0, 6)}…${a.slice(-4)}`;
/** A reward amount: never shown as a bare 0 when something small is there. */
export const tiny = (amount: bigint, decimals: number) => (amount > 0n && fmt(amount, decimals, 6) === '0' ? 'less than 0.000001' : fmt(amount, decimals, 6));

// ------------------------------------------------------------------ vaults, Prime, governance (types)

/** A vault: an XVS Vault pool ('xvs:<pid>') or the VAI Vault ('vai'). */
export interface VenusVault {
  id: string;
  name: string;
  /** What you stake. */
  token: { symbol: string; address: Address; decimals: number };
  /** Held in the sub-wallet, ready to stake. */
  wallet: bigint;
  /** Staked and earning (pending withdrawals excluded). */
  staked: bigint;
  /** XVS earned and not claimed. */
  pending: bigint;
  /** XVS Vault pools: withdrawals wait this long after the request. 0 for the VAI Vault (withdraw any time). */
  lockSeconds: number;
  requests: { amount: bigint; unlockAt: number }[];
  /** Requested and unlocked: executeWithdrawal pays it out. */
  withdrawable: bigint;
  /** Rough XVS APR on the vault's whole stake, at the oracle's XVS price (null when unknown). */
  aprPct: number | null;
  /** Counts toward Prime (the XVS pool Prime watches). */
  prime?: boolean;
}

export interface VenusPrime {
  holder: boolean;
  /** Unix seconds the qualifying stake was recorded; 0 when not counting down. */
  stakedAt: number;
  /** Seconds left before claim() can mint Prime (0 when ready or not started). */
  remaining: number;
  minimum: bigint;
  /** XVS staked in the pool Prime counts. */
  staked: bigint;
  /** Prime's interest per market, claimable with claimInterest. */
  pending: { vToken: Address; symbol: string; token: Address; decimals: number; amount: bigint }[];
  paused: boolean;
  periodSeconds: number;
}

export interface VenusVaults {
  vaults: VenusVault[];
  prime: VenusPrime;
  /** Voting power in Venus governance: the XVS Vault's delegation. */
  votes: { delegate: Address | null; power: bigint };
  xvsPriceUsd: number;
  at: number;
}

export interface VenusProposal {
  id: number;
  title: string;
  /** 'Active' when it can be voted on. */
  state: 'Pending' | 'Active' | 'Canceled' | 'Defeated' | 'Succeeded' | 'Queued' | 'Expired' | 'Executed';
  endBlock: number;
  forVotes: bigint;
  againstVotes: bigint;
  abstainVotes: bigint;
  /** This sub-wallet's vote, when it voted. */
  voted?: { support: 0 | 1 | 2; votes: bigint };
}

export const PROPOSAL_STATES: VenusProposal['state'][] = ['Pending', 'Active', 'Canceled', 'Defeated', 'Succeeded', 'Queued', 'Expired', 'Executed'];

/** VAI as one sub-wallet sees it (core pool). */
export interface VenusVai {
  debt: bigint;
  wallet: bigint;
  /** Test USDT in the sub-wallet (for the Peg Stability Module). */
  usdt: bigint;
  mintable: bigint;
  primeOnly: boolean;
  isPrime: boolean;
  /** VAI's yearly interest, percent. */
  repayApr: number;
  /** Mint fee to the treasury, percent. */
  mintFeePct: number;
  psm: { paused: boolean; feeInPct: number; feeOutPct: number; vaiPerUsdt: number; roomVai: bigint };
}

export function vaultStakeIntent(v: VenusVault, amount: bigint, w: Wallet): SignIntent {
  const what = `${fmt(amount, v.token.decimals)} ${v.token.symbol}`;
  const xvs = v.id.startsWith('xvs:');
  return {
    title: `Stake ${what} in the ${v.name}`,
    rows: [
      { label: 'Stake', value: what },
      { label: 'Earns', value: `XVS${v.aprPct !== null ? `, about ${v.aprPct.toFixed(2)}% a year` : ''}` },
      { label: 'Withdrawing', value: xvs ? `Request first, then wait ${durationText(v.lockSeconds)}` : 'Any time' },
      ...(v.prime ? [{ label: 'Prime', value: 'Counts toward the 1,000 XVS Prime needs' }] : []),
      fromRow(w),
    ],
    private: PRIVATE,
    public: [`That this account staked ${what} in Venus's ${v.name}`],
    steps: [approveStep(v.token.address, `Allow the ${v.name} to take ${what}`), { label: 'Stake', functionName: 'deposit', contract: xvs ? VENUS_XVS_VAULT : VENUS_VAI_VAULT }],
  };
}

export function vaultWithdrawIntent(v: VenusVault, amount: bigint, mode: 'request' | 'execute' | 'withdraw', w: Wallet): SignIntent {
  const what = `${fmt(amount, v.token.decimals)} ${v.token.symbol}`;
  const fn = mode === 'request' ? 'requestWithdrawal' : mode === 'execute' ? 'executeWithdrawal' : 'withdraw';
  const title = mode === 'request' ? `Request to withdraw ${what} from the ${v.name}` : `Withdraw ${what} from the ${v.name}`;
  return {
    title,
    rows: [
      { label: mode === 'request' ? 'Request' : 'Withdraw', value: what },
      ...(mode === 'request' ? [{ label: 'Unlocks', value: `In ${durationText(v.lockSeconds)}; then withdraw it here. It stops earning now.` }] : []),
      ...(v.prime && mode === 'request' ? [{ label: 'Prime', value: 'Under 1,000 XVS staked, Prime is lost' }] : []),
      fromRow(w),
    ],
    private: PRIVATE,
    public: [`That this account ${mode === 'request' ? 'asked to withdraw' : 'withdrew'} ${what} from Venus's ${v.name}`],
    steps: [{ label: mode === 'request' ? 'Request withdrawal' : 'Withdraw', functionName: fn, contract: v.id === 'vai' ? VENUS_VAI_VAULT : VENUS_XVS_VAULT }],
  };
}

export function vaultClaimIntent(v: VenusVault, w: Wallet): SignIntent {
  const what = `${tiny(v.pending, 18)} XVS`;
  return {
    title: `Claim ${what} from the ${v.name}`,
    rows: [{ label: 'Claim', value: what }, fromRow(w)],
    private: PRIVATE,
    public: [`That this account claimed ${what} from Venus's ${v.name}`],
    steps: [{ label: 'Claim XVS', functionName: 'claim', contract: v.id === 'vai' ? VENUS_VAI_VAULT : VENUS_XVS_VAULT }],
  };
}

export function delegateIntent(to: Address, self: boolean, power: bigint, w: Wallet): SignIntent {
  return {
    title: self ? 'Use this account’s XVS votes itself' : `Delegate this account’s XVS votes to ${short(to)}`,
    rows: [
      { label: 'Delegate to', value: self ? `${to} (this account)` : to },
      { label: 'Voting power', value: `${fmt(power, 18)} XVS staked (votes count from the next proposal)` },
      fromRow(w),
    ],
    private: PRIVATE,
    public: [self ? 'That this account votes with its own XVS' : `That this account delegates its votes to ${to}`],
    steps: [{ label: 'Delegate', functionName: 'delegate', contract: VENUS_XVS_VAULT }],
  };
}

export function primeIntent(kind: 'start' | 'claim' | 'interest', w: Wallet, detail?: { symbol?: string; amount?: string }): SignIntent {
  const title =
    kind === 'start' ? 'Start the Prime countdown on Venus' : kind === 'claim' ? 'Claim Venus Prime' : `Claim ${detail?.amount ?? ''} ${detail?.symbol ?? ''} of Prime interest`.replace(/\s+/g, ' ');
  return {
    title,
    rows: [
      {
        label: 'Prime',
        value:
          kind === 'start'
            ? 'Tells Prime about the XVS this account staked, so the staking period starts counting'
            : kind === 'claim'
              ? 'Mints this account a Prime token: a share of Venus income on the markets it uses, and VAI minting'
              : 'Pays out the Prime rewards earned on this market',
      },
      fromRow(w),
    ],
    private: PRIVATE,
    public: [kind === 'claim' ? 'That this account holds Venus Prime' : kind === 'start' ? 'That this account staked enough XVS for Prime' : 'That this account claimed Prime interest'],
    steps: [{ label: kind === 'start' ? 'Start countdown' : 'Claim', functionName: kind === 'start' ? 'xvsUpdated' : kind === 'claim' ? 'claim' : 'claimInterest', contract: VENUS_PRIME }],
  };
}

export function voteIntent(p: VenusProposal, support: 0 | 1 | 2, power: bigint, w: Wallet): SignIntent {
  const choice = ['Against', 'For', 'Abstain'][support]!;
  return {
    title: `Vote ${choice} on Venus proposal ${p.id}`,
    rows: [
      { label: 'Proposal', value: `${p.id}: ${p.title}` },
      { label: 'Vote', value: choice },
      { label: 'Weight', value: `Your XVS voting power when the proposal started (now ${fmt(power, 18)})` },
      fromRow(w),
    ],
    private: PRIVATE,
    public: [`That this account voted ${choice} on proposal ${p.id}, with its voting power`],
    steps: [{ label: 'Vote', functionName: 'castVote', contract: VENUS_GOVERNOR }],
  };
}

export const durationText = (s: number) => (s >= 86_400 ? `${Math.round(s / 86_400)} days` : s >= 3_600 ? `${Math.round(s / 3_600)} hours` : s >= 60 ? `${Math.round(s / 60)} minutes` : `${s} seconds`);

// ------------------------------------------------------------------ Boost and the Liquidity Hub (pure)

/** The account after a same-asset Boost: `seed + flash` supplied as collateral, `flash + fee` borrowed. */
export function previewBoost(a: VenusAccount, asset: VenusAsset, seed: bigint, flash: bigint, feeMantissa = 0n): VenusPreview {
  const m = a.markets.find((x) => x.id === asset);
  if (!m) return { after: a, refusal: 'Unknown market', warning: null };
  const owe = flash + (flash * feeMantissa) / 10n ** 18n;
  let after = applyChange(applyChange(a, { kind: 'supply', asset, amount: seed + flash }), { kind: 'collateral', asset, enabled: true });
  after = applyChange(after, { kind: 'borrow', asset, amount: owe });
  let refusal: string | null = null;
  if (a.pool !== 'core') refusal = 'Boost is in the core pool only';
  else if (!m.underlying) refusal = "Venus's Boost doesn't take native BNB: use WBNB";
  else if (flash <= 0n) refusal = 'Enter how much to borrow into the position';
  else if (seed > m.wallet) refusal = `This account has only ${fmt(m.wallet, m.decimals)} ${m.symbol}`;
  else if (!m.canSupply) refusal = `Venus isn't taking ${m.symbol} supply right now`;
  else if (!m.canBorrow) refusal = `Venus doesn't allow borrowing ${m.symbol} right now${a.eMode ? ' in this E-mode group' : ''}`;
  else if (m.collateralFactor <= 0) refusal = `${m.symbol} isn't collateral here, so it can't back a Boost`;
  else if (flash > m.cash) refusal = `Venus has only ${fmt(m.cash, m.decimals)} ${m.symbol} to lend right now`;
  else if (m.borrowCapLeft !== null && owe > m.borrowCapLeft) refusal = `Venus's borrow cap leaves room for only ${fmt(m.borrowCapLeft, m.decimals)} ${m.symbol}`;
  else if (after.borrowedUsd > after.borrowLimitUsd) refusal = `Over Venus's borrow limit: the most is about ${fmt(maxBoost(a, asset, seed), m.decimals)} ${m.symbol}`;
  else if (after.health < MIN_HEALTH) refusal = `That would leave the health factor at ${healthText(after.health)}. SNAP! keeps it at ${MIN_HEALTH} or more: boost up to ${fmt(maxBoost(a, asset, seed), m.decimals)} ${m.symbol}.`;
  return { after, refusal, warning: warningOf(refusal, after) };
}

/** The most a same-asset Boost can borrow into the position with `seed`: health >= MIN_HEALTH and within Venus's limit (0.5% margin). */
export function maxBoost(a: VenusAccount, asset: VenusAsset, seed: bigint): bigint {
  const m = a.markets.find((x) => x.id === asset);
  if (!m || !m.canBorrow || m.collateralFactor <= 0 || m.priceUsd <= 0) return 0n;
  const s = (Number(seed) / 10 ** m.decimals) * m.priceUsd;
  // The asset counts as collateral after the Boost even when it isn't yet.
  const L = a.liquidationUsd + (m.collateral ? 0 : usdOf(m.supplied, m.decimals, m.priceUsd) * m.liquidationThreshold);
  const B = a.borrowLimitUsd + (m.collateral ? 0 : usdOf(m.supplied, m.decimals, m.priceUsd) * m.collateralFactor);
  const D = a.borrowedUsd;
  const byHealth = m.liquidationThreshold < MIN_HEALTH ? (L + s * m.liquidationThreshold - MIN_HEALTH * D) / (MIN_HEALTH - m.liquidationThreshold) : Infinity;
  const byLimit = m.collateralFactor < 1 ? (B + s * m.collateralFactor - D) / (1 - m.collateralFactor) : Infinity;
  let units = unitsOf(Math.min(byHealth, byLimit) * 0.995, m.decimals, m.priceUsd);
  if (units > m.cash) units = m.cash;
  if (m.borrowCapLeft !== null && units > m.borrowCapLeft) units = m.borrowCapLeft;
  return units;
}

/** Leaving a Boost: the market's whole debt repaid from its own collateral (a flash loan in between). */
export function previewUnboost(a: VenusAccount, asset: VenusAsset): VenusPreview {
  const m = a.markets.find((x) => x.id === asset);
  if (!m) return { after: a, refusal: 'Unknown market', warning: null };
  const after = applyChange(applyChange(a, { kind: 'repay', asset, amount: m.borrowed }), { kind: 'withdraw', asset, amount: m.borrowed });
  let refusal: string | null = null;
  if (a.pool !== 'core') refusal = 'Boost is in the core pool only';
  else if (!m.underlying) refusal = "Venus's Boost doesn't take native BNB";
  else if (m.borrowed === 0n) refusal = `No ${m.symbol} is borrowed`;
  else if (m.supplied < m.borrowed) refusal = `Only ${fmt(m.supplied, m.decimals)} ${m.symbol} is supplied against ${fmt(m.borrowed, m.decimals)} borrowed: repay the rest from the wallet`;
  else if (after.borrowedUsd > 0 && after.health < MIN_HEALTH) refusal = `That would leave the health factor at ${healthText(after.health)}: repay other debt first`;
  return { after, refusal, warning: null };
}

/** Leverage of one market's position: supplied / (supplied − borrowed). */
export const leverageOf = (m: Pick<VenusMarket, 'supplied' | 'borrowed'>) => (m.supplied > m.borrowed && m.borrowed > 0n ? Number(m.supplied) / Number(m.supplied - m.borrowed) : 1);

export function boostIntent(a: VenusAccount, asset: VenusAsset, seed: bigint, flash: bigint, w: Wallet, need: { delegate: boolean }): SignIntent {
  const m = a.markets.find((x) => x.id === asset)!;
  const after = previewBoost(a, asset, seed, flash).after;
  const am = after.markets.find((x) => x.id === asset)!;
  const f = (x: bigint) => `${fmt(x, m.decimals)} ${m.symbol}`;
  const steps: PlannedSignature[] = [];
  if (need.delegate) steps.push({ label: "Let Venus's leverage manager borrow for this account", functionName: 'updateDelegate', contract: VENUS_COMPTROLLER, optional: true });
  if (seed > 0n) steps.push(approveStep(m.underlying!, `Allow the leverage manager to take ${f(seed)}`));
  steps.push({ label: 'Boost', functionName: 'enterSingleAssetLeverage', contract: VENUS_LEVERAGE });
  return {
    title: `Boost ${m.symbol} on Venus: supply ${f(seed + flash)}, borrow ${f(flash)}`,
    rows: [
      { label: 'From your wallet', value: seed > 0n ? f(seed) : 'Nothing: borrows against what is supplied' },
      { label: 'Flash loan', value: `${f(flash)}, supplied with yours and repaid in the same transaction by borrowing it` },
      { label: `${m.symbol} after`, value: `${f(am.supplied)} supplied, ${f(am.borrowed)} borrowed (${leverageOf(am).toFixed(2)}x)` },
      { label: 'Net yield', value: `${m.supplyApy.toFixed(2)}% earned on the supply, ${m.borrowApy.toFixed(2)}% paid on the borrow` },
      healthRow(a, after),
      ...(need.delegate ? [{ label: 'Permission', value: "Lets Venus's leverage manager borrow and supply for this account when it calls it, until you revoke it" }] : []),
      fromRow(w),
    ],
    private: PRIVATE,
    public: [`That this account holds a ${leverageOf(am).toFixed(1)}x ${m.symbol} position on Venus`, ...(need.delegate ? ["That it lets Venus's leverage manager act for it"] : [])],
    steps,
  };
}

export function unboostIntent(a: VenusAccount, asset: VenusAsset, w: Wallet, need: { delegate: boolean }): SignIntent {
  const m = a.markets.find((x) => x.id === asset)!;
  const after = previewUnboost(a, asset).after;
  const f = (x: bigint) => `${fmt(x, m.decimals)} ${m.symbol}`;
  return {
    title: `Close the ${m.symbol} Boost on Venus: repay ${f(m.borrowed)} from the supply`,
    rows: [
      { label: 'Repay', value: `${f(m.borrowed)} (the whole ${m.symbol} debt), with a flash loan` },
      { label: 'Withdraw to repay it', value: `${f(m.borrowed)} of the ${f(m.supplied)} supplied` },
      { label: `${m.symbol} after`, value: `${f(m.supplied > m.borrowed ? m.supplied - m.borrowed : 0n)} supplied, nothing borrowed` },
      healthRow(a, after),
      fromRow(w),
    ],
    private: PRIVATE,
    public: [`That this account closed its ${m.symbol} Boost on Venus`],
    steps: [
      ...(need.delegate ? [{ label: "Let Venus's leverage manager act for this account", functionName: 'updateDelegate', contract: VENUS_COMPTROLLER, optional: true }] : []),
      { label: 'Close Boost', functionName: 'exitSingleAssetLeverage', contract: VENUS_LEVERAGE },
    ],
  };
}

export function hubDepositIntent(a: VenusAccount, asset: VenusAsset, assets: bigint, shares: bigint, collateral: boolean, w: Wallet): SignIntent {
  const m = VENUS_MARKETS[asset]!;
  const h = m.hub!;
  const after = applyChange(applyChange(a, { kind: 'supply', asset, amount: shares }), { kind: 'collateral', asset, enabled: collateral || !!a.markets.find((x) => x.id === asset)?.collateral });
  const what = `${fmt(assets, h.decimals)} ${h.symbol}`;
  return {
    title: `Put ${what} in Venus's Liquidity Hub${collateral ? ' as collateral' : ''}`,
    rows: [
      { label: 'Deposit', value: `${what} (Venus test token) into the ${h.symbol} Hub` },
      { label: 'Supplied', value: `About ${fmt(shares, m.decimals)} Hub shares to the core pool's ${m.symbol} market` },
      { label: 'Earns', value: "The Hub's yield (it lends across Venus markets and vaults) plus the market's supply rate" },
      ...(after.borrowedUsd > 0 ? [healthRow(a, after)] : []),
      fromRow(w),
    ],
    private: PRIVATE,
    public: [`That this account put ${what} in Venus's Liquidity Hub`],
    steps: [
      approveStep(h.asset, `Allow the Collateral Gateway to take ${what}`),
      { label: 'Deposit and supply', functionName: 'supplyFromWallet', contract: VENUS_COLLATERAL_GATEWAY },
      ...(collateral ? [{ label: 'Use as collateral', functionName: 'enterMarkets', contract: VENUS_COMPTROLLER, optional: true }] : []),
    ],
  };
}

export function hubWithdrawIntent(a: VenusAccount, asset: VenusAsset, shares: bigint, assets: bigint, all: boolean, w: Wallet, need: { delegate: boolean }): SignIntent {
  const m = VENUS_MARKETS[asset]!;
  const h = m.hub!;
  const after = applyChange(a, { kind: 'withdraw', asset, amount: shares });
  return {
    title: `Take ${all ? 'everything' : `${fmt(assets, h.decimals)} ${h.symbol}`} out of Venus's Liquidity Hub`,
    rows: [
      { label: 'Withdraw', value: `${fmt(shares, m.decimals)} Hub shares from the core pool${all ? ' (all of them)' : ''}` },
      { label: 'You get', value: `About ${fmt(assets, h.decimals)} ${h.symbol}` },
      ...(a.borrowedUsd > 0 ? [healthRow(a, after)] : []),
      ...(need.delegate ? [{ label: 'Permission', value: "Lets Venus's Collateral Gateway withdraw for this account when it calls it, until you revoke it" }] : []),
      fromRow(w),
    ],
    private: PRIVATE,
    public: [`That this account took ${h.symbol} out of Venus's Liquidity Hub`],
    steps: [
      ...(need.delegate ? [{ label: "Let Venus's Collateral Gateway withdraw for this account", functionName: 'updateDelegate', contract: VENUS_COMPTROLLER, optional: true }] : []),
      { label: 'Withdraw and redeem', functionName: 'withdrawPosition', contract: VENUS_COLLATERAL_GATEWAY },
    ],
  };
}

/** The contracts this sub-wallet lets act for it on Venus (Comptroller delegates). */
export interface VenusPermissions {
  leverage: boolean;
  gateway: boolean;
}

export function revokeIntent(p: VenusPermissions, w: Wallet): SignIntent {
  const names = [p.leverage && "the leverage manager (Boost)", p.gateway && 'the Collateral Gateway (Liquidity Hub)'].filter(Boolean) as string[];
  return {
    title: 'Revoke Venus helpers’ permission to act for this account',
    rows: [{ label: 'Revoke', value: names.join(' and ') }, fromRow(w)],
    private: PRIVATE,
    public: ['That this account revoked them'],
    steps: [{ label: 'Revoke', functionName: 'updateDelegate', contract: VENUS_COMPTROLLER, repeat: names.length }],
  };
}

// ------------------------------------------------------------------ live

export interface VenusActions {
  /** The pools SNAP! offers (core first). */
  pools(): VenusPoolInfo[];
  /**
   * One pool's markets as anyone sees them: prices, rates, factors, caps (names no account: the public route, direct in
   * Balanced), so the panel shows them while the account's own read is on its way through Nym, or when it fails.
   */
  markets(pool?: VenusPoolId): Promise<VenusPublicMarket[]>;
  /** The sub-wallet's view of one pool: markets, rates, balances, health (core: E-mode and VAI debt too). */
  account(subWallet: number, pool?: VenusPoolId): Promise<VenusAccount>;
  /** What a change would do to an account read with account(), and whether SNAP! refuses it (no network). */
  preview(account: VenusAccount, change: VenusChange, vai?: VaiLimits): VenusPreview;
  maxBorrow(account: VenusAccount, asset: VenusAsset): bigint;
  maxWithdraw(account: VenusAccount, asset: VenusAsset): bigint;
  maxVaiMint(account: VenusAccount, vai: VaiLimits): bigint;
  /** For each collateral and debt, the price that would liquidate the account. */
  liquidationPrices(account: VenusAccount): VenusLiquidationPrice[];
  /** A sensible faucet amount for a market (100 of a stablecoin, else about $100 worth). */
  faucetAmount(market: VenusMarket): bigint;
  /** Mints a market's test token to the sub-wallet from its public faucet (allocateTo or faucet). */
  getTestTokens(subWallet: number, p: { asset: VenusAsset; amount: bigint }, opts?: ActionOptions): Promise<ActionResult>;
  /**
   * Approves the exact amount if needed, supplies, and (collateral: true) enters the market. WBNB markets wrap BNB
   * first when the sub-wallet holds too little WBNB. onBehalfOf supplies for another address (mintBehalf).
   */
  supply(subWallet: number, p: { asset: VenusAsset; amount: bigint; collateral?: boolean; onBehalfOf?: Address }, opts?: ActionOptions): Promise<ActionResult>;
  /** amount 'all' redeems every vToken. */
  withdraw(subWallet: number, p: { asset: VenusAsset; amount: bigint | 'all' }, opts?: ActionOptions): Promise<ActionResult>;
  setCollateral(subWallet: number, p: { asset: VenusAsset; enabled: boolean }, opts?: ActionOptions): Promise<ActionResult>;
  /** Refused when health would end under MIN_HEALTH. */
  borrow(subWallet: number, p: { asset: VenusAsset; amount: bigint }, opts?: ActionOptions): Promise<ActionResult>;
  /** amount 'all' repays the whole debt (tops up interest from the faucet when short). onBehalfOf repays another address's debt. */
  repay(subWallet: number, p: { asset: VenusAsset; amount: bigint | 'all'; onBehalfOf?: Address }, opts?: ActionOptions): Promise<ActionResult>;
  /** What `borrower` owes in a market (for repaying on their behalf). */
  debtOf(borrower: Address, asset: VenusAsset): Promise<bigint>;
  /** WBNB back to BNB. */
  unwrap(subWallet: number, p: { amount: bigint }, opts?: ActionOptions): Promise<ActionResult>;
  /** Joins a core pool E-mode group (0 leaves E-mode). */
  setEMode(subWallet: number, p: { group: number }, opts?: ActionOptions): Promise<ActionResult>;
  /** Rewards waiting in a pool: XVS (core) or each reward distributor's token (isolated pools). */
  rewards(subWallet: number, pool: VenusPoolId): Promise<VenusRewards>;
  claimRewards(subWallet: number, p: { pool: VenusPoolId }, opts?: ActionOptions): Promise<ActionResult>;
  vai(subWallet: number): Promise<VenusVai>;
  mintVai(subWallet: number, p: { amount: bigint }, opts?: ActionOptions): Promise<ActionResult>;
  repayVai(subWallet: number, p: { amount: bigint | 'all' }, opts?: ActionOptions): Promise<ActionResult>;
  /** The Peg Stability Module: `usdt` is the USDT side (6 decimals) either way. */
  swapPsm(subWallet: number, p: { direction: 'toVai' | 'toUsdt'; usdt: bigint }, opts?: ActionOptions): Promise<ActionResult>;
  /** The XVS Vault's pools and the VAI Vault, Prime, and voting power. */
  vaults(subWallet: number): Promise<VenusVaults>;
  vaultStake(subWallet: number, p: { vault: string; amount: bigint }, opts?: ActionOptions): Promise<ActionResult>;
  /** XVS Vault: request (starts the lock). VAI Vault: withdraws at once. */
  vaultWithdraw(subWallet: number, p: { vault: string; amount: bigint }, opts?: ActionOptions): Promise<ActionResult>;
  /** XVS Vault: pays out every unlocked request. */
  vaultExecute(subWallet: number, p: { vault: string }, opts?: ActionOptions): Promise<ActionResult>;
  vaultClaim(subWallet: number, p: { vault: string }, opts?: ActionOptions): Promise<ActionResult>;
  delegateVotes(subWallet: number, p: { to: Address }, opts?: ActionOptions): Promise<ActionResult>;
  primeStart(subWallet: number, opts?: ActionOptions): Promise<ActionResult>;
  primeClaim(subWallet: number, opts?: ActionOptions): Promise<ActionResult>;
  primeClaimInterest(subWallet: number, p: { vToken: Address }, opts?: ActionOptions): Promise<ActionResult>;
  /** The latest governance proposals (with this sub-wallet's vote on each). */
  proposals(subWallet: number): Promise<VenusProposal[]>;
  vote(subWallet: number, p: { proposalId: number; support: 0 | 1 | 2 }, opts?: ActionOptions): Promise<ActionResult>;
  /** Interest earned and paid per market since SNAP! started tracking, with the recorded actions. */
  history(subWallet: number, pool?: VenusPoolId): Promise<VenusInterestRow[]>;
  previewBoost(account: VenusAccount, asset: VenusAsset, seed: bigint, flash: bigint): VenusPreview;
  maxBoost(account: VenusAccount, asset: VenusAsset, seed: bigint): bigint;
  previewUnboost(account: VenusAccount, asset: VenusAsset): VenusPreview;
  /**
   * Boost (core pool, one asset): supplies `seed` from the wallet plus a `flash` loan of the same asset, and borrows
   * the flash loan back in the same transaction. First time: lets Venus's leverage manager act for the sub-wallet.
   */
  boost(subWallet: number, p: { asset: VenusAsset; seed: bigint; flash: bigint }, opts?: ActionOptions): Promise<ActionResult>;
  /** Repays the market's whole debt from its own collateral (a flash loan in between). */
  unboost(subWallet: number, p: { asset: VenusAsset }, opts?: ActionOptions): Promise<ActionResult>;
  /** Liquidity Hub: deposits the hub's asset (test USDT) and supplies the shares to the core pool in one call. */
  hubDeposit(subWallet: number, p: { asset: VenusAsset; amount: bigint; collateral?: boolean }, opts?: ActionOptions): Promise<ActionResult>;
  /** Liquidity Hub: withdraws hub shares from the core pool and redeems them for the asset. `shares` 'all' takes everything. */
  hubWithdraw(subWallet: number, p: { asset: VenusAsset; shares: bigint | 'all' }, opts?: ActionOptions): Promise<ActionResult>;
  /** What the hub pays or mints now: shares for `assets`, or assets for `shares`. */
  hubQuote(asset: VenusAsset, p: { assets?: bigint; shares?: bigint }): Promise<bigint>;
  /** Which Venus helper contracts this sub-wallet lets act for it. */
  permissions(subWallet: number): Promise<VenusPermissions>;
  /** Takes those permissions back. */
  revokePermissions(subWallet: number, opts?: ActionOptions): Promise<ActionResult>;
}

/** Venus's Comptroller error codes (ComptrollerErrorReporter.Error) that a user can act on. */
const COMPTROLLER_ERRORS: Record<number, string> = {
  3: 'Venus says there is no shortfall',
  4: "Venus says there isn't enough collateral for that",
  8: 'That market is not entered as collateral',
  9: 'Venus does not list that market',
  12: 'Repay the borrow first',
  13: "Venus's price oracle has no price for this market",
  14: 'Venus says that would leave too little collateral',
};
const venusCode = (code: bigint, what: string) => (code === 0n ? null : `${what} refused by Venus: ${COMPTROLLER_ERRORS[Number(code)] ?? `error code ${code}`}`);

/** Venus calls whose uint return is an error code (0 = success). */
const CODED = new Set(['mint', 'mintBehalf', 'redeem', 'redeemUnderlying', 'borrow', 'repayBorrow', 'repayBorrowBehalf', 'exitMarket', 'enterMarkets', 'mintVAI', 'repayVAI']);

const BLOCKS_PER_DAY_FALLBACK = 192_000; // BSC testnet at about 0.45 s a block (Dec 2026)
const apy = (ratePerBlock: bigint, blocksPerDay: number) => ((1 + (Number(ratePerBlock) / 1e18) * blocksPerDay) ** 365 - 1) * 100;
const paused = (bitmap: bigint, action: number) => ((bitmap >> BigInt(action)) & 1n) === 1n;
const capLeft = (cap: bigint, used: bigint, unlimited: (c: bigint) => boolean): bigint | null => (unlimited(cap) ? null : cap > used ? cap - used : 0n);
const BIG = 10n ** 60n;

let blocksPerDay: Promise<number> | undefined;
/** Measured once from block timestamps (testnet block time changes with hard forks). */
function readBlocksPerDay(client: PublicClient): Promise<number> {
  blocksPerDay ??= (async () => {
    try {
      const latest = await client.getBlock();
      const span = 100_000n;
      const old = await client.getBlock({ blockNumber: latest.number - span });
      const secs = Number(latest.timestamp - old.timestamp);
      const v = secs > 0 ? (Number(span) * 86_400) / secs : BLOCKS_PER_DAY_FALLBACK;
      return v > 10_000 && v < 1_000_000 ? v : BLOCKS_PER_DAY_FALLBACK;
    } catch {
      blocksPerDay = undefined;
      return BLOCKS_PER_DAY_FALLBACK;
    }
  })();
  return blocksPerDay;
}

/** Market-wide data for a pool (names no user): one lens call, prices and caps in a multicall. */
async function readPool(client: PublicClient, pool: VenusPoolId): Promise<{ data: VenusMarketData[]; groups: VenusEModeGroup[] }> {
  const list = marketsOf(pool);
  const vTokens = list.map((x) => x.vToken);
  const bpd = await readBlocksPerDay(client);
  const prices = client.multicall({ allowFailure: true, contracts: list.map((x) => ({ address: VENUS_ORACLE, abi: venusOracleAbi, functionName: 'getUnderlyingPrice', args: [x.vToken] }) as const) });
  if (pool === 'core') {
    const [meta, caps, groups] = await Promise.all([
      client.readContract({ address: VENUS_LENS, abi: venusLensAbi, functionName: 'vTokenMetadataAll', args: [vTokens] }),
      client.multicall({
        allowFailure: false,
        contracts: list.flatMap((x) => [
          { address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'borrowCaps', args: [x.vToken] } as const,
          { address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'supplyCaps', args: [x.vToken] } as const,
        ]),
      }),
      readGroups(client),
    ]);
    const px = await prices;
    const data = list.map((x, i): VenusMarketData => {
      const md = meta[i]!;
      const borrowCap = caps[2 * i] as bigint;
      const supplyCap = caps[2 * i + 1] as bigint;
      const supplied = (md.totalSupply * md.exchangeRateCurrent) / 10n ** 18n;
      const borrowCapLeft = borrowCap === 0n ? 0n : capLeft(borrowCap, md.totalBorrows, (c) => c >= BIG);
      const supplyCapLeft = supplyCap === 0n ? 0n : capLeft(supplyCap, supplied, (c) => c >= BIG);
      const base: VenusFactors = { collateralFactor: Number(md.collateralFactorMantissa) / 1e18, liquidationThreshold: Number(md.liquidationThresholdMantissa) / 1e18, borrowAllowed: md.isBorrowAllowed };
      const borrowOpen = md.isListed && !paused(md.pausedActions, ACTION.borrow) && borrowCap > 0n && borrowCapLeft !== 0n;
      const priceOk = px[i]?.status === 'success';
      return {
        id: x.id,
        priceUsd: priceOk ? Number(px[i]!.result) / 10 ** (36 - x.decimals) : 0,
        collateralFactor: base.collateralFactor,
        liquidationThreshold: base.liquidationThreshold,
        supplyApy: apy(md.supplyRatePerBlock, bpd),
        borrowApy: apy(md.borrowRatePerBlock, bpd),
        canBorrow: borrowOpen && base.borrowAllowed && priceOk,
        canSupply: md.isListed && !paused(md.pausedActions, ACTION.mint) && supplyCapLeft !== 0n && priceOk,
        borrowOpen: borrowOpen && priceOk,
        cash: md.totalCash,
        supplyCapLeft,
        borrowCapLeft,
        xvsRewards: md.venusSupplySpeed > 0n || md.venusBorrowSpeed > 0n,
        base,
      };
    });
    return { data, groups };
  }
  const comptroller = VENUS_POOLS[pool].comptroller;
  const [meta, lts] = await Promise.all([
    client.readContract({ address: VENUS_POOL_LENS, abi: poolLensAbi, functionName: 'vTokenMetadataAll', args: [vTokens] }),
    client.multicall({ allowFailure: false, contracts: list.map((x) => ({ address: comptroller, abi: ilComptrollerAbi, functionName: 'markets', args: [x.vToken] }) as const) }),
  ]);
  const px = await prices;
  const unlimited = (c: bigint) => c === maxUint256;
  const data = list.map((x, i): VenusMarketData => {
    const md = meta[i]!;
    const [, cf, lt] = lts[i] as readonly [boolean, bigint, bigint];
    const supplied = (md.totalSupply * md.exchangeRateCurrent) / 10n ** 18n;
    const borrowCapLeft = capLeft(md.borrowCaps, md.totalBorrows, unlimited);
    const supplyCapLeft = capLeft(md.supplyCaps, supplied, unlimited);
    const base: VenusFactors = { collateralFactor: Number(cf) / 1e18, liquidationThreshold: Number(lt) / 1e18, borrowAllowed: true };
    const priceOk = px[i]?.status === 'success';
    const borrowOpen = md.isListed && !paused(md.pausedActions, ACTION.borrow) && borrowCapLeft !== 0n && priceOk;
    return {
      id: x.id,
      priceUsd: priceOk ? Number(px[i]!.result) / 10 ** (36 - x.decimals) : 0,
      collateralFactor: base.collateralFactor,
      liquidationThreshold: base.liquidationThreshold,
      supplyApy: apy(md.supplyRatePerBlockOrTimestamp, bpd),
      borrowApy: apy(md.borrowRatePerBlockOrTimestamp, bpd),
      canBorrow: borrowOpen,
      canSupply: md.isListed && !paused(md.pausedActions, ACTION.mint) && supplyCapLeft !== 0n && priceOk,
      borrowOpen,
      // An isolated pool pays out of cash net of reserves (redeem reverts below that).
      cash: md.totalCash > md.totalReserves ? md.totalCash - md.totalReserves : 0n,
      illiquid: md.totalCash <= md.totalReserves && md.totalBorrows > 0n,
      supplyCapLeft,
      borrowCapLeft,
      xvsRewards: false,
      base,
    };
  });
  return { data, groups: [] };
}

/** The core pool's E-mode groups (Venus's "pools" inside the core pool). */
async function readGroups(client: PublicClient): Promise<VenusEModeGroup[]> {
  const last = Number(await client.readContract({ address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'lastPoolId' }));
  if (!last) return [];
  const ids = Array.from({ length: last }, (_, i) => i + 1);
  const heads = await client.multicall({
    allowFailure: true,
    contracts: ids.flatMap((id) => [
      { address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'pools', args: [BigInt(id)] } as const,
      { address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'getPoolVTokens', args: [BigInt(id)] } as const,
    ]),
  });
  const pairs: { id: number; vToken: Address }[] = [];
  const groups: VenusEModeGroup[] = [];
  ids.forEach((id, i) => {
    const h = heads[2 * i];
    const v = heads[2 * i + 1];
    if (h?.status !== 'success' || v?.status !== 'success') return;
    const [label, active, fallback] = h.result as readonly [string, boolean, boolean];
    groups.push({ id, label, active, fallback, markets: {} });
    for (const t of v.result as readonly Address[]) pairs.push({ id, vToken: t });
  });
  const rows = await client.multicall({ allowFailure: true, contracts: pairs.map((p) => ({ address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'poolMarkets', args: [BigInt(p.id), p.vToken] }) as const) });
  pairs.forEach((p, i) => {
    const r = rows[i];
    if (r?.status !== 'success') return;
    const [listed, cf, , lt, , , borrow] = r.result as readonly [boolean, bigint, boolean, bigint, bigint, bigint, boolean];
    if (!listed) return;
    groups.find((g) => g.id === p.id)!.markets[p.vToken.toLowerCase()] = { collateralFactor: Number(cf) / 1e18, liquidationThreshold: Number(lt) / 1e18, borrowAllowed: borrow };
  });
  return groups;
}

const LEDGER = 'ledger';

export function createVenus(ctx: ProtocolContext): ProtocolAdapter<VenusActions> {
  const cache = new Map<VenusPoolId, { at: number; data: Promise<{ data: VenusMarketData[]; groups: VenusEModeGroup[] }> }>();
  const pool = (p: VenusPoolId) => {
    const c = cache.get(p);
    if (!c || Date.now() - c.at > 60_000) {
      const data = readPool(ctx.sharedClient, p);
      cache.set(p, { at: Date.now(), data });
      data.catch(() => cache.delete(p));
      return data;
    }
    return c.data;
  };

  /** Everything naming the sub-wallet, one unbatched read each: lens balances, entered markets, liquidity (core: E-mode group, VAI debt). */
  async function account(subWallet: number, p: VenusPoolId = 'core'): Promise<VenusAccount> {
    if (!VENUS_POOL_IDS.includes(p)) throw new Error('Unknown Venus pool');
    const me = ctx.address(subWallet);
    const list = marketsOf(p);
    const comptroller = VENUS_POOLS[p].comptroller;
    const core = p === 'core';
    // Everything naming the account in ONE eth_call (Multicall3 on the unbatched client: it names this account only),
    // so the preview needs one round trip through the mixnet instead of six.
    const multicall3 = (ctx.client.chain?.contracts?.multicall3?.address as Address | undefined) ?? MULTICALL3;
    const contracts = [
      core
        ? { address: VENUS_LENS, abi: venusLensAbi, functionName: 'vTokenBalancesAll', args: [list.map((x) => x.vToken), me] }
        : { address: VENUS_POOL_LENS, abi: poolLensAbi, functionName: 'vTokenBalancesAll', args: [list.map((x) => x.vToken), me] },
      { address: comptroller, abi: comptrollerAbi, functionName: 'getAssetsIn', args: [me] },
      { address: comptroller, abi: comptrollerAbi, functionName: 'getAccountLiquidity', args: [me] },
      { address: multicall3, abi: multicall3Abi, functionName: 'getEthBalance', args: [me] },
      ...(core
        ? [
            { address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'userPoolId', args: [me] },
            { address: VENUS_VAI_CONTROLLER, abi: vaiControllerAbi, functionName: 'getVAIRepayAmount', args: [me] },
          ]
        : []),
    ];
    const [{ data, groups }, res, gasReserve] = await Promise.all([
      pool(p),
      ctx.client.multicall({ allowFailure: false, batchSize: 0, contracts } as never) as Promise<unknown[]>,
      ctx.feeReserve(subWallet, 'native').catch(() => GAS_RESERVE),
    ]);
    type LensRow = { tokenBalance: bigint; balanceOfUnderlying: bigint; balanceOf: bigint; borrowBalanceCurrent: bigint; tokenAllowance: bigint };
    const balances = res[0] as readonly LensRow[];
    const assetsIn = res[1] as readonly Address[];
    const liquidity = res[2] as readonly [bigint, bigint, bigint];
    const gas = res[3] as bigint;
    const userPool = core ? (res[4] as bigint) : 0n;
    const vaiDebt = core ? (res[5] as bigint) : 0n;
    const entered = new Set(assetsIn.map((x) => x.toLowerCase()));
    const eMode = Number(userPool);
    const group = groups.find((g) => g.id === eMode);
    const markets: VenusMarket[] = list.map((info, i) => {
      const b = balances[i]!;
      const d = data[i]!;
      return {
        ...info,
        ...d,
        ...(eMode ? inGroup({ ...d, vToken: info.vToken }, group) : {}),
        wallet: b.tokenBalance,
        supplied: b.balanceOfUnderlying,
        vTokens: b.balanceOf,
        borrowed: b.borrowBalanceCurrent,
        allowance: info.underlying ? b.tokenAllowance : maxUint256,
        collateral: entered.has(info.vToken.toLowerCase()),
      };
    });
    return summarize(me, markets, gas, Number(liquidity[2]) / 1e18, Date.now(), { pool: p, vaiDebt, eMode, eModeGroups: groups, gasReserve });
  }

  /** Refuses before the sheet when the account's BNB can't pay for `calls`' gas (plus `value`). */
  async function checkGas(subWallet: number, known: bigint | null, names: string[], value = 0n) {
    // SNAP! pays the fee (the account pays it back in USDC or WBNB), or the gas account does: only BNB it sends must be there.
    const gasless = ctx.gasless(subWallet);
    if (gasless && value === 0n) return;
    const have = known ?? (await bnbOf(subWallet));
    if (gasless) {
      if (have < value) throw new Error(`This needs ${fmt(value, 18, 6)} BNB in the account and it has ${fmt(have, 18, 6)}.`);
      return;
    }
    const price = (await ctx.client.getGasPrice()) * 2n;
    const need = names.reduce((s, n) => s + (GAS[n] ?? 300_000n), 0n) * price + value;
    if (have < need) throw new Error(`Not enough BNB for gas: this needs about ${fmt(need, 18, 6)} BNB and the account has ${fmt(have, 18, 6)}. Fund it again first.`);
  }
  const bnbOf = (subWallet: number) => ctx.client.getBalance({ address: ctx.address(subWallet) });

  /**
   * Runs the whole sequence in one eth_simulateV1 from the sub-wallet before the sheet, and refuses when a call
   * reverts or a Venus call returns a non-zero error code. Skipped when the RPC lacks eth_simulateV1 (each send is
   * still simulated on its own).
   */
  async function dryRun(me: Address, calls: SubWalletCall[]) {
    let results: readonly { status: string; result?: unknown; error?: Error }[];
    try {
      ({ results } = await ctx.client.simulateCalls({
        account: me,
        calls: calls.map((c) => ({ to: c.address, abi: c.abi as Abi, functionName: c.functionName, args: c.args ?? [], value: c.value })) as never,
      }));
    } catch (e) {
      if (e instanceof BaseError && /simulateV1|not (supported|found|available)|-32601|method/i.test(e.message)) return;
      throw new Error(plainError(e));
    }
    results.forEach((r, i) => {
      const c = calls[i]!;
      if (r.status !== 'success') throw new Error(`${c.functionName} would fail: ${r.error ? plainError(r.error) : 'reverted'}`);
      if (!CODED.has(c.functionName)) return;
      const out = r.result as unknown;
      const codes = Array.isArray(out) ? (c.functionName === 'repayVAI' ? [out[0] as bigint] : (out as bigint[])) : typeof out === 'bigint' ? [out] : [];
      for (const code of codes) {
        const msg = venusCode(code, c.functionName);
        if (msg) throw new Error(msg);
      }
    });
  }

  /** Every call of the action as ONE transaction (one sheet, one fee), through ctx.sendCalls. */
  async function run(subWallet: number, calls: SubWalletCall[], intent: SignIntent, opts?: ActionOptions): Promise<Hex[]> {
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? intent };
    try {
      return await sendAll(ctx, subWallet, calls, { ...o, spends: spendsOf(calls) });
    } catch (e) {
      if (passThrough(e)) throw e;
      throw new Error(plainError(e), { cause: e });
    }
  }

  /** Check gas, dry-run, then one sheet and one transaction for every call. */
  async function go(subWallet: number, have: bigint | null, calls: SubWalletCall[], intent: SignIntent, opts?: ActionOptions, value = 0n) {
    await checkGas(subWallet, have, calls.map((c) => (c.functionName === 'mint' && c.value ? 'mintBNB' : c.functionName)), value);
    await dryRun(ctx.address(subWallet), calls);
    return run(subWallet, calls, intent, opts);
  }

  async function record(subWallet: number, marketId: string, ev: Omit<VenusLedgerEvent, 'at'>, position: bigint, all: boolean) {
    try {
      await ctx.store.update<VenusLedger>(LEDGER, {}, (l) => recordEvent(l, ctx.address(subWallet), marketId, { ...ev, at: Date.now() }, position, all));
    } catch {
      // The record is a convenience: never fail an action that went through because it couldn't be written.
    }
  }

  const wallet = (subWallet: number): Wallet => ({ address: ctx.address(subWallet) });
  const refuse = (p: VenusPreview) => {
    if (p.refusal) throw new Error(p.refusal);
  };
  const marketOf = (asset: VenusAsset) => {
    const m = VENUS_MARKETS[asset];
    if (!m) throw new Error('Unknown Venus market');
    return m;
  };
  const checkAddress = (a: Address, me: Address) => {
    if (!isAddress(a, { strict: false })) throw new Error('Enter a valid address (0x followed by 40 hex characters)');
    if (getAddress(a) === getAddress(me)) throw new Error('That is this account: use the normal form');
    return getAddress(a);
  };

  async function vaiState(subWallet: number): Promise<VenusVai> {
    const me = ctx.address(subWallet);
    const usdt = VENUS_MARKETS.USDT!.underlying!;
    const [debt, vaiBal, usdtBal, mintable, isPrime] = await Promise.all([
      ctx.client.readContract({ address: VENUS_VAI_CONTROLLER, abi: vaiControllerAbi, functionName: 'getVAIRepayAmount', args: [me] }),
      ctx.client.readContract({ address: VENUS_VAI, abi: erc20Abi, functionName: 'balanceOf', args: [me] }),
      ctx.client.readContract({ address: usdt, abi: erc20Abi, functionName: 'balanceOf', args: [me] }),
      ctx.client.readContract({ address: VENUS_VAI_CONTROLLER, abi: vaiControllerAbi, functionName: 'getMintableVAI', args: [me] }),
      ctx.client.readContract({ address: VENUS_PRIME, abi: primeAbi, functionName: 'isUserPrimeHolder', args: [me] }),
    ]);
    const s = ctx.sharedClient;
    const [primeOnly, rate, treasury, psmPaused, feeIn, feeOut, preview1, cap, minted] = await s.multicall({
      allowFailure: false,
      contracts: [
        { address: VENUS_VAI_CONTROLLER, abi: vaiControllerAbi, functionName: 'mintEnabledOnlyForPrimeHolder' },
        { address: VENUS_VAI_CONTROLLER, abi: vaiControllerAbi, functionName: 'getVAIRepayRate' },
        { address: VENUS_VAI_CONTROLLER, abi: vaiControllerAbi, functionName: 'treasuryPercent' },
        { address: VENUS_PSM, abi: psmAbi, functionName: 'isPaused' },
        { address: VENUS_PSM, abi: psmAbi, functionName: 'feeIn' },
        { address: VENUS_PSM, abi: psmAbi, functionName: 'feeOut' },
        { address: VENUS_PSM, abi: psmAbi, functionName: 'previewSwapStableForVAI', args: [1_000_000n] },
        { address: VENUS_PSM, abi: psmAbi, functionName: 'vaiMintCap' },
        { address: VENUS_PSM, abi: psmAbi, functionName: 'vaiMinted' },
      ],
    });
    return {
      debt,
      wallet: vaiBal,
      usdt: usdtBal,
      mintable: mintable[0] === 0n ? mintable[1] : 0n,
      primeOnly,
      isPrime,
      repayApr: (Number(rate) / 1e18) * 100,
      mintFeePct: Number(treasury) / 1e16,
      psm: { paused: psmPaused, feeInPct: Number(feeIn) / 100, feeOutPct: Number(feeOut) / 100, vaiPerUsdt: Number(preview1) / 1e18, roomVai: cap > minted ? cap - minted : 0n },
    };
  }

  /** The vaults: XVS Vault pools rewarding XVS, and the VAI Vault. */
  async function vaultsState(subWallet: number): Promise<VenusVaults> {
    const me = ctx.address(subWallet);
    const s = ctx.sharedClient;
    const [n, rate, total, timeBased, primePid, min, period, primePaused, xvsPrice] = await s.multicall({
      allowFailure: false,
      contracts: [
        { address: VENUS_XVS_VAULT, abi: xvsVaultAbi, functionName: 'poolLength', args: [VENUS_XVS] },
        { address: VENUS_XVS_VAULT, abi: xvsVaultAbi, functionName: 'rewardTokenAmountsPerBlockOrSecond', args: [VENUS_XVS] },
        { address: VENUS_XVS_VAULT, abi: xvsVaultAbi, functionName: 'totalAllocPoints', args: [VENUS_XVS] },
        { address: VENUS_XVS_VAULT, abi: xvsVaultAbi, functionName: 'isTimeBased' },
        { address: VENUS_PRIME, abi: parsePid, functionName: 'xvsVaultPoolId' },
        { address: VENUS_PRIME, abi: primeAbi, functionName: 'MINIMUM_STAKED_XVS' },
        { address: VENUS_PRIME, abi: primeAbi, functionName: 'STAKING_PERIOD' },
        { address: VENUS_PRIME, abi: primeAbi, functionName: 'paused' },
        { address: VENUS_ORACLE, abi: venusOracleAbi, functionName: 'getUnderlyingPrice', args: [XVS_VTOKEN] },
      ],
    });
    const pids = Array.from({ length: Number(n) }, (_, i) => BigInt(i));
    const infos = await s.multicall({ allowFailure: false, contracts: pids.map((pid) => ({ address: VENUS_XVS_VAULT, abi: xvsVaultAbi, functionName: 'poolInfos', args: [VENUS_XVS, pid] }) as const) });
    const tokens = [...new Set(infos.map((x) => (x as readonly [Address, ...unknown[]])[0]))];
    const [meta, staked] = await Promise.all([
      s.multicall({
        allowFailure: false,
        contracts: tokens.flatMap((t) => [{ address: t, abi: erc20Abi, functionName: 'symbol' } as const, { address: t, abi: erc20Abi, functionName: 'decimals' } as const]),
      }),
      s.multicall({ allowFailure: false, contracts: tokens.map((t) => ({ address: t, abi: erc20Abi, functionName: 'balanceOf', args: [VENUS_XVS_VAULT] }) as const) }),
    ]);
    const tokenInfo = (t: Address) => {
      const i = tokens.indexOf(t);
      return { symbol: meta[2 * i] as string, decimals: Number(meta[2 * i + 1]), vaultBalance: staked[i] as bigint };
    };
    const xvsUsd = Number(xvsPrice) / 1e18;
    const bpd = await readBlocksPerDay(s);
    const perYear = timeBased ? 365 * 86_400 : bpd * 365;
    // Per pool, naming the sub-wallet: one unbatched read each.
    const mine = await Promise.all(
      pids.map(async (pid) => {
        const [info, reqs, eligible, pending] = await Promise.all([
          ctx.client.readContract({ address: VENUS_XVS_VAULT, abi: xvsVaultAbi, functionName: 'getUserInfo', args: [VENUS_XVS, pid, me] }),
          ctx.client.readContract({ address: VENUS_XVS_VAULT, abi: xvsVaultAbi, functionName: 'getWithdrawalRequests', args: [VENUS_XVS, pid, me] }),
          ctx.client.readContract({ address: VENUS_XVS_VAULT, abi: xvsVaultAbi, functionName: 'getEligibleWithdrawalAmount', args: [VENUS_XVS, pid, me] }),
          ctx.client.readContract({ address: VENUS_XVS_VAULT, abi: xvsVaultAbi, functionName: 'pendingReward', args: [VENUS_XVS, pid, me] }),
        ]);
        return { info, reqs, eligible, pending };
      }),
    );
    const balances = await Promise.all(tokens.map((t) => ctx.client.readContract({ address: t, abi: erc20Abi, functionName: 'balanceOf', args: [me] })));
    const vaults: VenusVault[] = pids.map((pid, i) => {
      const [token, alloc, , , lock] = infos[i] as readonly [Address, bigint, bigint, bigint, bigint];
      const t = tokenInfo(token);
      const u = mine[i]!;
      const [amount, , pendingW] = u.info;
      const yearlyXvs = total > 0n ? (Number(rate) / 1e18) * perYear * (Number(alloc) / Number(total)) : 0;
      const stakeUsd = (Number(t.vaultBalance) / 10 ** t.decimals) * (token === VENUS_XVS ? xvsUsd : 1);
      return {
        id: `xvs:${pid}`,
        name: `XVS Vault (${t.symbol} pool)`,
        token: { symbol: t.symbol, address: token, decimals: t.decimals },
        wallet: balances[tokens.indexOf(token)]!,
        staked: amount - pendingW,
        pending: u.pending,
        lockSeconds: Number(lock),
        requests: u.reqs.map((r) => ({ amount: r.amount, unlockAt: Number(r.lockedUntil) })).filter((r) => r.amount > 0n),
        withdrawable: u.eligible,
        aprPct: stakeUsd > 0 && xvsUsd > 0 ? ((yearlyXvs * xvsUsd) / stakeUsd) * 100 : null,
        prime: pid === primePid,
      };
    });
    // The VAI Vault.
    const [vInfo, vPending, vaiBal] = await Promise.all([
      ctx.client.readContract({ address: VENUS_VAI_VAULT, abi: vaiVaultAbi, functionName: 'userInfo', args: [me] }),
      ctx.client.readContract({ address: VENUS_VAI_VAULT, abi: vaiVaultAbi, functionName: 'pendingXVS', args: [me] }),
      ctx.client.readContract({ address: VENUS_VAI, abi: erc20Abi, functionName: 'balanceOf', args: [me] }),
    ]);
    vaults.push({ id: 'vai', name: 'VAI Vault', token: { symbol: 'VAI', address: VENUS_VAI, decimals: 18 }, wallet: vaiBal, staked: vInfo[0], pending: vPending, lockSeconds: 0, requests: [], withdrawable: 0n, aprPct: null });
    // Prime and votes.
    const [holder, stakedAt, remaining, pendingRaw, delegate, power] = await Promise.all([
      ctx.client.readContract({ address: VENUS_PRIME, abi: primeAbi, functionName: 'isUserPrimeHolder', args: [me] }),
      ctx.client.readContract({ address: VENUS_PRIME, abi: primeAbi, functionName: 'stakedAt', args: [me] }),
      ctx.client.readContract({ address: VENUS_PRIME, abi: primeAbi, functionName: 'claimTimeRemaining', args: [me] }),
      ctx.client.readContract({ address: VENUS_PRIME, abi: primeAbi, functionName: 'getPendingRewards', args: [me] }).catch(() => [] as readonly { vToken: Address; rewardToken: Address; amount: bigint }[]),
      ctx.client.readContract({ address: VENUS_XVS_VAULT, abi: xvsVaultAbi, functionName: 'delegates', args: [me] }),
      ctx.client.readContract({ address: VENUS_XVS_VAULT, abi: xvsVaultAbi, functionName: 'getCurrentVotes', args: [me] }),
    ]);
    const primeVault = vaults.find((v) => v.prime);
    const pending = pendingRaw
      .filter((r) => r.amount > 0n)
      .map((r) => {
        const m = VENUS_MARKET_LIST.find((x) => x.vToken.toLowerCase() === r.vToken.toLowerCase());
        return { vToken: r.vToken, token: r.rewardToken, symbol: m?.symbol ?? 'reward', decimals: m?.decimals ?? 18, amount: r.amount };
      });
    return {
      vaults,
      prime: { holder, stakedAt: Number(stakedAt), remaining: stakedAt > 0n ? Number(remaining) : 0, minimum: min, staked: primeVault?.staked ?? 0n, pending, paused: primePaused, periodSeconds: Number(period) },
      votes: { delegate: /^0x0{40}$/i.test(delegate) ? null : delegate, power: BigInt(power) },
      xvsPriceUsd: xvsUsd,
      at: Date.now(),
    };
  }

  const vaultOf = async (subWallet: number, id: string) => {
    const all = await vaultsState(subWallet);
    const v = all.vaults.find((x) => x.id === id);
    if (!v) throw new Error('Unknown vault');
    return { all, v };
  };
  const pidOf = (v: VenusVault) => BigInt(v.id.slice(4));

  const actions: VenusActions = {
    pools: () => VENUS_POOL_IDS.map((p) => VENUS_POOLS[p]),
    async markets(p = 'core') {
      if (!VENUS_POOL_IDS.includes(p)) throw new Error('Unknown Venus pool');
      // ctx.sharedClient only: market-wide reads naming nobody.
      const { data } = await pool(p);
      return marketsOf(p).map((info, i) => ({ ...info, ...data[i]! }));
    },
    account,
    preview,
    maxBorrow,
    maxWithdraw,
    maxVaiMint,
    liquidationPrices,
    faucetAmount,

    async getTestTokens(subWallet, p, opts) {
      const m = marketOf(p.asset);
      if (!m.faucet || !m.underlying) throw new Error(`${m.symbol} has no test faucet`);
      if (p.amount <= 0n) throw new Error('Enter an amount above zero');
      const me = ctx.address(subWallet);
      const call: SubWalletCall =
        m.faucet === 'allocateTo'
          ? { address: m.underlying, abi: faucetTokenAbi, functionName: 'allocateTo', args: [me, p.amount] }
          : { address: m.underlying, abi: faucetTokenAbi, functionName: 'faucet', args: [p.amount] };
      const hashes = await go(subWallet, null, [call], faucetIntent(m, p.amount, wallet(subWallet)), opts);
      return { hashes, detail: `Got ${fmt(p.amount, m.decimals)} ${m.symbol} (Venus test tokens)` };
    },

    async supply(subWallet, p, opts) {
      const m = marketOf(p.asset);
      const me = ctx.address(subWallet);
      const behalf = p.onBehalfOf ? checkAddress(p.onBehalfOf, me) : undefined;
      if (behalf && !m.underlying) throw new Error('Venus has no supply-on-behalf for native BNB: use WBNB');
      const a = await account(subWallet, m.pool);
      const cur = a.markets.find((x) => x.id === p.asset)!;
      refuse(preview(a, { kind: 'supply', asset: p.asset, amount: p.amount }));
      const enter = !behalf && !!p.collateral && !cur.collateral;
      const calls: SubWalletCall[] = [];
      let wrap = 0n;
      if (m.wrapped && cur.wallet < p.amount) {
        wrap = p.amount - cur.wallet;
        calls.push({ address: WBNB, abi: wethAbi, functionName: 'deposit', value: wrap });
      }
      if (m.underlying) {
        if (cur.allowance < p.amount) calls.push({ address: m.underlying, abi: erc20Abi, functionName: 'approve', args: [m.vToken, p.amount] });
        calls.push(behalf ? { address: m.vToken, abi: vTokenAbi, functionName: 'mintBehalf', args: [behalf, p.amount] } : { address: m.vToken, abi: vTokenAbi, functionName: 'mint', args: [p.amount] });
      } else calls.push({ address: m.vToken, abi: vBnbAbi, functionName: 'mint', value: p.amount });
      if (enter) calls.push({ address: VENUS_POOLS[m.pool].comptroller, abi: comptrollerAbi, functionName: 'enterMarkets', args: [[m.vToken]] });
      const value = m.underlying ? wrap : p.amount;
      const hashes = await go(subWallet, a.gas, calls, supplyIntent(a, p.asset, p.amount, !!p.collateral && !behalf, wallet(subWallet), { wrap, onBehalfOf: behalf }), opts, value);
      await record(subWallet, m.id, { kind: 'supply', amount: p.amount.toString(), hash: hashes.at(-1), for: behalf }, cur.supplied, false);
      return { hashes, detail: behalf ? `Supplied ${fmt(p.amount, m.decimals)} ${m.symbol} for ${short(behalf)}` : `Supplied ${fmt(p.amount, m.decimals)} ${m.symbol}${enter ? ' as collateral' : ''}` };
    },

    async withdraw(subWallet, p, opts) {
      const m = marketOf(p.asset);
      const a = await account(subWallet, m.pool);
      const cur = a.markets.find((x) => x.id === p.asset)!;
      if (cur.supplied === 0n) throw new Error(`No ${m.symbol} is supplied`);
      const all = p.amount === 'all' || p.amount >= cur.supplied;
      const amount = all ? cur.supplied : (p.amount as bigint);
      refuse(preview(a, { kind: 'withdraw', asset: p.asset, amount }));
      const abi = m.underlying ? vTokenAbi : vBnbAbi;
      const call: SubWalletCall = all ? { address: m.vToken, abi, functionName: 'redeem', args: [cur.vTokens] } : { address: m.vToken, abi, functionName: 'redeemUnderlying', args: [amount] };
      const hashes = await go(subWallet, a.gas, [call], withdrawIntent(a, p.asset, amount, all, wallet(subWallet)), opts);
      await record(subWallet, m.id, { kind: 'withdraw', amount: amount.toString(), hash: hashes[0] }, cur.supplied, all);
      return { hashes, detail: `Withdrew ${all ? 'all ' : ''}${fmt(amount, m.decimals)} ${m.symbol}` };
    },

    async setCollateral(subWallet, p, opts) {
      const m = marketOf(p.asset);
      const a = await account(subWallet, m.pool);
      const cur = a.markets.find((x) => x.id === p.asset)!;
      if (cur.collateral === p.enabled) return { hashes: [], detail: `${m.symbol} is already ${p.enabled ? 'collateral' : 'not collateral'}` };
      refuse(preview(a, { kind: 'collateral', asset: p.asset, enabled: p.enabled }));
      const comptroller = VENUS_POOLS[m.pool].comptroller;
      const call: SubWalletCall = p.enabled
        ? { address: comptroller, abi: comptrollerAbi, functionName: 'enterMarkets', args: [[m.vToken]] }
        : { address: comptroller, abi: comptrollerAbi, functionName: 'exitMarket', args: [m.vToken] };
      const hashes = await go(subWallet, a.gas, [call], collateralIntent(a, p.asset, p.enabled, wallet(subWallet)), opts);
      return { hashes, detail: p.enabled ? `${m.symbol} is now collateral` : `${m.symbol} is no longer collateral` };
    },

    async borrow(subWallet, p, opts) {
      const m = marketOf(p.asset);
      const me = ctx.address(subWallet);
      const a = await account(subWallet, m.pool);
      const cur = a.markets.find((x) => x.id === p.asset)!;
      refuse(preview(a, { kind: 'borrow', asset: p.asset, amount: p.amount }));
      // Venus's own check: refuse if the borrow would leave a shortfall.
      const [, liq, shortfall] = await ctx.client.readContract({ address: VENUS_POOLS[m.pool].comptroller, abi: comptrollerAbi, functionName: 'getHypotheticalAccountLiquidity', args: [me, m.vToken, 0n, p.amount] });
      if (shortfall > 0n || liq === 0n) throw new Error("Venus says there isn't enough collateral for that borrow");
      const call: SubWalletCall = { address: m.vToken, abi: m.underlying ? vTokenAbi : vBnbAbi, functionName: 'borrow', args: [p.amount] };
      const hashes = await go(subWallet, a.gas, [call], borrowIntent(a, p.asset, p.amount, wallet(subWallet)), opts);
      await record(subWallet, m.id, { kind: 'borrow', amount: p.amount.toString(), hash: hashes[0] }, cur.borrowed, false);
      return { hashes, detail: `Borrowed ${fmt(p.amount, m.decimals)} ${m.symbol}` };
    },

    async repay(subWallet, p, opts) {
      const m = marketOf(p.asset);
      const me = ctx.address(subWallet);
      const behalf = p.onBehalfOf ? checkAddress(p.onBehalfOf, me) : undefined;
      const a = await account(subWallet, m.pool);
      const cur = a.markets.find((x) => x.id === p.asset)!;
      const debt = behalf ? await actions.debtOf(behalf, p.asset) : cur.borrowed;
      if (debt === 0n) throw new Error(behalf ? `${short(behalf)} owes no ${m.symbol} in this pool` : `Nothing to repay: no ${m.symbol} is borrowed`);
      const all = p.amount === 'all' || p.amount >= debt;
      const amount = all ? debt : (p.amount as bigint);
      if (amount <= 0n) throw new Error('Enter an amount above zero');
      const calls: SubWalletCall[] = [];
      let topUp = 0n;
      if (m.underlying) {
        const need = all ? amount + repayBuffer(amount) : amount;
        if (cur.wallet < need) {
          if (!m.faucet || !all) throw new Error(`This account has only ${fmt(cur.wallet, m.decimals)} ${m.symbol}`);
          topUp = need - cur.wallet;
          calls.push(
            m.faucet === 'allocateTo'
              ? { address: m.underlying, abi: faucetTokenAbi, functionName: 'allocateTo', args: [me, topUp] }
              : { address: m.underlying, abi: faucetTokenAbi, functionName: 'faucet', args: [topUp] },
          );
        }
        if (cur.allowance < need) calls.push({ address: m.underlying, abi: erc20Abi, functionName: 'approve', args: [m.vToken, need] });
        calls.push(
          behalf
            ? { address: m.vToken, abi: vTokenAbi, functionName: 'repayBorrowBehalf', args: [behalf, all ? maxUint256 : amount] }
            : { address: m.vToken, abi: vTokenAbi, functionName: 'repayBorrow', args: [all ? maxUint256 : amount] },
        );
      } else {
        // vBNB refunds nothing, so repay exactly what is owed now.
        if (cur.wallet < amount) throw new Error(`This account has only ${fmt(cur.wallet, 18)} BNB`);
        calls.push(behalf ? { address: m.vToken, abi: vBnbAbi, functionName: 'repayBorrowBehalf', args: [behalf], value: amount } : { address: m.vToken, abi: vBnbAbi, functionName: 'repayBorrow', value: amount });
      }
      const hashes = await go(subWallet, a.gas, calls, repayIntent(a, p.asset, amount, all, topUp, wallet(subWallet), behalf), opts, m.underlying ? 0n : amount);
      await record(subWallet, m.id, { kind: 'repay', amount: amount.toString(), hash: hashes.at(-1), for: behalf }, cur.borrowed, all);
      return { hashes, detail: behalf ? `Repaid ${all ? 'all ' : ''}${fmt(amount, m.decimals)} ${m.symbol} for ${short(behalf)}` : `Repaid ${all ? 'all ' : ''}${fmt(amount, m.decimals)} ${m.symbol}` };
    },

    async debtOf(borrower, asset) {
      const m = marketOf(asset);
      if (!isAddress(borrower, { strict: false })) throw new Error('Enter a valid address');
      // Names the other address alone, on the unbatched client.
      return ctx.client.readContract({ address: m.vToken, abi: m.underlying ? vTokenAbi : vBnbAbi, functionName: 'borrowBalanceStored', args: [getAddress(borrower)] });
    },

    async unwrap(subWallet, p, opts) {
      if (p.amount <= 0n) throw new Error('Enter an amount above zero');
      const me = ctx.address(subWallet);
      const have = await ctx.client.readContract({ address: WBNB, abi: erc20Abi, functionName: 'balanceOf', args: [me] });
      if (p.amount > have) throw new Error(`This account has only ${fmt(have, 18)} WBNB`);
      const call: SubWalletCall = { address: WBNB, abi: wethAbi, functionName: 'withdraw', args: [p.amount] };
      const hashes = await go(subWallet, null, [call], unwrapIntent(p.amount, wallet(subWallet)), opts);
      return { hashes, detail: `Unwrapped ${fmt(p.amount, 18)} WBNB` };
    },

    async setEMode(subWallet, p, opts) {
      const a = await account(subWallet, 'core');
      refuse(previewEMode(a, p.group));
      const call: SubWalletCall = { address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'enterPool', args: [BigInt(p.group)] };
      const hashes = await go(subWallet, a.gas, [call], eModeIntent(a, p.group, wallet(subWallet)), opts);
      const g = a.eModeGroups.find((x) => x.id === p.group);
      return { hashes, detail: p.group === 0 ? 'Left E-mode' : `${g?.label} E-mode is on` };
    },

    async rewards(subWallet, p) {
      const me = ctx.address(subWallet);
      if (p === 'core') {
        const r = await ctx.client.readContract({ address: VENUS_LENS, abi: venusLensAbi, functionName: 'pendingRewards', args: [me, VENUS_COMPTROLLER] });
        const held = await ctx.sharedClient.readContract({ address: VENUS_XVS, abi: erc20Abi, functionName: 'balanceOf', args: [VENUS_COMPTROLLER] });
        const markets = r.pendingRewards.filter((x) => x.amount > 0n).map((x) => getAddress(x.vTokenAddress));
        return { pool: p, items: [{ distributor: VENUS_COMPTROLLER, token: VENUS_XVS, symbol: 'XVS', decimals: 18, amount: r.totalRewards, funded: held >= r.totalRewards && held > 0n, markets }], at: Date.now() };
      }
      const list = await ctx.client.readContract({ address: VENUS_POOL_LENS, abi: poolLensAbi, functionName: 'getPendingRewards', args: [me, VENUS_POOLS[p].comptroller] });
      const tokens = [...new Set(list.map((x) => x.rewardTokenAddress))];
      const info = await ctx.sharedClient.multicall({
        allowFailure: false,
        contracts: [
          ...tokens.flatMap((t) => [{ address: t, abi: erc20Abi, functionName: 'symbol' } as const, { address: t, abi: erc20Abi, functionName: 'decimals' } as const]),
          ...list.map((x) => ({ address: x.rewardTokenAddress, abi: erc20Abi, functionName: 'balanceOf', args: [x.distributorAddress] }) as const),
        ],
      });
      const items = list.map((x, i): VenusRewardItem => {
        const t = tokens.indexOf(x.rewardTokenAddress);
        const held = info[2 * tokens.length + i] as bigint;
        return { distributor: x.distributorAddress, token: x.rewardTokenAddress, symbol: info[2 * t] as string, decimals: Number(info[2 * t + 1]), amount: x.totalRewards, funded: held >= x.totalRewards };
      });
      return { pool: p, items, at: Date.now() };
    },

    async claimRewards(subWallet, p, opts) {
      const me = ctx.address(subWallet);
      const r = await actions.rewards(subWallet, p.pool);
      const due = r.items.filter((x) => x.amount > 0n);
      if (!due.length) throw new Error('No rewards to claim yet');
      const calls: SubWalletCall[] =
        p.pool === 'core'
          ? [{ address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'claimVenus', args: [me, claimMarkets(due[0]!.markets, await account(subWallet, 'core'))] }]
          : due.map((x) => ({ address: x.distributor, abi: rewardsDistributorAbi, functionName: 'claimRewardToken', args: [me] }));
      const hashes = await go(subWallet, null, calls, claimIntent(r, wallet(subWallet)), opts);
      const paid = due.filter((x) => x.funded);
      return { hashes, detail: paid.length ? `Claimed ${paid.map((x) => `${tiny(x.amount, x.decimals)} ${x.symbol}`).join(', ')}` : "Claimed: Venus's testnet reward pot is empty, so nothing was paid" };
    },

    vai: vaiState,

    async mintVai(subWallet, p, opts) {
      const [a, v] = await Promise.all([account(subWallet, 'core'), vaiState(subWallet)]);
      refuse(previewVai(a, { kind: 'vai-mint', amount: p.amount }, { mintable: v.mintable, primeOnly: v.primeOnly, isPrime: v.isPrime, wallet: v.wallet }));
      const call: SubWalletCall = { address: VENUS_VAI_CONTROLLER, abi: vaiControllerAbi, functionName: 'mintVAI', args: [p.amount] };
      const hashes = await go(subWallet, a.gas, [call], vaiMintIntent(a, p.amount, v.mintFeePct, wallet(subWallet)), opts);
      return { hashes, detail: `Minted ${fmt(p.amount, 18)} VAI` };
    },

    async repayVai(subWallet, p, opts) {
      const [a, v] = await Promise.all([account(subWallet, 'core'), vaiState(subWallet)]);
      if (v.debt === 0n) throw new Error('No VAI to repay');
      const all = p.amount === 'all' || p.amount >= v.debt;
      const amount = all ? v.debt : (p.amount as bigint);
      const need = all ? amount + repayBuffer(amount) : amount;
      if (v.wallet < (all ? amount : need)) throw new Error(`This account has only ${fmt(v.wallet, 18)} VAI: get more from the Peg Stability Module`);
      const pay = all ? (v.wallet < need ? v.wallet : need) : amount;
      const me = ctx.address(subWallet);
      const allowance = await ctx.client.readContract({ address: VENUS_VAI, abi: erc20Abi, functionName: 'allowance', args: [me, VENUS_VAI_CONTROLLER] });
      const calls: SubWalletCall[] = [];
      if (allowance < pay) calls.push({ address: VENUS_VAI, abi: erc20Abi, functionName: 'approve', args: [VENUS_VAI_CONTROLLER, pay] });
      calls.push({ address: VENUS_VAI_CONTROLLER, abi: vaiControllerAbi, functionName: 'repayVAI', args: [pay] });
      const hashes = await go(subWallet, a.gas, calls, vaiRepayIntent(a, amount, all, wallet(subWallet)), opts);
      return { hashes, detail: `Repaid ${all ? 'all ' : ''}${fmt(amount, 18)} VAI` };
    },

    async swapPsm(subWallet, p, opts) {
      if (p.usdt <= 0n) throw new Error('Enter an amount above zero');
      const me = ctx.address(subWallet);
      const v = await vaiState(subWallet);
      if (v.psm.paused) throw new Error("Venus has paused the Peg Stability Module");
      const usdtToken = VENUS_MARKETS.USDT!.underlying!;
      let vai: bigint;
      const calls: SubWalletCall[] = [];
      if (p.direction === 'toVai') {
        if (p.usdt > v.usdt) throw new Error(`This account has only ${fmt(v.usdt, 6)} USDT: get test USDT first`);
        vai = await ctx.client.readContract({ address: VENUS_PSM, abi: psmAbi, functionName: 'previewSwapStableForVAI', args: [p.usdt] });
        if (vai > v.psm.roomVai) throw new Error(`The module can mint only ${fmt(v.psm.roomVai, 18)} more VAI`);
        const allowance = await ctx.client.readContract({ address: usdtToken, abi: erc20Abi, functionName: 'allowance', args: [me, VENUS_PSM] });
        if (allowance < p.usdt) calls.push({ address: usdtToken, abi: erc20Abi, functionName: 'approve', args: [VENUS_PSM, p.usdt] });
        calls.push({ address: VENUS_PSM, abi: psmAbi, functionName: 'swapStableForVAI', args: [me, p.usdt] });
      } else {
        vai = await ctx.client.readContract({ address: VENUS_PSM, abi: psmAbi, functionName: 'previewSwapVAIForStable', args: [p.usdt] });
        if (vai > v.wallet) throw new Error(`That needs ${fmt(vai, 18)} VAI and this account has ${fmt(v.wallet, 18)}`);
        const allowance = await ctx.client.readContract({ address: VENUS_VAI, abi: erc20Abi, functionName: 'allowance', args: [me, VENUS_PSM] });
        if (allowance < vai) calls.push({ address: VENUS_VAI, abi: erc20Abi, functionName: 'approve', args: [VENUS_PSM, vai] });
        calls.push({ address: VENUS_PSM, abi: psmAbi, functionName: 'swapVAIForStable', args: [me, p.usdt] });
      }
      const hashes = await go(subWallet, null, calls, psmIntent(p.direction, p.usdt, vai, p.direction === 'toVai' ? v.psm.feeInPct : v.psm.feeOutPct, wallet(subWallet)), opts);
      return { hashes, detail: p.direction === 'toVai' ? `Swapped ${fmt(p.usdt, 6)} USDT for ${fmt(vai, 18)} VAI` : `Swapped ${fmt(vai, 18)} VAI for ${fmt(p.usdt, 6)} USDT` };
    },

    vaults: vaultsState,

    async vaultStake(subWallet, p, opts) {
      const { v } = await vaultOf(subWallet, p.vault);
      if (p.amount <= 0n) throw new Error('Enter an amount above zero');
      if (p.amount > v.wallet) throw new Error(`This account has only ${fmt(v.wallet, v.token.decimals)} ${v.token.symbol}`);
      const me = ctx.address(subWallet);
      const target = v.id === 'vai' ? VENUS_VAI_VAULT : VENUS_XVS_VAULT;
      const allowance = await ctx.client.readContract({ address: v.token.address, abi: erc20Abi, functionName: 'allowance', args: [me, target] });
      const calls: SubWalletCall[] = [];
      if (allowance < p.amount) calls.push({ address: v.token.address, abi: erc20Abi, functionName: 'approve', args: [target, p.amount] });
      calls.push(v.id === 'vai' ? { address: VENUS_VAI_VAULT, abi: vaiVaultAbi, functionName: 'deposit', args: [p.amount] } : { address: VENUS_XVS_VAULT, abi: xvsVaultAbi, functionName: 'deposit', args: [VENUS_XVS, pidOf(v), p.amount] });
      const hashes = await go(subWallet, null, calls, vaultStakeIntent(v, p.amount, wallet(subWallet)), opts);
      return { hashes, detail: `Staked ${fmt(p.amount, v.token.decimals)} ${v.token.symbol} in the ${v.name}` };
    },

    async vaultWithdraw(subWallet, p, opts) {
      const { v } = await vaultOf(subWallet, p.vault);
      if (p.amount <= 0n) throw new Error('Enter an amount above zero');
      if (p.amount > v.staked) throw new Error(`Only ${fmt(v.staked, v.token.decimals)} ${v.token.symbol} is staked`);
      const vai = v.id === 'vai';
      const call: SubWalletCall = vai
        ? { address: VENUS_VAI_VAULT, abi: vaiVaultAbi, functionName: 'withdraw', args: [p.amount] }
        : { address: VENUS_XVS_VAULT, abi: xvsVaultAbi, functionName: 'requestWithdrawal', args: [VENUS_XVS, pidOf(v), p.amount] };
      const hashes = await go(subWallet, null, [call], vaultWithdrawIntent(v, p.amount, vai ? 'withdraw' : 'request', wallet(subWallet)), opts);
      return { hashes, detail: vai ? `Withdrew ${fmt(p.amount, 18)} VAI from the VAI Vault` : `Requested ${fmt(p.amount, v.token.decimals)} ${v.token.symbol}: withdraw it in ${durationText(v.lockSeconds)}` };
    },

    async vaultExecute(subWallet, p, opts) {
      const { v } = await vaultOf(subWallet, p.vault);
      if (v.id === 'vai') throw new Error('The VAI Vault pays out at once: use Withdraw');
      if (v.withdrawable === 0n) {
        const next = v.requests.map((r) => r.unlockAt).sort((x, y) => x - y)[0];
        throw new Error(next ? `Nothing unlocked yet: the next request unlocks in ${durationText(Math.max(0, next - Math.floor(Date.now() / 1000)))}` : 'No withdrawal requested');
      }
      const call: SubWalletCall = { address: VENUS_XVS_VAULT, abi: xvsVaultAbi, functionName: 'executeWithdrawal', args: [VENUS_XVS, pidOf(v)] };
      const hashes = await go(subWallet, null, [call], vaultWithdrawIntent(v, v.withdrawable, 'execute', wallet(subWallet)), opts);
      return { hashes, detail: `Withdrew ${fmt(v.withdrawable, v.token.decimals)} ${v.token.symbol} from the ${v.name}` };
    },

    async vaultClaim(subWallet, p, opts) {
      const { v } = await vaultOf(subWallet, p.vault);
      if (v.pending === 0n) throw new Error('No XVS earned yet');
      const me = ctx.address(subWallet);
      const call: SubWalletCall = v.id === 'vai' ? { address: VENUS_VAI_VAULT, abi: vaiVaultAbi, functionName: 'claim' } : { address: VENUS_XVS_VAULT, abi: xvsVaultAbi, functionName: 'claim', args: [me, VENUS_XVS, pidOf(v)] };
      const hashes = await go(subWallet, null, [call], vaultClaimIntent(v, wallet(subWallet)), opts);
      return { hashes, detail: `Claimed ${tiny(v.pending, 18)} XVS` };
    },

    async delegateVotes(subWallet, p, opts) {
      const me = ctx.address(subWallet);
      if (!isAddress(p.to, { strict: false })) throw new Error('Enter a valid address');
      const to = getAddress(p.to);
      const power = await ctx.client.readContract({ address: VENUS_XVS_VAULT, abi: xvsVaultAbi, functionName: 'getCurrentVotes', args: [me] });
      const call: SubWalletCall = { address: VENUS_XVS_VAULT, abi: xvsVaultAbi, functionName: 'delegate', args: [to] };
      const hashes = await go(subWallet, null, [call], delegateIntent(to, to === getAddress(me), BigInt(power), wallet(subWallet)), opts);
      return { hashes, detail: to === getAddress(me) ? 'This account now votes with its own XVS' : `Votes delegated to ${short(to)}` };
    },

    async primeStart(subWallet, opts) {
      const s = await vaultsState(subWallet);
      if (s.prime.holder) throw new Error('This account already holds Prime');
      if (s.prime.staked < s.prime.minimum) throw new Error(`Prime needs ${fmt(s.prime.minimum, 18)} XVS staked in the XVS Vault; this account has ${fmt(s.prime.staked, 18)}`);
      if (s.prime.stakedAt) throw new Error('The Prime countdown is already running');
      const call: SubWalletCall = { address: VENUS_PRIME, abi: primeAbi, functionName: 'xvsUpdated', args: [ctx.address(subWallet)] };
      const hashes = await go(subWallet, null, [call], primeIntent('start', wallet(subWallet)), opts);
      return { hashes, detail: `Prime countdown started: claim it in ${durationText(s.prime.periodSeconds)}` };
    },

    async primeClaim(subWallet, opts) {
      const s = await vaultsState(subWallet);
      if (s.prime.holder) throw new Error('This account already holds Prime');
      if (!s.prime.stakedAt) throw new Error(`Stake ${fmt(s.prime.minimum, 18)} XVS in the XVS Vault first, then start the countdown`);
      if (s.prime.remaining > 0) throw new Error(`Prime can be claimed in ${durationText(s.prime.remaining)}`);
      const call: SubWalletCall = { address: VENUS_PRIME, abi: primeAbi, functionName: 'claim' };
      const hashes = await go(subWallet, null, [call], primeIntent('claim', wallet(subWallet)), opts);
      return { hashes, detail: 'This account now holds Venus Prime' };
    },

    async primeClaimInterest(subWallet, p, opts) {
      const s = await vaultsState(subWallet);
      const r = s.prime.pending.find((x) => x.vToken.toLowerCase() === p.vToken.toLowerCase());
      if (!r) throw new Error('No Prime interest on that market');
      const call: SubWalletCall = { address: VENUS_PRIME, abi: primeAbi, functionName: 'claimInterest', args: [getAddress(p.vToken)] };
      const hashes = await go(subWallet, null, [call], primeIntent('interest', wallet(subWallet), { symbol: r.symbol, amount: fmt(r.amount, r.decimals, 6) }), opts);
      return { hashes, detail: `Claimed ${fmt(r.amount, r.decimals, 6)} ${r.symbol} of Prime interest` };
    },

    async proposals(subWallet) {
      const s = ctx.sharedClient;
      const count = Number(await s.readContract({ address: VENUS_GOVERNOR, abi: governorAbi, functionName: 'proposalCount' }));
      const ids = Array.from({ length: Math.min(5, count) }, (_, i) => count - i);
      const rows = await s.multicall({
        allowFailure: false,
        contracts: ids.flatMap((id) => [
          { address: VENUS_GOVERNOR, abi: governorAbi, functionName: 'state', args: [BigInt(id)] } as const,
          { address: VENUS_GOVERNOR, abi: governorAbi, functionName: 'proposals', args: [BigInt(id)] } as const,
        ]),
      });
      // Titles from Venus's API: a list request that names no user (the public route).
      const titles = new Map<number, string>();
      try {
        const r = await ctx.json<{ result?: { proposalId?: number | string; description?: string }[] }>('public', `${VENUS_API}/governance/proposals?limit=5`, { timeoutMs: 30_000 });
        for (const x of r.result ?? []) {
          let t = '';
          try {
            t = (JSON.parse(x.description ?? '') as { title?: string }).title ?? '';
          } catch {
            t = (x.description ?? '').split('\n')[0] ?? '';
          }
          if (x.proposalId !== undefined) titles.set(Number(x.proposalId), t.replace(/^#\s*/, '').slice(0, 140));
        }
      } catch {}
      const me = ctx.address(subWallet);
      return Promise.all(
        ids.map(async (id, i): Promise<VenusProposal> => {
          const st = PROPOSAL_STATES[Number(rows[2 * i])] ?? 'Pending';
          const p = rows[2 * i + 1] as readonly [bigint, Address, bigint, bigint, bigint, bigint, bigint, bigint, boolean, boolean, number];
          let voted: VenusProposal['voted'];
          if (st === 'Active') {
            const rc = await ctx.client.readContract({ address: VENUS_GOVERNOR, abi: governorAbi, functionName: 'getReceipt', args: [BigInt(id), me] });
            if (rc.hasVoted) voted = { support: rc.support as 0 | 1 | 2, votes: BigInt(rc.votes) };
          }
          return { id, title: titles.get(id) || `Proposal ${id}`, state: st, endBlock: Number(p[4]), forVotes: p[5], againstVotes: p[6], abstainVotes: p[7], voted };
        }),
      );
    },

    async vote(subWallet, p, opts) {
      const list = await actions.proposals(subWallet);
      const prop = list.find((x) => x.id === p.proposalId);
      if (!prop) throw new Error('Unknown proposal');
      if (prop.state !== 'Active') throw new Error(`Proposal ${prop.id} is ${prop.state.toLowerCase()}: only active proposals take votes`);
      if (prop.voted) throw new Error('This account already voted on it');
      const me = ctx.address(subWallet);
      const power = await ctx.client.readContract({ address: VENUS_XVS_VAULT, abi: xvsVaultAbi, functionName: 'getCurrentVotes', args: [me] });
      const call: SubWalletCall = { address: VENUS_GOVERNOR, abi: governorAbi, functionName: 'castVote', args: [BigInt(p.proposalId), p.support] };
      const hashes = await go(subWallet, null, [call], voteIntent(prop, p.support, BigInt(power), wallet(subWallet)), opts);
      return { hashes, detail: `Voted ${['Against', 'For', 'Abstain'][p.support]} on proposal ${p.proposalId}` };
    },

    previewBoost: (a, asset, seed, flash) => previewBoost(a, asset, seed, flash),
    maxBoost,
    previewUnboost,

    async permissions(subWallet) {
      const me = ctx.address(subWallet);
      const [leverage, gateway] = await Promise.all([
        ctx.client.readContract({ address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'approvedDelegates', args: [me, VENUS_LEVERAGE] }),
        ctx.client.readContract({ address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'approvedDelegates', args: [me, VENUS_COLLATERAL_GATEWAY] }),
      ]);
      return { leverage, gateway };
    },

    async boost(subWallet, p, opts) {
      const m = marketOf(p.asset);
      const me = ctx.address(subWallet);
      const a = await account(subWallet, 'core');
      // Part of the sub-wallet's action: on the unbatched client, not batched with the main account's reads.
      const [enabled, fee] = await Promise.all([
        ctx.client.readContract({ address: m.vToken, abi: vTokenAbi, functionName: 'isFlashLoanEnabled' }),
        ctx.client.readContract({ address: m.vToken, abi: vTokenAbi, functionName: 'flashLoanFeeMantissa' }),
      ]);
      if (!enabled) throw new Error(`Venus hasn't turned on flash loans for ${m.symbol}, so it can't be boosted`);
      refuse(previewBoost(a, p.asset, p.seed, p.flash, fee));
      const perms = await actions.permissions(subWallet);
      const cur = a.markets.find((x) => x.id === p.asset)!;
      const calls: SubWalletCall[] = [];
      if (!perms.leverage) calls.push({ address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'updateDelegate', args: [VENUS_LEVERAGE, true] });
      if (p.seed > 0n) {
        const allowance = await ctx.client.readContract({ address: m.underlying!, abi: erc20Abi, functionName: 'allowance', args: [me, VENUS_LEVERAGE] });
        if (allowance < p.seed) calls.push({ address: m.underlying!, abi: erc20Abi, functionName: 'approve', args: [VENUS_LEVERAGE, p.seed] });
      }
      calls.push({ address: VENUS_LEVERAGE, abi: leverageAbi, functionName: 'enterSingleAssetLeverage', args: [m.vToken, p.seed, p.flash] });
      const hashes = await go(subWallet, a.gas, calls, boostIntent(a, p.asset, p.seed, p.flash, wallet(subWallet), { delegate: !perms.leverage }), opts);
      await record(subWallet, m.id, { kind: 'supply', amount: (p.seed + p.flash).toString(), hash: hashes.at(-1) }, cur.supplied, false);
      await record(subWallet, m.id, { kind: 'borrow', amount: p.flash.toString(), hash: hashes.at(-1) }, cur.borrowed, false);
      return { hashes, detail: `Boosted ${m.symbol}: supplied ${fmt(p.seed + p.flash, m.decimals)}, borrowed ${fmt(p.flash, m.decimals)}` };
    },

    async unboost(subWallet, p, opts) {
      const m = marketOf(p.asset);
      const a = await account(subWallet, 'core');
      refuse(previewUnboost(a, p.asset));
      const cur = a.markets.find((x) => x.id === p.asset)!;
      const perms = await actions.permissions(subWallet);
      const calls: SubWalletCall[] = [];
      if (!perms.leverage) calls.push({ address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'updateDelegate', args: [VENUS_LEVERAGE, true] });
      // A little over the debt for interest to the block; the manager repays at most the debt and returns the rest.
      calls.push({ address: VENUS_LEVERAGE, abi: leverageAbi, functionName: 'exitSingleAssetLeverage', args: [m.vToken, cur.borrowed + repayBuffer(cur.borrowed)] });
      const hashes = await go(subWallet, a.gas, calls, unboostIntent(a, p.asset, wallet(subWallet), { delegate: !perms.leverage }), opts);
      await record(subWallet, m.id, { kind: 'repay', amount: cur.borrowed.toString(), hash: hashes.at(-1) }, cur.borrowed, true);
      await record(subWallet, m.id, { kind: 'withdraw', amount: cur.borrowed.toString(), hash: hashes.at(-1) }, cur.supplied, false);
      return { hashes, detail: `Closed the ${m.symbol} Boost: repaid ${fmt(cur.borrowed, m.decimals)}` };
    },

    async hubQuote(asset, p) {
      const m = marketOf(asset);
      if (!m.hub || !m.underlying) throw new Error(`${m.symbol} isn't a Liquidity Hub market`);
      if (p.assets !== undefined) return ctx.sharedClient.readContract({ address: m.underlying, abi: hubAbi, functionName: 'previewDeposit', args: [p.assets] });
      return ctx.sharedClient.readContract({ address: m.underlying, abi: hubAbi, functionName: 'previewRedeem', args: [p.shares ?? 0n] });
    },

    async hubDeposit(subWallet, p, opts) {
      const m = marketOf(p.asset);
      if (!m.hub) throw new Error(`${m.symbol} isn't a Liquidity Hub market`);
      if (p.amount <= 0n) throw new Error('Enter an amount above zero');
      const me = ctx.address(subWallet);
      const a = await account(subWallet, 'core');
      const cur = a.markets.find((x) => x.id === p.asset)!;
      const [have, allowance, shares] = await Promise.all([
        ctx.client.readContract({ address: m.hub.asset, abi: erc20Abi, functionName: 'balanceOf', args: [me] }),
        ctx.client.readContract({ address: m.hub.asset, abi: erc20Abi, functionName: 'allowance', args: [me, VENUS_COLLATERAL_GATEWAY] }),
        actions.hubQuote(p.asset, { assets: p.amount }),
      ]);
      if (p.amount > have) throw new Error(`This account has only ${fmt(have, m.hub.decimals)} ${m.hub.symbol}`);
      // Venus's supply rules for the shares the hub will mint (they never sit in the wallet).
      refuse(preview({ ...a, markets: a.markets.map((x) => (x.id === p.asset ? { ...x, wallet: x.wallet + shares } : x)) }, { kind: 'supply', asset: p.asset, amount: shares }));
      const enter = !!p.collateral && !cur.collateral;
      const calls: SubWalletCall[] = [];
      if (allowance < p.amount) calls.push({ address: m.hub.asset, abi: erc20Abi, functionName: 'approve', args: [VENUS_COLLATERAL_GATEWAY, p.amount] });
      // 0.5% under the quote: the hub's share price moves only with its yield.
      calls.push({ address: VENUS_COLLATERAL_GATEWAY, abi: gatewayAbi, functionName: 'supplyFromWallet', args: [p.amount, m.vToken, (shares * 995n) / 1000n] });
      if (enter) calls.push({ address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'enterMarkets', args: [[m.vToken]] });
      const hashes = await go(subWallet, a.gas, calls, hubDepositIntent(a, p.asset, p.amount, shares, enter, wallet(subWallet)), opts);
      await record(subWallet, m.id, { kind: 'supply', amount: shares.toString(), hash: hashes.find((_, i) => calls[i]!.functionName === 'supplyFromWallet') }, cur.supplied, false);
      return { hashes, detail: `Put ${fmt(p.amount, m.hub.decimals)} ${m.hub.symbol} in the Liquidity Hub${enter ? ' as collateral' : ''}` };
    },

    async hubWithdraw(subWallet, p, opts) {
      const m = marketOf(p.asset);
      if (!m.hub) throw new Error(`${m.symbol} isn't a Liquidity Hub market`);
      const a = await account(subWallet, 'core');
      const cur = a.markets.find((x) => x.id === p.asset)!;
      const total = cur.supplied + cur.wallet;
      if (total === 0n) throw new Error('Nothing in the Liquidity Hub');
      const all = p.shares === 'all' || p.shares >= total;
      const shares = all ? total : (p.shares as bigint);
      // Shares in the wallet go first; only the rest comes out of the market.
      const fromMarket = shares > cur.wallet ? shares - cur.wallet : 0n;
      if (fromMarket > 0n) refuse(preview(a, { kind: 'withdraw', asset: p.asset, amount: fromMarket }));
      const [perms, assets] = await Promise.all([actions.permissions(subWallet), actions.hubQuote(p.asset, { shares })]);
      const calls: SubWalletCall[] = [];
      const needDelegate = fromMarket > 0n && !perms.gateway;
      if (needDelegate) calls.push({ address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'updateDelegate', args: [VENUS_COLLATERAL_GATEWAY, true] });
      if (cur.wallet > 0n) {
        const allowance = await ctx.client.readContract({ address: m.underlying!, abi: erc20Abi, functionName: 'allowance', args: [ctx.address(subWallet), VENUS_COLLATERAL_GATEWAY] });
        if (allowance < cur.wallet) calls.push({ address: m.underlying!, abi: erc20Abi, functionName: 'approve', args: [VENUS_COLLATERAL_GATEWAY, cur.wallet] });
      }
      calls.push({ address: VENUS_COLLATERAL_GATEWAY, abi: gatewayAbi, functionName: 'withdrawPosition', args: [m.vToken, shares, (assets * 995n) / 1000n] });
      const intent = hubWithdrawIntent(a, p.asset, fromMarket, assets, all, wallet(subWallet), { delegate: needDelegate });
      if (cur.wallet > 0n) intent.steps!.splice(-1, 0, approveStep(m.underlying!, 'Allow the Collateral Gateway to take the Hub shares in the wallet'));
      const hashes = await go(subWallet, a.gas, calls, intent, opts);
      await record(subWallet, m.id, { kind: 'withdraw', amount: fromMarket.toString(), hash: hashes.at(-1) }, cur.supplied, all);
      return { hashes, detail: `Took about ${fmt(assets, m.hub.decimals)} ${m.hub.symbol} out of the Liquidity Hub` };
    },

    async revokePermissions(subWallet, opts) {
      const p = await actions.permissions(subWallet);
      if (!p.leverage && !p.gateway) throw new Error('No Venus helper can act for this account');
      const calls: SubWalletCall[] = [];
      if (p.leverage) calls.push({ address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'updateDelegate', args: [VENUS_LEVERAGE, false] });
      if (p.gateway) calls.push({ address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'updateDelegate', args: [VENUS_COLLATERAL_GATEWAY, false] });
      const hashes = await go(subWallet, null, calls, revokeIntent(p, wallet(subWallet)), opts);
      return { hashes, detail: 'Venus helpers can no longer act for this account' };
    },

    async history(subWallet, p = 'core') {
      const [a, ledger] = await Promise.all([account(subWallet, p), ctx.store.load<VenusLedger>(LEDGER, {})]);
      return interestRows(a, ledger);
    },
  };

  return {
    meta: VENUS_META,
    async state(subWallet) {
      return venusState(subWallet, await account(subWallet, 'core'));
    },
    actions,
  };
}

/** vXVS in the core pool: the oracle prices XVS through it. */
const XVS_VTOKEN: Address = getAddress('0x6d6f697e34145bb95c54e77482d97cc261dc237e');
const parsePid = [{ type: 'function', name: 'xvsVaultPoolId', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] }] as const;
