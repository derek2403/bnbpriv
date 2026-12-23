// Dry run of the gas station's bookkeeping, without the keeper's key, the RPC or a real clock:
//   node scripts/gas-dry-run.ts           the book: signatures, nonces, rate limits, balance math, top-ups, reserve
//   node scripts/gas-dry-run.ts --chain   also the HTTP handlers against BNB testnet, with a throwaway keeper that
//                                         holds no BNB (reads only: nothing can be sent)
// Signatures are made with throwaway keys generated here.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ASSETS } from '@snap/utils';
import { getAddress, parseEther, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { RequestError } from '../src/errors.ts';
import {
  dripCost,
  GAS_DOMAIN,
  GAS_TYPES,
  GasBook,
  parseAccountRequest,
  parseDripRequest,
  parseTopUpRequest,
  readBookFile,
  reserveAllows,
  shortfall,
  verifyAccountRequest,
  verifyDripRequest,
  weiToMicroUsd,
  writeBookFile,
} from '../src/gasBook.ts';

const STATION: Address = '0x000000000000000000000000000000000000dEaD';
const SUB: Address = '0x1111111111111111111111111111111111111111';
const SUB2: Address = '0x2222222222222222222222222222222222222222';
const HOUR = 3_600_000;
const MAX_DRIP = parseEther('0.01');
const alice = privateKeyToAccount(generatePrivateKey());
const bob = privateKeyToAccount(generatePrivateKey());
const H = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex;

const isRefusal = (e: unknown, status: number, match?: RegExp) => e instanceof RequestError && e.status === status && (!match || match.test(e.message));
const refusal = (fn: () => unknown, status: number, match?: RegExp) => assert.throws(fn, (e: unknown) => isRefusal(e, status, match));
const refusalAsync = (p: Promise<unknown>, status: number, match?: RegExp) => assert.rejects(p, (e: unknown) => isRefusal(e, status, match));

let checks = 0;
const check = async (name: string, fn: () => void | Promise<void>) => {
  await fn();
  checks++;
  console.log(`ok  ${name}`);
};

const signAccount = (who: typeof alice, main: Address, ts: bigint) =>
  who.signTypedData({ domain: GAS_DOMAIN, types: GAS_TYPES, primaryType: 'GasAccount', message: { main, ts } });
const signDrip = (who: typeof alice, m: { main: Address; to: Address; wantWei: bigint; nonce: bigint; deadline: bigint }) =>
  who.signTypedData({ domain: GAS_DOMAIN, types: GAS_TYPES, primaryType: 'GasDrip', message: m });

const NOW = 1_800_000_000_000;
const nowS = BigInt(NOW / 1000);

// ---------------------------------------------------------------- signatures

await check('GasAccount: accepts main’s own signature within 5 minutes, refuses others, stale and malformed ones', async () => {
  for (const ts of [nowS, nowS - 299n, nowS + 299n]) {
    const signature = await signAccount(alice, alice.address, ts);
    const req = parseAccountRequest({ main: alice.address.toLowerCase(), ts: ts.toString(), signature });
    assert.equal(await verifyAccountRequest(req, NOW), alice.address);
  }
  // Bob signing for Alice's account, or Alice's signature presented for Bob's.
  const forged = await signAccount(bob, alice.address, nowS);
  await refusalAsync(verifyAccountRequest(parseAccountRequest({ main: alice.address, ts: nowS.toString(), signature: forged }), NOW), 401, /not signed by this main/);
  const alices = await signAccount(alice, alice.address, nowS);
  await refusalAsync(verifyAccountRequest(parseAccountRequest({ main: bob.address, ts: nowS.toString(), signature: alices }), NOW), 401);
  // The signed ts must be the one sent.
  await refusalAsync(verifyAccountRequest(parseAccountRequest({ main: alice.address, ts: (nowS + 1n).toString(), signature: alices }), NOW), 401);
  for (const ts of [nowS - 301n, nowS + 301n]) {
    const signature = await signAccount(alice, alice.address, ts);
    await refusalAsync(verifyAccountRequest(parseAccountRequest({ main: alice.address, ts: ts.toString(), signature }), NOW), 401, /expired/);
  }
  // Garbage that parses as a signature but recovers nothing.
  await refusalAsync(verifyAccountRequest(parseAccountRequest({ main: alice.address, ts: nowS.toString(), signature: `0x${'00'.repeat(65)}` }), NOW), 401);
  for (const bad of [null, {}, { main: '0x123', ts: '1', signature: alices }, { main: alice.address, ts: '-1', signature: alices }, { main: alice.address, ts: '1', signature: '0x1234' }, { main: alice.address, ts: 1.5, signature: alices }]) {
    refusal(() => parseAccountRequest(bad), 400);
  }
});

await check('GasDrip: parses and verifies a signed drip; every signed field is bound', async () => {
  const m = { main: alice.address, to: SUB, wantWei: parseEther('0.002'), nonce: 7n, deadline: nowS + 600n };
  const signature = await signDrip(alice, m);
  const body = { main: m.main, to: m.to, wantWei: m.wantWei.toString(), nonce: '7', deadline: m.deadline.toString(), signature };
  const req = parseDripRequest(body, STATION, MAX_DRIP, NOW);
  await verifyDripRequest(req);
  // Changing any field after signing breaks the signature.
  for (const change of [{ to: SUB2 }, { wantWei: parseEther('0.003').toString() }, { nonce: '8' }, { deadline: (m.deadline + 1n).toString() }, { main: bob.address }]) {
    await refusalAsync(verifyDripRequest(parseDripRequest({ ...body, ...change }, STATION, MAX_DRIP, NOW)), 401);
  }
  // Someone else signing a drip from Alice's gas account.
  const forged = await signDrip(bob, m);
  await refusalAsync(verifyDripRequest(parseDripRequest({ ...body, signature: forged }, STATION, MAX_DRIP, NOW)), 401, /not signed by this main/);
  // A signature from another domain (another chain) doesn't count.
  const otherChain = await alice.signTypedData({ domain: { ...GAS_DOMAIN, chainId: 56 }, types: GAS_TYPES, primaryType: 'GasDrip', message: m });
  await refusalAsync(verifyDripRequest(parseDripRequest({ ...body, signature: otherChain }, STATION, MAX_DRIP, NOW)), 401);
});

await check('GasDrip: refuses bad recipients, amounts and deadlines before checking anything else', () => {
  const base = { main: alice.address, to: SUB, wantWei: '1000', nonce: '1', deadline: (nowS + 60n).toString(), signature: `0x${'11'.repeat(65)}` };
  refusal(() => parseDripRequest({ ...base, to: STATION.toLowerCase() }, STATION, MAX_DRIP, NOW), 400, /recipient/);
  refusal(() => parseDripRequest({ ...base, to: '0x0000000000000000000000000000000000000000' }, STATION, MAX_DRIP, NOW), 400, /recipient/);
  refusal(() => parseDripRequest({ ...base, wantWei: '0' }, STATION, MAX_DRIP, NOW), 400, /above 0/);
  refusal(() => parseDripRequest({ ...base, wantWei: (MAX_DRIP + 1n).toString() }, STATION, MAX_DRIP, NOW), 400, /at most/);
  assert.equal(parseDripRequest({ ...base, wantWei: MAX_DRIP.toString() }, STATION, MAX_DRIP, NOW).wantWei, MAX_DRIP);
  refusal(() => parseDripRequest({ ...base, deadline: (nowS - 1n).toString() }, STATION, MAX_DRIP, NOW), 401, /expired/);
  refusal(() => parseDripRequest({ ...base, deadline: (nowS + 1801n).toString() }, STATION, MAX_DRIP, NOW), 400, /too far/);
  for (const bad of [null, { ...base, main: 'nope' }, { ...base, nonce: '1.5' }, { ...base, wantWei: '-5' }, { ...base, signature: 'abc' }]) {
    refusal(() => parseDripRequest(bad, STATION, MAX_DRIP, NOW), 400);
  }
});

await check('top-up requests: hash and main are checked, an optional signature asks for the amount back', () => {
  const hash = H(1);
  assert.deepEqual(parseTopUpRequest({ main: alice.address.toLowerCase(), hash: hash.toUpperCase().replace('0X', '0x') }), { main: alice.address, hash });
  const withAuth = parseTopUpRequest({ main: alice.address, hash, ts: '5', signature: `0x${'11'.repeat(65)}` });
  assert.equal(withAuth.auth?.main, alice.address);
  refusal(() => parseTopUpRequest({ main: alice.address, hash: '0x1234' }), 400, /hash/);
  refusal(() => parseTopUpRequest({ main: 'x', hash }), 400);
  refusal(() => parseTopUpRequest({ main: alice.address, hash, signature: `0x${'11'.repeat(65)}` }), 400, /ts/);
});

await check('the wallet core signs the same EIP-712 domain and types (utils/src/gas.ts)', async () => {
  const core = await import('../../utils/src/gas.ts');
  assert.deepEqual(core.GAS_DOMAIN, GAS_DOMAIN);
  assert.deepEqual(core.GAS_TYPES, GAS_TYPES);
  // A drip signed the way the core signs it verifies here.
  const m = { main: alice.address, to: SUB, wantWei: 123n, nonce: core.dripNonce(), deadline: nowS + 60n };
  const signature = await alice.signTypedData(core.gasDripTyped(m));
  await verifyDripRequest(parseDripRequest({ ...m, wantWei: '123', nonce: m.nonce.toString(), deadline: Number(m.deadline), signature }, STATION, MAX_DRIP, NOW));
  const ts = nowS;
  const sig2 = await alice.signTypedData(core.gasAccountTyped(alice.address, ts));
  assert.equal(await verifyAccountRequest(parseAccountRequest({ main: alice.address, ts: Number(ts), signature: sig2 }), NOW), alice.address);
});

// ---------------------------------------------------------------- price math

await check('price math: micro-USD at the oracle price, fee rounded up, never charging less than the cost', () => {
  const bnb600 = 600n * 10n ** 8n; // $600.00000000
  assert.equal(weiToMicroUsd(parseEther('1'), bnb600), 600_000_000n);
  assert.equal(weiToMicroUsd(parseEther('0.001'), bnb600), 600_000n); // $0.60
  assert.equal(weiToMicroUsd(1n, bnb600), 1n); // dust rounds up
  assert.equal(weiToMicroUsd(0n, bnb600), 0n);
  // 0.002 tBNB + 21k gas at 2 gwei, $600, 2% fee.
  const gasWei = 21_000n * 2_000_000_000n;
  const base = weiToMicroUsd(parseEther('0.002') + gasWei, bnb600);
  assert.equal(base, 1_225_200n);
  assert.equal(dripCost(parseEther('0.002'), gasWei, bnb600, 200), base + 24_504n);
  assert.equal(dripCost(parseEther('0.002'), gasWei, bnb600, 0), base);
  assert.equal(dripCost(1n, 0n, bnb600, 200), 2n); // 1 micro-USD + a fee rounded up
  assert.throws(() => dripCost(1n, 0n, 0n, 200));
  // Only what is missing is sent.
  assert.equal(shortfall(parseEther('0.002'), parseEther('0.0005')), parseEther('0.0015'));
  assert.equal(shortfall(parseEther('0.002'), parseEther('0.002')), 0n);
  assert.equal(shortfall(parseEther('0.002'), parseEther('1')), 0n);
});

// ---------------------------------------------------------------- top-ups

await check('top-ups are credited once per transaction hash, whatever the case of the hash', () => {
  const book = new GasBook({ now: () => NOW });
  assert.deepEqual(book.credit(alice.address, H(10), 5_000_000n), { credited: true, amount: 5_000_000n, repaid: 0n });
  assert.deepEqual(book.credit(alice.address, H(10), 5_000_000n), { credited: false, amount: 5_000_000n, repaid: 0n });
  assert.deepEqual(book.credit(bob.address, H(10).toUpperCase().replace('0X', '0x') as Hex, 9n), { credited: false, amount: 5_000_000n, repaid: 0n });
  assert.equal(book.balance(alice.address), 5_000_000n);
  assert.equal(book.balance(bob.address), 0n);
  assert.equal(book.creditOf(H(10))?.main, alice.address);
  // A transfer that moved nothing (the sender was short) is recorded as 0, so it isn't decrypted again.
  assert.deepEqual(book.credit(alice.address, H(11), 0n), { credited: true, amount: 0n, repaid: 0n });
  assert.equal(book.balance(alice.address), 5_000_000n);
  const view = book.view(alice.address);
  assert.equal(view.balance, '5000000');
  assert.deepEqual(view.history.map((e) => [e.kind, e.amount]), [['topup', '0'], ['topup', '5000000']]);
});

await check('a top-up hash is verified by one request at a time', () => {
  const book = new GasBook({ now: () => NOW });
  const release = book.beginTopUp(H(20));
  refusal(() => book.beginTopUp(H(20)), 409, /being checked/);
  const other = book.beginTopUp(H(21)); // another hash goes ahead
  release();
  release(); // twice is harmless
  book.beginTopUp(H(20))();
  other();
});

// ---------------------------------------------------------------- drips

await check('drips: nonces can’t be replayed, while in flight or after, even when nothing was sent', () => {
  let now = NOW;
  const book = new GasBook({ now: () => now });
  book.credit(alice.address, H(30), 10_000_000n);
  const t = book.admitDrip(alice.address, 1n, nowS + 600n);
  refusal(() => book.admitDrip(alice.address, 1n, nowS + 600n), 409, /already used/);
  refusal(() => book.admitDrip(alice.address, 2n, nowS + 600n), 429, /in flight/); // one per account at a time
  const bobs = book.admitDrip(bob.address, 1n, nowS + 600n); // nonces are per account
  book.cancel(bobs, false);
  book.hold(t, 1_000_000n);
  book.settle(t, { cost: 900_000n, sentWei: parseEther('0.001'), to: SUB, hash: H(31) });
  refusal(() => book.admitDrip(alice.address, 1n, nowS + 600n), 409, /already used/);
  // Refused before sending: the signature is spent all the same (nobody who saw it can fire it later).
  const t2 = book.admitDrip(alice.address, 2n, nowS + 600n);
  book.cancel(t2, false);
  refusal(() => book.admitDrip(alice.address, 2n, nowS + 600n), 409, /already used/);
  book.cancel(book.admitDrip(alice.address, 5n, nowS + 600n), true); // sent but unconfirmed: spent for good
  refusal(() => book.admitDrip(alice.address, 5n, nowS + 600n), 409);
  // Used nonces are forgotten once their deadline has passed (a replay would be refused as expired anyway).
  now += 700_000;
  book.prune();
  const t3 = book.admitDrip(alice.address, 1n, BigInt(now / 1000) + 600n);
  book.cancel(t3, false);
  // A ticket can end once.
  assert.throws(() => book.settle(t3, { cost: 1n, sentWei: 1n, to: SUB, hash: H(32) }), /already ended/);
});

await check('drips: hold what a drip may cost, refuse (402) what the account can’t cover, debit the actual cost', () => {
  const book = new GasBook({ now: () => NOW });
  const empty = book.admitDrip(alice.address, 1n, nowS + 600n);
  refusal(() => book.hold(empty, 1n), 402, /top up your gas account or add BNB/i);
  book.cancel(empty, false);
  book.credit(alice.address, H(40), 2_000_000n);
  const t = book.admitDrip(alice.address, 2n, nowS + 600n);
  book.hold(t, 1_500_000n);
  assert.equal(book.available(alice.address), 500_000n);
  refusal(() => book.hold(t, 600_000n), 402); // the held part can't be spent twice
  // The actual cost is never more than what was held.
  assert.equal(book.settle(t, { cost: 9_999_999n, sentWei: 1n, to: SUB, hash: H(41) }), 1_500_000n);
  assert.equal(book.balance(alice.address), 500_000n);
  const t2 = book.admitDrip(alice.address, 3n, nowS + 600n);
  book.hold(t2, 400_000n);
  assert.equal(book.settle(t2, { cost: 123_456n, sentWei: parseEther('0.0001'), to: SUB2, hash: H(42) }), 123_456n);
  assert.equal(book.balance(alice.address), 376_544n);
  assert.equal(book.available(alice.address), 376_544n);
  const [last] = book.view(alice.address).history;
  assert.deepEqual(last, { at: NOW, kind: 'drip', amount: '123456', to: SUB2, sentWei: parseEther('0.0001').toString(), hash: H(42) });
  // A cancelled drip releases its hold.
  const t3 = book.admitDrip(alice.address, 4n, nowS + 600n);
  book.hold(t3, 300_000n);
  book.cancel(t3, true);
  assert.equal(book.available(alice.address), 376_544n);
});

await check('rate limits: per main account and global per hour; slots of drips that sent nothing come back', () => {
  let now = NOW;
  const book = new GasBook({ now: () => now, limits: { perMainPerHour: 3, perHour: 5 } });
  let nonce = 0n;
  const dl = () => BigInt(Math.floor(now / 1000)) + 600n;
  const sendOne = (main: Address) => book.cancel(book.admitDrip(main, ++nonce, dl()), true);
  for (let i = 0; i < 3; i++) sendOne(alice.address);
  refusal(() => book.admitDrip(alice.address, ++nonce, dl()), 429, /this account this hour/);
  // A refused-before-sending drip doesn't use a slot.
  book.cancel(book.admitDrip(bob.address, ++nonce, dl()), false);
  sendOne(bob.address);
  sendOne(bob.address);
  refusal(() => book.admitDrip(bob.address, ++nonce, dl()), 429, /busy this hour/); // global: 5
  now += HOUR;
  sendOne(alice.address);
  sendOne(bob.address);
});

await check('keeper reserve and the daily tBNB budget', () => {
  const reserve = parseEther('0.1');
  const gas = 100_000n * 3_000_000_000n;
  assert.equal(reserveAllows(parseEther('0.2'), reserve, parseEther('0.01'), gas), true);
  assert.equal(reserveAllows(reserve + parseEther('0.01') + gas, reserve, parseEther('0.01'), gas), true);
  assert.equal(reserveAllows(reserve + parseEther('0.01') + gas - 1n, reserve, parseEther('0.01'), gas), false);
  assert.equal(reserveAllows(parseEther('0.05'), reserve, 1n, 0n), false);

  let now = NOW;
  const book = new GasBook({ now: () => now, limits: { weiPerDay: parseEther('0.01') } });
  book.credit(alice.address, H(50), 100_000_000n);
  book.checkBudget(parseEther('0.01'));
  const t = book.admitDrip(alice.address, 1n, nowS + 600n);
  book.hold(t, 1n);
  book.settle(t, { cost: 1n, sentWei: parseEther('0.008'), to: SUB, hash: H(51) });
  assert.equal(book.budgetRoom(), parseEther('0.002'));
  refusal(() => book.checkBudget(parseEther('0.003')), 503, /share of test BNB/);
  book.checkBudget(parseEther('0.002'));
  // A drip in flight holds its part of the budget: two checked together can't both take the last of it.
  const a = book.admitDrip(alice.address, 2n, nowS + 600n);
  book.checkBudget(parseEther('0.0015'), a);
  const b = book.admitDrip(bob.address, 1n, nowS + 600n);
  refusal(() => book.checkBudget(parseEther('0.001'), b), 503, /share of test BNB/);
  book.cancel(a, false); // released when it ends
  book.checkBudget(parseEther('0.002'), b);
  book.cancel(b, false);
  // The day's sends survive a restart.
  assert.equal(new GasBook({ now: () => now, data: book.toJSON(), limits: { weiPerDay: parseEther('0.01') } }).budgetRoom(), parseEther('0.002'));
  now += 24 * HOUR;
  assert.equal(book.budgetRoom(), parseEther('0.01'));
});

// ---------------------------------------------------------------- persistence

await check('the book survives a restart (atomic file), and a damaged file is refused rather than overwritten', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gas-dry-run-'));
  try {
    const path = join(dir, 'sub', 'gas.json');
    assert.equal(readBookFile(path), undefined);
    let saves = 0;
    const save = (json: string) => {
      saves++;
      writeBookFile(path, json);
    };
    const book = new GasBook({ now: () => NOW, save });
    book.credit(alice.address, H(60), 3_000_000n);
    const t = book.admitDrip(alice.address, 99n, nowS + 600n);
    book.hold(t, 1_000_000n);
    book.settle(t, { cost: 250_000n, sentWei: parseEther('0.0004'), to: SUB, hash: H(61) });
    assert.equal(saves, 3); // the credit, the admission (its nonce), the debit
    assert.deepEqual(readdirSync(join(dir, 'sub')), ['gas.json']); // no temporary file left behind

    const again = new GasBook({ now: () => NOW, data: readBookFile(path) });
    assert.equal(again.balance(alice.address), 2_750_000n);
    assert.deepEqual(again.view(alice.address), book.view(alice.address));
    // Credits and nonces came back too: no double credit, no replay after a restart.
    assert.deepEqual(again.credit(alice.address, H(60), 3_000_000n), { credited: false, amount: 3_000_000n, repaid: 0n });
    refusal(() => again.admitDrip(alice.address, 99n, nowS + 600n), 409);
    // A drip admitted (maybe sent) but never settled before a restart: its nonce was saved on admission.
    book.admitDrip(alice.address, 100n, nowS + 600n);
    refusal(() => new GasBook({ now: () => NOW, data: readBookFile(path) }).admitDrip(alice.address, 100n, nowS + 600n), 409);
    // Large balances keep their precision.
    const rich = new GasBook({ now: () => NOW });
    rich.credit(bob.address, H(62), 2n ** 70n);
    assert.equal(new GasBook({ data: rich.toJSON() }).balance(bob.address), 2n ** 70n);

    writeFileSync(path, '{"version":1,"accounts":{"x":');
    assert.throws(() => new GasBook({ data: readBookFile(path) }));
    assert.throws(() => new GasBook({ data: '{"version":2,"accounts":{},"credited":{},"nonces":{}}' }), /version 1/);
    assert.throws(() => new GasBook({ data: JSON.stringify({ version: 1, accounts: { [alice.address]: { balance: '1.5', history: [] } }, credited: {}, nonces: {} }) }), /Malformed/);
    assert.equal(readFileSync(path, 'utf8'), '{"version":1,"accounts":{"x":'); // left as it was
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await check('history is capped per account, newest first', () => {
  const book = new GasBook({ now: () => NOW, limits: { historyMax: 3 } });
  for (let i = 1; i <= 5; i++) book.credit(alice.address, H(70 + i), BigInt(i));
  assert.deepEqual(book.view(alice.address).history.map((e) => e.amount), ['5', '4', '3']);
  assert.equal(book.balance(alice.address), 15n);
});

console.log(`\n${checks} checks passed`);

// ---------------------------------------------------------------- --chain: the HTTP handlers against BNB testnet

if (process.argv.includes('--chain')) {
  // A throwaway keeper (no BNB, so nothing can be sent) and a throwaway book: only reads reach the network.
  const keeperKey = generatePrivateKey();
  process.env.KEEPER_PRIVATE_KEY = keeperKey;
  const dir = mkdtempSync(join(tmpdir(), 'gas-dry-run-chain-'));
  process.env.GAS_DB = join(dir, 'gas.json');
  try {
    const { account } = await import('../src/config.ts');
    assert.equal(account.address, privateKeyToAccount(keeperKey).address, 'the throwaway keeper must be the one in use');
    const { gasAccount, gasDrip, gasInfo, gasTopUp } = await import('../src/gas.ts');

    await check('chain: /gas/info names the station and prices BNB from the oracle', async () => {
      const info = await gasInfo();
      assert.equal(info.station, account.address);
      assert.equal(info.enabled, true);
      assert.ok(typeof info.bnbUsd === 'number' && info.bnbUsd > 10, `BNB price ${info.bnbUsd}`);
      console.log(`    BNB $${info.bnbUsd}, fee ${info.feeBps} bps, max drip ${info.maxDripWei} wei, min top-up ${info.minTopUp}`);
    });

    await check('chain: /gas/account needs main’s signature', async () => {
      const ts = BigInt(Math.floor(Date.now() / 1000));
      const view = await gasAccount({ main: alice.address, ts: ts.toString(), signature: await signAccount(alice, alice.address, ts) });
      assert.deepEqual(view, { balance: '0', debt: '0', history: [] });
      await refusalAsync(gasAccount({ main: alice.address, ts: ts.toString(), signature: await signAccount(bob, alice.address, ts) }), 401);
    });

    await check('chain: /gas/topup refuses a transaction that is not a transfer to the station', async () => {
      // A real, mined transaction that is not a cUSDC transfer to this station.
      const { publicClient } = await import('../src/config.ts');
      let hash: Hex | undefined;
      for (let back = 0n; !hash; back++) {
        const latest = await publicClient.getBlockNumber();
        hash = (await publicClient.getBlock({ blockNumber: latest - back })).transactions[0] as Hex | undefined;
      }
      await refusalAsync(gasTopUp({ main: alice.address, hash }), 400, /not a cUSDC transfer/);
      await refusalAsync(gasTopUp({ main: alice.address, hash: H(1) }), 409, /not mined/);
    });

    await check('chain: /gas/drip checks the signature, then refuses an empty gas account with 402 (nothing sent)', async () => {
      const deadline = BigInt(Math.floor(Date.now() / 1000)) + 600n;
      const m = { main: alice.address, to: privateKeyToAccount(generatePrivateKey()).address, wantWei: parseEther('0.001'), nonce: 1n, deadline };
      const body = { ...m, wantWei: m.wantWei.toString(), nonce: '1', deadline: deadline.toString() };
      await refusalAsync(gasDrip({ ...body, signature: await signDrip(bob, m) }), 401);
      await refusalAsync(gasDrip({ ...body, signature: await signDrip(alice, m) }), 402, /top up your gas account/i);
      // Refused before sending, but a signed drip is used once: the same one again is refused.
      await refusalAsync(gasDrip({ ...body, signature: await signDrip(alice, m) }), 409, /already used/);
      // A recipient that already holds enough gets nothing, and pays nothing.
      // (The WBNB contract holds plenty of tBNB.)
      const rich = { ...m, to: getAddress(ASSETS.BNB.underlying), nonce: 2n, wantWei: 1n };
      const res = await gasDrip({ ...rich, wantWei: '1', nonce: '2', deadline: deadline.toString(), signature: await signDrip(alice, rich) });
      assert.deepEqual(res, { hash: null, sentWei: '0', cost: '0', balance: '0' });
    });
    console.log(`\n${checks} checks passed (with --chain)`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
