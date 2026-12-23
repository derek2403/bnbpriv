// Venus (lending): the pure account math the live adapter and the demo share (health factor, the 1.1 floor, max
// borrow and withdraw, E-mode, VAI, liquidation prices, interest records), the sheets' planned steps, the market list,
// and the demo adapter's full surface against a stand-in context.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getAddress, maxUint256, parseEther, type Hex } from 'viem';

import type { AssetSymbol, SignIntent } from '../src/api.ts';
import {
  MIN_HEALTH,
  VENUS_COLLATERAL_GATEWAY,
  VENUS_COMPTROLLER,
  VENUS_LEVERAGE,
  VENUS_MARKET_LIST,
  VENUS_MARKETS,
  VENUS_META,
  VENUS_POOLS,
  VENUS_PSM,
  VENUS_XVS_VAULT,
  alertsOf,
  applyChange,
  boostIntent,
  borrowIntent,
  claimIntent,
  eModeIntent,
  faucetAmount,
  hubDepositIntent,
  inGroup,
  interestRows,
  liquidationPrices,
  maxBoost,
  maxBorrow,
  maxVaiMint,
  maxWithdraw,
  preview,
  previewBoost,
  previewUnboost,
  psmIntent,
  recordEvent,
  repayIntent,
  summarize,
  supplyIntent,
  vaultStakeIntent,
  venusState,
  type VenusAccount,
  type VenusEModeGroup,
  type VenusMarket,
} from '../src/protocols/venus.ts';
import { createVenusMock } from '../src/protocols/venus.mock.ts';
import type { MockProtocolContext, SubWalletCall } from '../src/protocols/types.ts';

const ME = '0x1111111111111111111111111111111111111111' as const;
const THEM = '0x2222222222222222222222222222222222222222' as const;
const U = 1_000_000n;
const E18 = 10n ** 18n;

/** Testnet-like markets: USDC $1, USDT $0.50, CF 0.75, LT 0.8. */
function market(id: string, over: Partial<VenusMarket> = {}): VenusMarket {
  const info = VENUS_MARKETS[id]!;
  const price = id === 'USDC' ? 1 : id === 'USDT' ? 0.5 : id === 'BNB' ? 600 : 1;
  const borrowable = id !== 'BNB';
  const cf = id === 'BNB' ? 0.7 : 0.75;
  return {
    ...info,
    priceUsd: price,
    collateralFactor: cf,
    liquidationThreshold: 0.8,
    supplyApy: 0,
    borrowApy: 0,
    canBorrow: borrowable,
    canSupply: true,
    borrowOpen: borrowable,
    cash: 10n ** 30n,
    supplyCapLeft: null,
    borrowCapLeft: null,
    xvsRewards: true,
    base: { collateralFactor: cf, liquidationThreshold: 0.8, borrowAllowed: borrowable },
    wallet: 0n,
    supplied: 0n,
    vTokens: 0n,
    borrowed: 0n,
    allowance: 0n,
    collateral: false,
    ...over,
  };
}

/** The testnet's Stablecoins group: USDT 0.77/0.925 and borrowable, USDC no collateral but borrowable. */
const STABLES: VenusEModeGroup = {
  id: 1,
  label: 'Stablecoins',
  active: true,
  fallback: true,
  markets: {
    [VENUS_MARKETS.USDT!.vToken.toLowerCase()]: { collateralFactor: 0.77, liquidationThreshold: 0.925, borrowAllowed: true },
    [VENUS_MARKETS.USDC!.vToken.toLowerCase()]: { collateralFactor: 0, liquidationThreshold: 0, borrowAllowed: true },
  },
};
const SPARK: VenusEModeGroup = { id: 2, label: 'Spark', active: true, fallback: false, markets: { [VENUS_MARKETS.USDC!.vToken.toLowerCase()]: { collateralFactor: 0, liquidationThreshold: 0, borrowAllowed: true } } };

const acct = (usdc: Partial<VenusMarket> = {}, usdt: Partial<VenusMarket> = {}, extra: { vaiDebt?: bigint; eMode?: number } = {}): VenusAccount =>
  summarize(ME, [market('USDC', usdc), market('USDT', usdt), market('BNB', { wallet: parseEther('0.001') })], parseEther('0.001'), 0, Date.now(), { pool: 'core', eModeGroups: [STABLES, SPARK], ...extra });

test('the market list: unique ids, the first version ids kept, every faucet on an underlying, contracts named', () => {
  const ids = VENUS_MARKET_LIST.map((m) => m.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ['USDC', 'USDT', 'BNB', 'NVDAB', 'TSLAB', 'defi:USDT', 'gamefi:RACA', 'lsbnb:WBNB']) assert.ok(VENUS_MARKETS[id], id);
  for (const m of VENUS_MARKET_LIST) {
    if (m.faucet) assert.ok(m.underlying, m.id);
    if (m.pool !== 'core') assert.ok(m.id.startsWith(`${m.pool}:`), m.id);
  }
  const named = new Set(VENUS_META.contracts!.map((c) => getAddress(c.address)));
  for (const m of VENUS_MARKET_LIST) assert.ok(named.has(getAddress(m.vToken)), m.id);
  for (const p of Object.values(VENUS_POOLS)) assert.ok(named.has(getAddress(p.comptroller)), p.id);
});

test('health factor: collateral x liquidation threshold over debt, VAI counted at $1', () => {
  const a = acct({ supplied: 100n * U, collateral: true }, { borrowed: 100n * U });
  assert.equal(a.suppliedUsd, 100);
  assert.equal(a.borrowedUsd, 50);
  assert.equal(a.borrowLimitUsd, 75);
  assert.equal(a.liquidationUsd, 80);
  assert.equal(a.health, 1.6);
  assert.equal(acct({ supplied: 100n * U, collateral: true }).health, Infinity);
  assert.equal(acct({ supplied: 100n * U }).borrowLimitUsd, 0);
  // 10 VAI of debt on top: $60 owed.
  assert.equal(acct({ supplied: 100n * U, collateral: true }, { borrowed: 100n * U }, { vaiDebt: 10n * E18 }).borrowedUsd, 60);
});

test('borrows that would leave health under 1.1 are refused, with the max offered', () => {
  const a = acct({ supplied: 100n * U, collateral: true });
  const max = maxBorrow(a, 'USDT');
  // $80 / 1.1 = $72.72 = 145.45 USDT at $0.50, less the 0.5% margin.
  assert.ok(max > 144n * U && max < 145n * U, String(max));
  assert.equal(preview(a, { kind: 'borrow', asset: 'USDT', amount: max }).refusal, null);
  const over = preview(a, { kind: 'borrow', asset: 'USDT', amount: 148n * U });
  assert.match(over.refusal!, /health factor at 1\.08/);
  assert.match(over.refusal!, /borrow up to 144\.7/);
  assert.ok(applyChange(a, { kind: 'borrow', asset: 'USDT', amount: max }).health >= MIN_HEALTH);
  assert.match(preview(a, { kind: 'borrow', asset: 'USDT', amount: 140n * U }).warning!, /Health would be 1\.14/);
  // Cash and the borrow cap bound it too.
  assert.equal(maxBorrow(summarize(ME, [market('USDC', { supplied: 100n * U, collateral: true }), market('USDT', { cash: 5n * U })], 0n), 'USDT'), 5n * U);
  assert.match(preview(summarize(ME, [market('USDC', { supplied: 100n * U, collateral: true }), market('USDT', { borrowCapLeft: 2n * U })], 0n), { kind: 'borrow', asset: 'USDT', amount: 3n * U }).refusal!, /borrow cap/);
});

test('borrow and supply refusals: closed markets, no collateral, gas, illiquid markets', () => {
  assert.match(preview(acct({ supplied: 100n * U, collateral: true }), { kind: 'borrow', asset: 'BNB', amount: 1n }).refusal!, /doesn't allow borrowing BNB/);
  assert.match(preview(acct({ supplied: 100n * U }), { kind: 'borrow', asset: 'USDT', amount: 1n * U }).refusal!, /collateral first/);
  assert.match(preview(acct(), { kind: 'borrow', asset: 'USDT', amount: 0n }).refusal!, /above zero/);
  assert.match(preview(acct(), { kind: 'supply', asset: 'BNB', amount: parseEther('0.0009') }).refusal!, /for network fees/);
  // SNAP! pays this account's fees: nothing is kept back, and no low-BNB alert.
  assert.equal(preview({ ...acct(), gasReserve: 0n }, { kind: 'supply', asset: 'BNB', amount: parseEther('0.0009') }).refusal, null);
  assert.ok(!alertsOf({ ...acct(), gas: 0n, gasReserve: 0n }).some((x) => /BNB/.test(x)));
  assert.ok(alertsOf({ ...acct(), gas: 0n }).some((x) => /^Low on BNB for network fees \(0 BNB\)\. Add USDC to this account so SNAP! can pay its fees\.$/.test(x)));
  const stuck = summarize(ME, [market('USDC', { wallet: 10n * U, illiquid: true })], 0n);
  assert.match(preview(stuck, { kind: 'supply', asset: 'USDC', amount: U }).refusal!, /can't pay out withdrawals/);
});

test('withdrawals and collateral-off are held to the same floor', () => {
  const a = acct({ supplied: 100n * U, collateral: true }, { borrowed: 100n * U });
  const max = maxWithdraw(a, 'USDC');
  // (80 - 1.1 x 50) / 0.8 = 31.25 USDC, less the margin.
  assert.ok(max > 31n * U && max < 3125n * 10_000n, String(max));
  assert.equal(preview(a, { kind: 'withdraw', asset: 'USDC', amount: max }).refusal, null);
  assert.match(preview(a, { kind: 'withdraw', asset: 'USDC', amount: 50n * U }).refusal!, /0\.80/);
  assert.match(preview(a, { kind: 'collateral', asset: 'USDC', enabled: false }).refusal!, /repay first/);
  assert.equal(maxWithdraw(acct({ supplied: 100n * U, collateral: true }), 'USDC'), 100n * U);
});

test('E-mode: group factors, fallback, borrow rules, VAI and health checks', () => {
  const usdt = market('USDT');
  assert.deepEqual(inGroup(usdt, STABLES), { collateralFactor: 0.77, liquidationThreshold: 0.925, canBorrow: true });
  // Not in the group, fallback on: core factors, but no borrowing.
  assert.deepEqual(inGroup(market('FDUSD'), STABLES), { collateralFactor: 0.75, liquidationThreshold: 0.8, canBorrow: false });
  // No fallback: counts for nothing.
  assert.deepEqual(inGroup(market('FDUSD'), SPARK), { collateralFactor: 0, liquidationThreshold: 0, canBorrow: false });
  // USDC collateral is worth nothing in the Stablecoins group: with a borrow, switching is refused.
  const borrowing = acct({ supplied: 100n * U, collateral: true }, { borrowed: 40n * U });
  assert.match(preview(borrowing, { kind: 'emode', group: 1 }).refusal!, /borrow limit/);
  // USDT collateral gains: 100 USDT at $0.50 x 0.925 = $46.25 of liquidation value.
  const usdtColl = acct({ borrowed: 10n * U }, { supplied: 100n * U, collateral: true });
  const p = preview(usdtColl, { kind: 'emode', group: 1 });
  assert.equal(p.refusal, null);
  assert.equal(p.after.eMode, 1);
  assert.ok(Math.abs(p.after.liquidationUsd - 46.25) < 1e-9);
  // A borrow the group doesn't allow blocks the switch; VAI debt blocks any group.
  const bnbDebt = summarize(ME, [market('USDT', { supplied: 100n * U, collateral: true }), market('SOL', { borrowed: E18 / 100n, priceUsd: 200 })], 0n, 0, 0, { pool: 'core', eModeGroups: [STABLES] });
  assert.match(preview(bnbDebt, { kind: 'emode', group: 1 }).refusal!, /Repay your SOL first/);
  assert.match(preview(acct({}, { supplied: 100n * U, collateral: true }, { vaiDebt: E18 }), { kind: 'emode', group: 1 }).refusal!, /VAI/);
  assert.match(preview(acct(), { kind: 'emode', group: 0 }).refusal!, /Already out/);
});

test('VAI: Prime-only minting, the mintable limit, the health floor, repay needs VAI in the wallet', () => {
  const a = acct({ supplied: 100n * U, collateral: true });
  const notPrime = { mintable: 0n, primeOnly: true, isPrime: false, wallet: 0n };
  assert.match(preview(a, { kind: 'vai-mint', amount: E18 }, notPrime).refusal!, /Prime holders/);
  const prime = { mintable: 75n * E18, primeOnly: true, isPrime: true, wallet: 0n };
  assert.equal(preview(a, { kind: 'vai-mint', amount: 10n * E18 }, prime).refusal, null);
  assert.match(preview(a, { kind: 'vai-mint', amount: 76n * E18 }, prime).refusal!, /up to 75/);
  // $80 / 1.1 = $72.7, less the margin.
  const max = maxVaiMint(a, prime);
  assert.ok(max > 72n * E18 && max < 73n * E18, String(max));
  assert.equal(maxVaiMint(a, notPrime), 0n);
  const owing = acct({ supplied: 100n * U, collateral: true }, {}, { vaiDebt: 5n * E18 });
  assert.match(preview(owing, { kind: 'vai-repay', amount: 5n * E18 }, { ...prime, wallet: E18 }).refusal!, /only 1 VAI/);
  assert.equal(preview(owing, { kind: 'vai-repay', amount: 5n * E18 }, { ...prime, wallet: 5n * E18 }).after.vaiDebt, 0n);
});

test('liquidation prices: the collateral price that liquidates, and the debt price', () => {
  // 100 USDC collateral (LT 0.8) against 100 USDT at $0.50: USDT liquidates at $0.80, USDC at $0.625.
  const a = acct({ supplied: 100n * U, collateral: true }, { borrowed: 100n * U });
  const p = liquidationPrices(a);
  const usdc = p.find((x) => x.id === 'USDC')!;
  const usdt = p.find((x) => x.id === 'USDT')!;
  assert.equal(usdc.side, 'collateral');
  assert.ok(Math.abs(usdc.liquidationPriceUsd! - 0.625) < 1e-9);
  assert.ok(Math.abs(usdc.movePct! + 37.5) < 1e-9);
  assert.equal(usdt.side, 'debt');
  assert.ok(Math.abs(usdt.liquidationPriceUsd! - 0.8) < 1e-9);
  assert.deepEqual(liquidationPrices(acct({ supplied: 100n * U, collateral: true })), []);
});

test('faucet amounts: 100 of a stablecoin, about $100 of anything else', () => {
  assert.equal(faucetAmount({ decimals: 6, kind: 'stable', priceUsd: 1 }), 100n * U);
  assert.equal(faucetAmount({ decimals: 18, kind: 'stock', priceUsd: 200 }), E18 / 2n);
  assert.equal(faucetAmount({ decimals: 18, kind: 'crypto', priceUsd: 0.0002 }), 500_000n * E18);
});

test('interest records: principal in, interest out, settled when everything comes back', () => {
  let l = {};
  l = recordEvent(l, ME, 'USDC', { at: 1, kind: 'supply', amount: (100n * U).toString() }, 0n, false);
  l = recordEvent(l, ME, 'USDC', { at: 2, kind: 'supply', amount: (50n * U).toString() }, 100n * U, false);
  l = recordEvent(l, ME, 'USDC', { at: 3, kind: 'supply', amount: U.toString(), for: THEM }, 150n * U, false);
  let rows = interestRows(acct({ supplied: 151n * U }), l);
  assert.equal(rows.find((r) => r.id === 'USDC')!.earned, U);
  // Withdraw everything (152 with interest): 2 USDC of interest realized, nothing open.
  l = recordEvent(l, ME, 'USDC', { at: 4, kind: 'withdraw', amount: (152n * U).toString() }, 152n * U, true);
  rows = interestRows(acct({ wallet: 152n * U }), l);
  assert.equal(rows.find((r) => r.id === 'USDC')!.earned, 2n * U);
  // A position SNAP! never saw: unknown, not zero; closing it realizes no made-up interest.
  assert.equal(interestRows(acct({}, { borrowed: U }), {}).find((r) => r.id === 'USDT')!.paid, null);
  let old = recordEvent({}, ME, 'USDT', { at: 1, kind: 'repay', amount: U.toString() }, 3n * U, false);
  assert.equal(interestRows(acct({}, { borrowed: 2n * U }), old).find((r) => r.id === 'USDT')!.paid, null);
  old = recordEvent(old, ME, 'USDT', { at: 2, kind: 'repay', amount: (2n * U).toString() }, 2n * U, true);
  assert.equal(interestRows(acct(), old).find((r) => r.id === 'USDT')!.paid, 0n);
  // Then a fresh borrow is tracked.
  old = recordEvent(old, ME, 'USDT', { at: 3, kind: 'borrow', amount: (10n * U).toString() }, 0n, false);
  assert.equal(interestRows(acct({}, { borrowed: 10n * U + 5n }), old).find((r) => r.id === 'USDT')!.paid, 5n);
});

test('sheets plan every signature of an action', () => {
  const a = acct({ wallet: 100n * U });
  const s = supplyIntent(a, 'USDC', 100n * U, true, { address: ME });
  assert.deepEqual(s.steps!.map((x) => x.functionName), ['approve', 'mint', 'enterMarkets']);
  assert.equal(s.steps![2]!.contract, VENUS_COMPTROLLER);
  assert.equal(s.title, 'Supply 100 USDC to Venus as collateral');
  const wrap = supplyIntent(a, 'lsbnb:WBNB', E18, true, { address: ME }, { wrap: E18 });
  assert.deepEqual(wrap.steps!.map((x) => x.functionName), ['deposit', 'approve', 'mint', 'enterMarkets']);
  assert.equal(wrap.steps![3]!.contract, VENUS_POOLS.lsbnb.comptroller);
  const behalf = supplyIntent(a, 'USDC', U, false, { address: ME }, { onBehalfOf: THEM });
  assert.deepEqual(behalf.steps!.map((x) => x.functionName), ['approve', 'mintBehalf']);
  assert.ok(behalf.public!.some((x) => /links the two addresses/.test(x)));
  const b = borrowIntent(acct({ supplied: 100n * U, collateral: true }), 'USDT', 100n * U, { address: ME });
  assert.ok(b.rows!.some((r) => r.label === 'Health factor' && r.value.startsWith('No debt → 1.60')));
  const r = repayIntent(acct({}, { borrowed: 100n * U }), 'USDT', 100n * U, true, 100_000n, { address: ME });
  assert.deepEqual(r.steps!.map((x) => x.functionName), ['allocateTo', 'approve', 'repayBorrow']);
  assert.deepEqual(repayIntent(acct(), 'defi:BSW', E18, true, E18, { address: ME }, THEM).steps!.map((x) => x.functionName), ['faucet', 'approve', 'repayBorrowBehalf']);
  assert.deepEqual(eModeIntent(acct({}, { supplied: 100n * U, collateral: true }), 1, { address: ME }).steps!.map((x) => x.functionName), ['enterPool']);
  const claim = claimIntent({ pool: 'defi', items: [1, 2].map(() => ({ distributor: THEM, token: THEM, symbol: 'BSW', decimals: 18, amount: E18, funded: true })), at: 0 }, { address: ME });
  assert.equal(claim.steps![0]!.repeat, 2);
  const psm = psmIntent('toVai', 10n * U, 5n * E18, 0, { address: ME });
  assert.deepEqual(psm.steps!.map((x) => [x.functionName, x.contract]), [['approve', VENUS_MARKETS.USDT!.underlying], ['swapStableForVAI', VENUS_PSM]]);
  const stake = vaultStakeIntent({ id: 'xvs:1', name: 'XVS Vault (XVS pool)', token: { symbol: 'XVS', address: THEM, decimals: 18 }, wallet: E18, staked: 0n, pending: 0n, lockSeconds: 300, requests: [], withdrawable: 0n, aprPct: 1, prime: true }, E18, { address: ME });
  assert.deepEqual(stake.steps!.map((x) => [x.functionName, x.contract]), [['approve', THEM], ['deposit', VENUS_XVS_VAULT]]);
});

test('Boost: same-asset leverage held to the 1.1 floor and the borrow limit; closing repays from the supply', () => {
  // 50 USDC of seed: borrow limit (50 + f) x 0.75 >= f => f <= 150; health (50 + f) x 0.8 / f >= 1.1 => f <= 133.3.
  const a = acct({ wallet: 100n * U });
  const max = maxBoost(a, 'USDC', 50n * U);
  assert.ok(max > 132n * U && max < 133n * U, String(max));
  const ok = previewBoost(a, 'USDC', 50n * U, 50n * U);
  assert.equal(ok.refusal, null);
  const usdc = ok.after.markets.find((m) => m.id === 'USDC')!;
  assert.equal(usdc.supplied, 100n * U);
  assert.equal(usdc.borrowed, 50n * U);
  assert.equal(usdc.collateral, true);
  assert.equal(ok.after.health, 1.6);
  assert.match(previewBoost(a, 'USDC', 50n * U, 140n * U).refusal!, /health factor at 1\.0/);
  assert.match(previewBoost(a, 'USDC', 200n * U, 10n * U).refusal!, /only 100 USDC/);
  assert.match(previewBoost(a, 'BNB', 0n, 1n).refusal!, /native BNB/);
  const steps = boostIntent(a, 'USDC', 50n * U, 50n * U, { address: ME }, { delegate: true }).steps!;
  assert.deepEqual(steps.map((x) => [x.functionName, x.contract]), [['updateDelegate', VENUS_COMPTROLLER], ['approve', VENUS_MARKETS.USDC!.underlying], ['enterSingleAssetLeverage', VENUS_LEVERAGE]]);
  // Closing: the debt comes out of the supply.
  const boosted = ok.after;
  const close = previewUnboost(boosted, 'USDC');
  assert.equal(close.refusal, null);
  assert.equal(close.after.markets.find((m) => m.id === 'USDC')!.supplied, 50n * U);
  assert.equal(close.after.borrowedUsd, 0);
  assert.match(previewUnboost(acct(), 'USDC').refusal!, /No USDC is borrowed/);
});

test('Liquidity Hub: deposit plans the approval, the gateway call and collateral', () => {
  const a = summarize(ME, [market('vhUSDT', { decimals: 12, priceUsd: 0.5 })], 0n, 0, 0, { pool: 'core' });
  const i = hubDepositIntent(a, 'vhUSDT', 10n * U, 10n * 10n ** 12n, true, { address: ME });
  assert.deepEqual(i.steps!.map((x) => [x.functionName, x.contract]), [['approve', VENUS_MARKETS.USDT!.underlying], ['supplyFromWallet', VENUS_COLLATERAL_GATEWAY], ['enterMarkets', VENUS_COMPTROLLER]]);
  assert.equal(i.title, "Put 10 USDT in Venus's Liquidity Hub as collateral");
});

test('state: positions, risk and alerts (VAI debt shown)', () => {
  const s = venusState(0, acct({ supplied: 100n * U, collateral: true }, { borrowed: 145n * U }));
  assert.deepEqual(s.positions.map((p) => p.kind), ['lending', 'borrow']);
  const borrow = s.positions.find((p) => p.kind === 'borrow')!;
  assert.ok(borrow.risk! > 0.9 && borrow.risk! < 1);
  assert.ok(s.alerts!.some((x) => /Health 1\.10/.test(x)));
  assert.ok(venusState(0, acct({ supplied: 100n * U, collateral: true }, {}, { vaiDebt: E18 })).positions.some((p) => p.id === 'vai-debt'));
});

function fakeCtx() {
  let gas = parseEther('0.001');
  const sent: SubWalletCall[] = [];
  const titles: string[] = [];
  const intents: SignIntent[] = [];
  const unplanned: string[] = [];
  const mem = new Map<number, unknown>();
  let n = 0;
  const ctx: MockProtocolContext = {
    key: 'venus',
    confirm: async () => {},
    address: () => ME,
    sleep: async () => {},
    async send(_i, calls, opts) {
      const intent = opts?.intent;
      if (intent && !intents.includes(intent)) {
        intents.push(intent);
        titles.push(intent.title);
      }
      // Every call must fit a planned step of its intent (one sheet per action).
      const used = new Map<number, number>();
      for (const c of calls) {
        const slot = (intent?.steps ?? []).findIndex((p, k) => (used.get(k) ?? 0) < (p.repeat ?? 1) && (!p.functionName || p.functionName === c.functionName) && (!p.contract || getAddress(p.contract) === getAddress(c.address)));
        if (slot < 0) unplanned.push(`${intent?.title}: ${c.functionName}`);
        else used.set(slot, (used.get(slot) ?? 0) + 1);
      }
      sent.push(...calls);
      return calls.map(() => ({ hash: `0x${(++n).toString(16).padStart(64, '0')}` as Hex }));
    },
    async sendCalls(i, calls, opts) {
      const r = await ctx.send(i, calls, opts);
      return { hash: r.at(-1)!.hash, hashes: [...new Set(r.map((x) => x.hash))] };
    },
    gasless: () => true,
    feeReserve: async () => 0n,
    signTypedData: async () => '0x',
    signMessage: async () => '0x',
    ensureFunds: () => Promise.reject(new Error('no funding in this test')),
    planFunding: () => Promise.reject(new Error('no funding in this test')),
    wallet: {
      addGas() {},
      balance: (_i: number, _a: AssetSymbol) => 0n,
      adjust() {},
      gas: () => gas,
      spendGas(_i: number, w: bigint) {
        gas -= w;
      },
    },
    memory<T>(i: number, init: () => T): T {
      if (!mem.has(i)) mem.set(i, init());
      return mem.get(i) as T;
    },
  };
  return { ctx, sent, titles, unplanned };
}

test('demo: faucet, supply as collateral, borrow, refuse, repay all, withdraw all', async () => {
  const { ctx, sent, titles, unplanned } = fakeCtx();
  const v = createVenusMock(ctx);
  await v.actions.getTestTokens(0, { asset: 'USDC', amount: 100n * U });
  await v.actions.supply(0, { asset: 'USDC', amount: 100n * U, collateral: true });
  let a = await v.actions.account(0);
  assert.equal(a.markets[0]!.supplied, 100n * U);
  assert.equal(a.markets[0]!.collateral, true);
  await assert.rejects(v.actions.borrow(0, { asset: 'USDT', amount: 78n * U }), /health factor at 1\.09/);
  await v.actions.borrow(0, { asset: 'USDT', amount: 50n * U });
  a = await v.actions.account(0);
  assert.ok(a.health > MIN_HEALTH);
  await assert.rejects(v.actions.setCollateral(0, { asset: 'USDC', enabled: false }), /repay first/);
  await v.actions.repay(0, { asset: 'USDT', amount: 'all' });
  const repay = sent.filter((c) => c.functionName === 'repayBorrow').at(-1)!;
  assert.equal(repay.args![0], maxUint256);
  await v.actions.withdraw(0, { asset: 'USDC', amount: 'all' });
  a = await v.actions.account(0);
  assert.equal(a.borrowedUsd, 0);
  assert.equal(a.suppliedUsd, 0);
  assert.equal(a.markets[0]!.wallet, 100n * U);
  assert.equal((await v.state(0)).positions.length, 0);
  assert.deepEqual(titles, [
    'Get 100 USDC of test tokens from Venus',
    'Supply 100 USDC to Venus as collateral',
    'Borrow 50 USDT from Venus',
    'Repay all 50 USDT to Venus',
    'Withdraw all 100 USDC from Venus',
  ]);
  await assert.rejects(v.actions.supply(0, { asset: 'BNB', amount: 1n }), /demo lends test tokens only/);
  assert.deepEqual(unplanned, []);
  const h = await v.actions.history(0);
  assert.ok(h.find((r) => r.id === 'USDC')!.events.length >= 2);
});

test('demo: isolated pool, E-mode, rewards, on-behalf, PSM, vaults, Prime gate and voting', async () => {
  const { ctx, titles, unplanned } = fakeCtx();
  const v = createVenusMock(ctx);
  const A = v.actions;
  // An isolated pool keeps its own health.
  await A.getTestTokens(0, { asset: 'defi:USDT', amount: 100n * U });
  await A.supply(0, { asset: 'defi:USDT', amount: 100n * U, collateral: true });
  await A.borrow(0, { asset: 'defi:BSW', amount: 100n * E18 });
  const defi = await A.account(0, 'defi');
  assert.equal(defi.pool, 'defi');
  assert.ok(defi.borrowedUsd > 0 && Number.isFinite(defi.health));
  assert.equal((await A.account(0, 'core')).borrowedUsd, 0);
  // E-mode in the core pool with USDT collateral.
  await A.getTestTokens(0, { asset: 'USDT', amount: 100n * U });
  await A.supply(0, { asset: 'USDT', amount: 100n * U, collateral: true });
  await A.setEMode(0, { group: 1 });
  assert.equal((await A.account(0)).eMode, 1);
  await assert.rejects(A.borrow(0, { asset: 'FDUSD', amount: E18 }), /E-mode/);
  await A.setEMode(0, { group: 0 });
  // Rewards accrue in the demo and pay out.
  const r = await A.rewards(0, 'defi');
  assert.equal(r.items.length, 1);
  // Repay someone else's debt and supply for them.
  const debt = await A.debtOf(THEM, 'USDT');
  assert.ok(debt > 0n);
  await A.getTestTokens(0, { asset: 'USDT', amount: 200n * U });
  await A.repay(0, { asset: 'USDT', amount: 'all', onBehalfOf: THEM });
  assert.equal(await A.debtOf(THEM, 'USDT'), 0n);
  await A.supply(0, { asset: 'USDT', amount: U, onBehalfOf: THEM });
  await assert.rejects(A.repay(0, { asset: 'USDT', amount: U, onBehalfOf: ME }), /this account/);
  // PSM, then the vaults.
  await A.swapPsm(0, { direction: 'toVai', usdt: 20n * U });
  const vai = await A.vai(0);
  assert.equal(vai.wallet, 20n * E18);
  await assert.rejects(A.mintVai(0, { amount: E18 }), /Prime holders/);
  await A.vaultStake(0, { vault: 'xvs:0', amount: 10n * E18 });
  await A.vaultStake(0, { vault: 'vai', amount: 5n * E18 });
  await A.vaultWithdraw(0, { vault: 'vai', amount: 2n * E18 });
  await A.vaultWithdraw(0, { vault: 'xvs:0', amount: 4n * E18 });
  await assert.rejects(A.vaultExecute(0, { vault: 'xvs:0' }), /unlocks in/);
  const vs = await A.vaults(0);
  assert.equal(vs.vaults.find((x) => x.id === 'vai')!.staked, 3n * E18);
  assert.equal(vs.vaults.find((x) => x.id === 'xvs:0')!.requests.length, 1);
  await assert.rejects(A.primeStart(0), /1,000 XVS/);
  await A.delegateVotes(0, { to: ME });
  const props = await A.proposals(0);
  const open = props.find((p) => p.state === 'Active')!;
  await A.vote(0, { proposalId: open.id, support: 1 });
  assert.equal((await A.proposals(0)).find((p) => p.id === open.id)!.voted!.support, 1);
  await assert.rejects(A.vote(0, { proposalId: open.id, support: 0 }), /already voted/);
  await assert.rejects(A.vote(0, { proposalId: props.find((p) => p.state !== 'Active')!.id, support: 1 }), /only active proposals/);
  // Boost and its exit, the Liquidity Hub in and out, then revoke the helpers.
  await A.getTestTokens(0, { asset: 'USDC', amount: 100n * U });
  await A.boost(0, { asset: 'USDC', seed: 50n * U, flash: 50n * U });
  assert.deepEqual(await A.permissions(0), { leverage: true, gateway: false });
  let core = await A.account(0);
  assert.equal(core.markets.find((m) => m.id === 'USDC')!.borrowed, 50n * U);
  await A.unboost(0, { asset: 'USDC' });
  core = await A.account(0);
  assert.equal(core.markets.find((m) => m.id === 'USDC')!.borrowed, 0n);
  await A.hubDeposit(0, { asset: 'vhUSDT', amount: 10n * U, collateral: true });
  assert.equal((await A.account(0)).markets.find((m) => m.id === 'vhUSDT')!.supplied, 10n * 10n ** 12n);
  await A.hubWithdraw(0, { asset: 'vhUSDT', shares: 'all' });
  await A.revokePermissions(0);
  assert.deepEqual(await A.permissions(0), { leverage: false, gateway: false });
  assert.ok(titles.includes('Turn on Stablecoins E-mode on Venus'));
  assert.ok(titles.some((t) => /Repay all .* USDT of 0x2222…2222's debt/.test(t)));
  assert.deepEqual(unplanned, []);
});
