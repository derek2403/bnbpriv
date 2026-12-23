// Dry run of sponsored execution (POST /sponsor/execute), without the keeper's key, the RPC or a real clock:
//   node scripts/sponsor-dry-run.ts           the rules: request parsing, the batch signature, fee math, rate limits,
//                                             the gas account's GasSponsor payment, the 6M gas cap and the
//                                             machine-readable error codes the app acts on
//   node scripts/sponsor-dry-run.ts --chain   also the handlers against BNB testnet, with a throwaway keeper that
//                                             holds no BNB (reads and simulations only: nothing can be sent), and the
//                                             EIP-712 digest checked against the deployed SnapSubAccount
// Signatures are made with throwaway keys generated here.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ASSETS } from '@snap/utils';
import { snapSubAccountAbi } from '@snap/utils/generated/abis';
import {
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  encodeErrorResult,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  HttpRequestError,
  maxUint256,
  parseAbi,
  parseEther,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { RequestError } from '../src/errors.ts';
import { GAS_DOMAIN, GAS_SPONSOR_TYPES, GasBook, parseSponsorPayment, verifySponsorPayment } from '../src/gasBook.ts';
import {
  AUTH_GAS,
  BATCH_TYPES,
  batchDigest,
  batchDomain,
  chargedGas,
  checkGas,
  DEFAULT_MAX_GAS,
  failureOf,
  firstFailing,
  gasLimitFor,
  IN_FLIGHT_RETRY_MS,
  LossBudget,
  MAX_CALLS,
  maxGasFrom,
  microUsdToUnits,
  parseCalls,
  parseSponsorRequest,
  PER_CALL_OVERHEAD,
  SIGNED_OVERHEAD,
  SponsorBook,
  verifyBatch,
  wouldFail,
  type Batch,
} from '../src/sponsorRules.ts';

const KEEPER: Address = '0x000000000000000000000000000000000000dEaD';
const HOUR = 3_600_000;
const NOW = 1_800_000_000_000;
const nowS = BigInt(NOW / 1000);
const sub = privateKeyToAccount(generatePrivateKey());
const main = privateKeyToAccount(generatePrivateKey());
const mallory = privateKeyToAccount(generatePrivateKey());
const USDC = getAddress(ASSETS.USDC.underlying!);

/** A RequestError with this status, message and (each key of `details`) these reply fields. */
const isRefusal = (e: unknown, status: number, match?: RegExp, details?: Record<string, unknown>) =>
  e instanceof RequestError &&
  e.status === status &&
  (!match || match.test(e.message)) &&
  Object.entries(details ?? {}).every(([k, v]) => {
    assert.deepEqual(e.details?.[k], v, `${k} of "${e.message}"`);
    return true;
  });
const refusal = (fn: () => unknown, status: number, match?: RegExp, details?: Record<string, unknown>) => assert.throws(fn, (e: unknown) => isRefusal(e, status, match, details));
const refusalAsync = (p: Promise<unknown>, status: number, match?: RegExp, details?: Record<string, unknown>) =>
  assert.rejects(p, (e: unknown) => isRefusal(e, status, match, details));

let checks = 0;
const check = async (name: string, fn: () => void | Promise<void>) => {
  await fn();
  checks++;
  console.log(`ok  ${name}`);
};

const transfer = (to: Address, amount: bigint) => ({ target: USDC, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, amount] }) });
const signBatch = (who: typeof sub, address: Address, batch: Batch) =>
  who.signTypedData({ domain: batchDomain(address), types: BATCH_TYPES, primaryType: 'Batch', message: batch });
/** The JSON an app posts (numbers as strings). */
const toBody = (address: Address, batch: Batch, signature: Hex, extra: Record<string, unknown> = {}) => ({
  address,
  batch: {
    calls: batch.calls.map((c) => ({ target: c.target, value: c.value.toString(), data: c.data })),
    submitter: batch.submitter,
    feeToken: batch.feeToken,
    maxFee: batch.maxFee.toString(),
    nonce: batch.nonce.toString(),
    deadline: batch.deadline.toString(),
  },
  signature,
  ...extra,
});
const aBatch = (over: Partial<Batch> = {}): Batch => ({
  calls: [transfer(mallory.address, 1_000_000n)],
  submitter: KEEPER,
  feeToken: USDC,
  maxFee: 500_000n,
  nonce: 7n,
  deadline: nowS + 600n,
  ...over,
});

// ---------------------------------------------------------------- requests and signatures

await check('parses a signed batch and accepts the address’s own signature', async () => {
  const batch = aBatch();
  const body = toBody(sub.address, batch, await signBatch(sub, sub.address, batch));
  const req = parseSponsorRequest(JSON.parse(JSON.stringify(body)), KEEPER, NOW);
  assert.deepEqual(req.batch, { ...batch, calls: batch.calls.map((c) => ({ ...c, data: c.data.toLowerCase() })) });
  assert.equal(await verifyBatch(req), batchDigest(sub.address, batch));
  // A submitter of zero (anyone) is refused: someone copying it from the mempool could send it first and take the fee.
  const open = aBatch({ submitter: zeroAddress });
  refusal(() => parseSponsorRequest(toBody(sub.address, open, '0x'.padEnd(132, '1') as Hex), KEEPER, NOW), 400, /must name the sponsor/);
});

await check('refuses another signer, a changed batch, a signature for another address or chain', async () => {
  const batch = aBatch();
  const good = await signBatch(sub, sub.address, batch);
  const parse = (b: unknown) => parseSponsorRequest(b, KEEPER, NOW);
  await refusalAsync(verifyBatch(parse(toBody(sub.address, batch, await signBatch(mallory, sub.address, batch)))), 401, /not signed by this address/);
  for (const changed of [aBatch({ maxFee: 5_000_000n }), aBatch({ calls: [transfer(mallory.address, 99_000_000n)] }), aBatch({ feeToken: zeroAddress }), aBatch({ nonce: 8n })]) {
    await refusalAsync(verifyBatch(parse(toBody(sub.address, changed, good))), 401);
  }
  // The same key signing for another of its addresses (the domain's verifying contract) or another chain.
  await refusalAsync(verifyBatch(parse(toBody(sub.address, batch, await signBatch(sub, mallory.address, batch)))), 401);
  const otherChain = await sub.signTypedData({ domain: { ...batchDomain(sub.address), chainId: 56 }, types: BATCH_TYPES, primaryType: 'Batch', message: batch });
  await refusalAsync(verifyBatch(parse(toBody(sub.address, batch, otherChain))), 401);
  // Presented for another address, the address's own signature fails too.
  await refusalAsync(verifyBatch(parse(toBody(mallory.address, batch, good))), 401);
});

await check('refuses malformed requests, another submitter, a deadline too soon, too many calls', async () => {
  const batch = aBatch();
  const sig = await signBatch(sub, sub.address, batch);
  const body = toBody(sub.address, batch, sig);
  const parse = (b: unknown) => () => parseSponsorRequest(b, KEEPER, NOW);
  refusal(parse(null), 400);
  refusal(parse({ ...body, address: '0x1234' }), 400, /address/);
  refusal(parse({ ...body, signature: '0xabcd' }), 400, /signature/);
  refusal(parse({ ...body, batch: { ...body.batch, calls: [] } }), 400, /at least one call/);
  refusal(parse({ ...body, batch: { ...body.batch, calls: Array(MAX_CALLS + 1).fill(body.batch.calls[0]) } }), 400, /at most/, { code: 'too-many-calls', maxCalls: MAX_CALLS });
  assert.equal(parseCalls(Array(MAX_CALLS).fill(body.batch.calls[0])).length, 16, '16 calls are fine');
  refusal(parse({ ...body, batch: { ...body.batch, calls: [{ ...body.batch.calls[0], data: '0x123' }] } }), 400, /data/);
  refusal(parse({ ...body, batch: { ...body.batch, calls: [{ ...body.batch.calls[0], value: '-1' }] } }), 400, /value/);
  refusal(parse({ ...body, batch: { ...body.batch, nonce: 'x' } }), 400, /nonce/);
  refusal(parse({ ...body, batch: { ...body.batch, submitter: mallory.address } }), 400, /must name the sponsor/);
  refusal(parse({ ...body, batch: { ...body.batch, deadline: (nowS + 10n).toString() } }), 401, /Deadline/);
  refusal(parse({ ...body, batch: { ...body.batch, deadline: (nowS - 10n).toString() } }), 401, /Deadline/);
});

// ---------------------------------------------------------------- fees

await check('fee math: USDC is micro-USD one for one, WBNB at the BNB price, always rounded up', () => {
  assert.equal(microUsdToUnits(123_456n, 6, 100_000_000n), 123_456n);
  // 1 USD of WBNB at 600 USD: 1/600 BNB, rounded up to the wei.
  assert.equal(microUsdToUnits(1_000_000n, 18, 600n * 10n ** 8n), 1_666_666_666_666_667n);
  assert.equal(microUsdToUnits(1n, 18, 600n * 10n ** 8n), 1_666_666_667n);
  assert.equal(microUsdToUnits(0n, 6, 100_000_000n), 0n);
  assert.throws(() => microUsdToUnits(1n, 6, 0n));
  // What a batch is charged for, and sent with: over the estimate, plus an authorization's 25k.
  assert.equal(chargedGas(100_000n, false), 115_000n);
  assert.equal(chargedGas(100_000n, true), 140_000n);
  assert.equal(gasLimitFor(100_000n, true), 155_000n);
});

// ---------------------------------------------------------------- limits

await check('limits: one in flight per address, per address and global per hour, given back when nothing was sent', () => {
  let now = NOW;
  const book = new SponsorBook({ perAddressPerHour: 2, perHour: 3 }, () => now);
  const a = sub.address;
  const b = mallory.address;
  const r1 = book.admit(a);
  refusal(() => book.admit(a), 429, /in flight/);
  r1(false); // sent: the slot is used
  const r2 = book.admit(a);
  r2(true); // refused before sending: given back
  book.admit(a)(false);
  refusal(() => book.admit(a), 429, /this address this hour/);
  book.admit(b)(false);
  refusal(() => book.admit(main.address), 429, /busy this hour/);
  now += HOUR;
  book.admit(a)(false);
  book.refuse(b);
  refusal(() => book.admit(b), 403, /no longer sponsored/, { code: 'refused' });
});

await check('limits answer machine-readable codes: in-flight (retry in 10 s), rate-limited (with retryAt), loss-budget', () => {
  let now = NOW;
  const book = new SponsorBook({ perAddressPerHour: 1, perHour: 2 }, () => now);
  const r = book.admit(sub.address);
  refusal(() => book.admit(sub.address), 429, /in flight/, { code: 'in-flight', retryAt: NOW + IN_FLIGHT_RETRY_MS });
  r(false);
  now += 1_000;
  refusal(() => book.admit(sub.address), 429, /this address this hour/, { code: 'rate-limited', retryAt: NOW + HOUR });
  book.admit(mallory.address)(false);
  refusal(() => book.admit(main.address), 429, /busy this hour/, { code: 'rate-limited', retryAt: NOW + HOUR });
  const losses = new LossBudget([{ windowMs: HOUR, wei: 10n }], () => now);
  refusal(() => losses.hold(11n), 503, /paused/, { code: 'loss-budget' });
});

// ---------------------------------------------------------------- the gas cap and simulation errors

await check('gas cap: 6M by default, SPONSOR_MAX_GAS wins; a 2-token and a 4-token move back fit, 5 tokens get too-much-gas', () => {
  assert.equal(DEFAULT_MAX_GAS, 6_000_000n);
  assert.equal(maxGasFrom(undefined), 6_000_000n);
  assert.equal(maxGasFrom(''), 6_000_000n);
  assert.equal(maxGasFrom('3000000'), 3_000_000n);
  assert.throws(() => maxGasFrom('3e6'));
  assert.throws(() => maxGasFrom('-1'));
  // Gas per token inside one batch, from the accounts live run's receipts (spec §1.9): approve 47k + wrap 377k +
  // setOperator 51k + relay deposit 697k, less the 21k base each paid as its own transaction.
  const perToken = 47_000n + 377_000n + 51_000n + 697_000n - 4n * 21_000n;
  // What /sponsor/quote charges for a first batch (simulating execute: SIGNED_OVERHEAD and PER_CALL_OVERHEAD added).
  const quoteGas = (tokens: bigint) => chargedGas(21_000n + tokens * perToken + SIGNED_OVERHEAD + PER_CALL_OVERHEAD * 4n * tokens, true);
  // What /sponsor/execute charges (its own estimate of executeSigned, plus the fee transfer).
  const executeGas = (tokens: bigint) => chargedGas(21_000n + tokens * perToken + SIGNED_OVERHEAD + 40_000n, true);
  for (const tokens of [1n, 2n, 3n, 4n]) {
    checkGas(quoteGas(tokens), DEFAULT_MAX_GAS);
    checkGas(executeGas(tokens), DEFAULT_MAX_GAS);
  }
  console.log(`      charged gas by tokens moved back: ${[1n, 2n, 3n, 4n, 5n].map((t) => `${t}: ${(Number(quoteGas(t)) / 1e6).toFixed(2)}M`).join(', ')} (cap ${Number(DEFAULT_MAX_GAS) / 1e6}M)`);
  // 3 tokens didn't fit the old 3M cap; 5 don't fit 6M (the app splits them between tokens).
  refusal(() => checkGas(quoteGas(3n), 3_000_000n), 400, /at most 3000000/, { code: 'too-much-gas', maxGas: '3000000' });
  refusal(() => checkGas(quoteGas(5n), DEFAULT_MAX_GAS), 400, /the sponsor pays at most 6000000/, { code: 'too-much-gas', gas: quoteGas(5n).toString(), maxGas: '6000000' });
  checkGas(DEFAULT_MAX_GAS, DEFAULT_MAX_GAS); // exactly the cap passes
  assert.equal(chargedGas(0n, true), AUTH_GAS);
});

await check('simulation errors: would-fail names the call (CallFailed, NoCode), the reason, or null for the fee; node failures are not reverts', async () => {
  const tokenErrors = parseAbi(['error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)']);
  const insufficient = encodeErrorResult({ abi: tokenErrors, errorName: 'ERC20InsufficientBalance', args: [sub.address, 1n, 2n] });
  /** The error viem throws for a reverted simulation of `functionName` on SnapSubAccount, with revert data `data`. */
  const reverted = (data: Hex, functionName = 'executeSigned') =>
    new ContractFunctionExecutionError(new ContractFunctionRevertedError({ abi: snapSubAccountAbi, data, functionName }), { abi: snapSubAccountAbi, functionName, args: [] });
  const callFailed = (i: bigint, inner: Hex) => encodeErrorResult({ abi: snapSubAccountAbi, errorName: 'CallFailed', args: [i, inner] });
  const reasonString = encodeErrorResult({ abi: parseAbi(['error Error(string)']), errorName: 'Error', args: ['Pancake: K'] });

  assert.deepEqual(failureOf(reverted(callFailed(1n, insufficient))), { text: `call 1 reverted: ERC20InsufficientBalance(${sub.address}, 1, 2)`, call: 1, revert: true });
  assert.deepEqual(failureOf(reverted(callFailed(0n, '0x'))), { text: 'call 0 reverted without a reason (or ran out of BNB for its value)', call: 0, revert: true });
  assert.equal(failureOf(reverted(callFailed(3n, reasonString))).text, 'call 3 reverted: Pancake: K');
  const noCode = failureOf(reverted(encodeErrorResult({ abi: snapSubAccountAbi, errorName: 'NoCode', args: [2n, mallory.address] })));
  assert.deepEqual([noCode.call, noCode.text], [2, `call 2 reverted: no contract at ${mallory.address}`]);
  // execute() (quotes) passes a call's error on as it was: no index (the quote finds it by bisection).
  assert.deepEqual(failureOf(reverted(insufficient, 'execute')), { text: `ERC20InsufficientBalance(${sub.address}, 1, 2)`, call: null, revert: true });
  assert.deepEqual(failureOf(reverted(reasonString, 'execute')), { text: 'Pancake: K', call: null, revert: true });
  // SnapSubAccount's own checks: named, for the app (NonceUsed: the batch already ran).
  const used = failureOf(reverted(encodeErrorResult({ abi: snapSubAccountAbi, errorName: 'NonceUsed', args: [7n] })));
  assert.deepEqual([used.call, used.errorName, used.text], [null, 'NonceUsed', 'NonceUsed(7)']);
  // An RPC failure says nothing about the batch.
  const down = failureOf(new ContractFunctionExecutionError(new HttpRequestError({ url: 'http://node.invalid', status: 502 }), { abi: snapSubAccountAbi, functionName: 'execute', args: [] }));
  assert.equal(down.revert, false);
  assert.equal(down.call, null);

  // The reply: 400 { code: 'would-fail', call, reason }, the message as the apps' error mappers match it.
  const e = wouldFail('call 1 reverted: Pancake: K', 1);
  assert.equal(e.status, 400);
  assert.equal(e.message, 'The batch would fail: call 1 reverted: Pancake: K');
  assert.deepEqual(e.details, { code: 'would-fail', call: 1, reason: 'call 1 reverted: Pancake: K' });
  assert.deepEqual(wouldFail('x', null, { fee: true }).details, { code: 'would-fail', call: null, reason: 'x', fee: true });
});

await check('bisection finds the failing call of 16 in at most 4 more simulations', async () => {
  for (const n of [1, 2, 3, 7, 16]) {
    for (let bad = 0; bad < n; bad++) {
      let asked = 0;
      const found = await firstFailing(n, async (m) => {
        asked++;
        assert.ok(m >= 1 && m < n, 'never asks for the whole batch (known to fail) or nothing');
        return m > bad;
      });
      assert.equal(found, bad, `n ${n}, bad ${bad}`);
      assert.ok(asked <= Math.ceil(Math.log2(n)), `n ${n}: ${asked} simulations`);
    }
  }
});

await check('loss budget: on-chain-fee batches hold their worst case; what reverts stays counted per hour and per day', () => {
  let now = NOW;
  const DAY = 24 * HOUR;
  const losses = new LossBudget([{ windowMs: HOUR, wei: 1_000n }, { windowMs: DAY, wei: 2_500n }], () => now);
  const ran = losses.hold(600n);
  assert.equal(losses.room(), 400n);
  refusal(() => losses.hold(500n), 503, /paused/);
  ran(0n); // it ran: nothing lost
  ran(999n); // settling twice changes nothing
  assert.equal(losses.room(), 1_000n);
  losses.hold(600n)(600n); // reverted: lost
  losses.hold(300n)(300n);
  refusal(() => losses.hold(200n), 503);
  now += HOUR; // the hour has room again, the day counts 900
  losses.hold(1_000n)(1_000n);
  now += HOUR;
  losses.hold(600n)(600n); // the day: 2,500 lost
  refusal(() => losses.hold(1n), 503);
  now += DAY;
  assert.equal(losses.room(), 1_000n);
});

// ---------------------------------------------------------------- the gas account

await check('gas account: a GasSponsor payment by main for this batch only; nonces shared with drips; charged as "sponsor"', async () => {
  const batch = aBatch({ feeToken: zeroAddress, maxFee: 0n });
  const digest = batchDigest(sub.address, batch);
  const pay = { main: main.address, account: sub.address, batch: digest, maxCost: 50_000n, nonce: 11n, deadline: nowS + 600n };
  const signPay = (who: typeof main, m: typeof pay) => who.signTypedData({ domain: GAS_DOMAIN, types: GAS_SPONSOR_TYPES, primaryType: 'GasSponsor', message: m });
  const body = (m: typeof pay, signature: Hex) => ({ main: m.main, maxCost: m.maxCost.toString(), nonce: m.nonce.toString(), deadline: m.deadline.toString(), signature });

  const p = parseSponsorPayment(body(pay, await signPay(main, pay)), sub.address, digest, NOW);
  await verifySponsorPayment(p);
  // Another key, another batch, another account, another cap: refused.
  await refusalAsync(verifySponsorPayment(parseSponsorPayment(body(pay, await signPay(mallory, pay)), sub.address, digest, NOW)), 401);
  const other = batchDigest(sub.address, { ...batch, nonce: 8n });
  await refusalAsync(verifySponsorPayment(parseSponsorPayment(body(pay, await signPay(main, pay)), sub.address, other, NOW)), 401);
  await refusalAsync(verifySponsorPayment(parseSponsorPayment(body(pay, await signPay(main, pay)), mallory.address, digest, NOW)), 401);
  await refusalAsync(verifySponsorPayment(parseSponsorPayment({ ...body(pay, await signPay(main, pay)), maxCost: '999999' }, sub.address, digest, NOW)), 401);
  refusal(() => parseSponsorPayment(body({ ...pay, deadline: nowS - 1n }, '0x'.padEnd(132, '1') as Hex), sub.address, digest, NOW), 401, /expired/);
  refusal(() => parseSponsorPayment(body({ ...pay, deadline: nowS + 3_600n }, '0x'.padEnd(132, '1') as Hex), sub.address, digest, NOW), 400, /too far/);
  refusal(() => parseSponsorPayment(undefined, sub.address, digest, NOW), 400, /gasAccount/);

  // The book: hold, settle as a sponsored batch (no BNB sent), and the nonce is then spent for drips too.
  const book = new GasBook({ now: () => NOW });
  book.credit(main.address, `0x${'ab'.repeat(32)}`, 1_000_000n);
  const ticket = book.admitDrip(p.main, p.nonce, p.deadline);
  book.hold(ticket, 40_000n);
  assert.equal(book.available(main.address), 960_000n);
  book.settle(ticket, { cost: 12_345n, sentWei: 0n, to: sub.address, hash: `0x${'cd'.repeat(32)}` }, 'sponsor');
  assert.equal(book.balance(main.address), 987_655n);
  const entry = book.view(main.address).history[0]!;
  assert.equal(entry.kind, 'sponsor');
  assert.equal(entry.sentWei, '0');
  assert.equal(entry.to, sub.address);
  refusal(() => book.admitDrip(main.address, 11n, p.deadline), 409, /already used/);
  // An empty gas account can't hold a cost: 402.
  const t2 = book.admitDrip(mallory.address, 1n, p.deadline);
  refusal(() => book.hold(t2, 1n), 402);
  book.cancel(t2, false);
});

console.log(`\n${checks} checks passed`);

// ---------------------------------------------------------------- --chain: the handlers against BNB testnet

if (process.argv.includes('--chain')) {
  // A throwaway keeper holding no BNB: every send is refused before it reaches the network.
  process.env.KEEPER_PRIVATE_KEY = generatePrivateKey();
  const dir = mkdtempSync(join(tmpdir(), 'sponsor-dry-run-chain-'));
  process.env.GAS_DB = join(dir, 'gas.json');
  try {
    const { account, publicClient } = await import('../src/config.ts');
    const { currentDelegate } = await import('../src/delegation.ts');
    const { sponsorExecute, sponsorInfo, sponsorQuote } = await import('../src/sponsor.ts');
    const { snapSubAccountAbi } = await import('@snap/utils/generated/abis');
    assert.equal(await publicClient.getBalance({ address: account.address }), 0n, 'the throwaway keeper holds nothing');

    await check('chain: the EIP-712 digest matches SnapSubAccount.batchDigest on its own deployment', async () => {
      const batch = aBatch({ nonce: 123n, calls: [transfer(mallory.address, 5n), { target: mallory.address, value: parseEther('0.1'), data: '0x' }] });
      const onChain = await publicClient.readContract({ address: currentDelegate!, abi: snapSubAccountAbi, functionName: 'batchDigest', args: [batch] });
      assert.equal(onChain, batchDigest(currentDelegate!, batch));
    });

    await check('chain: /sponsor/info names the code, the sponsor and the fee per gas in USDC and WBNB', async () => {
      const info = await sponsorInfo();
      assert.equal(info.enabled, true);
      assert.equal(info.code, currentDelegate);
      assert.equal(info.sponsor, account.address);
      assert.deepEqual(info.feeTokens.map((t) => t.symbol), ['USDC', 'WBNB']);
      assert.equal(info.maxGas, (process.env.SPONSOR_MAX_GAS ? BigInt(process.env.SPONSOR_MAX_GAS) : 6_000_000n).toString());
      assert.equal(info.maxCalls, 16);
      for (const t of info.feeTokens) assert.ok(t.perMillionGas && BigInt(t.perMillionGas) > 0n, `${t.symbol} priced`);
      console.log(`      gas price ${info.gasPriceWei} wei, BNB ${info.bnbUsd} USD, per 1M gas: ${info.feeTokens.map((t) => `${t.perMillionGas} ${t.symbol} units`).join(', ')}, gas account ${info.gasAccountPerMillionGas} micro-USD`);
    });

    const fresh = privateKeyToAccount(generatePrivateKey());
    await check('chain: /sponsor/quote simulates a fresh address as if delegated, and explains a failing call', async () => {
      const approve = { target: USDC, value: '0', data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [mallory.address, maxUint256] }) };
      const q = await sponsorQuote({ address: fresh.address, calls: [approve] });
      assert.equal(q.needsAuthorization, true);
      assert.equal(q.authorizationNonce, 0);
      assert.ok(BigInt(q.gas) > 25_000n);
      console.log(`      approve from a fresh address: ${q.gas} gas, ${q.fees.map((f) => `${f.fee} ${f.symbol} units`).join(', ')}`);
      const spend = { ...approve, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [mallory.address, 1n] }) };
      await refusalAsync(sponsorQuote({ address: fresh.address, calls: [spend] }), 400, /would fail: call 0 reverted: ERC20InsufficientBalance/, { code: 'would-fail', call: 0 });
      // Which call fails, found by bisection (execute passes the call's error on without its index).
      const five = [approve, approve, approve, spend, approve];
      await refusalAsync(sponsorQuote({ address: fresh.address, calls: five }), 400, /would fail: call 3 reverted: ERC20InsufficientBalance/, { code: 'would-fail', call: 3 });
      // Data to an address with no code: execute (OpenZeppelin Address) refuses it, as executeSigned does (NoCode).
      const nowhere = { target: privateKeyToAccount(generatePrivateKey()).address, value: '0', data: '0x12345678' };
      await refusalAsync(sponsorQuote({ address: fresh.address, calls: [approve, nowhere] }), 400, /would fail: call 1 reverted: AddressEmptyCode/, { code: 'would-fail', call: 1 });
      // A plain transfer (no data) to an address without code is fine, as in executeSigned (execute alone refuses it).
      const plain = await sponsorQuote({ address: fresh.address, calls: [approve, { target: nowhere.target, value: '0', data: '0x' }] });
      assert.ok(BigInt(plain.gas) > BigInt(q.gas), 'the plain transfer adds gas');
      // Without any BNB, a transfer with value fails (the account pays value itself).
      await refusalAsync(sponsorQuote({ address: fresh.address, calls: [{ target: nowhere.target, value: '1', data: '0x' }] }), 400, /would fail: call 0 reverted: InsufficientBalance\(0, 1\)/, { code: 'would-fail', call: 0 });
      await refusalAsync(sponsorQuote({ address: fresh.address, calls: Array(17).fill(approve) }), 400, /at most 16/, { code: 'too-many-calls' });
    });

    await check('chain: /sponsor/execute checks the order and the authorization, simulates, and refuses to pay without BNB', async () => {
      const deadline = BigInt(Math.floor(Date.now() / 1000)) + 600n;
      const approve = { target: USDC, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [mallory.address, 1n] }) };
      const batch: Batch = { calls: [approve], submitter: account.address, feeToken: zeroAddress, maxFee: 0n, nonce: 1n, deadline };
      const signature = await signBatch(fresh, fresh.address, batch);
      const authorization = await fresh.signAuthorization({ chainId: 97, contractAddress: currentDelegate!, nonce: 0 });
      const auth = { ...authorization, chainId: 97, nonce: 0, yParity: authorization.yParity };
      // A gas-account batch needs the main key's payment.
      await refusalAsync(sponsorExecute(toBody(fresh.address, batch, signature)), 400, /gasAccount/);
      // No authorization for an address that doesn't run SnapSubAccount yet; one to other code, or for another nonce.
      const paid = { ...batch, feeToken: USDC, maxFee: 1_000_000n, nonce: 9n };
      const paidSig = await signBatch(fresh, fresh.address, paid);
      await refusalAsync(sponsorExecute(toBody(fresh.address, paid, paidSig)), 400, /authorization/);
      const wrongCode = await fresh.signAuthorization({ chainId: 97, contractAddress: USDC, nonce: 0 });
      await refusalAsync(sponsorExecute(toBody(fresh.address, paid, paidSig, { authorization: wrongCode })), 400, /wrong code/);
      const wrongNonce = await fresh.signAuthorization({ chainId: 97, contractAddress: currentDelegate!, nonce: 1 });
      await refusalAsync(sponsorExecute(toBody(fresh.address, paid, paidSig, { authorization: wrongNonce })), 400, /nonce/);
      // A fee token the sponsor doesn't take.
      const odd = { ...batch, feeToken: mallory.address, maxFee: 1n };
      await refusalAsync(sponsorExecute(toBody(fresh.address, odd, await signBatch(fresh, fresh.address, odd), { authorization: auth })), 400, /takes fees in/);
      // On-chain USDC fee from an address with no USDC: the simulation with the fee fails.
      const usdcFee = { ...batch, feeToken: USDC, maxFee: 1_000_000n, nonce: 2n };
      await refusalAsync(sponsorExecute(toBody(fresh.address, usdcFee, await signBatch(fresh, fresh.address, usdcFee), { authorization: auth })), 400, /would fail: it can't pay its fee .*ERC20InsufficientBalance/, {
        code: 'would-fail',
        call: null,
        fee: true,
      });
      // A failing call in the batch itself: named by executeSigned's CallFailed.
      const failing = { ...usdcFee, nonce: 4n, calls: [approve, transfer(mallory.address, 1n)] };
      await refusalAsync(sponsorExecute(toBody(fresh.address, failing, await signBatch(fresh, fresh.address, failing), { authorization: auth })), 400, /would fail: call 1 reverted: ERC20InsufficientBalance/, {
        code: 'would-fail',
        call: 1,
      });
      // A cap below the cost: 402 with the fee it needs.
      const cheap = { ...usdcFee, maxFee: 1n, nonce: 3n };
      await refusalAsync(sponsorExecute(toBody(fresh.address, cheap, await signBatch(fresh, fresh.address, cheap), { authorization: auth })), 402, /fee cap is too low/, { code: 'fee-cap' });
      // Gas account: an empty one is refused (402) after every check passed; nothing is sent.
      const digest = batchDigest(fresh.address, batch);
      const pay = { main: main.address, account: fresh.address, batch: digest, maxCost: 1_000_000n, nonce: 5n, deadline };
      const paySig = await main.signTypedData({ domain: GAS_DOMAIN, types: GAS_SPONSOR_TYPES, primaryType: 'GasSponsor', message: pay });
      const gasAccount = { main: main.address, maxCost: '1000000', nonce: '5', deadline: deadline.toString(), signature: paySig };
      await refusalAsync(sponsorExecute(toBody(fresh.address, batch, signature, { authorization: auth, gasAccount })), 402, /gas account is too low/, { code: 'gas-account-low' });
      assert.equal(await publicClient.getTransactionCount({ address: account.address }), 0, 'nothing was sent');
    });
    console.log(`\n${checks} checks passed (with --chain)`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
process.exit(0);
