// Dry run of gas station advances (POST /gas/advance), without the keeper's key, the RPC or a real clock:
//   node scripts/gas-advance-dry-run.ts           the book: signatures, eligibility, one per main, caps, debt and
//                                                 its repayment from the next top-ups, persistence
//   node scripts/gas-advance-dry-run.ts --chain   also the handler against BNB testnet, with a throwaway keeper that
//                                                 holds no BNB (reads only: nothing can be sent)
// An advance sends a main account with no BNB (and a gas account that can't pay a drip) a little tBNB, booked as debt
// that the next credited top-up pays first. Signatures are made with throwaway keys generated here, the way the
// wallet core makes them (utils/src/gas.ts gasAdvanceTyped).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseEther, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { gasAdvanceTyped, GAS_DOMAIN as CORE_DOMAIN, GAS_TYPES as CORE_TYPES } from '../../utils/src/gas.ts';
import { RequestError } from '../src/errors.ts';
import {
  checkAdvanceNeeded,
  dripCost,
  GAS_DOMAIN,
  GAS_TYPES,
  GasBook,
  parseAdvanceRequest,
  verifyAdvanceRequest,
  type DripTicket,
} from '../src/gasBook.ts';

const STATION: Address = '0x000000000000000000000000000000000000dEaD';
const SUB: Address = '0x1111111111111111111111111111111111111111';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MAX = parseEther('0.003');
const alice = privateKeyToAccount(generatePrivateKey());
const bob = privateKeyToAccount(generatePrivateKey());
const H = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex;

const isRefusal = (e: unknown, status: number, match?: RegExp, details?: Record<string, unknown>) =>
  e instanceof RequestError &&
  e.status === status &&
  (!match || match.test(e.message)) &&
  (!details || Object.entries(details).every(([k, v]) => e.details?.[k] === v));
const refusal = (fn: () => unknown, status: number, match?: RegExp, details?: Record<string, unknown>) =>
  assert.throws(fn, (e: unknown) => isRefusal(e, status, match, details));
const refusalAsync = (p: Promise<unknown>, status: number, match?: RegExp, details?: Record<string, unknown>) =>
  assert.rejects(p, (e: unknown) => isRefusal(e, status, match, details));

let checks = 0;
const check = async (name: string, fn: () => void | Promise<void>) => {
  await fn();
  checks++;
  console.log(`ok  ${name}`);
};

type Msg = { main: Address; wantWei: bigint; nonce: bigint; deadline: bigint };
/** Signed the way the wallet core signs it. */
const signAdvance = (who: typeof alice, m: Msg) => who.signTypedData(gasAdvanceTyped(m));
const body = (m: Msg, signature: Hex) => ({ main: m.main, wantWei: m.wantWei.toString(), nonce: m.nonce.toString(), deadline: Number(m.deadline), signature });

const NOW = 1_800_000_000_000;
const nowS = BigInt(NOW / 1000);
const BNB600 = 600n * 10n ** 8n;
/** What a 0.003 tBNB advance with 21k gas at 1 gwei costs at $600 and 2%: $1.8126 + fee. */
const COST = dripCost(MAX, 21_000n * 10n ** 9n, BNB600, 200);

/** Admits, holds the budget and settles one advance of `wei`; returns the debt after it. */
function advanceOnce(book: GasBook, main: Address, nonce: bigint, cost = COST, wei = MAX, dl = nowS + 600n): bigint {
  const t = book.admitAdvance(main, nonce, dl);
  book.checkBudget(wei, t);
  return book.settleAdvance(t, { cost, sentWei: wei, hash: H(Number(nonce) + 1000) });
}

// ---------------------------------------------------------------- requests and signatures

await check('the backend and the wallet core agree on GasAdvance (domain, type, field order)', () => {
  assert.deepEqual(CORE_DOMAIN, GAS_DOMAIN);
  assert.deepEqual(CORE_TYPES.GasAdvance, GAS_TYPES.GasAdvance);
  assert.deepEqual(
    GAS_TYPES.GasAdvance.map((f) => `${f.type} ${f.name}`),
    ['address main', 'uint256 wantWei', 'uint256 nonce', 'uint256 deadline'],
  );
});

await check('GasAdvance: a core-signed advance verifies; every signed field is bound; others and other chains are refused', async () => {
  const m: Msg = { main: alice.address, wantWei: parseEther('0.002'), nonce: 77n, deadline: nowS + 600n };
  const signature = await signAdvance(alice, m);
  const req = parseAdvanceRequest({ ...body(m, signature), main: alice.address.toLowerCase() }, STATION, MAX, NOW);
  assert.deepEqual(req, { ...m, signature });
  await verifyAdvanceRequest(req);
  for (const change of [{ wantWei: parseEther('0.001').toString() }, { nonce: '78' }, { deadline: Number(m.deadline + 1n) }, { main: bob.address }]) {
    await refusalAsync(verifyAdvanceRequest(parseAdvanceRequest({ ...body(m, signature), ...change }, STATION, MAX, NOW)), 401);
  }
  await refusalAsync(verifyAdvanceRequest(parseAdvanceRequest(body(m, await signAdvance(bob, m)), STATION, MAX, NOW)), 401, /not signed by this main/);
  const otherChain = await alice.signTypedData({ domain: { ...GAS_DOMAIN, chainId: 56 }, types: GAS_TYPES, primaryType: 'GasAdvance', message: m });
  await refusalAsync(verifyAdvanceRequest(parseAdvanceRequest(body(m, otherChain), STATION, MAX, NOW)), 401);
  // A drip signature with the same numbers is not an advance.
  const drip = await alice.signTypedData({ domain: GAS_DOMAIN, types: GAS_TYPES, primaryType: 'GasDrip', message: { ...m, to: alice.address } });
  await refusalAsync(verifyAdvanceRequest(parseAdvanceRequest(body(m, drip), STATION, MAX, NOW)), 401);
});

await check('GasAdvance: amounts past the cap are not eligible (402 over-max); bad fields and deadlines are refused first', () => {
  const base = { main: alice.address, wantWei: '1000', nonce: '1', deadline: Number(nowS + 60n), signature: `0x${'11'.repeat(65)}` };
  assert.equal(parseAdvanceRequest({ ...base, wantWei: MAX.toString() }, STATION, MAX, NOW).wantWei, MAX);
  refusal(() => parseAdvanceRequest({ ...base, wantWei: (MAX + 1n).toString() }, STATION, MAX, NOW), 402, /at most/, { code: 'not-eligible', reason: 'over-max', maxWei: MAX.toString() });
  refusal(() => parseAdvanceRequest({ ...base, wantWei: '0' }, STATION, MAX, NOW), 400, /above 0/);
  refusal(() => parseAdvanceRequest({ ...base, main: STATION.toLowerCase() }, STATION, MAX, NOW), 400);
  refusal(() => parseAdvanceRequest({ ...base, main: '0x0000000000000000000000000000000000000000' }, STATION, MAX, NOW), 400);
  refusal(() => parseAdvanceRequest({ ...base, deadline: Number(nowS - 1n) }, STATION, MAX, NOW), 401, /expired/);
  refusal(() => parseAdvanceRequest({ ...base, deadline: Number(nowS + 1801n) }, STATION, MAX, NOW), 400, /too far/);
  for (const bad of [null, { ...base, main: 'nope' }, { ...base, nonce: '1.5' }, { ...base, wantWei: '-5' }, { ...base, signature: 'abc' }]) {
    refusal(() => parseAdvanceRequest(bad, STATION, MAX, NOW), 400);
  }
});

// ---------------------------------------------------------------- eligibility

await check('eligible only when main lacks the BNB and the gas account can’t pay a drip of it (402 not-eligible otherwise)', () => {
  const cost = 1_850_000n;
  // The test wallet of the live run: 0.001 tBNB on main, nothing in the gas account.
  checkAdvanceNeeded({ wantWei: MAX, mainWei: parseEther('0.001'), available: 0n, dripCost: cost });
  checkAdvanceNeeded({ wantWei: MAX, mainWei: 0n, available: cost - 1n, dripCost: cost });
  checkAdvanceNeeded({ wantWei: MAX, mainWei: MAX - 1n, available: 0n, dripCost: cost });
  refusal(() => checkAdvanceNeeded({ wantWei: MAX, mainWei: MAX, available: 0n, dripCost: cost }), 402, /already has enough BNB/, { code: 'not-eligible', reason: 'has-bnb' });
  refusal(() => checkAdvanceNeeded({ wantWei: MAX, mainWei: 0n, available: cost, dripCost: cost }), 402, /drip/, { code: 'not-eligible', reason: 'gas-account-covers' });
});

// ---------------------------------------------------------------- an advance and its debt

await check('an eligible advance is booked as debt, shown in the account view and its history', () => {
  const book = new GasBook({ now: () => NOW });
  const debt = advanceOnce(book, alice.address, 1n);
  assert.equal(debt, COST);
  assert.equal(book.debt(alice.address), COST);
  assert.equal(book.balance(alice.address), 0n);
  const view = book.view(alice.address);
  assert.equal(view.debt, COST.toString());
  assert.equal(view.balance, '0');
  assert.deepEqual(view.history[0], { at: NOW, kind: 'advance', amount: COST.toString(), to: alice.address, sentWei: MAX.toString(), hash: H(1001) });
  // Nobody else's account is touched.
  assert.deepEqual(book.view(bob.address), { balance: '0', debt: '0', history: [] });
  // While in debt, the gas account pays no drip or sponsored batch (its balance is 0).
  const drip = book.admitDrip(alice.address, 2n, nowS + 600n);
  refusal(() => book.hold(drip, 1n), 402, /top up your gas account/i);
  book.cancel(drip, false);
});

await check('an advance takes what the gas account holds first, and books only the rest as debt', () => {
  const book = new GasBook({ now: () => NOW });
  book.credit(alice.address, H(1), 300_000n);
  assert.equal(advanceOnce(book, alice.address, 1n, 1_000_000n), 700_000n);
  assert.equal(book.balance(alice.address), 0n);
  // A balance larger than the cost (the handler would refuse that as gas-account-covers): no debt at all.
  book.credit(bob.address, H(2), 5_000_000n);
  assert.equal(advanceOnce(book, bob.address, 1n, 1_000_000n), 0n);
  assert.equal(book.balance(bob.address), 4_000_000n);
});

await check('double advances are refused: unpaid (409 advance-outstanding), in flight, and once per main per 24 h (429)', () => {
  let now = NOW;
  const book = new GasBook({ now: () => now });
  const dl = () => BigInt(Math.floor(now / 1000)) + 600n;
  // In flight: a second request waits for the first.
  const t = book.admitAdvance(alice.address, 1n, dl());
  refusal(() => book.admitAdvance(alice.address, 2n, dl()), 409, /unpaid/, { code: 'advance-outstanding' });
  // A drip in flight for the same main meanwhile is refused as well (one at a time).
  refusal(() => book.admitDrip(alice.address, 3n, dl()), 429, /in flight/);
  book.checkBudget(MAX, t);
  book.settleAdvance(t, { cost: COST, sentWei: MAX, hash: H(5) });
  // Unpaid.
  refusal(() => book.admitAdvance(alice.address, 4n, dl()), 409, /unpaid/, { code: 'advance-outstanding', debt: COST.toString() });
  // Paid back, but within a day of the last one.
  book.credit(alice.address, H(6), COST);
  assert.equal(book.debt(alice.address), 0n);
  now += 23 * HOUR;
  refusal(() => book.admitAdvance(alice.address, 5n, dl()), 429, /24 hours/, { code: 'rate-limited', retryAt: NOW + DAY });
  // A day later, eligible again.
  now = NOW + DAY;
  advanceOnce(book, alice.address, 6n, COST, MAX, dl());
  // A drip in flight blocks an advance with a short retry.
  const b = book.admitDrip(bob.address, 1n, dl());
  refusal(() => book.admitAdvance(bob.address, 2n, dl()), 429, /in flight/, { code: 'rate-limited', retryAt: now + 30_000 });
  book.cancel(b, false);
});

await check('nonces: an advance’s nonce is spent for good, and shared with drips', () => {
  const book = new GasBook({ now: () => NOW });
  const t = book.admitAdvance(alice.address, 9n, nowS + 600n);
  book.cancel(t, false); // refused before sending (not eligible, station low)
  refusal(() => book.admitAdvance(alice.address, 9n, nowS + 600n), 409, /already used/, { code: 'nonce-used' });
  refusal(() => book.admitDrip(alice.address, 9n, nowS + 600n), 409, /already used/);
  book.cancel(book.admitDrip(alice.address, 10n, nowS + 600n), false);
  refusal(() => book.admitAdvance(alice.address, 10n, nowS + 600n), 409, undefined, { code: 'nonce-used' });
});

await check('caps: advances per hour overall (429 with retryAt), slots of advances that sent nothing come back', () => {
  let now = NOW;
  const book = new GasBook({ now: () => now, limits: { advancesPerHour: 3 } });
  const dl = () => BigInt(Math.floor(now / 1000)) + 600n;
  const mains = Array.from({ length: 6 }, () => privateKeyToAccount(generatePrivateKey()).address);
  advanceOnce(book, mains[0]!, 1n, COST, MAX, dl());
  now += 10 * 60_000;
  advanceOnce(book, mains[1]!, 1n, COST, MAX, dl());
  // One refused before sending gives its slot back (and the same main may ask again at once).
  book.cancel(book.admitAdvance(mains[2]!, 1n, dl()), false);
  advanceOnce(book, mains[2]!, 2n, COST, MAX, dl());
  refusal(() => book.admitAdvance(mains[3]!, 1n, dl()), 429, /this hour/, { code: 'rate-limited', retryAt: NOW + HOUR });
  // Sent but not confirmed: the slot is kept (it may land).
  now = NOW + HOUR;
  book.cancel(book.admitAdvance(mains[3]!, 2n, dl()), true);
  refusal(() => book.admitAdvance(mains[3]!, 3n, dl()), 429, /24 hours/);
  refusal(() => book.admitAdvance(mains[4]!, 1n, dl()), 429, /this hour/, { retryAt: NOW + 10 * 60_000 + HOUR });
  now = NOW + 10 * 60_000 + HOUR;
  advanceOnce(book, mains[4]!, 2n, COST, MAX, dl());
  advanceOnce(book, mains[5]!, 1n, COST, MAX, dl());
  refusal(() => book.admitAdvance(alice.address, 1n, dl()), 429, /this hour/);
});

await check('caps: advances have their own daily tBNB share (503 off) inside the station’s daily budget', () => {
  let now = NOW;
  const book = new GasBook({ now: () => now, limits: { advanceWeiPerDay: parseEther('0.005'), weiPerDay: parseEther('0.5') } });
  const dl = () => BigInt(Math.floor(now / 1000)) + 600n;
  advanceOnce(book, alice.address, 1n);
  assert.equal(book.advanceRoom(), parseEther('0.002'));
  assert.equal(book.budgetRoom(), parseEther('0.497')); // advances count in the station's budget too
  const t = book.admitAdvance(bob.address, 1n, dl());
  refusal(() => book.checkBudget(MAX, t), 503, /advances for today/, { code: 'off' });
  book.cancel(t, false);
  // A drip is not held to the advances' share.
  book.credit(bob.address, H(3), 10_000_000n);
  const d = book.admitDrip(bob.address, 2n, dl());
  book.checkBudget(parseEther('0.01'), d);
  book.cancel(d, false);
  // An advance sent but unconfirmed keeps what it may have sent against the share.
  const c = privateKeyToAccount(generatePrivateKey()).address;
  const u = book.admitAdvance(c, 1n, dl());
  book.checkBudget(parseEther('0.002'), u);
  book.cancel(u, true);
  assert.equal(book.advanceRoom(), 0n);
  // And the station's daily budget binds advances as well.
  const tight = new GasBook({ now: () => now, limits: { weiPerDay: parseEther('0.002') } });
  const v = tight.admitAdvance(alice.address, 1n, dl());
  refusal(() => tight.checkBudget(MAX, v), 503, /share of test BNB/);
  now += DAY;
  assert.equal(book.advanceRoom(), parseEther('0.005'));
});

await check('the next top-up pays the debt first; the rest reaches the balance', () => {
  const book = new GasBook({ now: () => NOW });
  book.credit(alice.address, H(1), 0n); // an empty top-up first changes nothing
  advanceOnce(book, alice.address, 1n, 1_800_000n);
  assert.deepEqual(book.credit(alice.address, H(2), 5_000_000n), { credited: true, amount: 5_000_000n, repaid: 1_800_000n });
  assert.equal(book.debt(alice.address), 0n);
  assert.equal(book.balance(alice.address), 3_200_000n);
  const [topup] = book.view(alice.address).history;
  assert.deepEqual(topup, { at: NOW, kind: 'topup', amount: '5000000', repaid: '1800000', hash: H(2) });
  // Credited once: the same hash again repays nothing.
  assert.deepEqual(book.credit(alice.address, H(2), 5_000_000n), { credited: false, amount: 5_000_000n, repaid: 0n });
  assert.equal(book.balance(alice.address), 3_200_000n);
  // The balance pays drips again.
  const d = book.admitDrip(alice.address, 2n, nowS + 600n);
  book.hold(d, 1_000_000n);
  book.settle(d, { cost: 900_000n, sentWei: 1n, to: SUB, hash: H(3) });
  assert.equal(book.balance(alice.address), 2_300_000n);
});

await check('a top-up smaller than the debt only reduces it; the advance stays outstanding until it is paid', () => {
  const book = new GasBook({ now: () => NOW });
  advanceOnce(book, alice.address, 1n, 2_000_000n);
  assert.deepEqual(book.credit(alice.address, H(1), 500_000n), { credited: true, amount: 500_000n, repaid: 500_000n });
  assert.equal(book.debt(alice.address), 1_500_000n);
  assert.equal(book.balance(alice.address), 0n);
  assert.deepEqual(book.view(alice.address).history[0], { at: NOW, kind: 'topup', amount: '500000', repaid: '500000', hash: H(1) });
  refusal(() => book.admitAdvance(alice.address, 2n, nowS + 600n), 409, /unpaid/, { code: 'advance-outstanding', debt: '1500000' });
  const d = book.admitDrip(alice.address, 3n, nowS + 600n);
  refusal(() => book.hold(d, 1n), 402);
  book.cancel(d, false);
  // Exactly the debt: paid, nothing left over.
  assert.equal(book.credit(alice.address, H(2), 1_500_000n).repaid, 1_500_000n);
  assert.deepEqual([book.debt(alice.address), book.balance(alice.address)], [0n, 0n]);
  assert.equal(book.view(alice.address).debt, '0');
});

await check('a reverted advance books the gas it burned; tickets end once and settle only as what they are', () => {
  const book = new GasBook({ now: () => NOW });
  const t = book.admitAdvance(alice.address, 1n, nowS + 600n);
  book.checkBudget(MAX, t);
  assert.equal(book.settleAdvance(t, { cost: 12_000n, sentWei: 0n, hash: H(9) }), 12_000n);
  assert.equal(book.budgetRoom(), parseEther('0.5')); // nothing was sent
  assert.throws(() => book.settleAdvance(t, { cost: 1n, sentWei: 0n, hash: H(9) }), /already ended/);
  const u = book.admitAdvance(bob.address, 1n, nowS + 600n);
  assert.throws(() => book.settle(u, { cost: 1n, sentWei: 1n, to: SUB, hash: H(10) }), /settleAdvance/);
  book.cancel(u, false);
  const d = book.admitDrip(bob.address, 2n, nowS + 600n);
  assert.throws(() => book.settleAdvance(d, { cost: 1n, sentWei: 1n, hash: H(11) }), /Not an advance/);
  book.cancel(d, false);
});

await check('cancelling an advance gives back its own slot, never a drip’s admitted in the same millisecond', () => {
  const book = new GasBook({ now: () => NOW, limits: { perMainPerHour: 1 } });
  book.credit(alice.address, H(1), 10_000_000n);
  const d = book.admitDrip(alice.address, 1n, nowS + 600n);
  book.hold(d, 1n);
  book.settle(d, { cost: 1n, sentWei: 1n, to: SUB, hash: H(2) });
  const a: DripTicket = book.admitAdvance(alice.address, 2n, nowS + 600n);
  book.cancel(a, false);
  refusal(() => book.admitDrip(alice.address, 3n, nowS + 600n), 429, /this account this hour/); // the drip's slot is still used
});

await check('debt and the day’s advances survive a restart; older books load; a damaged debt is refused', () => {
  let now = NOW;
  const book = new GasBook({ now: () => now });
  advanceOnce(book, alice.address, 1n);
  book.credit(alice.address, H(1), 100_000n);
  const again = new GasBook({ now: () => now, data: book.toJSON() });
  assert.equal(again.debt(alice.address), COST - 100_000n);
  assert.deepEqual(again.view(alice.address), book.view(alice.address));
  refusal(() => again.admitAdvance(alice.address, 2n, nowS + 600n), 409, /unpaid/);
  again.credit(alice.address, H(2), COST);
  // The once-a-day limit and the advances' share came back too.
  refusal(() => again.admitAdvance(alice.address, 3n, nowS + 600n), 429, /24 hours/);
  assert.equal(again.advanceRoom(), parseEther('0.15') - MAX);
  // An account without debt writes none; a book from before advances loads with none.
  assert.equal(JSON.parse(new GasBook({ data: again.toJSON() }).toJSON()).accounts[alice.address].debt, undefined);
  const old = JSON.stringify({ version: 1, accounts: { [bob.address]: { balance: '7', history: [] } }, credited: {}, nonces: {} });
  assert.deepEqual(new GasBook({ data: old }).view(bob.address), { balance: '7', debt: '0', history: [] });
  const bad = (debt: unknown) => JSON.stringify({ version: 1, accounts: { [bob.address]: { balance: '0', debt, history: [] } }, credited: {}, nonces: {} });
  assert.throws(() => new GasBook({ data: bad('1.5') }), /Malformed/);
  assert.throws(() => new GasBook({ data: bad('-1') }), /Malformed/);
  assert.throws(() => new GasBook({ data: JSON.stringify({ version: 1, accounts: {}, credited: {}, nonces: {}, advances: {} }) }), /Malformed advances/);
  // Saved on admission (the slot), once its tBNB is held (checkBudget) and on settling (the debt).
  let saves = 0;
  const saved = new GasBook({ now: () => now, save: () => saves++ });
  advanceOnce(saved, bob.address, 1n);
  assert.equal(saves, 3);
  // A restart while an advance is being sent: its share of the day stays used (it may yet land).
  const flying = new GasBook({ now: () => now });
  const t = flying.admitAdvance(bob.address, 9n, nowS + 600n);
  flying.checkBudget(MAX, t);
  assert.equal(flying.advanceRoom(), parseEther('0.15') - MAX);
  assert.equal(new GasBook({ now: () => now, data: flying.toJSON() }).advanceRoom(), parseEther('0.15') - MAX);
  now += DAY;
});

console.log(`\n${checks} checks passed`);

// ---------------------------------------------------------------- --chain: the handler against BNB testnet

if (process.argv.includes('--chain')) {
  // A throwaway keeper (no BNB, so nothing can be sent) and a throwaway book: only reads reach the network.
  const keeperKey = generatePrivateKey();
  process.env.KEEPER_PRIVATE_KEY = keeperKey;
  const dir = mkdtempSync(join(tmpdir(), 'gas-advance-dry-run-chain-'));
  process.env.GAS_DB = join(dir, 'gas.json');
  try {
    const { account } = await import('../src/config.ts');
    assert.equal(account.address, privateKeyToAccount(keeperKey).address, 'the throwaway keeper must be the one in use');
    const { gasAdvance, gasInfo } = await import('../src/gas.ts');

    await check('chain: /gas/info names the advance cap', async () => {
      const info = await gasInfo();
      assert.equal(info.maxAdvanceWei, MAX.toString());
    });

    await check('chain: /gas/advance checks the signature and the cap, then an eligible empty wallet meets a keeper with no tBNB: 503 off, nothing sent', async () => {
      const fresh = privateKeyToAccount(generatePrivateKey());
      const deadline = BigInt(Math.floor(Date.now() / 1000)) + 600n;
      const m: Msg = { main: fresh.address, wantWei: MAX, nonce: 1n, deadline };
      await refusalAsync(gasAdvance(body(m, await signAdvance(bob, m))), 401);
      const over = { ...m, wantWei: MAX + 1n };
      await refusalAsync(gasAdvance(body(over, await signAdvance(fresh, over))), 402, undefined, { code: 'not-eligible', reason: 'over-max' });
      // Eligible (no BNB, empty gas account): the throwaway keeper can't keep its reserve.
      await refusalAsync(gasAdvance(body(m, await signAdvance(fresh, m))), 503, /low on test BNB/, { code: 'off' });
      await refusalAsync(gasAdvance(body(m, await signAdvance(fresh, m))), 409, /already used/, { code: 'nonce-used' });
      // Its slot came back (nothing was sent): a new request is not rate-limited.
      const m2 = { ...m, nonce: 2n };
      await refusalAsync(gasAdvance(body(m2, await signAdvance(fresh, m2))), 503, undefined, { code: 'off' });
    });
    console.log(`\n${checks} checks passed (with --chain)`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
