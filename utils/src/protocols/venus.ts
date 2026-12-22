import { BaseError, erc20Abi, maxUint256, parseAbi, type Abi, type PublicClient } from 'viem';

import type { ActionOptions, Address, Hex, PlannedSignature, SignIntent } from '../api.ts';
import { testTokenAbi } from './abis.ts';
import { addr, approveStep, fmt, plainError, testTokenIntent, type TestTokenFaucet } from './shared.ts';
import type { ActionResult, ProtocolAdapter, ProtocolContext, ProtocolMeta, ProtocolPosition, ProtocolState, SubWalletCall, TokenAmount } from './types.ts';

/**
 * Venus core pool on BNB testnet: get Venus's test USDC/USDT from their public faucet, supply, use as collateral,
 * borrow, repay, withdraw. Addresses and ABIs from @venusprotocol/venus-protocol (deployments/bsctestnet), checked on
 * chain 97. Testnet quirks: Venus uses its own mock USDC and USDT (not SNAP!'s), the oracle prices USDT at $0.50,
 * stablecoin supply APY is about 0, and BNB can be supplied but not borrowed (borrow cap 0).
 *
 * Health factor = sum(collateral x price x liquidation threshold) / sum(debt x price). Liquidation below 1; SNAP!
 * refuses any borrow, withdrawal or collateral change that would leave it under 1.1.
 */

// ------------------------------------------------------------------ contracts

export const VENUS_COMPTROLLER: Address = addr('0x94d1820b2D1c7c7452A163983Dc888CEC546b77D');
export const VENUS_LENS: Address = addr('0x17A6222fB8b4b6D852cA54f5bc376a6A2c6224Bd');
export const VENUS_ORACLE: Address = addr('0x3cD69251D04A28d887Ac14cbe2E14c52F3D57823');

/** VBep20 (vUSDC, vUSDT): Compound-style, most calls return an error code (0 = success). */
export const vTokenAbi = parseAbi([
  'function mint(uint256 mintAmount) returns (uint256)',
  'function redeem(uint256 redeemTokens) returns (uint256)',
  'function redeemUnderlying(uint256 redeemAmount) returns (uint256)',
  'function borrow(uint256 borrowAmount) returns (uint256)',
  'function repayBorrow(uint256 repayAmount) returns (uint256)',
  'function getAccountSnapshot(address account) view returns (uint256, uint256, uint256, uint256)',
  'function supplyRatePerBlock() view returns (uint256)',
  'function borrowRatePerBlock() view returns (uint256)',
  'function exchangeRateStored() view returns (uint256)',
  'function balanceOf(address owner) view returns (uint256)',
]);

/** vBNB: payable mint and repayBorrow without an amount argument. */
export const vBnbAbi = parseAbi([
  'function mint() payable',
  'function repayBorrow() payable',
  'function redeem(uint256 redeemTokens) returns (uint256)',
  'function redeemUnderlying(uint256 redeemAmount) returns (uint256)',
  'function borrow(uint256 borrowAmount) returns (uint256)',
  'function getAccountSnapshot(address account) view returns (uint256, uint256, uint256, uint256)',
  'function supplyRatePerBlock() view returns (uint256)',
  'function borrowRatePerBlock() view returns (uint256)',
  'function balanceOf(address owner) view returns (uint256)',
]);

/** The core pool Comptroller (Diamond): MarketFacet, PolicyFacet and SetterFacet functions SNAP! uses. */
export const comptrollerAbi = parseAbi([
  'function enterMarkets(address[] vTokens) returns (uint256[])',
  'function exitMarket(address vTokenAddress) returns (uint256)',
  'function getAssetsIn(address account) view returns (address[])',
  'function markets(address vToken) view returns (bool isListed, uint256 collateralFactorMantissa, bool isVenus, uint256 liquidationThresholdMantissa, uint256 liquidationIncentiveMantissa, uint96 marketPoolId, bool isBorrowAllowed)',
  'function getAccountLiquidity(address account) view returns (uint256, uint256, uint256)',
  'function getHypotheticalAccountLiquidity(address account, address vTokenModify, uint256 redeemTokens, uint256 borrowAmount) view returns (uint256, uint256, uint256)',
  'function borrowCaps(address vToken) view returns (uint256)',
  'function oracle() view returns (address)',
]);

/** VenusLens. vTokenBalancesAll is nonpayable (it accrues interest) but only ever called with eth_call. */
export const venusLensAbi = parseAbi([
  'struct VTokenBalances { address vToken; uint256 balanceOf; uint256 borrowBalanceCurrent; uint256 balanceOfUnderlying; uint256 tokenBalance; uint256 tokenAllowance; }',
  'function vTokenBalancesAll(address[] vTokens, address account) view returns (VTokenBalances[])',
]);

export const venusOracleAbi = parseAbi(['function getUnderlyingPrice(address vToken) view returns (uint256)']);

// ------------------------------------------------------------------ markets

export type VenusAsset = 'USDC' | 'USDT' | 'BNB';
export const VENUS_ASSETS: readonly VenusAsset[] = ['USDC', 'USDT', 'BNB'];

export interface VenusMarketInfo {
  asset: VenusAsset;
  /** The underlying's symbol. */
  symbol: string;
  vToken: Address;
  /** Undefined for native BNB. */
  underlying?: Address;
  decimals: number;
  /** Venus's public test faucet (allocateTo) on the underlying. */
  faucet: boolean;
  /** Whether SNAP! offers borrowing it (BNB: borrow cap 0 on testnet). */
  borrowable: boolean;
}

export const VENUS_MARKETS: Record<VenusAsset, VenusMarketInfo> = {
  USDC: { asset: 'USDC', symbol: 'USDC', vToken: addr('0xD5C4C2e2facBEB59D0216D0595d63FcDc6F9A1a7'), underlying: addr('0x16227D60f7a0e586C66B005219dfc887D13C9531'), decimals: 6, faucet: true, borrowable: true },
  USDT: { asset: 'USDT', symbol: 'USDT', vToken: addr('0xb7526572FFE56AB9D7489838Bf2E18e3323b441A'), underlying: addr('0xA11c8D9DC9b66E209Ef60F0C8D969D3CD988782c'), decimals: 6, faucet: true, borrowable: true },
  BNB: { asset: 'BNB', symbol: 'BNB', vToken: addr('0x2E7222e51c0f6e98610A1543Aa3836E092CDe62c'), decimals: 18, faucet: false, borrowable: false },
};

const abiOf = (m: VenusMarketInfo) => (m.underlying ? vTokenAbi : vBnbAbi);

export const venusFaucet = (asset: 'USDC' | 'USDT'): TestTokenFaucet => ({
  symbol: VENUS_MARKETS[asset].symbol,
  address: VENUS_MARKETS[asset].underlying!,
  decimals: VENUS_MARKETS[asset].decimals,
  testOnly: true,
  method: 'allocateTo',
  protocol: 'Venus',
});

/** Health under which SNAP! refuses to borrow, withdraw or turn collateral off. */
export const MIN_HEALTH = 1.1;
/** Health under which the panel warns. */
export const WARN_HEALTH = 1.2;

export const VENUS_META: ProtocolMeta = {
  id: 'venus',
  name: 'Venus',
  category: 'lending',
  tab: 'Lend',
  network: 'BNB testnet',
  summary: 'Lend and borrow on the Venus core pool from this sub-wallet',
  notes: [
    "Venus on testnet uses its own test USDC and USDT, minted free from Venus's public faucet. They are worthless and can't go back through the relay.",
    'Testnet prices are odd: Venus prices its test USDT at $0.50, and stablecoin supply interest is about 0%.',
    'BNB can be supplied but not borrowed on testnet. Keep some BNB for gas: a borrow costs about 0.00012 BNB.',
    `SNAP! refuses a borrow or withdrawal that would leave the health factor under ${MIN_HEALTH}. Below 1, Venus liquidates part of the position, and nobody watches it while the app is closed.`,
  ],
  contracts: [
    { address: VENUS_COMPTROLLER, name: 'Venus Comptroller (core pool)', abi: comptrollerAbi },
    { address: VENUS_MARKETS.USDC.vToken, name: 'Venus vUSDC', abi: vTokenAbi },
    { address: VENUS_MARKETS.USDT.vToken, name: 'Venus vUSDT', abi: vTokenAbi },
    { address: VENUS_MARKETS.BNB.vToken, name: 'Venus vBNB', abi: vBnbAbi },
    { address: VENUS_MARKETS.USDC.underlying!, name: 'USDC (Venus test token)', abi: testTokenAbi },
    { address: VENUS_MARKETS.USDT.underlying!, name: 'USDT (Venus test token)', abi: testTokenAbi },
  ],
};

// ------------------------------------------------------------------ account math (pure, shared with the demo)

/** Market-wide data for one market (names no user). */
export interface VenusMarketData {
  asset: VenusAsset;
  /** Oracle price in USD per whole token. */
  priceUsd: number;
  collateralFactor: number;
  liquidationThreshold: number;
  /** Percent a year, compounded daily as Venus's app shows it. */
  supplyApy: number;
  borrowApy: number;
  /** Venus allows borrowing it now (listed, borrow allowed, cap above zero) and SNAP! offers it. */
  canBorrow: boolean;
}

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

export interface VenusAccount {
  address: Address;
  markets: VenusMarket[];
  /** BNB for gas. */
  gas: bigint;
  suppliedUsd: number;
  borrowedUsd: number;
  /** What Venus lets the account borrow in total: collateral x collateral factor. */
  borrowLimitUsd: number;
  /** Collateral x liquidation threshold: liquidation when debt goes above it. */
  liquidationUsd: number;
  /** Infinity without debt. */
  health: number;
  /** Venus's own shortfall (getAccountLiquidity), in USD; above 0 means the position can be liquidated now. */
  shortfallUsd: number;
  at: number;
}

const usdOf = (amount: bigint, decimals: number, price: number) => (Number(amount) / 10 ** decimals) * price;
/** Units of a token for `usd`, rounded down. */
const unitsOf = (usd: number, decimals: number, price: number): bigint => (usd > 0 && price > 0 ? BigInt(Math.floor((usd / price) * 10 ** decimals)) : 0n);

/** Totals and health from per-market numbers. */
export function summarize(address: Address, markets: VenusMarket[], gas: bigint, shortfallUsd = 0, at = Date.now()): VenusAccount {
  let suppliedUsd = 0;
  let borrowedUsd = 0;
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
  return { address, markets, gas, suppliedUsd, borrowedUsd, borrowLimitUsd, liquidationUsd, health, shortfallUsd, at };
}

export type VenusChange =
  | { kind: 'supply' | 'withdraw' | 'borrow' | 'repay'; asset: VenusAsset; amount: bigint }
  | { kind: 'collateral'; asset: VenusAsset; enabled: boolean };

/** The account as it would be after `change` (no interest, no fees). */
export function applyChange(a: VenusAccount, change: VenusChange): VenusAccount {
  const markets = a.markets.map((m) => {
    if (m.asset !== change.asset) return m;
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
  return summarize(a.address, markets, a.gas, 0, a.at);
}

export interface VenusPreview {
  after: VenusAccount;
  /** Null when the change is allowed; else why SNAP! refuses it, in plain words. */
  refusal: string | null;
  /** A warning to show even when allowed. */
  warning: string | null;
}

export const healthText = (h: number) => (Number.isFinite(h) ? h.toFixed(2) : 'No debt');

/** What a change would do and whether SNAP! allows it (health stays at or above MIN_HEALTH, within Venus's limit). */
export function preview(a: VenusAccount, change: VenusChange): VenusPreview {
  const m = a.markets.find((x) => x.asset === change.asset);
  if (!m) return { after: a, refusal: 'Unknown market', warning: null };
  if (change.kind !== 'collateral' && change.amount <= 0n) return { after: a, refusal: 'Enter an amount above zero', warning: null };
  const after = applyChange(a, change);
  let refusal: string | null = null;
  switch (change.kind) {
    case 'supply':
      if (change.amount > m.wallet) refusal = `This sub-wallet has only ${fmt(m.wallet, m.decimals)} ${m.symbol}`;
      else if (m.asset === 'BNB' && m.wallet - change.amount < GAS_RESERVE) refusal = `Keep at least ${fmt(GAS_RESERVE, 18)} BNB for gas`;
      break;
    case 'withdraw':
      if (change.amount > m.supplied) refusal = `Only ${fmt(m.supplied, m.decimals)} ${m.symbol} is supplied`;
      break;
    case 'borrow':
      if (!m.borrowable) refusal = `Venus doesn't allow borrowing ${m.symbol} on testnet`;
      else if (!m.canBorrow) refusal = `Borrowing ${m.symbol} is closed on Venus right now`;
      else if (a.liquidationUsd <= 0) refusal = 'Supply something and turn it on as collateral first';
      else if (after.borrowedUsd > a.borrowLimitUsd) refusal = `Over Venus's borrow limit of $${a.borrowLimitUsd.toFixed(2)}`;
      break;
    case 'repay':
      if (change.amount > m.wallet) refusal = `This sub-wallet has only ${fmt(m.wallet, m.decimals)} ${m.symbol}`;
      break;
    case 'collateral':
      if (!change.enabled && after.borrowedUsd > after.borrowLimitUsd) refusal = 'Your borrow needs this collateral: repay first';
      break;
  }
  const risky = change.kind === 'borrow' || change.kind === 'withdraw' || (change.kind === 'collateral' && !change.enabled);
  if (!refusal && risky && after.borrowedUsd > 0 && after.health < MIN_HEALTH) {
    refusal = `That would leave the health factor at ${healthText(after.health)}. SNAP! keeps it at ${MIN_HEALTH} or more (liquidation at 1).`;
    if (change.kind === 'borrow') refusal += ` You can borrow up to ${fmt(maxBorrow(a, m.asset), m.decimals)} ${m.symbol}.`;
    if (change.kind === 'withdraw') refusal += ` You can withdraw up to ${fmt(maxWithdraw(a, m.asset), m.decimals)} ${m.symbol}.`;
  }
  const warning = !refusal && after.borrowedUsd > 0 && after.health < WARN_HEALTH ? `Health would be ${healthText(after.health)}: a small price move could get this position liquidated.` : null;
  return { after, refusal, warning };
}

/** The most SNAP! lets the account borrow of `asset`: health stays >= MIN_HEALTH and within Venus's limit (0.5% margin for interest). */
export function maxBorrow(a: VenusAccount, asset: VenusAsset): bigint {
  const m = a.markets.find((x) => x.asset === asset);
  if (!m || !m.borrowable || !m.canBorrow) return 0n;
  const room = Math.min(a.liquidationUsd / MIN_HEALTH - a.borrowedUsd, a.borrowLimitUsd - a.borrowedUsd) * 0.995;
  return unitsOf(room, m.decimals, m.priceUsd);
}

/** The most SNAP! lets the account withdraw of `asset` (all of it when it isn't collateral or there's no debt). */
export function maxWithdraw(a: VenusAccount, asset: VenusAsset): bigint {
  const m = a.markets.find((x) => x.asset === asset);
  if (!m) return 0n;
  if (!m.collateral || a.borrowedUsd <= 0) return m.supplied;
  const byHealth = m.liquidationThreshold > 0 ? (a.liquidationUsd - MIN_HEALTH * a.borrowedUsd) / m.liquidationThreshold : Infinity;
  const byLimit = m.collateralFactor > 0 ? (a.borrowLimitUsd - a.borrowedUsd) / m.collateralFactor : Infinity;
  const units = unitsOf(Math.min(byHealth, byLimit) * 0.995, m.decimals, m.priceUsd);
  return units > m.supplied ? m.supplied : units;
}

/** 0 (safe) to 1 (liquidation). */
export const riskOf = (health: number) => (Number.isFinite(health) ? Math.max(0, Math.min(1, 1 / health)) : 0);

/** The panel's state from an account. */
export function venusState(subWallet: number, a: VenusAccount): ProtocolState {
  const balances: TokenAmount[] = a.markets.map((m) => ({
    symbol: m.symbol,
    token: m.underlying,
    decimals: m.decimals,
    amount: m.wallet,
    usd: usdOf(m.wallet, m.decimals, m.priceUsd),
    testOnly: m.faucet,
  }));
  const positions: ProtocolPosition[] = [];
  for (const m of a.markets) {
    if (m.supplied > 0n)
      positions.push({
        id: `supply-${m.asset}`,
        label: `${m.symbol} supplied`,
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
        id: `borrow-${m.asset}`,
        label: `${m.symbol} borrowed`,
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
  const alerts: string[] = [];
  if (a.shortfallUsd > 0) alerts.push(`Venus can liquidate this position now (short by $${a.shortfallUsd.toFixed(2)}): repay or add collateral`);
  else if (a.borrowedUsd > 0 && a.health < WARN_HEALTH) alerts.push(`Health ${healthText(a.health)}: repay or add collateral`);
  if (a.gas < GAS_RESERVE) alerts.push('Low on BNB for gas: fund this sub-wallet again before the next action');
  return { subWallet, address: a.address, balances, positions, alerts, at: a.at };
}

// ------------------------------------------------------------------ sheets

/** Gas each call uses (measured on chain 97, rounded up). */
export const GAS: Record<string, bigint> = {
  allocateTo: 70_000n,
  approve: 60_000n,
  mint: 320_000n,
  mintBNB: 220_000n,
  enterMarkets: 130_000n,
  exitMarket: 320_000n,
  borrow: 620_000n,
  repayBorrow: 230_000n,
  redeem: 250_000n,
  redeemUnderlying: 250_000n,
};
/** BNB kept back for gas when supplying BNB (about one borrow and one repay). */
export const GAS_RESERVE = 200_000_000_000_000n; // 0.0002 BNB

type Wallet = { label?: string; address: Address };
const fromRow = (w: Wallet) => ({ label: 'From', value: w.label ? `${w.label} · ${w.address}` : w.address });
const PRIVATE = ['That this sub-wallet is yours: the relay funded it with no on-chain link to you'];
const FEE = 'Paid by the sub-wallet, in BNB';
const healthRow = (before: VenusAccount, after: VenusAccount) => ({ label: 'Health factor', value: `${healthText(before.health)} → ${healthText(after.health)} (liquidation below 1)` });

export function supplyIntent(a: VenusAccount, asset: VenusAsset, amount: bigint, collateral: boolean, w: Wallet): SignIntent {
  const m = VENUS_MARKETS[asset];
  const cur = a.markets.find((x) => x.asset === asset);
  const after = applyChange(applyChange(a, { kind: 'supply', asset, amount }), { kind: 'collateral', asset, enabled: collateral || !!cur?.collateral });
  const what = `${fmt(amount, m.decimals)} ${m.symbol}`;
  const steps: PlannedSignature[] = [];
  if (m.underlying) steps.push({ ...approveStep(m.underlying, `Allow Venus to use ${what}`) });
  steps.push({ label: 'Supply', functionName: 'mint', contract: m.vToken });
  if (collateral) steps.push({ label: 'Use as collateral', functionName: 'enterMarkets', contract: VENUS_COMPTROLLER, optional: true });
  return {
    title: `Supply ${what} to Venus${collateral ? ' as collateral' : ''}`,
    rows: [
      { label: 'Supply', value: m.faucet ? `${what} (Venus test token)` : what },
      { label: 'Earning', value: `${(cur?.supplyApy ?? 0).toFixed(2)}% APY` },
      ...(collateral ? [{ label: 'Collateral', value: `On: borrow up to ${Math.round((cur?.collateralFactor ?? 0) * 100)}% of its value` }] : []),
      ...(after.borrowedUsd > 0 ? [healthRow(a, after)] : []),
      fromRow(w),
    ],
    private: PRIVATE,
    public: [`That this sub-wallet supplied ${what} to Venus${collateral ? ' as collateral' : ''}`],
    feePayer: FEE,
    steps,
  };
}

export function withdrawIntent(a: VenusAccount, asset: VenusAsset, amount: bigint, all: boolean, w: Wallet): SignIntent {
  const m = VENUS_MARKETS[asset];
  const after = applyChange(a, { kind: 'withdraw', asset, amount });
  const what = `${fmt(amount, m.decimals)} ${m.symbol}`;
  return {
    title: `Withdraw ${all ? 'all ' : ''}${what} from Venus`,
    rows: [{ label: 'Withdraw', value: all ? `${what} (everything supplied, with interest)` : what }, ...(a.borrowedUsd > 0 ? [healthRow(a, after)] : []), fromRow(w)],
    private: PRIVATE,
    public: [`That this sub-wallet withdrew ${what} from Venus`],
    feePayer: FEE,
    steps: [{ label: 'Withdraw', functionName: all ? 'redeem' : 'redeemUnderlying', contract: m.vToken }],
  };
}

export function collateralIntent(a: VenusAccount, asset: VenusAsset, enabled: boolean, w: Wallet): SignIntent {
  const m = VENUS_MARKETS[asset];
  const after = applyChange(a, { kind: 'collateral', asset, enabled });
  return {
    title: enabled ? `Use supplied ${m.symbol} as collateral on Venus` : `Stop using ${m.symbol} as collateral on Venus`,
    rows: [
      { label: 'Market', value: `Venus v${m.symbol}` },
      { label: 'Borrow limit', value: `$${a.borrowLimitUsd.toFixed(2)} → $${after.borrowLimitUsd.toFixed(2)}` },
      ...(a.borrowedUsd > 0 ? [healthRow(a, after)] : []),
      ...(enabled ? [{ label: 'Risk', value: 'Collateral can be liquidated in part if health falls below 1' }] : []),
      fromRow(w),
    ],
    private: PRIVATE,
    public: [`That this sub-wallet ${enabled ? 'uses' : 'stopped using'} ${m.symbol} as collateral on Venus`],
    feePayer: FEE,
    steps: [enabled ? { label: 'Use as collateral', functionName: 'enterMarkets', contract: VENUS_COMPTROLLER } : { label: 'Stop using as collateral', functionName: 'exitMarket', contract: VENUS_COMPTROLLER }],
  };
}

export function borrowIntent(a: VenusAccount, asset: VenusAsset, amount: bigint, w: Wallet): SignIntent {
  const m = a.markets.find((x) => x.asset === asset)!;
  const after = applyChange(a, { kind: 'borrow', asset, amount });
  const what = `${fmt(amount, m.decimals)} ${m.symbol}`;
  return {
    title: `Borrow ${what} from Venus`,
    rows: [
      { label: 'Borrow', value: m.faucet ? `${what} (Venus test token)` : what },
      { label: 'Interest', value: `${m.borrowApy.toFixed(2)}% APY, added to the debt` },
      healthRow(a, after),
      { label: 'Liquidation', value: `If the debt passes $${after.liquidationUsd.toFixed(2)}, Venus sells part of the collateral at a discount` },
      fromRow(w),
    ],
    private: PRIVATE,
    public: [`That this sub-wallet borrowed ${what} from Venus, and its collateral`],
    feePayer: FEE,
    steps: [{ label: 'Borrow', functionName: 'borrow', contract: m.vToken }],
  };
}

export function repayIntent(a: VenusAccount, asset: VenusAsset, amount: bigint, all: boolean, topUp: bigint, w: Wallet): SignIntent {
  const m = VENUS_MARKETS[asset];
  const after = applyChange(a, { kind: 'repay', asset, amount });
  const what = `${fmt(amount, m.decimals)} ${m.symbol}`;
  const steps: PlannedSignature[] = [];
  if (topUp > 0n && m.underlying) steps.push({ label: `Get ${fmt(topUp, m.decimals)} ${m.symbol} of test tokens for interest`, functionName: 'allocateTo', contract: m.underlying, optional: true });
  if (m.underlying) steps.push(approveStep(m.underlying, `Allow Venus to take up to ${fmt(amount + (all ? repayBuffer(amount) : 0n), m.decimals)} ${m.symbol}`));
  steps.push({ label: 'Repay', functionName: 'repayBorrow', contract: m.vToken });
  return {
    title: `Repay ${all ? 'all ' : ''}${what} to Venus`,
    rows: [
      { label: 'Repay', value: all ? `${what} (the whole debt, with interest to the block)` : what },
      ...(topUp > 0n ? [{ label: 'Interest top-up', value: `${fmt(topUp, m.decimals)} ${m.symbol} from Venus's test faucet` }] : []),
      healthRow(a, after),
      fromRow(w),
    ],
    private: PRIVATE,
    public: [`That this sub-wallet repaid ${what} to Venus`],
    feePayer: FEE,
    steps,
  };
}

/** Extra allowance for interest accrued between the read and the repay block. */
export const repayBuffer = (debt: bigint) => debt / 1000n + 10n;

// ------------------------------------------------------------------ live

export interface VenusActions {
  /** The sub-wallet's full Venus view: markets, rates, balances, health. */
  account(subWallet: number): Promise<VenusAccount>;
  /** What a change would do to an account read with account(), and whether SNAP! refuses it (no network). */
  preview(account: VenusAccount, change: VenusChange): VenusPreview;
  /** The most SNAP! lets the account borrow of `asset` (health stays at MIN_HEALTH or more). */
  maxBorrow(account: VenusAccount, asset: VenusAsset): bigint;
  /** The most SNAP! lets the account withdraw of `asset`. */
  maxWithdraw(account: VenusAccount, asset: VenusAsset): bigint;
  /** Mints Venus's test USDC/USDT to the sub-wallet from Venus's public faucet. */
  getTestTokens(subWallet: number, p: { asset: 'USDC' | 'USDT'; amount: bigint }, opts?: ActionOptions): Promise<ActionResult>;
  /** Approves the exact amount if needed, supplies, and (collateral: true) enters the market. */
  supply(subWallet: number, p: { asset: VenusAsset; amount: bigint; collateral?: boolean }, opts?: ActionOptions): Promise<ActionResult>;
  /** amount 'all' redeems every vToken. */
  withdraw(subWallet: number, p: { asset: VenusAsset; amount: bigint | 'all' }, opts?: ActionOptions): Promise<ActionResult>;
  setCollateral(subWallet: number, p: { asset: VenusAsset; enabled: boolean }, opts?: ActionOptions): Promise<ActionResult>;
  /** Refused when health would end under MIN_HEALTH. */
  borrow(subWallet: number, p: { asset: VenusAsset; amount: bigint }, opts?: ActionOptions): Promise<ActionResult>;
  /** amount 'all' repays the whole debt (tops up interest from the faucet when short). */
  repay(subWallet: number, p: { asset: VenusAsset; amount: bigint | 'all' }, opts?: ActionOptions): Promise<ActionResult>;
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
const CODED = new Set(['mint', 'redeem', 'redeemUnderlying', 'borrow', 'repayBorrow', 'exitMarket', 'enterMarkets']);

const BLOCKS_PER_DAY_FALLBACK = 192_000; // BSC testnet at about 0.45 s a block (Dec 2026)
const apy = (ratePerBlock: bigint, blocksPerDay: number) => ((1 + (Number(ratePerBlock) / 1e18) * blocksPerDay) ** 365 - 1) * 100;

/** Market-wide reads (rates, oracle prices, factors, caps), cached for a minute. */
async function readMarkets(client: PublicClient): Promise<VenusMarketData[]> {
  const blocksPerDay = await readBlocksPerDay(client);
  return Promise.all(
    VENUS_ASSETS.map(async (asset): Promise<VenusMarketData> => {
      const m = VENUS_MARKETS[asset];
      const abi = abiOf(m) as typeof vTokenAbi;
      const [supplyRate, borrowRate, info, price, cap] = await Promise.all([
        client.readContract({ address: m.vToken, abi, functionName: 'supplyRatePerBlock' }),
        client.readContract({ address: m.vToken, abi, functionName: 'borrowRatePerBlock' }),
        client.readContract({ address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'markets', args: [m.vToken] }),
        client.readContract({ address: VENUS_ORACLE, abi: venusOracleAbi, functionName: 'getUnderlyingPrice', args: [m.vToken] }),
        client.readContract({ address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'borrowCaps', args: [m.vToken] }),
      ]);
      const [isListed, cf, , lt, , , isBorrowAllowed] = info;
      return {
        asset,
        priceUsd: Number(price) / 10 ** (36 - m.decimals),
        collateralFactor: Number(cf) / 1e18,
        liquidationThreshold: Number(lt) / 1e18,
        supplyApy: apy(supplyRate, blocksPerDay),
        borrowApy: apy(borrowRate, blocksPerDay),
        canBorrow: m.borrowable && isListed && isBorrowAllowed && cap > 0n,
      };
    }),
  );
}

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

export function createVenus(ctx: ProtocolContext): ProtocolAdapter<VenusActions> {
  let marketCache: { at: number; data: Promise<VenusMarketData[]> } | undefined;
  const markets = () => {
    if (!marketCache || Date.now() - marketCache.at > 60_000) {
      const data = readMarkets(ctx.sharedClient);
      marketCache = { at: Date.now(), data };
      data.catch(() => (marketCache = undefined));
    }
    return marketCache.data;
  };

  /** Everything naming the sub-wallet: three unbatched reads (lens balances, entered markets, liquidity). */
  async function account(subWallet: number): Promise<VenusAccount> {
    const me = ctx.address(subWallet);
    const vTokens = VENUS_ASSETS.map((a) => VENUS_MARKETS[a].vToken);
    const [data, balances, assetsIn, liquidity] = await Promise.all([
      markets(),
      ctx.client.readContract({ address: VENUS_LENS, abi: venusLensAbi, functionName: 'vTokenBalancesAll', args: [vTokens, me] }),
      ctx.client.readContract({ address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'getAssetsIn', args: [me] }),
      ctx.client.readContract({ address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'getAccountLiquidity', args: [me] }),
    ]);
    const entered = new Set(assetsIn.map((x) => x.toLowerCase()));
    let gas = 0n;
    const list: VenusMarket[] = VENUS_ASSETS.map((asset, i) => {
      const info = VENUS_MARKETS[asset];
      const b = balances[i]!;
      if (asset === 'BNB') gas = b.tokenBalance;
      return {
        ...info,
        ...data[i]!,
        wallet: b.tokenBalance,
        supplied: b.balanceOfUnderlying,
        vTokens: b.balanceOf,
        borrowed: b.borrowBalanceCurrent,
        allowance: info.underlying ? b.tokenAllowance : maxUint256,
        collateral: entered.has(info.vToken.toLowerCase()),
      };
    });
    return summarize(me, list, gas, Number(liquidity[2]) / 1e18);
  }

  /** Refuses before the sheet when the sub-wallet's BNB can't pay for `calls`' gas (plus `value`). */
  async function checkGas(a: VenusAccount, names: string[], value = 0n) {
    const price = (await ctx.client.getGasPrice()) * 2n;
    const need = names.reduce((s, n) => s + (GAS[n] ?? 300_000n), 0n) * price + value;
    if (a.gas < need) throw new Error(`Not enough BNB for gas: this needs about ${fmt(need, 18, 6)} BNB and the sub-wallet has ${fmt(a.gas, 18, 6)}. Fund it again first.`);
  }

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
      const codes = Array.isArray(out) ? (out as bigint[]) : typeof out === 'bigint' ? [out] : [];
      for (const code of codes) {
        const msg = venusCode(code, c.functionName);
        if (msg) throw new Error(msg);
      }
    });
  }

  async function run(subWallet: number, calls: SubWalletCall[], intent: SignIntent, opts?: ActionOptions): Promise<Hex[]> {
    const o: ActionOptions = { ...opts, intent: opts?.intent ?? intent };
    const hashes: Hex[] = [];
    for (const c of calls) hashes.push((await ctx.send(subWallet, c, o)).hash);
    return hashes;
  }

  const wallet = (subWallet: number): Wallet => ({ address: ctx.address(subWallet) });
  const refuse = (p: VenusPreview) => {
    if (p.refusal) throw new Error(p.refusal);
  };

  const actions: VenusActions = {
    account,
    preview,
    maxBorrow,
    maxWithdraw,

    async getTestTokens(subWallet, p, opts) {
      if (p.amount <= 0n) throw new Error('Enter an amount above zero');
      const f = venusFaucet(p.asset);
      const me = ctx.address(subWallet);
      const a = await account(subWallet);
      await checkGas(a, ['allocateTo']);
      const call: SubWalletCall = { address: f.address, abi: testTokenAbi, functionName: 'allocateTo', args: [me, p.amount] };
      const hashes = await run(subWallet, [call], testTokenIntent(f, p.amount, wallet(subWallet)), opts);
      return { hashes, detail: `Got ${fmt(p.amount, f.decimals)} ${f.symbol} (Venus test tokens)` };
    },

    async supply(subWallet, p, opts) {
      const m = VENUS_MARKETS[p.asset];
      const me = ctx.address(subWallet);
      const a = await account(subWallet);
      const cur = a.markets.find((x) => x.asset === p.asset)!;
      refuse(preview(a, { kind: 'supply', asset: p.asset, amount: p.amount }));
      const enter = !!p.collateral && !cur.collateral;
      const calls: SubWalletCall[] = [];
      if (m.underlying) {
        if (cur.allowance < p.amount) calls.push({ address: m.underlying, abi: erc20Abi, functionName: 'approve', args: [m.vToken, p.amount] });
        calls.push({ address: m.vToken, abi: vTokenAbi, functionName: 'mint', args: [p.amount] });
      } else calls.push({ address: m.vToken, abi: vBnbAbi, functionName: 'mint', value: p.amount });
      if (enter) calls.push({ address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'enterMarkets', args: [[m.vToken]] });
      await checkGas(a, calls.map((c) => (c.functionName === 'mint' && !m.underlying ? 'mintBNB' : c.functionName)), m.underlying ? 0n : p.amount);
      await dryRun(me, calls);
      const hashes = await run(subWallet, calls, supplyIntent(a, p.asset, p.amount, !!p.collateral, wallet(subWallet)), opts);
      return { hashes, detail: `Supplied ${fmt(p.amount, m.decimals)} ${m.symbol}${enter ? ' as collateral' : ''}` };
    },

    async withdraw(subWallet, p, opts) {
      const m = VENUS_MARKETS[p.asset];
      const me = ctx.address(subWallet);
      const a = await account(subWallet);
      const cur = a.markets.find((x) => x.asset === p.asset)!;
      const all = p.amount === 'all' || p.amount >= cur.supplied;
      const amount = all ? cur.supplied : (p.amount as bigint);
      if (all && cur.supplied === 0n) throw new Error(`No ${m.symbol} is supplied`);
      refuse(preview(a, { kind: 'withdraw', asset: p.asset, amount }));
      const call: SubWalletCall = all
        ? { address: m.vToken, abi: abiOf(m), functionName: 'redeem', args: [cur.vTokens] }
        : { address: m.vToken, abi: abiOf(m), functionName: 'redeemUnderlying', args: [amount] };
      await checkGas(a, [call.functionName]);
      await dryRun(me, [call]);
      const hashes = await run(subWallet, [call], withdrawIntent(a, p.asset, amount, all, wallet(subWallet)), opts);
      return { hashes, detail: `Withdrew ${all ? 'all ' : ''}${fmt(amount, m.decimals)} ${m.symbol}` };
    },

    async setCollateral(subWallet, p, opts) {
      const m = VENUS_MARKETS[p.asset];
      const me = ctx.address(subWallet);
      const a = await account(subWallet);
      const cur = a.markets.find((x) => x.asset === p.asset)!;
      if (cur.collateral === p.enabled) return { hashes: [], detail: `${m.symbol} is already ${p.enabled ? 'collateral' : 'not collateral'}` };
      refuse(preview(a, { kind: 'collateral', asset: p.asset, enabled: p.enabled }));
      const call: SubWalletCall = p.enabled
        ? { address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'enterMarkets', args: [[m.vToken]] }
        : { address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'exitMarket', args: [m.vToken] };
      await checkGas(a, [call.functionName]);
      await dryRun(me, [call]);
      const hashes = await run(subWallet, [call], collateralIntent(a, p.asset, p.enabled, wallet(subWallet)), opts);
      return { hashes, detail: p.enabled ? `${m.symbol} is now collateral` : `${m.symbol} is no longer collateral` };
    },

    async borrow(subWallet, p, opts) {
      const m = VENUS_MARKETS[p.asset];
      const me = ctx.address(subWallet);
      const a = await account(subWallet);
      refuse(preview(a, { kind: 'borrow', asset: p.asset, amount: p.amount }));
      // Venus's own check, at its liquidation threshold: refuse if the borrow would leave less than 10% headroom.
      const [, liq, shortfall] = await ctx.client.readContract({
        address: VENUS_COMPTROLLER,
        abi: comptrollerAbi,
        functionName: 'getHypotheticalAccountLiquidity',
        args: [me, m.vToken, 0n, p.amount],
      });
      if (shortfall > 0n || liq === 0n) throw new Error("Venus says there isn't enough collateral for that borrow");
      const call: SubWalletCall = { address: m.vToken, abi: abiOf(m), functionName: 'borrow', args: [p.amount] };
      await checkGas(a, ['borrow']);
      await dryRun(me, [call]);
      const hashes = await run(subWallet, [call], borrowIntent(a, p.asset, p.amount, wallet(subWallet)), opts);
      return { hashes, detail: `Borrowed ${fmt(p.amount, m.decimals)} ${m.symbol}` };
    },

    async repay(subWallet, p, opts) {
      const m = VENUS_MARKETS[p.asset];
      const me = ctx.address(subWallet);
      const a = await account(subWallet);
      const cur = a.markets.find((x) => x.asset === p.asset)!;
      if (cur.borrowed === 0n) throw new Error(`Nothing to repay: no ${m.symbol} is borrowed`);
      const all = p.amount === 'all' || p.amount >= cur.borrowed;
      const amount = all ? cur.borrowed : (p.amount as bigint);
      if (amount <= 0n) throw new Error('Enter an amount above zero');
      const calls: SubWalletCall[] = [];
      let topUp = 0n;
      if (m.underlying) {
        const need = all ? amount + repayBuffer(amount) : amount;
        if (cur.wallet < need) {
          if (!m.faucet || !all) throw new Error(`This sub-wallet has only ${fmt(cur.wallet, m.decimals)} ${m.symbol}`);
          topUp = need - cur.wallet;
          calls.push({ address: m.underlying, abi: testTokenAbi, functionName: 'allocateTo', args: [me, topUp] });
        }
        if (cur.allowance < need) calls.push({ address: m.underlying, abi: erc20Abi, functionName: 'approve', args: [m.vToken, need] });
        calls.push({ address: m.vToken, abi: vTokenAbi, functionName: 'repayBorrow', args: [all ? maxUint256 : amount] });
      } else {
        // vBNB (not borrowable on testnet): pay the debt plus a small buffer; vBNB refunds nothing, so repay exactly.
        if (cur.wallet < amount) throw new Error(`This sub-wallet has only ${fmt(cur.wallet, 18)} BNB`);
        calls.push({ address: m.vToken, abi: vBnbAbi, functionName: 'repayBorrow', value: amount });
      }
      await checkGas(a, calls.map((c) => c.functionName), m.underlying ? 0n : amount);
      await dryRun(me, calls);
      const hashes = await run(subWallet, calls, repayIntent(a, p.asset, amount, all, topUp, wallet(subWallet)), opts);
      return { hashes, detail: `Repaid ${all ? 'all ' : ''}${fmt(amount, m.decimals)} ${m.symbol}` };
    },
  };

  return {
    meta: VENUS_META,
    async state(subWallet) {
      return venusState(subWallet, await account(subWallet));
    },
    actions,
  };
}
