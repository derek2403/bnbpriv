// Accounts: named sub-wallets the user funds with several tokens at once (one sheet), moves back to the private
// balance, and picks in any app. Demo core at mockSpeed 0.01, plus the planned signatures against a counting gate.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { erc20Abi, getAddress, parseAbi } from 'viem';

import { UserRejectedError, type RelayStatus, type RelayTicket, type SignRequest, type Snap } from '../src/api.ts';
import { ASSETS, relayOf } from '../src/chain.ts';
import { createGate, PLACEHOLDER_HANDLE } from '../src/confirm.ts';
import { fundManySteps, returnManySteps, runMany, withSentTicket } from '../src/funding.ts';
import { confidentialAssetAbi, snapRelayAbi } from '../src/generated/abis.ts';
import { createKeys, memoryStore } from '../src/keys.ts';
import { createMockSnap } from '../src/mock-entry.ts';
import { allProtocolPositions } from '../src/protocols/positions.ts';

// The standard Hardhat test phrase: public, never use it for real funds.
const PHRASE = 'test test test test test test test test test test test junk';
const unit = (n: number) => BigInt(Math.round(n * 1e6));

async function demo(confirm?: (r: SignRequest) => Promise<boolean>) {
  const snap = createMockSnap({ mockSpeed: 0.01, confirm });
  await snap.keys.restore(PHRASE, 'pass1234');
  return snap;
}

/** A counting confirmation hook: every sheet the user would see. */
function sheets(answer = true) {
  const shown: SignRequest[] = [];
  return { shown, confirm: async (r: SignRequest) => (shown.push(r), answer) };
}

async function untilDone(snap: Snap, tickets: RelayTicket[]) {
  for (let i = 0; i < 400; i++) {
    const states: RelayStatus[] = await Promise.all(tickets.map((t) => snap.subWallets.relayStatus(t)));
    if (states.every((s) => s.state === 'done')) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('the transfers never finished');
}

const privateOf = async (snap: Snap, asset: string) => (await snap.balances.private()).find((b) => b.asset === asset)!.amount;

void describe('accounts (demo)', () => {
  void it('lists the old per-app sub-wallets as accounts, their app in apps and their BNB valued', async () => {
    const snap = await demo();
    const list = await snap.subWallets.list();
    assert.deepEqual(list.map((w) => w.label), ['Aster perps', 'Venus lending', 'PancakeSwap trades', 'Predict.fun bets', 'Flap coins']);
    assert.deepEqual(list.map((w) => w.apps), [['aster'], ['venus'], ['pancakeswap'], ['predictfun'], ['flap']]);
    const aster = list[0]!;
    assert.equal(aster.protocol, 'aster', 'the legacy tag is still read');
    assert.deepEqual(aster.balances.map((b) => [b.asset, b.amount]), [['USDC', unit(310)], ['BNB', unit(0.004)]]);
    assert.equal(aster.gas, 4_000_000_000_000_000n);
    assert.ok(Math.abs(aster.totalUsd! - (310 + 0.004 * 620.4)) < 1e-9);
    const one = await snap.subWallets.balancesOf(0);
    assert.deepEqual(one.balances, aster.balances);
    assert.equal(one.totalUsd, aster.totalUsd);
  });

  void it('creates, trims and renames accounts; refuses an empty name', async () => {
    const snap = await demo();
    const w = await snap.subWallets.create('  Trading  ');
    assert.equal(w.label, 'Trading');
    assert.equal(w.index, 5);
    assert.deepEqual(w.apps, []);
    assert.equal(w.protocol, undefined);
    assert.equal(w.totalUsd, 0);
    assert.deepEqual(w.balances, [{ asset: 'USDC', amount: 0n, usd: 0 }]);
    await assert.rejects(snap.subWallets.create('   '), /Name the account/);
    assert.equal((await snap.subWallets.create('x'.repeat(40))).label, 'x'.repeat(32));
    await snap.subWallets.rename(5, ' Day trading ');
    assert.equal((await snap.subWallets.balancesOf(5)).label, 'Day trading');
    await assert.rejects(snap.subWallets.rename(5, ''), /Name the account/);
    // Duplicate names are the UI's to warn about.
    assert.equal((await snap.subWallets.create('Trading')).label, 'Trading');
  });

  void it('funds an account with USDC and BNB under ONE sheet; both arrive and the private balance drops', async () => {
    const s = sheets();
    const snap = await demo(s.confirm);
    const w = await snap.subWallets.create('Trading');
    const usdcBefore = await privateOf(snap, 'USDC');
    const bnbBefore = await privateOf(snap, 'BNB');
    const items = [{ asset: 'USDC', amount: unit(50) }, { asset: 'BNB', amount: unit(0.1) }];
    const quotes = await snap.subWallets.quoteFund(w.index, items);
    assert.deepEqual(quotes.map((q) => [q.asset, q.fee, q.receive, q.least, q.bringsGas, q.problem]), [
      // The demo relay takes the deployed fee (about $1), as live; the least is that fee plus one unit.
      ['USDC', unit(1), unit(49), unit(1) + 1n, false, undefined],
      ['BNB', unit(0.0023), unit(0.0977), unit(0.0023) + 1n, false, undefined],
    ]);
    assert.equal(quotes[0]!.available, usdcBefore);
    assert.ok(quotes.every((q) => typeof q.at === 'number' && Date.now() - q.at < 5_000));

    const progress = new Set<number>();
    const intent = { title: 'Add 50 USDC and 0.1 BNB to Trading', steps: fundManySteps(items) };
    const r = await snap.subWallets.fundMany(w.index, items, { intent, quotes, onItemProgress: (i) => progress.add(i) });
    assert.equal(s.shown.length, 1, 'one sheet for both deposits');
    assert.equal(s.shown[0]!.intent?.title, intent.title);
    assert.ok(s.shown[0]!.later?.length, 'the sheet says what the relay does afterwards');
    assert.deepEqual([...progress].sort(), [0, 1]);
    assert.equal(r.tickets.length, 2);
    assert.deepEqual(r.failed, []);
    assert.ok(r.tickets.every((t) => t.batch === r.batch && t.direction === 'to-sub-wallet' && t.subWallet === w.index));
    assert.equal(await privateOf(snap, 'USDC'), usdcBefore - unit(50));
    assert.equal(await privateOf(snap, 'BNB'), bnbBefore - unit(0.1));
    assert.ok((await snap.subWallets.transfers()).filter((t) => t.batch === r.batch).length === 2);

    await untilDone(snap, r.tickets);
    const after = await snap.subWallets.balancesOf(w.index);
    const of = (a: string) => after.balances.find((b) => b.asset === a)?.amount;
    assert.equal(of('USDC'), unit(49));
    // What was sent less the relay fee: demo accounts get no first-payout BNB (the demo sponsor pays their fees).
    assert.equal(of('BNB'), unit(0.0977));
    assert.equal(after.gas, 97_700_000_000_000_000n);
  });

  void it('a cancelled sheet sends nothing', async () => {
    const s = sheets(false);
    const snap = await demo(s.confirm);
    const before = await privateOf(snap, 'USDC');
    await assert.rejects(
      snap.subWallets.fundMany(2, [{ asset: 'USDC', amount: unit(5) }, { asset: 'NVDA', amount: unit(1) }], { intent: { title: 'Add', steps: fundManySteps([{ asset: 'USDC' }, { asset: 'NVDA' }]) } }),
      UserRejectedError,
    );
    assert.equal(s.shown.length, 1);
    assert.equal(await privateOf(snap, 'USDC'), before);
    assert.equal((await snap.subWallets.transfers()).length, 0);
  });

  void it('an item with a problem throws before any sheet', async () => {
    const s = sheets();
    const snap = await demo(s.confirm);
    const q = await snap.subWallets.quoteFund(2, [{ asset: 'USDC', amount: unit(2) }, { asset: 'NVDA', amount: unit(1_000) }, { asset: 'BNB', amount: 0n }, { asset: 'USDC', amount: unit(1) }]);
    assert.equal(q[0]!.problem, undefined);
    assert.equal(q[3]!.problem, 'More than 1 USDC: the relay takes a 1 USDC fee');
    assert.match(q[1]!.problem!, /More than your private NVDA \(3\.2/);
    assert.match(q[2]!.problem!, /Enter an amount/);
    await assert.rejects(snap.subWallets.fundMany(2, [{ asset: 'USDC', amount: unit(2) }, { asset: 'NVDA', amount: unit(1_000) }]), /More than your private NVDA/);
    await assert.rejects(snap.subWallets.fundMany(99, [{ asset: 'USDC', amount: unit(1) }]), /No account (100|99)/);
    assert.equal(s.shown.length, 0);
  });

  void it('moves several tokens back to the private balance under one sheet and one transaction, the fee in USDC', async () => {
    const s = sheets();
    const snap = await demo(s.confirm);
    const before = await privateOf(snap, 'USDC');
    const bnbBefore = await privateOf(snap, 'BNB');
    const items = [{ asset: 'USDC' }, { asset: 'BNB' }];
    const r = await snap.subWallets.returnMany(0, items, { intent: { title: 'Move 310 USDC and BNB from Aster perps to your private balance', steps: returnManySteps(items) } });
    assert.equal(s.shown.length, 1);
    const sheet = s.shown[0]!;
    assert.equal(sheet.account.kind, 'sub-wallet');
    assert.match(sheet.networkFee!.text, /^About 0\.02 USDC from Aster perps \(estimate\) · at most 0\.04 USDC$/);
    assert.match(sheet.networkFee!.detail, /SNAP! sends this and pays the BNB; Aster perps pays it back in USDC/);
    assert.equal((await sheet.networkFeeLater)!.estimate, false);
    assert.deepEqual(sheet.calls!.map((c) => c.functionName), ['approve', 'wrap', 'setOperator', 'deposit', 'deposit', 'approve', 'wrap', 'setOperator', 'deposit']);
    assert.ok(sheet.later?.length, 'the sheet says what the relay does afterwards');
    // Max moves everything: USDC leaves only the 0.02 fee it is charged (no dust; it was the 0.04 cap), BNB goes whole.
    assert.deepEqual(r.tickets.map((t) => [t.asset, t.amount, t.direction]), [['USDC', unit(309.98), 'to-main'], ['BNB', unit(0.004), 'to-main']]);
    assert.equal(new Set(r.tickets.map((t) => t.hash)).size, 1, 'one transaction for both');
    const now = await snap.subWallets.balancesOf(0);
    assert.equal(now.balances.find((b) => b.asset === 'USDC')!.amount, 0n, 'no USDC dust left');
    // The sheet says what the main account's later withdrawals cost and who pays them.
    assert.ok(sheet.later!.some((l) => /Your main account's 2 withdrawals, one per token: network fee about [\d.]+ BNB/.test(l)), sheet.later!.join(' | '));
    assert.equal(now.balances.find((b) => b.asset === 'BNB'), undefined, 'no BNB kept back');
    await untilDone(snap, r.tickets);
    assert.equal(await privateOf(snap, 'USDC'), before + unit(309.98));
    assert.equal(await privateOf(snap, 'BNB'), bnbBefore + unit(0.004));
    // A part of it, and nothing left to move.
    await snap.subWallets.fundMany(1, [{ asset: 'USDC', amount: unit(20) }]).then((x) => untilDone(snap, x.tickets));
    const part = await snap.subWallets.returnMany(1, [{ asset: 'USDC', amount: unit(5) }]);
    assert.equal(part.tickets[0]!.amount, unit(5));
    // 20 sent, 19 arrived (the relay's 1 USDC fee), 5 moved back, 0.02 network fee.
    assert.equal((await snap.subWallets.balancesOf(1)).balances.find((b) => b.asset === 'USDC')!.amount, unit(13.98));
    await assert.rejects(snap.subWallets.returnMany(1, [{ asset: 'NVDA' }]), /holds no NVDA/);
  });

  void it('an account with no USDC and no BNB: the gas account pays when allowed, else nothing is asked or sent', async () => {
    let auto = false;
    const s = sheets();
    const snap = createMockSnap({ mockSpeed: 0.01, confirm: s.confirm, autoGas: () => auto });
    await snap.keys.restore(PHRASE, 'pass1234');
    const w = await snap.subWallets.create('Stocks');
    await snap.subWallets.fundMany(w.index, [{ asset: 'NVDA', amount: unit(1) }]).then((x) => untilDone(snap, x.tickets));
    assert.equal((await snap.subWallets.balancesOf(w.index)).gas, 0n, 'demo accounts hold no BNB');
    assert.deepEqual(await snap.sponsor.plan(w.index), { payer: 'none', text: "Stocks can't pay network fees yet: add USDC or BNB to it, or top up your gas account" });
    const shown = s.shown.length;
    await assert.rejects(snap.subWallets.returnMany(w.index, [{ asset: 'NVDA' }]), (e: Error) => e.name === 'NoFeePayerError' && /Stocks can't pay the network fee: add USDC to Stocks, or top up your gas account/.test(e.message));
    assert.equal(s.shown.length, shown, 'no sheet');
    const q = await snap.subWallets.quoteReturn(w.index, [{ asset: 'NVDA' }]);
    // 1 NVDA sent, less the relay's 0.0074 NVDA fee.
    assert.deepEqual([q.items[0]!.amount, q.networkFee], [unit(0.9926), null]);
    auto = true;
    assert.match((await snap.sponsor.plan(w.index)).text, /^Network fees: paid by your gas account \(\$\d+\.\d\d credit\)$/);
    const gasBefore = (await snap.gas.account()).balance;
    await snap.subWallets.returnMany(w.index, [{ asset: 'NVDA' }]);
    const sheet = s.shown.at(-1)!;
    assert.match(sheet.networkFee!.text, /^About \$0\.02 from your gas account/);
    assert.match(sheet.networkFee!.detail, /The SNAP! server learns that Stocks is yours/);
    assert.equal((await snap.gas.account()).balance, gasBefore - 20_000n);
  });

  void it('records the apps an account acts in; the legacy tag stays first', async () => {
    const snap = await demo();
    const w = await snap.subWallets.create('Trading');
    await snap.subWallets.fundMany(w.index, [{ asset: 'USDC', amount: unit(30) }]).then((x) => untilDone(snap, x.tickets));
    assert.deepEqual((await snap.subWallets.balancesOf(w.index)).apps, []);
    const pcs = snap.protocols.get('pancakeswap');
    await pcs.state(w.index);
    assert.deepEqual((await snap.subWallets.balancesOf(w.index)).apps, [], 'a read is not a use');
    await pcs.actions.swap(w.index, { from: 'USDC', to: 'BNB', amountIn: unit(10) });
    assert.deepEqual((await snap.subWallets.balancesOf(w.index)).apps, ['pancakeswap']);
    // The BNB bought is the account's BNB, the same balance every screen reads.
    const bnb = (await snap.subWallets.balancesOf(w.index)).balances.find((b) => b.asset === 'BNB')!.amount;
    assert.ok(bnb > unit(0.01), `bought BNB shows in the account (${bnb})`);
    // The legacy Aster account used in PancakeSwap: both, the legacy one first; Home reads both platforms for it.
    await pcs.actions.swap(0, { from: 'USDC', to: 'BNB', amountIn: unit(10) });
    assert.deepEqual((await snap.subWallets.balancesOf(0)).apps, ['aster', 'pancakeswap']);
  });

  void it('connects a website to an existing account, or makes one named after the host', async () => {
    const snap = await demo();
    const c = await snap.dapps!.connect('https://app.example.com', 2);
    assert.equal(c.subWallet, 2);
    assert.equal(c.label, 'PancakeSwap trades');
    assert.equal((await snap.dapps!.lookup('https://app.example.com'))?.subWallet, 2, 'remembered for the origin');
    // "A new account for this site" (no account): never the user's own account picked for it before.
    const own = await snap.dapps!.connect('https://app.example.com');
    assert.equal(own.subWallet, 5);
    assert.equal(own.label, 'app.example.com');
    assert.equal((await snap.dapps!.connect('https://app.example.com', 2)).subWallet, 2);
    assert.equal((await snap.dapps!.connect('https://app.example.com')).subWallet, 5, "the site's own account comes back, not a third");
    const fresh = await snap.dapps!.connect('https://other.example.org');
    assert.equal(fresh.subWallet, 6);
    assert.equal(fresh.label, 'other.example.org');
    await assert.rejects(snap.dapps!.connect('https://x.example', 42), /No account/);
  });
});

void describe('runMany', () => {
  const ticket = (asset: 'USDC' | 'BNB', id: string): RelayTicket => ({ id, direction: 'to-sub-wallet', subWallet: 1, asset, amount: 1n, createdAt: 0 });

  void it('counts a deposit sent whose answer was lost as sent, never "not sent"', async () => {
    // The first item: sent, then reading its receipt failed. It must not reject as if nothing went out.
    const r = await runMany([{ asset: 'USDC' as const }, { asset: 'BNB' as const }], 'b1', undefined, async (item) => {
      if (item.asset === 'USDC') throw withSentTicket(new Error('receipt timed out'), ticket('USDC', 'relay-1'));
      return ticket('BNB', 'relay-2');
    });
    assert.deepEqual(r.tickets.map((t) => t.id), ['relay-1', 'relay-2']);
    assert.deepEqual(r.failed, []);
  });

  void it('rejects when the first item fails before sending, and lists a later one as failed', async () => {
    await assert.rejects(runMany([{ asset: 'USDC' as const }], 'b2', undefined, async () => Promise.reject(new Error('refused'))), /refused/);
    const r = await runMany([{ asset: 'USDC' as const }, { asset: 'BNB' as const }], 'b3', undefined, async (item) => {
      if (item.asset === 'BNB') throw new Error('refused');
      return ticket('USDC', 'relay-3');
    });
    assert.deepEqual(r.failed, [{ i: 1, asset: 'BNB', error: 'refused' }]);
  });
});

void describe('one sheet for several relay deposits (live plan, no network)', () => {
  const keys = createKeys(memoryStore());
  const ready = keys.restore(PHRASE, 'pass1234');

  void it('fundManySteps covers n deposits, each operator approval and the gas drips with one sheet', async () => {
    await ready;
    const main = keys.session().main;
    const s = sheets();
    const gate = createGate({ confirm: s.confirm, accountOf: async (a) => ({ kind: 'main', address: a.address }) });
    const items = [{ asset: 'USDC' }, { asset: 'BNB' }, { asset: 'NVDA' }];
    const opts = { intent: { title: 'Add three tokens', steps: fundManySteps(items) } };
    for (const { asset } of items) {
      const relay = getAddress(relayOf(asset)!.address);
      const o = await gate.ahead(main, { address: relay, abi: snapRelayAbi, functionName: 'deposit', args: [PLACEHOLDER_HANDLE, PLACEHOLDER_HANDLE, '0x'] }, opts);
      assert.ok(gate.isAhead(o, main, { address: relay, abi: snapRelayAbi, functionName: 'deposit' }));
      await gate.transaction(main, { address: ASSETS[asset]!.confidential, abi: confidentialAssetAbi, functionName: 'setOperator', args: [relay, 1] }, opts);
    }
    assert.equal(s.shown.length, 1);
    // A deposit into a relay the plan doesn't name asks again.
    const other = getAddress(relayOf('TSLA')!.address);
    await gate.ahead(main, { address: other, abi: snapRelayAbi, functionName: 'deposit', args: [PLACEHOLDER_HANDLE, PLACEHOLDER_HANDLE, '0x'] }, opts);
    assert.equal(s.shown.length, 2);
  });

  void it('returnManySteps covers the account\'s approvals, BNB wrapping and deposits with one sheet', async () => {
    await ready;
    const sub = keys.session().subWallet(0);
    const s = sheets();
    const gate = createGate({ confirm: s.confirm, accountOf: async (a) => ({ kind: 'sub-wallet', address: a.address, index: 0 }) });
    const items = [{ asset: 'BNB' }, { asset: 'USDC' }];
    const opts = { intent: { title: 'Move back', steps: returnManySteps(items) } };
    const wbnb = parseAbi(['function deposit() payable']);
    for (const { asset } of items) {
      const a = ASSETS[asset]!;
      const relay = getAddress(relayOf(asset)!.address);
      await gate.ahead(sub, { address: relay, abi: snapRelayAbi, functionName: 'deposit', args: [PLACEHOLDER_HANDLE, PLACEHOLDER_HANDLE, '0x'] }, opts);
      if (asset === 'BNB') await gate.transaction(sub, { address: a.underlying, abi: wbnb, functionName: 'deposit', value: 1n }, opts);
      await gate.transaction(sub, { address: a.underlying, abi: erc20Abi, functionName: 'approve', args: [a.confidential, 1n] }, opts);
      await gate.transaction(sub, { address: a.confidential, abi: confidentialAssetAbi, functionName: 'wrap', args: [sub.address, 1n] }, opts);
      await gate.transaction(sub, { address: a.confidential, abi: confidentialAssetAbi, functionName: 'setOperator', args: [relay, 1] }, opts);
    }
    assert.equal(s.shown.length, 1);
  });
});

void describe('platform positions per app an account acted in', () => {
  void it('reads every (account, app) pair once: the legacy tag and each app in apps', async () => {
    const asked: string[] = [];
    const adapter = (venue: string) => ({ meta: { name: venue }, state: async (i: number) => (asked.push(`${venue}:${i}`), { subWallet: i, balances: [], positions: [] }) });
    const r = await allProtocolPositions({
      subWallets: async () => [{ index: 0, protocol: 'aster', apps: ['aster', 'pancakeswap'] }, { index: 1, apps: ['venus'] }, { index: 2 }],
      protocols: { has: (id: string): id is never => ['aster', 'pancakeswap', 'venus'].includes(id), get: ((k: string) => adapter(k)) as never },
    });
    assert.deepEqual(asked.sort(), ['aster:0', 'pancakeswap:0', 'venus:1']);
    assert.equal(r.read.length, 3);
  });
});
