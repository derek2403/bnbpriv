import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';

import { createSnap, formatAmount, memoryStore, parseAmount, voucherSecret, WrongPasscodeError, type KeyValueStore } from '../src/index.ts';
import { ASSETS } from '../src/chain.ts';
import { createKeys } from '../src/keys.ts';
import { createRecords } from '../src/live/records.ts';

// The standard Hardhat test phrase: public, never use it for real funds.
const PHRASE = 'test test test test test test test test test test test junk';

/** A store whose raw contents the test can inspect. */
function mapStore(): KeyValueStore & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    get: async (k) => map.get(k) ?? null,
    set: async (k, v) => void map.set(k, v),
    delete: async (k) => void map.delete(k),
  };
}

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

  void it('remembers an unlocked session until it expires, is locked, or the key is wrong', async () => {
    const store = memoryStore();
    const snap = createSnap({ mode: 'mock', storage: store, mockSpeed: 0 });
    const { address } = await snap.keys.create('correct horse');
    const token = await snap.keys.rememberSession(60_000);

    // A reload: a new instance on the same storage opens with the key, no passcode.
    const reloaded = createSnap({ mode: 'mock', storage: store, mockSpeed: 0 });
    assert.equal(reloaded.keys.isUnlocked(), false);
    assert.equal((await reloaded.keys.resumeSession(token))?.address, address);
    assert.equal(reloaded.keys.address(), address);

    // A wrong key opens nothing and clears the remembered session.
    const other = createSnap({ mode: 'mock', storage: store, mockSpeed: 0 });
    assert.equal(await other.keys.resumeSession('0x' + '11'.repeat(32)), null);
    assert.equal(await createSnap({ mode: 'mock', storage: store, mockSpeed: 0 }).keys.resumeSession(token), null);

    // Locking ends it; so does running out of time.
    const again = await snap.keys.rememberSession(60_000);
    snap.keys.lock();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(await createSnap({ mode: 'mock', storage: store, mockSpeed: 0 }).keys.resumeSession(again), null);
    await snap.keys.unlock('correct horse');
    const brief = await snap.keys.rememberSession(1);
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(await createSnap({ mode: 'mock', storage: store, mockSpeed: 0 }).keys.resumeSession(brief), null);
  });

  void it('reveals one account\'s private key, only with the passcode', async () => {
    const snap = createSnap({ mode: 'mock', mockSpeed: 0 });
    await snap.keys.restore(PHRASE, 'pass1234');
    const main = await snap.keys.revealPrivateKey('pass1234', { kind: 'main' });
    assert.equal(privateKeyToAccount(main).address, mnemonicToAccount(PHRASE).address);
    const sub = await snap.keys.revealPrivateKey('pass1234', { kind: 'subWallet', index: 2 });
    assert.equal(privateKeyToAccount(sub).address, mnemonicToAccount(PHRASE, { accountIndex: 1, addressIndex: 2 }).address);
    const receive = await snap.keys.revealPrivateKey('pass1234', { kind: 'receive', index: 0 });
    assert.equal(privateKeyToAccount(receive).address, mnemonicToAccount(PHRASE, { accountIndex: 2, addressIndex: 0 }).address);
    await assert.rejects(snap.keys.revealPrivateKey('wrong pass', { kind: 'main' }), WrongPasscodeError);
    await assert.rejects(snap.keys.revealPrivateKey('pass1234', { kind: 'subWallet', index: -1 }), /No such account/);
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

  void it('requires passcodes of at least 8 characters', async () => {
    const snap = createSnap({ mode: 'mock', mockSpeed: 0 });
    await assert.rejects(snap.keys.create('short'), /at least 8 characters/);
    await assert.rejects(snap.keys.restore(PHRASE, '1234567'), /at least 8 characters/);
    assert.equal(await snap.keys.hasWallet(), false, 'nothing stored');
    await snap.keys.restore(PHRASE, 'pass1234');
    await assert.rejects(snap.keys.changePasscode('pass1234', 'pass'), /at least 8 characters/);
    snap.keys.lock();
    await snap.keys.unlock('pass1234');
  });

  void it('refuses to create or restore over a stored wallet until it is forgotten', async () => {
    const store = memoryStore();
    const snap = createSnap({ mode: 'mock', storage: store, mockSpeed: 0 });
    const { address } = await snap.keys.create('pass1234');
    await assert.rejects(snap.keys.create('pass1234'), /already stored/);
    await assert.rejects(snap.keys.restore(PHRASE, 'pass1234'), /already stored/);
    snap.keys.lock();
    await assert.rejects(createSnap({ mode: 'mock', storage: store, mockSpeed: 0 }).keys.restore(PHRASE, 'pass1234'), /already stored/);
    assert.equal((await snap.keys.unlock('pass1234')).address, address, 'the stored wallet is untouched');
    await snap.keys.forget();
    assert.equal((await snap.keys.restore(PHRASE, 'pass1234')).address, mnemonicToAccount(PHRASE).address);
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
    // Claims are made by the backend in live mode: the manual claim isn't connected.
    await assert.rejects(snap.swaps.claim({ id: 'x', from: 'USDC', to: 'BNB', amountIn: 1n, batchId: 0n, createdAt: 0 }), /not connected to BNB testnet yet/);
    const symbols = snap.balances.assets().map((a) => a.symbol);
    assert.deepEqual(symbols.slice(0, 4), ['USDC', 'BNB', 'NVDA', 'TSLA'], 'connected areas work');
    assert.equal(symbols.length, Object.keys(ASSETS).length);
  });
});

void describe('live local records', () => {
  void it('encrypts records at rest and deletes them on forget, even while locked', async () => {
    const store = mapStore();
    const snap = createSnap({ mode: 'live', storage: store });
    const { address } = await snap.keys.create('pass1234');
    const receive = await snap.payments.newReceiveAddress('dinner with Alice');
    const request = await snap.payments.createRequest({ asset: 'USDC', amount: parseAmount('45'), memo: 'Dinner', privateReceive: true });
    assert.equal((await snap.payments.requests())[0]!.id, request.id);

    const records = [...store.map.entries()].filter(([k]) => k !== 'snap:wallet');
    assert.ok(records.length >= 3, 'receive, requests and the index are stored');
    for (const [k, v] of records) {
      assert.ok(k.endsWith(address), 'records are per wallet');
      assert.equal((JSON.parse(v) as { sealed: number }).sealed, 1);
      assert.ok(!v.includes('Alice') && !v.includes(receive.address.slice(2)) && !v.includes('Dinner'), `${k} is not plain text`);
    }

    snap.keys.lock();
    await snap.keys.forget();
    assert.deepEqual([...store.map.keys()], [], 'nothing is left on the device');
  });

  void it('serializes concurrent updates and seals plain-text records from earlier versions', async () => {
    const store = mapStore();
    const keys = createKeys(store);
    const { address } = await keys.create('pass1234');
    const records = createRecords(store, () => keys.session());
    const vouchers = await Promise.all(Array.from({ length: 20 }, () => records.update<number>('voucher', 0, (n) => n + 1)));
    assert.deepEqual([...vouchers].sort((a, b) => a - b), Array.from({ length: 20 }, (_, i) => i + 1), 'no update is lost');

    store.map.set(`snap:subwallets:${address}`, JSON.stringify([{ index: 0, label: 'Old', createdAt: 1 }]));
    assert.equal((await records.load<{ label: string }[]>('subwallets', []))[0]!.label, 'Old');
    assert.ok(!store.map.get(`snap:subwallets:${address}`)!.includes('Old'), 'sealed on first read');

    // A sealed value moved to another record name does not open.
    store.map.set(`snap:requests:${address}`, store.map.get(`snap:subwallets:${address}`)!);
    await assert.rejects(records.load('requests', []), /could not be decrypted/);
  });

  void it('checks private receive requests and links before touching the chain', async () => {
    const snap = createSnap({ mode: 'live' });
    await snap.keys.create('pass1234');
    // Every asset has a relay now, so any of them can be asked for privately (off-chain: no chain read).
    const bnb = await snap.payments.createRequest({ asset: 'BNB', amount: 1n, privateReceive: true });
    assert.equal(bnb.asset, 'BNB');
    assert.equal(bnb.privateReceive, true);
    await assert.rejects(snap.payments.payRequest('0x000000000000000000000000000000000000dEaD', 1n), /Open the payment link first/);

    const other = createSnap({ mode: 'live' });
    await other.keys.create('pass1234');
    const req = await other.payments.createRequest({ asset: 'USDC', amount: parseAmount('6'), privateReceive: true });
    const parsed = await snap.payments.parseRequestLink(req.link);
    assert.equal(parsed.asset, 'USDC');
    assert.equal(parsed.payee, req.payee);
    const asBnb = `snap:pay?r=${Buffer.from(JSON.stringify({ v: 1, id: req.payee, asset: 'BNB', amount: '1', payee: req.payee, p: true })).toString('base64url')}`;
    assert.equal((await snap.payments.parseRequestLink(asBnb)).asset, 'BNB');
    // A private link's id is its one-time address: one naming another payee is refused.
    const forged = `snap:pay?r=${Buffer.from(JSON.stringify({ v: 1, id: req.payee, asset: 'USDC', amount: '1', payee: '0x000000000000000000000000000000000000dEaD', p: true })).toString('base64url')}`;
    await assert.rejects(snap.payments.parseRequestLink(forged), /not valid/);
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
