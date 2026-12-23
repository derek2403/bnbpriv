// The main account's network fee through the gas station (no EIP-7702): the planner (own, drip, a top-up first with or
// without an advance, nothing can pay), the steps it puts in the one sheet, the advance (POST /gas/advance) and its
// answers, the write path's advance and its failures (never a silent 'sending'), and demo mode's zero-BNB wallet.
// No network: a fake JSON-RPC endpoint and a fake backend.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { decodeFunctionData, encodeFunctionResult, getAddress, keccak256, multicall3Abi, parseAbi, parseEther, recoverTypedDataAddress, toHex, type Hex, type PublicClient } from 'viem';

import { UserRejectedError, type Progress, type SignRequest } from '../src/api.ts';
import { ZAMA_ACL } from '../src/chain.ts';
import { createGate } from '../src/confirm.ts';
import {
  ADVANCE_STEP,
  advanceWant,
  DEFAULT_MAX_ADVANCE_WEI,
  dripCostMicro,
  dripTarget,
  DRIP_STEP,
  gasAdvanceTyped,
  LaterGasError,
  laterGasLines,
  laterGasOf,
  laterStep,
  MAIN_GAS_UNITS,
  MainGasError,
  NOTHING_PAYS,
  NoMainGasError,
  parseGasAccount,
  planMainGasFrom,
  shortOf,
  topUpIntent,
  viaAdvance,
  withAdvance,
  withMainGas,
  type MainGasInputs,
} from '../src/gas.ts';
import { createKeys, memoryStore } from '../src/keys.ts';
import { aclAbi } from '../src/live/access.ts';
import { createGas, type GasDeps } from '../src/live/gas.ts';
import { createLive } from '../src/live/index.ts';
import { createMock } from '../src/mock.ts';

const PHRASE = 'test test test test test test test test test test test junk';
const VIEWER = getAddress('0x1111111111111111111111111111111111111111');
const STATION = getAddress('0x2222222222222222222222222222222222222222');
const BACKEND = 'https://api.test';
const ADVANCE_HASH = `0x${'ad'.repeat(32)}` as Hex;
const GWEI = 1_000_000_000n;
/** What the wallet offers when recent blocks took 0.2 gwei (the fakes below): 0.2 x 1.1. */
const OFFER = 220_000_000n;
const USDC = (n: number) => BigInt(Math.round(n * 1e6));

// ------------------------------------------------------------------ the planner (pure)

/** A relay deposit and its setOperator at 2 gwei offered, with the 1.5x margin. */
const DEPOSIT_FEE = (MAIN_GAS_UNITS.relayDeposit + MAIN_GAS_UNITS.setOperator) * 2n * GWEI;
const base = (over: Partial<MainGasInputs> = {}): MainGasInputs => ({
  wantWei: (DEPOSIT_FEE * 3n) / 2n,
  minWei: DEPOSIT_FEE,
  feeWei: DEPOSIT_FEE,
  balance: 0n,
  gasPriceWei: 2n * GWEI,
  autoGas: true,
  info: { enabled: true, feeBps: 200, minTopUp: USDC(1), bnbUsd: 600 },
  gasAccount: { balance: 0n, debt: 0n },
  privateUsdc: USDC(97),
  ...over,
});

void describe('planMainGasFrom', () => {
  void it('own: the main account holds the BNB (nothing else needed)', () => {
    assert.deepEqual(planMainGasFrom(base({ balance: parseEther('1'), info: undefined, gasAccount: undefined, privateUsdc: undefined })), { kind: 'own', feeWei: DEPOSIT_FEE });
  });

  void it('drip: the gas account covers the BNB, its station fee and transfer', () => {
    const p = planMainGasFrom(base({ gasAccount: { balance: USDC(5), debt: 0n } }));
    assert.equal(p.kind, 'drip');
    assert.ok(p.kind === 'drip' && p.costUsd > 0 && p.costUsd < 5);
  });

  void it('topup-first with an advance: zero BNB, an empty gas account, private USDC', () => {
    const p = planMainGasFrom(base());
    assert.equal(p.kind, 'topup-first');
    if (p.kind !== 'topup-first') return;
    assert.equal(p.advance, true);
    // Whole USDC, at least the station's smallest top-up, and enough for the advance, the drip and its margin.
    assert.equal(p.usdc % USDC(1), 0n);
    assert.ok(p.usdc >= USDC(1));
    assert.ok(p.usdc <= USDC(10), `a few dollars, not ${p.usdc}`);
  });

  void it('topup-first without an advance: the main account can pay the top-up but not the action', () => {
    const topUpFee = MAIN_GAS_UNITS.confidentialTransfer * 2n * GWEI;
    const p = planMainGasFrom(base({ balance: topUpFee * 2n, wantWei: topUpFee * 10n, minWei: topUpFee * 7n }));
    assert.equal(p.kind, 'topup-first');
    assert.equal(p.kind === 'topup-first' && p.advance, false);
  });

  void it('a top-up leaves the USDC the action spends, and repays an old debt first', () => {
    // 97 private USDC, the action moves 96.5: what is left can't reach the station's minimum.
    const p = planMainGasFrom(base({ spendUsdc: USDC(96.5) }));
    assert.deepEqual(p, { kind: 'none', reason: NOTHING_PAYS });
    // A gas account whose credit an old debt eats: the main account pays the top-up itself, and the top-up covers the
    // debt as well as the fee.
    const want = { wantWei: parseEther('0.01'), minWei: parseEther('0.008'), feeWei: parseEther('0.0066') };
    const clean = planMainGasFrom(base({ ...want, balance: parseEther('0.0025'), gasAccount: { balance: USDC(1), debt: 0n } }));
    const owed = planMainGasFrom(base({ ...want, balance: parseEther('0.0025'), gasAccount: { balance: USDC(1), debt: USDC(1) } }));
    assert.equal(owed.kind, 'topup-first');
    assert.equal(owed.kind === 'topup-first' && owed.advance, false);
    assert.ok(clean.kind === 'topup-first' && owed.kind === 'topup-first' && owed.usdc > clean.usdc, 'the debt is in the top-up');
  });

  void it('none: nothing can pay, with the reason', () => {
    assert.deepEqual(planMainGasFrom(base({ privateUsdc: 0n })), { kind: 'none', reason: NOTHING_PAYS });
    assert.deepEqual(planMainGasFrom(base({ privateUsdc: undefined })), { kind: 'none', reason: NOTHING_PAYS });
    assert.match((planMainGasFrom(base({ autoGas: false })) as { reason: string }).reason, /turn on "Cover network fees automatically"/);
    assert.match((planMainGasFrom(base({ info: undefined })) as { reason: string }).reason, /can't be reached/);
    assert.match((planMainGasFrom(base({ info: { enabled: false, feeBps: 200, minTopUp: USDC(1), bnbUsd: 600 } })) as { reason: string }).reason, /is off/);
    assert.match((planMainGasFrom(base({ info: { enabled: true, feeBps: 200, minTopUp: USDC(1), bnbUsd: null } })) as { reason: string }).reason, /no BNB price/);
    // An advance still owed and no BNB for the top-up: chicken and egg, said plainly.
    assert.match((planMainGasFrom(base({ gasAccount: { balance: 0n, debt: USDC(0.5) } })) as { reason: string }).reason, /advance isn't repaid/);
    // Fees above what an advance may send.
    assert.match((planMainGasFrom(base({ gasPriceWei: 10_000n * GWEI })) as { reason: string }).reason, /too high/);
  });

  void it('none turns into own when the main account holds the fee without the margin', () => {
    assert.deepEqual(planMainGasFrom(base({ balance: DEPOSIT_FEE, privateUsdc: 0n })), { kind: 'own', feeWei: DEPOSIT_FEE });
  });

  void it('the gas top-up itself: a drip if the gas account can, else an advance (never a top-up first)', () => {
    const want = MAIN_GAS_UNITS.confidentialTransfer * 2n * GWEI;
    const t = { wantWei: (want * 3n) / 2n, minWei: want, feeWei: want, forTopUp: true };
    assert.equal(planMainGasFrom(base({ ...t, gasAccount: { balance: USDC(5), debt: 0n } })).kind, 'drip');
    const a = planMainGasFrom(base({ ...t }));
    assert.equal(a.kind, 'topup-first');
    assert.equal(a.kind === 'topup-first' && a.advance, true);
    assert.match((planMainGasFrom(base({ ...t, gasAccount: { balance: 0n, debt: 1n } })) as { reason: string }).reason, /advance isn't repaid/);
  });

  void it('one advance per wallet per day: never offered again within 24 hours of the last', () => {
    const now = 1_800_000_000_000;
    const t = { wantWei: (MAIN_GAS_UNITS.confidentialTransfer * 3n * GWEI) / 1n, minWei: MAIN_GAS_UNITS.confidentialTransfer * 2n * GWEI, feeWei: MAIN_GAS_UNITS.confidentialTransfer * 2n * GWEI, forTopUp: true };
    const recent = { balance: 0n, debt: 0n, lastAdvanceAt: now - 3 * 3_600_000 };
    for (const p of [planMainGasFrom(base({ now, gasAccount: recent })), planMainGasFrom(base({ ...t, now, gasAccount: recent }))]) {
      assert.equal(p.kind, 'none');
      assert.match((p as { reason: string }).reason, /already advanced BNB to this wallet in the last day \(again in about 21 hours\)/);
    }
    // A day later it is offered again; with BNB for the top-up's own fee no advance is needed at all.
    const old = { balance: 0n, debt: 0n, lastAdvanceAt: now - 25 * 3_600_000 };
    assert.equal((planMainGasFrom(base({ now, gasAccount: old })) as { advance?: boolean }).advance, true);
    const topUpFee = MAIN_GAS_UNITS.confidentialTransfer * 2n * GWEI;
    const own = planMainGasFrom(base({ now, gasAccount: recent, balance: topUpFee * 2n, wantWei: topUpFee * 10n, minWei: topUpFee * 7n }));
    assert.equal(own.kind === 'topup-first' && own.advance, false);
  });
});

void describe('drip and advance sizing: never more than the transactions need', () => {
  const at = 220_000_000n; // the network's 0.2 gwei x 1.1
  const fee = (MAIN_GAS_UNITS.relayDeposit + MAIN_GAS_UNITS.setOperator) * at;
  const inputs = (over: Partial<MainGasInputs> = {}) => base({ wantWei: (fee * 3n) / 2n, minWei: fee, feeWei: fee, gasPriceWei: at, ...over });

  void it('a drip brings 1.25x the fee and is short only below 1.1x', () => {
    assert.equal(dripTarget(1_000n), 1_250n);
    assert.equal(dripTarget(1_000n, 500n), 1_750n, 'plus the BNB the transaction sends');
    assert.equal(shortOf(1_099n, 1_000n), true);
    assert.equal(shortOf(1_100n, 1_000n), false);
    // The plan's drip cost is for 1.25x the fee, priced with the station's transfer and fee.
    const p = planMainGasFrom(inputs({ gasAccount: { balance: USDC(5), debt: 0n } }));
    assert.ok(p.kind === 'drip');
    const exact = dripCostMicro(dripTarget(fee), at, { bnbUsd: 600, feeBps: 200 });
    assert.equal(p.kind === 'drip' && p.costUsd, Number(exact) / 1e6);
  });

  void it('an advance covers the top-up and the action after it, so no drip follows it (the live run: +0.0024 BNB more)', () => {
    const p = planMainGasFrom(inputs());
    assert.ok(p.kind === 'topup-first' && p.advance);
    if (p.kind !== 'topup-first') return;
    const topUpFee = MAIN_GAS_UNITS.confidentialTransfer * at;
    assert.equal(p.advanceWei, dripTarget(topUpFee) + dripTarget(fee), "the top-up's 1.25x and the action's 1.25x");
    // What the main account holds after the top-up covers the action at 1.25x: the write path finds no shortfall.
    const after = p.advanceWei! - topUpFee;
    assert.equal(shortOf(after, fee), false);
    // Within the station's limit: a big action gets the limit (and a drip for the rest).
    const big = planMainGasFrom(inputs({ minWei: parseEther('0.01'), wantWei: parseEther('0.015'), feeWei: parseEther('0.01') }));
    assert.ok(big.kind === 'topup-first' && big.advanceWei === DEFAULT_MAX_ADVANCE_WEI);
    // The plan's advance rides on the options to the write path.
    assert.equal(advanceWant(withAdvance(undefined, 123n)), 123n);
    assert.equal(advanceWant(withAdvance(undefined)), undefined);
    assert.equal(viaAdvance(withAdvance(undefined)), true);
  });
});

void describe("a move back's later withdrawals: planned at its sheet, run within what it confirmed", () => {
  const at = 220_000_000n;
  const two = 2n * MAIN_GAS_UNITS.relayWithdraw * at;
  const later = (over: Partial<MainGasInputs> = {}) => planMainGasFrom(base({ wantWei: (two * 3n) / 2n, minWei: two, feeWei: two, gasPriceWei: at, ...over }));

  void it('the sheet says each withdrawal\'s fee and who pays it; a short gas account adds the top-up first', () => {
    const own = later({ balance: parseEther('1') });
    assert.deepEqual(laterGasLines(own, 2, 600), [`Your main account's 2 withdrawals, one per token: network fee about 0.00077 BNB (about $0.46) in all, paid with its BNB.`]);
    assert.deepEqual(laterGasOf(own, 2), { count: 2, feeWei: two.toString(), capWei: ((two * 3n) / 2n).toString() });
    const drip = later({ gasAccount: { balance: USDC(5), debt: 0n } });
    assert.match(laterGasLines(drip, 2)[0]!, /paid from your gas account/);
    // The live case: no BNB, $0 left in the gas account, private USDC: a top-up first, with an advance.
    const short = later();
    assert.ok(short.kind === 'topup-first' && short.advance);
    const lines = laterGasLines(short, 2);
    assert.match(lines[1]!, /^Top up your gas account with \d+ USDC from your private balance first/);
    assert.match(lines[1]!, /advances the BNB for that top-up/);
    assert.match(lines[1]!, /Confirmed with this sheet: it goes ahead without asking again/);
    const c = laterGasOf(short, 2)!;
    assert.deepEqual([c.topUpUsdc, c.advance], [short.kind === 'topup-first' ? short.usdc.toString() : '', true]);
    // Nothing can pay: the sheet says so, and nothing is confirmed.
    const none = later({ privateUsdc: 0n });
    assert.match(laterGasLines(none, 1)[0]!, /can't pay the network fee of the one withdrawal yet: add private USDC or BNB\. Until then the funds wait safely in the relay/);
    assert.equal(laterGasOf(none, 1), undefined);
  });

  void it('laterStep: the confirmed top-up at most, a drip, or plain words for anything more', () => {
    const short = later();
    const confirmed = laterGasOf(short, 2)!;
    assert.deepEqual(laterStep(short, confirmed), { kind: 'topup', usdc: (short as { usdc: bigint }).usdc, advance: true });
    assert.deepEqual(laterStep(later({ gasAccount: { balance: USDC(5), debt: 0n } }), confirmed), { kind: 'drip' });
    assert.deepEqual(laterStep(later({ balance: parseEther('1') }), confirmed), { kind: 'own' });
    const words = (f: () => unknown, re: RegExp) => assert.throws(f, (e: unknown) => e instanceof LaterGasError && re.test(e.message));
    // A bigger top-up than confirmed, none confirmed, no advance confirmed, fees above the cap, nothing can pay.
    words(() => laterStep(short, { ...confirmed, topUpUsdc: '1' }), /needs a top-up of \d+ USDC for the withdrawal's network fee, more than the 0 USDC you confirmed|more than the/);
    words(() => laterStep(short, undefined), /it needs a top-up of \d+ USDC from your private balance/);
    words(() => laterStep(short, { ...confirmed, advance: undefined }), /no advance from the gas station was confirmed/);
    words(() => laterStep(later({ gasPriceWei: at * 3n, feeWei: two * 3n, gasAccount: { balance: USDC(50), debt: 0n } }), confirmed), /The network fee rose to about .* more than the .* you confirmed/);
    words(() => laterStep(later({ privateUsdc: 0n }), confirmed), /^Nothing can pay the withdrawal's network fee: add private USDC or BNB$/);
  });
});

void describe('withMainGas: the gas in the one sheet', () => {
  const own = [{ label: 'Deposit USDC into the relay', functionName: 'deposit' }];
  const intent = { title: 'Add 10 USDC to Trader 2', rows: [{ label: 'To', value: 'Trader 2' }], steps: own };

  void it('own: the intent as it was, with the fee estimate', () => {
    const r = withMainGas(intent, { kind: 'own', feeWei: 5n }, { title: 'x', own });
    assert.equal(r.intent, intent);
    assert.deepEqual(r.extra, { fee: 5n });
  });

  void it('topup-first with an advance: the advance and the top-up are the first steps (in that order), the fee is the gas account', () => {
    const r = withMainGas(intent, { kind: 'topup-first', usdc: USDC(3), advance: true, wantWei: 9n, feeWei: 6n, costUsd: 1 }, { title: 'x', own });
    const labels = r.intent!.steps!.map((s) => s.label);
    assert.equal(labels[0], 'The gas station advances the BNB for this top-up, repaid from it');
    assert.equal(labels[1], 'Top up your gas account with 3 USDC from your private balance');
    assert.equal(r.intent!.steps![1]!.functionName, 'confidentialTransfer');
    assert.ok(r.intent!.steps!.some((s) => s.functionName === DRIP_STEP.functionName));
    assert.equal(r.intent!.title, intent.title);
    assert.ok(r.intent!.rows!.some((x) => x.label === 'Gas account top-up' && /3 USDC/.test(x.value)));
    assert.deepEqual(r.extra!.gasAccount, { wei: 9n });
    assert.match(r.extra!.notes!.join(' '), /advances it/);
    // The screen's object is never changed.
    assert.equal(intent.steps.length, 1);
  });

  void it('an intent without steps gets the action\'s own (else the action would ask again)', () => {
    const r = withMainGas({ title: 'Send 5 USDC' }, { kind: 'drip', costUsd: 0.1, wantWei: 3n, feeWei: 2n }, { title: 'x', own });
    assert.deepEqual(r.intent!.steps!.map((s) => s.functionName), ['GasDrip', 'deposit']);
  });

  void it('topUpIntent with an advance lists it before the transfer', () => {
    const t = topUpIntent(USDC(5), STATION, { advance: true });
    assert.deepEqual(t.steps!.map((s) => s.functionName), ['GasAdvance', 'confidentialTransfer']);
    assert.match(t.feePayer!, /advances/);
  });

  void it('reads the debt and keeps each entry\'s kind: an advance, a sponsored batch, a top-up that repaid the advance', () => {
    const v = parseGasAccount(
      {
        balance: '3620000',
        debt: '0',
        history: [
          { at: 3, kind: 'sponsor', amount: '20000', to: VIEWER, sentWei: '0', hash: ADVANCE_HASH },
          { at: 2, kind: 'topup', amount: '5000000', repaid: '1380000', hash: ADVANCE_HASH },
          { at: 1, kind: 'advance', amount: '1380000', to: VIEWER, sentWei: '1000', hash: ADVANCE_HASH },
          { at: 0, kind: 'something-new', amount: '1', hash: ADVANCE_HASH },
        ],
      },
      () => undefined,
    );
    assert.equal(v.debt, 0n);
    assert.deepEqual(v.history.map((h) => h.kind), ['sponsor', 'topup', 'advance', 'drip']);
    assert.equal(v.history[1]!.repaid, 1_380_000n);
    assert.equal(v.history[2]!.repaid, undefined, 'only a top-up repays');
  });
});

// ------------------------------------------------------------------ a fake network

type Rpc = { id: number; method: string; params: unknown[] };
const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';
const ethBalanceAbi = parseAbi(['function getEthBalance(address) view returns (uint256)']);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function fakeNetwork(o: { balance: bigint; advance?: { status: number; body: Record<string, unknown> }; gasAccount?: 'empty' | 'ok' }) {
  const events: string[] = [];
  const advances: Record<string, unknown>[] = [];
  let balance = o.balance;
  const answer = (r: Rpc): unknown => {
    events.push(`rpc:${r.method}`);
    switch (r.method) {
      case 'eth_chainId':
        return '0x61';
      case 'eth_gasPrice':
        return toHex(GWEI);
      case 'eth_feeHistory':
        // Recent blocks took 0.2 gwei while eth_gasPrice says 1: the wallet offers 0.22 (gasPrice.ts).
        return { oldestBlock: '0x1', baseFeePerGas: Array(21).fill('0x0'), gasUsedRatio: Array(20).fill(0.1), reward: Array(20).fill([toHex(GWEI / 5n)]) };
      case 'eth_estimateGas':
        return toHex(150_000n);
      case 'eth_getBalance':
        return toHex(balance);
      case 'eth_call': {
        const call = r.params[0] as { to: string; data: Hex };
        if (call.to.toLowerCase() === MULTICALL3) {
          const { args } = decodeFunctionData({ abi: multicall3Abi, data: call.data });
          const calls = (args[0] as readonly { callData: Hex }[]).map(() => ({ success: true, returnData: encodeFunctionResult({ abi: ethBalanceAbi, functionName: 'getEthBalance', result: balance }) }));
          return encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result: calls });
        }
        return encodeFunctionResult({ abi: aclAbi, functionName: 'multicall', result: [] });
      }
      case 'eth_blockNumber':
        return '0x10';
      case 'eth_getTransactionCount':
        return '0x0';
      case 'eth_getBlockByNumber':
        return { baseFeePerGas: null, number: '0x10', hash: `0x${'ab'.repeat(32)}`, timestamp: '0x1', transactions: [] };
      case 'eth_maxPriorityFeePerGas':
        return '0x0';
      case 'eth_sendRawTransaction':
        return keccak256(r.params[0] as Hex);
      case 'eth_getTransactionReceipt':
        return {
          status: '0x1', logs: [], blockNumber: '0x10', blockHash: `0x${'ab'.repeat(32)}`, transactionHash: r.params[0],
          transactionIndex: '0x0', from: VIEWER, to: ZAMA_ACL, cumulativeGasUsed: '0x1', gasUsed: '0x1', effectiveGasPrice: '0x1',
          logsBloom: `0x${'00'.repeat(256)}`, type: '0x0', contractAddress: null,
        };
      default:
        throw new Error(`unexpected ${r.method}`);
    }
  };
  const fetch = (async (url: string, init?: { body?: string }) => {
    if (url.startsWith(BACKEND)) {
      const path = url.slice(BACKEND.length);
      events.push(`backend:${path}`);
      if (path === '/gas/info') return json({ station: STATION, feeBps: 200, minTopUp: '1000000', maxDripWei: parseEther('0.01').toString(), bnbUsd: 600, maxAdvanceWei: DEFAULT_MAX_ADVANCE_WEI.toString() });
      if (path === '/gas/account') return json({ balance: o.gasAccount === 'ok' ? '5000000' : '0', debt: '0', history: [] });
      if (path === '/gas/drip') return o.gasAccount === 'ok' ? json({ hash: `0x${'ee'.repeat(32)}`, sentWei: '1', cost: '1000', balance: '4999000' }) : json({ error: 'Top up your gas account or add BNB' }, 402);
      if (path === '/gas/advance') {
        const body = JSON.parse(init!.body!) as Record<string, unknown>;
        advances.push(body);
        if (o.advance) return json(o.advance.body, o.advance.status);
        balance += BigInt(body.wantWei as string);
        return json({ hash: ADVANCE_HASH, amount: body.wantWei, cost: '400000', debt: '400000' });
      }
      return json({ error: 'not found' }, 404);
    }
    const body = JSON.parse(init!.body!) as Rpc | Rpc[];
    const one = (r: Rpc) =>
      r.method === 'eth_fillTransaction'
        ? { jsonrpc: '2.0', id: r.id, error: { code: -32601, message: 'the method eth_fillTransaction does not exist' } }
        : { jsonrpc: '2.0', id: r.id, result: answer(r) };
    return json(Array.isArray(body) ? body.map(one) : one(body));
  }) as unknown as typeof globalThis.fetch;
  return { fetch, events, advances, balance: () => balance };
}

async function liveWith(net: ReturnType<typeof fakeNetwork>, confirm?: (r: SignRequest) => Promise<boolean>) {
  const store = memoryStore();
  const keys = createKeys(store);
  await keys.restore(PHRASE, 'pass1234');
  const live = createLive({ config: { mode: 'live', fetch: net.fetch, rpcUrl: 'https://rpc.test', backendUrl: BACKEND, autoGas: true, confirm }, session: () => keys.session(), store });
  return { live, keys };
}

const grantStep = { label: 'Share', functionName: 'multicall', contract: ZAMA_ACL };

void describe('the advance (live)', () => {
  void it('the write path asks the station for an advance before sending, inside the one confirmed sheet', async () => {
    const net = fakeNetwork({ balance: 0n });
    const asked: SignRequest[] = [];
    const { live, keys } = await liveWith(net, async (r) => (asked.push(r), true));
    const intent = { title: 'Top up', steps: [ADVANCE_STEP, grantStep] };
    await live.access.grant(VIEWER, 7, undefined, withAdvance({ intent }));
    // One sheet (the transaction's); the advance was a planned step of it.
    assert.equal(asked.length, 1);
    assert.equal(net.advances.length, 1);
    const a = net.advances[0]!;
    assert.equal(a.main, keys.address());
    assert.equal(typeof a.deadline, 'number');
    // 1.25x the real estimate's fee at the price offered: recent blocks' 0.2 gwei x 1.1, not twice eth_gasPrice (1 gwei).
    assert.equal(a.wantWei, ((150_000n * OFFER * 5n) / 4n).toString(), 'sized from the real estimate: 1.25x its fee at 0.22 gwei');
    const signer = await recoverTypedDataAddress({
      ...gasAdvanceTyped({ main: a.main as Hex, wantWei: BigInt(a.wantWei as string), nonce: BigInt(a.nonce as string), deadline: BigInt(a.deadline as number) }),
      signature: a.signature as Hex,
    });
    assert.equal(signer, keys.address());
    const adv = net.events.indexOf('backend:/gas/advance');
    const sent = net.events.indexOf('rpc:eth_sendRawTransaction');
    assert.ok(adv >= 0 && sent > adv, 'the advance comes before the transaction');
    assert.ok(!net.events.includes('backend:/gas/drip'), 'no drip from an empty gas account');
  });

  void it('a refused advance fails the transaction visibly, nothing sent, and never reports "sending"', async () => {
    for (const [status, body, text] of [
      [409, { error: 'owed', code: 'advance-outstanding' }, /isn't repaid yet/],
      [402, { error: 'The gas station advances at most 3000 wei', code: 'not-eligible', reason: 'over-max' }, /can't advance BNB to this wallet: The gas station advances at most/],
      [429, { error: 'busy', code: 'rate-limited', retryAt: Date.now() + 120_000 }, /busy: try again in about 2 minutes/],
      // The usual 429: this wallet's one advance of the day. Not "busy", and in hours.
      [
        429,
        { error: 'This account had an advance in the last 24 hours; try again later', code: 'rate-limited', retryAt: Date.now() + 5 * 3_600_000 },
        /already advanced BNB to this wallet in the last day: add BNB to your main account, or try again in about 5 hours/,
      ],
      [503, { error: 'low', code: 'off' }, /can't advance BNB right now/],
    ] as const) {
      const net = fakeNetwork({ balance: 0n, advance: { status, body } });
      const { live } = await liveWith(net, async () => true);
      const steps: Progress[] = [];
      await assert.rejects(
        live.access.grant(VIEWER, 7, undefined, withAdvance({ intent: { title: 'Top up', steps: [ADVANCE_STEP, grantStep] }, onProgress: (p) => steps.push(p) })),
        (e: unknown) => e instanceof MainGasError && text.test(e.message) && /Nothing was sent/.test(e.message),
      );
      assert.ok(!net.events.includes('rpc:eth_sendRawTransaction'), `nothing sent (${status})`);
      assert.ok(!steps.some((p) => p.step === 'sending'), 'no "sending" while the fee is being found');
    }
  });

  void it('an advance the station turns down because the gas account covers it becomes a drip', async () => {
    const net = fakeNetwork({ balance: 0n, gasAccount: 'ok', advance: { status: 402, body: { error: 'Your gas account covers this', code: 'not-eligible', reason: 'gas-account-covers' } } });
    const { live } = await liveWith(net, async () => true);
    await live.access.grant(VIEWER, 7, undefined, withAdvance({ intent: { title: 'Top up', steps: [ADVANCE_STEP, grantStep] } }));
    const adv = net.events.indexOf('backend:/gas/advance');
    const drip = net.events.indexOf('backend:/gas/drip');
    const sent = net.events.indexOf('rpc:eth_sendRawTransaction');
    assert.ok(adv >= 0 && drip > adv && sent > drip, 'advance refused, then a drip, then the transaction');
  });

  void it('a failed drip reports no "sending" either (a relay deposit would count itself under way)', async () => {
    const net = fakeNetwork({ balance: 0n, gasAccount: 'empty' });
    const { live } = await liveWith(net, async () => true);
    const steps: Progress[] = [];
    await assert.rejects(live.access.grant(VIEWER, 7, undefined, { onProgress: (p) => steps.push(p) }), MainGasError);
    assert.ok(net.events.includes('backend:/gas/drip'));
    assert.ok(!steps.some((p) => p.step === 'sending'));
  });
});

// ------------------------------------------------------------------ createGas: the planner's reads, topUp, advance

function gasWith(net: ReturnType<typeof fakeNetwork>, o: { usdc?: bigint; confirm?: (r: SignRequest) => Promise<boolean>; feeHistory?: boolean; publicFetch?: typeof fetch; accountFetch?: typeof fetch } = {}) {
  const store = memoryStore();
  const keys = createKeys(store);
  const sent: { to: string; amount: bigint; opts: unknown }[] = [];
  const ready = keys.restore(PHRASE, 'pass1234');
  const client = {
    getGasPrice: async () => (net.events.push('read:gasPrice'), GWEI),
    getBalance: async () => (net.events.push('read:balance'), net.balance()),
    readContract: async () => `0x${'11'.repeat(32)}`,
    waitForTransactionReceipt: async () => ({ status: 'success' }),
    ...(o.feeHistory ? { getFeeHistory: async () => ({ reward: Array.from({ length: 20 }, () => [GWEI / 5n]), baseFeePerGas: Array(21).fill(0n), gasUsedRatio: [], oldestBlock: 1n }) } : {}),
  } as unknown as PublicClient;
  const records = { load: async <T>(_n: string, d: T) => d, update: async <T>(_n: string, d: T, f: (x: T) => T) => f(d) };
  const gate = createGate({ confirm: o.confirm, accountOf: async (a) => ({ kind: 'main', address: getAddress(a.address) }) });
  const deps = {
    publicClient: client,
    soloClient: client,
    session: () => keys.session(),
    records,
    backendUrl: BACKEND,
    fetch: net.fetch,
    publicFetch: o.publicFetch ?? net.fetch,
    accountFetch: o.accountFetch ?? net.fetch,
    gate,
    zama: { decrypt: async () => [o.usdc ?? USDC(50)] },
    send: async (_asset: string, to: string, amount: bigint, opts: unknown) => (sent.push({ to, amount, opts }), { hash: `0x${'77'.repeat(32)}` as Hex }),
    sleep: async () => {},
    autoGas: () => true,
    privateUsdc: async () => o.usdc ?? USDC(50),
  } as unknown as GasDeps;
  return { gas: createGas(deps), sent, ready, keys };
}

void describe('createGas: planning and the top-up from zero BNB', () => {
  void it('plans with one read when the main account holds the BNB; reads the station only when short', async () => {
    const rich = fakeNetwork({ balance: parseEther('1') });
    const g = gasWith(rich);
    await g.ready;
    assert.equal((await g.gas.planFor(['relayDeposit'])).kind, 'own');
    assert.ok(!rich.events.some((e) => e.startsWith('backend:')), 'no backend request');
    // Kept briefly: a second plan reads nothing.
    const n = rich.events.length;
    await g.gas.planFor(['relayDeposit']);
    assert.equal(rich.events.length, n);

    const poor = fakeNetwork({ balance: 0n });
    const p = gasWith(poor);
    await p.ready;
    const plan = await p.gas.planFor(['setOperator', 'relayDeposit'], { spendUsdc: USDC(10) });
    assert.equal(plan.kind, 'topup-first');
    assert.equal(plan.kind === 'topup-first' && plan.advance, true);
    assert.ok(poor.events.includes('backend:/gas/account') && poor.events.includes('backend:/gas/info'));
  });

  void it('a top-up from a wallet with no BNB: one sheet listing the advance, then the transfer marked to use it', async () => {
    const net = fakeNetwork({ balance: 0n });
    const g = gasWith(net);
    await g.ready;
    const r = await g.gas.topUp(USDC(5));
    assert.ok(r.hash);
    assert.equal(g.sent.length, 1);
    const opts = g.sent[0]!.opts as { intent: { steps: { functionName?: string }[] } };
    assert.ok(viaAdvance(opts as never), 'the transfer gets its BNB from an advance');
    assert.deepEqual(opts.intent.steps.map((s) => s.functionName), ['GasAdvance', 'confidentialTransfer']);
  });

  void it('a top-up nothing can pay for (an advance still owed) is refused before any sheet', async () => {
    const net = fakeNetwork({ balance: 0n });
    const owed = (async (url: string, init?: unknown) =>
      url === `${BACKEND}/gas/account` ? json({ balance: '0', debt: '300000', history: [] }) : net.fetch(url, init as never)) as typeof fetch;
    const g = gasWith({ ...net, fetch: owed });
    await g.ready;
    await assert.rejects(g.gas.topUp(USDC(5)), (e: unknown) => e instanceof NoMainGasError && /advance isn't repaid/.test(e.message));
    assert.equal(g.sent.length, 0);
  });

  void it('advance() asked on its own gets its own sheet; a cancelled one sends nothing', async () => {
    const net = fakeNetwork({ balance: 0n });
    const asked: SignRequest[] = [];
    const g = gasWith(net, { confirm: async (r) => (asked.push(r), false) });
    await g.ready;
    await assert.rejects(g.gas.advance(parseEther('0.001')), UserRejectedError);
    assert.equal(asked[0]!.intent!.title, 'The gas station advances BNB to your main account');
    assert.equal(net.advances.length, 0);
  });

  void it('advance() caps what it asks at the station\'s limit and returns the debt', async () => {
    const net = fakeNetwork({ balance: 0n });
    const g = gasWith(net);
    await g.ready;
    const a = await g.gas.advance(parseEther('1'));
    assert.equal(a.amount, DEFAULT_MAX_ADVANCE_WEI);
    assert.equal(a.debt, 400_000n);
    assert.equal(net.advances[0]!.wantWei, DEFAULT_MAX_ADVANCE_WEI.toString());
  });
});

void describe('createGas: the price offered, drips sized from it, the credit for a fee line', () => {
  void it('plans at the network\'s recent price x 1.1, not twice eth_gasPrice', async () => {
    const net = fakeNetwork({ balance: parseEther('1') });
    const g = gasWith(net, { feeHistory: true });
    await g.ready;
    const plan = await g.gas.planFor(['relayDeposit']);
    assert.deepEqual(plan, { kind: 'own', feeWei: MAIN_GAS_UNITS.relayDeposit * OFFER });
    const read = await g.gas.mainRead();
    assert.deepEqual([read.quoted, read.offer], [GWEI, OFFER]);
  });

  void it('a drip brings the main account to 1.25x the fee (was 2x, and 3x at twice the price): far less than before', () => {
    const fee = (MAIN_GAS_UNITS.relayDeposit + MAIN_GAS_UNITS.setOperator) * OFFER;
    const inputs = base({ wantWei: (fee * 3n) / 2n, minWei: fee, feeWei: fee, gasPriceWei: OFFER, gasAccount: { balance: USDC(5), debt: 0n } });
    const now = planMainGasFrom(inputs);
    const before = planMainGasFrom(base({ gasAccount: { balance: USDC(5), debt: 0n } }));
    assert.equal(now.kind, 'drip');
    assert.ok(now.kind === 'drip' && before.kind === 'drip' && now.costUsd < before.costUsd / 8, `${now.kind === 'drip' && now.costUsd} vs ${before.kind === 'drip' && before.costUsd}`);
    // 1.25x the fee at 0.22 gwei for a deposit and its operator: about 0.0003 BNB, well under $0.50 at $600.
    assert.ok(now.kind === 'drip' && now.costUsd < 0.5);
  });

  void it('balanceNow: the credit last seen, else one read of the gas account; undefined when it can\'t be read', async () => {
    const net = fakeNetwork({ balance: 0n, gasAccount: 'ok' });
    const g = gasWith(net);
    await g.ready;
    assert.equal(await g.gas.balanceNow(), 5_000_000n);
    const n = net.events.filter((e) => e === 'backend:/gas/account').length;
    assert.equal(await g.gas.balanceNow(), 5_000_000n);
    assert.equal(net.events.filter((e) => e === 'backend:/gas/account').length, n, 'kept: no second read');
    const down = fakeNetwork({ balance: 0n });
    const failing = (async (url: string, init?: unknown) => (url === `${BACKEND}/gas/account` ? json({ error: 'down' }, 503) : down.fetch(url, init as never))) as typeof fetch;
    const h = gasWith({ ...down, fetch: failing });
    await h.ready;
    assert.equal(await h.gas.balanceNow(), undefined);
  });

  void it('GET /gas/info goes on the public route, a drip to an account on the account route, the rest on main', async () => {
    const net = fakeNetwork({ balance: 0n, gasAccount: 'ok' });
    const routes: string[] = [];
    const tag = (route: string) => (async (url: string, init?: unknown) => (routes.push(`${route}:${url.slice(BACKEND.length)}`), net.fetch(url, init as never))) as typeof fetch;
    const g = gasWith({ ...net, fetch: tag('main') }, { publicFetch: tag('public'), accountFetch: tag('account') });
    await g.ready;
    await g.gas.info();
    await g.gas.account();
    await g.gas.drip({ kind: 'subWallet', index: 0 }, 10n ** 15n, 0n, { intent: { title: 'x', steps: [DRIP_STEP] } });
    await g.gas.drip({ kind: 'main' }, 10n ** 15n, 0n, { intent: { title: 'x', steps: [DRIP_STEP] } });
    assert.deepEqual(routes, ['public:/gas/info', 'main:/gas/account', 'account:/gas/drip', 'main:/gas/drip']);
  });
});

// ------------------------------------------------------------------ demo mode

async function demo(scenario: 'default' | 'no-gas' | 'nothing-pays') {
  const keys = createKeys(memoryStore());
  await keys.restore(PHRASE, 'pass1234');
  const asked: SignRequest[] = [];
  const m = createMock({ session: () => keys.session(), speed: 0, confirm: async (r) => (asked.push(r), true), autoGas: () => true, scenario });
  return { ...m, asked, keys };
}

void describe('demo mode: the main account with no BNB', () => {
  void it('adds funds to an account from zero BNB and an empty gas account in ONE sheet', async () => {
    const { areas, asked } = await demo('no-gas');
    const acct = await areas.subWallets.create('Trader 2');
    const before = (await areas.gas.account()).balance;
    assert.equal(before, 0n);
    const r = await areas.subWallets.fundMany(acct.index, [{ asset: 'USDC', amount: USDC(10) }]);
    assert.equal(r.tickets.length, 1);
    assert.equal(r.failed.length, 0);
    assert.equal(asked.length, 1, 'one sheet');
    const labels = asked[0]!.intent!.steps!.map((s) => s.label);
    assert.equal(labels[0], ADVANCE_STEP.label);
    assert.match(labels[1]!, /^Top up your gas account with \d+ USDC from your private balance$/);
    assert.ok(asked[0]!.gasAccount, 'the fee row says the gas account pays');
    // The advance was repaid from the top-up; the drip for the deposit came from what was left.
    const after = await areas.gas.account();
    assert.ok(!after.debt, 'no debt left');
    assert.ok(after.history.some((h) => h.kind === 'topup'));
  });

  void it('nothing can pay: refused before any sheet, nothing sent', async () => {
    const { areas, asked } = await demo('nothing-pays');
    const acct = await areas.subWallets.create('Trader 2');
    const before = (await areas.balances.private()).find((b) => b.asset === 'NVDA')!.amount;
    await assert.rejects(areas.subWallets.fundMany(acct.index, [{ asset: 'NVDA', amount: USDC(1) }]), (e: unknown) => e instanceof NoMainGasError && e.message === NOTHING_PAYS);
    assert.equal(asked.length, 0);
    assert.equal((await areas.balances.private()).find((b) => b.asset === 'NVDA')!.amount, before);
    await assert.rejects(areas.payments.send('NVDA', VIEWER, USDC(1)), NoMainGasError);
  });

  void it('a gas top-up from zero BNB works through an advance, repaid from it', async () => {
    const { areas, asked } = await demo('no-gas');
    const r = await areas.gas.topUp(USDC(5));
    assert.equal(r.credited, true);
    assert.equal(asked.length, 1);
    assert.deepEqual(asked[0]!.intent!.steps!.map((s) => s.functionName), ['GasAdvance', 'confidentialTransfer']);
    const v = await areas.gas.account();
    assert.ok(!v.debt);
    assert.ok(v.balance > 0n && v.balance < USDC(5), 'the advance came out of the top-up');
  });

  void it('the usual demo wallet is unchanged: its own BNB pays, no gas steps', async () => {
    const { areas, asked } = await demo('default');
    const acct = await areas.subWallets.create('Trader 2');
    await areas.subWallets.fundMany(acct.index, [{ asset: 'USDC', amount: USDC(10) }]);
    assert.equal(asked.length, 1);
    assert.ok(!asked[0]!.intent!.steps!.some((s) => s.functionName === 'GasAdvance' || /Top up/.test(s.label)));
    assert.equal(asked[0]!.gasAccount, undefined);
  });
});

void describe("demo mode: a move back's withdrawals from a wallet with no BNB", () => {
  const settle = async (areas: Awaited<ReturnType<typeof demo>>['areas'], tickets: { id: string }[], until: (s: { state: string; blocked?: unknown }[]) => boolean) => {
    for (let i = 0; i < 200; i++) {
      const s = await Promise.all(tickets.map((t) => areas.subWallets.relayStatus(t as never)));
      if (until(s)) return s;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error('never settled');
  };

  void it('the sheet adds the top-up for the withdrawals; they then go in the background with no second sheet', async () => {
    const { areas, asked } = await demo('no-gas');
    const before = (await areas.balances.private()).find((b) => b.asset === 'USDC')!.amount;
    const r = await areas.subWallets.returnMany(0, [{ asset: 'USDC' }]);
    assert.equal(asked.length, 1, 'one sheet');
    const later = asked[0]!.later!.join(' | ');
    assert.match(later, /Your main account's one withdrawal: network fee about [\d.]+ BNB/);
    assert.match(later, /Top up your gas account with \d+ USDC from your private balance first/);
    assert.match(later, /advances the BNB for that top-up/);
    const s = await settle(areas, r.tickets, (x) => x.every((y) => y.state === 'done'));
    assert.deepEqual(s.map((x) => x.state), ['done']);
    assert.equal(asked.length, 1, 'the confirmed top-up and its advance asked nothing more');
    // The gas account: the advance, then the top-up that repaid it, each said as what it is.
    const v = await areas.gas.account();
    const kinds = v.history.map((h) => h.kind);
    assert.ok(kinds.includes('advance') && kinds.includes('topup'), kinds.join());
    assert.ok(!kinds.includes('drip'), 'the advance brought the BNB for the withdrawal too: no drip after it');
    const topup = v.history.find((h) => h.kind === 'topup')!;
    const advance = v.history.find((h) => h.kind === 'advance')!;
    assert.equal(topup.repaid, advance.amount, 'the top-up says how much of it repaid the advance');
    assert.ok(!v.debt);
    const after = (await areas.balances.private()).find((b) => b.asset === 'USDC')!.amount;
    assert.ok(after > before - topup.amount, 'the moved USDC arrived (less the top-up)');
  });

  void it('nothing can pay the withdrawal: the sheet says so, the transfer is held with the reason, retry says it plainly', async () => {
    const { areas, asked } = await demo('nothing-pays');
    const r = await areas.subWallets.returnMany(0, [{ asset: 'USDC' }]);
    assert.match(asked[0]!.later!.join(' '), /can't pay the network fee of the one withdrawal yet.*the funds wait safely in the relay/);
    const [s] = await settle(areas, r.tickets, (x) => x.every((y) => !!y.blocked));
    assert.deepEqual((s as { blocked: unknown }).blocked, { reason: "Nothing can pay the withdrawal's network fee: add private USDC or BNB", action: 'top-up' });
    await assert.rejects(areas.subWallets.retryWithdrawals!(r.tickets), (e: unknown) => e instanceof NoMainGasError);
    assert.equal(asked.length, 1, 'no sheet for a retry nothing can pay');
  });
});
