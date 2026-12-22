// Predict.fun: the pure order helpers, the live adapter against a stand-in context (no network: the API and the
// chain are faked), and the demo adapter's flow.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hashTypedData, parseEther, parseUnits, recoverTypedDataAddress, type Hex, type PublicClient, type TypedDataDefinition } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import type { ActionOptions, AssetSymbol } from '../src/api.ts';
import {
  bookFor,
  computeQuote,
  createPredictFun,
  exchangeOf,
  jwtExpiry,
  orderSteps,
  orderTypedData,
  PREDICT_EXCHANGE,
  PREDICT_USDT,
  priceWei,
  retainSignificant,
  sharesWei,
  type PredictMarket,
} from '../src/protocols/predictfun.ts';
import { createPredictFunMock } from '../src/protocols/predictfun.mock.ts';
import { ProtocolHttpError, type JsonRequest, type MockProtocolContext, type ProtocolContext, type SubWalletCall } from '../src/protocols/types.ts';

// The first Hardhat test key: public, never use it for real funds.
const KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const account = privateKeyToAccount(KEY);
const ME = account.address;
const E = 10n ** 18n;

const market = (over: Partial<PredictMarket> = {}): PredictMarket => ({
  id: 443,
  title: 'Ron Paul',
  question: 'Will Trump nominate Ron Paul as the next Fed chair?',
  categorySlug: 'fed-chair',
  protocol: 'LEGACY',
  isNegRisk: true,
  isYieldBearing: false,
  feeRateBps: 200,
  makerFeeBps: 0,
  feeExponent: 1,
  decimalPrecision: 2,
  tradingStatus: 'OPEN',
  status: 'REGISTERED',
  conditionId: `0x${'ab'.repeat(32)}`,
  outcomes: [
    { name: 'Yes', indexSet: 1, tokenId: '86914810309353671448328700459977987423390375623923570058630586561738720736545', bestBid: 0.55, bestAsk: 0.63 },
    { name: 'No', indexSet: 2, tokenId: '114777899781313736153277647439696256630388368316924294685715953438441134897814', bestBid: 0.37, bestAsk: 0.45 },
  ],
  volume24hUsd: null,
  liquidityUsd: null,
  ...over,
});

test('prices and shares round as Predict expects', () => {
  assert.equal(priceWei(0.3, 2), 300000000000000000n);
  assert.equal(priceWei(0.123, 3), 123000000000000000n);
  assert.equal(priceWei(0.124, 2), 120000000000000000n);
  assert.throws(() => priceWei(1, 2));
  assert.throws(() => priceWei(0.001, 2));
  assert.equal(sharesWei(4), 4n * E);
  assert.equal(sharesWei(123.456789), 12346n * 10n ** 16n);
  assert.equal(retainSignificant(1234567n, 3), 1230000n);
});

test('the second outcome\'s book is the first one\'s, flipped', () => {
  const b = bookFor({ asks: [[0.63, 10], [0.7, 5]], bids: [[0.55, 3]] }, 1);
  assert.deepEqual(b.asks, [[0.45, 3]]);
  assert.deepEqual(b.bids, [[0.37, 10], [0.3, 5]]);
});

test('limit and market quotes sign the amounts the API checks', () => {
  const m = market();
  const ex = exchangeOf(m);
  const limit = computeQuote(m, { marketId: 443, outcome: 0, side: 'buy', type: 'limit', price: 0.3, shares: 4 }, undefined, ex);
  assert.equal(limit.makerAmount, 1200000000000000000n);
  assert.equal(limit.takerAmount, 4n * E);
  assert.equal(limit.exchange, '0xd690b2bd441bE36431F6F6639D7Ad351e7B29680');
  assert.throws(() => computeQuote(m, { marketId: 443, outcome: 0, side: 'buy', type: 'limit', price: 0.3, shares: 2 }, undefined, ex), /at least 1 USDT/);

  const book = bookFor({ asks: [[0.63, 2], [0.65, 100]], bids: [[0.55, 50]] }, 0);
  const buy = computeQuote(m, { marketId: 443, outcome: 0, side: 'buy', type: 'market', spend: 1.5 }, book, ex);
  assert.ok(buy.makerAmount <= parseUnits('1.5', 18));
  assert.ok(buy.makerAmount > parseUnits('1.49', 18));
  assert.equal(buy.lastPrice, 650000000000000000n);
  assert.ok(buy.isMinAmountOut);
  const sell = computeQuote(m, { marketId: 443, outcome: 0, side: 'sell', type: 'market', shares: 10, slippageBps: 100 }, book, ex);
  assert.equal(sell.makerAmount, 10n * E);
  assert.equal(sell.takerAmount, (5_500000000000000000n * 9900n) / 10000n);
  assert.throws(() => computeQuote(m, { marketId: 443, outcome: 0, side: 'sell', type: 'market', shares: 60 }, book, ex), /only takes/);
});

test('orders are signed for the right exchange and recover to the sub-wallet', async () => {
  const legacy = market();
  const q = computeQuote(legacy, { marketId: 443, outcome: 1, side: 'buy', type: 'limit', price: 0.4, shares: 5 }, undefined, exchangeOf(legacy));
  const def = orderTypedData(q, ME, 7n);
  assert.equal((def.domain as { name: string }).name, 'predict.fun CTF Exchange');
  assert.equal((def.message as { tokenId: bigint }).tokenId, BigInt(legacy.outcomes[1]!.tokenId));
  const sig = await account.signTypedData(def);
  assert.equal(await recoverTypedDataAddress({ ...def, signature: sig } as never), ME);

  const predict = market({ protocol: 'PREDICT', isNegRisk: false });
  const q2 = computeQuote(predict, { marketId: 1, outcome: 0, side: 'sell', type: 'limit', price: 0.5, shares: 2 }, undefined, exchangeOf(predict));
  const def2 = orderTypedData(q2, ME, 7n);
  assert.equal((def2.domain as { verifyingContract: string }).verifyingContract, PREDICT_EXCHANGE);
  assert.deepEqual(Object.keys(def2.message as object), ['salt', 'maker', 'positionId', 'makerAmount', 'takerAmount', 'side', 'expiration', 'builder']);
  // A Predict sell needs no approval; a legacy neg-risk sell approves the exchange and the adapter.
  assert.deepEqual(orderSteps(q2).map((s) => s.label), ['Log in to Predict.fun', 'Sign the order']);
  const legacySell = orderSteps({ ...q, side: 'sell' });
  assert.equal(legacySell[1]!.functionName, 'setApprovalForAll');
  assert.equal(legacySell[1]!.repeat, 2);
});

test('JWT expiry is read from its payload', () => {
  const payload = Buffer.from(JSON.stringify({ exp: 1_800_000_000 })).toString('base64url');
  assert.equal(jwtExpiry(`x.${payload}.y`), 1_800_000_000_000);
  assert.equal(jwtExpiry('nonsense'), undefined);
});

// ------------------------------------------------------------------ the live adapter, faked network

function liveCtx() {
  const requests: { url: string; r: JsonRequest }[] = [];
  const sent: SubWalletCall[] = [];
  const sheets: string[] = [];
  const store: Record<string, unknown> = {};
  const chain = { usdt: 20n * E, allowance: 0n, approvedForAll: false };
  const apiMarket = {
    id: 443, title: 'Ron Paul', question: 'Will Trump nominate Ron Paul as the next Fed chair?', categorySlug: 'fed-chair', tradingStatus: 'OPEN', status: 'REGISTERED',
    isNegRisk: true, isYieldBearing: false, feeRateBps: 200, decimalPrecision: 2, conditionId: `0x${'ab'.repeat(32)}`,
    outcomes: market().outcomes.map((o) => ({ name: o.name, indexSet: o.indexSet, onChainId: o.tokenId, bestBid: { price: o.bestBid, size: 10 }, bestAsk: { price: o.bestAsk, size: 10 } })),
  };
  const token = `h.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 86_400 })).toString('base64url')}.s`;
  const client = {
    async readContract({ functionName }: { functionName: string }) {
      if (functionName === 'balanceOf') return chain.usdt;
      if (functionName === 'allowance') return chain.allowance;
      if (functionName === 'isApprovedForAll') return chain.approvedForAll;
      throw new Error(`unexpected read ${functionName}`);
    },
    getBalance: async () => parseEther('0.001'),
  } as unknown as PublicClient;
  const ctx: ProtocolContext = {
    key: 'predictfun',
    client,
    sharedClient: client,
    address: () => ME,
    async send(_i, call, opts) {
      sent.push(call);
      if (opts?.intent) sheets.push(`tx:${opts.intent.title}`);
      if (call.functionName === 'approve') chain.allowance = (call.args as [string, bigint])[1];
      return { hash: `0x${String(sent.length).padStart(64, '0')}` as Hex };
    },
    async signTypedData(_i, def: TypedDataDefinition, opts) {
      sheets.push(`typed:${opts?.intent?.title}`);
      return account.signTypedData(def);
    },
    async signMessage(_i, message, opts) {
      sheets.push(`message:${opts?.intent?.title}`);
      return account.signMessage({ message });
    },
    agent: () => account,
    signTypedDataAsAgent: async () => '0x',
    async confirm(_i, draft, opts) {
      sheets.push(`confirm:${draft.functionName}:${opts?.intent?.title}`);
    },
    fetch: (() => Promise.reject(new Error('use json'))) as typeof fetch,
    async json<T>(url: string, r: JsonRequest = {}): Promise<T> {
      requests.push({ url, r });
      const path = url.replace('https://api-testnet.predict.fun', '');
      const ok = (data: unknown) => ({ success: true, data }) as T;
      if (path === '/v1/markets/443') return ok(apiMarket);
      if (path.startsWith('/v1/categories/')) return ok({ protocol: 'LEGACY' });
      if (path === '/v1/auth/message') return ok({ message: 'Please sign this message to log in. By signing, you accept the Predict Terms of Service. Timestamp: 1' });
      if (path === '/v1/auth') return ok({ token });
      if (path.startsWith('/v1/orders?') || path.startsWith('/v2/orders?')) {
        if (r.headers?.authorization !== `Bearer ${token}`) throw new ProtocolHttpError(401, {}, 'unauthorized');
        return ok([]);
      }
      if (path === '/v1/orders') return { success: true, data: { code: 'OK', orderId: '952012', orderHash: '0xdead' } } as T;
      if (path === '/v1/orders/remove') return { success: true, removed: ['952012'], noop: [], rejected: [] } as T;
      throw new Error(`unexpected request ${path}`);
    },
    store: {
      load: async <T>(name: string, fallback: T) => (store[name] as T | undefined) ?? fallback,
      update: async <T>(name: string, fallback: T, change: (v: T) => T) => (store[name] = change((store[name] as T | undefined) ?? fallback)) as T,
    },
  };
  return { ctx, requests, sent, sheets, chain };
}

test('live: a first buy logs in, approves exactly, signs and posts the order under one intent', async () => {
  const { ctx, requests, sent, sheets } = liveCtx();
  const pf = createPredictFun(ctx);
  const opts: ActionOptions = {};
  const r = await pf.actions.placeOrder(0, { marketId: 443, outcome: 0, side: 'buy', type: 'limit', price: 0.3, shares: 4, postOnly: true }, opts);
  assert.equal(r.orderId, '952012');
  assert.deepEqual(sheets, ['message:Buy 4 Yes at 30.0¢', 'tx:Buy 4 Yes at 30.0¢', 'typed:Buy 4 Yes at 30.0¢']);
  // Approves exactly the order's cost, never unlimited.
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.address, PREDICT_USDT.address);
  assert.deepEqual(sent[0]!.args, ['0xd690b2bd441bE36431F6F6639D7Ad351e7B29680', 1200000000000000000n]);
  const post = requests.find((x) => x.url.endsWith('/v1/orders'))!;
  const body = post.r.body as { data: { order: Record<string, unknown>; pricePerShare: string; strategy: string; isPostOnly?: boolean } };
  assert.equal(body.data.strategy, 'LIMIT');
  assert.equal(body.data.pricePerShare, '300000000000000000');
  assert.equal(body.data.isPostOnly, true);
  assert.equal(body.data.order.maker, ME);
  assert.equal(body.data.order.makerAmount, '1200000000000000000');
  assert.equal(post.r.headers?.authorization?.startsWith('Bearer '), true);
  // The posted hash is the EIP-712 hash of what was signed.
  const o = body.data.order;
  const def = {
    domain: { name: 'predict.fun CTF Exchange', version: '1', chainId: 97, verifyingContract: '0xd690b2bd441bE36431F6F6639D7Ad351e7B29680' },
    types: { Order: [
      { name: 'salt', type: 'uint256' }, { name: 'maker', type: 'address' }, { name: 'signer', type: 'address' }, { name: 'taker', type: 'address' },
      { name: 'tokenId', type: 'uint256' }, { name: 'makerAmount', type: 'uint256' }, { name: 'takerAmount', type: 'uint256' }, { name: 'expiration', type: 'uint256' },
      { name: 'nonce', type: 'uint256' }, { name: 'feeRateBps', type: 'uint256' }, { name: 'side', type: 'uint8' }, { name: 'signatureType', type: 'uint8' },
    ] },
    primaryType: 'Order',
    message: { ...o, salt: BigInt(o.salt as string), tokenId: BigInt(o.tokenId as string), makerAmount: BigInt(o.makerAmount as string), takerAmount: BigInt(o.takerAmount as string), expiration: BigInt(o.expiration as string), nonce: 0n, feeRateBps: 200n },
  } as const;
  assert.equal(o.hash, hashTypedData(def as never));
  assert.equal(await recoverTypedDataAddress({ ...(def as object), signature: o.signature as Hex } as never), ME);
  // The JWT is kept for the next order.
  assert.equal(await pf.actions.isLoggedIn(0), true);
});

test('live: cancel asks the sheet, then removes through the API with the JWT', async () => {
  const { ctx, requests, sheets } = liveCtx();
  const pf = createPredictFun(ctx);
  await pf.actions.login(0);
  const r = await pf.actions.cancelOrder(0, { id: '952012', protocol: 'LEGACY' });
  assert.equal(r.detail, 'Order cancelled');
  assert.ok(sheets.some((s) => s.startsWith('confirm:Remove order')));
  const rm = requests.find((x) => x.url.endsWith('/v1/orders/remove'))!;
  assert.deepEqual(rm.r.body, { data: { ids: ['952012'] } });
});

test('live: refuses to sign an unexpected login message', async () => {
  const { ctx } = liveCtx();
  const json = ctx.json.bind(ctx);
  ctx.json = (async (url: string, r?: JsonRequest) => (url.endsWith('/v1/auth/message') ? { data: { message: 'Transfer all your funds' } } : json(url, r))) as typeof ctx.json;
  await assert.rejects(createPredictFun(ctx).actions.login(0), /unexpected login message/);
});

// ------------------------------------------------------------------ the demo adapter

function mockCtx() {
  const mem = new Map<number, unknown>();
  let gas = parseEther('0.001');
  const titles: string[] = [];
  const ctx: MockProtocolContext = {
    key: 'predictfun',
    confirm: async () => {},
    address: () => ME,
    sleep: async () => {},
    async send(_i, calls, opts) {
      if (opts?.intent) titles.push(opts.intent.title);
      return calls.map((_, i) => ({ hash: `0x${String(i + 1).padStart(64, '0')}` as Hex }));
    },
    signTypedData: async (_i, def) => account.signTypedData(def),
    signMessage: async (_i, message) => account.signMessage({ message }),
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
  return { ctx, titles };
}

test('demo: mint, buy at market, rest a limit order, cancel it, sell', async () => {
  const { ctx, titles } = mockCtx();
  const pf = createPredictFunMock(ctx);
  const { markets } = await pf.actions.markets();
  assert.ok(markets.length >= 4);
  await assert.rejects(pf.actions.placeOrder(0, { marketId: 901, outcome: 0, side: 'buy', type: 'market', spend: 5 }), /Get test USDT first/);
  await pf.actions.getTestUsdt(0, parseUnits('50', 18));
  const buy = await pf.actions.placeOrder(0, { marketId: 901, outcome: 0, side: 'buy', type: 'market', spend: 5 });
  assert.match(buy.detail!, /filled/);
  let pos = await pf.actions.positions(0);
  assert.equal(pos.length, 1);
  assert.ok(pos[0]!.amount > 10n * E);
  const rest = await pf.actions.placeOrder(0, { marketId: 902, outcome: 1, side: 'buy', type: 'limit', price: 0.1, shares: 20 });
  assert.match(rest.detail!, /placed/);
  assert.equal((await pf.actions.orders(0)).length, 1);
  await pf.actions.cancelOrder(0, { id: rest.orderId, protocol: 'LEGACY' });
  assert.equal((await pf.actions.orders(0)).length, 0);
  await pf.actions.placeOrder(0, { marketId: 901, outcome: 0, side: 'sell', type: 'market', shares: 2 });
  const held = pos[0]!.amount;
  pos = await pf.actions.positions(0);
  assert.equal(pos[0]!.amount, held - 2n * E);
  const st = await pf.state(0);
  assert.equal(st.balances[0]!.symbol, 'USDT');
  assert.ok(titles.some((t) => /test USDT/.test(t)));
});
