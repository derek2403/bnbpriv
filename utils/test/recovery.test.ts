// Sub-wallets after a restore: the recovery scan finds the used ones again and marks them recovered (their names and
// apps were only on the old device), a scan left to do is retried in the background by every listing (never waited
// for), and a recovered sub-wallet can be given to an app. Against fake clients, no network.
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

async function setup(used: number[]) {
  const keys = createKeys(memoryStore());
  await keys.restore(PHRASE, 'pass1234');
  const session = () => keys.session();
  const records = createRecords(memoryStore(), session);
  const usedAddresses = new Set(used.map((i) => session().subWallet(i).address));
  const reads: string[] = [];
  const soloClient = {
    chain: { contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } } },
    getTransactionCount: async ({ address }: { address: Address }) => (reads.push(`nonce:${address}`), usedAddresses.has(address) ? 1 : 0),
    getCode: async () => '0x',
    getBalance: async () => 0n,
    // Every balance zero (USDC included), as viem returns with allowFailure.
    multicall: async ({ contracts }: { contracts: unknown[] }) => contracts.map(() => ({ status: 'success', result: 0n })),
  };
  const publicClient = {
    getBlockNumber: async () => 149_750_010n,
    getContractEvents: async () => [],
  };
  const base = { publicClient, soloClient, records, session } as unknown as Omit<LiveModuleDeps, 'ready'>;
  return { session, records, soloClient, base, reads };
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
