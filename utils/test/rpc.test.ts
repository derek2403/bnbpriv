// RPC routing (rpc.ts, live/transport.ts): event logs to bsc-prebsc-dataseed first, everything else to the user's own
// RPC first when set and the route allows it (never an account's request outside Fast); a refusing provider is skipped
// at once (no retry on it), a revert is not failed over; account requests start spaced; the user's URL is checked,
// shown masked and kept out of error messages. Against a fake fetch, no network.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createPublicClient, type PublicClient } from 'viem';
import { bscTestnet } from 'viem/chains';

import { LOGS_RPC_URLS, maskRpcUrl, normalizeRpcUrl, PREBSC_RPC_URL, PUBLIC_RPC_URLS, rpcOrder, rpcUrlProblem, scrubRpcUrl } from '../src/rpc.ts';
import { createSpacer, rpcTransport } from '../src/live/transport.ts';
import type { NetworkMode, RouteClass } from '../src/routing.ts';

const OWN = 'https://bnb-testnet.g.alchemy.com/v2/SECRETKEY0123456789';
const PUBLICNODE = 'https://bsc-testnet-rpc.publicnode.com';

type Answer = (url: string, body: { method: string; id: number }) => Response | 'hang' | Promise<Response>;

/** A fetch that records which URL each call went to, and answers with `answer` (default: chain id 97 / block 1). */
function fakeNet(answer: Answer = () => new Response()) {
  const calls: { url: string; methods: string[] }[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input).replace(/\/$/, '');
    const parsed = JSON.parse(String(init?.body)) as { method: string; id: number } | { method: string; id: number }[];
    const list = Array.isArray(parsed) ? parsed : [parsed];
    calls.push({ url, methods: list.map((b) => b.method) });
    const results = [];
    for (const b of list) {
      const a = await answer(url, b);
      if (a === 'hang') return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)));
      if (a.status !== 200 || a.headers.get('x-raw')) return a;
      const text = await a.text();
      results.push(text ? { jsonrpc: '2.0', id: b.id, ...JSON.parse(text) } : { jsonrpc: '2.0', id: b.id, result: b.method === 'eth_getLogs' ? [] : '0x61' });
    }
    return new Response(JSON.stringify(Array.isArray(parsed) ? results : results[0]), { headers: { 'content-type': 'application/json' } });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

const client = (fetchFn: typeof fetch, own?: () => string | undefined, extra: Partial<Parameters<typeof rpcTransport>[0]> = {}) =>
  createPublicClient({
    chain: bscTestnet,
    transport: rpcTransport({ route: 'main', mode: () => 'balanced', own: own ?? (() => undefined), fetchFn, timeout: 2_000, ...extra }),
  }) as PublicClient;

const getLogs = (c: PublicClient) => c.getLogs({ address: '0x249949ae20734F570Fa28824D69bCD7C964AeeF3', fromBlock: 1n, toBlock: 2n });

describe('rpcOrder', () => {
  it('sends event logs to bsc-prebsc-dataseed first, and only to nodes that serve them', () => {
    assert.equal(rpcOrder('eth_getLogs')[0], PREBSC_RPC_URL);
    assert.deepEqual(rpcOrder('eth_getLogs'), [...LOGS_RPC_URLS]);
    assert.ok(!rpcOrder('eth_getLogs').some((u) => /testnet-dataseed|bsc-testnet\.bnbchain/.test(u)), 'the nodes that refuse eth_getLogs are left out');
  });
  it('puts publicnode last for everything else', () => {
    const order = rpcOrder('eth_call');
    assert.deepEqual(order, [...PUBLIC_RPC_URLS]);
    assert.equal(order[0], PREBSC_RPC_URL);
    assert.equal(order.at(-1), PUBLICNODE);
  });
  it("tries the user's own RPC first for every call but event logs, where it comes second", () => {
    for (const m of ['eth_call', 'eth_getBalance', 'eth_sendRawTransaction', 'eth_blockNumber']) assert.deepEqual(rpcOrder(m, OWN), [OWN, ...PUBLIC_RPC_URLS]);
    assert.deepEqual(rpcOrder('eth_getLogs', OWN), [PREBSC_RPC_URL, OWN, PUBLICNODE]);
  });
  it('lists a public node set as their own RPC once', () => {
    assert.deepEqual(rpcOrder('eth_call', PUBLICNODE), [PUBLICNODE, ...PUBLIC_RPC_URLS.filter((u) => u !== PUBLICNODE)]);
    assert.equal(new Set(rpcOrder('eth_getLogs', PREBSC_RPC_URL)).size, rpcOrder('eth_getLogs', PREBSC_RPC_URL).length);
  });
});

describe('the RPC transport', () => {
  it('routes by method, with no own RPC', async () => {
    const net = fakeNet();
    const c = client(net.fetch);
    await c.getBlockNumber();
    await getLogs(c);
    assert.deepEqual(
      net.calls.map((x) => [x.url, x.methods[0]]),
      [
        [PREBSC_RPC_URL, 'eth_blockNumber'],
        [PREBSC_RPC_URL, 'eth_getLogs'],
      ],
    );
  });

  it("uses the user's own RPC first, read on every request so a change applies at once", async () => {
    const net = fakeNet();
    let own: string | undefined = OWN;
    const c = client(net.fetch, () => own);
    await c.getBlockNumber();
    await getLogs(c);
    own = undefined;
    await c.getBalance({ address: '0x249949ae20734F570Fa28824D69bCD7C964AeeF3' });
    assert.deepEqual(
      net.calls.map((x) => x.url),
      [OWN, PREBSC_RPC_URL, PREBSC_RPC_URL],
    );
  });

  it('skips a provider that refuses (HTTP 403, limit exceeded) at once, without retrying it', async () => {
    const net = fakeNet((url) => (url === OWN ? new Response('forbidden', { status: 403 }) : url === PREBSC_RPC_URL ? new Response(JSON.stringify({ error: { code: -32005, message: 'limit exceeded' } })) : new Response()));
    const c = client(net.fetch, () => OWN);
    assert.equal(await c.getChainId(), 97);
    assert.deepEqual(
      net.calls.map((x) => x.url),
      [OWN, PREBSC_RPC_URL, PUBLIC_RPC_URLS[1]],
      'one request each, no retries',
    );
  });

  it('moves on from a provider that stalls after its timeout', async () => {
    const net = fakeNet((url) => (url === PREBSC_RPC_URL ? 'hang' : new Response()));
    const c = client(net.fetch, undefined, { timeout: 200 });
    const t0 = Date.now();
    assert.equal(await c.getBlockNumber({ cacheTime: 0 }), 97n);
    assert.ok(Date.now() - t0 < 2_000);
    assert.deepEqual(
      net.calls.map((x) => x.url),
      [PREBSC_RPC_URL, PUBLIC_RPC_URLS[1]],
    );
  });

  it('does not fail a revert over to other nodes', async () => {
    const net = fakeNet(() => new Response(JSON.stringify({ error: { code: 3, message: 'execution reverted', data: '0x' } })));
    const c = client(net.fetch);
    await assert.rejects(c.call({ to: '0x249949ae20734F570Fa28824D69bCD7C964AeeF3', data: '0x12345678' }));
    assert.equal(net.calls.length, 1);
  });

  it('waits for the network before the timeout starts', async () => {
    const net = fakeNet();
    let open!: () => void;
    const ready = new Promise<void>((r) => (open = r));
    const c = client(net.fetch, undefined, { timeout: 100, ready: () => ready });
    const read = c.getBlockNumber();
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(net.calls.length, 0, 'nothing sent before the network is ready');
    open();
    assert.equal(await read, 97n);
  });

  it('batches only when asked (the main account), and keeps event logs out of the balance batch', async () => {
    const net = fakeNet();
    const batched = createPublicClient({ chain: bscTestnet, transport: rpcTransport({ route: 'main', mode: () => 'balanced', own: () => undefined, fetchFn: net.fetch, timeout: 2_000, batch: { batchSize: 40, wait: 10 } }) }) as PublicClient;
    await Promise.all([batched.getBalance({ address: '0x249949ae20734F570Fa28824D69bCD7C964AeeF3' }), batched.getTransactionCount({ address: '0x249949ae20734F570Fa28824D69bCD7C964AeeF3' }), getLogs(batched), getLogs(batched)]);
    assert.deepEqual(net.calls.map((x) => x.methods.sort().join(',')).sort(), ['eth_getBalance,eth_getTransactionCount', 'eth_getLogs,eth_getLogs']);
    const solo = fakeNet();
    const unbatched = client(solo.fetch);
    await Promise.all([unbatched.getBalance({ address: '0x249949ae20734F570Fa28824D69bCD7C964AeeF3' }), unbatched.getTransactionCount({ address: '0x98EA1f0111bAfa06914860B765063bf7007b83DB' })]);
    assert.deepEqual(
      solo.calls.map((x) => x.methods.length),
      [1, 1],
      'one HTTP request per read',
    );
  });

  it("keeps the user's API key out of the error when every provider fails", async () => {
    const net = fakeNet((url) => (url === OWN ? new Response(JSON.stringify({ error: { code: 3, message: 'execution reverted' } })) : new Response('no', { status: 500 })));
    const c = client(net.fetch, () => OWN);
    const error = await c.call({ to: '0x249949ae20734F570Fa28824D69bCD7C964AeeF3', data: '0x12345678' }).catch((e: unknown) => e);
    const text = JSON.stringify(error, Object.getOwnPropertyNames(error)) + String(error) + ((error as Error).stack ?? '');
    assert.ok(!text.includes('SECRETKEY'), text);
  });
});

describe('routes and the own RPC (routing.ts)', () => {
  const routed = (net: ReturnType<typeof fakeNet>, route: RouteClass, mode: () => NetworkMode, extra: Partial<Parameters<typeof rpcTransport>[0]> = {}) =>
    client(net.fetch, () => OWN, { route, mode, ...extra });

  it("never sends an account's request to the user's own RPC in Balanced or Maximum, even when every public node fails", async () => {
    for (const mode of ['balanced', 'maximum'] as const) {
      const net = fakeNet((url) => (url === OWN ? new Response() : new Response('down', { status: 503 })));
      const c = routed(net, 'account', () => mode);
      await assert.rejects(c.getBalance({ address: '0x249949ae20734F570Fa28824D69bCD7C964AeeF3' }));
      assert.ok(net.calls.length > 0);
      assert.ok(!net.calls.some((x) => x.url === OWN), `${mode}: ${net.calls.map((x) => x.url).join(', ')}`);
    }
  });

  it('tries the own RPC first for the main route in every mode, and for the account route only in Fast', async () => {
    for (const mode of ['balanced', 'maximum', 'fast'] as const) {
      const net = fakeNet();
      await routed(net, 'main', () => mode).getBlockNumber({ cacheTime: 0 });
      assert.equal(net.calls[0]!.url, OWN, `main in ${mode}`);
    }
    const fast = fakeNet();
    await routed(fast, 'account', () => 'fast').getBlockNumber({ cacheTime: 0 });
    assert.equal(fast.calls[0]!.url, OWN);
  });

  it('reads the mode per request: a switch applies to the next request', async () => {
    const net = fakeNet();
    let mode: NetworkMode = 'balanced';
    const c = routed(net, 'account', () => mode);
    await c.getBlockNumber({ cacheTime: 0 });
    mode = 'fast';
    await c.getBlockNumber({ cacheTime: 0 });
    mode = 'balanced';
    await c.getBlockNumber({ cacheTime: 0 });
    assert.deepEqual(net.calls.map((x) => x.url), [PREBSC_RPC_URL, OWN, PREBSC_RPC_URL]);
  });

  it('reads the timeout per request (direct 10 s, through Nym 25 s)', async () => {
    const net = fakeNet((url) => (url === PREBSC_RPC_URL ? 'hang' : new Response()));
    let ms = 5_000;
    const c = client(net.fetch, undefined, { route: 'account', timeout: () => ms });
    ms = 150;
    const t0 = Date.now();
    assert.equal(await c.getBlockNumber({ cacheTime: 0 }), 97n);
    assert.ok(Date.now() - t0 < 2_000, 'the timeout read when the request went out, not when the transport was made');
  });

  it('spaces the starts of concurrent account requests by at least the least gap', async () => {
    const slept: number[] = [];
    let clock = 1_000;
    const spacer = createSpacer(
      () => ({ min: 250, max: 900 }),
      async (ms) => void (slept.push(ms), (clock += ms)),
      () => clock,
    );
    const net = fakeNet();
    const starts: number[] = [];
    // The moment each request is let go (the fake clock moves only while the spacer sleeps).
    const watched = { wait: () => spacer.wait().then(() => void starts.push(clock)) };
    const c = client(net.fetch, undefined, { route: 'account', spacer: watched });
    await Promise.all([c.getBlockNumber({ cacheTime: 0 }), c.getChainId(), c.getGasPrice()]);
    assert.equal(starts.length, 3);
    assert.equal(net.calls.length, 3, 'one HTTP request each');
    assert.equal(slept.length, 2, 'the first goes at once, each next one waits');
    for (const ms of slept) assert.ok(ms >= 250 && ms <= 900, `slept ${ms}`);
    for (let i = 1; i < starts.length; i++) assert.ok(starts[i]! - starts[i - 1]! >= 250, `starts ${starts.join(', ')}`);
  });

  it('does not space when the range is off (Fast)', async () => {
    const slept: number[] = [];
    const spacer = createSpacer(() => undefined, async (ms) => void slept.push(ms));
    await Promise.all([spacer.wait(), spacer.wait(), spacer.wait()]);
    assert.deepEqual(slept, []);
  });
});

describe('the own RPC URL', () => {
  it('accepts https URLs only, without credentials or a fragment', () => {
    assert.equal(rpcUrlProblem(OWN), undefined);
    assert.equal(rpcUrlProblem('https://bsc-testnet.nodereal.io/v1/abc'), undefined);
    assert.equal(rpcUrlProblem('  https://bsc-testnet.nodereal.io/v1/abc  '), undefined);
    assert.match(rpcUrlProblem('')!, /Enter/);
    assert.match(rpcUrlProblem('http://bsc-testnet.nodereal.io/v1/abc')!, /https/);
    assert.match(rpcUrlProblem('wss://bsc-testnet.nodereal.io/ws/v1/abc')!, /https/);
    assert.match(rpcUrlProblem('bsc-testnet.nodereal.io/v1/abc')!, /https/);
    assert.match(rpcUrlProblem('https://user:pass@example.com/rpc')!, /user name/);
    assert.match(rpcUrlProblem('https://example.com/rpc#x')!, /#/);
    assert.match(rpcUrlProblem('https://localhost/rpc')!, /host name/);
  });
  it('is normalized and shown masked', () => {
    assert.equal(normalizeRpcUrl(' https://Example.com/ '), 'https://example.com');
    assert.equal(normalizeRpcUrl('https://example.com/v1/abc'), 'https://example.com/v1/abc');
    const masked = maskRpcUrl(OWN);
    assert.ok(masked.startsWith('https://bnb-testnet.g.alchemy.com/'));
    assert.ok(!masked.includes('SECRETKEY'));
    assert.ok(masked.endsWith('6789'));
    assert.equal(maskRpcUrl('https://example.com'), 'https://example.com');
  });
  it('is scrubbed from error messages and their causes', () => {
    const cause = Object.assign(new Error(`HTTP request failed.\nURL: ${OWN}`), { url: OWN, metaMessages: [`URL: ${OWN}`] });
    const error = scrubRpcUrl(Object.assign(new Error(`failed at ${OWN}`, { cause }), { details: `path /v2/SECRETKEY0123456789` }), OWN);
    const all = [error.message, (error as unknown as { details: string }).details, cause.message, cause.url, ...cause.metaMessages].join('\n');
    assert.ok(!all.includes('SECRETKEY'), all);
    assert.match(error.message, /bnb-testnet\.g\.alchemy\.com/);
  });
});
