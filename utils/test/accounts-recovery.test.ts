// Accounts right after a restore, while the recovery scan is still running (through the mixnet it takes minutes):
// - a new account's index is checked on its own (one or two requests naming only that address) instead of waiting for
//   the whole scan or for the first balance read (recover.ts ensure({ until: 'subindex' })), and used ones met on the way
//   are recorded, never handed out again;
// - the Accounts page hears each account the scan records the moment it is saved (quickList untilRecovered onFound,
//   records.watch), with no chain read of its own.
// Against fake clients, no network.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { Address } from '../src/api.ts';
import { createKeys, memoryStore } from '../src/keys.ts';
import type { LiveModuleDeps } from '../src/live/deps.ts';
import { createQuickList, type QuickSubWallet } from '../src/live/quickList.ts';
import { createRecords } from '../src/live/records.ts';
import { createRecovery } from '../src/live/recover.ts';
import { createRelay } from '../src/live/relay.ts';

const PHRASE = 'test test test test test test test test test test test junk';
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

async function setup(used: number[], opts: { slowMs?: number } = {}) {
  const keys = createKeys(memoryStore());
  await keys.restore(PHRASE, 'pass1234');
  const session = () => keys.session();
  const store = memoryStore();
  const records = createRecords(store, session);
  const usedAddresses = new Set(used.map((i) => session().subWallet(i).address));
  const reads: string[] = [];
  const wait = () => new Promise((r) => setTimeout(r, opts.slowMs ?? 1));
  const soloClient = {
    chain: { contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } } },
    getTransactionCount: async ({ address }: { address: Address }) => (reads.push(`nonce:${address}`), await wait(), usedAddresses.has(address) ? 1 : 0),
    multicall: async ({ contracts }: { contracts: { args: unknown[] }[] }) => {
      const named = new Set(contracts.map((c) => c.args[0] as Address));
      assert.equal(named.size, 1, 'a multicall names one address');
      reads.push(`call:${[...named][0]}`);
      await wait();
      return contracts.map(() => ({ status: 'success', result: 0n }));
    },
  };
  const publicClient = { getBlockNumber: async () => 149_750_010n, getContractEvents: async () => [] };
  const base = { publicClient, soloClient, records, session } as unknown as Omit<LiveModuleDeps, 'ready'>;
  const indices = async () => (await records.load<{ index: number; recovered?: boolean }[]>('subwallets', [])).map((r) => [r.index, !!r.recovered]);
  return { session, store, records, base, reads, indices };
}

describe('a new account right after a restore', () => {
  it("doesn't wait for the scan or its start gate: the next index is read on its own, used ones are recorded", async () => {
    const { base, reads, indices, session } = await setup([0, 1]);
    // The first balance read never answers and the relay events never come: the whole scan would never finish.
    const recovery = createRecovery({ ...base, publicClient: { getBlockNumber: () => new Promise(() => {}) } } as unknown as Omit<LiveModuleDeps, 'ready'>, {
      startAfter: () => new Promise(() => {}),
      startWaitMaxMs: 2_000,
    });
    await recovery.afterRestore();
    const started = Date.now();
    await recovery.ensure({ until: 'subindex' });
    assert.ok(Date.now() - started < 1_000, 'answered at once');
    // 0 and 1 are used (their nonce): recorded as recovered; 2 is free.
    assert.deepEqual(await indices(), [
      [0, true],
      [1, true],
    ]);
    const named = (i: number) => reads.filter((r) => r.endsWith(session().subWallet(i).address)).length;
    assert.equal(named(0), 2);
    assert.equal(named(1), 2);
    assert.equal(named(2), 2, 'the free candidate itself was read');
    assert.equal(reads.length, 6, 'nothing else read');
  });

  it("subWallets.create on top of it (once it asks ensure({ until: 'subindex' })) takes the free index at once", async () => {
    const { base, indices, session } = await setup([0]);
    const recovery = createRecovery(base, { startAfter: () => new Promise(() => {}), startWaitMaxMs: 2_000 });
    await recovery.afterRestore();
    // As relay.ts create should call it: the sub-wallet check, not the whole scan.
    const ready = () => recovery.ensure({ until: 'subindex' });
    const relay = createRelay({ ...base, ready } as unknown as Parameters<typeof createRelay>[0]);
    const started = Date.now();
    const made = await relay.create('Trader 2');
    assert.ok(Date.now() - started < 1_000);
    assert.equal(made.index, 1);
    assert.equal(made.address, session().subWallet(1).address);
    assert.deepEqual(await indices(), [
      [0, true],
      [1, false],
    ]);
  });

  it('a wallet with no scan to do reads nothing', async () => {
    const { base, reads } = await setup([0]);
    await createRecovery(base).ensure({ until: 'subindex' });
    assert.equal(reads.length, 0);
  });

  it('starts past the accounts already recorded, and the scan never reads again what the check found used', async () => {
    const { base, records, reads, indices, session } = await setup([0, 3, 4]);
    await records.save('subwallets', [{ index: 2, label: 'Kept', createdAt: 1 }]);
    let go!: () => void;
    const recovery = createRecovery(base, { startAfter: () => new Promise<void>((r) => (go = r)) });
    await recovery.afterRestore();
    await recovery.ensure({ until: 'subindex' });
    // 3 and 4 used (recorded), 5 free; 0 and 1 are below the highest recorded one: left to the scan.
    assert.deepEqual(await indices(), [
      [2, false],
      [3, true],
      [4, true],
    ]);
    const before = reads.length;
    go();
    await recovery.ensure();
    assert.deepEqual(await indices(), [
      [0, true],
      [2, false],
      [3, true],
      [4, true],
    ]);
    const after = reads.slice(before);
    for (const i of [3, 4]) assert.ok(!after.some((r) => r.endsWith(session().subWallet(i).address)), `index ${i} not read again`);
  });

  it('calls at once share one check', async () => {
    const { base, reads } = await setup([0]);
    const recovery = createRecovery(base, { startAfter: () => new Promise(() => {}), startWaitMaxMs: 2_000 });
    await recovery.afterRestore();
    await Promise.all([recovery.ensure({ until: 'subindex' }), recovery.ensure({ until: 'subindex' })]);
    // 0: call + nonce (used), 1: call + nonce (free).
    assert.equal(reads.length, 4);
  });

  it('a read that fails fails the check (nothing is handed out unchecked)', async () => {
    const { base } = await setup([]);
    const failing = { ...base, soloClient: { ...(base as unknown as { soloClient: object }).soloClient, multicall: async () => Promise.reject(new Error('timeout')) } };
    const recovery = createRecovery(failing as unknown as Omit<LiveModuleDeps, 'ready'>, { startAfter: () => new Promise(() => {}), startWaitMaxMs: 2_000 });
    await recovery.afterRestore();
    await assert.rejects(recovery.ensure({ until: 'subindex' }), /timeout/);
  });
});

describe('the Accounts page while the scan runs', () => {
  it('onFound hears each account the moment the scan records it, then the scan ends', async () => {
    // 0 and 3: read two at a time, 3 is found well after 0 (0 and 1 would be found together and heard together).
    const { base, records, reads } = await setup([0, 3], { slowMs: 15 });
    let go!: () => void;
    const recovery = createRecovery(base, { startAfter: () => new Promise<void>((r) => (go = r)) });
    await recovery.afterRestore();
    const quick = createQuickList({ ...(base as LiveModuleDeps), ready: recovery.ensure });
    const seen: number[][] = [];
    const found = quick.untilRecovered({ onFound: (list: QuickSubWallet[]) => seen.push(list.map((w) => w.index)) });
    await tick(20);
    assert.deepEqual(seen, [[]], 'the records as they are, at once');
    const readsBefore = reads.length;
    go();
    assert.equal(await found, true);
    await recovery.ensure();
    await tick(20);
    // Index 0 heard on its own before index 3 was recorded: shown while the scan went on.
    assert.deepEqual(seen.slice(0, 3), [[], [0], [0, 3]]);
    assert.equal(seen.at(-1)!.join(), '0,3');
    // onFound read nothing from the chain: every read was the scan's.
    assert.ok(reads.length > readsBefore);
    assert.deepEqual((await records.load<{ index: number }[]>('subwallets', [])).map((r) => r.index), [0, 3]);
  });

  it('hears writes made through another records handle on the same storage (the core writes, the fast-open handle reads)', async () => {
    const { base, store, session } = await setup([]);
    const reader = createRecords(store, session);
    const quick = createQuickList({ ...(base as LiveModuleDeps), records: reader, ready: () => new Promise(() => {}) });
    const writer = (base as unknown as { records: ReturnType<typeof createRecords> }).records;
    await writer.save('recovery', true);
    const seen: number[][] = [];
    const stop = new AbortController();
    void quick.untilRecovered({ onFound: (list) => seen.push(list.map((w) => w.index)), signal: stop.signal });
    await tick(20);
    await writer.update<{ index: number; label: string; createdAt: number }[]>('subwallets', [], (l) => [...l, { index: 4, label: 'Account 5', createdAt: 1 }]);
    await tick(20);
    assert.deepEqual(seen, [[], [4]]);
    stop.abort();
    await writer.update<{ index: number; label: string; createdAt: number }[]>('subwallets', [], (l) => [...l, { index: 5, label: 'Account 6', createdAt: 1 }]);
    await tick(20);
    assert.deepEqual(seen, [[], [4]], 'nothing after abort');
  });

  it('with no scan pending, untilRecovered answers false at once and never calls onFound', async () => {
    const { base } = await setup([]);
    const quick = createQuickList({ ...(base as LiveModuleDeps), ready: () => new Promise(() => {}) });
    let calls = 0;
    assert.equal(await quick.untilRecovered({ onFound: () => calls++ }), false);
    await tick(10);
    assert.equal(calls, 0);
  });
});
