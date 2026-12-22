import { erc20Abi, parseAbi } from 'viem';

import type { Address } from '../api.ts';
import { testTokenAbi, wethAbi } from './abis.ts';
import { addr } from './shared.ts';

/**
 * Venus on BNB testnet (chain 97): every address and ABI the in-app integration uses, and the markets SNAP! offers.
 * Addresses from @venusprotocol/venus-protocol 10.4.2, @venusprotocol/isolated-pools 4.6.0 and
 * @venusprotocol/governance-contracts (deployments/bsctestnet), each checked on chain 97 in December 2026. ABIs are
 * the functions SNAP! calls, copied from the same packages' deployment files.
 */

// ------------------------------------------------------------------ contracts

/** Core pool Comptroller (the Unitroller, a Diamond). */
export const VENUS_COMPTROLLER: Address = addr('0x94d1820b2D1c7c7452A163983Dc888CEC546b77D');
export const VENUS_LENS: Address = addr('0x17A6222fB8b4b6D852cA54f5bc376a6A2c6224Bd');
/** ResilientOracle: prices for the core pool and the isolated pools. */
export const VENUS_ORACLE: Address = addr('0x3cD69251D04A28d887Ac14cbe2E14c52F3D57823');
/** Isolated pools' lens (balances, metadata, pending rewards). */
export const VENUS_POOL_LENS: Address = addr('0xD9142f79C3aDF8A5B86594Bd012d828e5B39bB78');
export const VENUS_VAI_CONTROLLER: Address = addr('0xf70C3C6b749BbAb89C081737334E74C9aFD4BE16');
export const VENUS_VAI: Address = addr('0x5fFbE5302BadED40941A403228E6AD03f93752d9');
/** Peg Stability Module: test USDT to VAI and back. */
export const VENUS_PSM: Address = addr('0xB21E69eef4Bc1D64903fa28D9b32491B1c0786F1');
export const VENUS_XVS: Address = addr('0xB9e0E753630434d7863528cc73CB7AC638a7c8ff');
export const VENUS_XVS_VAULT: Address = addr('0x9aB56bAD2D7631B2A857ccf36d998232A8b82280');
/** The VAI Vault (stake VAI, earn XVS from the Comptroller). */
export const VENUS_VAI_VAULT: Address = addr('0x7Db4f5cC3bBA3e12FF1F528D2e3417afb0a57118');
/** Prime: the contract the VAI Controller checks before minting (testnet's STAKING_PERIOD is 10 minutes). */
export const VENUS_PRIME: Address = addr('0xe840F8EC2Dc50E7D22e5e2991975b9F6e34b62Ad');
export const VENUS_GOVERNOR: Address = addr('0x5573422A1a59385C247ec3a66B93B7C08eC2f8f2');
export const WBNB: Address = addr('0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd');
/** Boost (same-asset leverage in one flash loan): venus-periphery's LeverageStrategiesManager on chain 97. */
export const VENUS_LEVERAGE: Address = addr('0x5187226337C95c4BE683D37Ffc66D41f5b6cE38f');
/** Liquidity Hub supply in one call: venus-periphery's CollateralGateway on chain 97. */
export const VENUS_COLLATERAL_GATEWAY: Address = addr('0x1B6D1ff76beb57CF7C9B2e05BE16cb9529DCa2F9');
/** Venus's testnet API (indexed, read-only). Only for data that names no user: governance proposals. */
export const VENUS_API = 'https://testnetapi.venus.io';

// ------------------------------------------------------------------ ABIs

/** VBep20 (core pool) and the isolated pools' VToken: the same user functions. Core calls return an error code (0 = success). */
export const vTokenAbi = parseAbi([
  'function mint(uint256 mintAmount) returns (uint256)',
  'function mintBehalf(address receiver, uint256 mintAmount) returns (uint256)',
  'function redeem(uint256 redeemTokens) returns (uint256)',
  'function redeemUnderlying(uint256 redeemAmount) returns (uint256)',
  'function borrow(uint256 borrowAmount) returns (uint256)',
  'function repayBorrow(uint256 repayAmount) returns (uint256)',
  'function repayBorrowBehalf(address borrower, uint256 repayAmount) returns (uint256)',
  'function borrowBalanceStored(address account) view returns (uint256)',
  'function getAccountSnapshot(address account) view returns (uint256, uint256, uint256, uint256)',
  'function supplyRatePerBlock() view returns (uint256)',
  'function borrowRatePerBlock() view returns (uint256)',
  'function exchangeRateStored() view returns (uint256)',
  'function balanceOf(address owner) view returns (uint256)',
  'function getCash() view returns (uint256)',
  'function isFlashLoanEnabled() view returns (bool)',
  'function flashLoanFeeMantissa() view returns (uint256)',
]);

/** vBNB: payable mint and repayBorrow without an amount argument. */
export const vBnbAbi = parseAbi([
  'function mint() payable',
  'function repayBorrow() payable',
  'function repayBorrowBehalf(address borrower) payable',
  'function redeem(uint256 redeemTokens) returns (uint256)',
  'function redeemUnderlying(uint256 redeemAmount) returns (uint256)',
  'function borrow(uint256 borrowAmount) returns (uint256)',
  'function borrowBalanceStored(address account) view returns (uint256)',
  'function getAccountSnapshot(address account) view returns (uint256, uint256, uint256, uint256)',
  'function supplyRatePerBlock() view returns (uint256)',
  'function borrowRatePerBlock() view returns (uint256)',
  'function balanceOf(address owner) view returns (uint256)',
]);

/** Core pool Comptroller (Diamond): MarketFacet, PolicyFacet, RewardFacet functions SNAP! uses. */
export const comptrollerAbi = parseAbi([
  'function enterMarkets(address[] vTokens) returns (uint256[])',
  'function exitMarket(address vTokenAddress) returns (uint256)',
  'function enterPool(uint96 poolId)',
  // claimVenus(holder) walks every market, unlisted ones too, and reverts on testnet: SNAP! names the markets.
  'function claimVenus(address holder, address[] vTokens)',
  'function getAssetsIn(address account) view returns (address[])',
  'function markets(address vToken) view returns (bool isListed, uint256 collateralFactorMantissa, bool isVenus, uint256 liquidationThresholdMantissa, uint256 liquidationIncentiveMantissa, uint96 marketPoolId, bool isBorrowAllowed)',
  'function getAccountLiquidity(address account) view returns (uint256, uint256, uint256)',
  'function getHypotheticalAccountLiquidity(address account, address vTokenModify, uint256 redeemTokens, uint256 borrowAmount) view returns (uint256, uint256, uint256)',
  'function borrowCaps(address vToken) view returns (uint256)',
  'function supplyCaps(address vToken) view returns (uint256)',
  'function actionPaused(address market, uint8 action) view returns (bool)',
  'function userPoolId(address account) view returns (uint96)',
  'function lastPoolId() view returns (uint96)',
  'function pools(uint96 poolId) view returns (string label, bool isActive, bool allowCorePoolFallback)',
  'function getPoolVTokens(uint96 poolId) view returns (address[])',
  'function poolMarkets(uint96 poolId, address vToken) view returns (bool isListed, uint256 collateralFactorMantissa, bool isVenus, uint256 liquidationThresholdMantissa, uint256 liquidationIncentiveMantissa, uint96 marketPoolId, bool isBorrowAllowed)',
  'function hasValidPoolBorrows(address account, uint96 targetPoolId) view returns (bool)',
  'function venusAccrued(address holder) view returns (uint256)',
  'function mintedVAIs(address account) view returns (uint256)',
  'function updateDelegate(address delegate, bool approved)',
  'function approvedDelegates(address owner, address delegate) view returns (bool)',
]);

/** LeverageStrategiesManager: Boost and its exit for one asset (no swap). The cross-asset forms need Venus's backend-signed swaps. */
export const leverageAbi = parseAbi([
  'function enterSingleAssetLeverage(address _collateralMarket, uint256 _collateralAmountSeed, uint256 _collateralAmountToFlashLoan)',
  'function exitSingleAssetLeverage(address _collateralMarket, uint256 _collateralAmountToFlashLoan)',
]);

/** CollateralGateway: deposit into a Liquidity Hub and supply its shares to the core pool in one call, and back. */
export const gatewayAbi = parseAbi([
  'function supplyFromWallet(uint256 assets, address vhMarket, uint256 minShares)',
  'function withdrawPosition(address vhMarket, uint256 shares, uint256 minAssets)',
]);

/** A Liquidity Hub (ERC-4626). */
export const hubAbi = parseAbi([
  'function asset() view returns (address)',
  'function previewDeposit(uint256 assets) view returns (uint256)',
  'function previewRedeem(uint256 shares) view returns (uint256)',
]);

/** An isolated pool's Comptroller: the same account functions, a 3-field markets(), and reward distributors. */
export const ilComptrollerAbi = parseAbi([
  'function enterMarkets(address[] vTokens) returns (uint256[])',
  'function exitMarket(address vTokenAddress) returns (uint256)',
  'function getAssetsIn(address account) view returns (address[])',
  'function markets(address vToken) view returns (bool isListed, uint256 collateralFactorMantissa, uint256 liquidationThresholdMantissa)',
  'function getAccountLiquidity(address account) view returns (uint256, uint256, uint256)',
  'function getHypotheticalAccountLiquidity(address account, address vTokenModify, uint256 redeemTokens, uint256 borrowAmount) view returns (uint256, uint256, uint256)',
  'function borrowCaps(address vToken) view returns (uint256)',
  'function supplyCaps(address vToken) view returns (uint256)',
  'function actionPaused(address market, uint8 action) view returns (bool)',
  'function getRewardDistributors() view returns (address[])',
  'function minLiquidatableCollateral() view returns (uint256)',
]);

/** VenusLens (core pool). The balance and metadata reads are nonpayable (they accrue interest) but only ever eth_call'd. */
export const venusLensAbi = parseAbi([
  'struct VTokenBalances { address vToken; uint256 balanceOf; uint256 borrowBalanceCurrent; uint256 balanceOfUnderlying; uint256 tokenBalance; uint256 tokenAllowance; }',
  'struct VTokenMetadata { address vToken; uint256 exchangeRateCurrent; uint256 supplyRatePerBlock; uint256 borrowRatePerBlock; uint256 reserveFactorMantissa; uint256 totalBorrows; uint256 totalReserves; uint256 totalSupply; uint256 totalCash; bool isListed; uint256 collateralFactorMantissa; address underlyingAssetAddress; uint256 vTokenDecimals; uint256 underlyingDecimals; uint256 venusSupplySpeed; uint256 venusBorrowSpeed; uint256 dailySupplyXvs; uint256 dailyBorrowXvs; uint256 pausedActions; uint256 liquidationThresholdMantissa; uint256 liquidationIncentiveMantissa; bool isBorrowAllowed; uint96 poolId; }',
  'struct PendingReward { address vTokenAddress; uint256 amount; }',
  'struct RewardSummary { address distributorAddress; address rewardTokenAddress; uint256 totalRewards; PendingReward[] pendingRewards; }',
  'function vTokenBalancesAll(address[] vTokens, address account) view returns (VTokenBalances[])',
  'function vTokenMetadataAll(address[] vTokens) view returns (VTokenMetadata[])',
  'function pendingRewards(address holder, address comptroller) view returns (RewardSummary)',
]);

/** PoolLens (isolated pools). */
export const poolLensAbi = parseAbi([
  'struct VTokenBalances { address vToken; uint256 balanceOf; uint256 borrowBalanceCurrent; uint256 balanceOfUnderlying; uint256 tokenBalance; uint256 tokenAllowance; }',
  'struct VTokenMetadata { address vToken; uint256 exchangeRateCurrent; uint256 supplyRatePerBlockOrTimestamp; uint256 borrowRatePerBlockOrTimestamp; uint256 reserveFactorMantissa; uint256 supplyCaps; uint256 borrowCaps; uint256 totalBorrows; uint256 totalReserves; uint256 totalSupply; uint256 totalCash; bool isListed; uint256 collateralFactorMantissa; address underlyingAssetAddress; uint256 vTokenDecimals; uint256 underlyingDecimals; uint256 pausedActions; }',
  'struct PendingReward { address vTokenAddress; uint256 amount; }',
  'struct RewardSummary { address distributorAddress; address rewardTokenAddress; uint256 totalRewards; PendingReward[] pendingRewards; }',
  'function vTokenBalancesAll(address[] vTokens, address account) view returns (VTokenBalances[])',
  'function vTokenMetadataAll(address[] vTokens) view returns (VTokenMetadata[])',
  'function getPendingRewards(address account, address comptrollerAddress) view returns (RewardSummary[])',
]);

export const venusOracleAbi = parseAbi(['function getUnderlyingPrice(address vToken) view returns (uint256)']);

/** An isolated pool's RewardsDistributor. */
export const rewardsDistributorAbi = parseAbi(['function claimRewardToken(address holder)', 'function rewardToken() view returns (address)']);

/** VAIController (behind the VaiUnitroller). mintVAI and repayVAI return an error code (0 = success). */
export const vaiControllerAbi = parseAbi([
  'function mintVAI(uint256 mintVAIAmount) returns (uint256)',
  'function repayVAI(uint256 amount) returns (uint256, uint256)',
  'function repayVAIBehalf(address borrower, uint256 amount) returns (uint256, uint256)',
  'function getVAIRepayAmount(address account) view returns (uint256)',
  'function getMintableVAI(address minter) view returns (uint256, uint256)',
  'function mintEnabledOnlyForPrimeHolder() view returns (bool)',
  'function getVAIRepayRatePerBlock() view returns (uint256)',
  'function getVAIRepayRate() view returns (uint256)',
  'function treasuryPercent() view returns (uint256)',
  'function mintCap() view returns (uint256)',
]);

/** Peg Stability Module (USDT): swap the stable for VAI and back. */
export const psmAbi = parseAbi([
  'function swapStableForVAI(address receiver, uint256 stableTknAmount) returns (uint256)',
  'function swapVAIForStable(address receiver, uint256 stableTknAmount) returns (uint256)',
  'function previewSwapStableForVAI(uint256 stableTknAmount) view returns (uint256)',
  'function previewSwapVAIForStable(uint256 stableTknAmount) view returns (uint256)',
  'function isPaused() view returns (bool)',
  'function feeIn() view returns (uint256)',
  'function feeOut() view returns (uint256)',
  'function vaiMintCap() view returns (uint256)',
  'function vaiMinted() view returns (uint256)',
  'function STABLE_TOKEN_ADDRESS() view returns (address)',
]);

/** XVSVault: pools of staked tokens that earn XVS, keyed by (reward token, pool id). */
export const xvsVaultAbi = parseAbi([
  'function deposit(address _rewardToken, uint256 _pid, uint256 _amount)',
  'function requestWithdrawal(address _rewardToken, uint256 _pid, uint256 _amount)',
  'function executeWithdrawal(address _rewardToken, uint256 _pid)',
  'function claim(address _account, address _rewardToken, uint256 _pid)',
  'function delegate(address delegatee)',
  'function poolLength(address rewardToken) view returns (uint256)',
  'function poolInfos(address rewardToken, uint256 pid) view returns (address token, uint256 allocPoint, uint256 lastRewardBlockOrSecond, uint256 accRewardPerShare, uint256 lockPeriod)',
  'function totalAllocPoints(address rewardToken) view returns (uint256)',
  'function rewardTokenAmountsPerBlockOrSecond(address rewardToken) view returns (uint256)',
  'function isTimeBased() view returns (bool)',
  'function vaultPaused() view returns (bool)',
  'function getUserInfo(address _rewardToken, uint256 _pid, address _user) view returns (uint256 amount, uint256 rewardDebt, uint256 pendingWithdrawals)',
  'function getWithdrawalRequests(address _rewardToken, uint256 _pid, address _user) view returns ((uint256 amount, uint128 lockedUntil, uint128 afterUpgrade)[])',
  'function getEligibleWithdrawalAmount(address _rewardToken, uint256 _pid, address _user) view returns (uint256)',
  'function pendingReward(address _rewardToken, uint256 _pid, address _user) view returns (uint256)',
  'function delegates(address account) view returns (address)',
  'function getCurrentVotes(address account) view returns (uint96)',
]);

/** VAIVault: stake VAI, earn XVS released by the Comptroller. */
export const vaiVaultAbi = parseAbi([
  'function deposit(uint256 _amount)',
  'function withdraw(uint256 _amount)',
  'function claim()',
  'function userInfo(address account) view returns (uint256 amount, uint256 rewardDebt)',
  'function pendingXVS(address account) view returns (uint256)',
  'function vaultPaused() view returns (bool)',
]);

/** Prime: a soulbound token for XVS stakers (1,000 XVS for the staking period) that earns a share of protocol income. */
export const primeAbi = parseAbi([
  'struct PendingReward { address vToken; address rewardToken; uint256 amount; }',
  'function claim()',
  'function claimInterest(address vToken) returns (uint256)',
  'function xvsUpdated(address user)',
  'function isUserPrimeHolder(address user) view returns (bool)',
  'function stakedAt(address user) view returns (uint256)',
  'function claimTimeRemaining(address user) view returns (uint256)',
  'function MINIMUM_STAKED_XVS() view returns (uint256)',
  'function STAKING_PERIOD() view returns (uint256)',
  'function getAllMarkets() view returns (address[])',
  // Nonpayable (it accrues interest) but only ever eth_call'd.
  'function getPendingRewards(address user) view returns (PendingReward[])',
  'function paused() view returns (bool)',
]);

/** GovernorBravo: vote on Venus Improvement Proposals with XVS Vault voting power. */
export const governorAbi = parseAbi([
  'function castVote(uint256 proposalId, uint8 support)',
  'function proposalCount() view returns (uint256)',
  'function state(uint256 proposalId) view returns (uint8)',
  'function proposals(uint256 proposalId) view returns (uint256 id, address proposer, uint256 eta, uint256 startBlock, uint256 endBlock, uint256 forVotes, uint256 againstVotes, uint256 abstainVotes, bool canceled, bool executed, uint8 proposalType)',
  'function getReceipt(uint256 proposalId, address voter) view returns ((bool hasVoted, uint8 support, uint96 votes))',
]);

/** ERC-20 test tokens with a public faucet: Venus's own `allocateTo(to, amount)` mocks and the isolated pools' `faucet(amount)` MockTokens. */
export const faucetTokenAbi = [...testTokenAbi, ...parseAbi(['function faucet(uint256 amount)'])] as const;

export { erc20Abi, wethAbi };

// ------------------------------------------------------------------ pools and markets

export type VenusPoolId = 'core' | 'defi' | 'gamefi' | 'lsbnb';
export const VENUS_POOL_IDS: readonly VenusPoolId[] = ['core', 'defi', 'gamefi', 'lsbnb'];

export interface VenusPoolInfo {
  id: VenusPoolId;
  name: string;
  comptroller: Address;
  isolated: boolean;
  /** One line for the pool picker. */
  blurb: string;
}

export const VENUS_POOLS: Record<VenusPoolId, VenusPoolInfo> = {
  core: { id: 'core', name: 'Core pool', comptroller: VENUS_COMPTROLLER, isolated: false, blurb: 'The main pool: stablecoins, BNB, BTC, tokenized stocks, with E-mode, XVS rewards and VAI' },
  defi: { id: 'defi', name: 'DeFi', comptroller: addr('0x23a73971A6B9f6580c048B9CB188869B2A2aA2aD'), isolated: true, blurb: 'Isolated pool: USDT, ANKR, BSW, TWT, PLANET. Its own collateral and health, separate from the core pool' },
  gamefi: { id: 'gamefi', name: 'GameFi', comptroller: addr('0x1F4f0989C51f12DAcacD4025018176711f3Bf289'), isolated: true, blurb: 'Isolated pool: USDT and RACA' },
  lsbnb: { id: 'lsbnb', name: 'Liquid Staked BNB', comptroller: addr('0x596B11acAACF03217287939f88d63b51d3771704'), isolated: true, blurb: 'Isolated pool: WBNB, USDT and liquid-staked BNB (ankrBNB, BNBx, slisBNB, stkBNB, asBNB)' },
};

/** Who issues a market's asset, for the panel's grouping. */
export type VenusAssetKind = 'stable' | 'bnb' | 'btc' | 'stock' | 'crypto';

export interface VenusMarketInfo {
  /** Unique across pools: the symbol in the core pool ('USDC'), 'pool:SYMBOL' in an isolated pool ('defi:USDT'). */
  id: string;
  pool: VenusPoolId;
  /** The underlying's symbol. */
  symbol: string;
  name: string;
  vToken: Address;
  /** Undefined for native BNB (vBNB). */
  underlying?: Address;
  decimals: number;
  /** Public test faucet on the underlying (testnet only): Venus's allocateTo or the MockToken's faucet. */
  faucet?: 'allocateTo' | 'faucet';
  /** WBNB: SNAP! wraps the sub-wallet's BNB first when it holds too little WBNB. */
  wrapped?: boolean;
  /** A Liquidity Hub's share market: supplied from `asset` through the Collateral Gateway in one call. */
  hub?: { asset: Address; symbol: string; decimals: number };
  kind: VenusAssetKind;
}

const m = (pool: VenusPoolId, symbol: string, name: string, vToken: string, underlying: string | undefined, decimals: number, faucet: VenusMarketInfo['faucet'], kind: VenusAssetKind, extra: Partial<VenusMarketInfo> = {}): VenusMarketInfo => ({
  id: pool === 'core' ? symbol : `${pool}:${symbol}`,
  pool,
  symbol,
  name,
  vToken: addr(vToken),
  underlying: underlying ? addr(underlying) : undefined,
  decimals,
  faucet,
  kind,
  ...extra,
});

/**
 * The markets SNAP! offers: listed, supply not paused, and an underlying a sub-wallet can get on testnet (a public
 * faucet, or BNB). Whether each can be borrowed or used as collateral right now is read from Venus live (caps,
 * pauses, factors). Left out: markets whose underlying only its owner can mint (BTCB, ETH, XVS...), markets fully
 * paused, and markets the oracle can't price.
 */
export const VENUS_MARKET_LIST: readonly VenusMarketInfo[] = [
  // Core pool
  m('core', 'USDC', 'USD Coin (Venus test)', '0xD5C4C2e2facBEB59D0216D0595d63FcDc6F9A1a7', '0x16227D60f7a0e586C66B005219dfc887D13C9531', 6, 'allocateTo', 'stable'),
  m('core', 'USDT', 'Tether (Venus test)', '0xb7526572FFE56AB9D7489838Bf2E18e3323b441A', '0xA11c8D9DC9b66E209Ef60F0C8D969D3CD988782c', 6, 'allocateTo', 'stable'),
  m('core', 'BNB', 'BNB', '0x2E7222e51c0f6e98610A1543Aa3836E092CDe62c', undefined, 18, undefined, 'bnb'),
  m('core', 'WBNB', 'Wrapped BNB', '0xd9E77847ec815E56ae2B9E69596C69b6972b0B1C', '0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd', 18, undefined, 'bnb', { wrapped: true }),
  m('core', 'FDUSD', 'First Digital USD (test)', '0xF06e662a00796c122AaAE935EC4F0Be3F74f5636', '0xcF27439fA231af9931ee40c4f27Bb77B83826F3C', 18, 'faucet', 'stable'),
  m('core', 'U', 'United Stables (test)', '0x93969F17d4c1C7B22000eA26D5C2766E0f616D90', '0x180Bc1a9843A65D4116e44886FD3558515a56A49', 18, 'faucet', 'stable'),
  m('core', 'USDe', 'Ethena USDe (test)', '0x86f8DfB7CA84455174EE9C3edd94867b51Da46BD', '0x986C30591f5aAb401ea3aa63aFA595608721B1B9', 18, 'faucet', 'stable'),
  m('core', 'sUSDe', 'Staked USDe (test)', '0x8c8A1a0b6e1cb8058037F7bF24de6b79Aca5B7B0', '0xcFec590e417Abb378cfEfE6296829E35fa25cEbd', 18, 'faucet', 'stable'),
  m('core', 'USDF', 'USDF (test)', '0x140d5Da2cE9fb9A8725cabdDB2Fe8ea831342C78', '0xC7a2b79432Fd3e3d5bd2d96A456c734AB93A0484', 18, 'faucet', 'stable'),
  m('core', 'USD1', 'World Liberty USD1 (test)', '0x519e61D2CDA04184FB086bbD2322C1bfEa0917Cf', '0x7792af341a10ccc4B1CDd7B317F0460a37346a0A', 18, 'faucet', 'stable'),
  m('core', 'lisUSD', 'Lista lisUSD (test)', '0x9447b1D4Bd192f25416B6aCc3B7f06be2f7D6309', '0xe73774DfCD551BF75650772dC2cC56a2B6323453', 18, 'faucet', 'stable'),
  m('core', 'SOL', 'Solana (test)', '0xbd9EB061444665Df7282Ec0888b72D60aC41Eb8C', '0xC337Dd0390FdFD0Ee5D2b682E425986EDD7b59da', 18, 'faucet', 'crypto'),
  m('core', 'CAKE', 'PancakeSwap CAKE (test)', '0xeDaC03D29ff74b5fDc0CC936F6288312e1459BC6', '0xe8bd7cCC165FAEb9b81569B05424771B9A20cbEF', 18, 'allocateTo', 'crypto'),
  m('core', 'SolvBTC', 'Solv BTC (test)', '0xA38110ae4451A86ab754695057d5B5a9BEAd0387', '0x6855E14A6df91b8E4D55163d068E9ef2530fd4CE', 18, 'faucet', 'btc'),
  m('core', 'xSolvBTC', 'Solv xSolvBTC (test)', '0x97cB97B05697c377C0bd09feDce67DBd86B7aB1e', '0x3ea87323806586A0282b50377e0FEa76070F532B', 18, 'faucet', 'btc'),
  m('core', 'asBNB', 'Astherus BNB (test)', '0x73F506Aefd5e169D48Ea21A373B9B0a200E37585', '0xc625f060ad25f4A6c2d9eBF30C133dB61B7AF072', 18, 'faucet', 'bnb'),
  m('core', 'XAUM', 'Matrixdock Gold (test)', '0xc93CBF6CA7F3124737F2f4daDa8dBBC7be56d125', '0xd2e2575c24302C82d38A9079c85722e0D0C0D2cD', 18, 'faucet', 'crypto'),
  m('core', 'NVDAB', 'NVIDIA bStock (test)', '0x9e1ECb2671AfabE9eaAA2e74Cb2318a9b6A2Eb5d', '0x8A7d8589A597619A7842d3BC284b9a5a276FaE56', 18, 'faucet', 'stock'),
  m('core', 'TSLAB', 'Tesla bStock (test)', '0x3Ed56f6937fc8549f9325405d1e8E650739647Fa', '0x10d63B1203E5A0719AbbE927C8BFc87135b2F129', 18, 'faucet', 'stock'),
  m('core', 'SPCXB', 'SpaceX bStock (test)', '0x05B2EC5B7437FB188175bf440e3EB36af79fe319', '0x6D9e91cB766259af42619c14c994E694E57e6E85', 18, 'faucet', 'stock'),
  m('core', 'SKHYB', 'SK Hynix bStock (test)', '0x101843eAbA6b98fbF4bba078b86EFdE62DF0fc16', '0xb52DE23C6D4be6Bb3E87fF64527E856Ab346FDf2', 18, 'faucet', 'stock'),
  // The Liquidity Hub's USDT shares (testnet names the token vSHARE), supplied from test USDT.
  m('core', 'vhUSDT', 'Liquidity Hub USDT shares', '0xb846eEbaC8b014296709dc660Bfcb6ea182718e8', '0x7cE6ADF754D0eC81A6CF8ACd9C7454F45077dc61', 12, undefined, 'stable', {
    hub: { asset: addr('0xA11c8D9DC9b66E209Ef60F0C8D969D3CD988782c'), symbol: 'USDT', decimals: 6 },
  }),
  // DeFi
  m('defi', 'USDT', 'Tether (Venus test)', '0x80CC30811e362aC9aB857C3d7875CbcCc0b65750', '0xA11c8D9DC9b66E209Ef60F0C8D969D3CD988782c', 6, 'allocateTo', 'stable'),
  m('defi', 'ANKR', 'Ankr (test)', '0xb677e080148368EeeE70fA3865d07E92c6500174', '0xe4a90EB942CF2DA7238e8F6cC9EF510c49FC8B4B', 18, 'faucet', 'crypto'),
  m('defi', 'BSW', 'Biswap (test)', '0x5e68913fbbfb91af30366ab1B21324410b49a308', '0x7FCC76fc1F573d8Eb445c236Cc282246bC562bCE', 18, 'faucet', 'crypto'),
  m('defi', 'TWT', 'Trust Wallet (test)', '0x4C94e67d239aD585275Fdd3246Ab82c8a2668564', '0xb99C6B26Fdf3678c6e2aff8466E3625a0e7182f8', 18, 'faucet', 'crypto'),
  m('defi', 'PLANET', 'PLANET (test)', '0xe237aA131E7B004aC88CB808Fa56AF3dc4C408f1', '0x52b4E1A2ba407813F829B4b3943A1e57768669A9', 18, 'faucet', 'crypto'),
  // GameFi
  m('gamefi', 'USDT', 'Tether (Venus test)', '0x0bFE4e0B8A2a096A27e5B18b078d25be57C08634', '0xA11c8D9DC9b66E209Ef60F0C8D969D3CD988782c', 6, 'allocateTo', 'stable'),
  m('gamefi', 'RACA', 'Radio Caca (test)', '0x1958035231E125830bA5d17D168cEa07Bb42184a', '0xD60cC803d888A3e743F21D0bdE4bF2cAfdEA1F26', 18, 'faucet', 'crypto'),
  // Liquid Staked BNB
  m('lsbnb', 'WBNB', 'Wrapped BNB', '0x231dED0Dfc99634e52EE1a1329586bc970d773b3', '0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd', 18, undefined, 'bnb', { wrapped: true }),
  m('lsbnb', 'USDT', 'Tether (Venus test)', '0x2197d02cC9cd1ad51317A0a85A656a0c82383A7c', '0xA11c8D9DC9b66E209Ef60F0C8D969D3CD988782c', 6, 'allocateTo', 'stable'),
  m('lsbnb', 'USDD', 'USDD (test)', '0xD5b20708d8f0FcA52cb609938D0594C4e32E5DaD', '0x2E2466e22FcbE0732Be385ee2FBb9C59a1098382', 18, 'faucet', 'stable'),
  m('lsbnb', 'ankrBNB', 'Ankr staked BNB (test)', '0x57a664Dd7f1dE19545fEE9c86C949e3BF43d6D47', '0x5269b7558D3d5E113010Ef1cFF0901c367849CC9', 18, 'faucet', 'bnb'),
  m('lsbnb', 'BNBx', 'Stader BNBx (test)', '0x644A149853E5507AdF3e682218b8AC86cdD62951', '0x327d6E6FAC0228070884e913263CFF9eFed4a2C8', 18, 'faucet', 'bnb'),
  m('lsbnb', 'slisBNB', 'Lista slisBNB (test)', '0xeffE7874C345aE877c1D893cd5160DDD359b24dA', '0xd2aF6A916Bc77764dc63742BC30f71AF4cF423F4', 18, 'faucet', 'bnb'),
  m('lsbnb', 'stkBNB', 'pSTAKE stkBNB (test)', '0x75aa42c832a8911B77219DbeBABBB40040d16987', '0x2999C176eBf66ecda3a646E70CeB5FF4d5fCFb8C', 18, 'faucet', 'bnb'),
  m('lsbnb', 'asBNB', 'Astherus BNB (test)', '0xc9D979AA6F3bE732A53a27188D74e929FD107187', '0xc625f060ad25f4A6c2d9eBF30C133dB61B7AF072', 18, 'faucet', 'bnb'),
];

/** Markets by id. The three the first version offered keep their ids: USDC, USDT, BNB. */
export const VENUS_MARKETS: Record<string, VenusMarketInfo> = Object.fromEntries(VENUS_MARKET_LIST.map((x) => [x.id, x]));

export const marketsOf = (pool: VenusPoolId) => VENUS_MARKET_LIST.filter((x) => x.pool === pool);

/** The test VAI and XVS tokens (not lending markets SNAP! offers). */
export const VAI_TOKEN = { symbol: 'VAI', address: VENUS_VAI, decimals: 18 } as const;
export const XVS_TOKEN = { symbol: 'XVS', address: VENUS_XVS, decimals: 18 } as const;

/** Comptroller action ids (core and isolated): for actionPaused(market, action). */
export const ACTION = { mint: 0, redeem: 1, borrow: 2, repay: 3, enterMarket: 7, exitMarket: 8 } as const;
