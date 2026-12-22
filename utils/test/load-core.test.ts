// Opening an app fast: the sealed state cache (live/stateCache.ts) and the one-request listing (live/quickList.ts),
// against an in-memory store and a fake chain behind a real viem client, so the test sees every request it sends.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  getAddress,
  multicall3Abi,
  type Hex,
  type PublicClient,
} from 'viem';
import { bscTestnet } from 'viem/chains';

import type { Address, Balance, KeyValueStore } from '../src/api.ts';
import { ASSETS } from '../src/chain.ts';
import { deriveAccount, memoryStore, voucherSecret, type Session } from '../src/keys.ts';
import { createQuickList, matchesApp, MULTICALL3, readBalancesOnce } from '../src/live/quickList.ts';
import { createRecords } from '../src/live/records.ts';
import { createStateCache, decodeValue, encodeValue, keepPrivateBalances, STATE_CACHE_RECORD } from '../src/live/stateCache.ts';
import type { ProtocolState } from '../src/protocols/types.ts';

const PHRASE_A = 'test test test test test test test test test test test junk';
const PHRASE_B = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

const start = (phrase: string): Session => ({
  phrase,
  main: deriveAccount(phrase, 'main'),
  subWallet: (i) => deriveAccount(phrase, 'subWallet', i),
  receive: (i) => deriveAccount(phrase, 'receive', i),
  voucherSecret: (i) => voucherSecret(phrase, i),
});
const SESSIONS = { a: start(PHRASE_A), b: start(PHRASE_B) };

/** A device: one store, the unlocked wallet switchable (null: locked). */
function device(base: KeyValueStore = memoryStore()) {
  let current: Session | null = SESSIONS.a;
  const session = () => {
    if (!current) throw new Error('The wallet is locked');
    return current;
  };
  const records = createRecords(base, session);
  let clock = 1_000_000;
  const now = () => clock;
  return {
    base,
    session,
    records,
    now,
    tick: (ms: number) => (clock += ms),
    use: (w: keyof typeof SESSIONS | null) => (current = w ? SESSIONS[w] : null),
  };
}

/** Every raw value the device stores, joined: to check nothing readable is at rest. */
async function rawDump(base: KeyValueStore, names: string[]) {
  return (await Promise.all(names.map((n) => base.get(n)))).join('\n');
}

const sampleState = (subWallet: number, address: Address): ProtocolState => ({
  subWallet,
  address,
  balances: [
    { symbol: 'USDC', token: getAddress(ASSETS.USDC.underlying), decimals: 6, amount: 12_345_678n, usd: 12.345678 },
    { symbol: 'BNB', decimals: 18, amount: 10n ** 18n + 1n, usd: null },
  ],
  positions: [{ id: 'lp-1', label: 'CAKE-BNB LP', kind: 'swap', rows: [{ label: 'Pool share', value: '0.01%' }], valueUsd: 3.5 }],
  alerts: ['Low on BNB for gas'],
  at: 999,
});

describe('state cache', () => {
  it('round-trips bigints and nested values, and drops undefined', () => {
    const v = { a: 1n, b: [2n, { c: -3n, d: 'x', e: undefined }], f: null, g: { $bigint: 'not a number' } };
    const back = decodeValue(JSON.parse(JSON.stringify(encodeValue(v))));
    assert.deepEqual(back, { a: 1n, b: [2n, { c: -3n, d: 'x' }], f: null, g: { $bigint: 'not a number' } });
  });

  it('keeps the last state per platform and sub-wallet, sealed at rest, readable after a reload', async () => {
    const dev = device();
    const cache = createStateCache(dev, { now: dev.now });
    const sub = SESSIONS.a.subWallet(3).address;
    assert.equal(await cache.getState('pancakeswap', 3), undefined);

    await cache.setState('pancakeswap', sampleState(3, sub));
    const hit = await cache.getState('pancakeswap', 3);
    assert.deepEqual(hit?.value, sampleState(3, sub));
    assert.equal(hit?.savedAt, 1_000_000);
    assert.equal(hit?.ageMs, 0);
    assert.equal(await cache.getState('venus', 3), undefined, 'per platform');
    assert.equal(await cache.getState('pancakeswap', 4), undefined, 'per sub-wallet');

    dev.tick(5_000);
    assert.equal(await cache.age('state', 'pancakeswap:3'), 5_000);
    assert.equal(await cache.getState('pancakeswap', 3, 4_000), undefined, 'older than maxAgeMs');
    assert.ok(await cache.getState('pancakeswap', 3, 6_000));

    // At rest: one sealed record, with nothing readable in it (no address, label, amount or alert text).
    const name = `snap:${STATE_CACHE_RECORD}:${SESSIONS.a.main.address}`;
    const raw = await rawDump(dev.base, [name]);
    assert.match(raw, /"sealed":1/);
    for (const plain of [sub.slice(2).toLowerCase(), sub.slice(2), 'CAKE-BNB', '12345678', 'Low on BNB']) assert.ok(!raw.includes(plain), `${plain} at rest`);

    // A reload (new cache over the same device): peek is empty until warm(), then answers synchronously.
    const reloaded = createStateCache(dev, { now: dev.now });
    assert.equal(reloaded.peekState('pancakeswap', 3), undefined);
    await reloaded.warm();
    assert.deepEqual(reloaded.peekState('pancakeswap', 3)?.value, sampleState(3, sub));
    assert.equal(reloaded.peekState('pancakeswap', 3)?.ageMs, 5_000);
  });

  it('is per wallet, gives nothing while locked and never throws', async () => {
    const dev = device();
    const cache = createStateCache(dev, { now: dev.now });
    await cache.set('panel', 'aster:0', { usdt: 5n });

    dev.use('b');
    assert.equal(await cache.get('panel', 'aster:0'), undefined, "another wallet doesn't see it");
    await cache.set('panel', 'aster:0', { usdt: 7n });
    assert.deepEqual((await cache.get('panel', 'aster:0'))?.value, { usdt: 7n });

    dev.use(null);
    assert.equal(await cache.get('panel', 'aster:0'), undefined);
    assert.equal(cache.peek('panel', 'aster:0'), undefined);
    await cache.set('panel', 'aster:0', { usdt: 9n }); // no throw, no write
    await cache.warm();

    dev.use('a');
    assert.deepEqual((await cache.get('panel', 'aster:0'))?.value, { usdt: 5n });
    // Wallet B's record can't be read as wallet A's (sealed under B's key, bound to B's record name).
    const fresh = createStateCache(dev, { now: dev.now });
    assert.deepEqual((await fresh.get('panel', 'aster:0'))?.value, { usdt: 5n });
  });

  it("never saves a read of one wallet into another's cache (the wallet changed while it ran)", async () => {
    const dev = device();
    const cache = createStateCache(dev, { now: dev.now });
    const owner = cache.owner();
    assert.equal(owner, SESSIONS.a.main.address);
    // The read began under wallet A; wallet B is unlocked by the time it answers.
    dev.use('b');
    await cache.set('state', 'venus:0', { from: 'a' }, owner);
    assert.equal(await cache.get('state', 'venus:0'), undefined, "A's read is not in B's cache");
    await cache.set('state', 'venus:0', { from: 'b' }, cache.owner());
    assert.deepEqual((await cache.get('state', 'venus:0'))?.value, { from: 'b' });
    dev.use('a');
    assert.equal(await cache.get('state', 'venus:0'), undefined, 'and not in A\'s either: it is dropped');
  });

  it('keeps a copy, not the screen\'s object', async () => {
    const dev = device();
    const cache = createStateCache(dev, { now: dev.now });
    const s = sampleState(0, SESSIONS.a.subWallet(0).address);
    await cache.setState('flap', s);
    s.balances[0]!.amount = 0n;
    assert.equal((await cache.getState('flap', 0))?.value.balances[0]?.amount, 12_345_678n);
  });

  it('keeps the newest entries per kind and drops on request', async () => {
    const dev = device();
    const cache = createStateCache(dev, { now: dev.now, maxPerKind: 2 });
    for (const i of [0, 1, 2]) {
      await cache.set('balances', String(i), { i });
      dev.tick(10);
    }
    const reloaded = createStateCache(dev, { now: dev.now, maxPerKind: 2 });
    assert.equal(await reloaded.get('balances', '0'), undefined, 'oldest pruned from the record');
    assert.ok(await reloaded.get('balances', '1'));
    assert.ok(await reloaded.get('balances', '2'));

    await reloaded.drop('balances', '2');
    assert.equal(await reloaded.get('balances', '2'), undefined);
    await reloaded.set('state', 'venus:1', { x: 1 });
    await reloaded.drop('balances');
    assert.equal(await reloaded.get('balances', '1'), undefined);
    assert.ok(await reloaded.get('state', 'venus:1'), 'other kinds stay');
    const again = createStateCache(dev, { now: dev.now });
    assert.equal(await again.get('balances', '1'), undefined, 'dropped from the record too');
    assert.ok(await again.get('state', 'venus:1'));
  });

  it("a set() during the first load isn't lost to it", async () => {
    const dev = device();
    await createStateCache(dev, { now: dev.now }).set('panel', 'k', { v: 1 });
    dev.tick(1);
    const cache = createStateCache(dev, { now: dev.now });
    const loading = cache.warm();
    await cache.set('panel', 'k', { v: 2 });
    await loading;
    assert.deepEqual(cache.peek('panel', 'k')?.value, { v: 2 });
  });
});

describe('last known private balances', () => {
  const sample = (usdc: bigint): Balance[] => [
    { asset: 'USDC', amount: usdc, usd: Number(usdc) / 1e6 },
    { asset: 'BNB', amount: 2_000_000n, usd: 1200 },
  ];

  it('keeps each successful private() read, sealed and per wallet, for lastKnown() after a reload', async () => {
    const dev = device();
    let reads = 0;
    let next: () => Promise<Balance[]> = async () => sample(42_000_000n);
    const read = () => {
      reads++;
      return next();
    };
    const k = keepPrivateBalances(createStateCache(dev, { now: dev.now }), read);
    assert.equal(await k.lastKnown(), null, 'nothing read on this device yet');

    assert.deepEqual(await k.privateBalances(), sample(42_000_000n));
    await new Promise((r) => setTimeout(r, 10));
    dev.tick(3_000);
    // A reload: a new cache over the same device answers without reading anything.
    const after = keepPrivateBalances(createStateCache(dev, { now: dev.now }), read);
    const last = await after.lastKnown();
    assert.equal(reads, 1, 'lastKnown never reads the chain');
    assert.deepEqual(last?.balances, sample(42_000_000n));
    assert.equal(last?.savedAt, 1_000_000);
    assert.equal(last?.ageMs, 3_000);

    // At rest: sealed, no amount readable.
    const raw = await rawDump(dev.base, [`snap:${STATE_CACHE_RECORD}:${SESSIONS.a.main.address}`]);
    assert.match(raw, /"sealed":1/);
    assert.ok(!raw.includes('42000000'));

    // A failed read keeps the last one.
    next = () => Promise.reject(new Error('mixnet timeout'));
    await assert.rejects(after.privateBalances(), /mixnet/);
    assert.deepEqual((await after.lastKnown())?.balances, sample(42_000_000n));

    // Another wallet has none of it; locked gives null.
    dev.use('b');
    assert.equal(await after.lastKnown(), null);
    dev.use(null);
    assert.equal(await after.lastKnown(), null);
  });

  it("saves one shared read once, and never a read that finished under another wallet", async () => {
    const dev = device();
    const cache = createStateCache(dev, { now: dev.now });
    let sets = 0;
    const counting = { ...cache, set: (...a: Parameters<typeof cache.set>) => (sets++, cache.set(...a)) };
    let release!: (b: Balance[]) => void;
    const shared = new Promise<Balance[]>((r) => (release = r));
    const k = keepPrivateBalances(counting, () => shared);
    const both = Promise.all([k.privateBalances(), k.privateBalances()]);
    // Wallet B is unlocked before wallet A's read answers.
    dev.use('b');
    release(sample(5n));
    await both;
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(sets, 1, 'one save for one shared read');
    assert.equal(await k.lastKnown(), null, "A's balances are not B's");
    dev.use('a');
    assert.equal(await k.lastKnown(), null, 'and dropped for A too');
  });

  it('demo mode returns the demo balances', async () => {
    const { createMockSnap } = await import('../src/mock-entry.ts');
    const snap = createMockSnap({ mockSpeed: 0 });
    await snap.keys.create('correct horse');
    const last = await snap.balances.lastKnown();
    assert.deepEqual(last?.balances, await snap.balances.private());
    assert.equal(last?.ageMs, 0);
  });
});

// ------------------------------------------------------------------ fake chain

/** A real viem client over a fake RPC that answers Multicall3 aggregate3 of balanceOf / getEthBalance. */
function fakeChain(opts: { native: Map<string, bigint>; tokens: Map<string, bigint>; failing?: Set<string> }) {
  const requests: { method: string; params: unknown }[] = [];
  const key = (token: string, owner: string) => `${token.toLowerCase()}:${owner.toLowerCase()}`;
  const transport = custom({
    async request({ method, params }: { method: string; params?: unknown }) {
      requests.push({ method, params });
      if (method !== 'eth_call') throw new Error(`unexpected ${method}`);
      const [{ to, data }] = params as [{ to: Address; data: Hex }];
      assert.equal(getAddress(to), MULTICALL3);
      const { functionName, args } = decodeFunctionData({ abi: multicall3Abi, data });
      assert.equal(functionName, 'aggregate3');
      const calls = args![0] as readonly { target: Address; allowFailure: boolean; callData: Hex }[];
      const results = calls.map((c) => {
        if (opts.failing?.has(c.target.toLowerCase())) return { success: false, returnData: '0x' as Hex };
        if (getAddress(c.target) === MULTICALL3) {
          const d = decodeFunctionData({ abi: multicall3Abi, data: c.callData });
          assert.equal(d.functionName, 'getEthBalance');
          const v = opts.native.get((d.args![0] as string).toLowerCase()) ?? 0n;
          return { success: true, returnData: encodeFunctionResult({ abi: multicall3Abi, functionName: 'getEthBalance', result: v }) };
        }
        const d = decodeFunctionData({ abi: erc20Abi, data: c.callData });
        assert.equal(d.functionName, 'balanceOf');
        const v = opts.tokens.get(key(c.target, d.args![0] as string)) ?? 0n;
        return { success: true, returnData: encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: v }) };
      });
      return encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result: results });
    },
  });
  const client = createPublicClient({ chain: bscTestnet, transport }) as PublicClient;
  return { client, requests, key };
}

describe('quick listing', () => {
  it('reads one sub-wallet in one eth_call naming only it', async () => {
    const dev = device();
    const me = SESSIONS.a.subWallet(1).address;
    const wbnb = ASSETS.BNB.underlying;
    const nvda = ASSETS.NVDA.underlying;
    const chain = fakeChain({
      native: new Map([[me.toLowerCase(), 3n * 10n ** 15n]]),
      tokens: new Map([
        [`${ASSETS.USDC.underlying.toLowerCase()}:${me.toLowerCase()}`, 25_500_000n],
        [`${wbnb.toLowerCase()}:${me.toLowerCase()}`, 2n * 10n ** 18n],
        [`${ASSETS.TSLA.underlying.toLowerCase()}:${me.toLowerCase()}`, 7n * 10n ** 18n],
      ]),
      failing: new Set([nvda.toLowerCase()]),
    });
    const cache = createStateCache(dev, { now: dev.now });
    const quick = createQuickList({ ...dev, soloClient: chain.client }, cache);

    const b = await quick.balancesOf(1, { BNB: 600, TSLA: 400 });
    assert.equal(chain.requests.length, 1, 'one request');
    assert.equal(chain.requests[0]!.method, 'eth_call');
    const body = JSON.stringify(chain.requests[0]!.params).toLowerCase();
    assert.ok(body.includes(me.slice(2).toLowerCase()), 'names the sub-wallet');
    for (const other of [SESSIONS.a.main.address, SESSIONS.a.subWallet(0).address, SESSIONS.a.subWallet(2).address]) {
      assert.ok(!body.includes(other.slice(2).toLowerCase()), `doesn't name ${other}`);
    }

    assert.equal(b.address, me);
    assert.equal(b.gas, 3n * 10n ** 15n);
    assert.deepEqual(
      b.balances.map((x) => [x.asset, x.amount, x.usd]),
      [
        ['USDC', 25_500_000n, 25.5],
        // 2 WBNB + 0.003 native BNB, in BNB's 6-decimal units: an account's BNB is both.
        ['BNB', 2_003_000n, 2.003 * 600],
        ['TSLA', 7_000_000n, 2800],
      ],
      'USDC always, zero and failed reads (NVDA) left out',
    );
    // Cached for the next open, at once.
    assert.equal(cache.peekBalances(1)?.value.gas, 3n * 10n ** 15n);
  });

  it('lists an app\'s sub-wallets from the records with no chain read, with cached balances', async () => {
    const dev = device();
    await dev.records.save('subwallets', [
      { index: 0, label: 'PancakeSwap 1', protocol: 'pancakeswap', createdAt: 1 },
      { index: 1, label: 'Venus 1', protocol: 'venus', createdAt: 2 },
      { index: 2, label: 'My pancakeswap stash', createdAt: 3 },
      { index: 3, label: 'PancakeSwap 2', protocol: 'pancakeswap', createdAt: 4 },
    ]);
    const chain = fakeChain({ native: new Map([[SESSIONS.a.subWallet(3).address.toLowerCase(), 5n]]), tokens: new Map() });
    const cache = createStateCache(dev, { now: dev.now });
    const quick = createQuickList({ ...dev, soloClient: chain.client }, cache);

    const before = await quick.subWalletsFor({ protocol: 'pancakeswap', name: 'PancakeSwap' });
    assert.equal(chain.requests.length, 0, 'no chain read');
    assert.deepEqual(before.map((w) => w.index), [0, 2, 3]);
    assert.deepEqual(before.map((w) => w.address), [0, 2, 3].map((i) => SESSIONS.a.subWallet(i).address));
    assert.ok(before.every((w) => w.balances.length === 0 && w.gas === 0n && w.balancesAt === undefined));
    assert.deepEqual((await quick.subWalletsFor('venus')).map((w) => w.label), ['Venus 1']);

    await quick.balancesOf(3);
    dev.tick(1_000);
    const after = await quick.subWalletsFor('pancakeswap');
    assert.equal(chain.requests.length, 1);
    assert.deepEqual(after.map((w) => w.index), [0, 3]);
    assert.equal(after[1]!.gas, 5n);
    assert.deepEqual(after[1]!.balances, [{ asset: 'USDC', amount: 0n, usd: 0 }]);
    assert.equal(after[1]!.balancesAt, 1_000_000);
  });

  it('refuses the main account and fails plainly when USDC or BNB is unreadable', async () => {
    const dev = device();
    const quick = createQuickList({ ...dev, soloClient: fakeChain({ native: new Map(), tokens: new Map() }).client });
    await assert.rejects(quick.balancesOf(-1), /No such sub-wallet/);
    const broken = fakeChain({ native: new Map(), tokens: new Map(), failing: new Set([ASSETS.USDC.underlying.toLowerCase()]) });
    await assert.rejects(createQuickList({ ...dev, soloClient: broken.client }).balancesOf(0), /USDC/);
  });

  it('readBalancesOnce reads native and tokens together, null for a failed call', async () => {
    const owner = SESSIONS.a.subWallet(7).address;
    const t1 = getAddress('0x1000000000000000000000000000000000000001');
    const t2 = getAddress('0x2000000000000000000000000000000000000002');
    const chain = fakeChain({ native: new Map([[owner.toLowerCase(), 9n]]), tokens: new Map([[`${t1.toLowerCase()}:${owner.toLowerCase()}`, 4n]]), failing: new Set([t2.toLowerCase()]) });
    assert.deepEqual(await readBalancesOnce(chain.client, owner, [t1, undefined, t2]), [4n, 9n, null]);
    assert.equal(chain.requests.length, 1);
    assert.deepEqual(await readBalancesOnce(chain.client, owner, []), []);
    assert.equal(chain.requests.length, 1, 'nothing to read, no request');
  });

  it('matches an app like ProtocolApp does', () => {
    assert.ok(matchesApp({ protocol: 'aster', label: 'x' }, 'aster'));
    assert.ok(!matchesApp({ protocol: 'other', label: 'x' }, 'other'));
    assert.ok(matchesApp({ label: 'Four.meme 1' }, { protocol: 'other', name: 'four.meme' }));
    assert.ok(!matchesApp({ label: 'Venus 1', protocol: 'venus' }, { protocol: 'aster', name: '  ' }));
  });
});
