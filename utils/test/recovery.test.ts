// Sub-wallets after a restore: the recovery scan finds the used ones again and marks them recovered (their names and
// apps were only on the old device), a scan left to do is retried in the background by every listing (never waited
// for), and a recovered sub-wallet can be given to an app. The scan itself: sub-wallets saved as found and before the
// relay events, at most two requests per candidate and two in flight, a reload resuming it, and a late start.
// Against fake clients, no network.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { Address } from '../src/api.ts';
import { createKeys, memoryStore } from '../src/keys.ts';
import type { LiveModuleDeps } from '../src/live/deps.ts';
import { createQuickList } from '../src/live/quickList.ts';
import { createRecords } from '../src/live/records.ts';
import { createRecovery } from '../src/live/recover.ts';
import { createRelay } from '../src/live/relay.ts';

const PHRASE = 'test test test test test test test test test test test junk';

async function setup(used: number[], held: number[] = []) {
  const keys = createKeys(memoryStore());
  await keys.restore(PHRASE, 'pass1234');
  const session = () => keys.session();
  const records = createRecords(memoryStore(), session);
  const usedAddresses = new Set(used.map((i) => session().subWallet(i).address));
  const heldAddresses = new Set(held.map((i) => session().subWallet(i).address));
  const reads: string[] = [];
  let inFlight = 0;
  const flight = { most: 0 };
  const track = async <T>(v: T): Promise<T> => {
    flight.most = Math.max(flight.most, ++inFlight);
    await new Promise((r) => setTimeout(r, 2));
    inFlight--;
    return v;
  };
  const soloClient = {
    chain: { contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } } },
    getTransactionCount: async ({ address }: { address: Address }) => (reads.push(`nonce:${address}`), track(usedAddresses.has(address) ? 1 : 0)),
    getCode: async ({ address }: { address: Address }) => (reads.push(`code:${address}`), '0x'),
    getBalance: async ({ address }: { address: Address }) => (reads.push(`balance:${address}`), 0n),
    // Every balance zero (USDC included), as viem returns with allowFailure, except a held address's BNB.
    multicall: async ({ contracts }: { contracts: { args: unknown[] }[] }) => {
      const named = new Set(contracts.map((c) => c.args[0] as Address));
      assert.equal(named.size, 1, 'a multicall names one address');
      const [address] = named;
      reads.push(`call:${address}`);
      return track(contracts.map((_, k) => ({ status: 'success', result: k === 0 && heldAddresses.has(address!) ? 10n ** 15n : 0n })));
    },
  };
  const publicClient = {
    getBlockNumber: async () => 149_750_010n,
    getContractEvents: async () => [],
  };
  const base = { publicClient, soloClient, records, session } as unknown as Omit<LiveModuleDeps, 'ready'>;
  return { session, records, soloClient, base, reads, flight };
}

describe('recovered sub-wallets', () => {
  it('the scan adds the used ones as recovered, and leaves the ones the device knew as they were', async () => {
    const { session, records, base } = await setup([0, 2]);
    await records.save('subwallets', [{ index: 0, label: 'Venus savings', protocol: 'venus', createdAt: 1 }]);
    const recovery = createRecovery(base);
    await recovery.afterRestore();
    await recovery.ensure();
    const list = await records.load<{ index: number; label: string; protocol?: string; recovered?: boolean }[]>('subwallets', []);
    assert.deepEqual(
      list.map((r) => [r.index, r.label, r.protocol, r.recovered]),
      [
        [0, 'Venus savings', 'venus', undefined],
        [2, 'Sub-wallet 3', undefined, true],
      ],
    );
    assert.equal(await records.load('recovery', true), false, 'the scan is done');
    assert.ok(session().main.address);
  });

  it('subWallets.list() answers from the records at once and retries a pending scan behind it', async () => {
    const { records, base } = await setup([]);
    await records.save('subwallets', [
      { index: 0, label: 'Aster', protocol: 'aster', createdAt: 1 },
      { index: 3, label: 'Sub-wallet 4', createdAt: 2, recovered: true },
    ]);
    let started = 0;
    // A scan that never finishes (a stuck mixnet): the list must not wait for it.
    const ready = () => (started++, new Promise<void>(() => {}));
    const relay = createRelay({ ...base, ready } as unknown as Parameters<typeof createRelay>[0]);
    const list = await relay.list();
    assert.equal(started, 1, 'the scan was started');
    assert.deepEqual(list.map((w) => [w.index, w.recovered]), [[0, undefined], [3, true]]);

    // Given to an app: tagged, and no longer offered as recovered.
    await relay.setApp(3, 'pancakeswap');
    const after = await relay.list();
    assert.deepEqual(after.map((w) => [w.index, w.protocol, w.recovered]), [[0, 'aster', undefined], [3, 'pancakeswap', undefined]]);
    await relay.setApp(3, null);
    assert.equal((await relay.list()).find((w) => w.index === 3)!.protocol, undefined);
    await assert.rejects(relay.setApp(9, 'venus'), /No sub-wallet 9/);
  });

  it('the quick listing offers recovered sub-wallets with no app, with no chain read, and starts a pending scan', async () => {
    const { records, base, reads } = await setup([]);
    await records.save('subwallets', [
      { index: 0, label: 'Aster', protocol: 'aster', createdAt: 1 },
      { index: 1, label: 'Sub-wallet 2', createdAt: 2, recovered: true },
      { index: 2, label: 'Sub-wallet 3', protocol: 'venus', createdAt: 3, recovered: true },
      { index: 4, label: 'Spare', createdAt: 4 },
    ]);
    let started = 0;
    const quick = createQuickList({ ...(base as LiveModuleDeps), ready: () => (started++, new Promise<void>(() => {})) });
    const offered = await quick.recovered();
    assert.deepEqual(offered.map((w) => [w.index, w.label]), [[1, 'Sub-wallet 2']]);
    assert.equal(offered[0]!.recovered, true);
    assert.deepEqual((await quick.subWalletsFor('aster')).map((w) => w.index), [0]);
    assert.equal(started, 2, 'each listing starts the scan in the background');
    assert.equal(reads.length, 0, 'no chain read');
  });

  it('the scan reads relay logs in ranges and address groups every log node accepts, many at once, and finds gaps', async () => {
    const { records, base, session } = await setup([0, 5, 11]);
    const head = 149_750_000n + 26_000n;
    const logReads: { addresses: number; from: bigint; to: bigint }[] = [];
    let inFlight = 0;
    let most = 0;
    const publicClient = {
      getBlockNumber: async () => head,
      getContractEvents: async ({ address, fromBlock, toBlock }: { address: string[]; fromBlock: bigint; toBlock: bigint }) => {
        logReads.push({ addresses: address.length, from: fromBlock, to: toBlock });
        most = Math.max(most, ++inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
        return [];
      },
    };
    const recovery = createRecovery({ ...base, publicClient } as unknown as Omit<LiveModuleDeps, 'ready'>);
    await recovery.afterRestore();
    await recovery.ensure();
    assert.ok(logReads.every((r) => r.addresses <= 10 && r.to - r.from + 1n <= 5_000n), 'at most 10 addresses and 5,000 blocks a read');
    const covered = new Set(logReads.map((r) => `${r.from}-${r.to}`));
    assert.equal(covered.size, 6, '26,001 blocks in 5,000-block ranges');
    assert.equal(Math.max(...logReads.map((r) => Number(r.to))), Number(head));
    assert.equal(most, logReads.length, 'every range asked at once (the batched client folds them into one request)');
    // Sub-wallet 5 follows 4 unused ones, so it is found; 11 follows 5 unused ones after it, so the scan stopped before.
    const list = await records.load<{ index: number }[]>('subwallets', []);
    assert.deepEqual(list.map((r) => r.index), [0, 5]);
    assert.ok(session().main.address);
  });

  it('checks each candidate with at most two requests, two candidates at a time, and saves a sub-wallet before the relay events', async () => {
    const { records, base, reads, flight, session } = await setup([1], [3]);
    let releaseLogs!: () => void;
    const logsHeld = new Promise<void>((r) => (releaseLogs = r));
    let logReads = 0;
    const publicClient = {
      getBlockNumber: async () => 149_750_010n,
      getContractEvents: async () => (logReads++, await logsHeld, []),
    };
    const recovery = createRecovery({ ...base, publicClient } as unknown as Omit<LiveModuleDeps, 'ready'>);
    await records.save('recovery', true);
    const all = recovery.ensure();
    // Resolves with the sub-wallets in the records while the relay events are still being read.
    await recovery.ensure({ until: 'subwallets' });
    const list = await records.load<{ index: number; recovered?: boolean }[]>('subwallets', []);
    assert.deepEqual(list.map((r) => [r.index, r.recovered]), [[1, true], [3, true]]);
    assert.equal(await records.load('recovery', false), true, 'the rest of the scan still runs');
    assert.ok(logReads > 0);
    releaseLogs();
    await all;
    assert.equal(await records.load('recovery', true), false);
    const perAddress = new Map<string, number>();
    for (const r of reads) {
      const [kind, address] = r.split(':');
      assert.ok(kind === 'call' || kind === 'nonce', `no ${kind} read`);
      perAddress.set(address!, (perAddress.get(address!) ?? 0) + 1);
    }
    assert.ok([...perAddress.values()].every((n) => n <= 2), 'at most two requests per address');
    assert.ok(flight.most <= 2, `at most two requests in flight (${flight.most})`);
    // Sub-wallet 3 holds BNB: its balances settled it, no nonce read.
    assert.equal(perAddress.get(session().subWallet(3).address), 1);
    // 0..8 for sub-wallets (3 used, then 5 unused), 0..4 for receive addresses.
    assert.equal(perAddress.size, 9 + 5);
  });

  it('a reload resumes a failed scan: no candidate or relay range is read twice', async () => {
    const { records, base, reads } = await setup([0, 2]);
    const head = 149_750_000n + 12_000n;
    const ranges: string[] = [];
    let fail = true;
    const publicClient = {
      getBlockNumber: async () => head,
      getContractEvents: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
        // The second range fails the first time (the tunnel dropping).
        if (fail && fromBlock === 149_755_000n) throw new Error('timeout');
        ranges.push(`${fromBlock}-${toBlock}`);
        return [];
      },
    };
    const deps = { ...base, publicClient } as unknown as Omit<LiveModuleDeps, 'ready'>;
    await records.save('recovery', true);
    await assert.rejects(createRecovery(deps).ensure(), /timeout/);
    assert.deepEqual((await records.load<{ index: number }[]>('subwallets', [])).map((r) => r.index), [0, 2], 'saved before the failure');
    const firstReads = reads.length;
    const firstRanges = ranges.length;
    fail = false;
    // A new instance, as after a reload: reads only the range that failed.
    await createRecovery(deps).ensure();
    assert.equal(reads.length, firstReads + 10, 'only the receive addresses (5 x 2) were read after the resume');
    // The range that failed, once per relay group (the relays are read in groups of 10).
    const again = ranges.slice(firstRanges);
    assert.ok(again.length > 0 && again.every((r) => r === '149755000-149759999'), again.join(', '));
    assert.equal(await records.load('recovery', true), false);
    assert.equal(await records.load('recoveryscan', 'gone'), null, 'the progress is cleared');
  });

  it('startAfter holds the first request until it resolves, and one that never does is waited for at most startWaitMaxMs', async () => {
    const { records, base, reads } = await setup([0]);
    let go!: () => void;
    const balance = new Promise<void>((r) => (go = r));
    const recovery = createRecovery(base, { startAfter: () => balance });
    await recovery.afterRestore();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(reads.length, 0, 'nothing read before the first balance');
    go();
    await recovery.ensure();
    assert.deepEqual((await records.load<{ index: number }[]>('subwallets', [])).map((r) => r.index), [0]);

    // A start signal that never comes is waited for at most startWaitMaxMs.
    const late = createRecovery(base, { startAfter: () => new Promise(() => {}), startWaitMaxMs: 10 });
    await late.afterRestore();
    await late.ensure();
    assert.equal(await records.load('recovery', true), false);
  });

  it('a sub-wallet only the relay events show (holds nothing, never sent) is added after them, without reading it', async () => {
    const { records, base, reads, session } = await setup([]);
    const hidden = session().subWallet(3).address;
    const publicClient = {
      getBlockNumber: async () => 149_750_010n,
      getContractEvents: async () => [{ eventName: 'Withdrawn', args: { recipient: hidden } }],
    };
    await records.save('recovery', true);
    await createRecovery({ ...base, publicClient } as unknown as Omit<LiveModuleDeps, 'ready'>).ensure();
    assert.deepEqual((await records.load<{ index: number }[]>('subwallets', [])).map((r) => r.index), [3]);
    const subReads = reads.filter((r) => [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].some((i) => r.endsWith(session().subWallet(i).address)));
    // 0..4 before the events (2 each), then 5..8, the gap after 3 (2 each); 3 itself not read again.
    assert.equal(subReads.length, 9 * 2);
  });

  it('demo mode: setApp gives a sub-wallet to an app', async () => {
    const { createMockSnap } = await import('../src/mock-entry.ts');
    const snap = createMockSnap({ mockSpeed: 0 });
    await snap.keys.create('correct horse');
    const w = await snap.subWallets.create('Spare');
    await snap.subWallets.setApp(w.index, 'venus');
    assert.equal((await snap.subWallets.list()).find((x) => x.index === w.index)!.protocol, 'venus');
    await snap.subWallets.setApp(w.index, null);
    assert.equal((await snap.subWallets.list()).find((x) => x.index === w.index)!.protocol, undefined);
  });
});
