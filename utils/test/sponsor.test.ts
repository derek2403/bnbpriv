// Sponsored sending for accounts (EIP-7702): the payer table, the batch the backend gets (its signature, digest and
// authorization), the fallbacks on each error, splitting at group boundaries, a 2-token move back as one batch, and a
// BNB payout unwrapped with the fee left in WBNB. No network: a fake backend and fake clients.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  custom,
  encodeEventTopics,
  erc20Abi,
  getAddress,
  hashTypedData,
  parseAbi,
  parseTransaction,
  recoverAddress,
  recoverTypedDataAddress,
  zeroAddress,
  type Hex,
  type PublicClient,
} from 'viem';

import { batchDigest as backendDigest, BATCH_TYPES as BACKEND_TYPES } from '../../backend/src/sponsorRules.ts';
import { NoFeePayerError, noFeePayerText, type NetworkFee, type SignRequest } from '../src/api.ts';
import { ASSETS, relayOf } from '../src/chain.ts';
import { createGate } from '../src/confirm.ts';
import { GAS_DOMAIN } from '../src/gas.ts';
import { snapRelayAbi } from '../src/generated/abis.ts';
import { createKeys, memoryStore } from '../src/keys.ts';
import type { LiveModuleDeps } from '../src/live/deps.ts';
import { createRelay, type StoredTicket } from '../src/live/relay.ts';
import { createMockProtocolContext } from '../src/protocols/mock-context.ts';
import { choosePayer, createSponsor, groupsOf, parseSponsorInfo, scaleQuote, sumQuotes, type Quote } from '../src/live/sponsor.ts';
import {
  BATCH_TYPES,
  batchDomain,
  batchGas,
  BUNDLED_SUB_ACCOUNT,
  callGas,
  feeText,
  GAS_SPONSOR_TYPES,
  networkFee,
  splitGroups,
} from '../src/sponsor.ts';

// The standard Hardhat test phrase: public, never use it for real funds.
const PHRASE = 'test test test test test test test test test test test junk';
const SPONSOR = getAddress('0x92c7aa46DBF0CC9C6D77782C579f8c2f77E41028');
const USDC = getAddress(ASSETS.USDC!.underlying);
const WBNB = getAddress(ASSETS.BNB!.underlying);
const ROUTER = getAddress('0xD99D1c33F9fC3444f8101754aBC46c52416550D1');
const HASH = `0x${'ab'.repeat(32)}` as Hex;
const OTHER_CODE = getAddress('0x1111111111111111111111111111111111111111');

const INFO = {
  enabled: true, code: BUNDLED_SUB_ACCOUNT, sponsor: SPONSOR, feeBps: 200, maxGas: '6000000', maxCalls: 16, gasPriceWei: '200000000',
  feeTokens: [
    { symbol: 'USDC', address: USDC, decimals: 6, perMillionGas: '150000' },
    { symbol: 'WBNB', address: WBNB, decimals: 18, perMillionGas: '250000000000000' },
  ],
  gasAccountPerMillionGas: '150000',
};
const QUOTE = (needsAuthorization = true) => ({
  gas: '400000', gasPriceWei: '200000000', needsAuthorization, authorizationNonce: needsAuthorization ? 0 : null,
  fees: [
    { symbol: 'USDC', token: USDC, decimals: 6, fee: '60000', suggestedMaxFee: '120000' },
    { symbol: 'WBNB', token: WBNB, decimals: 18, fee: '100000000000000', suggestedMaxFee: '200000000000000' },
  ],
  gasAccountCost: '60000', suggestedMaxCost: '120000',
});

type Answer = { status: number; body: Record<string, unknown> } | 'drop';

/** A fake world: the backend (scripted execute answers), the account's balances and code, and the clients. */
async function world(o: { usdc?: bigint; wbnb?: bigint; native?: bigint; info?: Record<string, unknown>; autoGas?: boolean; gasBalance?: bigint; gasBalanceRead?: () => Promise<bigint | undefined>; execute?: Answer[]; quote?: Answer[]; nonceUsedAfter?: number; maxCalls?: number; nonceRead?: () => Promise<boolean>; code?: Hex; gasStation?: boolean; txCount?: number; routed?: boolean } = {}) {
  const keys = createKeys(memoryStore());
  await keys.restore(PHRASE, 'pass1234');
  const session = keys.session();
  const account = session.subWallet(0);
  const bal = { usdc: o.usdc ?? 0n, wbnb: o.wbnb ?? 0n, native: o.native ?? 0n };
  const posts: { path: string; body: Record<string, unknown> }[] = [];
  const execute = [...(o.execute ?? [])];
  const quotes = [...(o.quote ?? [])];
  let t = 1_700_000_000_000;
  const sleeps: number[] = [];
  let polls = 0;
  const raw: Hex[] = [];
  const fetch = (async (url: string, init?: { body?: string }) => {
    const path = new URL(url).pathname;
    const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    posts.push({ path, body });
    const reply = (a: Answer) => {
      if (a === 'drop') throw new TypeError('fetch failed');
      return new Response(JSON.stringify(a.body), { status: a.status });
    };
    if (path === '/sponsor/info') return reply({ status: 200, body: { ...INFO, maxCalls: o.maxCalls ?? 16, ...o.info } });
    if (path === '/sponsor/quote') return reply(quotes.shift() ?? { status: 200, body: QUOTE() });
    if (path === '/sponsor/execute') return reply(execute.shift() ?? { status: 200, body: { hash: HASH, gasUsed: '300000', delegated: true, feeToken: USDC, fee: '60000' } });
    throw new Error(`unexpected ${path}`);
  }) as unknown as typeof globalThis.fetch;
  const receipts: Record<string, unknown>[] = [];
  const soloClient = {
    chain: undefined,
    multicall: async ({ contracts }: { contracts: { address: string; functionName: string }[] }) =>
      contracts.map((c) => ({
        status: 'success',
        result: c.functionName === 'getEthBalance' ? bal.native : getAddress(c.address) === USDC ? bal.usdc : getAddress(c.address) === WBNB ? bal.wbnb : 0n,
      })),
    waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      const r = { status: 'success', transactionHash: hash, blockNumber: 10n, logs: [], gasUsed: 300_000n, effectiveGasPrice: 200_000_000n, ...(receipts.shift() ?? {}) };
      return r;
    },
    readContract: async () => (o.nonceRead ? o.nonceRead() : ++polls > (o.nonceUsedAfter ?? 0)),
    getBlockNumber: async () => 1_000n,
    getContractEvents: async () => [{ transactionHash: HASH }],
    getCode: async () => o.code,
    estimateGas: async () => 500_000n,
    getTransactionCount: async () => o.txCount ?? 4,
  } as unknown as PublicClient;
  const publicClient = { getGasPrice: async () => 100_000_000n, getCode: async () => '0x6080' } as unknown as PublicClient;
  const soloTransport = custom({
    request: async ({ method, params }: { method: string; params: unknown[] }) => {
      if (method === 'eth_chainId') return '0x61';
      if (method === 'eth_sendRawTransaction') {
        raw.push((params as Hex[])[0]!);
        return HASH;
      }
      throw new Error(`unexpected rpc ${method}`);
    },
  });
  const shown: SignRequest[] = [];
  const gate = createGate({ confirm: async (r) => (shown.push(r), true), accountOf: async (a) => ({ kind: 'sub-wallet', address: a.address, index: 0, label: 'Trading' }) });
  /** Which route each backend request took (with `routed`: fetch = main, publicFetch, accountFetch). */
  const routes: string[] = [];
  const via = (route: string) => (async (url: string, init?: unknown) => (routes.push(`${route}:${new URL(url).pathname}`), fetch(url as never, init as never))) as typeof globalThis.fetch;
  const sponsor = createSponsor({
    publicClient, soloClient, soloTransport, session: () => session, backendUrl: 'https://api.test', fetch: o.routed ? via('main') : fetch, gate,
    ...(o.routed ? { publicFetch: via('public'), accountFetch: via('account') } : { publicFetch: fetch, accountFetch: fetch }),
    ...(o.gasBalanceRead ? { gasBalanceRead: o.gasBalanceRead } : {}),
    autoGas: () => !!o.autoGas, gasBalance: () => o.gasBalance, labelOf: async () => 'Trading',
    gasStationNow: () => o.gasStation, gasStation: async () => o.gasStation,
    now: () => t, sleep: async (ms) => void (sleeps.push(ms), (t += ms)), pollMs: 3_000,
  });
  const executes = () => posts.filter((p) => p.path === '/sponsor/execute');
  return { session, account, sponsor, posts, executes, shown, sleeps, raw, bal, receipts, routes, advance: (ms: number) => (t += ms) };
}

const approve = { address: USDC, abi: erc20Abi, functionName: 'approve', args: [ROUTER, 5_000_000n] } as const;
const swap = { address: ROUTER, data: '0x38ed1739' as Hex };

void describe('sponsored batches: the pure parts', () => {
  void it('says what can help when no one can pay: the switch off, the station off, else the gas account', () => {
    assert.equal(noFeePayerText('Trading', { autoGas: false, station: true }), 'Trading can\'t pay the network fee: add USDC or BNB to Trading, or turn on "Cover network fees automatically".');
    assert.equal(noFeePayerText('Trading', { autoGas: true, station: false }), "Trading can't pay the network fee: add USDC or BNB to Trading.");
    assert.equal(noFeePayerText('Trading', { autoGas: true, station: true }), "Trading can't pay the network fee: add USDC to Trading, or top up your gas account.");
  });

  void it('estimates gas from the live run, and splits only between whole groups', () => {
    assert.equal(callGas(approve), 50_000n);
    assert.equal(callGas({ address: relayOf('USDC')!.address, abi: snapRelayAbi, functionName: 'deposit', args: [] }), 720_000n);
    // (50k + 250k - 42k + 21k + 75k + 8k + 40k) * 1.15, plus 25k with an authorization.
    assert.equal(batchGas([approve, swap], false), 402_000n * 115n / 100n);
    assert.equal(batchGas([approve, swap], true) - batchGas([approve, swap], false), 25_000n);
    const gasOf = (a: number, b: number) => BigInt(b - a) * 1_000_000n;
    assert.deepEqual(splitGroups([4, 4, 1], gasOf, 6_000_000n, 16), [[0, 1, 2, 3], [4, 5, 6, 7, 8]]);
    assert.deepEqual(splitGroups([5, 5, 5], () => 1n, 6_000_000n, 10), [[0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [10, 11, 12, 13, 14]]);
    assert.deepEqual(splitGroups([20], () => 1n, 1n, 16), [Array.from({ length: 20 }, (_, i) => i)], 'a group over the limit alone still goes whole');
  });

  void it('words each payer as the spec says', () => {
    const f = (x: Partial<NetworkFee>) => feeText({ payer: 'account', token: 'USDC', amount: 30_000n, max: 60_000n, estimate: false, transactions: 1, ...x }, 'Trading');
    assert.deepEqual(f({}), { value: 'About 0.03 USDC from Trading', detail: 'SNAP! sends this and pays the BNB; Trading pays it back in USDC. Nothing links Trading to you.' });
    assert.equal(f({ amount: 1n }).value, 'About 0.01 USDC from Trading', 'at least a cent');
    assert.equal(f({ token: 'WBNB', amount: 61_234_567_000_000n }).value, 'About 0.0000612346 WBNB from Trading');
    assert.match(f({ token: 'WBNB' }).detail, /pays it back in WBNB/);
    assert.deepEqual(f({ payer: 'gas-account', token: undefined }), { value: 'About $0.03 from your gas account', detail: 'The SNAP! server learns that Trading is yours. Nothing on-chain shows it.' });
    assert.deepEqual(f({ payer: 'account-bnb', token: undefined, amount: 4n * 10n ** 14n }), { value: "About 0.0004 BNB from Trading's BNB", detail: 'Trading sends this itself.' });
    assert.equal(f({ estimate: true }).value, 'About 0.03 USDC from Trading (estimate) · at most 0.06 USDC');
    assert.equal(f({ transactions: 2 }).value, '2 transactions · About 0.03 USDC from Trading');
  });

  void it('picks the payer: USDC, WBNB, the token moved at Max, the gas account, BNB, else none', () => {
    const terms = { usdc: { fee: 60n, max: 120n }, wbnb: { fee: 10n, max: 20n }, gasAccount: { fee: 60n, max: 120n }, bnb: { fee: 1_000n, max: 2_000n } };
    const none = { usdc: 0n, wbnb: 0n, native: 0n };
    const o = { sponsored: true, canLeave: false, autoGas: false };
    assert.equal(choosePayer(terms, { usdc: 500n, wbnb: 500n, native: 0n }, none, o)?.token, 'USDC');
    assert.equal(choosePayer(terms, { usdc: 500n, wbnb: 500n, native: 0n }, { ...none, usdc: 400n }, o)?.token, 'WBNB', "USDC the action spends can't pay");
    assert.equal(choosePayer(terms, { usdc: 500n, wbnb: 0n, native: 0n }, { ...none, usdc: 500n }, o), undefined);
    assert.deepEqual(choosePayer(terms, { usdc: 500n, wbnb: 0n, native: 0n }, { ...none, usdc: 500n }, { ...o, canLeave: true }), { payer: 'account', token: 'USDC', amount: 60n, max: 120n, leave: true });
    assert.equal(choosePayer(terms, { usdc: 0n, wbnb: 0n, native: 0n }, none, { ...o, autoGas: true })?.payer, 'gas-account', 'an unknown gas balance counts as maybe');
    assert.equal(choosePayer(terms, { usdc: 0n, wbnb: 0n, native: 0n }, none, { ...o, autoGas: true, gasBalance: 100n }), undefined, 'a gas account below the cap');
    assert.equal(choosePayer(terms, { usdc: 0n, wbnb: 0n, native: 2_500n }, { ...none, native: 400n }, o)?.payer, 'account-bnb');
    assert.equal(choosePayer(terms, { usdc: 0n, wbnb: 0n, native: 2_500n }, { ...none, native: 600n }, o), undefined, 'the value it sends comes first');
    assert.equal(choosePayer(terms, { usdc: 500n, wbnb: 0n, native: 2_500n }, none, { ...o, sponsored: false })?.payer, 'account-bnb', 'sponsorship off: only its own BNB');
  });

  void it('counts sponsorship as off when the server names other code than the app bundles', () => {
    assert.ok(parseSponsorInfo(INFO));
    assert.equal(parseSponsorInfo({ ...INFO, code: OTHER_CODE }), null);
    assert.equal(parseSponsorInfo({ ...INFO, enabled: false }), null);
    assert.equal(parseSponsorInfo({ ...INFO, sponsor: zeroAddress }), null);
    assert.equal(parseSponsorInfo({ ...INFO, feeTokens: [{ symbol: 'USDC', address: OTHER_CODE, decimals: 6, perMillionGas: '1' }] })!.feeTokens.length, 0, 'a fee token at another address is ignored');
  });
});

void describe('sponsored batches: sendCalls', () => {
  void it('sends one batch the backend can check: one sheet, signed under the account\'s domain, its authorization to the bundled code', async () => {
    const w = await world({ usdc: 10_000_000n });
    const r = await w.sponsor.sendCalls(w.account, [approve, swap], { intent: { title: 'Swap' }, spends: [{ token: USDC, amount: 5_000_000n }] });
    assert.equal(r.hash, HASH);
    assert.deepEqual(r.fee, { payer: 'account', token: 'USDC', amount: 60_000n });
    assert.equal(w.shown.length, 1);
    const sheet = w.shown[0]!;
    assert.match(sheet.networkFee!.text, /^About 0\.\d\d USDC from Trading \(estimate\) · at most 0\.\d\d USDC$/);
    assert.ok(sheet.notes!.some((n) => /turns on SNAP!'s account code \(EIP-7702\)/.test(n)));
    const later = await sheet.networkFeeLater!;
    assert.deepEqual([later!.estimate, later!.amount, later!.max, later!.text], [false, 60_000n, 120_000n, 'About 0.06 USDC from Trading']);
    // The order: info, quote (started with the sheet), execute.
    assert.deepEqual(w.posts.map((p) => p.path), ['/sponsor/info', '/sponsor/quote', '/sponsor/execute']);
    const [{ body }] = w.executes();
    const b = body.batch as { calls: { target: Hex; value: string; data: Hex }[]; submitter: Hex; feeToken: Hex; maxFee: string; nonce: string; deadline: string };
    assert.equal(b.submitter, SPONSOR);
    assert.equal(b.feeToken, USDC);
    assert.equal(BigInt(b.maxFee), 120_000n, 'the quote\'s suggested cap, within what the sheet showed');
    assert.equal(b.calls.length, 2);
    const batch = { calls: b.calls.map((c) => ({ target: c.target, value: BigInt(c.value), data: c.data })), submitter: b.submitter, feeToken: b.feeToken, maxFee: BigInt(b.maxFee), nonce: BigInt(b.nonce), deadline: BigInt(b.deadline) };
    const digest = hashTypedData({ domain: batchDomain(w.account.address), types: BATCH_TYPES, primaryType: 'Batch', message: batch });
    assert.equal(digest, backendDigest(w.account.address, batch), 'the same digest the backend and the contract compute');
    assert.deepEqual(BATCH_TYPES, BACKEND_TYPES);
    assert.equal(await recoverAddress({ hash: digest, signature: body.signature as Hex }), w.account.address);
    const auth = body.authorization as { address: Hex; chainId: number; nonce: number };
    assert.equal(getAddress(auth.address), BUNDLED_SUB_ACCOUNT);
    assert.deepEqual([auth.chainId, auth.nonce], [97, 0]);
    // Delegated now: the next batch carries no authorization and no first-batch note.
    await w.sponsor.sendCalls(w.account, [approve], {});
    assert.equal(w.executes()[1]!.body.authorization, undefined);
    assert.ok(!w.shown[1]!.notes!.some((n) => /EIP-7702/.test(n)));
  });

  void it('asks only for an authorization the quote says is needed', async () => {
    const w = await world({ usdc: 10_000_000n, quote: [{ status: 200, body: QUOTE(false) }] });
    await w.sponsor.sendCalls(w.account, [approve], {});
    assert.equal(w.executes()[0]!.body.authorization, undefined);
  });

  void it('with no payer, throws NoFeePayerError before any sheet or request to send', async () => {
    const w = await world();
    await assert.rejects(w.sponsor.sendCalls(w.account, [approve], {}), (e: Error) => e instanceof NoFeePayerError && e.message === "Trading can't pay the network fee: add USDC or BNB to Trading, or turn on \"Cover network fees automatically\".");
    assert.equal(w.shown.length, 0);
    assert.equal(w.executes().length, 0);
    // Other code named by the server: sponsorship counts as off, so only the account's own BNB could pay.
    const off = await world({ usdc: 10_000_000n, info: { code: OTHER_CODE } });
    await assert.rejects(off.sponsor.sendCalls(off.account, [approve], {}), NoFeePayerError);
    assert.equal(off.posts.filter((p) => p.path !== '/sponsor/info').length, 0);
  });

  void it('pays from the gas account with a GasSponsor signature by the main key, and says the server learns whose account it is', async () => {
    const w = await world({ autoGas: true, gasBalance: 5_000_000n, execute: [{ status: 200, body: { hash: HASH, gasUsed: '1', delegated: true, feeToken: zeroAddress, fee: '0', cost: '55000', balance: '4945000' } }] });
    const r = await w.sponsor.sendCalls(w.account, [approve, swap], {});
    assert.deepEqual(r.fee, { payer: 'gas-account', amount: 55_000n });
    assert.match(w.shown[0]!.networkFee!.text, /from your gas account/);
    assert.ok(w.shown[0]!.notes!.some((n) => /learns that Trading is yours/.test(n)));
    const { body } = w.executes()[0]!;
    const b = body.batch as { calls: { target: Hex; value: string; data: Hex }[]; submitter: Hex; feeToken: Hex; maxFee: string; nonce: string; deadline: string };
    assert.equal(b.feeToken, zeroAddress);
    assert.equal(b.maxFee, '0');
    const batch = { calls: b.calls.map((c) => ({ target: c.target, value: BigInt(c.value), data: c.data })), submitter: b.submitter, feeToken: b.feeToken, maxFee: 0n, nonce: BigInt(b.nonce), deadline: BigInt(b.deadline) };
    const g = body.gasAccount as { main: Hex; maxCost: string; nonce: string; deadline: string; signature: Hex };
    const signer = await recoverTypedDataAddress({
      domain: GAS_DOMAIN, types: GAS_SPONSOR_TYPES, primaryType: 'GasSponsor', signature: g.signature,
      message: { main: g.main, account: w.account.address, batch: backendDigest(w.account.address, batch), maxCost: BigInt(g.maxCost), nonce: BigInt(g.nonce), deadline: BigInt(g.deadline) },
    });
    assert.equal(signer, w.session.main.address);
    assert.equal(BigInt(g.maxCost), 120_000n);
  });

  void it('402: signs again with a higher cap when the sheet covered it', async () => {
    const w = await world({ usdc: 10_000_000n, execute: [{ status: 402, body: { error: 'The fee cap is too low', fee: '80000' } }] });
    await w.sponsor.sendCalls(w.account, [approve, swap], {});
    const caps = w.executes().map((e) => BigInt((e.body.batch as { maxFee: string }).maxFee));
    assert.deepEqual(caps, [120_000n, 100_000n]);
    assert.equal(w.shown.length, 1, 'within the confirmed cap: no second sheet');
    // Above what the sheet showed: asked again first.
    const up = await world({ usdc: 10_000_000n, execute: [{ status: 402, body: { error: 'The fee cap is too low', fee: '200000' } }] });
    await up.sponsor.sendCalls(up.account, [approve], {});
    assert.equal(up.shown.length, 2);
    assert.equal(up.shown[1]!.intent!.title, 'The network fee went up');
    assert.equal(BigInt((up.executes()[1]!.body.batch as { maxFee: string }).maxFee), 250_000n);
  });

  void it('503: the gas account when allowed (asked again, a privacy change), else the account\'s own BNB', async () => {
    const paused = { status: 503, body: { error: 'Sponsored transactions paid in tokens are paused for a while' } };
    const w = await world({ usdc: 10_000_000n, autoGas: true, execute: [paused] });
    await w.sponsor.sendCalls(w.account, [approve], {});
    assert.equal(w.shown.length, 2);
    assert.equal(w.shown[1]!.intent!.title, 'The network fee comes from your gas account');
    assert.equal((w.executes()[1]!.body.batch as { feeToken: string }).feeToken, zeroAddress);
    // Without the gas account: one self-sent type-4 transaction calling execute(calls), asked again.
    const s = await world({ usdc: 10_000_000n, native: 10n ** 16n, execute: [paused] });
    const r = await s.sponsor.sendCalls(s.account, [approve, swap], {});
    assert.equal(r.fee?.payer, 'account-bnb');
    assert.equal(s.shown.length, 2);
    assert.match(s.shown[1]!.networkFee!.text, /from Trading's BNB/);
    assert.equal(s.raw.length, 1);
    const tx = parseTransaction(s.raw[0]!);
    assert.equal(tx.type, 'eip7702');
    assert.equal(getAddress(tx.to!), s.account.address, 'sent to itself');
    assert.equal(tx.authorizationList?.length, 1);
    assert.equal(tx.nonce, 4);
    assert.equal(tx.authorizationList![0]!.nonce, 5, 'its own nonce goes up first');
    // No BNB either: nothing is sent.
    const n = await world({ usdc: 10_000_000n, execute: [paused] });
    await assert.rejects(n.sponsor.sendCalls(n.account, [approve], {}), NoFeePayerError);
  });

  void it('429 soon: waits and tries once more; 403: the account\'s own BNB; 401: signs again once; 409: says so with the hash', async () => {
    const busy = await world({ usdc: 10_000_000n, execute: [{ status: 429, body: { error: 'busy', retryAt: 1_700_000_010_000 } }] });
    await busy.sponsor.sendCalls(busy.account, [approve], {});
    assert.equal(busy.executes().length, 2);
    assert.ok(busy.sleeps[0]! > 0 && busy.sleeps[0]! <= 20_000);
    const refused = await world({ usdc: 10_000_000n, native: 10n ** 16n, execute: [{ status: 403, body: { error: 'This address is no longer sponsored' } }] });
    assert.equal((await refused.sponsor.sendCalls(refused.account, [approve], {})).fee?.payer, 'account-bnb');
    // One call self-paid goes out as a plain transaction to its target (execute() can't send BNB to an address
    // without code): no authorization, not sent to itself.
    const plain = parseTransaction(refused.raw[0]!);
    assert.equal(getAddress(plain.to!), USDC);
    assert.equal(plain.authorizationList, undefined);
    const stale = await world({ usdc: 10_000_000n, execute: [{ status: 401, body: { error: 'Deadline too soon (or passed): sign again' } }] });
    await stale.sponsor.sendCalls(stale.account, [approve], {});
    const [a, b] = stale.executes().map((e) => (e.body.batch as { nonce: string }).nonce);
    assert.notEqual(a, b, 'a fresh nonce');
    const reverted = await world({ usdc: 10_000_000n, execute: [{ status: 409, body: { error: `The batch reverted on-chain (${HASH})`, hash: HASH } }] });
    await assert.rejects(reverted.sponsor.sendCalls(reverted.account, [approve], {}), (e: Error & { hash?: string }) => e.hash === HASH);
    const bad = await world({ usdc: 10_000_000n, execute: [{ status: 400, body: { error: 'Malformed batch' } }] });
    await assert.rejects(bad.sponsor.sendCalls(bad.account, [approve], {}), /Malformed batch/);
    assert.equal(bad.executes().length, 1, 'never retries a 400');
  });

  void it('a quote that says the action would fail stops before sending, with the reason', async () => {
    const w = await world({ usdc: 10_000_000n, quote: [{ status: 400, body: { error: 'The batch would fail: call 1 reverted: INSUFFICIENT_OUTPUT_AMOUNT', code: 'would-fail', call: 1 } }] });
    await assert.rejects(w.sponsor.sendCalls(w.account, [approve, swap], {}), /call 1 reverted: INSUFFICIENT_OUTPUT_AMOUNT/);
    assert.equal(w.executes().length, 0);
  });

  void it('a lost answer: looks whether the batch ran (nonceUsed), then finds its transaction; else "Not sent"', async () => {
    const w = await world({ usdc: 10_000_000n, execute: ['drop'], nonceUsedAfter: 1 });
    const r = await w.sponsor.sendCalls(w.account, [approve], {});
    assert.equal(r.hash, HASH);
    assert.equal(w.executes().length, 1, 'not sent twice');
    assert.deepEqual(w.sleeps, [3_000]);
    const gone = await world({ usdc: 10_000_000n, execute: ['drop'], nonceUsedAfter: 1_000 });
    await assert.rejects(gone.sponsor.sendCalls(gone.account, [approve], {}), /^Error: Not sent\. Nothing changed\.$/);
  });

  void it('splits a batch over the sponsor\'s call limit between whole groups: one sheet, two transactions', async () => {
    const w = await world({ usdc: 10_000_000n, maxCalls: 4 });
    const calls = [approve, approve, approve, approve, swap, swap, swap];
    const r = await w.sponsor.sendCalls(w.account, calls, { groups: [4, 3] });
    assert.equal(w.shown.length, 1);
    assert.equal(w.shown[0]!.networkFee!.transactions, 2);
    assert.match(w.shown[0]!.networkFee!.text, /^2 transactions · /);
    assert.deepEqual(w.executes().map((e) => (e.body.batch as { calls: unknown[] }).calls.length), [4, 3]);
    assert.equal(r.hashes.length, 2);
  });

  void it('splits and quotes again when the server measures more gas than it pays for one transaction', async () => {
    const tooMuch = { status: 400, body: { error: 'This batch would use about 7000000 gas; the sponsor pays at most 6000000', code: 'too-much-gas', gas: '7000000', maxGas: '6000000' } };
    const w = await world({ usdc: 10_000_000n, quote: [tooMuch] });
    const r = await w.sponsor.sendCalls(w.account, [approve, swap, approve, swap], { groups: [2, 2] });
    assert.deepEqual(w.executes().map((e) => (e.body.batch as { calls: unknown[] }).calls.length), [2, 2]);
    assert.equal(r.hashes.length, 2);
    // One group alone over the limit: nothing to split, nothing sent.
    const one = await world({ usdc: 10_000_000n, quote: [tooMuch] });
    await assert.rejects(one.sponsor.sendCalls(one.account, [approve, swap], { groups: [2] }), /too big for one sponsored transaction/);
    assert.equal(one.executes().length, 0);
  });

  void it('takes native BNB a call sends from WBNB first, and leaves a fee in WBNB behind for "all of it" actions', async () => {
    const w = await world({ wbnb: 10n ** 16n });
    const send = { address: ROUTER, data: '0x' as Hex, value: 4n * 10n ** 15n };
    await w.sponsor.sendCalls(w.account, [send], {});
    const calls = (w.executes()[0]!.body.batch as { calls: { target: Hex; data: Hex; value: string }[] }).calls;
    assert.equal(calls.length, 2);
    assert.equal(getAddress(calls[0]!.target), WBNB);
    assert.ok(calls[0]!.data.startsWith('0x2e1a7d4d'), 'WBNB.withdraw first');
    // An unwrap of every WBNB: the fee in WBNB stays behind (withdraw(payout - max)).
    const u = await world({ wbnb: 10n ** 16n });
    const all = 10n ** 16n;
    const withdraw = (x: bigint) => ({ address: WBNB, abi: [{ type: 'function', name: 'withdraw', stateMutability: 'nonpayable', inputs: [{ name: 'wad', type: 'uint256' }], outputs: [] }] as const, functionName: 'withdraw', args: [x] });
    let left = 0n;
    await u.sponsor.sendCalls(u.account, [withdraw(all)], {
      spends: [{ token: WBNB, amount: all }],
      leaveFee: (f) => ((left = f.max), [withdraw(all - f.max)]),
    });
    assert.ok(left > 0n);
    const sent = (u.executes()[0]!.body.batch as { calls: { data: Hex }[]; feeToken: string }).calls[0]!.data;
    assert.equal(BigInt(`0x${sent.slice(10)}`), all - left);
    assert.equal((u.executes()[0]!.body.batch as { feeToken: string }).feeToken, WBNB);
  });
});

void describe('a 2-token move back through the real sponsor', () => {
  void it('is ONE /sponsor/execute with 8 calls, and its 2 tickets come from one receipt', async () => {
    const w = await world({ usdc: 30_000_000n });
    const nvda = ASSETS.NVDA!;
    const usdcRelay = getAddress(relayOf('USDC')!.address);
    const nvdaRelay = getAddress(relayOf('NVDA')!.address);
    const store = new Map<string, unknown>([['subwallets', [{ index: 0, label: 'Trading', createdAt: 1 }]]]);
    const records = {
      load: async <T>(name: string, fallback: T) => (store.has(name) ? (store.get(name) as T) : fallback),
      update: async <T>(name: string, fallback: T, change: (v: T) => T) => {
        const next = change(store.has(name) ? (store.get(name) as T) : fallback);
        store.set(name, next);
        return next;
      },
    };
    // The account holds 30 USDC and 2 NVDA (18-decimal stock token); allowances 0, no operators yet.
    const holdings = new Map<string, bigint>([[USDC, 30_000_000n], [getAddress(nvda.underlying), 2n * 10n ** 18n]]);
    const deposited = (relay: Hex, index: bigint) => ({
      address: relay, topics: encodeEventTopics({ abi: snapRelayAbi, eventName: 'Deposited', args: { index, depositor: w.account.address } }), data: '0x',
      blockNumber: 10n, transactionHash: HASH, logIndex: Number(index), blockHash: HASH, transactionIndex: 0, removed: false,
    });
    w.receipts.push({ logs: [deposited(usdcRelay, 16n), deposited(nvdaRelay, 3n)] });
    const solo = {
      chain: undefined,
      multicall: async ({ contracts }: { contracts: { address: string; functionName: string }[] }) =>
        contracts.map((c) => ({
          status: 'success',
          result: c.functionName === 'getEthBalance' ? 0n : c.functionName === 'balanceOf' ? (holdings.get(getAddress(c.address)) ?? 0n) : c.functionName === 'isOperator' ? false : c.functionName === 'confidentialBalanceOf' ? `0x${'0'.repeat(64)}` : 0n,
        })),
    };
    const encrypted: string[] = [];
    const deps = {
      session: () => w.session, ready: async () => {}, records,
      publicClient: { getBlockNumber: async () => 9n },
      soloClient: solo,
      gate: { isAhead: () => false, batch: async () => {} },
      zama: { encrypt: async (relay: string) => (encrypted.push(getAddress(relay)), { handles: [HASH, HASH], inputProof: '0x' }) },
      write: async () => assert.fail('nothing goes through write()'),
      sendCalls: w.sponsor.sendCalls,
      feeFor: w.sponsor.feeFor,
    } as unknown as LiveModuleDeps;
    const relay = createRelay(deps);
    const r = await relay.returnMany(0, [{ asset: 'USDC', amount: 25_000_000n }, { asset: 'NVDA' }]);
    assert.equal(w.executes().length, 1);
    const calls = (w.executes()[0]!.body.batch as { calls: { target: Hex }[] }).calls;
    assert.equal(calls.length, 8);
    assert.deepEqual(calls.map((c) => getAddress(c.target)), [USDC, getAddress(ASSETS.USDC!.confidential), getAddress(ASSETS.USDC!.confidential), usdcRelay, getAddress(nvda.underlying), getAddress(nvda.confidential), getAddress(nvda.confidential), nvdaRelay]);
    assert.deepEqual(encrypted.sort(), [usdcRelay, nvdaRelay].sort(), 'both encrypted (in parallel)');
    assert.deepEqual(r.tickets.map((t) => [t.asset, t.amount, t.hash]), [['USDC', 25_000_000n, HASH], ['NVDA', 2_000_000n, HASH]]);
    const saved = store.get('relay') as StoredTicket[];
    assert.deepEqual(saved.map((t) => [t.asset, t.depositIndex]).sort(), [['NVDA', '3'], ['USDC', '16']]);
    assert.deepEqual(r.failed, []);
  });
});

void describe('sponsored batches: what the review found', () => {
  const terms = { usdc: { fee: 60n, max: 120n }, wbnb: { fee: 10n, max: 20n }, gasAccount: { fee: 60n, max: 120n }, bnb: { fee: 1_000n, max: 2_000n } };
  const none = { usdc: 0n, wbnb: 0n, native: 0n };

  void it('an account that can pay with its own BNB never goes through the gas account (that links it to the main account)', async () => {
    assert.equal(choosePayer(terms, { usdc: 0n, wbnb: 0n, native: 2_500n }, none, { sponsored: true, canLeave: false, autoGas: true })?.payer, 'account-bnb');
    assert.equal(choosePayer(terms, { usdc: 0n, wbnb: 0n, native: 1_000n }, none, { sponsored: true, canLeave: false, autoGas: true })?.payer, 'gas-account', 'too little BNB: the gas account');
    // Token payment paused (503 loss budget) with BNB at hand: self-paid, not the gas account.
    const paused = { status: 503, body: { error: 'Sponsored transactions paid in tokens are paused for a while', code: 'loss-budget' } };
    const w = await world({ usdc: 10_000_000n, native: 10n ** 16n, autoGas: true, execute: [paused] });
    const r = await w.sponsor.sendCalls(w.account, [approve, swap], {});
    assert.equal(r.fee?.payer, 'account-bnb');
    assert.ok(!w.shown.some((s) => /gas account/.test(s.networkFee?.text ?? '')));
  });

  void it('503 for anything but the loss budget (off, can\'t simulate, low reserve) never switches to the gas account', async () => {
    for (const code of ['unavailable', 'off', 'low-reserve']) {
      const w = await world({ usdc: 10_000_000n, autoGas: true, execute: [{ status: 503, body: { error: 'The sponsor could not simulate this batch right now', code } }] });
      await assert.rejects(w.sponsor.sendCalls(w.account, [approve], {}), (e: Error) => e instanceof NoFeePayerError && /Nothing was sent/.test(e.message));
      assert.equal(w.executes().length, 1, code);
      assert.equal(w.shown.length, 1, `${code}: no second sheet for the gas account`);
    }
  });

  void it('402 "gas account too low" is not retried with a higher cap, nor called "the fee went up"', async () => {
    const low = { status: 402, body: { error: 'Your gas account is too low for this network fee', code: 'gas-account-low', balance: '1000', cost: '60000' } };
    const w = await world({ autoGas: true, execute: [low] });
    await assert.rejects(w.sponsor.sendCalls(w.account, [approve], {}), (e: Error) => e instanceof NoFeePayerError && /top up your gas account/.test(e.message));
    assert.equal(w.executes().length, 1);
    assert.ok(!w.shown.some((s) => s.intent?.title === 'The network fee went up'));
  });

  void it('a lost answer whose checks keep failing is "unsure", never "Not sent"', async () => {
    const w = await world({ usdc: 10_000_000n, execute: ['drop'], code: '0xef0100' as Hex, nonceRead: async () => Promise.reject(new Error('mixnet drop')) });
    await assert.rejects(w.sponsor.sendCalls(w.account, [approve], {}), (e: Error & { unsure?: boolean }) => e.unsure === true && !/Not sent/.test(e.message));
    // An account with no code yet ran no batch: once past the deadline, "Not sent" is certain.
    const fresh = await world({ usdc: 10_000_000n, execute: ['drop'], nonceRead: async () => Promise.reject(new Error('returned no data ("0x")')) });
    await assert.rejects(fresh.sponsor.sendCalls(fresh.account, [approve], {}), /^Error: Not sent\. Nothing changed\.$/);
    const waited = fresh.sleeps.reduce((t, x) => t + x, 0);
    assert.ok(waited > 300_000, 'it waits past the deadline (plus a margin) before saying so');
  });

  void it('a follow-up with no sheet (a payout\'s unwrap) is never paid by the gas account', async () => {
    const w = await world({ autoGas: true, gasBalance: 5_000_000n });
    await assert.rejects(w.sponsor.sendCalls(w.account, [approve], { noGasAccount: true }), NoFeePayerError);
    assert.equal(w.executes().length, 0);
  });

  void it('asked ahead with no fee shown: the gas account still asks first', async () => {
    const w = await world({ autoGas: true, gasBalance: 5_000_000n });
    await w.sponsor.sendCalls(w.account, [approve], { asked: true });
    assert.equal(w.shown.length, 1);
    assert.equal(w.shown[0]!.intent!.title, 'The network fee comes from your gas account');
  });

  void it('a split batch whose second part fails says the first went through (never "Nothing was sent")', async () => {
    // Quotes: the first chunk's and the second's while the sheet is open, then the second's again before it is sent.
    const fails = { status: 400, body: { error: 'The batch would fail: call 0 reverted', code: 'would-fail', call: 0 } };
    const w = await world({ usdc: 10_000_000n, maxCalls: 2, quote: [{ status: 200, body: QUOTE() }, { status: 200, body: QUOTE() }, fails] });
    await assert.rejects(w.sponsor.sendCalls(w.account, [approve, approve, swap, swap], { groups: [2, 2] }), (e: Error & { partial?: number }) => e.partial === 1 && /^1 of 2 transactions went through, then: /.test(e.message) && !/Nothing/.test(e.message));
    assert.equal(w.executes().length, 1);
    // The second chunk already failing in its quote while the sheet was open: nothing is sent at all.
    const early = await world({ usdc: 10_000_000n, maxCalls: 2, quote: [{ status: 200, body: QUOTE() }, fails] });
    await assert.rejects(early.sponsor.sendCalls(early.account, [approve, approve, swap, swap], { groups: [2, 2] }), (e: Error & { partial?: number }) => e.partial === undefined && /call 0 reverted/.test(e.message));
    assert.equal(early.executes().length, 0);
  });

  void it('the second part of a split never signs above what is left of the confirmed cap', async () => {
    const w = await world({ usdc: 10_000_000n, maxCalls: 2 });
    await w.sponsor.sendCalls(w.account, [approve, approve, swap, swap], { groups: [2, 2] });
    const confirmedMax = w.shown[0]!.networkFee!.max;
    const caps = w.executes().map((e) => BigInt((e.body.batch as { maxFee: string }).maxFee));
    assert.equal(caps.length, 2);
    assert.ok(caps[1]! <= confirmedMax - 60_000n, `${caps[1]} within ${confirmedMax} less the first fee`);
  });
});

void describe('a move back whose answer is lost or refused', () => {
  async function moveBack(o: Parameters<typeof world>[0], holdings: Map<string, bigint>, items: { asset: 'USDC' | 'BNB' | 'NVDA'; amount?: bigint }[], native = 0n, live = false) {
    const w = await world(o);
    const store = new Map<string, unknown>([['subwallets', [{ index: 0, label: 'Trading', createdAt: 1 }]]]);
    const records = {
      load: async <T>(name: string, fallback: T) => (store.has(name) ? (store.get(name) as T) : fallback),
      update: async <T>(name: string, fallback: T, change: (v: T) => T) => {
        const next = change(store.has(name) ? (store.get(name) as T) : fallback);
        store.set(name, next);
        return next;
      },
    };
    const solo = {
      chain: undefined,
      multicall: async ({ contracts }: { contracts: { address: string; functionName: string }[] }) =>
        contracts.map((c) => ({
          status: 'success',
          result: c.functionName === 'getEthBalance' ? native : c.functionName === 'balanceOf' ? (holdings.get(getAddress(c.address)) ?? 0n) : c.functionName === 'isOperator' ? false : c.functionName === 'confidentialBalanceOf' ? `0x${'0'.repeat(64)}` : 0n,
        })),
    };
    const deps = {
      session: () => w.session, ready: async () => {}, records,
      publicClient: { getBlockNumber: async () => 9n },
      soloClient: solo,
      gate: { isAhead: () => false, batch: async () => {} },
      zama: { encrypt: async () => ({ handles: [HASH, HASH], inputProof: '0x' }) },
      write: async () => assert.fail('nothing goes through write()'),
      sendCalls: w.sponsor.sendCalls,
      feeFor: w.sponsor.feeFor,
      ...(live ? { sponsor: w.sponsor } : {}),
    } as unknown as LiveModuleDeps;
    const relay = createRelay(deps);
    return { w, store, run: () => relay.returnMany(0, items) };
  }

  void it('keeps the tickets when it may have gone out, and drops them when it surely did not', async () => {
    const holdings = new Map<string, bigint>([[USDC, 30_000_000n]]);
    const lost = await moveBack({ usdc: 30_000_000n, execute: ['drop'], code: '0xef0100' as Hex, nonceRead: async () => Promise.reject(new Error('drop')) }, holdings, [{ asset: 'USDC', amount: 20_000_000n }]);
    const r = await lost.run();
    assert.equal(r.tickets.length, 1, 'under way: relayStatus finds the deposit through the logs, or marks it failed');
    assert.equal((lost.store.get('relay') as StoredTicket[]).length, 1);
    const refused = await moveBack({ usdc: 30_000_000n, execute: [{ status: 400, body: { error: 'Malformed batch' } }] }, holdings, [{ asset: 'USDC', amount: 20_000_000n }]);
    await assert.rejects(refused.run(), /Malformed batch/);
    assert.deepEqual(refused.store.get('relay') ?? [], [], 'refused: nothing went out, the ticket goes');
  });

  void it('an account holding only BNB can still move all of it back: it keeps 1.2x its fee and sends it itself', async () => {
    const native = 10n ** 16n;
    const m = await moveBack({ native }, new Map(), [{ asset: 'BNB' }], native);
    const r = await m.run();
    assert.equal(r.tickets.length, 1);
    assert.equal(m.w.executes().length, 0);
    assert.equal(m.w.raw.length, 1, 'one self-sent transaction');
    const kept = native - r.tickets[0]!.amount * 10n ** 12n;
    assert.ok(kept < 2n * 10n ** 15n, `less than the old fixed 0.002 BNB stays (${kept})`);
    // The transaction's limit x price fits in what stays (the node checks it against the balance).
    const tx = parseTransaction(m.w.raw[0]!);
    assert.ok(tx.gas! * tx.maxFeePerGas! <= kept, `${tx.gas} x ${tx.maxFeePerGas} within ${kept}`);
    assert.ok(tx.gas! >= 500_000n, 'never below the estimate');
  });

  void it('Max of USDC leaves the real batch\'s quote + 2% and signs that as maxFee; a quote that rose past it retries leaving the cap', async () => {
    const holdings = new Map<string, bigint>([[USDC, 20_000_000n]]);
    const m = await moveBack({ usdc: 20_000_000n }, holdings, [{ asset: 'USDC' }], 0n, true);
    const r = await m.run();
    // The live quote before the sheet: 0.06 USDC for 400k gas, with the deposit's 720k on top: 0.168 (1.2x: 0.2016).
    // Once encrypted, the real batch is quoted (this fake server answers 0.06 for it): 0.0612 stays, not 0.2016 (or the
    // estimate's cap, 0.336).
    assert.equal(r.tickets[0]!.amount, 20_000_000n - 61_200n);
    const batch = m.w.executes()[0]!.body.batch as { maxFee: string; feeToken: string };
    // The cap signed never exceeds what stays.
    assert.equal(BigInt(batch.maxFee), 61_200n);
    assert.equal(getAddress(batch.feeToken), USDC);
    assert.equal(m.w.shown.length, 0, 'no second sheet');
    // The real batch's quote says 0.25, above the 0.2016 that stays: nothing tighter. The quote at sending time says
    // 0.25 too, so nothing is signed; it goes again leaving the live quote's cap (0.12 x 2.8 = 0.336).
    const up = { status: 200, body: { ...QUOTE(), fees: [{ symbol: 'USDC', token: USDC, decimals: 6, fee: '250000', suggestedMaxFee: '500000' }] } };
    const rose = await moveBack({ usdc: 20_000_000n, quote: [{ status: 200, body: QUOTE() }, up, up, up] }, holdings, [{ asset: 'USDC' }], 0n, true);
    const again = await rose.run();
    assert.equal(rose.w.executes().length, 1, 'one batch sent, after the retry');
    assert.equal(again.tickets[0]!.amount, 20_000_000n - 336_000n);
    assert.equal(BigInt((rose.w.executes()[0]!.body.batch as { maxFee: string }).maxFee), 336_000n);
    assert.equal((rose.store.get('relay') as StoredTicket[]).length, 1, "the first try's ticket is gone");
  });

  void it('BNB at Max with the fee paid in WBNB leaves the fee as WBNB (the wrap takes native BNB for the rest)', async () => {
    const wbnb = 5n * 10n ** 15n;
    const native = 10n ** 16n;
    const holdings = new Map<string, bigint>([[WBNB, wbnb]]);
    const m = await moveBack({ wbnb, native }, holdings, [{ asset: 'BNB' }], native);
    await m.run();
    const batch = m.w.executes()[0]!.body.batch as { feeToken: string; maxFee: string; calls: { target: Hex; value: string; data: Hex }[] };
    assert.equal(getAddress(batch.feeToken), WBNB);
    const deposit = batch.calls.find((c) => getAddress(c.target) === WBNB && BigInt(c.value) > 0n)!;
    const wrap = batch.calls.find((c) => getAddress(c.target) === getAddress(ASSETS.BNB!.confidential) && c.data.startsWith('0xbf376c7a'))!;
    const wrapped = BigInt(`0x${wrap.data.slice(74, 138)}`);
    const wbnbLeft = wbnb + BigInt(deposit.value) - wrapped;
    assert.ok(wbnbLeft >= BigInt(batch.maxFee), `WBNB left ${wbnbLeft} covers the cap ${batch.maxFee}`);
  });
});

void describe('sponsored batches: the adversarial review', () => {
  void it('a 401 or an authorization for a stale nonce signs the authorization again for the nonce the account is at now', async () => {
    const stale = await world({ usdc: 10_000_000n, txCount: 3, execute: [{ status: 401, body: { error: 'The batch is not signed by this address' } }] });
    await stale.sponsor.sendCalls(stale.account, [approve], {});
    const nonces = stale.executes().map((e) => (e.body.authorization as { nonce: number }).nonce);
    assert.deepEqual(nonces, [0, 3], "the quote's nonce first, then the account's own read again");
    const moved = await world({ usdc: 10_000_000n, txCount: 1, execute: [{ status: 400, body: { error: 'The authorization is for nonce 0, the address is at 1', code: 'authorization-nonce', nonce: 1 } }] });
    await moved.sponsor.sendCalls(moved.account, [approve], {});
    assert.deepEqual(moved.executes().map((e) => (e.body.authorization as { nonce: number }).nonce), [0, 1]);
    // Only once: a second refusal is the server's answer.
    const twice = await world({ usdc: 10_000_000n, execute: [1, 2].map(() => ({ status: 400, body: { error: 'The authorization is for nonce 0, the address is at 1', code: 'authorization-nonce' } })) });
    await assert.rejects(twice.sponsor.sendCalls(twice.account, [approve], {}), /authorization is for nonce/);
    assert.equal(twice.executes().length, 2);
  });

  void it("a split batch's sheet shows every transaction's fee, not just the first one's", async () => {
    const w = await world({ usdc: 10_000_000n, maxCalls: 2 });
    await w.sponsor.sendCalls(w.account, [approve, approve, swap, swap], { groups: [2, 2] });
    const later = await w.shown[0]!.networkFeeLater!;
    assert.equal(later!.amount, 120_000n, 'two quotes of 0.06 USDC');
    assert.equal(later!.transactions, 2);
    assert.match(later!.text, /^2 transactions · About 0\.12 USDC from Trading$/);
    // A later chunk's quote failing: the first one's, scaled by the estimated gas.
    const q: Quote = { gas: 100n, needsAuthorization: false, authorizationNonce: null, fees: [{ symbol: 'USDC', token: USDC, fee: 10n, suggestedMaxFee: 20n }], gasAccountCost: 10n, suggestedMaxCost: 20n };
    assert.deepEqual(sumQuotes([q, q]).fees[0], { symbol: 'USDC', token: USDC, fee: 20n, suggestedMaxFee: 40n });
    assert.equal(scaleQuote(q, 300n, 100n).fees[0]!.fee, 30n);
    assert.deepEqual(groupsOf([4, 4, 1], [4, 5, 6, 7, 8]), [1, 2]);
  });

  void it('never offers the gas account while the gas station is off (sheet, card, Max)', async () => {
    const off = await world({ autoGas: true, gasBalance: 5_000_000n, gasStation: false });
    await assert.rejects(off.sponsor.sendCalls(off.account, [approve], {}), NoFeePayerError);
    assert.equal(off.shown.length, 0);
    assert.equal((await off.sponsor.plan(0)).payer, 'none');
    const on = await world({ autoGas: true, gasBalance: 5_000_000n, gasStation: true });
    assert.equal((await on.sponsor.plan(0)).payer, 'gas-account');
    assert.equal((await on.sponsor.plan(0)).text, 'Network fees: paid by your gas account ($5.00 credit)');
  });

  void it('an account card never says the gas account pays unless its credit is known to cover the fee', async () => {
    // $0.00 credit: nothing pays (was "paid by your gas account" with $0.00 in it).
    const empty = await world({ autoGas: true, gasBalance: 0n, gasStation: true });
    assert.deepEqual(await empty.sponsor.plan(0), { payer: 'none', text: "Trading can't pay network fees yet" });
    // Not read yet: read now.
    let reads = 0;
    const later = await world({ autoGas: true, gasStation: true, gasBalanceRead: async () => (reads++, 2_000_000n) });
    assert.deepEqual(await later.sponsor.plan(0), { payer: 'gas-account', creditUsd: 2, text: 'Network fees: paid by your gas account ($2.00 credit)' });
    assert.equal(reads, 1);
    // Unreadable: said as such.
    const down = await world({ autoGas: true, gasStation: true, gasBalanceRead: async () => undefined });
    assert.deepEqual(await down.sponsor.plan(0), { payer: 'gas-account', uncertain: true, text: "Network fees: your gas account, if it has credit (couldn't check it just now)" });
    // Its own USDC pays: no gas account read at all.
    const own = await world({ usdc: 10_000_000n, autoGas: true, gasStation: true, gasBalanceRead: async () => assert.fail('no read') });
    assert.equal((await own.sponsor.plan(0)).payer, 'account');
  });

  void it('quoteLive: a sponsor quote with gas for calls not simulated yet, scaled in (estimate: false)', async () => {
    const w = await world({ usdc: 10_000_000n });
    const f = await w.sponsor.quoteLive(w.account, [approve], { extraGas: 400_000n });
    // The quote: 400k gas for 0.06 USDC; 400k more doubles it.
    assert.deepEqual([f.payer, f.token, f.amount, f.max, f.estimate], ['account', 'USDC', 120_000n, 240_000n, false]);
    assert.equal(w.posts.filter((p) => p.path === '/sponsor/quote').length, 1);
    assert.equal(w.executes().length, 0, 'nothing sent');
  });

  void it('GET /sponsor/info on the public route; the quote and the batch on the account route', async () => {
    const w = await world({ usdc: 10_000_000n, routed: true });
    await w.sponsor.sendCalls(w.account, [approve], {});
    assert.deepEqual(w.routes, ['public:/sponsor/info', 'account:/sponsor/quote', 'account:/sponsor/execute']);
  });

  void it('a self-paid batch says it turns on the account code (EIP-7702); one plain call to another address does not', async () => {
    const w = await world({ native: 10n ** 17n, info: { enabled: false } });
    await w.sponsor.sendCalls(w.account, [approve, swap], {}).catch(() => undefined);
    assert.equal(w.shown[0]!.networkFee?.payer, 'account-bnb');
    assert.ok(
      w.shown[0]!.notes!.includes("If Trading doesn't run SNAP!'s account code yet, it also turns it on (EIP-7702) so it can send these calls as one transaction. This stays on."),
      w.shown[0]!.notes!.join(' | '),
    );
    const one = await world({ native: 10n ** 17n, info: { enabled: false } });
    await one.sponsor.sendCalls(one.account, [approve], {}).catch(() => undefined);
    assert.ok(!(one.shown[0]!.notes ?? []).some((n) => /EIP-7702|account code/.test(n)), 'a plain transaction: no account code');
  });

  void it("a self-paid transaction offers the network's price (at least 0.2 gwei), never twice it", async () => {
    const w = await world({ native: 10n ** 17n, info: { enabled: false } });
    await w.sponsor.sendCalls(w.account, [approve, swap], {}).catch(() => undefined);
    const tx = w.raw[0] ? parseTransaction(w.raw[0]) : undefined;
    // eth_gasPrice is 0.1 gwei in this world: the 0.2 gwei floor (the old rule doubled it).
    assert.equal(tx?.maxFeePerGas, 200_000_000n);
  });

  void it('a plan confirmed earlier (no sheet now) still asks before the gas account pays', async () => {
    const w = await world({ autoGas: true, gasBalance: 5_000_000n });
    await w.sponsor.sendCalls(w.account, [approve], { intent: { title: 'Launch', preConfirmed: true } });
    assert.equal(w.shown.length, 1);
    assert.equal(w.shown[0]!.intent!.title, 'The network fee comes from your gas account');
    assert.ok(w.shown[0]!.notes!.some((n) => /learns that Trading is yours/.test(n)));
    // Paid in USDC instead: the confirmed plan needs no sheet.
    const u = await world({ usdc: 10_000_000n });
    await u.sponsor.sendCalls(u.account, [approve], { intent: { title: 'Launch', preConfirmed: true } });
    assert.equal(u.shown.length, 0);
  });

  void it("a Max of BNB keeps the fee back only when the account's BNB is the only way to pay", async () => {
    const onlyBnb = await world({ native: 10n ** 16n });
    assert.ok((await onlyBnb.sponsor.feeReserve(onlyBnb.account, 'native')) > 0n);
    const withUsdc = await world({ native: 10n ** 16n, usdc: 10_000_000n });
    assert.equal(await withUsdc.sponsor.feeReserve(withUsdc.account, 'native'), 0n);
    // The gas account could pay, but that links the account to the main account: its own BNB keeps the fee back.
    const viaGas = await world({ native: 10n ** 16n, autoGas: true, gasBalance: 5_000_000n });
    assert.ok((await viaGas.sponsor.feeReserve(viaGas.account, 'native')) > 0n);
    // Max of USDC with nothing else to pay: the fee's cap stays in USDC, even with a gas account.
    const usdcOnly = await world({ usdc: 10_000_000n, autoGas: true, gasBalance: 5_000_000n });
    assert.ok((await usdcOnly.sponsor.feeReserve(usdcOnly.account, USDC)) > 0n);
  });

  void it('BNB that an earlier call delivers (a USDC to BNB swap before a buy) adds no WBNB unwrap', async () => {
    const w = await world({ usdc: 10_000_000n, wbnb: 10n ** 16n });
    const buy = { address: ROUTER, data: '0x12345678' as Hex, value: 4n * 10n ** 15n };
    await w.sponsor.sendCalls(w.account, [approve, swap, buy], { spends: [{ token: USDC, amount: 5_000_000n }], nativeIn: 4n * 10n ** 15n });
    const calls = (w.executes()[0]!.body.batch as { calls: { target: Hex }[] }).calls;
    assert.equal(calls.length, 3);
    assert.ok(!calls.some((c) => getAddress(c.target) === WBNB), 'no WBNB.withdraw in front');
  });
});

void describe('a split move back whose second answer is lost', () => {
  void it('keeps the sent and the maybe-sent transfers, and drops (and reports) the ones never tried', async () => {
    const w = await world({ usdc: 30_000_000n, maxCalls: 4, code: '0xef0100' as Hex, execute: [{ status: 200, body: { hash: HASH, gasUsed: '1', delegated: true, feeToken: USDC, fee: '60000' } }, 'drop'], nonceRead: async () => Promise.reject(new Error('mixnet drop')) });
    const store = new Map<string, unknown>([['subwallets', [{ index: 0, label: 'Trading', createdAt: 1 }]]]);
    const records = {
      load: async <T>(name: string, fallback: T) => (store.has(name) ? (store.get(name) as T) : fallback),
      update: async <T>(name: string, fallback: T, change: (v: T) => T) => {
        const next = change(store.has(name) ? (store.get(name) as T) : fallback);
        store.set(name, next);
        return next;
      },
    };
    const nvda = ASSETS.NVDA!;
    const tsla = ASSETS.TSLA!;
    const holdings = new Map<string, bigint>([[USDC, 30_000_000n], [getAddress(nvda.underlying), 2n * 10n ** 18n], [getAddress(tsla.underlying), 3n * 10n ** 18n]]);
    const usdcRelay = getAddress(relayOf('USDC')!.address);
    w.receipts.push({
      logs: [{ address: usdcRelay, topics: encodeEventTopics({ abi: snapRelayAbi, eventName: 'Deposited', args: { index: 16n, depositor: w.account.address } }), data: '0x', blockNumber: 10n, transactionHash: HASH, logIndex: 0, blockHash: HASH, transactionIndex: 0, removed: false }],
    });
    const solo = {
      chain: undefined,
      multicall: async ({ contracts }: { contracts: { address: string; functionName: string }[] }) =>
        contracts.map((c) => ({
          status: 'success',
          result: c.functionName === 'getEthBalance' ? 0n : c.functionName === 'balanceOf' ? (holdings.get(getAddress(c.address)) ?? 0n) : c.functionName === 'isOperator' ? false : c.functionName === 'confidentialBalanceOf' ? `0x${'0'.repeat(64)}` : 0n,
        })),
    };
    const deps = {
      session: () => w.session, ready: async () => {}, records,
      publicClient: { getBlockNumber: async () => 9n },
      soloClient: solo,
      gate: { isAhead: () => false, batch: async () => {} },
      zama: { encrypt: async () => ({ handles: [HASH, HASH], inputProof: '0x' }) },
      write: async () => assert.fail('nothing goes through write()'),
      sendCalls: w.sponsor.sendCalls,
      feeFor: w.sponsor.feeFor,
    } as unknown as LiveModuleDeps;
    const relay = createRelay(deps);
    const r = await relay.returnMany(0, [{ asset: 'USDC', amount: 20_000_000n }, { asset: 'NVDA' }, { asset: 'TSLA' }]);
    assert.equal(w.executes().length, 2, 'the third transaction is never tried');
    assert.deepEqual(r.tickets.map((t) => t.asset), ['USDC', 'NVDA']);
    assert.equal(r.tickets[0]!.hash, HASH);
    assert.equal(r.tickets[1]!.hash, undefined, "the lost one never got the first transaction's hash");
    assert.deepEqual(r.failed.map((f) => [f.i, f.asset]), [[2, 'TSLA']]);
    assert.match(r.failed[0]!.error, /^Not sent/);
    assert.deepEqual((store.get('relay') as StoredTicket[]).map((t) => t.asset).sort(), ['NVDA', 'USDC']);
  });
});

void describe('the demo sponsor', () => {
  void it('takes the fee as the transaction goes out, not after the progress ends; and BNB an earlier call delivers is not spent', async () => {
    const keys = createKeys(memoryStore());
    await keys.restore(PHRASE, 'pass1234');
    const session = keys.session();
    const events: string[] = [];
    const spendsSeen: { asset: string; amount: bigint }[][] = [];
    const ctx = createMockProtocolContext(
      {
        session: () => session,
        speed: 0.001,
        gate: createGate({ accountOf: async (a) => ({ kind: 'sub-wallet', address: a.address, index: 0, label: 'Trading' }) }),
        ledger: { balance: () => 0n, adjust: () => {}, gas: () => 0n, spendGas: () => {}, addGas: () => {} },
        funding: {} as never,
        sponsor: {
          fee: (_i, spends, estimate) => (spendsSeen.push([...spends]), networkFee({ payer: 'account', token: 'USDC', amount: 20_000n, max: 40_000n, usd: 0.02, estimate, gas: 1n, transactions: 1 }, 'Trading')),
          charge: () => void events.push('charge'),
        },
      },
      'flap',
    );
    await ctx.sendCalls(0, [approve, { address: ROUTER, abi: parseAbi(['function buy() payable']), functionName: 'buy', value: 10n ** 15n }], { onProgress: (p) => void events.push(p.step), nativeIn: 10n ** 15n });
    assert.deepEqual(events, ['signing', 'charge', 'sending', 'confirming']);
    assert.ok(spendsSeen.every((l) => !l.some((x) => x.asset === 'BNB')), 'the swap delivered the BNB the buy sends');
  });
});
