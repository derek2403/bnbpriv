// Dry run of the faucet, without the keeper's key and without sending anything:
//   node scripts/faucet-dry-run.ts           request validation and the rate limits, with a fake clock
//   node scripts/faucet-dry-run.ts --chain   also simulates each grant's mint, approve and wrap on BNB testnet
//                                            (eth_simulateV1 from a throwaway address), to check the calldata
import assert from 'node:assert/strict';

import { ASSETS } from '@snap/utils';
import { confidentialAssetAbi } from '@snap/utils/generated/abis';
import { createPublicClient, encodeFunctionData, http, parseEther, parseEventLogs, type Abi, type Address } from 'viem';
import { bscTestnet } from 'viem/chains';

import { RequestError } from '../src/errors.ts';
import { FaucetBook, grantCalls, parseFaucetRequest, stepsFor, TOKEN_GRANTS } from '../src/faucetBook.ts';

const KEEPER: Address = '0x000000000000000000000000000000000000dEaD';
const ALICE: Address = '0x1111111111111111111111111111111111111111';
const BOB: Address = '0x2222222222222222222222222222222222222222';
const HOUR = 3_600_000;

const refusal = (fn: () => unknown, status: number, match?: RegExp) =>
  assert.throws(fn, (e: unknown) => e instanceof RequestError && e.status === status && (!match || match.test(e.message)));

let checks = 0;
const check = (name: string, fn: () => void) => {
  fn();
  checks++;
  console.log(`ok  ${name}`);
};

check('validates the address', () => {
  refusal(() => parseFaucetRequest(null, KEEPER), 400);
  refusal(() => parseFaucetRequest({}, KEEPER), 400);
  refusal(() => parseFaucetRequest({ address: 42 }, KEEPER), 400);
  refusal(() => parseFaucetRequest({ address: '0x123' }, KEEPER), 400);
  refusal(() => parseFaucetRequest({ address: `0x${'g'.repeat(40)}` }, KEEPER), 400);
  refusal(() => parseFaucetRequest({ address: '0x0000000000000000000000000000000000000000' }, KEEPER), 400, /zero/);
  refusal(() => parseFaucetRequest({ address: KEEPER.toLowerCase() }, KEEPER), 400, /faucet itself/);
  assert.equal(parseFaucetRequest({ address: ALICE.toLowerCase() }, KEEPER), ALICE);
  assert.equal(parseFaucetRequest({ address: '0xAbCdEf0123456789aBCdEf0123456789AbCdEf01'.toLowerCase() }, KEEPER), '0xabCDeF0123456789AbcdEf0123456789aBCDEF01');
});

check('lists what a claim gives', () => {
  const steps = stepsFor(parseEther('0.01'));
  assert.deepEqual(
    steps.map((s) => s.label),
    ['0.01 tBNB', '100 cUSDC (private)', '1 cNVDA (private)', '1 cTSLA (private)'],
  );
  assert.ok(steps.every((s) => s.state === 'pending'));
});

check('one claim per address per day; a repeat while in flight returns the same claim', () => {
  let now = 1_000_000;
  const book = new FaucetBook({}, () => now);
  assert.deepEqual(book.status(ALICE), { state: 'none', steps: [], txs: [], nextAllowedAt: null });
  const first = book.admit(ALICE, stepsFor(1n));
  assert.equal(first.created, true);
  assert.equal(book.status(ALICE).state, 'queued');
  const again = book.admit(ALICE, stepsFor(1n));
  assert.equal(again.created, false);
  assert.equal(again.claim, first.claim);
  first.claim.state = 'sending';
  assert.equal(book.admit(ALICE, stepsFor(1n)).created, false);
  book.finish(first.claim);
  assert.equal(book.status(ALICE).state, 'done');
  assert.equal(book.status(ALICE).nextAllowedAt, 1_000_000 + 24 * HOUR);
  refusal(() => book.admit(ALICE, stepsFor(1n)), 429, /already claimed/);
  now += 24 * HOUR - 1;
  refusal(() => book.check(ALICE), 429);
  now += 1;
  assert.equal(book.status(ALICE).nextAllowedAt, null);
  assert.equal(book.admit(ALICE, stepsFor(1n)).created, true);
});

check('the refusal carries the claim status and when to come back', () => {
  const book = new FaucetBook({}, () => 5_000);
  book.finish(book.admit(ALICE, stepsFor(1n)).claim);
  try {
    book.check(ALICE);
    assert.fail('should refuse');
  } catch (e) {
    assert.ok(e instanceof RequestError);
    assert.equal(e.details?.state, 'done');
    assert.equal(e.details?.nextAllowedAt, 5_000 + 24 * HOUR);
  }
});

check('global hourly cap, rolling', () => {
  let now = 0;
  const book = new FaucetBook({ perHour: 3 }, () => now);
  const addr = (i: number) => `0x${(i + 1).toString(16).padStart(40, '0')}` as Address;
  for (let i = 0; i < 3; i++) {
    now += 1_000;
    book.admit(addr(i), stepsFor(1n));
  }
  refusal(() => book.admit(addr(3), stepsFor(1n)), 429, /share for this hour/);
  // A repeat for an address in flight is still answered while the cap is reached.
  assert.equal(book.admit(addr(0), stepsFor(1n)).created, false);
  now = 1_000 + HOUR;
  assert.equal(book.admit(addr(3), stepsFor(1n)).created, true);
  refusal(() => book.admit(addr(4), stepsFor(1n)), 429);
});

check('a failure that sent nothing gives the slot back and allows an immediate retry', () => {
  let now = 0;
  const book = new FaucetBook({ perHour: 1 }, () => now);
  const { claim } = book.admit(ALICE, stepsFor(1n));
  refusal(() => book.admit(BOB, stepsFor(1n)), 429);
  claim.state = 'sending';
  book.fail(claim, 'keeper low on BNB');
  assert.equal(book.status(ALICE).state, 'failed');
  assert.equal(book.status(ALICE).error, 'keeper low on BNB');
  assert.equal(book.status(ALICE).nextAllowedAt, null);
  now += 1;
  assert.equal(book.admit(BOB, stepsFor(1n)).created, true);
});

check('a failure part way waits a little, then a retry only sends what is missing', () => {
  let now = 0;
  const book = new FaucetBook({}, () => now);
  const { claim } = book.admit(ALICE, stepsFor(1n));
  claim.state = 'sending';
  claim.steps[0]!.state = 'done';
  claim.steps[1]!.state = 'sending';
  claim.sent = true;
  claim.txs.push({ step: 'tBNB', action: 'transfer', hash: '0x01', ok: true });
  book.fail(claim, 'wrap reverted');
  assert.equal(claim.steps[1]!.state, 'failed');
  assert.equal(book.status(ALICE).nextAllowedAt, 10 * 60_000);
  refusal(() => book.admit(ALICE, stepsFor(1n)), 429, /failed/);
  now = 10 * 60_000;
  const retry = book.admit(ALICE, stepsFor(1n));
  assert.equal(retry.created, true);
  assert.deepEqual(
    retry.claim.steps.map((s) => s.state),
    ['done', 'pending', 'pending', 'pending'],
  );
  assert.equal(retry.claim.txs.length, 1);
});

check('old claims are forgotten', () => {
  let now = 0;
  const book = new FaucetBook({}, () => now);
  book.finish(book.admit(ALICE, stepsFor(1n)).claim);
  now = 24 * HOUR;
  book.prune();
  assert.equal(book.get(ALICE), undefined);
});

check('failed claims that sent nothing are forgotten soon, so they cannot fill the book', () => {
  let now = 0;
  const book = new FaucetBook({ perHour: 1 }, () => now);
  const addr = (i: number) => `0x${(i + 0x1000).toString(16).padStart(40, '0')}` as Address;
  // One slot an hour, given back by every failure: many addresses can fail one after another.
  for (let i = 0; i < 1_000; i++) {
    const { claim } = book.admit(addr(i), stepsFor(1n));
    book.fail(claim, 'refused before sending');
    now += 1;
  }
  assert.equal(book.status(addr(999)).error, 'refused before sending'); // still shown for a while
  now += 10 * 60_000;
  book.prune();
  assert.equal(book.get(addr(0)), undefined);
  assert.equal(book.get(addr(999)), undefined);
  // A failure part way (something was sent) is kept for the retry to carry over.
  const { claim } = book.admit(ALICE, stepsFor(1n));
  claim.steps[0]!.state = 'done';
  claim.sent = true;
  book.fail(claim, 'wrap reverted');
  now += 11 * 60_000;
  book.prune();
  assert.equal(book.get(ALICE)?.state, 'failed');
});

check('builds mint, approve and wrap only as needed', () => {
  const usdc = TOKEN_GRANTS.find((g) => g.id === 'USDC')!;
  assert.deepEqual(
    grantCalls(usdc, KEEPER, ALICE).map((c) => c.action),
    ['mint', 'approve', 'wrap'],
  );
  assert.deepEqual(
    grantCalls(usdc, KEEPER, ALICE, usdc.amount, usdc.amount).map((c) => c.action),
    ['wrap'],
  );
  const partial = grantCalls(usdc, KEEPER, ALICE, 40n * 10n ** 6n, 2n ** 256n - 1n);
  assert.deepEqual(partial[0]!.args, [KEEPER, 60n * 10n ** 6n]);
  const wrap = partial.at(-1)!;
  assert.equal(wrap.address, ASSETS.USDC.confidential);
  assert.deepEqual(wrap.args, [ALICE, 100n * 10n ** 6n]);
});

console.log(`${checks} checks passed`);

if (process.argv.includes('--chain')) {
  const client = createPublicClient({ chain: bscTestnet, transport: http(process.env.RPC_URL || 'https://bsc-testnet-rpc.publicnode.com') });
  // A throwaway keeper with no key: the simulation runs the calls as if it sent them, one after another.
  const keeper: Address = '0x000000000000000000000000000000000000fa11';
  type Built = ReturnType<typeof grantCalls>[number];
  const simulate = (calls: Built[]) =>
    client.simulateCalls({
      account: keeper,
      calls: calls.map((c) => ({ to: c.address, data: encodeFunctionData({ abi: c.abi as Abi, functionName: c.functionName, args: c.args }) })),
    });
  for (const g of TOKEN_GRANTS) {
    const a = ASSETS[g.id];
    const calls = grantCalls(g, keeper, ALICE);
    const { results } = await simulate(calls);
    results.forEach((r, i) => assert.equal(r.status, 'success', `${g.id} ${calls[i]!.action}: ${r.error?.message}`));
    const wrapLogs = parseEventLogs({ abi: confidentialAssetAbi, logs: results.at(-1)!.logs ?? [], eventName: 'ConfidentialTransfer' });
    assert.ok(
      wrapLogs.some((l) => l.args.to === ALICE),
      `${g.id}: wrap credits the user`,
    );
    const rate = await client.readContract({ address: a.confidential, abi: confidentialAssetAbi, functionName: 'rate' });
    console.log(
      `ok  ${g.id}: ${calls.map((c, i) => `${c.action} (${results[i]!.gasUsed} gas)`).join(', ')}; credits ${g.amount / BigInt(rate)} c${g.id} units to the user`,
    );
    // And approve is needed: wrap pulls the underlying with transferFrom.
    const withoutApprove = await simulate(calls.filter((c) => c.action !== 'approve'));
    assert.equal(withoutApprove.results.at(-1)!.status, 'failure', `${g.id}: wrap without approve should fail`);
  }
  console.log('on-chain simulation passed');
}
