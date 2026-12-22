// Venus (lending): the pure account math the live adapter and the demo share (health factor, the 1.1 floor, max
// borrow and withdraw), the sheets' planned steps, and the demo adapter's full cycle against a stand-in context.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { maxUint256, parseEther, type Hex } from 'viem';

import type { AssetSymbol } from '../src/api.ts';
import {
  MIN_HEALTH,
  VENUS_COMPTROLLER,
  VENUS_MARKETS,
  applyChange,
  borrowIntent,
  maxBorrow,
  maxWithdraw,
  preview,
  repayIntent,
  summarize,
  supplyIntent,
  venusState,
  type VenusAccount,
  type VenusAsset,
  type VenusMarket,
} from '../src/protocols/venus.ts';
import { createVenusMock } from '../src/protocols/venus.mock.ts';
import type { MockProtocolContext, SubWalletCall } from '../src/protocols/types.ts';

const ME = '0x1111111111111111111111111111111111111111' as const;
const U = 1_000_000n;

/** Testnet-like markets: USDC $1, USDT $0.50, CF 0.75, LT 0.8. */
function market(asset: VenusAsset, over: Partial<VenusMarket> = {}): VenusMarket {
  const info = VENUS_MARKETS[asset];
  const price = asset === 'USDC' ? 1 : asset === 'USDT' ? 0.5 : 600;
  return {
    ...info,
    asset,
    priceUsd: price,
    collateralFactor: asset === 'BNB' ? 0.7 : 0.75,
    liquidationThreshold: 0.8,
    supplyApy: 0,
    borrowApy: 0,
    canBorrow: info.borrowable,
    wallet: 0n,
    supplied: 0n,
    vTokens: 0n,
    borrowed: 0n,
    allowance: 0n,
    collateral: false,
    ...over,
  };
}

const acct = (usdc: Partial<VenusMarket> = {}, usdt: Partial<VenusMarket> = {}): VenusAccount =>
  summarize(ME, [market('USDC', usdc), market('USDT', usdt), market('BNB', { wallet: parseEther('0.001') })], parseEther('0.001'));

test('health factor: collateral x liquidation threshold over debt', () => {
  const a = acct({ supplied: 100n * U, collateral: true }, { borrowed: 100n * U });
  assert.equal(a.suppliedUsd, 100);
  assert.equal(a.borrowedUsd, 50);
  assert.equal(a.borrowLimitUsd, 75);
  assert.equal(a.liquidationUsd, 80);
  assert.equal(a.health, 1.6);
  assert.equal(acct({ supplied: 100n * U, collateral: true }).health, Infinity);
  // Supplied but not collateral: no borrow power.
  assert.equal(acct({ supplied: 100n * U }).borrowLimitUsd, 0);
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
  // A warning between 1.1 and 1.2.
  assert.match(preview(a, { kind: 'borrow', asset: 'USDT', amount: 140n * U }).warning!, /Health would be 1\.14/);
});

test('borrow refusals: BNB, no collateral, Venus limit', () => {
  assert.match(preview(acct({ supplied: 100n * U, collateral: true }), { kind: 'borrow', asset: 'BNB', amount: 1n }).refusal!, /doesn't allow borrowing BNB/);
  assert.match(preview(acct({ supplied: 100n * U }), { kind: 'borrow', asset: 'USDT', amount: 1n * U }).refusal!, /collateral first/);
  assert.match(preview(acct(), { kind: 'borrow', asset: 'USDT', amount: 0n }).refusal!, /above zero/);
});

test('withdrawals and collateral-off are held to the same floor', () => {
  const a = acct({ supplied: 100n * U, collateral: true }, { borrowed: 100n * U });
  const max = maxWithdraw(a, 'USDC');
  // (80 - 1.1 x 50) / 0.8 = 31.25 USDC, less the margin.
  assert.ok(max > 31n * U && max < 3125n * 10_000n, String(max));
  assert.equal(preview(a, { kind: 'withdraw', asset: 'USDC', amount: max }).refusal, null);
  assert.match(preview(a, { kind: 'withdraw', asset: 'USDC', amount: 50n * U }).refusal!, /0\.80/);
  assert.match(preview(a, { kind: 'collateral', asset: 'USDC', enabled: false }).refusal!, /repay first/);
  // No debt: everything can go.
  assert.equal(maxWithdraw(acct({ supplied: 100n * U, collateral: true }), 'USDC'), 100n * U);
});

test('sheets plan every signature of an action', () => {
  const a = acct({ wallet: 100n * U });
  const s = supplyIntent(a, 'USDC', 100n * U, true, { address: ME });
  assert.deepEqual(s.steps!.map((x) => x.functionName), ['approve', 'mint', 'enterMarkets']);
  assert.equal(s.steps![2]!.contract, VENUS_COMPTROLLER);
  assert.equal(s.title, 'Supply 100 USDC to Venus as collateral');
  const b = borrowIntent(acct({ supplied: 100n * U, collateral: true }), 'USDT', 100n * U, { address: ME });
  assert.ok(b.rows!.some((r) => r.label === 'Health factor' && r.value.startsWith('No debt → 1.60')));
  const r = repayIntent(acct({}, { borrowed: 100n * U }), 'USDT', 100n * U, true, 100_000n, { address: ME });
  assert.deepEqual(r.steps!.map((x) => x.functionName), ['allocateTo', 'approve', 'repayBorrow']);
});

test('state: positions, risk and alerts', () => {
  const s = venusState(0, acct({ supplied: 100n * U, collateral: true }, { borrowed: 145n * U }));
  assert.deepEqual(s.positions.map((p) => p.kind), ['lending', 'borrow']);
  const borrow = s.positions.find((p) => p.kind === 'borrow')!;
  assert.ok(borrow.risk! > 0.9 && borrow.risk! < 1);
  assert.ok(s.alerts!.some((x) => /Health 1\.10/.test(x)));
});

function fakeCtx() {
  let gas = parseEther('0.001');
  const sent: SubWalletCall[] = [];
  const titles: string[] = [];
  const mem = new Map<number, unknown>();
  let n = 0;
  const ctx: MockProtocolContext = {
    key: 'venus',
    confirm: async () => {},
    address: () => ME,
    sleep: async () => {},
    async send(_i, calls, opts) {
      if (opts?.intent) titles.push(opts.intent.title);
      sent.push(...calls);
      return calls.map(() => ({ hash: `0x${(++n).toString(16).padStart(64, '0')}` as Hex }));
    },
    signTypedData: async () => '0x',
    signMessage: async () => '0x',
    wallet: {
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
  return { ctx, sent, titles };
}

test('demo: faucet, supply as collateral, borrow, refuse, repay all, withdraw all', async () => {
  const { ctx, sent, titles } = fakeCtx();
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
  await assert.rejects(v.actions.supply(0, { asset: 'BNB', amount: 1n }), /demo keeps BNB for gas/);
});
