// The routing rule end to end (routing.ts, live/index.ts, live/transport.ts): the live core over a recording fetch per
// route class and a fake chain and backend. Every request that names one of the user's accounts must be on the account
// route (through Nym outside Fast), the user's own RPC (it carries their API key) must never carry one outside Fast,
// no request may name two of the user's addresses, and the main account's reads really go on the main route. A switch
// of the network mode applies to the next request, with no reload. No network.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult, keccak256, multicall3Abi, toFunctionSelector, toHex, type Hex } from 'viem';

import type { Address, SnapConfig } from '../src/api.ts';
import { ASSETS } from '../src/chain.ts';
import { createSnap, type LiveSnap } from '../src/index.ts';
import { createKeys, memoryStore } from '../src/keys.ts';
import { createRecords } from '../src/live/records.ts';
import type { NetworkMode, RouteClass } from '../src/routing.ts';
import { BUNDLED_SUB_ACCOUNT } from '../src/sponsor.ts';

const PHRASE = 'test test test test test test test test test test test junk';
const PASS = 'pass1234';
const BACKEND = 'https://api.test';
const OWN = 'https://own.test/KEY';
const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';
const SEL = {
  balanceOf: toFunctionSelector('function balanceOf(address)'),
  getEthBalance: toFunctionSelector('function getEthBalance(address)'),
};
const SPONSOR = '0x00000000000000000000000000000000005b0a50';
const STRANGER = '0x7777777777777777777777777777777777777777';

type Sent = { route: RouteClass | 'unrouted'; url: string; body: string; at: number };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** What one eth_call returns: token balances some, native balance some, everything else zeros (zero handles: no decryption). */
function callResult(data: Hex): Hex {
  const sel = data.slice(0, 10).toLowerCase();
  if (sel === SEL.balanceOf) return encodeAbiParameters([{ type: 'uint256' }], [25n * 10n ** 18n]);
  if (sel === SEL.getEthBalance) return encodeAbiParameters([{ type: 'uint256' }], [0n]);
  return `0x${'00'.repeat(32 * 8)}`;
}

function answerRpc(r: { id: number; method: string; params?: unknown[] }): unknown {
  switch (r.method) {
    case 'eth_chainId':
      return '0x61';
    case 'eth_blockNumber':
      return '0x100000';
    case 'eth_gasPrice':
      return toHex(1_000_000_000n);
    case 'eth_maxPriorityFeePerGas':
      return '0x0';
    case 'eth_feeHistory':
      return { oldestBlock: '0xfffec', baseFeePerGas: Array(21).fill('0x0'), gasUsedRatio: Array(20).fill(0.1), reward: Array(20).fill([toHex(200_000_000n)]) };
    case 'eth_getBalance':
      return '0x0';
    case 'eth_getTransactionCount':
      return '0x0';
    case 'eth_getCode':
      return '0x';
    case 'eth_estimateGas':
      return toHex(200_000n);
    case 'eth_getLogs':
      return [];
    case 'eth_getBlockByNumber':
      return { number: '0x100000', hash: `0x${'ab'.repeat(32)}`, parentHash: `0x${'cd'.repeat(32)}`, timestamp: toHex(Math.floor(Date.now() / 1000)), baseFeePerGas: '0x0', gasLimit: '0x1', gasUsed: '0x0', transactions: [] };
    case 'eth_sendRawTransaction':
      return keccak256((r.params?.[0] as Hex) ?? '0x');
    case 'eth_getTransactionReceipt':
      return null;
    case 'eth_call': {
      const call = r.params![0] as { to?: string; data: Hex };
      if (call.to?.toLowerCase() === MULTICALL3 && call.data.startsWith(toFunctionSelector('function aggregate3((address,bool,bytes)[])'))) {
        const { args } = decodeFunctionData({ abi: multicall3Abi, data: call.data });
        const results = (args[0] as readonly { callData: Hex }[]).map((c) => ({ success: true, returnData: callResult(c.callData) }));
        return encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result: results });
      }
      return callResult(call.data);
    }
    default:
      throw Object.assign(new Error(`the method ${r.method} does not exist`), { code: -32601 });
  }
}

function backend(path: string): Response {
  if (path === '/sponsor/info') {
    return json({
      enabled: true, sponsor: SPONSOR, code: BUNDLED_SUB_ACCOUNT, maxGas: '3000000', maxCalls: 16, feeBps: 0, gasPriceWei: '1000000000',
      feeTokens: [{ symbol: 'USDC', address: ASSETS.USDC.underlying, decimals: 18, perMillionGas: '1000000' }], gasAccountPerMillionGas: '1000000',
    });
  }
  if (path === '/sponsor/quote') {
    return json({ gas: '200000', needsAuthorization: true, authorizationNonce: 0, fees: [{ symbol: 'USDC', token: ASSETS.USDC.underlying, fee: '10000', suggestedMaxFee: '20000' }], gasAccountCost: '1000', suggestedMaxCost: '2000' });
  }
  if (path === '/gas/info') return json({ station: '0x2222222222222222222222222222222222222222', feeBps: 200, minTopUp: '1000000', maxDripWei: '10000000000000000', bnbUsd: 600, maxAdvanceWei: '1000000000000000' });
  if (path === '/gas/account') return json({ balance: '0', debt: '0', history: [] });
  if (path.startsWith('/activity/')) return json({ items: [] });
  return json({ error: 'stopped by the test' }, 400);
}

/** The recording network: one fetch per route class, and the global fetch (unrouted) for anything else. */
function network() {
  const sent: Sent[] = [];
  const handle = async (route: Sent['route'], input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    const body = typeof init?.body === 'string' ? init.body : '';
    sent.push({ route, url, body, at: Date.now() });
    if (url.startsWith(BACKEND)) return backend(new URL(url).pathname);
    if (!body) return json({ error: 'not found' }, 404);
    const parsed = JSON.parse(body) as { id: number; method: string; params?: unknown[] } | { id: number; method: string; params?: unknown[] }[];
    const one = (r: { id: number; method: string; params?: unknown[] }) => {
      try {
        return { jsonrpc: '2.0', id: r.id, result: answerRpc(r) };
      } catch (e) {
        return { jsonrpc: '2.0', id: r.id, error: { code: (e as { code?: number }).code ?? -32000, message: (e as Error).message } };
      }
    };
    return json(Array.isArray(parsed) ? parsed.map(one) : one(parsed));
  };
  const fetches = new Map<RouteClass, typeof fetch>();
  const fetchFor = (route: RouteClass) => {
    let f = fetches.get(route);
    if (!f) fetches.set(route, (f = ((input: string | URL | Request, init?: RequestInit) => handle(route, input, init)) as typeof fetch));
    return f;
  };
  const unrouted = ((input: string | URL | Request, init?: RequestInit) => handle('unrouted', input, init)) as typeof fetch;
  return { sent, fetchFor, unrouted };
}

/** Lowercase hex without 0x: a request "names" an address when its URL or body contains it (calldata included). */
const hexOf = (a: Address) => a.slice(2).toLowerCase();
const names = (s: Sent, a: Address) => `${s.url}\n${s.body}`.toLowerCase().includes(hexOf(a));
const hostOf = (s: Sent) => new URL(s.url).host;

/** Runs a flow, keeping what it sent: errors (the fake answers zeros) and slow flows don't stop the test. */
async function settle(p: () => Promise<unknown>, ms = 6_000): Promise<void> {
  let t: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([p().catch(() => undefined), new Promise((r) => (t = setTimeout(r, ms)))]);
  clearTimeout(t);
}

async function setup(mode: () => NetworkMode) {
  const net = network();
  const store = memoryStore();
  const keys = createKeys(store);
  await keys.restore(PHRASE, PASS);
  const session = keys.session();
  const records = createRecords(store, () => keys.session());
  await records.save('subwallets', [
    { index: 0, label: 'Trading', createdAt: 1 },
    { index: 1, label: 'Savings', createdAt: 2 },
  ]);
  await records.save('receive', [{ index: 0, label: 'Invoice', createdAt: 3 }]);
  const config: SnapConfig = {
    mode: 'live',
    fetchFor: net.fetchFor,
    networkMode: mode,
    rpcUrl: OWN,
    backendUrl: BACKEND,
    storage: store,
    confirm: async () => true,
    accountSpacingMs: { min: 0, max: 0 },
    relayMinCrowd: 1,
  };
  const snap = createSnap(config) as LiveSnap;
  await snap.keys.unlock(PASS);
  const user = {
    main: session.main.address,
    accounts: [session.subWallet(0).address, session.subWallet(1).address, session.receive(0).address],
  };
  return { net, snap, user, session };
}

/** Every flow the test drives, one after another (each one's requests are recorded). */
async function drive(snap: LiveSnap, user: { main: Address; accounts: Address[] }) {
  const [sub0, sub1] = user.accounts as [Address, Address, Address];
  await settle(() => snap.balances.private());
  await settle(() => snap.balances.public());
  await settle(() => snap.balances.public(sub0));
  await settle(() => snap.subWallets.list());
  await settle(() => snap.subWallets.balancesOf(1));
  await settle(() => snap.sponsor.plan(0));
  await settle(() => snap.activity.list({ address: sub0 }));
  await settle(() => snap.activity.list());
  await settle(() => snap.balances.publicView(sub0));
  await settle(() => snap.payments.receiveAddresses());
  await settle(() => snap.subWallets.quoteFund(0, [{ asset: 'USDC', amount: 5_000_000n }]));
  await settle(() => snap.quick.balancesOf(0));
  // A website's account: its reads and sends (to a third party, as a site would).
  await settle(() => snap.dapps!.signer(1).estimate({ to: STRANGER, value: '0x1' }));
  // A sponsored send from account 0: one website transaction with too little BNB for itself goes to the sponsor.
  await settle(() => snap.dapps!.signer(0).sendTransaction({ to: STRANGER, data: '0x12345678', value: '0x0' }));
  await settle(() => snap.protocols.get('pancakeswap').actions.quote(0, { from: 'USDC', to: 'BNB', amountIn: 1_000_000n }));
  void sub1;
}

function check(sent: Sent[], user: { main: Address; accounts: Address[] }, mode: NetworkMode) {
  const own = new URL(OWN).host;
  const all = [user.main, ...user.accounts];
  const naming = (s: Sent) => all.filter((a) => names(s, a));
  // (iii) no request names two of the user's addresses.
  for (const s of sent) {
    const n = naming(s);
    assert.ok(n.length <= 1, `${mode}: one request names ${n.join(' and ')}: ${s.route} ${s.url} ${s.body.slice(0, 300)}`);
  }
  if (mode !== 'fast') {
    for (const s of sent) {
      if (!user.accounts.some((a) => names(s, a))) continue;
      // (i) every request naming an account is on the account route.
      assert.equal(s.route, 'account', `${mode}: names an account on route ${s.route}: ${s.url} ${s.body.slice(0, 300)}`);
      // (ii) the user's own RPC never carries one.
      assert.notEqual(hostOf(s), own, `${mode}: the own RPC carried an account's request: ${s.body.slice(0, 300)}`);
    }
  }
  // Nothing left the core through the global fetch (the Zama SDK's requests are routed in the apps).
  assert.deepEqual(sent.filter((s) => s.route === 'unrouted').map((s) => s.url), [], `${mode}: unrouted requests`);
}

let realFetch: typeof fetch;
before(() => {
  realFetch = globalThis.fetch;
});
after(() => {
  globalThis.fetch = realFetch;
});

describe('Balanced routing, end to end', () => {
  for (const mode of ['balanced', 'maximum', 'fast'] as const) {
    it(`${mode}: the routing rule holds over the wallet's flows`, async () => {
      const { net, snap, user } = await setup(() => mode);
      globalThis.fetch = net.unrouted;
      try {
        await drive(snap, user);
      } finally {
        globalThis.fetch = realFetch;
      }
      const sent = net.sent;
      check(sent, user, mode);
      // The flows really ran: account requests and main requests were both made.
      const [sub0, sub1, receive0] = user.accounts as [Address, Address, Address];
      for (const a of [sub0, sub1, receive0]) assert.ok(sent.some((s) => names(s, a)), `${mode}: nothing named ${a}`);
      assert.ok(sent.some((s) => s.url === `${BACKEND}/sponsor/quote`), `${mode}: the sponsored send reached /sponsor/quote`);
      assert.ok(sent.some((s) => s.url === `${BACKEND}/sponsor/quote` && s.route === 'account'), 'the sponsor quote is on the account route');
      // (iv) the main account's reads go on the main route (direct in Balanced), some through the own RPC.
      assert.ok(sent.some((s) => s.route === 'main' && names(s, user.main)), `${mode}: no main-route request named the main account`);
      assert.ok(sent.some((s) => s.route === 'main' && hostOf(s) === 'own.test'), `${mode}: the own RPC carried main-route requests`);
      if (mode === 'fast') assert.ok(sent.some((s) => hostOf(s) === 'own.test' && user.accounts.some((a) => names(s, a))), 'fast: account reads may use the own RPC');
      // Public HTTP (sponsor terms) goes on the public route.
      assert.ok(sent.filter((s) => s.url === `${BACKEND}/sponsor/info`).every((s) => s.route === 'public'), 'GET /sponsor/info is public');
      snap.keys.lock();
    });
  }

  it('reads the network mode per request: a switch applies at once, with no reload', async () => {
    let mode: NetworkMode = 'balanced';
    const { net, snap, user } = await setup(() => mode);
    const sub0 = user.accounts[0]!;
    const onOwn = () => net.sent.filter((s) => hostOf(s) === 'own.test' && names(s, sub0)).length;
    await settle(() => snap.balances.public(sub0));
    assert.equal(onOwn(), 0, 'balanced: not on the own RPC');
    mode = 'fast';
    await settle(() => snap.balances.public(sub0));
    const fast = onOwn();
    assert.ok(fast > 0, 'fast: the next read reaches the own RPC');
    mode = 'balanced';
    await settle(() => snap.balances.public(sub0));
    assert.equal(onOwn(), fast, 'balanced again: no more account reads on the own RPC');
    snap.keys.lock();
  });
});
