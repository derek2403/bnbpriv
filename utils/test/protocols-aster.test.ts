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
  ASTER_VAULT,
  buildOrder,
  buildSpotOrder,
  createAster,
  faucetOf,
  floorStep,
  historyRows,
  impactOf,
  managementTypedData,
  orderQuantity,
  roundStep,
  setAsterWait,
  withdrawTypedData,
  type AsterMarket,
  type AsterSpotMarket,
} from '../src/protocols/aster.ts';
import { createAsterMock } from '../src/protocols/aster.mock.ts';
import { ProtocolHttpError, type AppRoute, type MockProtocolContext, type ProtocolContext } from '../src/protocols/types.ts';

setAsterWait(0);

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
  const requests: { method: string; url: URL; body?: unknown; route: AppRoute }[] = [];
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
  async function json<T>(route: AppRoute, href: string, r: { method?: string; body?: unknown } = {}): Promise<T> {
    const url = new URL(href);
    if (url.host === 'api.ipify.org') {
      requests.push({ method: 'GET', url, route });
      return { ip: '198.51.100.23' } as T;
    }
    const method = r.method ?? (r.body === undefined ? 'GET' : 'POST');
    requests.push({ method, url, body: r.body, route });
    const p = url.pathname;
    if (p === '/fapi/v3/time') return { serverTime: Date.now() } as T;
    if (p.endsWith('/faucet/info')) return (approved ? faucet(!claimed) : { code: '099050', success: false, data: null }) as T;
    if (p.endsWith('/faucet/claim')) {
      claimed = true;
      return faucet(false) as T;
    }
    if (p === '/fapi/v3/approveAgent') {
      if (url.searchParams.get('agentAddress') === agent.address) approved = true;
      return { code: 200, msg: 'success' } as T;
    }
    if (url.host === 'api.ipify.org') return { ip: '198.51.100.23' } as T;
    if (p === '/fapi/v3/depth') return { bids: [['1499.9', '50']], asks: [['1500.1', '50']] } as T;
    if (p === '/fapi/v3/premiumIndex') return { symbol: 'ETHUSDT', markPrice: '1500', indexPrice: '1500', lastFundingRate: '0.0001', nextFundingTime: 0 } as T;
    if (p === '/fapi/v3/exchangeInfo') {
      return { symbols: [{ symbol: 'ETHUSDT', baseAsset: 'ETH', status: 'TRADING', filters: [{ filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001' }, { filterType: 'PRICE_FILTER', tickSize: '0.10' }, { filterType: 'MIN_NOTIONAL', notional: '5' }] }] } as T;
    }
    if (!approved) throw new ProtocolHttpError(400, { code: -1000, msg: 'No agent found' }, 'No agent found');
    if (p === '/fapi/v3/balance') return [{ asset: 'USDT', balance: claimed ? '1000' : '0', availableBalance: claimed ? '1000' : '0' }] as T;
    if (p === '/fapi/v3/positionRisk') return [{ symbol: 'ETHUSDT', positionAmt: '0.013', entryPrice: '1500', markPrice: '1500', unRealizedProfit: '0', liquidationPrice: '0', leverage: '5', notional: '19.5', marginType: 'cross' }] as T;
    if (p === '/fapi/v3/openOrders') return [] as T;
    if (p === '/fapi/v3/leverage') return { symbol: 'ETHUSDT', leverage: 5 } as T;
    if (p === '/fapi/v3/order') return { orderId: 42 + requests.filter((r) => r.url.pathname === '/fapi/v3/order').length - 1, status: 'NEW', newChainData: { hash: '0xabc' } } as T;
    if (p === '/fapi/v3/positionSide/dual') return { dualSidePosition: false } as T;
    if (p === '/fapi/v3/multiAssetsMargin') return { multiAssetsMargin: true } as T;
    if (p === '/fapi/v3/accountWithJoinMargin') return { totalWalletBalance: '1000', totalUnrealizedProfit: '0', totalMarginBalance: '1000', totalInitialMargin: '3.9', totalMaintMargin: '0.1', availableBalance: '996' } as T;
    if (p === '/aster-chain/v3/account/modify-status') return { status: url.searchParams.get('status') } as T;
    if (p === '/fapi/v3/aster/user-withdraw-info') return { balances: { USDT: { currency: 'USDT', chainBalances: { '97': { perpMaxWithdrawAmount: 1000, withdrawFee: 0.11 } } } } } as T;
    if (p === '/fapi/v3/aster/user-withdraw') return { withdrawId: '77', hash: '0xdead' } as T;
    if (p === '/fapi/v3/agent' && method === 'DELETE') return { code: 200, msg: 'success' } as T;
    throw new Error(`unexpected ${method} ${p}`);
  }
  const mem: Record<string, unknown> = {};
  const sent: { functionName: string; address: string; args: readonly unknown[]; value?: bigint }[] = [];
  const balances: Record<string, bigint> = { native: 10n ** 16n, '0x7037bf0500e9f5e277c6562ff593f0f9ab432bf7': 2n * 10n ** 18n };
  const read = ({ address, functionName }: { address: string; functionName: string }) => (functionName === 'getEthBalance' ? balances.native : functionName === 'allowance' ? 0n : (balances[address.toLowerCase()] ?? 0n));
  const client = {
    readContract: async (x: { address: string; functionName: string }) => read(x),
    getBalance: async () => balances.native,
    chain: { contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } } },
    multicall: async ({ contracts }: { contracts: { address: string; functionName: string }[] }) => contracts.map((x) => ({ status: 'success', result: read(x) })),
  };
  const ctx = {
    client,
    async send(_i: number, call: { address: string; functionName: string; args?: readonly unknown[]; value?: bigint; abi: unknown }, opts?: Parameters<ProtocolContext['send']>[2]) {
      await gate.transaction(sub, call as Parameters<typeof gate.transaction>[1], opts);
      sent.push({ functionName: call.functionName, address: call.address, args: call.args ?? [], value: call.value });
      return { hash: `0x${String(sent.length).padStart(64, '0')}` };
    },
    // One transaction, one sheet (gate.batch), as the core's sendCalls.
    async sendCalls(_i: number, calls: { address: string; functionName: string; args?: readonly unknown[]; value?: bigint; abi: unknown }[], opts?: Parameters<ProtocolContext['sendCalls']>[2]) {
      await gate.batch(sub, calls as Parameters<typeof gate.batch>[1], opts);
      for (const call of calls) sent.push({ functionName: call.functionName, address: call.address, args: call.args ?? [], value: call.value });
      const hash = `0x${String(sent.length).padStart(64, '0')}`;
      return { hash, hashes: [hash] };
    },
    gasless: () => true,
    feeReserve: async () => 0n,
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
  return { ctx, sub, agent, requests, sheets, sent };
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
  // The claim, the order and the reads inside them (clock, market, book) all went on the account route.
  assert.ok(f.requests.some((x) => x.url.pathname === '/fapi/v3/depth') && f.requests.some((x) => x.url.pathname === '/fapi/v3/time'));
  assert.deepEqual([...new Set(f.requests.map((x) => x.route))], ['account']);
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
    sendCalls: async () => ({ hash: '0x', hashes: [] }),
    gasless: () => true,
    feeReserve: async () => 0n,
    async signTypedData(_i, _def, opts) {
      if (opts?.intent && titles.at(-1) !== opts.intent.title) titles.push(opts.intent.title);
      return '0x';
    },
    signMessage: async () => '0x',
    wallet: { balance: (_i: number, _a: AssetSymbol) => 0n, adjust() {}, gas: () => 0n, spendGas() {}, addGas() {} },
    ensureFunds: () => Promise.reject(new Error('no funding in this test')),
    planFunding: () => Promise.reject(new Error('no funding in this test')),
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

test('orders: trigger direction, limit band, trailing range, exits and hedge sides', () => {
  // A stop buy fires when the price rises: its trigger must sit above the mark (1500).
  assert.throws(() => buildOrder(ETH, { symbol: 'ETHUSDT', side: 'long', type: 'stop-market', usd: 20, stopPrice: '1490' }), /above the mark price/);
  const stop = buildOrder(ETH, { symbol: 'ETHUSDT', side: 'long', type: 'stop-market', usd: 20, stopPrice: '1510' });
  assert.deepEqual(stop.params, { symbol: 'ETHUSDT', side: 'BUY', type: 'STOP_MARKET', quantity: '0.013', stopPrice: '1510.0', workingType: 'MARK_PRICE' });
  // A take-profit sell fires when the price rises; a close-all one names no size and no reduce-only.
  const tp = buildOrder(ETH, { symbol: 'ETHUSDT', side: 'short', type: 'take-profit-market', stopPrice: '1550', closePosition: true });
  assert.equal(tp.params.closePosition, 'true');
  assert.equal(tp.params.quantity, undefined);
  assert.equal(tp.params.reduceOnly, undefined);
  assert.throws(() => buildOrder(ETH, { symbol: 'ETHUSDT', side: 'short', type: 'take-profit-market', stopPrice: '1450', closePosition: true }), /above the mark price/);
  // Stop-limit: the limit sits within the band of the trigger.
  assert.throws(() => buildOrder(ETH, { symbol: 'ETHUSDT', side: 'short', type: 'stop-limit', usd: 20, stopPrice: '1480', price: '1400' }), /within 2% of the trigger/);
  assert.equal(buildOrder(ETH, { symbol: 'ETHUSDT', side: 'short', type: 'stop-limit', usd: 20, stopPrice: '1480', price: '1478' }).params.type, 'STOP');
  // Limit: post-only and hidden.
  assert.equal(buildOrder(ETH, { symbol: 'ETHUSDT', side: 'long', type: 'limit', usd: 20, price: '1490', timeInForce: 'GTX' }).params.timeInForce, 'GTX');
  assert.equal(buildOrder(ETH, { symbol: 'ETHUSDT', side: 'long', type: 'limit', usd: 20, price: '1490', timeInForce: 'HIDDEN' }).params.timeInForce, 'HIDDEN');
  assert.throws(() => buildOrder(ETH, { symbol: 'ETHUSDT', side: 'long', type: 'limit', usd: 20, price: '1400' }), /within 2% of the mark/);
  // Trailing.
  assert.throws(() => buildOrder(ETH, { symbol: 'ETHUSDT', side: 'short', type: 'trailing-stop', usd: 20, callbackRate: 9 }), /0\.1% to 5%/);
  assert.equal(buildOrder(ETH, { symbol: 'ETHUSDT', side: 'short', type: 'trailing-stop', usd: 20, callbackRate: 1, activationPrice: '1520' }).params.activationPrice, '1520.0');
  // Attached exits on the right sides; closing orders take none.
  const withExits = buildOrder(ETH, { symbol: 'ETHUSDT', side: 'long', type: 'market', usd: 20, takeProfit: '1600', stopLoss: '1400' });
  assert.deepEqual(withExits.exits.map((e) => [e.params.type, e.params.side, e.params.closePosition]), [['TAKE_PROFIT_MARKET', 'SELL', 'true'], ['STOP_MARKET', 'SELL', 'true']]);
  assert.throws(() => buildOrder(ETH, { symbol: 'ETHUSDT', side: 'long', type: 'market', usd: 20, stopLoss: '1550' }), /stop-loss must be below/);
  assert.throws(() => buildOrder(ETH, { symbol: 'ETHUSDT', side: 'short', type: 'market', usd: 20, takeProfit: '1550' }), /take-profit must be below/);
  // Hedge mode: position side instead of reduce-only.
  const hedged = buildOrder(ETH, { symbol: 'ETHUSDT', side: 'short', type: 'market', quantity: '0.013', reduceOnly: true }, true);
  assert.equal(hedged.params.positionSide, 'LONG');
  assert.equal(hedged.params.reduceOnly, undefined);
  assert.equal(buildOrder(ETH, { symbol: 'ETHUSDT', side: 'short', type: 'market', usd: 20 }, true).params.positionSide, 'SHORT');
  // A reduce-only order may be under the 5 USDT minimum (a position must always be closable).
  assert.equal(buildOrder(ETH, { symbol: 'ETHUSDT', side: 'short', type: 'market', quantity: '0.001', reduceOnly: true }).qty, '0.001');
});

test('price impact from the book, and spot order parameters', () => {
  assert.equal(impactOf([['100', '5'], ['101', '5']], 5), 0);
  assert.ok(Math.abs(impactOf([['100', '5'], ['110', '5']], 10) - 0.05) < 1e-9);
  assert.equal(impactOf([['100', '1']], 2), Infinity);
  const AST: AsterSpotMarket = { symbol: 'ASTERUSDT', base: 'ASTER', price: 0.4, bid: 0.399, ask: 0.401, change24h: 0, minQty: 0.01, stepSize: '0.01', tickSize: '0.00001', minNotional: 5 };
  assert.deepEqual(buildSpotOrder(AST, { symbol: 'ASTERUSDT', side: 'buy', type: 'market', quote: '6' }).params, { symbol: 'ASTERUSDT', side: 'BUY', type: 'MARKET', quoteOrderQty: '6' });
  assert.deepEqual(buildSpotOrder(AST, { symbol: 'ASTERUSDT', side: 'sell', type: 'limit', quantity: '15.019', price: '0.41', timeInForce: 'GTX' }).params, { symbol: 'ASTERUSDT', side: 'SELL', type: 'LIMIT', price: '0.41000', timeInForce: 'GTX', quantity: '15.01' });
  assert.throws(() => buildSpotOrder(AST, { symbol: 'ASTERUSDT', side: 'sell', type: 'market', quantity: '5' }), /smallest spot order/);
  assert.throws(() => buildSpotOrder(AST, { symbol: 'ASTERUSDT', side: 'sell', type: 'stop-market', quantity: '20', stopPrice: '0.45' }), /below the last price/);
});

test('history rows in plain words, newest first', () => {
  const rows = historyRows('funding', [
    { symbol: 'ETHUSDT', incomeType: 'FUNDING_FEE', income: '-0.0123', asset: 'USDT', time: 1, tranId: 1, info: '' },
    { symbol: 'ETHUSDT', incomeType: 'FUNDING_FEE', income: '0.02', asset: 'USDT', time: 2, tranId: 2, info: '' },
  ]);
  assert.deepEqual(rows.map((r) => [r.label, r.detail, r.amount]), [['Funding payment on ETHUSDT', 'Received', 0.02], ['Funding payment on ETHUSDT', 'Paid', -0.0123]]);
  const t = historyRows('transfers', [{ id: '9', type: 'WITHDRAW', asset: 'USDT', amount: '1', state: 'SUCCESS', txHash: '0xd1', time: 5, chainId: 97, accountType: 'perp' }])[0]!;
  assert.equal(t.label, 'Withdrawal of 1 USDT');
  assert.equal(t.amount, -1);
  assert.equal(t.hash, '0xd1');
  assert.equal(t.chainId, 97, 'a BNB testnet transfer: its hash gets a BscScan link');
});

test('live: setup also turns on account privacy, on the same sheet', async () => {
  const f = fakeAster();
  const r = await createAster(f.ctx).actions.claimMargin(0);
  assert.equal(f.sheets.length, 1);
  const privacy = f.requests.find((x) => x.url.pathname === '/aster-chain/v3/account/modify-status')!;
  assert.equal(privacy.url.host, 'chainapi.asterdex-testnet.com');
  assert.equal(privacy.url.searchParams.get('status'), 'PRIVATE');
  assert.equal(privacy.url.searchParams.get('signer'), f.agent.address);
  assert.match(r.detail!, /Got 1,000 test USDT/);
});

test('live: an order with a take-profit and a stop-loss is one sheet and three orders', async () => {
  const f = fakeAster();
  const aster = createAster(f.ctx);
  await aster.actions.claimMargin(0);
  f.sheets.length = 0;
  const r = await aster.actions.placeOrder(0, { symbol: 'ETHUSDT', side: 'long', type: 'market', usd: 20, takeProfit: '1600', stopLoss: '1400' });
  assert.equal(f.sheets.length, 1);
  assert.deepEqual(f.sheets[0]!.intent!.rows!.filter((x) => /Take profit|Stop loss/.test(x.label)).map((x) => x.label), ['Take profit', 'Stop loss']);
  const orders = f.requests.filter((x) => x.url.pathname === '/fapi/v3/order').map((x) => x.url.searchParams);
  assert.deepEqual(orders.map((q) => [q.get('type'), q.get('side'), q.get('closePosition')]), [['MARKET', 'BUY', null], ['TAKE_PROFIT_MARKET', 'SELL', 'true'], ['STOP_MARKET', 'SELL', 'true']]);
  assert.equal(r.ids!.length, 4);
  // The market order checked the book first.
  assert.ok(f.requests.some((x) => x.url.pathname === '/fapi/v3/depth'));
});

test('live: a withdrawal locks a one-time key to the exit IP, sends the signed withdrawal, revokes the key: one sheet', async () => {
  const f = fakeAster();
  const aster = createAster(f.ctx);
  await aster.actions.claimMargin(0);
  f.sheets.length = 0;
  const r = await aster.actions.withdraw(0, 'USDT', '1.50');
  assert.equal(f.sheets.length, 1);
  assert.match(f.sheets[0]!.intent!.title, /Withdraw 1\.5 USDT from Aster to this account/);
  const approvals = f.requests.filter((x) => x.url.pathname === '/fapi/v3/approveAgent').map((x) => x.url.searchParams);
  const temp = approvals.at(-1)!;
  assert.equal(temp.get('ipWhitelist'), '198.51.100.23');
  assert.equal(temp.get('canWithdraw'), 'true');
  assert.equal(temp.get('canPerpTrade'), 'false');
  const w = f.requests.find((x) => x.url.pathname === '/fapi/v3/aster/user-withdraw')!.url.searchParams;
  assert.equal(w.get('signer'), temp.get('agentAddress'));
  assert.equal(w.get('receiver'), f.sub.address);
  assert.equal(w.get('amount'), '1.5');
  assert.equal(w.get('chainId'), '97');
  // The withdrawal signature is the sub-wallet's, over BNB testnet and this same address.
  const def = withdrawTypedData(f.sub.address, 'USDT', '1.5', '0.11', BigInt(w.get('userNonce')!));
  const { recoverTypedDataAddress: recover } = await import('viem');
  assert.equal(await recover({ ...(def as Parameters<typeof recover>[0]), signature: w.get('userSignature') as Hex }), f.sub.address);
  const del = f.requests.find((x) => x.url.pathname === '/fapi/v3/agent' && x.method === 'DELETE')!.url.searchParams;
  assert.equal(del.get('agentAddress'), temp.get('agentAddress'));
  assert.deepEqual(r.ids, ['77']);
});

test('live: a deposit approves exactly the amount, then deposits to the vault: one sheet, one transaction', async () => {
  const f = fakeAster();
  const aster = createAster(f.ctx);
  const r = await aster.actions.deposit(0, 'USDT', '0.5');
  assert.equal(f.sheets.length, 1);
  assert.deepEqual(f.sent.map((s) => s.functionName), ['approve', 'deposit']);
  assert.equal(f.sent[0]!.args[0], ASTER_VAULT);
  assert.equal(f.sent[0]!.args[1], 5n * 10n ** 17n);
  assert.equal(f.sent[1]!.address, ASTER_VAULT);
  assert.equal(r.hashes.length, 1, 'approve and deposit in one transaction');
  await assert.rejects(aster.actions.deposit(0, 'USDT', '3'), /holds 2 USDT/);
  await assert.rejects(aster.actions.deposit(0, 'USDC', '1'), /doesn't take USDC/);
});

test('demo: stops, exits, isolated margin, transfer, spot, deposit and withdraw', async () => {
  const { ctx, titles } = mockCtx();
  const aster = createAsterMock(ctx);
  await aster.actions.claimMargin(0);
  const s = await aster.actions.settings(0);
  assert.equal(s.privacy, 'PRIVATE');
  const eth = (await aster.actions.markets()).find((m) => m.symbol === 'ETHUSDT')!;
  // Long with attached exits: three orders, the two exits rest as close-all triggers.
  await aster.actions.placeOrder(0, { symbol: 'ETHUSDT', side: 'long', type: 'market', usd: 50, takeProfit: String(eth.markPrice * 1.1), stopLoss: String(eth.markPrice * 0.9) });
  let a = await aster.actions.account(0);
  assert.equal(a.orders.filter((o) => o.closePosition).length, 2);
  await aster.actions.closePosition(0, 'ETHUSDT:long');
  a = await aster.actions.account(0);
  assert.equal(a.orders.length, 0, 'exits go when the position closes');
  // Isolated needs single-asset mode.
  await assert.rejects(aster.actions.setMarginType(0, 'SOLUSDT', 'isolated'), /single-asset/);
  await aster.actions.setMultiAssets(0, false);
  await aster.actions.setMarginType(0, 'SOLUSDT', 'isolated');
  await aster.actions.placeOrder(0, { symbol: 'SOLUSDT', side: 'short', type: 'market', usd: 30, leverage: 5 });
  await aster.actions.adjustMargin(0, 'SOLUSDT', '2', 'add');
  a = await aster.actions.account(0);
  assert.equal(a.positions[0]!.marginType, 'isolated');
  assert.ok(a.positions[0]!.isolatedMargin > 7);
  // Spot: move ASTER over, sell some at market.
  await aster.actions.transfer(0, 'ASTER', '50', 'spot');
  await aster.actions.spotOrder(0, { symbol: 'ASTERUSDT', side: 'sell', type: 'market', quantity: '20' });
  const spot = await aster.actions.spotAccount(0);
  assert.ok(spot.balances.find((b) => b.asset === 'USDT')!.free > 7);
  // Withdraw to the sub-wallet, then deposit back.
  await aster.actions.withdraw(0, 'USDT', '5');
  const chain = await aster.actions.chainBalances(0);
  assert.equal(chain.find((c) => c.asset === 'USDT')!.amount, 4_890_000_000_000_000_000n);
  await aster.actions.deposit(0, 'USDT', '4');
  assert.equal((await aster.actions.history(0, 'transfers')).length, 2);
  assert.ok((await aster.actions.history(0, 'trades')).length >= 3);
  assert.ok(titles.some((t) => /Withdraw 5 USDT/.test(t)));
  await aster.actions.revokeAgent(0);
  assert.equal((await aster.actions.account(0)).agentApproved, false);
});
