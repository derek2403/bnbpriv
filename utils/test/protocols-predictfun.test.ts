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
  LEGACY_SETS,
  MAX_PRICE_IMPACT,
  orderSteps,
  orderTypedData,
  PREDICT_EXCHANGE,
  PREDICT_GATEWAY,
  PREDICT_USDT,
  priceWei,
  resolutionOf,
  retainSignificant,
  sharesWei,
  type PredictMarket,
} from '../src/protocols/predictfun.ts';
import { createPredictFunMock } from '../src/protocols/predictfun.mock.ts';
import { ProtocolHttpError, type AppRoute, type JsonRequest, type MockProtocolContext, type ProtocolContext, type SubWalletCall } from '../src/protocols/types.ts';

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
  const requests: { url: string; r: JsonRequest; route: AppRoute }[] = [];
  const sent: SubWalletCall[] = [];
  const batches: SubWalletCall[][] = [];
  const sheets: string[] = [];
  const store: Record<string, unknown> = {};
  const chain = { usdt: 20n * E, allowance: 0n, approvedForAll: false, nonce: 0n, code: undefined as Hex | undefined };
  const apiMarket = {
    id: 443, title: 'Ron Paul', question: 'Will Trump nominate Ron Paul as the next Fed chair?', categorySlug: 'fed-chair', tradingStatus: 'OPEN', status: 'REGISTERED',
    isNegRisk: true, isYieldBearing: false, feeRateBps: 200, decimalPrecision: 2, conditionId: `0x${'ab'.repeat(32)}`,
    outcomes: market().outcomes.map((o) => ({ name: o.name, indexSet: o.indexSet, onChainId: o.tokenId, bestBid: { price: o.bestBid, size: 10 }, bestAsk: { price: o.bestAsk, size: 10 } })),
  };
  const token = `h.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 86_400 })).toString('base64url')}.s`;
  const routes: { lagging: number; extra: Record<string, (r: JsonRequest) => unknown> } = { lagging: 0, extra: {} };
  const client = {
    async readContract({ functionName }: { functionName: string }) {
      if (functionName === 'balanceOf') return chain.usdt;
      if (functionName === 'allowance') return chain.allowance;
      if (functionName === 'isApprovedForAll') return chain.approvedForAll;
      if (functionName === 'nonces') return chain.nonce;
      if (functionName === 'getFeeBips') return 0n;
      throw new Error(`unexpected read ${functionName}`);
    },
    getBalance: async () => parseEther('0.001'),
    getCode: async () => chain.code,
  } as unknown as PublicClient;
  const ctx: ProtocolContext = {
    key: 'predictfun',
    client,
    sharedClient: client,
    address: () => ME,
    async send(_i, call, opts) {
      sent.push(call);
      if (opts?.intent && !opts.intent.preConfirmed) sheets.push(`tx:${opts.intent.title}`);
      if (call.functionName === 'approve') chain.allowance = (call.args as [string, bigint])[1];
      return { hash: `0x${String(sent.length).padStart(64, '0')}` as Hex };
    },
    // One transaction: one sheet (unless pre-confirmed) for all its calls.
    async sendCalls(i, calls, opts) {
      batches.push(calls);
      let hash: Hex = '0x';
      for (const [k, call] of calls.entries()) hash = (await ctx.send(i, call, k === 0 || !opts?.intent ? opts : { ...opts, intent: { ...opts.intent, preConfirmed: true } })).hash;
      return { hash, hashes: [hash] };
    },
    gasless: () => true,
    feeReserve: async () => 0n,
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
    ensureFunds: () => Promise.reject(new Error('no funding in this test')),
    planFunding: () => Promise.reject(new Error('no funding in this test')),
    async confirm(_i, draft, opts) {
      sheets.push(`confirm:${draft.functionName}:${opts?.intent?.title}`);
    },
    fetch: () => Promise.reject(new Error('use json')),
    async json<T>(route: AppRoute, url: string, r: JsonRequest = {}): Promise<T> {
      requests.push({ url, r, route });
      const path = url.replace('https://api-testnet.predict.fun', '');
      const ok = (data: unknown) => ({ success: true, data }) as T;
      const extra = routes.extra[path.split('?')[0]!];
      if (extra) return extra(r) as T;
      if (path === '/v1/markets/443') return ok(apiMarket);
      if (path.startsWith('/v1/categories/')) return ok({ protocol: 'LEGACY' });
      if (path === '/v1/auth/message') return ok({ message: 'Please sign this message to log in. By signing, you accept the Predict Terms of Service. Timestamp: 1' });
      if (path === '/v1/auth') return ok({ token });
      if (path.startsWith('/v1/orders?') || path.startsWith('/v2/orders?')) {
        if (r.headers?.authorization !== `Bearer ${token}`) throw new ProtocolHttpError(401, {}, 'unauthorized');
        return ok([]);
      }
      if (path === '/v1/orders') {
        if (routes.lagging > 0) {
          routes.lagging--;
          throw new ProtocolHttpError(400, { error: 'create_order_insufficient_collateral_allowance', message: 'allowance' }, 'allowance');
        }
        return { success: true, data: { code: 'OK', orderId: '952012', orderHash: '0xdead' } } as T;
      }

      if (path === '/v1/orders/remove') return { success: true, removed: ['952012'], noop: [], rejected: [] } as T;
      throw new Error(`unexpected request ${path}`);
    },
    store: {
      load: async <T>(name: string, fallback: T) => (store[name] as T | undefined) ?? fallback,
      update: async <T>(name: string, fallback: T, change: (v: T) => T) => (store[name] = change((store[name] as T | undefined) ?? fallback)) as T,
    },
  };
  return { ctx, requests, sent, batches, sheets, chain, routes, apiMarket };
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
  // Every request of the order (its market read, the login, the post) went on the account route.
  assert.ok(requests.length >= 4);
  assert.deepEqual([...new Set(requests.map((x) => x.route))], ['account']);
  // The ticket's preview of the same order names nobody: the public route.
  requests.length = 0;
  await createPredictFun(ctx).actions.quote({ marketId: 443, outcome: 0, side: 'buy', type: 'limit', price: 0.3, shares: 4 });
  assert.deepEqual(requests.map((x) => `${x.route} ${x.url.replace('https://api-testnet.predict.fun', '')}`), ['public /v1/markets/443', 'public /v1/categories/fed-chair']);
});

test('live: a new-protocol order from an account with SNAP!\'s account code is refused before anything is signed', async () => {
  // Predict's new Exchange checks a maker with code through ERC-1271 only (SnapSubAccount has none), so it would never fill.
  const { ctx, sent, sheets, chain, routes } = liveCtx();
  routes.extra['/v1/categories/fed-chair'] = () => ({ success: true, data: { protocol: 'PREDICT' } });
  chain.code = `0xef0100${'f1004f8d9884a8208b11ae06ad32a9685581449d'}`;
  const pf = createPredictFun(ctx);
  const order = { marketId: 443, outcome: 0, side: 'buy', type: 'limit', price: 0.3, shares: 4, postOnly: true } as const;
  await assert.rejects(pf.actions.placeOrder(0, order), /can't check signatures from an account that runs SNAP!'s account code/);
  assert.deepEqual(sheets, []);
  assert.equal(sent.length, 0);
  // No code yet, but the approval it needs would give it the code: refused before that transaction.
  chain.code = undefined;
  await assert.rejects(pf.actions.placeOrder(0, order), /account code/);
  assert.equal(sent.length, 0, 'no approval sent');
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
  ctx.json = (async (route: AppRoute, url: string, r?: JsonRequest) => (url.endsWith('/v1/auth/message') ? { data: { message: 'Transfer all your funds' } } : json(route, url, r))) as typeof ctx.json;
  await assert.rejects(createPredictFun(ctx).actions.login(0), /unexpected login message/);
});

test('a market order that would move the price too far is refused', () => {
  const m = market();
  // A thin book: 1 share at 0.63, then a wall at 0.90.
  const book = bookFor({ asks: [[0.63, 1], [0.9, 1000]], bids: [[0.55, 1], [0.2, 1000]] }, 0);
  assert.throws(() => computeQuote(m, { marketId: 443, outcome: 0, side: 'buy', type: 'market', spend: 20 }, book, exchangeOf(m)), /move the price/);
  assert.throws(() => computeQuote(m, { marketId: 443, outcome: 0, side: 'sell', type: 'market', shares: 10 }, book, exchangeOf(m)), /move the price/);
  const ok = computeQuote(m, { marketId: 443, outcome: 0, side: 'buy', type: 'market', spend: 1.2, slippageBps: 100 }, bookFor({ asks: [[0.63, 100]], bids: [] }, 0), exchangeOf(m));
  assert.ok(ok.priceImpact < MAX_PRICE_IMPACT);
});

test('resolution status reads as plain words', () => {
  const open = market();
  assert.match(resolutionOf(open, [{ status: 'REGISTERED', timestamp: '2026-01-01T00:00:00Z' }]).summary, /^Open/);
  const proposed = market({ status: 'PRICE_PROPOSED' });
  const r = resolutionOf(proposed, [{ status: 'REGISTERED', timestamp: 'a' }, { status: 'PRICE_PROPOSED', timestamp: 'b', proposedOutcomeLabel: 'Yes' }]);
  assert.equal(r.steps[1]!.label, 'Result proposed: Yes');
  assert.match(r.summary, /Result proposed \(Yes\)/);
  const won = market({ status: 'RESOLVED', winner: 2, payouts: { 1: 0, 2: 1 } });
  assert.equal(resolutionOf(won, []).summary, 'Resolved: No won');
  assert.equal(resolutionOf(won, []).redeemable, true);
  const fifty = market({ status: 'RESOLVED', payouts: { 1: 0.5, 2: 0.5 } });
  assert.match(resolutionOf(fifty, []).summary, /50-50/);
});

test('live: Predict lags a fresh approval: the same signed order is sent again', async () => {
  const { ctx, requests, routes } = liveCtx();
  routes.lagging = 1;
  const r = await createPredictFun(ctx).actions.placeOrder(0, { marketId: 443, outcome: 0, side: 'buy', type: 'limit', price: 0.3, shares: 4, postOnly: true });
  assert.equal(r.orderId, '952012');
  const posts = requests.filter((x) => x.url.endsWith('/v1/orders'));
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[0]!.r.body, posts[1]!.r.body);
});

test('live: a legacy order signs the nonce the exchange holds for the sub-wallet', async () => {
  const { ctx, requests, chain } = liveCtx();
  chain.nonce = 1n;
  await createPredictFun(ctx).actions.placeOrder(0, { marketId: 443, outcome: 0, side: 'buy', type: 'limit', price: 0.3, shares: 4, postOnly: true });
  const body = requests.find((x) => x.url.endsWith('/v1/orders'))!.r.body as { data: { order: { nonce: string } } };
  assert.equal(body.data.order.nonce, '1');
});

test('live: split and merge on a neg-risk legacy market go through its adapter, one sheet and one transaction each', async () => {
  const { ctx, sent, sheets, batches } = liveCtx();
  const pf = createPredictFun(ctx);
  const split = await pf.actions.split(0, { marketId: 443, amount: 2n * E });
  assert.match(split.detail!, /Split 2 test USDT into 2 Yes and 2 No/);
  // Exactly the amount, to the adapter (it takes the test USDT), then splitPosition(conditionId, amount).
  assert.deepEqual(sent.map((c) => c.functionName), ['approve', 'splitPosition']);
  assert.deepEqual(sent[0]!.args, [LEGACY_SETS.negRisk.adapter, 2n * E]);
  assert.equal(sent[1]!.address, LEGACY_SETS.negRisk.adapter);
  assert.deepEqual(sent[1]!.args, [`0x${'ab'.repeat(32)}`, 2n * E]);
  sent.length = 0;
  await pf.actions.merge(0, { marketId: 443, amount: E });
  assert.deepEqual(sent.map((c) => c.functionName), ['setApprovalForAll', 'mergePositions']);
  assert.deepEqual(sent[0]!.args, [LEGACY_SETS.negRisk.adapter, true]);
  assert.deepEqual(sheets, ['tx:Split 2 test USDT into Yes and No', 'tx:Merge 1 Yes + No into test USDT']);
  assert.deepEqual(batches.map((x) => x.map((c) => c.functionName)), [['approve', 'splitPosition'], ['setApprovalForAll', 'mergePositions']], 'each action is one transaction');
  await assert.rejects(pf.actions.merge(0, { marketId: 443, amount: 50n * E }), /merge at most 20/);
});

test('live: a legacy convert picks the questions by their index, in one transaction', async () => {
  const { ctx, sent, routes, apiMarket, chain } = liveCtx();
  const m = (id: number, q: number, title: string) => ({ ...apiMarket, id, title, question: title, questionIndex: q, outcomes: apiMarket.outcomes.map((o, i) => ({ ...o, onChainId: String(id * 10 + i) })) });
  routes.extra['/v1/categories/fed'] = () => ({ success: true, data: { id: 7, slug: 'fed', title: 'Fed chair', protocol: 'LEGACY', isNegRisk: true, isYieldBearing: false, negRiskOnChainId: `0x${'cd'.repeat(32)}`, status: 'OPEN', markets: [m(1, 0, 'A'), m(2, 2, 'B'), m(3, 1, 'C')] } });
  chain.approvedForAll = true;
  const r = await createPredictFun(ctx).actions.convert(0, { categorySlug: 'fed', marketIds: [1, 2], amount: E });
  assert.match(r.detail!, /Converted 1 No of "A", "B"/);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.functionName, 'convertPositions');
  // Questions 0 and 2: 0b101.
  assert.deepEqual(sent[0]!.args, [`0x${'cd'.repeat(32)}`, 5n, E]);
  await assert.rejects(createPredictFun(ctx).actions.convert(0, { categorySlug: 'fed', marketIds: [9], amount: E }), /Pick markets/);
});

test('live: a new-protocol merge asks first, then authorizes and sends at once through the Gateway', async () => {
  const { ctx, sent, sheets, requests, routes, apiMarket } = liveCtx();
  const predict = { ...apiMarket, id: 555, categorySlug: 'p', isNegRisk: false, conditionId: '0x00000102674a4b5c7d0d89916fa6dbbf55f2338b86a414f4030000000000ab', outcomes: apiMarket.outcomes.map((o, i) => ({ ...o, positionId: String(1000 + i) })) };
  routes.extra['/v1/markets/555'] = () => ({ success: true, data: predict });
  routes.extra['/v1/categories/p'] = () => ({ success: true, data: { protocol: 'PREDICT' } });
  routes.extra['/v1/gateway/authorize'] = () => ({ validFrom: '100', refBlock: '200', nonce: '3', signature: '0x1234' });
  const pf = createPredictFun(ctx);
  await pf.actions.login(0);
  sheets.length = 0;
  await pf.actions.merge(0, { marketId: 555, amount: E });
  assert.deepEqual(sheets, ['confirm:merge:Merge 1 Yes + No into test USDT']);
  const auth = requests.find((x) => x.url.endsWith('/v1/gateway/authorize'))!;
  assert.deepEqual(auth.r.body, { operation: 'MERGE', id: BigInt(predict.conditionId).toString(), amount: E.toString() });
  assert.equal(sent[0]!.address, PREDICT_GATEWAY);
  assert.deepEqual(sent[0]!.args, [BigInt(predict.conditionId), E, { validFrom: 100n, refBlock: 200n, nonce: 3n, signature: '0x1234' }]);
});

test('live: an on-chain cancel sends the stored signed order to its own exchange', async () => {
  const { ctx, sent } = liveCtx();
  const pf = createPredictFun(ctx);
  await pf.actions.placeOrder(0, { marketId: 443, outcome: 0, side: 'buy', type: 'limit', price: 0.3, shares: 4, postOnly: true });
  assert.deepEqual(await pf.actions.signedOrders(0), ['0xdead']);
  sent.length = 0;
  await pf.actions.cancelOnChain(0, ['0xdead']);
  assert.equal(sent[0]!.functionName, 'cancelOrders');
  assert.equal(sent[0]!.address, '0xd690b2bd441bE36431F6F6639D7Ad351e7B29680');
  const [orders] = sent[0]!.args as [{ maker: string; makerAmount: bigint; signature: string }[]];
  assert.equal(orders[0]!.maker, ME);
  assert.equal(orders[0]!.makerAmount, 1200000000000000000n);
  assert.ok(orders[0]!.signature.length > 100);
  await assert.rejects(pf.actions.cancelOnChain(0, ['0xbeef']), /didn't keep the signature/);
});

test('live: search falls back to filtering the most traded markets when Predict\'s search is down', async () => {
  const { ctx, requests, routes, apiMarket } = liveCtx();
  routes.extra['/v1/search'] = () => {
    throw new ProtocolHttpError(500, { error: 'internal_server_error', message: 'Search service unavailable' }, 'Search service unavailable');
  };
  routes.extra['/v1/markets'] = () => ({ success: true, data: [apiMarket, { ...apiMarket, id: 1, question: 'Will BNB flip ETH?', title: 'BNB' }], cursor: null });
  const r = await createPredictFun(ctx).actions.markets({ search: 'ron paul' });
  assert.equal(r.searchFallback, true);
  assert.deepEqual(r.markets.map((m) => m.id), [443]);
  assert.ok(requests.some((x) => x.url.includes('/v1/search?query=ron+paul')));
});

test('live: trades keep only the sub-wallet\'s own side of each fill', async () => {
  const { ctx, routes } = liveCtx();
  const side = (signer: string, quoteType: 'Bid' | 'Ask', fee: 'SHARES' | 'COLLATERAL') => ({ quoteType, amount: '2000000000000000000', price: '550000000000000000', signer, outcome: { name: 'Yes', indexSet: 1 }, fee: { amount: '10000000000000000', type: fee } });
  routes.extra['/v1/orders/matches'] = () => ({ success: true, data: [{ market: { id: 443, question: 'Q' }, taker: side(ME, 'Ask', 'COLLATERAL'), makers: [side('0x0000000000000000000000000000000000000001', 'Bid', 'SHARES')], amountFilled: '2000000000000000000', priceExecuted: '550000000000000000', executedAt: '2026-12-22T13:44:17.000Z', transactionHash: '0xabc' }] });
  routes.extra['/v2/orders/matches'] = () => ({ success: true, data: [] });
  const t = await createPredictFun(ctx).actions.trades(0);
  assert.deepEqual(t.map((x) => [x.side, x.role, x.shares, x.price, x.fee.in]), [['sell', 'taker', 2, 0.55, 'USDT']]);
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
    async sendCalls(i, calls, opts) {
      const r = await ctx.send(i, calls, opts);
      return { hash: r.at(-1)!.hash, hashes: [...new Set(r.map((x) => x.hash))] };
    },
    gasless: () => true,
    feeReserve: async () => 0n,
    signTypedData: async (_i, def) => account.signTypedData(def),
    signMessage: async (_i, message) => account.signMessage({ message }),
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

test('demo: split, merge, convert in the neg-risk category, then redeem and the self-exclusion switch', async () => {
  const { ctx, titles } = mockCtx();
  const pf = createPredictFunMock(ctx);
  await pf.actions.getTestUsdt(0, parseUnits('20', 18));
  await pf.actions.split(0, { marketId: 902, amount: 2n * E });
  await pf.actions.split(0, { marketId: 906, amount: 2n * E });
  await pf.actions.merge(0, { marketId: 902, amount: E });
  const cats = await pf.actions.categories();
  const fed = cats.categories.find((c) => c.isNegRisk)!;
  assert.equal(fed.markets.length, 3);
  const r = await pf.actions.convert(0, { categorySlug: fed.slug, marketIds: [902, 906], amount: E });
  assert.match(r.detail!, /Converted 1 No/);
  const held = await pf.actions.positions(0);
  // Yes of "someone else" came from the conversion; 1 test USDT came back too.
  assert.ok(held.some((p) => p.marketId === 907 && p.outcome === 'Yes' && p.amount === E));
  assert.equal((await pf.state(0)).balances[0]!.amount, 20n * E - 4n * E + E + E);
  assert.ok((await pf.actions.activity(0)).some((a) => a.kind === 'CONVERT'));
  await pf.actions.selfExclude(0);
  assert.equal((await pf.actions.selfExclusion(0)).active, true);
  await pf.actions.cancelSelfExclusion(0);
  assert.equal((await pf.actions.selfExclusion(0)).active, false);
  await assert.rejects(pf.actions.redeemAll(0), /Nothing to redeem/);
  assert.ok(titles.some((t) => /^Convert/.test(t)));
  const info = await pf.actions.marketInfo(902);
  assert.match(info.resolution.summary, /^Open/);
  assert.equal((await pf.actions.history(902, '30d')).points.length, 30);
});

test('markets() carries each category\'s title, end and tags, from one read per category', async () => {
  const asked: string[] = [];
  const api = (id: number) => ({ ...market({ id, categorySlug: 'fed' }), outcomes: [{ name: 'Yes', indexSet: 1, onChainId: '1', bestAsk: { price: 0.4, size: 1 } }], stats: { volumeTotalUsd: 50, volume24hUsd: 5 } });
  const ctx = {
    json: async (route: AppRoute, url: string) => {
      assert.equal(route, 'public');
      const path = new URL(url).pathname;
      asked.push(path);
      if (path === '/v1/markets') return { success: true, data: [api(1), api(2)] };
      return { success: true, data: { slug: 'fed', title: 'Fed chair', protocol: 'PREDICT', endsAt: '2027-01-02T00:00:00.000Z', marketVariant: 'DEFAULT', tags: [{ id: 1, name: 'Politics' }] } };
    },
  } as unknown as ProtocolContext;
  const { markets } = await createPredictFun(ctx).actions.markets();
  assert.deepEqual(asked, ['/v1/markets', '/v1/categories/fed']);
  assert.equal(markets[1]!.protocol, 'PREDICT');
  assert.equal(markets[1]!.volumeTotalUsd, 50);
  assert.deepEqual(markets[1]!.category, { title: 'Fed chair', endsAt: '2027-01-02T00:00:00.000Z', variant: 'DEFAULT', tags: [{ id: '1', name: 'Politics', parentId: null }] });
});
