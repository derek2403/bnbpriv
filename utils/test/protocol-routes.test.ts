// Third-party app servers and the route each request takes (routing.ts, protocols/types.ts AppRoute): data that names
// nobody (markets, books, prices, boards) on the public route, so it loads direct in Balanced even when the Nym exit
// is down; anything naming an account, its login, its signatures, or read because of one, on the account route. The
// adapters run on the real live context (protocols/context.ts) with a fake network that records which fetch, and so
// which route, every request took.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import type { PublicClient } from 'viem';

import { createGate } from '../src/confirm.ts';
import { createKeys, memoryStore } from '../src/keys.ts';
import type { LiveModuleDeps } from '../src/live/deps.ts';
import { ASTER_API, ASTER_BAPI, ASTER_CHAIN_API, ASTER_IP_ECHO, ASTER_SPOT_API, createAster } from '../src/protocols/aster.ts';
import { createProtocolContext } from '../src/protocols/context.ts';
import { createFlap, FLAP_IPFS, FLAP_TESTNET_API, FLAP_UPLOAD } from '../src/protocols/flap.ts';
import { createPancakeSwap } from '../src/protocols/pancakeswap.ts';
import { createPredictFun, PREDICT_API } from '../src/protocols/predictfun.ts';
import { MAIN_ACCOUNT, type ProtocolContext, type ProtocolKey } from '../src/protocols/types.ts';
import { createVenus } from '../src/protocols/venus.ts';
import { VENUS_API } from '../src/protocols/venus-data.ts';

// The standard Hardhat test phrase: public, never use it for real funds.
const PHRASE = 'test test test test test test test test test test test junk';

type Sent = { route: 'public' | 'account' | 'main'; url: URL; method: string; body: string; headers: Headers };

/** Every host a public request went to, across this file's tests (pinned against the Balanced page policy at the end). */
const publicHosts = new Set<string>();

/**
 * The live context for `key` on a fake network. `answer` gives each request's response (JSON, or a Response). Every
 * request is recorded with the route of the fetch it took.
 */
type Fakes = Partial<Record<string, (...a: never[]) => unknown>>;
/** `client`: the chain answers of the shared (public) client, and of the account client unless `solo` is given. */
async function harness(key: ProtocolKey, answer: (url: URL, method: string, body: string) => unknown, client?: Fakes, solo?: Fakes) {
  const keys = createKeys(memoryStore());
  await keys.restore(PHRASE, 'pass1234');
  const sent: Sent[] = [];
  const fetchOn = (route: Sent['route']) =>
    (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const raw = init?.body;
      const body = raw == null ? '' : typeof raw === 'string' || raw instanceof URLSearchParams ? String(raw) : '[binary]';
      const method = (init?.method ?? 'GET').toUpperCase();
      sent.push({ route, url, method, body, headers: new Headers(init?.headers) });
      if (route === 'public') publicHosts.add(url.host);
      assert.equal(init?.credentials, 'omit', 'no cookies to an app server');
      const a = answer(url, method, body);
      return a instanceof Response ? a : new Response(JSON.stringify(a ?? {}), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
  /** Chain calls per client: 'shared' (public route) or 'solo' (account route). */
  const chain: string[] = [];
  const fakeOf = (which: 'shared' | 'solo', fakes?: Fakes) =>
    new Proxy({}, {
      get: (_t, name: string) => {
        if (name === 'chain' || name === 'then') return undefined;
        const f = fakes?.[name];
        return (...a: never[]) => (chain.push(`${which}:${name}`), f ? f(...a) : Promise.reject(new Error(`no chain in this test (${name})`)));
      },
    }) as unknown as PublicClient;
  const mem: Record<string, unknown> = {};
  const main = keys.session().main.address;
  const gate = createGate({ confirm: async () => true, accountOf: async (a) => (a.address === main ? { kind: 'main', address: a.address } : { kind: 'sub-wallet', address: a.address, index: 0 }) });
  const deps = {
    session: () => keys.session(),
    gate,
    publicClient: fakeOf('shared', client),
    soloClient: fakeOf('solo', solo ?? client),
    fetch: fetchOn('main'),
    publicFetch: fetchOn('public'),
    accountFetch: fetchOn('account'),
    records: {
      load: async <T,>(n: string, f: T) => (mem[n] as T | undefined) ?? f,
      update: async <T,>(n: string, f: T, c: (v: T) => T) => {
        mem[n] = c((mem[n] as T | undefined) ?? f);
      },
    },
    write: () => Promise.reject(new Error('no writes in this test')),
  } as unknown as LiveModuleDeps;
  const funding = { planFunding: () => Promise.reject(new Error('unused')), fundAndWait: () => Promise.reject(new Error('unused')) };
  const ctx = createProtocolContext(deps, key, funding);
  // Every address of the user's: the main account, the first accounts, and their trading keys at this app.
  const mine = [main, ...[0, 1, 2, 3].map((i) => keys.session().subWallet(i).address), ...[MAIN_ACCOUNT, 0, 1].map((i) => ctx.agent(i).address)].map((a) => a.toLowerCase().slice(2));
  return { ctx, sent, mine, chain };
}

const AUTH = /^(authorization|cookie|x-api-key|x-mbx-apikey)$/i;

/** No public request carries one of the user's addresses (any case), an auth header, a cookie, or a body it can't show. */
function assertPublicClean(sent: Sent[], mine: string[]) {
  for (const s of sent.filter((x) => x.route === 'public')) {
    const text = `${s.url.href} ${s.body}`.toLowerCase();
    for (const a of mine) assert.ok(!text.includes(a), `public request names one of the user's addresses: ${s.url.pathname}`);
    for (const [h] of s.headers) assert.ok(!AUTH.test(h), `public request carries ${h}: ${s.url.pathname}`);
    assert.notEqual(s.body, '[binary]', `public request with a body that can't be checked: ${s.url.pathname}`);
  }
  assert.equal(sent.filter((x) => x.route === 'main').length, 0, "an app server never gets the main account's route");
}

/** The route of every request, "route METHOD path" (query dropped), in order. */
const routes = (sent: Sent[], origin: string) => sent.map((s) => `${s.route} ${s.method} ${s.url.href.slice(origin.length).split('?')[0]}`);

// ------------------------------------------------------------------ Predict.fun

const apiMarket = (id: number, categorySlug = 'fed-chair') => ({
  id, title: 'Ron Paul', question: 'Will Trump nominate Ron Paul as the next Fed chair?', categorySlug, tradingStatus: 'OPEN', status: 'REGISTERED',
  isNegRisk: true, isYieldBearing: false, feeRateBps: 200, decimalPrecision: 2, conditionId: `0x${'ab'.repeat(32)}`,
  outcomes: [
    { name: 'Yes', indexSet: 1, onChainId: '1', bestBid: { price: 0.55, size: 10 }, bestAsk: { price: 0.63, size: 10 } },
    { name: 'No', indexSet: 2, onChainId: '2', bestBid: { price: 0.37, size: 10 }, bestAsk: { price: 0.45, size: 10 } },
  ],
});
const JWT = `h.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 86_400 })).toString('base64url')}.s`;

function predictAnswer(url: URL) {
  const p = url.pathname;
  const ok = (data: unknown) => ({ success: true, data });
  const m = /^\/v1\/markets\/(\d+)$/.exec(p);
  if (m) return ok(apiMarket(Number(m[1]), Number(m[1]) === 444 ? 'held-category' : 'fed-chair'));
  if (p.startsWith('/v1/categories/')) return ok({ protocol: 'LEGACY' });
  if (p === '/v1/auth/message') return ok({ message: 'Please sign this message to log in. By signing, you accept the Predict Terms of Service. Timestamp: 1' });
  if (p === '/v1/auth') return ok({ token: JWT });
  if (p === '/v1/markets/443/orderbook') return ok({ asks: [[0.63, 100]], bids: [[0.55, 100]] });
  if (p === '/v2/orders/matches') {
    const signer = url.searchParams.get('signerAddress');
    return ok([{ marketId: 444, executedAt: '2026-12-01T00:00:00Z', transactionHash: `0x${'cd'.repeat(32)}`, makers: [], taker: { signer, side: 'BID', amount: '1000000000000000000', price: '500000000000000000', fee: '0', positionId: '1' } }]);
  }
  if (p.endsWith('/timeseries')) return ok({ series: [] });
  if (p === '/v1/account/activity' || p === '/v2/account/activity') return { data: [] };
  if (p.startsWith('/v1/orders') || p.startsWith('/v2/orders')) return { data: [] };
  return ok([]);
}

void describe('Predict.fun routes', () => {
  void it('market data goes on the public route and names nobody', async () => {
    const { ctx, sent, mine } = await harness('predictfun', predictAnswer);
    const pf = createPredictFun(ctx);
    await pf.actions.markets();
    await pf.actions.categories();
    await pf.actions.tags();
    await pf.actions.marketInfo(443);
    await pf.actions.history(443);
    await pf.actions.orderbook(443, 0);
    await pf.actions.quote({ marketId: 443, outcome: 0, side: 'buy', type: 'market', spend: 2 });
    assert.deepEqual([...new Set(sent.map((s) => s.route))], ['public']);
    assert.deepEqual(new Set(routes(sent, PREDICT_API)), new Set([
      'public GET /v1/markets', 'public GET /v1/categories', 'public GET /v1/tags', 'public GET /v1/markets/443', 'public GET /v1/categories/fed-chair',
      'public GET /v1/markets/443/stats', 'public GET /v1/markets/443/last-sale', 'public GET /v1/markets/status-logs', 'public GET /v1/markets/443/bulletin-board-updates',
      'public GET /v1/markets/443/timeseries', 'public GET /v1/markets/443/orderbook',
    ]));
    assertPublicClean(sent, mine);
  });

  void it("the login, the account's positions, fills, activity, profile and PnL, and its markets' names go on the account route", async () => {
    const { ctx, sent, mine } = await harness('predictfun', predictAnswer);
    const pf = createPredictFun(ctx);
    await pf.actions.login(0);
    await pf.actions.positions(0);
    await pf.actions.orders(0);
    const trades = await pf.actions.trades(0);
    assert.equal(trades[0]!.question, 'Will Trump nominate Ron Paul as the next Fed chair?', 'the fill is named');
    await pf.actions.activity(0);
    await pf.actions.profile(0);
    await pf.actions.pnl(0);
    assert.deepEqual([...new Set(sent.map((s) => s.route))], ['account']);
    const paths = routes(sent, PREDICT_API);
    const me = ctx.address(0);
    for (const p of ['account GET /v1/auth/message', 'account POST /v1/auth', `account GET /v1/positions/${me}`, 'account GET /v1/orders', 'account GET /v2/orders', 'account GET /v1/orders/matches', 'account GET /v2/orders/matches', 'account GET /v1/account/activity', 'account GET /v2/account/activity', `account GET /v1/account/${me}`, `account GET /v1/account/${me}/pnl`]) {
      assert.ok(paths.includes(p), `${p} in ${paths.join(', ')}`);
    }
    // The market of a fill is looked up because the account traded in it: never direct.
    assert.ok(paths.includes('account GET /v1/markets/444') && paths.includes('account GET /v1/categories/held-category'));
    // JWT reads carry the token on the account route only.
    assert.ok(sent.some((s) => s.headers.get('authorization') === `Bearer ${JWT}`));
    assertPublicClean(sent, mine);
  });

  void it('an order reads its market and book on the account route, while the ticket preview is public', async () => {
    const { ctx, sent } = await harness('predictfun', predictAnswer);
    const pf = createPredictFun(ctx);
    await pf.actions.quote({ marketId: 443, outcome: 0, side: 'buy', type: 'market', spend: 2 });
    assert.deepEqual(routes(sent, PREDICT_API), ['public GET /v1/markets/443', 'public GET /v1/categories/fed-chair', 'public GET /v1/markets/443/orderbook']);
    sent.length = 0;
    // A fresh adapter (no cache): placeOrder stops at the chain (none here), after its reads.
    await assert.rejects(createPredictFun(ctx).actions.placeOrder(0, { marketId: 443, outcome: 0, side: 'buy', type: 'market', spend: 2 }));
    assert.ok(sent.length >= 2);
    assert.deepEqual([...new Set(sent.map((s) => s.route))], ['account']);
  });
});

// ------------------------------------------------------------------ Aster

const ASTER_SYMBOL = { symbol: 'ETHUSDT', baseAsset: 'ETH', quoteAsset: 'USDT', status: 'TRADING', filters: [{ filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001' }, { filterType: 'PRICE_FILTER', tickSize: '0.10' }, { filterType: 'MIN_NOTIONAL', notional: '5' }] };
function asterAnswer(url: URL) {
  const p = url.pathname;
  if (p.endsWith('/exchangeInfo')) return { symbols: [ASTER_SYMBOL] };
  if (p === '/fapi/v3/premiumIndex') return url.searchParams.has('symbol') ? { symbol: 'ETHUSDT', markPrice: '1500' } : [{ symbol: 'ETHUSDT', markPrice: '1500', indexPrice: '1500', lastFundingRate: '0.0001', nextFundingTime: 0 }];
  if (p === '/api/v3/ticker/24hr') return { lastPrice: '1500', bidPrice: '1499', askPrice: '1501', priceChangePercent: '1' };
  if (p.endsWith('/faucet/info')) return { code: '099050', success: false, data: null };
  if (p === '/fapi/v3/time') return { serverTime: Date.now() };
  if (url.host === 'api.ipify.org') return { ip: '198.51.100.23' };
  if (p === '/fapi/v3/aster/user-withdraw-info') return { balances: { USDT: { currency: 'USDT', chainBalances: { '97': { perpMaxWithdrawAmount: 1000, withdrawFee: 0.11 } } } } };
  return {};
}

void describe('Aster routes', () => {
  void it('perps and spot markets go on the public route; the faucet, signed reads and the IP echo on the account route', async () => {
    const { ctx, sent, mine } = await harness('aster', asterAnswer);
    const aster = createAster(ctx);
    await aster.actions.markets();
    await aster.actions.spotMarkets();
    assert.deepEqual([...new Set(sent.map((s) => s.route))], ['public']);
    assert.deepEqual(new Set(sent.map((s) => `${s.url.host}${s.url.pathname}`)), new Set([
      'fapi.asterdex-testnet.com/fapi/v3/exchangeInfo', 'fapi.asterdex-testnet.com/fapi/v3/premiumIndex', 'sapi.asterdex-testnet.com/api/v3/exchangeInfo', 'sapi.asterdex-testnet.com/api/v3/ticker/24hr',
    ]));
    sent.length = 0;
    // A new account: the faucet's info names it (no trading key yet, so nothing is signed).
    const acct = await aster.actions.account(0);
    assert.equal(acct.agentApproved, false);
    assert.deepEqual(sent.map((s) => `${s.route} ${s.url.pathname}`), ['account /bapi/futures/v1/public/future/faucet/info']);
    // With a trading key: signed reads, Aster's clock (read only to sign), the withdrawal's IP echo (the exit Aster will
    // see) and its signed requests, all on the account route.
    await ctx.store.update<Record<string, unknown>>('agents', {}, (m) => ({ ...m, [ctx.address(0)]: { agent: ctx.agent(0).address, expired: Date.now() + 86_400_000, at: 0 } }));
    sent.length = 0;
    await aster.actions.withdraw(0, 'USDT', '5').catch(() => undefined);
    const paths = sent.map((s) => `${s.route} ${s.url.host}${s.url.pathname}`);
    for (const p of ['account fapi.asterdex-testnet.com/fapi/v3/time', 'account fapi.asterdex-testnet.com/fapi/v3/aster/user-withdraw-info', 'account api.ipify.org/', 'account fapi.asterdex-testnet.com/fapi/v3/approveAgent']) {
      assert.ok(paths.includes(p), `${p} in ${paths.join(', ')}`);
    }
    assert.ok(sent.every((s) => s.route === 'account'), paths.join(', '));
    assertPublicClean(sent, mine);
  });
});

// ------------------------------------------------------------------ Flap

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
function flapAnswer(url: URL) {
  if (url.href.startsWith(FLAP_IPFS)) return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });
  if (url.href === FLAP_UPLOAD) return new Response(JSON.stringify({ errors: [{ message: 'not in this test' }] }), { status: 400 });
  if (url.pathname.endsWith('/orders')) return [];
  return { items: [], nextCursor: null };
}

void describe('Flap routes', () => {
  void it("boards, a token's trades and its picture go on the public route; a launch's image upload on the account route", async () => {
    const token = '0x1111111111111111111111111111111111118888';
    const { ctx, sent, mine } = await harness('flap', flapAnswer, {
      getGasPrice: async () => 1_000_000_000n,
      getBalance: async () => 10n ** 18n,
      simulateContract: async () => ({ result: undefined }),
      getBlockNumber: async () => 1n,
      getLogs: async () => [],
      getContractEvents: async () => [],
    });
    const flap = createFlap(ctx);
    await flap.actions.board();
    await flap.actions.history(token);
    await flap.actions.image('QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG');
    assert.deepEqual([...new Set(sent.map((s) => s.route))], ['public']);
    assert.deepEqual(new Set(sent.map((s) => `${s.route} ${s.url.origin}`)), new Set([`public ${new URL(FLAP_TESTNET_API).origin}`, `public ${new URL(FLAP_IPFS).origin}`]));
    assertPublicClean(sent, mine);
    sent.length = 0;
    await assert.rejects(flap.actions.launch(0, { name: 'Snap', symbol: 'SNAP', kind: 'standard', image: { bytes: PNG, type: 'image/png' } }), /didn't take the image/);
    assert.deepEqual(sent.map((s) => `${s.route} ${s.method} ${s.url.href}`), [`account POST ${FLAP_UPLOAD}`]);
  });
});

// ------------------------------------------------------------------ Venus

void describe('Venus routes', () => {
  void it("governance titles (a list naming nobody) go on the public route", async () => {
    const { ctx, sent, mine } = await harness('venus', () => ({ result: [] }), { readContract: async () => 0n, multicall: async () => [] });
    await createVenus(ctx).actions.proposals(0);
    assert.deepEqual(sent.map((s) => `${s.route} ${s.url.host}${s.url.pathname}`), ['public testnetapi.venus.io/governance/proposals']);
    assertPublicClean(sent, mine);
  });

  void it("a pool's markets (shown before the account's read answers) use the public client only", async () => {
    const { ctx, chain } = await harness('venus', () => ({}), { readContract: async () => 0n, multicall: async () => [] }, {});
    await createVenus(ctx).actions.markets('core').catch(() => undefined);
    assert.ok(chain.length > 0);
    assert.deepEqual([...new Set(chain.map((c) => c.split(':')[0]))], ['shared'], chain.join(', '));
  });
});

// ------------------------------------------------------------------ the context's own check, and every call site

void describe('the live context checks public requests', () => {
  void it('a "public" request that names an account, carries a signature, an auth header or an unreadable body goes on the account route', async () => {
    const { ctx, sent } = await harness('predictfun', () => ({}));
    const me = ctx.address(1);
    await ctx.json('public', `${PREDICT_API}/v1/markets`);
    await ctx.json('public', `${PREDICT_API}/v1/positions/${me.toLowerCase()}`);
    await ctx.json('public', `${PREDICT_API}/v1/search`, { body: { maker: me } });
    await ctx.json('public', `${PREDICT_API}/v1/markets`, { headers: { authorization: 'Bearer x' } });
    await ctx.fetch('public', `${PREDICT_API}/v1/upload`, { method: 'POST', body: new Uint8Array([1]) });
    // The trading key's address counts as the account's.
    await ctx.json('public', `${PREDICT_API}/v1/x?k=${ctx.agent(1).address}`);
    // The main account's, even if the adapter never asked for it.
    const keys = createKeys(memoryStore());
    await keys.restore(PHRASE, 'pass1234');
    await ctx.json('public', `${PREDICT_API}/v1/x?m=${keys.session().main.address}`);
    // A signature names its signer even alone: a `signature` field, or 65 bytes of hex.
    await ctx.json('public', `${PREDICT_API}/v1/x?nonce=1&signature=0xabc`);
    await ctx.json('public', `${PREDICT_API}/v1/x`, { body: { sig: `0x${'ab'.repeat(65)}` } });
    await ctx.json('account', `${PREDICT_API}/v1/markets`);
    assert.deepEqual(sent.map((s) => s.route), ['public', 'account', 'account', 'account', 'account', 'account', 'account', 'account', 'account', 'account']);
  });

  void it('every app server call in the adapters names its route; PancakeSwap calls none', () => {
    for (const file of ['predictfun', 'aster', 'flap', 'venus', 'pancakeswap', 'pancakeswap-data', 'venus-data', 'shared', 'positions', 'pancake-router']) {
      const src = readFileSync(new URL(`../src/protocols/${file}.ts`, import.meta.url), 'utf8');
      const calls = [...src.matchAll(/ctx\.(json|fetch)(?:<[^(]*?>)?\(\s*([^,]+),/g)];
      for (const c of calls) assert.match(c[2]!.trim(), /^('public'|'account'|route)$/, `${file}: ctx.${c[1]} without a route (${c[2]})`);
      assert.doesNotMatch(src, /\bfetch\(\s*[`'"]https?:/, `${file}: a bare fetch to a URL`);
      if (file.startsWith('pancake')) assert.equal(calls.length, 0, 'PancakeSwap has no app server: chain reads only');
    }
    // PancakeSwap builds on the context's clients only.
    assert.equal(typeof createPancakeSwap, 'function');
  });
});

void describe('the Balanced page policy', () => {
  void it('lists every app host a public request goes to, and none that only carries account requests', () => {
    const src = readFileSync(new URL('../../wallet-ui/nym/hosts.ts', import.meta.url), 'utf8');
    const block = /APP_PUBLIC_HOSTS: readonly string\[\] = \[([^\]]*)\]/.exec(src)?.[1] ?? '';
    const listed = new Set([...block.matchAll(/"([^"]+)"/g)].map((m) => m[1]!));
    const host = (u: string) => new URL(u).host;
    assert.deepEqual(listed, new Set([PREDICT_API, ASTER_API, ASTER_SPOT_API, FLAP_TESTNET_API, FLAP_IPFS, VENUS_API].map(host)));
    for (const h of publicHosts) assert.ok(listed.has(h), `${h} carries public requests but the page policy doesn't list it`);
    for (const u of [ASTER_BAPI, ASTER_CHAIN_API, ASTER_IP_ECHO, FLAP_UPLOAD]) assert.ok(!listed.has(host(u)), `${host(u)} only carries account requests: never direct`);
  });
});

/** Satisfies the type checker that the harness's context is a full ProtocolContext. */
export type _Ctx = ProtocolContext;
