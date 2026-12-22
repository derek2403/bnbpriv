// Aster (perps on Aster's testnet): the pure helpers, the live adapter against a fake Aster API (no network: it
// checks what is signed, by whom, and that one action asks once), and the demo adapter's claim / trade / close flow.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { recoverTypedDataAddress, type Hex, type TypedDataDefinition } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import type { AssetSymbol, SignRequest } from '../src/api.ts';
import { createGate } from '../src/confirm.ts';
import {
  ASTER_AGENT_CHAIN_ID,
  createAster,
  faucetOf,
  floorStep,
  managementTypedData,
  orderQuantity,
  roundStep,
  type AsterMarket,
} from '../src/protocols/aster.ts';
import { createAsterMock } from '../src/protocols/aster.mock.ts';
import { ProtocolHttpError, type MockProtocolContext, type ProtocolContext } from '../src/protocols/types.ts';

const ETH: AsterMarket = {
  symbol: 'ETHUSDT',
  base: 'ETH',
  markPrice: 1500,
  indexPrice: 1500,
  fundingRate: 0.0001,
  nextFundingTime: 0,
  minQty: 0.001,
  stepSize: '0.001',
  tickSize: '0.10',
  minNotional: 5,
  priceBand: 0.02,
};

test('step rounding and order sizes', () => {
  assert.equal(floorStep(0.0139, '0.001'), '0.013');
  assert.equal(floorStep(12.999999999, '0.01'), '12.99');
  assert.equal(roundStep(58.0478, '0.0100'), '58.05');
  assert.equal(roundStep(1467.26, '0.10'), '1467.3');
  assert.deepEqual(orderQuantity(ETH, { type: 'market', usd: 20 }), { qty: '0.013', price: 1500, notional: 19.5 });
  assert.equal(orderQuantity(ETH, { type: 'limit', usd: 20, price: '1480' }).price, 1480);
  assert.throws(() => orderQuantity(ETH, { type: 'market', usd: 4 }), /smallest order is 5 USDT/);
  assert.throws(() => orderQuantity(ETH, { type: 'market', quantity: '0.0004' }), /smallest ETH order/);
});

test('management signatures: fields capitalized, in order, types inferred', () => {
  const def = managementTypedData('ApproveAgent', [
    ['agentName', 'snap'],
    ['expired', '1800000000000'],
    ['canWithdraw', false],
    ['nonce', '1797946000000000'],
  ]);
  assert.deepEqual(def.types, {
    ApproveAgent: [
      { name: 'AgentName', type: 'string' },
      { name: 'Expired', type: 'uint256' },
      { name: 'CanWithdraw', type: 'bool' },
      { name: 'Nonce', type: 'uint256' },
    ],
  });
  assert.equal((def.message as Record<string, unknown>).Expired, 1_800_000_000_000n);
  assert.equal((def.domain as { chainId: number }).chainId, 97);
});

test('faucet info: open now, or the time the next claim opens', () => {
  const raw = { enable: true, intervalSecond: 3600, totalValue: 0, maxValue: 10000, claimInfoList: [{ asset: 'USDT', maxAvailable: 1000, claimAmount: 1000, lastClaimTime: null }, { asset: 'ASTER', maxAvailable: 1000, claimAmount: 1000, lastClaimTime: null }] };
  assert.deepEqual(faucetOf(raw), { enabled: true, usdt: 1000, aster: 1000, nextAt: null, intervalSeconds: 3600, totalValue: 0, maxValue: 10000 });
  const claimed = { ...raw, claimInfoList: raw.claimInfoList.map((c) => ({ ...c, maxAvailable: 0, lastClaimTime: 1_000_000 })) };
  assert.equal(faucetOf(claimed)!.nextAt, 1_000_000 + 3_600_000);
  assert.equal(faucetOf(null), null);
});

/** A fake Aster: records each request, answers like the testnet did in the live run. */
function fakeAster() {
  const sub = privateKeyToAccount(generatePrivateKey());
  const agent = privateKeyToAccount(generatePrivateKey());
  const requests: { method: string; url: URL; body?: unknown }[] = [];
  const sheets: SignRequest[] = [];
  let approved = false;
  let claimed = false;
  const gate = createGate({
    confirm: async (r) => {
      sheets.push(r);
      return true;
    },
    accountOf: async (a) => ({ kind: 'sub-wallet', address: a.address, index: 0 }),
  });
  const faucet = (open: boolean) => ({
    code: '000000',
    success: true,
    data: { enable: true, intervalSecond: 3600, totalValue: 0, maxValue: 10000, claimInfoList: ['USDT', 'ASTER'].map((asset) => ({ asset, maxAvailable: open ? 1000 : 0, claimAmount: 1000, lastClaimTime: open ? null : Date.now() })) },
  });
  async function json<T>(href: string, r: { method?: string; body?: unknown } = {}): Promise<T> {
    const url = new URL(href);
    const method = r.method ?? (r.body === undefined ? 'GET' : 'POST');
    requests.push({ method, url, body: r.body });
    const p = url.pathname;
    if (p === '/fapi/v3/time') return { serverTime: Date.now() } as T;
    if (p.endsWith('/faucet/info')) return (approved ? faucet(!claimed) : { code: '099050', success: false, data: null }) as T;
    if (p.endsWith('/faucet/claim')) {
      claimed = true;
      return faucet(false) as T;
    }
    if (p === '/fapi/v3/approveAgent') {
      approved = true;
      return { code: 200, msg: 'success' } as T;
    }
    if (p === '/fapi/v3/premiumIndex') return { symbol: 'ETHUSDT', markPrice: '1500', indexPrice: '1500', lastFundingRate: '0.0001', nextFundingTime: 0 } as T;
    if (p === '/fapi/v3/exchangeInfo') {
      return { symbols: [{ symbol: 'ETHUSDT', baseAsset: 'ETH', status: 'TRADING', filters: [{ filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001' }, { filterType: 'PRICE_FILTER', tickSize: '0.10' }, { filterType: 'MIN_NOTIONAL', notional: '5' }] }] } as T;
    }
    if (!approved) throw new ProtocolHttpError(400, { code: -1000, msg: 'No agent found' }, 'No agent found');
    if (p === '/fapi/v3/balance') return [{ asset: 'USDT', balance: claimed ? '1000' : '0', availableBalance: claimed ? '1000' : '0' }] as T;
    if (p === '/fapi/v3/positionRisk') return [{ symbol: 'ETHUSDT', positionAmt: '0.013', entryPrice: '1500', markPrice: '1500', unRealizedProfit: '0', liquidationPrice: '0', leverage: '5', notional: '19.5', marginType: 'cross' }] as T;
    if (p === '/fapi/v3/openOrders') return [] as T;
    if (p === '/fapi/v3/leverage') return { symbol: 'ETHUSDT', leverage: 5 } as T;
    if (p === '/fapi/v3/order') return { orderId: 42, status: 'NEW', newChainData: { hash: '0xabc' } } as T;
    throw new Error(`unexpected ${method} ${p}`);
  }
  const mem: Record<string, unknown> = {};
  const ctx = {
    key: 'aster',
    address: () => sub.address,
    agent: () => agent,
    async signTypedData(_i: number, def: TypedDataDefinition, opts?: Parameters<ProtocolContext['signTypedData']>[2], extra?: Parameters<ProtocolContext['signTypedData']>[3]) {
      await gate.typedData(sub, def, opts, extra);
      return sub.signTypedData(def as Parameters<typeof sub.signTypedData>[0]);
    },
    confirm: (_i: number, d: Parameters<ProtocolContext['confirm']>[1], opts?: Parameters<ProtocolContext['confirm']>[2]) => gate.check(sub, d, opts),
    json,
    store: {
      load: async <T,>(n: string, f: T) => (mem[n] as T) ?? f,
      update: async <T,>(n: string, f: T, c: (v: T) => T) => (mem[n] = c((mem[n] as T) ?? f)) as T,
    },
  } as unknown as ProtocolContext;
  return { ctx, sub, agent, requests, sheets };
}

test('live: a new sub-wallet reads nothing with its key until approved, then one sheet approves and claims', async () => {
  const f = fakeAster();
  const aster = createAster(f.ctx);
  const before = await aster.actions.account(0);
  assert.equal(before.agentApproved, false);
  assert.equal(before.accountOpen, false);
  // A read by an unknown key makes Aster refuse that key's reads for a while: none may happen before approval.
  assert.equal(f.requests.filter((r) => r.url.pathname.startsWith('/fapi/v3/') && r.url.searchParams.has('signer')).length, 0);

  await aster.actions.claimMargin(0);
  assert.equal(f.sheets.length, 1, 'approve and claim share one sheet');
  assert.equal(f.sheets[0]!.functionName, 'ApproveAgent');

  const approve = f.requests.find((r) => r.url.pathname === '/fapi/v3/approveAgent')!;
  const q = approve.url.searchParams;
  assert.equal(q.get('agentAddress'), f.agent.address);
  assert.equal(q.get('canWithdraw'), 'false');
  assert.equal(q.get('canPerpTrade'), 'true');
  assert.equal(q.get('signatureChainId'), '97');
  const claim = f.requests.find((r) => r.url.pathname.endsWith('/faucet/claim'))!;
  assert.equal((claim.body as { address: string }).address, f.sub.address);

  const after = await aster.actions.account(0);
  assert.equal(after.agentApproved, true);
  assert.equal(after.availableUsd, 1000);
  assert.equal(after.positions[0]!.side, 'long');
});

test('live: an order is asked about once, then signed by the trading key with user, signer and nonce', async () => {
  const f = fakeAster();
  const aster = createAster(f.ctx);
  await aster.actions.claimMargin(0);
  f.sheets.length = 0;
  const r = await aster.actions.placeOrder(0, { symbol: 'ETHUSDT', side: 'long', type: 'market', usd: 20, leverage: 5 });
  assert.deepEqual(r.ids, ['42', '0xabc']);
  assert.equal(f.sheets.length, 1, 'leverage and order share one sheet');
  assert.match(f.sheets[0]!.intent!.title, /Long 0\.013 ETH/);

  const order = f.requests.find((x) => x.url.pathname === '/fapi/v3/order')!;
  const q = order.url.searchParams;
  assert.equal(q.get('side'), 'BUY');
  assert.equal(q.get('quantity'), '0.013');
  assert.equal(q.get('user'), f.sub.address);
  assert.equal(q.get('signer'), f.agent.address);
  const signature = q.get('signature') as Hex;
  const msg = order.url.search.slice(1).replace(/&signature=.*$/, '');
  const signer = await recoverTypedDataAddress({
    domain: { name: 'AsterSignTransaction', version: '1', chainId: ASTER_AGENT_CHAIN_ID, verifyingContract: '0x0000000000000000000000000000000000000000' },
    types: { Message: [{ name: 'msg', type: 'string' }] },
    primaryType: 'Message',
    message: { msg },
    signature,
  });
  assert.equal(signer, f.agent.address);
  // Nonces are microseconds and strictly increase.
  const nonces = f.requests.filter((x) => x.url.searchParams.has('signer')).map((x) => BigInt(x.url.searchParams.get('nonce')!));
  for (let i = 1; i < nonces.length; i++) assert.ok(nonces[i]! > nonces[i - 1]!);
  assert.ok(nonces[0]! > BigInt(Date.now() - 60_000) * 1000n);

  const seen = await aster.actions.seen(0);
  assert.ok(seen.requests.every((x) => !('signature' in x.params)), 'the log leaves signatures out');
  assert.ok(seen.requests.some((x) => x.path === '/fapi/v3/order'));
});

test('live: closing sends a reduce-only market order on the opposite side', async () => {
  const f = fakeAster();
  const aster = createAster(f.ctx);
  await aster.actions.claimMargin(0);
  await aster.actions.closePosition(0, 'ETHUSDT');
  const order = f.requests.filter((x) => x.url.pathname === '/fapi/v3/order').at(-1)!;
  assert.equal(order.url.searchParams.get('side'), 'SELL');
  assert.equal(order.url.searchParams.get('reduceOnly'), 'true');
  assert.equal(order.url.searchParams.get('quantity'), '0.013');
});

function mockCtx() {
  const sub = privateKeyToAccount(generatePrivateKey());
  const titles: string[] = [];
  const mem = new Map<number, unknown>();
  const ctx: MockProtocolContext = {
    key: 'aster',
    confirm: async () => {},
    address: () => sub.address,
    sleep: async () => {},
    send: async () => [],
    async signTypedData(_i, _def, opts) {
      if (opts?.intent && titles.at(-1) !== opts.intent.title) titles.push(opts.intent.title);
      return '0x';
    },
    signMessage: async () => '0x',
    wallet: { balance: (_i: number, _a: AssetSymbol) => 0n, adjust() {}, gas: () => 0n, spendGas() {} },
    memory<T>(i: number, init: () => T): T {
      if (!mem.has(i)) mem.set(i, init());
      return mem.get(i) as T;
    },
  };
  return { ctx, titles };
}

test('demo: claim, open, limit, cancel, close', async () => {
  const { ctx, titles } = mockCtx();
  const aster = createAsterMock(ctx);
  assert.equal((await aster.actions.account(0)).agentApproved, false);
  await assert.rejects(aster.actions.placeOrder(0, { symbol: 'ETHUSDT', side: 'long', type: 'market', usd: 20 }), /Get test margin first/);
  await aster.actions.claimMargin(0);
  const a = await aster.actions.account(0);
  assert.equal(a.agentApproved, true);
  assert.equal(a.balances.find((b) => b.asset === 'USDT')!.balance, 1000);
  await assert.rejects(aster.actions.claimMargin(0), /Already claimed/);

  await aster.actions.placeOrder(0, { symbol: 'ETHUSDT', side: 'short', type: 'market', usd: 30, leverage: 10 });
  const mk = (await aster.actions.markets()).find((m) => m.symbol === 'SOLUSDT')!;
  const lim = await aster.actions.placeOrder(0, { symbol: 'SOLUSDT', side: 'long', type: 'limit', usd: 10, price: String(mk.markPrice * 0.97) });
  let b = await aster.actions.account(0);
  assert.equal(b.positions.length, 1);
  assert.equal(b.positions[0]!.side, 'short');
  assert.equal(b.orders.length, 1);
  await aster.actions.cancelOrder(0, 'SOLUSDT', lim.ids![0]!);
  await aster.actions.closePosition(0, 'ETHUSDT');
  b = await aster.actions.account(0);
  assert.equal(b.positions.length, 0);
  assert.equal(b.orders.length, 0);
  assert.ok(titles.some((t) => /Short .* ETH/.test(t)));
  const state = await aster.state(0);
  assert.ok(state.balances.every((x) => x.testOnly));
  assert.ok((await aster.actions.seen(0)).requests.length >= 5);
});
