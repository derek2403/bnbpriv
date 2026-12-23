// An account's balance read (subWallets.list() and balancesOf(), live/relay.ts) gives up after a minute, but only
// counted from when the account route can carry it (SnapConfig.networkReady: the Nym tunnel connected). In Balanced the
// tunnel opens lazily, for Home's first list of the accounts, and connecting takes tens of seconds: a limit started
// before it ran out while connecting and every account came back with balancesError ("Unavailable"). Fake chain over a
// fake fetch and mocked timers: no network, no real waiting.
import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';

import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult, multicall3Abi, toFunctionSelector, type Hex } from 'viem';

import type { SnapConfig } from '../src/api.ts';
import { createSnap, type LiveSnap } from '../src/index.ts';
import { createKeys, memoryStore } from '../src/keys.ts';
import { createRecords } from '../src/live/records.ts';
import type { RouteClass } from '../src/routing.ts';

const PHRASE = 'test test test test test test test test test test test junk';
const PASS = 'pass1234';
const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';
const BALANCE_OF = toFunctionSelector('function balanceOf(address)');

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

/** Every token balance 25 (18 decimals), native 0. */
function answer(r: { id: number; method: string; params?: unknown[] }): unknown {
  if (r.method === 'eth_chainId') return '0x61';
  if (r.method !== 'eth_call') return '0x0';
  const call = r.params![0] as { to?: string; data: Hex };
  const one = (data: Hex) => encodeAbiParameters([{ type: 'uint256' }], [data.slice(0, 10).toLowerCase() === BALANCE_OF ? 25n * 10n ** 18n : 0n]);
  if (call.to?.toLowerCase() !== MULTICALL3) return one(call.data);
  const { args } = decodeFunctionData({ abi: multicall3Abi, data: call.data });
  const results = (args[0] as readonly { callData: Hex }[]).map((c) => ({ success: true, returnData: one(c.callData) }));
  return encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result: results });
}

const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
  const body = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string; params?: unknown[] } | { id: number; method: string; params?: unknown[] }[];
  const reply = (r: { id: number; method: string; params?: unknown[] }) => ({ jsonrpc: '2.0', id: r.id, result: answer(r) });
  return json(Array.isArray(body) ? body.map(reply) : reply(body));
}) as typeof fetch;

/** Lets pending promises (records decryption, viem's request pipeline) run without moving the mocked clock. */
async function flush(rounds = 60) {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
}

/** Lets the read finish: a few ms of mocked time at a time (zero-delay timers inside viem), never near a limit. */
async function settle() {
  for (let i = 0; i < 100; i++) {
    mock.timers.tick(5);
    await flush(3);
  }
}

async function setup(networkReady: (route: RouteClass) => Promise<unknown>) {
  const store = memoryStore();
  const keys = createKeys(store);
  await keys.restore(PHRASE, PASS);
  await createRecords(store, () => keys.session()).save('subwallets', [{ index: 0, label: 'Trading', createdAt: 1 }]);
  const config: SnapConfig = {
    mode: 'live',
    fetchFor: () => fakeFetch,
    networkMode: 'balanced',
    networkReady,
    backendUrl: 'https://api.test',
    storage: store,
    confirm: async () => true,
    accountSpacingMs: { min: 0, max: 0 },
  };
  const snap = createSnap(config) as LiveSnap;
  await snap.keys.unlock(PASS);
  return snap;
}

void describe("an account's balance read and the account route opening", () => {
  void it('starts its time limit once the route is open: a 70 s tunnel connect no longer fails every account', async () => {
    let open!: () => void;
    const tunnel = new Promise<void>((r) => (open = r));
    const snap = await setup((route) => (route === 'account' ? tunnel : Promise.resolve()));
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const listed = snap.subWallets.list();
      const one = snap.subWallets.balancesOf(0);
      await flush();
      // The tunnel takes 70 s to connect: longer than the read's own one-minute limit.
      mock.timers.tick(70_000);
      open();
      await settle();
      const [list, read] = await Promise.all([listed, one]);
      assert.equal(list[0]!.balancesError, undefined, `list(): ${list[0]!.balancesError}`);
      assert.equal(read.balancesError, undefined, `balancesOf(): ${read.balancesError}`);
      assert.ok(read.balances.some((b) => b.asset === 'USDC' && b.amount > 0n), 'the USDC read came through');
    } finally {
      mock.timers.reset();
      snap.keys.lock();
    }
  });

  void it('still gives up when the route never opens, with balancesError rather than a hang', async () => {
    const snap = await setup((route) => (route === 'account' ? new Promise<void>(() => {}) : Promise.resolve()));
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const one = snap.subWallets.balancesOf(0);
      // Three minutes pass with the tunnel still connecting.
      for (let s = 0; s < 181; s++) {
        await flush(5);
        mock.timers.tick(1_000);
      }
      await settle();
      const read = await one;
      assert.match(read.balancesError ?? '', /took too long to open/);
      assert.deepEqual(read.balances, [], 'nothing was read in this session: no balances, never a made-up $0');
    } finally {
      mock.timers.reset();
      snap.keys.lock();
    }
  });
});
