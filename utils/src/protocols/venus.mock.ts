import { erc20Abi, getAddress, isAddress, maxUint256 } from 'viem';

import type { ActionOptions, Address, Hex } from '../api.ts';
import { MOCK_PRICES } from './mock-shared.ts';
import { fmt, spendsOf } from './shared.ts';
import type { ActionResult, MockProtocolContext, ProtocolAdapter, SignIntent, SubWalletCall } from './types.ts';
import {
  boostIntent,
  borrowIntent,
  claimIntent,
  claimMarkets,
  collateralIntent,
  comptrollerAbi,
  delegateIntent,
  durationText,
  eModeIntent,
  faucetAmount,
  faucetIntent,
  faucetTokenAbi,
  gatewayAbi,
  governorAbi,
  hubDepositIntent,
  hubWithdrawIntent,
  leverageAbi,
  maxBoost,
  previewBoost,
  previewUnboost,
  revokeIntent,
  unboostIntent,
  inGroup,
  interestRows,
  liquidationPrices,
  marketsOf,
  maxBorrow,
  maxVaiMint,
  maxWithdraw,
  preview,
  primeAbi,
  primeIntent,
  psmAbi,
  psmIntent,
  recordEvent,
  repayBuffer,
  repayIntent,
  rewardsDistributorAbi,
  summarize,
  GAS_RESERVE,
  supplyIntent,
  unwrapIntent,
  vaiControllerAbi,
  vaiMintIntent,
  vaiRepayIntent,
  vaiVaultAbi,
  vaultClaimIntent,
  vaultStakeIntent,
  vaultWithdrawIntent,
  vBnbAbi,
  VENUS_COLLATERAL_GATEWAY,
  VENUS_COMPTROLLER,
  VENUS_GOVERNOR,
  VENUS_LEVERAGE,
  VENUS_MARKETS,
  VENUS_META,
  VENUS_POOL_IDS,
  VENUS_POOLS,
  VENUS_PRIME,
  VENUS_PSM,
  VENUS_VAI,
  VENUS_VAI_CONTROLLER,
  VENUS_VAI_VAULT,
  VENUS_XVS,
  VENUS_XVS_VAULT,
  venusState,
  voteIntent,
  vTokenAbi,
  WBNB,
  wethAbi,
  withdrawIntent,
  xvsVaultAbi,
  type VenusAccount,
  type VenusActions,
  type VenusEModeGroup,
  type VenusLedger,
  type VenusMarketData,
  type VenusMarketInfo,
  type VenusPoolId,
  type VenusProposal,
  type VenusRewards,
  type VenusVai,
  type VenusVault,
  type VenusVaults,
} from './venus.ts';

/**
 * Demo Venus: the same sheets and the same health rules as live, with plausible mainnet-like rates and prices.
 * Venus's test tokens, VAI and XVS live in memory per sub-wallet; BNB is the demo sub-wallet's gas balance, so BNB
 * and WBNB can't be supplied here. Rewards and vault XVS accrue with time; one demo proposal is open for votes.
 */

const PRICE: Record<string, number> = {
  sUSDe: 1.17, SOL: 190, CAKE: 2.4, SolvBTC: 97_000, xSolvBTC: 97_000, asBNB: 640, XAUM: 3_300, NVDAB: 141.25, TSLAB: 248.9, SPCXB: 190, SKHYB: 130,
  'defi:ANKR': 0.03, 'defi:BSW': 0.05, 'defi:TWT': 0.95, 'defi:PLANET': 0.0001, 'gamefi:RACA': 0.0002,
  'lsbnb:ankrBNB': 660, 'lsbnb:BNBx': 670, 'lsbnb:slisBNB': 640, 'lsbnb:stkBNB': 650, 'lsbnb:asBNB': 640,
};
const SUPPLY_ONLY = new Set(['BNB', 'WBNB', 'CAKE', 'sUSDe', 'XAUM', 'xSolvBTC', 'asBNB', 'NVDAB', 'TSLAB', 'SPCXB', 'SKHYB', 'lsbnb:asBNB', 'lsbnb:slisBNB', 'lsbnb:stkBNB']);

function demoData(m: VenusMarketInfo): VenusMarketData {
  const price = PRICE[m.id] ?? (m.kind === 'stable' ? 1 : m.kind === 'bnb' ? MOCK_PRICES.BNB : 1);
  const il = m.pool !== 'core';
  const [cf, lt] = il ? (m.kind === 'stable' ? [0.8, 0.88] : m.kind === 'bnb' ? [0.75, 0.8] : [0.35, 0.4]) : m.kind === 'stable' ? [0.8, 0.85] : m.kind === 'bnb' ? [0.78, 0.8] : m.kind === 'btc' ? [0.75, 0.8] : m.kind === 'stock' ? [0.6, 0.7] : [0.6, 0.65];
  const borrowOpen = !SUPPLY_ONLY.has(m.id);
  const seed = [...m.id].reduce((s, c) => s + c.charCodeAt(0), 0) % 100;
  return {
    id: m.id,
    priceUsd: price,
    collateralFactor: cf,
    liquidationThreshold: lt,
    supplyApy: m.kind === 'stable' ? 3 + seed / 50 : 0.4 + seed / 80,
    borrowApy: m.kind === 'stable' ? 5 + seed / 40 : 1.5 + seed / 50,
    canBorrow: borrowOpen,
    canSupply: true,
    borrowOpen,
    cash: 10n ** BigInt(m.decimals + 9),
    supplyCapLeft: null,
    borrowCapLeft: null,
    xvsRewards: m.pool === 'core' && (m.kind === 'stable' || m.kind === 'bnb'),
    base: { collateralFactor: cf, liquidationThreshold: lt, borrowAllowed: borrowOpen },
  };
}
const DEMO = Object.fromEntries(Object.values(VENUS_MARKETS).map((m) => [m.id, demoData(m)]));

const v = (id: string) => VENUS_MARKETS[id]!.vToken.toLowerCase();
/** The testnet's E-mode groups, as live reads them. */
const DEMO_GROUPS: VenusEModeGroup[] = [
  {
    id: 1,
    label: 'Stablecoins',
    active: true,
    fallback: true,
    markets: {
      [v('USDT')]: { collateralFactor: 0.77, liquidationThreshold: 0.925, borrowAllowed: true },
      [v('USDC')]: { collateralFactor: 0, liquidationThreshold: 0, borrowAllowed: true },
      [v('USDe')]: { collateralFactor: 0.9, liquidationThreshold: 0.925, borrowAllowed: true },
      [v('sUSDe')]: { collateralFactor: 0.895, liquidationThreshold: 0.91, borrowAllowed: false },
    },
  },
  {
    id: 3,
    label: 'BTC',
    active: true,
    fallback: true,
    markets: { [v('SolvBTC')]: { collateralFactor: 0.83, liquidationThreshold: 0.85, borrowAllowed: false }, [v('xSolvBTC')]: { collateralFactor: 0.81, liquidationThreshold: 0.83, borrowAllowed: false } },
  },
  {
    id: 4,
    label: 'BNB',
    active: true,
    fallback: true,
    markets: { [v('WBNB')]: { collateralFactor: 0, liquidationThreshold: 0, borrowAllowed: true }, [v('asBNB')]: { collateralFactor: 0.87, liquidationThreshold: 0.9, borrowAllowed: false } },
  },
];

const XVS_PRICE = 6.2;
const DEMO_VAULTS = [
  { id: 'xvs:0', name: 'XVS Vault (VAI pool)', token: { symbol: 'VAI', address: VENUS_VAI, decimals: 18 }, lockSeconds: 300, aprPct: 4.1, prime: false },
  { id: 'xvs:1', name: 'XVS Vault (XVS pool)', token: { symbol: 'XVS', address: VENUS_XVS, decimals: 18 }, lockSeconds: 300, aprPct: 6.8, prime: true },
  { id: 'vai', name: 'VAI Vault', token: { symbol: 'VAI', address: VENUS_VAI, decimals: 18 }, lockSeconds: 0, aprPct: null as number | null, prime: false },
];
const PRIME_MIN = 1_000n * 10n ** 18n;
const PRIME_PERIOD = 600;

interface Stake {
  staked: bigint;
  pending: bigint;
  since: number;
  requests: { amount: bigint; unlockAt: number }[];
}

interface Book {
  /** Token balances by address (lower case): Venus's test tokens, WBNB, VAI, XVS. */
  tokens: Record<string, bigint>;
  supplied: Record<string, bigint>;
  borrowed: Record<string, bigint>;
  collateral: Set<string>;
  eMode: number;
  vaiDebt: bigint;
  rewards: Record<string, { at: number; amount: bigint }>;
  stakes: Record<string, Stake>;
  prime: { holder: boolean; stakedAt: number };
  delegate: Address | null;
  votes: Record<number, 0 | 1 | 2>;
  ledger: VenusLedger;
  delegates: { leverage: boolean; gateway: boolean };
}

export function createVenusMock(ctx: MockProtocolContext): ProtocolAdapter<VenusActions> {
  const book = (i: number) =>
    ctx.memory<Book>(i, () => ({
      tokens: {},
      supplied: {},
      borrowed: {},
      collateral: new Set(),
      eMode: 0,
      vaiDebt: 0n,
      rewards: {},
      stakes: {},
      prime: { holder: false, stakedAt: 0 },
      delegate: null,
      votes: {},
      ledger: {},
      delegates: { leverage: false, gateway: false },
    }));
  const tok = (b: Book, a: Address) => b.tokens[a.toLowerCase()] ?? 0n;
  const addTok = (b: Book, a: Address, d: bigint) => {
    const n = tok(b, a) + d;
    if (n < 0n) throw new Error('Not enough tokens in this account');
    b.tokens[a.toLowerCase()] = n;
  };
  const now = () => Math.floor(Date.now() / 1000);

  function account(i: number, pool: VenusPoolId = 'core'): VenusAccount {
    const b = book(i);
    const gas = ctx.wallet.gas(i);
    const core = pool === 'core';
    const group = core && b.eMode ? DEMO_GROUPS.find((g) => g.id === b.eMode) : undefined;
    const markets = marketsOf(pool).map((info) => {
      const d = DEMO[info.id]!;
      const supplied = b.supplied[info.id] ?? 0n;
      return {
        ...info,
        ...d,
        ...(group ? inGroup({ ...d, vToken: info.vToken }, group) : {}),
        wallet: info.underlying ? tok(b, info.underlying) : gas,
        supplied,
        // 1 vToken = 0.02 underlying, as Venus's starting exchange rate.
        vTokens: (supplied * 50n * 10n ** 8n) / 10n ** BigInt(info.decimals),
        borrowed: b.borrowed[info.id] ?? 0n,
        allowance: 0n,
        collateral: b.collateral.has(info.id),
      };
    });
    return summarize(ctx.address(i), markets, gas, 0, Date.now(), { pool, vaiDebt: core ? b.vaiDebt : 0n, eMode: core ? b.eMode : 0, eModeGroups: core ? DEMO_GROUPS : [], gasReserve: ctx.gasless(i) ? 0n : GAS_RESERVE });
  }

  const wallet = (i: number) => ({ address: ctx.address(i) });
  /** All of an action's calls as one transaction (one sheet, one demo fee), as live. */
  const send = async (i: number, calls: SubWalletCall[], intent: SignIntent, opts?: ActionOptions): Promise<Hex[]> => {
    const r = await ctx.sendCalls(i, calls, { ...opts, intent: opts?.intent ?? intent, spends: spendsOf(calls) });
    return r.hashes?.length ? [...new Set(r.hashes)] : [r.hash];
  };
  const refuse = (r: { refusal: string | null }) => {
    if (r.refusal) throw new Error(r.refusal);
  };
  const marketOf = (id: string) => {
    const m = VENUS_MARKETS[id];
    if (!m) throw new Error('Unknown Venus market');
    return m;
  };
  const noBnb = (m: VenusMarketInfo) => {
    if (!m.underlying || m.wrapped) throw new Error(`The demo lends test tokens only: supply a test token here, or switch to live mode to use ${m.symbol}`);
  };
  const other = (i: number, a: Address) => {
    if (!isAddress(a, { strict: false })) throw new Error('Enter a valid address (0x followed by 40 hex characters)');
    if (getAddress(a) === getAddress(ctx.address(i))) throw new Error('That is this account: use the normal form');
    return getAddress(a);
  };
  const record = (i: number, id: string, kind: 'supply' | 'withdraw' | 'borrow' | 'repay', amount: bigint, hash: Hex | undefined, position: bigint, all: boolean, forWho?: Address) => {
    const b = book(i);
    b.ledger = recordEvent(b.ledger, ctx.address(i), id, { at: Date.now(), kind, amount: amount.toString(), hash, for: forWho }, position, all);
  };
  /** Demo debts of other addresses, for repaying on behalf. */
  const othersDebt = new Map<string, bigint>();

  // ---------------------------------------------------------------- rewards and vaults (accrue with time)

  /** Core XVS accrues on supply and borrow in markets with XVS rewards; isolated pools pay their own token. */
  function rewardsOf(i: number, pool: VenusPoolId): VenusRewards {
    const b = book(i);
    const a = account(i, pool);
    const usd = a.markets.reduce((s, m) => s + ((m.xvsRewards || pool !== 'core' ? Number(m.supplied) + Number(m.borrowed) : 0) / 10 ** m.decimals) * m.priceUsd, 0);
    const r = (b.rewards[pool] ??= { at: Date.now(), amount: 0n });
    const mins = (Date.now() - r.at) / 60_000;
    r.amount += BigInt(Math.floor(usd * 0.00002 * mins * 1e18));
    r.at = Date.now();
    const token = pool === 'core' ? { token: VENUS_XVS, symbol: 'XVS' } : pool === 'defi' ? { token: VENUS_MARKETS['defi:BSW']!.underlying!, symbol: 'BSW' } : pool === 'gamefi' ? { token: VENUS_MARKETS['gamefi:RACA']!.underlying!, symbol: 'RACA' } : { token: VENUS_MARKETS['lsbnb:USDD']!.underlying!, symbol: 'USDD' };
    return { pool, items: [{ distributor: pool === 'core' ? VENUS_COMPTROLLER : VENUS_POOLS[pool].comptroller, ...token, decimals: 18, amount: r.amount, funded: true }], at: Date.now() };
  }

  function stake(b: Book, id: string): Stake {
    const s = (b.stakes[id] ??= { staked: 0n, pending: 0n, since: Date.now(), requests: [] });
    const apr = DEMO_VAULTS.find((x) => x.id === id)?.aprPct ?? 3;
    const price = id === 'xvs:1' ? XVS_PRICE : 1;
    const years = (Date.now() - s.since) / (365 * 86_400_000);
    // Demo accrual runs 10,000x faster than a year so it moves while you watch.
    s.pending += BigInt(Math.floor(((Number(s.staked) * price * (apr / 100) * years * 10_000) / XVS_PRICE)));
    s.since = Date.now();
    return s;
  }

  function vaultsOf(i: number): VenusVaults {
    const b = book(i);
    const vaults: VenusVault[] = DEMO_VAULTS.map((d) => {
      const s = stake(b, d.id);
      const unlocked = s.requests.filter((r) => r.unlockAt <= now()).reduce((x, r) => x + r.amount, 0n);
      return { ...d, wallet: tok(b, d.token.address), staked: s.staked, pending: s.pending, requests: s.requests, withdrawable: unlocked };
    });
    const primeStake = b.stakes['xvs:1']?.staked ?? 0n;
    const remaining = b.prime.stakedAt ? Math.max(0, b.prime.stakedAt + PRIME_PERIOD - now()) : 0;
    const pending = b.prime.holder ? [{ vToken: VENUS_MARKETS.USDT!.vToken, token: VENUS_MARKETS.USDT!.underlying!, symbol: 'USDT', decimals: 6, amount: 1_250_000n }] : [];
    return {
      vaults,
      prime: { holder: b.prime.holder, stakedAt: b.prime.stakedAt, remaining, minimum: PRIME_MIN, staked: primeStake, pending, paused: false, periodSeconds: PRIME_PERIOD },
      votes: { delegate: b.delegate, power: b.delegate && getAddress(b.delegate) === getAddress(ctx.address(i)) ? primeStake : 0n },
      xvsPriceUsd: XVS_PRICE,
      at: Date.now(),
    };
  }

  function vaiOf(i: number): VenusVai {
    const b = book(i);
    const a = account(i, 'core');
    const room = a.borrowLimitUsd - a.borrowedUsd;
    return {
      debt: b.vaiDebt,
      wallet: tok(b, VENUS_VAI),
      usdt: tok(b, VENUS_MARKETS.USDT!.underlying!),
      mintable: room > 0 && b.prime.holder ? BigInt(Math.floor(room * 1e6)) * 10n ** 12n : 0n,
      primeOnly: true,
      isPrime: b.prime.holder,
      repayApr: 3,
      mintFeePct: 0.01,
      psm: { paused: false, feeInPct: 0, feeOutPct: 1, vaiPerUsdt: 1, roomVai: 5_000_000n * 10n ** 18n },
    };
  }

  const PROPOSALS: VenusProposal[] = [
    { id: 732, title: 'VIP-690 [BNB Chain Testnet] Raise the USDT borrow cap', state: 'Active', endBlock: 150_100_000, forVotes: 412_000n * 10n ** 18n, againstVotes: 3_100n * 10n ** 18n, abstainVotes: 0n },
    { id: 731, title: 'VIP-684 Addendum [BNB Chain Testnet] Configure the redemption path', state: 'Executed', endBlock: 147_045_058, forVotes: 600_000n * 10n ** 18n, againstVotes: 0n, abstainVotes: 0n },
    { id: 730, title: 'VIP-684 [BNB Chain Testnet] Configure Smart DCA', state: 'Executed', endBlock: 144_792_348, forVotes: 600_000n * 10n ** 18n, againstVotes: 0n, abstainVotes: 0n },
  ];

  const vaultOf = (i: number, id: string) => {
    const all = vaultsOf(i);
    const x = all.vaults.find((y) => y.id === id);
    if (!x) throw new Error('Unknown vault');
    return x;
  };
  const pidOf = (x: VenusVault) => BigInt(x.id.slice(4));

  const actions: VenusActions = {
    pools: () => VENUS_POOL_IDS.map((p) => VENUS_POOLS[p]),
    async markets(pool = 'core') {
      await ctx.sleep(150);
      return marketsOf(pool).map((info) => ({ ...info, ...DEMO[info.id]! }));
    },
    preview,
    maxBorrow,
    maxWithdraw,
    maxVaiMint,
    liquidationPrices,
    faucetAmount,
    async account(i, pool) {
      await ctx.sleep(300);
      return account(i, pool ?? 'core');
    },

    async getTestTokens(i, p, opts) {
      const m = marketOf(p.asset);
      if (!m.faucet || !m.underlying) throw new Error(`${m.symbol} has no test faucet`);
      if (p.amount <= 0n) throw new Error('Enter an amount above zero');
      const call: SubWalletCall =
        m.faucet === 'allocateTo'
          ? { address: m.underlying, abi: faucetTokenAbi, functionName: 'allocateTo', args: [ctx.address(i), p.amount] }
          : { address: m.underlying, abi: faucetTokenAbi, functionName: 'faucet', args: [p.amount] };
      const hashes = await send(i, [call], faucetIntent(m, p.amount, wallet(i)), opts);
      addTok(book(i), m.underlying, p.amount);
      return { hashes, detail: `Got ${fmt(p.amount, m.decimals)} ${m.symbol} (Venus test tokens)` };
    },

    async supply(i, p, opts) {
      const m = marketOf(p.asset);
      noBnb(m);
      const behalf = p.onBehalfOf ? other(i, p.onBehalfOf) : undefined;
      const a = account(i, m.pool);
      refuse(preview(a, { kind: 'supply', asset: p.asset, amount: p.amount }));
      const b = book(i);
      const enter = !behalf && !!p.collateral && !b.collateral.has(p.asset);
      const calls: SubWalletCall[] = [
        { address: m.underlying!, abi: erc20Abi, functionName: 'approve', args: [m.vToken, p.amount] },
        behalf ? { address: m.vToken, abi: vTokenAbi, functionName: 'mintBehalf', args: [behalf, p.amount] } : { address: m.vToken, abi: vTokenAbi, functionName: 'mint', args: [p.amount] },
        ...(enter ? [{ address: VENUS_POOLS[m.pool].comptroller, abi: comptrollerAbi, functionName: 'enterMarkets', args: [[m.vToken]] }] : []),
      ];
      const hashes = await send(i, calls, supplyIntent(a, p.asset, p.amount, !!p.collateral && !behalf, wallet(i), { onBehalfOf: behalf }), opts);
      addTok(b, m.underlying!, -p.amount);
      const before = b.supplied[p.asset] ?? 0n;
      if (!behalf) b.supplied[p.asset] = before + p.amount;
      if (enter) b.collateral.add(p.asset);
      record(i, m.id, 'supply', p.amount, hashes.at(-1), before, false, behalf);
      return { hashes, detail: behalf ? `Supplied ${fmt(p.amount, m.decimals)} ${m.symbol} for ${behalf.slice(0, 6)}…${behalf.slice(-4)}` : `Supplied ${fmt(p.amount, m.decimals)} ${m.symbol}${enter ? ' as collateral' : ''}` };
    },

    async withdraw(i, p, opts) {
      const m = marketOf(p.asset);
      const a = account(i, m.pool);
      const cur = a.markets.find((x) => x.id === p.asset)!;
      if (cur.supplied === 0n) throw new Error(`No ${m.symbol} is supplied`);
      const all = p.amount === 'all' || p.amount >= cur.supplied;
      const amount = all ? cur.supplied : (p.amount as bigint);
      refuse(preview(a, { kind: 'withdraw', asset: p.asset, amount }));
      const abi = m.underlying ? vTokenAbi : vBnbAbi;
      const call: SubWalletCall = all ? { address: m.vToken, abi, functionName: 'redeem', args: [cur.vTokens] } : { address: m.vToken, abi, functionName: 'redeemUnderlying', args: [amount] };
      const hashes = await send(i, [call], withdrawIntent(a, p.asset, amount, all, wallet(i)), opts);
      const b = book(i);
      b.supplied[p.asset] = cur.supplied - amount;
      addTok(b, m.underlying!, amount);
      record(i, m.id, 'withdraw', amount, hashes[0], cur.supplied, all);
      return { hashes, detail: `Withdrew ${all ? 'all ' : ''}${fmt(amount, m.decimals)} ${m.symbol}` };
    },

    async setCollateral(i, p, opts) {
      const m = marketOf(p.asset);
      const a = account(i, m.pool);
      const b = book(i);
      if (b.collateral.has(p.asset) === p.enabled) return { hashes: [], detail: `${m.symbol} is already ${p.enabled ? 'collateral' : 'not collateral'}` };
      refuse(preview(a, { kind: 'collateral', asset: p.asset, enabled: p.enabled }));
      const comptroller = VENUS_POOLS[m.pool].comptroller;
      const call: SubWalletCall = p.enabled
        ? { address: comptroller, abi: comptrollerAbi, functionName: 'enterMarkets', args: [[m.vToken]] }
        : { address: comptroller, abi: comptrollerAbi, functionName: 'exitMarket', args: [m.vToken] };
      const hashes = await send(i, [call], collateralIntent(a, p.asset, p.enabled, wallet(i)), opts);
      if (p.enabled) b.collateral.add(p.asset);
      else b.collateral.delete(p.asset);
      return { hashes, detail: p.enabled ? `${m.symbol} is now collateral` : `${m.symbol} is no longer collateral` };
    },

    async borrow(i, p, opts) {
      const m = marketOf(p.asset);
      const a = account(i, m.pool);
      refuse(preview(a, { kind: 'borrow', asset: p.asset, amount: p.amount }));
      const call: SubWalletCall = { address: m.vToken, abi: m.underlying ? vTokenAbi : vBnbAbi, functionName: 'borrow', args: [p.amount] };
      const hashes = await send(i, [call], borrowIntent(a, p.asset, p.amount, wallet(i)), opts);
      const b = book(i);
      const before = b.borrowed[p.asset] ?? 0n;
      b.borrowed[p.asset] = before + p.amount;
      addTok(b, m.underlying!, p.amount);
      record(i, m.id, 'borrow', p.amount, hashes[0], before, false);
      return { hashes, detail: `Borrowed ${fmt(p.amount, m.decimals)} ${m.symbol}` };
    },

    async repay(i, p, opts): Promise<ActionResult> {
      const m = marketOf(p.asset);
      noBnb(m);
      const behalf = p.onBehalfOf ? other(i, p.onBehalfOf) : undefined;
      const a = account(i, m.pool);
      const b = book(i);
      const debt = behalf ? await actions.debtOf(behalf, p.asset) : (b.borrowed[p.asset] ?? 0n);
      if (debt === 0n) throw new Error(behalf ? `${behalf.slice(0, 6)}…${behalf.slice(-4)} owes no ${m.symbol} in this pool` : `Nothing to repay: no ${m.symbol} is borrowed`);
      const all = p.amount === 'all' || p.amount >= debt;
      const amount = all ? debt : (p.amount as bigint);
      if (amount <= 0n) throw new Error('Enter an amount above zero');
      const need = all ? amount + repayBuffer(amount) : amount;
      const have = tok(b, m.underlying!);
      let topUp = 0n;
      if (have < need) {
        if (!all || !m.faucet) throw new Error(`This account has only ${fmt(have, m.decimals)} ${m.symbol}`);
        topUp = need - have;
      }
      const calls: SubWalletCall[] = [
        ...(topUp > 0n
          ? [m.faucet === 'allocateTo' ? { address: m.underlying!, abi: faucetTokenAbi, functionName: 'allocateTo', args: [ctx.address(i), topUp] } : { address: m.underlying!, abi: faucetTokenAbi, functionName: 'faucet', args: [topUp] }]
          : []),
        { address: m.underlying!, abi: erc20Abi, functionName: 'approve', args: [m.vToken, need] },
        behalf
          ? { address: m.vToken, abi: vTokenAbi, functionName: 'repayBorrowBehalf', args: [behalf, all ? maxUint256 : amount] }
          : { address: m.vToken, abi: vTokenAbi, functionName: 'repayBorrow', args: [all ? maxUint256 : amount] },
      ];
      const hashes = await send(i, calls, repayIntent(a, p.asset, amount, all, topUp, wallet(i), behalf), opts);
      addTok(b, m.underlying!, topUp - amount);
      if (behalf) othersDebt.set(`${behalf.toLowerCase()}:${p.asset}`, debt - amount);
      else b.borrowed[p.asset] = debt - amount;
      record(i, m.id, 'repay', amount, hashes.at(-1), debt, all, behalf);
      return { hashes, detail: behalf ? `Repaid ${all ? 'all ' : ''}${fmt(amount, m.decimals)} ${m.symbol} for ${behalf.slice(0, 6)}…${behalf.slice(-4)}` : `Repaid ${all ? 'all ' : ''}${fmt(amount, m.decimals)} ${m.symbol}` };
    },

    async debtOf(borrower, asset) {
      const m = marketOf(asset);
      await ctx.sleep(200);
      if (!isAddress(borrower, { strict: false })) throw new Error('Enter a valid address');
      const key = `${borrower.toLowerCase()}:${asset}`;
      // A demo stranger owes about $50 in every borrowable market.
      if (!othersDebt.has(key)) othersDebt.set(key, DEMO[asset]!.canBorrow ? BigInt(Math.floor((50 / DEMO[asset]!.priceUsd) * 10 ** Math.min(m.decimals, 12))) * 10n ** BigInt(Math.max(0, m.decimals - 12)) : 0n);
      return othersDebt.get(key)!;
    },

    async unwrap(i, p, opts) {
      if (p.amount <= 0n) throw new Error('Enter an amount above zero');
      const b = book(i);
      if (p.amount > tok(b, WBNB)) throw new Error(`This account has only ${fmt(tok(b, WBNB), 18)} WBNB`);
      const hashes = await send(i, [{ address: WBNB, abi: wethAbi, functionName: 'withdraw', args: [p.amount] }], unwrapIntent(p.amount, wallet(i)), opts);
      addTok(b, WBNB, -p.amount);
      return { hashes, detail: `Unwrapped ${fmt(p.amount, 18)} WBNB` };
    },

    async setEMode(i, p, opts) {
      const a = account(i, 'core');
      refuse(preview(a, { kind: 'emode', group: p.group }));
      const hashes = await send(i, [{ address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'enterPool', args: [BigInt(p.group)] }], eModeIntent(a, p.group, wallet(i)), opts);
      book(i).eMode = p.group;
      return { hashes, detail: p.group === 0 ? 'Left E-mode' : `${DEMO_GROUPS.find((g) => g.id === p.group)?.label} E-mode is on` };
    },

    async rewards(i, pool) {
      await ctx.sleep(300);
      return rewardsOf(i, pool);
    },

    async claimRewards(i, p, opts) {
      const r = rewardsOf(i, p.pool);
      const due = r.items.filter((x) => x.amount > 0n);
      if (!due.length) throw new Error('No rewards to claim yet');
      const me = ctx.address(i);
      const calls: SubWalletCall[] = p.pool === 'core' ? [{ address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'claimVenus', args: [me, claimMarkets(undefined, account(i, 'core'))] }] : due.map((x) => ({ address: x.distributor, abi: rewardsDistributorAbi, functionName: 'claimRewardToken', args: [me] }));
      const hashes = await send(i, calls, claimIntent(r, wallet(i)), opts);
      const b = book(i);
      for (const x of due) addTok(b, x.token, x.amount);
      b.rewards[p.pool] = { at: Date.now(), amount: 0n };
      return { hashes, detail: `Claimed ${due.map((x) => `${fmt(x.amount, x.decimals, 6)} ${x.symbol}`).join(', ')}` };
    },

    async vai(i) {
      await ctx.sleep(300);
      return vaiOf(i);
    },

    async mintVai(i, p, opts) {
      const a = account(i, 'core');
      const v = vaiOf(i);
      refuse(preview(a, { kind: 'vai-mint', amount: p.amount }, v));
      const hashes = await send(i, [{ address: VENUS_VAI_CONTROLLER, abi: vaiControllerAbi, functionName: 'mintVAI', args: [p.amount] }], vaiMintIntent(a, p.amount, v.mintFeePct, wallet(i)), opts);
      const b = book(i);
      b.vaiDebt += p.amount;
      addTok(b, VENUS_VAI, p.amount);
      return { hashes, detail: `Minted ${fmt(p.amount, 18)} VAI` };
    },

    async repayVai(i, p, opts) {
      const a = account(i, 'core');
      const b = book(i);
      if (b.vaiDebt === 0n) throw new Error('No VAI to repay');
      const all = p.amount === 'all' || p.amount >= b.vaiDebt;
      const amount = all ? b.vaiDebt : (p.amount as bigint);
      if (tok(b, VENUS_VAI) < amount) throw new Error(`This account has only ${fmt(tok(b, VENUS_VAI), 18)} VAI: get more from the Peg Stability Module`);
      const hashes = await send(
        i,
        [
          { address: VENUS_VAI, abi: erc20Abi, functionName: 'approve', args: [VENUS_VAI_CONTROLLER, amount] },
          { address: VENUS_VAI_CONTROLLER, abi: vaiControllerAbi, functionName: 'repayVAI', args: [amount] },
        ],
        vaiRepayIntent(a, amount, all, wallet(i)),
        opts,
      );
      b.vaiDebt -= amount;
      addTok(b, VENUS_VAI, -amount);
      return { hashes, detail: `Repaid ${all ? 'all ' : ''}${fmt(amount, 18)} VAI` };
    },

    async swapPsm(i, p, opts) {
      if (p.usdt <= 0n) throw new Error('Enter an amount above zero');
      const b = book(i);
      const usdt = VENUS_MARKETS.USDT!.underlying!;
      const me = ctx.address(i);
      const vai = p.usdt * 10n ** 12n;
      if (p.direction === 'toVai') {
        if (p.usdt > tok(b, usdt)) throw new Error(`This account has only ${fmt(tok(b, usdt), 6)} USDT: get test USDT first`);
        const hashes = await send(
          i,
          [
            { address: usdt, abi: erc20Abi, functionName: 'approve', args: [VENUS_PSM, p.usdt] },
            { address: VENUS_PSM, abi: psmAbi, functionName: 'swapStableForVAI', args: [me, p.usdt] },
          ],
          psmIntent('toVai', p.usdt, vai, 0, wallet(i)),
          opts,
        );
        addTok(b, usdt, -p.usdt);
        addTok(b, VENUS_VAI, vai);
        return { hashes, detail: `Swapped ${fmt(p.usdt, 6)} USDT for ${fmt(vai, 18)} VAI` };
      }
      const cost = (vai * 101n) / 100n;
      if (cost > tok(b, VENUS_VAI)) throw new Error(`That needs ${fmt(cost, 18)} VAI and this account has ${fmt(tok(b, VENUS_VAI), 18)}`);
      const hashes = await send(
        i,
        [
          { address: VENUS_VAI, abi: erc20Abi, functionName: 'approve', args: [VENUS_PSM, cost] },
          { address: VENUS_PSM, abi: psmAbi, functionName: 'swapVAIForStable', args: [me, p.usdt] },
        ],
        psmIntent('toUsdt', p.usdt, cost, 1, wallet(i)),
        opts,
      );
      addTok(b, VENUS_VAI, -cost);
      addTok(b, usdt, p.usdt);
      return { hashes, detail: `Swapped ${fmt(cost, 18)} VAI for ${fmt(p.usdt, 6)} USDT` };
    },

    async vaults(i) {
      await ctx.sleep(300);
      return vaultsOf(i);
    },

    async vaultStake(i, p, opts) {
      const x = vaultOf(i, p.vault);
      if (p.amount <= 0n) throw new Error('Enter an amount above zero');
      if (p.amount > x.wallet) throw new Error(`This account has only ${fmt(x.wallet, 18)} ${x.token.symbol}`);
      const target = x.id === 'vai' ? VENUS_VAI_VAULT : VENUS_XVS_VAULT;
      const hashes = await send(
        i,
        [
          { address: x.token.address, abi: erc20Abi, functionName: 'approve', args: [target, p.amount] },
          x.id === 'vai' ? { address: VENUS_VAI_VAULT, abi: vaiVaultAbi, functionName: 'deposit', args: [p.amount] } : { address: VENUS_XVS_VAULT, abi: xvsVaultAbi, functionName: 'deposit', args: [VENUS_XVS, pidOf(x), p.amount] },
        ],
        vaultStakeIntent(x, p.amount, wallet(i)),
        opts,
      );
      const b = book(i);
      addTok(b, x.token.address, -p.amount);
      stake(b, x.id).staked += p.amount;
      return { hashes, detail: `Staked ${fmt(p.amount, 18)} ${x.token.symbol} in the ${x.name}` };
    },

    async vaultWithdraw(i, p, opts) {
      const x = vaultOf(i, p.vault);
      if (p.amount <= 0n) throw new Error('Enter an amount above zero');
      if (p.amount > x.staked) throw new Error(`Only ${fmt(x.staked, 18)} ${x.token.symbol} is staked`);
      const vai = x.id === 'vai';
      const call: SubWalletCall = vai ? { address: VENUS_VAI_VAULT, abi: vaiVaultAbi, functionName: 'withdraw', args: [p.amount] } : { address: VENUS_XVS_VAULT, abi: xvsVaultAbi, functionName: 'requestWithdrawal', args: [VENUS_XVS, pidOf(x), p.amount] };
      const hashes = await send(i, [call], vaultWithdrawIntent(x, p.amount, vai ? 'withdraw' : 'request', wallet(i)), opts);
      const b = book(i);
      const s = stake(b, x.id);
      s.staked -= p.amount;
      if (vai) addTok(b, VENUS_VAI, p.amount);
      else s.requests.push({ amount: p.amount, unlockAt: now() + x.lockSeconds });
      if (x.prime && s.staked < PRIME_MIN) b.prime = { holder: false, stakedAt: 0 };
      return { hashes, detail: vai ? `Withdrew ${fmt(p.amount, 18)} VAI from the VAI Vault` : `Requested ${fmt(p.amount, 18)} ${x.token.symbol}: withdraw it in ${durationText(x.lockSeconds)}` };
    },

    async vaultExecute(i, p, opts) {
      const x = vaultOf(i, p.vault);
      if (x.id === 'vai') throw new Error('The VAI Vault pays out at once: use Withdraw');
      if (x.withdrawable === 0n) throw new Error(x.requests.length ? `Nothing unlocked yet: the next request unlocks in ${durationText(Math.max(0, Math.min(...x.requests.map((r) => r.unlockAt)) - now()))}` : 'No withdrawal requested');
      const hashes = await send(i, [{ address: VENUS_XVS_VAULT, abi: xvsVaultAbi, functionName: 'executeWithdrawal', args: [VENUS_XVS, pidOf(x)] }], vaultWithdrawIntent(x, x.withdrawable, 'execute', wallet(i)), opts);
      const b = book(i);
      const s = stake(b, x.id);
      s.requests = s.requests.filter((r) => r.unlockAt > now());
      addTok(b, x.token.address, x.withdrawable);
      return { hashes, detail: `Withdrew ${fmt(x.withdrawable, 18)} ${x.token.symbol} from the ${x.name}` };
    },

    async vaultClaim(i, p, opts) {
      const x = vaultOf(i, p.vault);
      if (x.pending === 0n) throw new Error('No XVS earned yet');
      const call: SubWalletCall = x.id === 'vai' ? { address: VENUS_VAI_VAULT, abi: vaiVaultAbi, functionName: 'claim' } : { address: VENUS_XVS_VAULT, abi: xvsVaultAbi, functionName: 'claim', args: [ctx.address(i), VENUS_XVS, pidOf(x)] };
      const hashes = await send(i, [call], vaultClaimIntent(x, wallet(i)), opts);
      const b = book(i);
      stake(b, x.id).pending = 0n;
      addTok(b, VENUS_XVS, x.pending);
      return { hashes, detail: `Claimed ${fmt(x.pending, 18, 6)} XVS` };
    },

    async delegateVotes(i, p, opts) {
      if (!isAddress(p.to, { strict: false })) throw new Error('Enter a valid address');
      const to = getAddress(p.to);
      const self = to === getAddress(ctx.address(i));
      const hashes = await send(i, [{ address: VENUS_XVS_VAULT, abi: xvsVaultAbi, functionName: 'delegate', args: [to] }], delegateIntent(to, self, vaultsOf(i).prime.staked, wallet(i)), opts);
      book(i).delegate = to;
      return { hashes, detail: self ? 'This account now votes with its own XVS' : `Votes delegated to ${to.slice(0, 6)}…${to.slice(-4)}` };
    },

    async primeStart(i, opts) {
      const s = vaultsOf(i).prime;
      if (s.holder) throw new Error('This account already holds Prime');
      if (s.staked < s.minimum) throw new Error(`Prime needs ${fmt(s.minimum, 18)} XVS staked in the XVS Vault; this account has ${fmt(s.staked, 18)}`);
      if (s.stakedAt) throw new Error('The Prime countdown is already running');
      const hashes = await send(i, [{ address: VENUS_PRIME, abi: primeAbi, functionName: 'xvsUpdated', args: [ctx.address(i)] }], primeIntent('start', wallet(i)), opts);
      book(i).prime.stakedAt = now();
      return { hashes, detail: `Prime countdown started: claim it in ${durationText(PRIME_PERIOD)}` };
    },

    async primeClaim(i, opts) {
      const s = vaultsOf(i).prime;
      if (s.holder) throw new Error('This account already holds Prime');
      if (!s.stakedAt) throw new Error(`Stake ${fmt(s.minimum, 18)} XVS in the XVS Vault first, then start the countdown`);
      if (s.remaining > 0) throw new Error(`Prime can be claimed in ${durationText(s.remaining)}`);
      const hashes = await send(i, [{ address: VENUS_PRIME, abi: primeAbi, functionName: 'claim' }], primeIntent('claim', wallet(i)), opts);
      book(i).prime.holder = true;
      return { hashes, detail: 'This account now holds Venus Prime' };
    },

    async primeClaimInterest(i, p, opts) {
      const r = vaultsOf(i).prime.pending.find((x) => x.vToken.toLowerCase() === p.vToken.toLowerCase());
      if (!r) throw new Error('No Prime interest on that market');
      const hashes = await send(i, [{ address: VENUS_PRIME, abi: primeAbi, functionName: 'claimInterest', args: [getAddress(p.vToken)] }], primeIntent('interest', wallet(i), { symbol: r.symbol, amount: fmt(r.amount, r.decimals, 6) }), opts);
      addTok(book(i), r.token, r.amount);
      return { hashes, detail: `Claimed ${fmt(r.amount, r.decimals, 6)} ${r.symbol} of Prime interest` };
    },

    async proposals(i) {
      await ctx.sleep(300);
      const b = book(i);
      return PROPOSALS.map((p) => (b.votes[p.id] !== undefined ? { ...p, voted: { support: b.votes[p.id]!, votes: vaultsOf(i).votes.power } } : p));
    },

    async vote(i, p, opts) {
      const prop = (await actions.proposals(i)).find((x) => x.id === p.proposalId);
      if (!prop) throw new Error('Unknown proposal');
      if (prop.state !== 'Active') throw new Error(`Proposal ${prop.id} is ${prop.state.toLowerCase()}: only active proposals take votes`);
      if (prop.voted) throw new Error('This account already voted on it');
      const power = vaultsOf(i).votes.power;
      const hashes = await send(i, [{ address: VENUS_GOVERNOR, abi: governorAbi, functionName: 'castVote', args: [BigInt(p.proposalId), p.support] }], voteIntent(prop, p.support, power, wallet(i)), opts);
      book(i).votes[p.proposalId] = p.support;
      return { hashes, detail: `Voted ${['Against', 'For', 'Abstain'][p.support]} on proposal ${p.proposalId}` };
    },

    previewBoost: (a, asset, seed, flash) => previewBoost(a, asset, seed, flash),
    maxBoost,
    previewUnboost,

    async permissions(i) {
      await ctx.sleep(150);
      return { ...book(i).delegates };
    },

    async boost(i, p, opts) {
      const m = marketOf(p.asset);
      const a = account(i, 'core');
      refuse(previewBoost(a, p.asset, p.seed, p.flash));
      const b = book(i);
      const calls: SubWalletCall[] = [
        ...(!b.delegates.leverage ? [{ address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'updateDelegate', args: [VENUS_LEVERAGE, true] }] : []),
        ...(p.seed > 0n ? [{ address: m.underlying!, abi: erc20Abi, functionName: 'approve', args: [VENUS_LEVERAGE, p.seed] }] : []),
        { address: VENUS_LEVERAGE, abi: leverageAbi, functionName: 'enterSingleAssetLeverage', args: [m.vToken, p.seed, p.flash] },
      ];
      const hashes = await send(i, calls, boostIntent(a, p.asset, p.seed, p.flash, wallet(i), { delegate: !b.delegates.leverage }), opts);
      b.delegates.leverage = true;
      addTok(b, m.underlying!, -p.seed);
      const sup = b.supplied[p.asset] ?? 0n;
      const bor = b.borrowed[p.asset] ?? 0n;
      b.supplied[p.asset] = sup + p.seed + p.flash;
      b.borrowed[p.asset] = bor + p.flash;
      b.collateral.add(p.asset);
      record(i, m.id, 'supply', p.seed + p.flash, hashes.at(-1), sup, false);
      record(i, m.id, 'borrow', p.flash, hashes.at(-1), bor, false);
      return { hashes, detail: `Boosted ${m.symbol}: supplied ${fmt(p.seed + p.flash, m.decimals)}, borrowed ${fmt(p.flash, m.decimals)}` };
    },

    async unboost(i, p, opts) {
      const m = marketOf(p.asset);
      const a = account(i, 'core');
      refuse(previewUnboost(a, p.asset));
      const b = book(i);
      const debt = b.borrowed[p.asset] ?? 0n;
      const calls: SubWalletCall[] = [
        ...(!b.delegates.leverage ? [{ address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'updateDelegate', args: [VENUS_LEVERAGE, true] }] : []),
        { address: VENUS_LEVERAGE, abi: leverageAbi, functionName: 'exitSingleAssetLeverage', args: [m.vToken, debt + repayBuffer(debt)] },
      ];
      const hashes = await send(i, calls, unboostIntent(a, p.asset, wallet(i), { delegate: !b.delegates.leverage }), opts);
      b.delegates.leverage = true;
      const sup = b.supplied[p.asset] ?? 0n;
      b.borrowed[p.asset] = 0n;
      b.supplied[p.asset] = sup - debt;
      record(i, m.id, 'repay', debt, hashes.at(-1), debt, true);
      record(i, m.id, 'withdraw', debt, hashes.at(-1), sup, false);
      return { hashes, detail: `Closed the ${m.symbol} Boost: repaid ${fmt(debt, m.decimals)}` };
    },

    async hubQuote(asset, p) {
      const m = marketOf(asset);
      if (!m.hub) throw new Error(`${m.symbol} isn't a Liquidity Hub market`);
      const scale = 10n ** BigInt(m.decimals - m.hub.decimals);
      return p.assets !== undefined ? p.assets * scale : (p.shares ?? 0n) / scale;
    },

    async hubDeposit(i, p, opts) {
      const m = marketOf(p.asset);
      if (!m.hub) throw new Error(`${m.symbol} isn't a Liquidity Hub market`);
      if (p.amount <= 0n) throw new Error('Enter an amount above zero');
      const b = book(i);
      if (p.amount > tok(b, m.hub.asset)) throw new Error(`This account has only ${fmt(tok(b, m.hub.asset), m.hub.decimals)} ${m.hub.symbol}`);
      const a = account(i, 'core');
      const shares = await actions.hubQuote(p.asset, { assets: p.amount });
      const enter = !!p.collateral && !b.collateral.has(p.asset);
      const calls: SubWalletCall[] = [
        { address: m.hub.asset, abi: erc20Abi, functionName: 'approve', args: [VENUS_COLLATERAL_GATEWAY, p.amount] },
        { address: VENUS_COLLATERAL_GATEWAY, abi: gatewayAbi, functionName: 'supplyFromWallet', args: [p.amount, m.vToken, (shares * 995n) / 1000n] },
        ...(enter ? [{ address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'enterMarkets', args: [[m.vToken]] }] : []),
      ];
      const hashes = await send(i, calls, hubDepositIntent(a, p.asset, p.amount, shares, enter, wallet(i)), opts);
      addTok(b, m.hub.asset, -p.amount);
      const sup = b.supplied[p.asset] ?? 0n;
      b.supplied[p.asset] = sup + shares;
      if (enter) b.collateral.add(p.asset);
      record(i, m.id, 'supply', shares, hashes[1], sup, false);
      return { hashes, detail: `Put ${fmt(p.amount, m.hub.decimals)} ${m.hub.symbol} in the Liquidity Hub${enter ? ' as collateral' : ''}` };
    },

    async hubWithdraw(i, p, opts) {
      const m = marketOf(p.asset);
      if (!m.hub) throw new Error(`${m.symbol} isn't a Liquidity Hub market`);
      const a = account(i, 'core');
      const b = book(i);
      const sup = b.supplied[p.asset] ?? 0n;
      if (sup === 0n) throw new Error('Nothing in the Liquidity Hub');
      const all = p.shares === 'all' || p.shares >= sup;
      const shares = all ? sup : (p.shares as bigint);
      refuse(preview(a, { kind: 'withdraw', asset: p.asset, amount: shares }));
      const assets = await actions.hubQuote(p.asset, { shares });
      const calls: SubWalletCall[] = [
        ...(!b.delegates.gateway ? [{ address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'updateDelegate', args: [VENUS_COLLATERAL_GATEWAY, true] }] : []),
        { address: VENUS_COLLATERAL_GATEWAY, abi: gatewayAbi, functionName: 'withdrawPosition', args: [m.vToken, shares, (assets * 995n) / 1000n] },
      ];
      const hashes = await send(i, calls, hubWithdrawIntent(a, p.asset, shares, assets, all, wallet(i), { delegate: !b.delegates.gateway }), opts);
      b.delegates.gateway = true;
      b.supplied[p.asset] = sup - shares;
      addTok(b, m.hub.asset, assets);
      record(i, m.id, 'withdraw', shares, hashes.at(-1), sup, all);
      return { hashes, detail: `Took about ${fmt(assets, m.hub.decimals)} ${m.hub.symbol} out of the Liquidity Hub` };
    },

    async revokePermissions(i, opts) {
      const b = book(i);
      const d = { ...b.delegates };
      if (!d.leverage && !d.gateway) throw new Error('No Venus helper can act for this account');
      const calls: SubWalletCall[] = [
        ...(d.leverage ? [{ address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'updateDelegate', args: [VENUS_LEVERAGE, false] }] : []),
        ...(d.gateway ? [{ address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'updateDelegate', args: [VENUS_COLLATERAL_GATEWAY, false] }] : []),
      ];
      const hashes = await send(i, calls, revokeIntent(d, wallet(i)), opts);
      b.delegates = { leverage: false, gateway: false };
      return { hashes, detail: 'Venus helpers can no longer act for this account' };
    },

    async history(i, pool) {
      await ctx.sleep(200);
      return interestRows(account(i, pool ?? 'core'), book(i).ledger);
    },
  };

  return {
    meta: VENUS_META,
    async state(i) {
      await ctx.sleep(300);
      return venusState(i, account(i, 'core'));
    },
    actions,
  };
}
