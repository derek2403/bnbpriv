import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { mnemonicToAccount } from 'viem/accounts';

import { createSnap, formatAmount, memoryStore, parseAmount, voucherSecret, WrongPasscodeError } from '../src/index.ts';

// The standard Hardhat test phrase: public, never use it for real funds.
const PHRASE = 'test test test test test test test test test test test junk';

void describe('keys', () => {
  void it('creates, locks, unlocks and rejects a wrong passcode', async () => {
    const store = memoryStore();
    const snap = createSnap({ mode: 'mock', storage: store, mockSpeed: 0 });
    assert.equal(await snap.keys.hasWallet(), false);
    const { phrase, address } = await snap.keys.create('correct horse');
    assert.equal(phrase.split(' ').length, 12);
    assert.equal(snap.keys.address(), address);
    snap.keys.lock();
    assert.equal(snap.keys.isUnlocked(), false);
    assert.throws(() => snap.keys.address(), /locked/);
    await assert.rejects(snap.keys.unlock('wrong'), WrongPasscodeError);
    assert.equal((await snap.keys.unlock('correct horse')).address, address);
    assert.equal(await snap.keys.revealPhrase('correct horse'), phrase);

    // A second instance on the same storage sees the same wallet.
    const again = createSnap({ mode: 'mock', storage: store, mockSpeed: 0 });
    assert.equal((await again.keys.unlock('correct horse')).address, address);
    await again.keys.changePasscode('correct horse', 'battery staple');
    await assert.rejects(again.keys.unlock('correct horse'), WrongPasscodeError);
    await again.keys.unlock('battery staple');
  });

  void it('derives the documented paths and restores the same addresses', async () => {
    const snap = createSnap({ mode: 'mock', mockSpeed: 0 });
    const { address } = await snap.keys.restore(`  ${PHRASE.toUpperCase()} `, 'pass1234');
    assert.equal(address, mnemonicToAccount(PHRASE).address, "main account is m/44'/60'/0'/0/0");
    assert.equal(address, '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266');
    const sub = await snap.subWallets.create('Aster');
    const subs = await snap.subWallets.list();
    assert.equal(subs.at(-1)!.address, sub.address);
    assert.equal(subs[0]!.address, mnemonicToAccount(PHRASE, { accountIndex: 1, addressIndex: 0 }).address);
    const receive = await snap.payments.newReceiveAddress('dinner');
    assert.equal(receive.address, mnemonicToAccount(PHRASE, { accountIndex: 2, addressIndex: 0 }).address);
    await assert.rejects(snap.keys.restore('not a real phrase at all', 'pass1234'), /not valid/);
  });

  void it('derives stable, distinct, non-zero 64-bit voucher secrets', () => {
    const a = voucherSecret(PHRASE, 0);
    assert.equal(a, voucherSecret(PHRASE, 0));
    assert.notEqual(a, voucherSecret(PHRASE, 1));
    assert.ok(a > 0n && a < 1n << 64n);
  });
});

void describe('mock wallet', () => {
  void it('runs a send, a request and a swap with progress', async () => {
    const snap = createSnap({ mode: 'mock', mockSpeed: 0 });
    await snap.keys.create('pass1234');
    const before = (await snap.balances.private()).find((b) => b.asset === 'USDC')!.amount;
    const steps: string[] = [];
    await snap.payments.send('USDC', '0x000000000000000000000000000000000000dEaD', parseAmount('12.5'), { onProgress: (p) => steps.push(p.step) });
    assert.deepEqual(steps, ['encrypting', 'signing', 'sending', 'confirming']);
    const after = (await snap.balances.private()).find((b) => b.asset === 'USDC')!.amount;
    assert.equal(before - after, 12_500_000n);
    await assert.rejects(snap.payments.send('USDC', '0x000000000000000000000000000000000000dEaD', parseAmount('1000000')), /Not enough/);

    const req = await snap.payments.createRequest({ asset: 'USDC', amount: parseAmount('45'), memo: 'Dinner' });
    await snap.payments.payRequest(req.id, parseAmount('45'));
    assert.equal((await snap.payments.requestStatus(req.id)).paidInFull, true);

    const ticket = await snap.swaps.swap('USDC', 'NVDA', parseAmount('100'));
    assert.equal(ticket.from, 'USDC');
    const positions = await snap.portfolio.positions();
    assert.ok(positions[0]!.risk >= positions.at(-1)!.risk, 'riskiest first');
  });

  void it('fails clearly in live mode for areas not connected yet', async () => {
    const snap = createSnap({ mode: 'live' });
    await assert.rejects(snap.perps.markets(), /not connected to BNB testnet yet/);
    assert.equal(snap.balances.assets().length, 4, 'connected areas work');
  });
});

void describe('amount helpers', () => {
  void it('formats and parses', () => {
    assert.equal(formatAmount(1_234_500_000n), '1,234.5');
    assert.equal(formatAmount(1n), '0.000001');
    assert.equal(parseAmount('1,234.5'), 1_234_500_000n);
    assert.throws(() => parseAmount('1.2345678'), /decimal places/);
    assert.throws(() => parseAmount('abc'), /number/);
  });
});
