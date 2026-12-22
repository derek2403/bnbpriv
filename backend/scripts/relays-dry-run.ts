// Dry run of the multi-relay logic, without the keeper's key and without sending anything:
//   node scripts/relays-dry-run.ts           the relay list (parsing, merging, picking) and the cover budget, with a fake clock
//   node scripts/relays-dry-run.ts --chain   also reads each listed relay on BNB testnet (token, fee, deposit count)
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { confidentialAssetAbi, snapRelayAbi } from '@snap/utils/generated/abis';
import { createPublicClient, http, type Address } from 'viem';
import { bscTestnet } from 'viem/chains';

import { RELAY_LIST, relayAt, relayOf } from '../../utils/src/chain.ts';
import { sweepFeeOf } from '../../utils/src/live/receive.ts';
import { CoverBudget, planCover, type CoverLimits } from '../src/coverBook.ts';
import { loadRelayList, mergeRelayLists, parseRelayFile, pickRelay, relayMap } from '../src/relayList.ts';

const A = '0x1111111111111111111111111111111111111111';
const B = '0x2222222222222222222222222222222222222222';
const C = '0x3333333333333333333333333333333333333333';
const D = '0x4444444444444444444444444444444444444444';
const KEEPER = '0x92c7aa46DBF0CC9C6D77782C579f8c2f77E41028';
const HOUR = 3_600_000;

let checks = 0;
const check = (name: string, fn: () => void) => {
  fn();
  checks++;
  console.log(`ok  ${name}`);
};

check('reads the three file shapes', () => {
  const map = parseRelayFile({ relays: { USDC: { address: A, bucketSize: 8, submitter: KEEPER }, BNB: { address: B, bucketSize: 16, token: C } } }, 'x');
  assert.deepEqual(map.problems, []);
  assert.deepEqual(map.relays.map((r) => [r.symbol, r.address, r.bucketSize]), [['USDC', A, 8], ['BNB', B, 16]]);
  assert.equal(map.relays[1]!.token, C);
  const list = parseRelayFile({ relays: [{ symbol: 'NVDA', address: A.toLowerCase(), bucketSize: '8', minSweepFee: '5000', coverPerHour: 6, cover: false }] }, 'x');
  assert.deepEqual(list.problems, []);
  assert.equal(list.relays[0]!.address, A);
  assert.equal(list.relays[0]!.minSweepFee, 5000n);
  assert.equal(list.relays[0]!.coverPerHour, 6);
  assert.equal(list.relays[0]!.cover, false);
  const deployment = parseRelayFile({ chainId: 97, relay: { USDC: { address: A, bucketSize: 8, submitter: KEEPER } } }, 'x');
  assert.equal(deployment.relays.length, 1);
  assert.equal(deployment.relays[0]!.cover, true);
  assert.equal(deployment.relays[0]!.retired, false);
  assert.deepEqual(parseRelayFile({ chainId: 97 }, 'x'), { relays: [], problems: [] });
});

check('skips bad entries and says why', () => {
  const { relays, problems } = parseRelayFile(
    {
      relays: {
        USDC: { address: A, bucketSize: 8 },
        BAD1: { address: '0x123', bucketSize: 8 },
        BAD2: { address: B, bucketSize: 1 },
        BAD3: { address: B, bucketSize: 41 },
        BAD4: { address: B, bucketSize: 8, token: 'nope' },
        BAD5: { address: B, bucketSize: 8, submitter: 42 },
        BAD6: { symbol: 'OTHER', address: B, bucketSize: 8 },
        BAD7: 'x',
        '1BAD': { address: B, bucketSize: 8 },
      },
    },
    'x',
  );
  assert.deepEqual(relays.map((r) => r.symbol), ['USDC']);
  assert.equal(problems.length, 8, problems.join('\n'));
  // "__proto__" as a JSON key really is an own key after JSON.parse: it must not become a relay.
  const proto = parseRelayFile(JSON.parse(`{"relays":{"__proto__":{"address":"${A}","bucketSize":8},"constructor":{"address":"${B}","bucketSize":8}}}`), 'x');
  assert.deepEqual(proto.relays.map((r) => r.symbol), ['constructor']);
  assert.equal(proto.problems.length, 1);
  assert.equal(parseRelayFile({ relays: 'USDC' }, 'x').problems.length, 1);
  assert.equal(parseRelayFile(null, 'x').problems.length, 1);
});

check('merges: the multi-relay file wins, an older relay of the same token stays as retired', () => {
  const primary = parseRelayFile({ relays: { USDC: { address: B, bucketSize: 8 }, BNB: { address: C, bucketSize: 8 } } }, 'relays-97.json');
  const fallback = parseRelayFile({ relay: { USDC: { address: A, bucketSize: 8 }, NVDA: { address: D, bucketSize: 8 } } }, 'deployment-97.json');
  const { relays, problems } = mergeRelayLists(primary, fallback);
  assert.deepEqual(problems, []);
  assert.deepEqual(
    relays.map((r) => [r.symbol, r.address, r.retired]),
    [['USDC', B, false], ['BNB', C, false], ['USDC', A, true], ['NVDA', D, false]],
  );
  // Same address in both files: listed once (the multi-relay entry).
  const same = mergeRelayLists(primary, parseRelayFile({ relay: { USDC: { address: B, bucketSize: 8 } } }, 'deployment-97.json'));
  assert.equal(same.relays.length, 2);
  assert.deepEqual(same.problems, [], 'the deployment relay listed again is expected');
  const clash = mergeRelayLists(primary, parseRelayFile({ relay: { NVDA: { address: B, bucketSize: 8 } } }, 'deployment-97.json'));
  assert.equal(clash.relays.length, 2);
  assert.equal(clash.problems.length, 1, 'one address under two symbols is a mistake');
  const twice = parseRelayFile({ relays: [{ symbol: 'USDC', address: A, bucketSize: 8 }, { symbol: 'BNB', address: A, bucketSize: 8 }] }, 'p');
  assert.equal(mergeRelayLists(twice, null).problems.length, 1, 'one file listing an address twice');
  // No multi-relay file: the deployment's USDC relay, as before.
  assert.deepEqual(mergeRelayLists(null, fallback).relays.map((r) => [r.symbol, r.retired]), [['USDC', false], ['NVDA', false]]);
  assert.deepEqual(mergeRelayLists(null, null).relays, []);
});

check('picks the relay a withdrawal names', () => {
  const { relays } = mergeRelayLists(
    parseRelayFile({ relays: { USDC: { address: B, bucketSize: 8 }, BNB: { address: C, bucketSize: 8 } } }, 'p'),
    parseRelayFile({ relay: { USDC: { address: A, bucketSize: 8 } } }, 'f'),
  );
  assert.equal(pickRelay(relays, 'USDC')?.address, B);
  assert.equal(pickRelay(relays, 'BNB')?.address, C);
  assert.equal(pickRelay(relays, 'USDC', A)?.address, A, 'a retired relay, named');
  assert.equal(pickRelay(relays, 'USDC', A.toLowerCase())?.address, A);
  assert.equal(pickRelay(relays, 'BNB', A), undefined, 'a relay of another token');
  assert.equal(pickRelay(relays, 'USDC', 'nope'), undefined);
  assert.equal(pickRelay(relays, 'USDC', null)?.address, B);
  for (const bad of ['__proto__', 'constructor', 'toString', 'usdc', '', 42, null, undefined, {}]) assert.equal(pickRelay(relays, bad), undefined, String(bad));
  const shown = relayMap(relays);
  assert.deepEqual(Object.keys(shown), ['USDC', 'BNB']);
  assert.equal(shown.USDC!.address, B);
  assert.equal(JSON.parse(JSON.stringify(shown)).BNB.address, C);
});

check('loads the real files: no multi-relay file yet means the USDC relay', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relays-dry-run-'));
  try {
    const missing = pathToFileURL(join(dir, 'relays-97.json'));
    const now = loadRelayList(missing);
    assert.deepEqual(now.problems, []);
    assert.ok(now.relays.some((r) => r.symbol === 'USDC' && !r.retired), 'the deployment has a USDC relay');
    const usdc = pickRelay(now.relays, 'USDC')!;
    console.log(`    current: ${now.relays.map((r) => `${r.symbol} ${r.address} (buckets of ${r.bucketSize})`).join(', ')}`);
    // A multi-relay file next to it: its relays are added, the old USDC relay stays when it is listed again.
    writeFileSync(missing, JSON.stringify({ chainId: 97, relays: { USDC: { address: usdc.address, bucketSize: usdc.bucketSize }, BNB: { address: B, bucketSize: 8 } } }));
    const next = loadRelayList(missing);
    assert.deepEqual(next.problems, []);
    assert.deepEqual(next.relays.map((r) => r.symbol), ['USDC', 'BNB']);
    writeFileSync(missing, '{ not json');
    const broken = loadRelayList(missing);
    assert.equal(broken.problems.length, 1);
    assert.equal(pickRelay(broken.relays, 'USDC')?.address, usdc.address, 'a broken file falls back to the deployment');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const limits: CoverLimits = { perRelayPerHour: 24, totalPerHour: 48, totalPerDay: 240, maxConcurrent: 2 };

check('cover budget: per relay, all relays per hour, per day, and fills at once', () => {
  let now = 0;
  const budget = new CoverBudget(limits, () => now);
  const g1 = budget.reserve('r1', 30)!;
  assert.equal(g1.n, 24, 'the relay cap');
  assert.equal(budget.reserve('r1', 1), null, 'the relay has no room left');
  const g2 = budget.reserve('r2', 7)!;
  assert.equal(g2.n, 7);
  assert.equal(budget.reserve('r3', 7), null, 'two fills at once');
  g2.done(7);
  const g3 = budget.reserve('r3', 30)!;
  assert.equal(g3.n, 48 - 24 - 7, 'the total per hour');
  g1.done(24);
  g3.done(g3.n);
  assert.equal(budget.room('r4'), 0);
  assert.match(budget.blockedBy('r4')!, /all relays in the last hour/);
  now += HOUR;
  assert.equal(budget.usedHour(), 0);
  assert.equal(budget.usedDay(), 48);
  assert.equal(budget.room('r1'), 24);
  // A relay's own cap, higher or lower than the default.
  assert.equal(budget.room('r1', 4), 4);
  assert.equal(budget.room('r1', 100), 48);
  // The day cap: 240 in all, then nothing until the oldest fall out of the day.
  for (let h = 0; h < 4; h++) {
    for (const r of ['a', 'b']) budget.reserve(`${r}${h}`, 24)!.done(24);
    now += HOUR;
  }
  assert.equal(budget.usedDay(), 240);
  assert.equal(budget.room('fresh'), 0);
  assert.match(budget.blockedBy('fresh')!, /last day/);
  now = 24 * HOUR;
  assert.equal(budget.usedDay(), 192, 'the first hour fell out of the day');
  assert.equal(budget.room('fresh'), 24);
});

check('cover budget: what was not sent is given back, once', () => {
  let now = 0;
  const budget = new CoverBudget(limits, () => now);
  const g = budget.reserve('r1', 7)!;
  assert.equal(budget.usedHour('r1'), 7);
  g.done(2);
  assert.equal(budget.usedHour('r1'), 2);
  assert.equal(budget.usedHour(), 2);
  assert.equal(budget.inFlight, 0);
  g.done(0);
  assert.equal(budget.usedHour('r1'), 2, 'a second done changes nothing');
  assert.equal(budget.inFlight, 0);
  now += 1;
  const h = budget.reserve('r1', 7)!;
  h.done(9);
  assert.equal(budget.usedHour('r1'), 9, 'more used than asked is not given back below zero');
  assert.equal(budget.reserve('r1', 0), null);
  assert.equal(budget.reserve('r1', -3), null);
});

check('plan: longest-waiting buckets first, within the fill slots', () => {
  const budget = new CoverBudget(limits, () => 0);
  const grants = planCover(
    [
      { relay: 'new', missing: 7, waitingSince: 300 },
      { relay: 'old', missing: 7, waitingSince: 100 },
      { relay: 'mid', missing: 7, waitingSince: 200 },
    ],
    budget,
  );
  assert.deepEqual(grants.map((g) => g.relay), ['old', 'mid']);
  assert.equal(planCover([{ relay: 'new', missing: 7, waitingSince: 300 }], budget).length, 0, 'no slot left');
  for (const g of grants) g.done(g.n);
  assert.deepEqual(planCover([{ relay: 'new', missing: 7, waitingSince: 300 }], budget).map((g) => g.n), [7]);
});

check('simulation: 12 relays starting buckets all day stay within the caps, and every relay gets cover', () => {
  let now = 0;
  const budget = new CoverBudget(limits, () => now);
  const relays = Array.from({ length: 12 }, (_, i) => ({ relay: `r${i}`, missing: 0, waitingSince: 0, served: 0 }));
  const sent: { at: number; relay: string }[] = [];
  const TICK = 5_000;
  for (now = 0; now < 2 * 24 * HOUR; now += TICK) {
    // Someone starts a bucket of 8 at a relay that has none open, every minute or so.
    if (now % 60_000 === 0) {
      const r = relays[(now / 60_000) % relays.length]!;
      if (r.missing === 0) Object.assign(r, { missing: 7, waitingSince: now });
    }
    const grants = planCover(relays.filter((r) => r.missing > 0 && now - r.waitingSince >= 60_000), budget);
    for (const g of grants) {
      const r = relays.find((x) => x.relay === g.relay)!;
      r.missing -= g.n;
      r.served += g.n;
      if (r.missing === 0) r.waitingSince = 0;
      for (let i = 0; i < g.n; i++) sent.push({ at: now, relay: g.relay });
      g.done(g.n);
    }
  }
  for (let i = 0; i < sent.length; i++) {
    const at = sent[i]!.at;
    const hour = sent.filter((s) => s.at > at - HOUR && s.at <= at);
    const day = sent.filter((s) => s.at > at - 24 * HOUR && s.at <= at);
    assert.ok(hour.length <= limits.totalPerHour, `hour total ${hour.length} at ${at}`);
    assert.ok(day.length <= limits.totalPerDay, `day total ${day.length} at ${at}`);
    assert.ok(hour.filter((s) => s.relay === sent[i]!.relay).length <= limits.perRelayPerHour);
  }
  assert.ok(relays.every((r) => r.served > 0), 'every relay got cover');
  const shares = relays.map((r) => r.served);
  console.log(`    ${sent.length} cover deposits in 48 h (cap ${2 * limits.totalPerDay}); per relay ${Math.min(...shares)}..${Math.max(...shares)}`);
  assert.ok(sent.length <= 2 * limits.totalPerDay);
  assert.ok(Math.max(...shares) - Math.min(...shares) <= 21, 'oldest-first keeps the shares even');
});

check('the apps and the backend serve the same relays (utils/src/chain.ts RELAY_LIST)', () => {
  const { relays, problems } = loadRelayList();
  assert.deepEqual(problems, []);
  assert.equal(relays.length, RELAY_LIST.length, 'as many relays on both sides');
  for (const r of relays) {
    const app = relayAt(r.address);
    assert.ok(app, `${r.symbol}: the apps know ${r.address}`);
    assert.equal(app.symbol, r.symbol, `${r.symbol}: same asset`);
    assert.equal(app.bucketSize, BigInt(r.bucketSize), `${r.symbol}: same bucket size`);
    assert.equal(app.retired, r.retired, `${r.symbol}: both retired or both current`);
    if (r.token) assert.equal(app.token.toLowerCase(), r.token.toLowerCase(), `${r.symbol}: same token`);
    if (r.submitter) assert.equal(app.submitter.toLowerCase(), r.submitter.toLowerCase(), `${r.symbol}: same submitter`);
    if (!r.retired) assert.equal(relayOf(r.symbol)?.address.toLowerCase(), r.address.toLowerCase(), `${r.symbol}: the current relay on both sides`);
    // What the apps cap a sweep's fee at must clear what the backend asks (a fifth of the relay fee; 0.2 USDC).
    const fee = app.fee ?? 0n;
    const least = r.minSweepFee ?? (r.symbol === 'USDC' ? 200_000n : fee / 5n);
    if (fee > 0n) assert.ok(sweepFeeOf(r.symbol, fee) >= least, `${r.symbol}: the apps' sweep fee cap clears the backend minimum`);
  }
});

if (process.argv.includes('--chain')) {
  const client = createPublicClient({ chain: bscTestnet, transport: http(process.env.RPC_URL || 'https://bsc-testnet-rpc.publicnode.com') });
  const { relays } = loadRelayList();
  const counts = await client.multicall({
    contracts: relays.map((r) => ({ address: r.address, abi: snapRelayAbi, functionName: 'depositCount' }) as const),
    allowFailure: true,
  });
  for (const [i, r] of relays.entries()) {
    const [token, relayFee, bucketSize, submitter] = await Promise.all([
      client.readContract({ address: r.address, abi: snapRelayAbi, functionName: 'token' }) as Promise<Address>,
      client.readContract({ address: r.address, abi: snapRelayAbi, functionName: 'relayFee' }) as Promise<bigint>,
      client.readContract({ address: r.address, abi: snapRelayAbi, functionName: 'bucketSize' }) as Promise<bigint>,
      client.readContract({ address: r.address, abi: snapRelayAbi, functionName: 'submitter' }) as Promise<Address>,
    ]);
    const [underlying, rate] = await Promise.all([
      client.readContract({ address: token, abi: confidentialAssetAbi, functionName: 'underlying' }),
      client.readContract({ address: token, abi: confidentialAssetAbi, functionName: 'rate' }),
    ]);
    const count = counts[i]!;
    assert.equal(count.status, 'success', `${r.symbol}: depositCount`);
    assert.equal(Number(bucketSize), r.bucketSize, `${r.symbol}: bucket size on-chain`);
    if (r.token) assert.equal(token.toLowerCase(), r.token.toLowerCase(), `${r.symbol}: token on-chain`);
    if (r.submitter) assert.equal(submitter.toLowerCase(), r.submitter.toLowerCase(), `${r.symbol}: submitter on-chain`);
    const minFee = r.minSweepFee ?? (relayFee > 0n ? relayFee / 5n : null);
    console.log(
      `ok  ${r.symbol} relay ${r.address}: token ${token} (underlying ${underlying}, rate ${rate}), fee ${relayFee}, sweep minimum ${minFee}, ${count.result} deposits, ${(count.result as bigint) % BigInt(r.bucketSize)} in the open bucket`,
    );
    if (r.symbol === 'USDC' && !r.minSweepFee) assert.equal(minFee, 200_000n, 'USDC keeps its 0.2 USDC sweep minimum');
    checks++;
  }
}

console.log(`\n${checks} checks passed`);
