// A move back's later withdrawals (live/relay.ts): the account's one batch into the relay, then the main account's own
// withdrawal of each token in the background. Their network fee is planned at the move back's sheet (MainGas.later),
// what that sheet confirmed is kept with the tickets and run without a second sheet (MainGas.runLater, its top-up
// claimed once per batch), and a withdrawal that still can't pay says why with what to do (RelayStatus.blocked),
// never an endless "slower than usual"; retryWithdrawals asks its own sheet. No network: fake clients.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { encodeAbiParameters, encodeEventTopics, getAddress, type Hex, type PublicClient } from 'viem';

import type { ActionOptions, NetworkFee, RelayStatus, RelayTicket } from '../src/api.ts';
import { relayAt } from '../src/chain.ts';
import { LaterGasError, MainGasError, type LaterGas } from '../src/gas.ts';
import relaysFile from '../src/generated/relays-97.json' with { type: 'json' };
import { snapRelayAbi } from '../src/generated/abis.ts';
import { createKeys, memoryStore } from '../src/keys.ts';
import type { MainGas } from '../src/live/gas.ts';
import { createRelay, type StoredTicket } from '../src/live/relay.ts';

/** A status without the transactions it names (the explorer links): what these tests compare. */
const bare = ({ hash: _hash, withdrawHash: _withdrawHash, nativeHash: _nativeHash, ...s }: RelayStatus): RelayStatus => s;

const PHRASE = 'test test test test test test test test test test test junk';
const HASH = `0x${'ab'.repeat(32)}` as Hex;
const HANDLE = `0x${'cd'.repeat(32)}` as Hex;
const USDC_RELAY = getAddress(relaysFile.relay.USDC.address);
const BNB_RELAY = getAddress(relaysFile.relay.BNB.address);
const CONFIRMED: LaterGas = { count: 2, feeWei: '770000000000000', capWei: '1155000000000000', topUpUsdc: '2000000', advance: true };

type Later = MainGas['runLater'];

async function harness(o: { runLater?: Later; writeErrors?: (Error | undefined)[]; usdc?: bigint; later?: Awaited<ReturnType<MainGas['later']>> } = {}) {
  const keys = createKeys(memoryStore());
  await keys.restore(PHRASE, 'pass1234');
  const session = keys.session();
  const main = session.main.address;
  const store = new Map<string, unknown>([['subwallets', [{ index: 0, label: 'Zero 1', createdAt: 1 }]]]);
  const records = {
    load: async <T>(name: string, fallback: T) => (store.has(name) ? (store.get(name) as T) : fallback),
    update: async <T>(name: string, fallback: T, change: (v: T) => T) => {
      const next = change(store.has(name) ? (store.get(name) as T) : fallback);
      store.set(name, next);
      return next;
    },
  };
  const writes: { address: string; functionName: string; title?: string; preConfirmed?: boolean }[] = [];
  const laterCalls: { confirmed?: LaterGas; count: number; claimed?: boolean }[] = [];
  const planned: { calls: number; title: string }[] = [];
  const sheets: { later?: string[] }[] = [];
  let lastRelay = USDC_RELAY;
  const withdrawnLog = (relay: string) => ({
    address: relay.toLowerCase(),
    topics: encodeEventTopics({ abi: snapRelayAbi, eventName: 'Withdrawn', args: { bucket: 0n, recipient: main } }),
    data: encodeAbiParameters([{ type: 'bool' }, { type: 'bytes32' }], [false, `0x${'0'.repeat(64)}`]),
    blockNumber: 10n, transactionHash: HASH, logIndex: 0, blockHash: HASH, transactionIndex: 0, removed: false,
  });
  const readContract = async (c: { functionName: string }) => {
    if (c.functionName === 'depositCount') return 100n;
    if (c.functionName === 'relayFee' || c.functionName === 'gasAllowance' || c.functionName === 'minGasPayout') return 0n;
    if (c.functionName === 'isOperator') return true;
    throw new Error(`unexpected read ${c.functionName}`);
  };
  const client = {
    readContract,
    getBlockNumber: async () => 9n,
    getTransactionReceipt: async () => ({ status: 'success', blockNumber: 10n, transactionHash: HASH, logs: [withdrawnLog(lastRelay)] }),
    getTransaction: async () => Promise.reject(new Error('unknown')),
    multicall: async (p: { contracts: { functionName: string; address: string }[] }) =>
      p.contracts.map((c) => ({ status: 'success', result: c.functionName === 'getEthBalance' ? 0n : c.functionName === 'isOperator' ? true : c.functionName === 'confidentialBalanceOf' ? `0x${'0'.repeat(64)}` : c.functionName === 'allowance' ? 0n : getAddress(c.address) === getAddress(relaysFile.relay.USDC.token) ? 0n : (o.usdc ?? 0n) })),
    getBalance: async () => 0n,
    chain: undefined,
  } as unknown as PublicClient;
  const fee: NetworkFee = { payer: 'account', token: 'USDC', amount: 30_000n, max: 60_000n, usd: 0.03, text: 'About 0.03 USDC from Zero 1', detail: '', estimate: true, gas: 1_000_000n, transactions: 1 };
  const mainGas: MainGas = {
    plan: async (calls, opts, x) => {
      planned.push({ calls: calls.length, title: x.title });
      return { opts: { ...opts, intent: { ...opts?.intent, title: x.title, steps: x.own } }, prepare: async () => {} };
    },
    ahead: async (_a, _c, opts) => opts,
    later: async () => o.later,
    runLater: async (confirmed, calls, x) => {
      const entry: { confirmed?: LaterGas; count: number; claimed?: boolean } = { confirmed, count: calls.length };
      laterCalls.push(entry);
      if (o.runLater) return o.runLater(confirmed, calls, { ...x, claim: async () => (entry.claimed = await x.claim()) });
      return { intent: { title: x.title, preConfirmed: true, steps: [x.step] } };
    },
  };
  const deps = {
    session: () => session,
    ready: async () => {},
    records,
    publicClient: client,
    soloClient: client,
    zama: { encrypt: async () => ({ handles: [HANDLE, HANDLE], inputProof: '0x' }), decrypt: async () => [0n], decryptMany: async () => [] },
    gate: { isAhead: () => false, ahead: async (_a: unknown, _c: unknown, x: unknown) => x, batch: async (_a: unknown, _c: unknown, _o: unknown, extra: { later?: string[] }) => void sheets.push(extra) },
    feeFor: async () => fee,
    sendCalls: async (account: { address: string }, calls: { address: string; functionName?: string }[], x: { onSent?: (h: Hex) => unknown; onReceipt?: (r: unknown) => unknown }) => {
      await x.onSent?.(HASH);
      const deposits = calls.filter((c) => c.functionName === 'deposit' && relayAt(c.address));
      await x.onReceipt?.({
        status: 'success', blockNumber: 10n, transactionHash: HASH,
        logs: deposits.map((c, k) => ({
          address: c.address.toLowerCase(),
          topics: encodeEventTopics({ abi: snapRelayAbi, eventName: 'Deposited', args: { index: BigInt(k), depositor: account.address as Hex } }),
          data: '0x', blockNumber: 10n, transactionHash: HASH, logIndex: k, blockHash: HASH, transactionIndex: 0, removed: false,
        })),
      });
      return { hash: HASH, hashes: [HASH] };
    },
    write: async (_a: unknown, call: { address: string; functionName: string }, x: ActionOptions | undefined, onHash?: (h: Hex) => unknown) => {
      const refused = o.writeErrors?.shift();
      if (refused) throw refused;
      writes.push({ address: getAddress(call.address), functionName: call.functionName, title: x?.intent?.title, preConfirmed: x?.intent?.preConfirmed });
      lastRelay = getAddress(call.address);
      await onHash?.(HASH);
      return { hash: HASH };
    },
    mainGas,
    minCrowd: 1,
    delayMs: { min: 0, max: 0 },
  };
  const relay = createRelay(deps as never);
  /** Two tickets of one move back (USDC and BNB), due for their withdrawal. */
  const due = (laterGas: LaterGas | null = CONFIRMED) => {
    const base = { batch: 'b1', direction: 'to-main' as const, subWallet: 0, createdAt: 1, recipient: main, depositIndex: '0', depositBlock: '10', crowd: 5, filledAt: 1, readyAt: 1, ...(laterGas ? { laterGas } : {}) };
    const list: StoredTicket[] = [
      { ...base, id: 'relay-1', asset: 'USDC', amount: '6960000', relay: USDC_RELAY, voucher: 1 },
      { ...base, id: 'relay-2', asset: 'BNB', amount: '4394', relay: BNB_RELAY, voucher: 2 },
    ];
    store.set('relay', list);
    return list.map((t): RelayTicket => ({ id: t.id, batch: t.batch, direction: t.direction, subWallet: 0, asset: t.asset, amount: BigInt(t.amount), createdAt: 1 }));
  };
  const saved = () => store.get('relay') as StoredTicket[];
  return { relay, store, writes, laterCalls, planned, sheets, due, saved };
}

void describe("a move back's withdrawals: their fee in the move back's sheet, run within what it confirmed", () => {
  void it('the sheet lists the withdrawals\' fee and the top-up first; each ticket keeps what it confirmed', async () => {
    const lines = ["Your main account's 2 withdrawals, one per token: network fee about 0.00077 BNB in all, paid from your gas account.", 'Top up your gas account with 2 USDC from your private balance first: it is short for those fees. Confirmed with this sheet: it goes ahead without asking again.'];
    const h = await harness({ usdc: 20_000_000n, later: { lines, confirmed: CONFIRMED, plan: { kind: 'topup-first', usdc: 2_000_000n, advance: true, wantWei: 1n, feeWei: 1n, costUsd: 1 } } });
    const r = await h.relay.returnMany(0, [{ asset: 'USDC' }]);
    assert.equal(h.sheets.length, 1, 'one sheet');
    assert.deepEqual(h.sheets[0]!.later!.slice(-2), lines, "after the relay's own words");
    assert.deepEqual(h.saved().map((t) => t.laterGas), [CONFIRMED]);
    assert.equal(r.tickets.length, 1);
    // A plan that couldn't be read in time: the sheet goes on without it, nothing is pre-confirmed.
    const blind = await harness({ usdc: 20_000_000n, later: undefined });
    await blind.relay.returnMany(0, [{ asset: 'USDC' }]);
    assert.equal(blind.saved()[0]!.laterGas, undefined);
  });

  void it('the background withdrawal runs what the sheet confirmed, no sheet, its top-up claimed once for the batch', async () => {
    const h = await harness({ runLater: async (_c, _calls, x) => (await x.claim() ? { intent: { title: x.title, preConfirmed: true, steps: [x.step] } } : Promise.reject(new LaterGasError('used'))) });
    const [usdc, bnb] = h.due();
    const done = await h.relay.relayStatus(usdc!);
    assert.deepEqual(bare(done), { state: 'done' });
    assert.match(done.withdrawHash ?? '', /^0x[0-9a-f]{64}$/, 'the withdrawal it sent, for the explorer link');
    // Two withdrawals were open: planned for both; the top-up claim was taken by the first one.
    assert.deepEqual(h.laterCalls.map((c) => [c.count, c.claimed, c.confirmed?.topUpUsdc]), [[2, true, '2000000']]);
    assert.deepEqual(h.writes, [{ address: USDC_RELAY, functionName: 'withdraw', title: 'Finish moving 6.96 USDC into your private balance', preConfirmed: true }]);
    assert.ok(h.saved().every((t) => typeof t.gasTopUpAt === 'number'), 'the claim is on every ticket of the batch');
    // The second one: its claim is refused (the batch used its top-up), so it is held, in plain words, for the user.
    const s = await h.relay.relayStatus(bnb!);
    assert.equal(h.laterCalls.at(-1)!.count, 1);
    assert.equal(h.laterCalls.at(-1)!.claimed, false);
    assert.deepEqual(s.blocked, { reason: 'used', action: 'top-up' });
    assert.equal(s.state, 'withdrawing');
  });

  void it('two withdrawals checked at once go one after the other: the second sees the first one\'s top-up, no second claim', async () => {
    let topped = false;
    const h = await harness({
      runLater: async (_c, _calls, x) => {
        const opts = { intent: { title: x.title, preConfirmed: true, steps: [x.step] } };
        if (topped) return opts;
        if (!(await x.claim())) throw new LaterGasError('used');
        await new Promise((r) => setTimeout(r, 20)); // the top-up and its credit
        topped = true;
        return opts;
      },
    });
    const list = h.due();
    const out = await Promise.all(list.map((t) => h.relay.relayStatus(t)));
    assert.deepEqual(out.map(bare), [{ state: 'done' }, { state: 'done' }]);
    assert.deepEqual(h.laterCalls.map((c) => [c.count, c.claimed]), [[2, true], [1, undefined]]);
  });

  void it('a fee that can\'t be paid holds the withdrawal at once with the real reason and "Top up and retry", never just slow', async () => {
    const h = await harness({ runLater: async () => Promise.reject(new MainGasError("The network fee couldn't be paid from your gas account: Top up your gas account or add BNB. Nothing was sent.")) });
    const [usdc] = h.due();
    const s = await h.relay.relayStatus(usdc!);
    assert.deepEqual(bare(s), {
      state: 'withdrawing',
      detail: "Not withdrawn yet: The network fee couldn't be paid from your gas account: Top up your gas account or add BNB",
      blocked: { reason: "The network fee couldn't be paid from your gas account: Top up your gas account or add BNB", action: 'top-up' },
    });
    assert.equal(h.writes.length, 0, 'nothing sent');
    // Held: the next checks answer the same without trying again for two minutes (a top-up made elsewhere lets it go on).
    const again = await h.relay.relayStatus(usdc!);
    assert.deepEqual(again.blocked?.action, 'top-up');
    assert.equal(h.laterCalls.length, 1, 'not tried again at once');
  });

  void it('other failures: retried on each check, then the reason and Retry after three in a row; a success clears it', async () => {
    const down = () => new Error('The RPC answered 502');
    const h = await harness({ writeErrors: [down(), down(), down()] });
    const [usdc] = h.due();
    const first = await h.relay.relayStatus(usdc!);
    assert.equal(first.blocked, undefined);
    assert.match(first.detail!, /trying again on the next check: The RPC answered 502/);
    await h.relay.relayStatus(usdc!);
    const third = await h.relay.relayStatus(usdc!);
    assert.deepEqual(third.blocked, { reason: 'The RPC answered 502', action: 'retry' });
    // It keeps trying on its own: the fourth check goes through.
    assert.deepEqual(bare(await h.relay.relayStatus(usdc!)), { state: 'done' });
    const t = h.saved().find((x) => x.id === 'relay-1')!;
    assert.deepEqual([t.blocked, t.withdrawFails, t.withdrawError], [undefined, undefined, undefined]);
  });

  void it('retryWithdrawals: the user asked, so one sheet of its own for every held withdrawal, then each goes with it', async () => {
    const h = await harness({ runLater: async () => Promise.reject(new LaterGasError("Your gas account can't pay the withdrawal's network fee: it needs a top-up of 2 USDC from your private balance")) });
    const list = h.due();
    for (const t of list) assert.equal((await h.relay.relayStatus(t)).blocked?.action, 'top-up');
    const out = await h.relay.retryWithdrawals(list);
    assert.deepEqual(out.map(bare), [{ state: 'done' }, { state: 'done' }]);
    // Planned once for both (the plan's own sheet; a top-up first when the gas account is short), not by runLater.
    assert.deepEqual(h.planned, [{ calls: 2, title: 'Finish moving 2 transfers into your private balance' }]);
    assert.equal(h.laterCalls.length, 2, 'only the two background tries before');
    assert.deepEqual(h.writes.map((w) => [w.address, w.title]), [[USDC_RELAY, 'Finish moving 2 transfers into your private balance'], [BNB_RELAY, 'Finish moving 2 transfers into your private balance']]);
    assert.ok(h.saved().every((t) => t.done && !t.blocked));
  });

  void it('a ticket from before this (no confirmed plan) still withdraws; runLater decides without one', async () => {
    const h = await harness();
    const [usdc] = h.due(null);
    assert.deepEqual(bare(await h.relay.relayStatus(usdc!)), { state: 'done' });
    assert.equal(h.laterCalls[0]!.confirmed, undefined);
  });
});
