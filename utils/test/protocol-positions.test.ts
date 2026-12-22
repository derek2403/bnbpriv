// Platform positions for Home: which sub-wallets get read (only those tagged with an integrated platform), how many
// at once, per-platform errors and timeouts, and how each adapter's ProtocolPosition maps to a portfolio Position
// (side, size, margin, liquidation, value, debt, test money), checked against the adapters' own row builders.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { PortfolioApi, Position } from '../src/api.ts';
import { positionsOf as asterPositionsOf, type AsterPosition } from '../src/protocols/aster.ts';
import { positionRow, type PredictPosition } from '../src/protocols/predictfun.ts';
import {
  allProtocolPositions,
  countedTotals,
  createProtocolPositionsReader,
  isTestMoney,
  numberIn,
  toPlatformPosition,
  withProtocolPositions,
  type ProtocolPositionsDeps,
} from '../src/protocols/positions.ts';
import { MAIN_ACCOUNT, type ProtocolKey, type ProtocolPosition, type ProtocolState, type TokenAmount } from '../src/protocols/types.ts';

const ADDR = '0x000000000000000000000000000000000000dEaD' as const;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function stateFor(subWallet: number, positions: ProtocolPosition[], balances: TokenAmount[] = []): ProtocolState {
  return { subWallet, address: ADDR, balances, positions, at: Date.now() };
}

/** A stand-in snap.protocols: each key's state() is `read`, and every call is logged. */
function fakeProtocols(read: Partial<Record<ProtocolKey, (i: number) => Promise<ProtocolState>>>) {
  const calls: { key: ProtocolKey; i: number }[] = [];
  const has = (id: string): id is ProtocolKey => id in read;
  return {
    calls,
    api: {
      has,
      get(key: ProtocolKey) {
        const fn = read[key];
        if (!fn) throw new Error(`No in-app integration for ${key}`);
        return {
          meta: { id: key, name: key[0]!.toUpperCase() + key.slice(1) },
          state: (i: number) => {
            calls.push({ key, i });
            return fn(i);
          },
          actions: {},
        };
      },
    } as unknown as ProtocolPositionsDeps['protocols'],
  };
}

const asterLong: AsterPosition = {
  symbol: 'BTCUSDT', side: 'long', positionSide: 'BOTH', size: 0.05, entryPrice: 95_000, markPrice: 97_000,
  liquidationPrice: 88_000, leverage: 10, pnl: 100, notional: 4_850, marginType: 'cross', isolatedMargin: 0,
};
const asterShortIsolated: AsterPosition = {
  symbol: 'ETHUSDT', side: 'short', positionSide: 'BOTH', size: 1.5, entryPrice: 3_500, markPrice: 3_400,
  liquidationPrice: 3_800, leverage: 5, pnl: 150, notional: 5_100, marginType: 'isolated', isolatedMargin: 1_020,
};

const predict: PredictPosition = {
  marketId: 7, question: 'BTC above $100k on 31 Jan?', outcome: 'Yes', indexSet: 1, tokenId: '123', conditionId: '0x01',
  protocol: 'PREDICT', isNegRisk: false, isYieldBearing: false, amount: 50n * 10n ** 18n,
  valueUsd: 31.5, averagePrice: 0.55, pnlUsd: 4, resolved: false, won: null, payout: null,
};

const venusSupply: ProtocolPosition = { id: 'supply-USDC', label: 'USDC supplied', kind: 'lending', rows: [{ label: 'Supplied', value: '1,000 USDC' }], valueUsd: 1000 };
const venusBorrow: ProtocolPosition = { id: 'borrow-BNB', label: 'BNB borrowed', kind: 'borrow', rows: [{ label: 'Owed', value: '0.5 BNB' }], valueUsd: -310, risk: 0.42 };
const venusBalances: TokenAmount[] = [
  { symbol: 'USDC', decimals: 6, amount: 0n, usd: 0, testOnly: true },
  { symbol: 'BNB', decimals: 18, amount: 0n, usd: 0, testOnly: false },
];

test('numberIn reads display values', () => {
  assert.equal(numberIn('$1,234.50'), 1234.5);
  assert.equal(numberIn('-$5.00'), -5);
  assert.equal(numberIn('−3.20 test USDT'), -3.2);
  assert.equal(numberIn('+4.00 test USDT'), 4);
  assert.equal(numberIn('10x cross'), 10);
  assert.equal(numberIn('97,000'), 97000);
  assert.equal(numberIn('0.000123'), 0.000123);
  assert.equal(numberIn('None at this margin'), null);
  assert.equal(numberIn(undefined), null);
});

test('an Aster perp maps to a perp Position with side, size, margin, prices and test money', () => {
  const [long, short] = asterPositionsOf([asterLong, asterShortIsolated], []);
  const a = toPlatformPosition('aster', 3, long!)!;
  assert.equal(a.id, 'aster:3:BTCUSDT:long');
  assert.equal(a.sourceId, 'BTCUSDT:long');
  assert.equal(a.venue, 'aster');
  assert.deepEqual(a.holder, { subWallet: 3 });
  assert.equal(a.subWallet, 3);
  assert.equal(a.kind, 'perp');
  assert.equal(a.platformKind, 'perp');
  assert.equal(a.market, 'BTC');
  assert.equal(a.side, 'long');
  assert.equal(a.sizeUsd, 4850);
  assert.equal(a.marginUsd, 485); // cross: notional / leverage
  assert.equal(a.leverage, 10);
  assert.equal(a.pnlUsd, 100);
  assert.equal(a.entryPrice, 95000);
  assert.equal(a.markPrice, 97000);
  assert.equal(a.liquidationPrice, 88000);
  assert.equal(a.valueUsd, 585);
  assert.ok(a.risk > 0 && a.risk < 1);
  assert.equal(a.testOnly, true, "Aster's margin is its own test USDT");

  const s = toPlatformPosition('aster', 3, short!)!;
  assert.equal(s.side, 'short');
  assert.equal(s.market, 'ETH');
  assert.equal(s.marginUsd, 1020); // isolated: the Margin row
  assert.equal(s.valueUsd, 1170);
  assert.equal(s.liquidationPrice, 3800);
});

test('a perp with no liquidation price leaves it out; orders and holdings are left out by default', () => {
  const [p, o] = asterPositionsOf(
    [{ ...asterLong, liquidationPrice: null }],
    [{ orderId: '9', symbol: 'BTCUSDT', side: 'long', type: 'LIMIT', price: 90_000, quantity: 0.01, filled: 0, reduceOnly: false, status: 'NEW', time: 0 }],
  );
  const x = toPlatformPosition('aster', 0, p!)!;
  assert.equal(x.liquidationPrice, undefined);
  assert.equal(x.risk, 0);
  assert.equal(toPlatformPosition('aster', 0, o!), null);
  const kept = toPlatformPosition('aster', 0, o!, undefined, { orders: true })!;
  assert.equal(kept.platformKind, 'order');

  const holding: ProtocolPosition = { id: 'token:USDC', label: 'USDC', kind: 'swap', rows: [], valueUsd: 50 };
  assert.equal(toPlatformPosition('pancakeswap', 0, holding), null);
  assert.equal(toPlatformPosition('pancakeswap', 0, holding, undefined, { holdings: true })!.valueUsd, 50);
});

test('a Predict.fun position reads value and P&L from its rows, side from the outcome', () => {
  const p = toPlatformPosition('predictfun', 2, positionRow(predict))!;
  assert.equal(p.kind, 'prediction');
  assert.equal(p.market, 'BTC above $100k on 31 Jan?');
  assert.equal(p.side, 'yes');
  assert.equal(p.valueUsd, 31.5);
  assert.equal(p.pnlUsd, 4);
  assert.equal(p.sizeUsd, 27.5);
  assert.equal(p.testOnly, true);

  const lost = toPlatformPosition('predictfun', 2, positionRow({ ...predict, outcome: 'Trump', valueUsd: null, pnlUsd: -10 }))!;
  assert.equal(lost.side, undefined);
  assert.equal(lost.valueUsd, null);
  assert.equal(lost.pnlUsd, -10);
  assert.equal(lost.sizeUsd, 0);
});

test('Venus supply and borrow: lending kind, debt negative, test money by the platform token', () => {
  const st = { balances: venusBalances };
  const s = toPlatformPosition('venus', 1, venusSupply, st)!;
  assert.equal(s.kind, 'lending');
  assert.equal(s.market, 'USDC supplied');
  assert.equal(s.sizeUsd, 1000);
  assert.equal(s.valueUsd, 1000);
  assert.equal(s.debt, undefined);
  assert.equal(s.testOnly, true, "Venus's USDC is its faucet token");

  const b = toPlatformPosition('venus', 1, venusBorrow, st)!;
  assert.equal(b.kind, 'lending');
  assert.equal(b.platformKind, 'borrow');
  assert.equal(b.debt, true);
  assert.equal(b.sizeUsd, -310);
  assert.equal(b.valueUsd, -310);
  assert.equal(b.risk, 0.42);
  assert.equal(b.testOnly, false);
});

test('test money: PancakeSwap test tokens, notes, and an explicit hint', () => {
  const lp = (label: string): ProtocolPosition => ({ id: label, label, kind: 'other', rows: [], valueUsd: 20 });
  assert.equal(isTestMoney('pancakeswap', lp('USDC-CAKE liquidity (v2)')), true);
  assert.equal(isTestMoney('pancakeswap', lp('USDC-WBNB liquidity (v2)')), false);
  assert.equal(isTestMoney('pancakeswap', { ...lp('X'), note: 'A test token with no real value' }), true);
  assert.equal(isTestMoney('flap', lp('MEME · Meme coin')), true);
  assert.equal(isTestMoney('aster', { ...lp('BTCUSDT long'), testOnly: false } as ProtocolPosition), false);
  const v = toPlatformPosition('pancakeswap', 0, lp('USDC-WBNB liquidity (v2)'))!;
  assert.equal(v.kind, 'liquidity');
  assert.equal(v.sizeUsd, 20);
});

test('reads only sub-wallets tagged with an integrated platform, one call each, and reports failures apart', async () => {
  const { api, calls } = fakeProtocols({
    aster: async (i) => stateFor(i, asterPositionsOf([asterLong], [])),
    venus: async (i) => stateFor(i, [venusSupply, venusBorrow], venusBalances),
    flap: async () => {
      throw new Error('RPC down');
    },
  });
  const seen: string[] = [];
  const r = await allProtocolPositions(
    {
      subWallets: async () => [
        { index: 4, protocol: 'flap' },
        { index: 0, protocol: 'aster' },
        { index: 1, protocol: 'venus' },
        { index: 2 },
        { index: 3, protocol: 'other' },
        { index: 5, protocol: 'fourmeme' },
        { index: 1, protocol: 'venus' }, // a duplicate record
      ],
      protocols: api,
    },
    { onRead: (x) => seen.push(`${x.venue}:${x.subWallet}:${x.error ? 'err' : x.positions.length}`) },
  );
  assert.deepEqual(calls.map((c) => `${c.key}:${c.i}`).sort(), ['aster:0', 'flap:4', 'venus:1']);
  assert.deepEqual(seen.sort(), ['aster:0:1', 'flap:4:err', 'venus:1:2']);
  assert.equal(r.positions.length, 3);
  assert.deepEqual(r.positions.map((p) => p.risk), [...r.positions.map((p) => p.risk)].sort((a, b) => b - a), 'riskiest first');
  assert.equal(r.errors.length, 1);
  assert.equal(r.errors[0]!.venue, 'flap');
  assert.equal(r.errors[0]!.subWallet, 4);
  assert.equal(r.errors[0]!.message, 'RPC down');
  assert.deepEqual(r.read.map((x) => `${x.venue}:${x.subWallet}:${x.ok}`), ['aster:0:true', 'venus:1:true', 'flap:4:false']);
  // Each position names its own sub-wallet.
  for (const p of r.positions) assert.deepEqual(p.holder, { subWallet: p.venue === 'aster' ? 0 : 1 });
});

test('at most `concurrency` reads run at once', async () => {
  let now = 0;
  let max = 0;
  const slow = async (i: number) => {
    now++;
    max = Math.max(max, now);
    await sleep(15);
    now--;
    return stateFor(i, [venusSupply]);
  };
  const { api } = fakeProtocols({ venus: slow });
  const subs = Array.from({ length: 6 }, (_, index) => ({ index, protocol: 'venus' as const }));
  const two = await allProtocolPositions({ subWallets: async () => subs, protocols: api });
  assert.equal(max, 2);
  assert.equal(two.positions.length, 6);
  assert.deepEqual(new Set(two.positions.map((p) => p.subWallet)).size, 6);
  max = 0;
  await allProtocolPositions({ subWallets: async () => subs, protocols: api }, { concurrency: 1 });
  assert.equal(max, 1);
});

test('a read that hangs times out as that platform error; the rest come back', async () => {
  const { api } = fakeProtocols({
    aster: () => new Promise<ProtocolState>(() => {}),
    venus: async (i) => stateFor(i, [venusSupply], venusBalances),
  });
  const r = await allProtocolPositions(
    { subWallets: async () => [{ index: 0, protocol: 'aster' }, { index: 1, protocol: 'venus' }], protocols: api },
    { timeoutMs: 30 },
  );
  assert.equal(r.positions.length, 1);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0]!.message, /took longer than/);
});

test('an adapter that throws synchronously is a platform error too', async () => {
  const { api } = fakeProtocols({
    aster: (() => {
      throw new Error('Locked');
    }) as unknown as (i: number) => Promise<ProtocolState>,
  });
  const r = await allProtocolPositions({ subWallets: async () => [{ index: 0, protocol: 'aster' }], protocols: api });
  assert.equal(r.errors[0]!.message, 'Locked');
});

test('`only` limits the platforms; abort rejects', async () => {
  const { api, calls } = fakeProtocols({
    aster: async (i) => stateFor(i, []),
    venus: async (i) => {
      await sleep(30);
      return stateFor(i, []);
    },
  });
  const subs = [{ index: 0, protocol: 'aster' as const }, { index: 1, protocol: 'venus' as const }];
  await allProtocolPositions({ subWallets: async () => subs, protocols: api }, { only: ['aster'] });
  assert.deepEqual(calls.map((c) => c.key), ['aster']);
  const ac = new AbortController();
  const p = allProtocolPositions({ subWallets: async () => subs, protocols: api }, { signal: ac.signal, only: ['venus'] });
  setTimeout(() => ac.abort(new Error('left Home')), 5);
  await assert.rejects(p, /left Home/);
});

test('the reader shares a running read and keeps the result for its ttl', async () => {
  let n = 0;
  const { api } = fakeProtocols({
    venus: async (i) => {
      n++;
      await sleep(10);
      return stateFor(i, [venusSupply]);
    },
  });
  const reader = createProtocolPositionsReader({ subWallets: async () => [{ index: 0, protocol: 'venus' }], protocols: api }, { ttlMs: 10_000 });
  const [a, b, c] = await Promise.all([reader.positions(), reader.positions(), reader.errors()]);
  assert.equal(n, 1);
  assert.equal(a, b);
  assert.deepEqual(c, []);
  await reader.positions();
  assert.equal(n, 1);
  reader.refresh();
  await reader.positions();
  assert.equal(n, 2);
});

test('countedTotals leaves test money out', () => {
  const t = countedTotals([
    { valueUsd: 1000, pnlUsd: 3, testOnly: false },
    { valueUsd: -310, pnlUsd: 0, testOnly: false },
    { valueUsd: 585, pnlUsd: 100, testOnly: true },
    { valueUsd: null, pnlUsd: 0, testOnly: false },
  ]);
  assert.deepEqual(t, { valueUsd: 690, pnlUsd: 3, testValueUsd: 585, testCount: 1 });
});

test('refresh() while a read runs: the old read is not kept', async () => {
  let n = 0;
  const { api } = fakeProtocols({
    venus: async (i) => {
      n++;
      await sleep(15);
      return stateFor(i, [venusSupply]);
    },
  });
  const reader = createProtocolPositionsReader({ subWallets: async () => [{ index: 0, protocol: 'venus' }], protocols: api });
  const first = reader.read();
  reader.refresh();
  await Promise.all([first, reader.read()]);
  assert.equal(n, 2);
  await reader.read();
  assert.equal(n, 2, 'the read after refresh is kept');
});

test('withProtocolPositions adds platform positions and leaves test money out of the totals', async () => {
  const native: Position = { id: 'p1', venue: 'snap-perps', holder: 'main', kind: 'perp', market: 'BTC', side: 'long', sizeUsd: 1000, marginUsd: 100, pnlUsd: 10, risk: 0.1 };
  const base: PortfolioApi = {
    summary: async () => ({ totalUsd: 500, privateUsd: 390, subWalletsUsd: 0, positionsUsd: 110, pnlUsd: 10, exposure: [{ asset: 'BTC', usd: 1000 }] }),
    positions: async () => [native],
    alerts: async () => [],
  };
  const { api } = fakeProtocols({
    aster: async (i) => stateFor(i, asterPositionsOf([{ ...asterLong, markPrice: 88_500 }], [])), // test money, near liquidation
    pancakeswap: async (i) => stateFor(i, [{ id: 'lp:1', label: 'USDC-WBNB liquidity (v2)', kind: 'other', rows: [], valueUsd: 40 }]),
    venus: async () => {
      throw new Error('down');
    },
  });
  const reader = createProtocolPositionsReader({
    subWallets: async () => [{ index: 0, protocol: 'aster' }, { index: 1, protocol: 'pancakeswap' }, { index: 2, protocol: 'venus' }],
    protocols: api,
  });
  const p = withProtocolPositions(base, reader);
  const list = await p.positions();
  assert.equal(list.length, 3);
  assert.equal(list[0]!.venue, 'aster', 'riskiest first');
  const s = await p.summary();
  assert.equal(s.positionsUsd, 150);
  assert.equal(s.totalUsd, 540);
  assert.equal(s.pnlUsd, 10);
  assert.deepEqual(s.exposure, [{ asset: 'BTC', usd: 1000 }], 'test-money perps add no exposure');
  const alerts = await p.alerts();
  assert.equal(alerts.length, 1);
  assert.match(alerts[0]!.message, /BTCUSDT long \(sub-wallet 1\)/);
  assert.equal((await reader.errors())[0]!.venue, 'venus');
});

test("reads the main account's positions on the platforms it was used with (main-account mode)", async () => {
  const { api, calls } = fakeProtocols({
    venus: async (i) => stateFor(i, [venusSupply]),
    aster: async (i) => stateFor(i, asterPositionsOf([asterLong], [])),
  });
  const deps: ProtocolPositionsDeps = {
    subWallets: async () => [{ index: 0, protocol: 'aster' }],
    mainPlatforms: async () => ['venus', 'venus', 'notaplatform'],
    protocols: api,
  };
  const r = await allProtocolPositions(deps);
  assert.deepEqual(calls.map((c) => `${c.key}:${c.i}`).sort(), ['aster:0', `venus:${MAIN_ACCOUNT}`], 'once per platform, unknown ones skipped');
  const mine = r.positions.find((p) => p.venue === 'venus')!;
  assert.equal(mine.holder, 'main');
  assert.equal(mine.subWallet, MAIN_ACCOUNT);
  assert.equal(mine.mainAccount, true);
  assert.match(mine.id, /^venus:main:/);
  const sub = r.positions.find((p) => p.venue === 'aster')!;
  assert.deepEqual(sub.holder, { subWallet: 0 });
  assert.equal(sub.mainAccount, undefined);

  // `only` applies to the main account too; a failing main read is reported as the main account's.
  const failing = fakeProtocols({ venus: async () => Promise.reject(new Error('RPC down')) });
  const f = await allProtocolPositions({ subWallets: async () => [], mainPlatforms: async () => ['venus'], protocols: failing.api });
  assert.deepEqual(f.errors.map((e) => [e.venue, e.subWallet, e.message]), [['venus', MAIN_ACCOUNT, 'RPC down']]);
  assert.equal((await allProtocolPositions({ ...deps, protocols: api }, { only: ['aster'] })).positions.some((p) => p.mainAccount), false);
  // A records read that fails never fails the sub-wallets' positions.
  const broken = await allProtocolPositions({ ...deps, mainPlatforms: () => Promise.reject(new Error('locked')) });
  assert.ok(broken.positions.length > 0 && broken.positions.every((p) => !p.mainAccount));
});

test("an alert on a main-account position says it is the main account's", async () => {
  const base: PortfolioApi = {
    summary: async () => ({ totalUsd: 0, privateUsd: 0, subWalletsUsd: 0, positionsUsd: 0, pnlUsd: 0, exposure: [] }),
    positions: async () => [],
    alerts: async () => [],
  };
  const { api } = fakeProtocols({ aster: async (i) => stateFor(i, asterPositionsOf([{ ...asterLong, markPrice: 88_500 }], [])) });
  const portfolio = withProtocolPositions(base, createProtocolPositionsReader({ subWallets: async () => [], mainPlatforms: async () => ['aster'], protocols: api }));
  const alerts = await portfolio.alerts();
  assert.match(alerts[0]!.message, /BTCUSDT long \(main account\)/);
  assert.equal((await portfolio.positions())[0]!.holder, 'main');
});

test('an adapter used for the main account is noted, and only then', async () => {
  const { watchMainUse, mainPlatformsIn, MAIN_USE } = await import('../src/protocols/registry.ts');
  let marks = 0;
  const adapter = watchMainUse(
    {
      meta: { name: 'Venus' } as never,
      state: async (i: number) => stateFor(i, []),
      actions: { supply: async (i: number, amount: bigint) => `${i}:${amount}`, pools: () => ['core'] },
    },
    () => marks++,
  );
  await adapter.state(2);
  await adapter.actions.supply(0, 5n);
  assert.deepEqual(adapter.actions.pools(), ['core']);
  assert.equal(marks, 0, 'sub-wallets and plain calls are not the main account');
  assert.equal(await adapter.actions.supply(MAIN_ACCOUNT, 7n), `${MAIN_ACCOUNT}:7`, 'the action still runs as before');
  await adapter.state(MAIN_ACCOUNT);
  assert.equal(marks, 2);

  const records = { load: async <T,>() => ({ venus: { [MAIN_USE]: true, tokens: [] }, aster: { other: 1 }, nope: { [MAIN_USE]: true } }) as T };
  assert.deepEqual(await mainPlatformsIn(records), ['venus']);
});

test('demo: a platform used from the main account shows its positions on Home as the main account', async () => {
  const { createMockSnap } = await import('../src/mock-entry.ts');
  const snap = createMockSnap({ mockSpeed: 0, confirm: async () => true });
  await snap.keys.create('correct horse');
  assert.equal((await snap.portfolio.positions()).some((p) => (p as { mainAccount?: boolean }).mainAccount), false);
  const venus = snap.protocols.get('venus');
  await venus.actions.getTestTokens(MAIN_ACCOUNT, { asset: 'USDT', amount: 100_000_000n });
  await venus.actions.supply(MAIN_ACCOUNT, { asset: 'USDT', amount: 50_000_000n });
  snap.portfolio.refreshPlatforms?.();
  const mine = (await snap.portfolio.positions()).filter((p) => (p as { mainAccount?: boolean }).mainAccount);
  assert.deepEqual(mine.map((p) => [p.id, p.holder, p.label]), [['venus:main:supply-USDT', 'main', 'USDT supplied']]);
});
