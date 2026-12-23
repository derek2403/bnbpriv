import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parseTransaction, recoverMessageAddress, recoverTransactionAddress, recoverTypedDataAddress, verifyMessage, type PublicClient } from 'viem';

import { createKeys, deriveAccount, memoryStore } from '../src/keys.ts';
import { checkOrigin, checkTransaction, createDapps, parseTypedData, signerFor } from '../src/live/dapp.ts';
import { createRecords } from '../src/live/records.ts';
import { createMockSnap } from '../src/mock-entry.ts';
import type { SubWallet } from '../src/api.ts';

// The standard Hardhat test phrase: public, never use it for real funds.
const PHRASE = 'test test test test test test test test test test test junk';

const typed = (chainId: number) =>
  JSON.stringify({
    types: {
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'chainId', type: 'uint256' },
      ],
      Mail: [{ name: 'contents', type: 'string' }],
    },
    primaryType: 'Mail',
    domain: { name: 'SNAP test', chainId },
    message: { contents: 'Hello' },
  });

/** Only what the signer's offline paths need; any network read fails the test. */
const offline = new Proxy({}, { get: () => () => Promise.reject(new Error('no network in this test')) }) as unknown as PublicClient;

void describe('websites (dapps)', () => {
  void it('accepts only plain website origins', () => {
    assert.equal(checkOrigin('https://app.example.com'), 'https://app.example.com');
    assert.equal(checkOrigin('http://localhost:8080'), 'http://localhost:8080');
    for (const bad of ['https://app.example.com/', 'chrome-extension://abc', 'file:///tmp/x.html', 'app.example.com', '']) {
      assert.throws(() => checkOrigin(bad));
    }
  });

  void it('checks a transaction before signing it', () => {
    const t = checkTransaction({ to: '0x000000000000000000000000000000000000dEaD', value: '0x10', data: '0x' });
    assert.deepEqual(t, { to: '0x000000000000000000000000000000000000dEaD', value: 16n, data: undefined, gas: undefined });
    assert.throws(() => checkTransaction({ to: '0x1234' as `0x${string}` }));
    assert.throws(() => checkTransaction({ value: '12' as `0x${string}` }));
  });

  void it('refuses typed data for another chain', () => {
    assert.throws(() => parseTypedData(typed(1)), /not BNB Smart Chain testnet/);
    assert.throws(() => parseTypedData('{'), /not valid JSON/);
    assert.equal(parseTypedData(typed(97)).primaryType, 'Mail');
  });

  void it("signs messages and typed data with the sub-wallet's key", async () => {
    const account = deriveAccount(PHRASE, 'subWallet', 4);
    const signer = signerFor(account, offline);
    const text = await signer.signMessage('Sign in to example.com');
    assert.equal(await recoverMessageAddress({ message: 'Sign in to example.com', signature: text }), account.address);
    // Hex is signed as the bytes it spells, as other wallets do.
    const hex = await signer.signMessage('0x48656c6c6f');
    assert.equal(await recoverMessageAddress({ message: 'Hello', signature: hex }), account.address);
    // Not whole bytes: signed as the text the sheet shows, not as padded bytes.
    const odd = await signer.signMessage('0xabc');
    assert.equal(await recoverMessageAddress({ message: '0xabc', signature: odd }), account.address);
    const sig = await signer.signTypedData(typed(97));
    assert.equal(await recoverTypedDataAddress({ ...parseTypedData(typed(97)), signature: sig }), account.address);
  });

  void it('signs a BNB testnet transaction from the sub-wallet and sends it raw', async () => {
    const account = deriveAccount(PHRASE, 'subWallet', 1);
    let raw: `0x${string}` | undefined;
    const client = {
      getTransactionCount: async () => 3,
      getGasPrice: async () => 1_000_000_000n,
      estimateGas: async () => 21_000n,
      sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: `0x${string}` }) => {
        raw = serializedTransaction;
        return '0xabc';
      },
    } as unknown as PublicClient;
    const steps: string[] = [];
    const { hash } = await signerFor(account, client).sendTransaction({ to: account.address, value: '0x0' }, { onProgress: (p) => steps.push(p.step) });
    assert.equal(hash, '0xabc');
    assert.deepEqual(steps, ['signing', 'sending']);
    const tx = parseTransaction(raw!);
    assert.equal(tx.chainId, 97);
    assert.equal(tx.nonce, 3);
    assert.equal(tx.gasPrice, 1_000_000_000n);
    assert.equal(await recoverTransactionAddress({ serializedTransaction: raw! as never }), account.address);
  });

  void it('sends a site transaction as a sponsored call when the account has too little BNB, and itself when it has enough', async () => {
    const account = deriveAccount(PHRASE, 'subWallet', 1);
    let balance = 0n;
    let raw = 0;
    const client = {
      getTransactionCount: async () => 3,
      getGasPrice: async () => 1_000_000_000n,
      estimateGas: async () => 50_000n,
      getBalance: async () => balance,
      sendRawTransaction: async () => (raw++, '0xabc'),
    } as unknown as PublicClient;
    const sent: unknown[][] = [];
    const sponsor = {
      sendCalls: async (_a: unknown, calls: unknown[]) => (sent.push(calls), { hash: '0xfeed' as const, hashes: ['0xfeed' as const] }),
      feeFor: async () => ({ payer: 'account', token: 'USDC', amount: 30_000n, max: 60_000n, usd: 0.03, text: 'About 0.03 USDC from Site', detail: '', estimate: true, gas: 300_000n, transactions: 1 }) as never,
    };
    const signer = signerFor(account, client, undefined, sponsor as never);
    const to = '0x1111111111111111111111111111111111111111';
    const est = await signer.estimate({ to, data: '0x1234' });
    assert.equal(est.networkFee?.text, 'About 0.03 USDC from Site');
    assert.equal((await signer.sendTransaction({ to, data: '0x1234', value: '0x5' })).hash, '0xfeed');
    assert.deepEqual(sent[0], [{ address: to, data: '0x1234', value: 5n }]);
    assert.equal(raw, 0);
    // 1.5x the fee (50k gas at 2 gwei) plus the value: the account sends it itself, as before.
    balance = 150_000n * 1_000_000_000n + 5n;
    assert.equal((await signer.sendTransaction({ to, data: '0x1234', value: '0x5' })).hash, '0xabc');
    assert.equal(raw, 1);
    assert.equal((await signer.estimate({ to })).networkFee, undefined);
  });

  void it('gives each origin its own sub-wallet and reuses it after a disconnect', async () => {
    const store = memoryStore();
    const keys = createKeys(store);
    await keys.restore(PHRASE, 'correct horse');
    const made: string[] = [];
    const subWallets = {
      async create(label: string): Promise<SubWallet> {
        made.push(label);
        const index = made.length - 1;
        return { index, address: keys.session().subWallet(index).address, label, createdAt: 0, balances: [], gas: 0n };
      },
    };
    const dapps = createDapps({ publicClient: offline, session: () => keys.session(), store, subWallets });
    const [a, again] = await Promise.all([dapps.connect('https://a.example'), dapps.connect('https://a.example')]);
    const b = await dapps.connect('https://b.example');
    // A site's own account is named after its host.
    assert.deepEqual(made, ['a.example', 'b.example']);
    assert.equal(a.address, again.address);
    assert.notEqual(a.address, b.address);
    assert.notEqual(a.address, keys.address());
    assert.equal(a.address, deriveAccount(PHRASE, 'subWallet', 0).address);
    await dapps.disconnect('https://a.example');
    assert.deepEqual((await dapps.connections()).map((c) => c.origin), ['https://b.example']);
    assert.equal((await dapps.lookup('https://a.example'))?.address, a.address);
    assert.equal(await dapps.lookup('https://c.example'), undefined);
    const back = await dapps.connect('https://a.example');
    assert.equal(back.subWallet, a.subWallet);
    assert.equal(made.length, 2);
    // Stored encrypted with the other records: the origins aren't readable on disk.
    for (const k of ['https://a.example']) {
      const raw = await store.get(`snap:dapps:${keys.address()}`);
      assert.ok(raw && !raw.includes(k));
    }
    await assert.rejects(dapps.rpc('eth_sendRawTransaction', ['0x']), /not a read/);
    // One of the user's own accounts picked for the site; "a new account for this site" (no account) afterwards gets
    // the site's own one back, never the user's.
    await createRecords(store, () => keys.session()).update('subwallets', [], () => [
      { index: 0, label: 'a.example', createdAt: 0 },
      { index: 1, label: 'b.example', createdAt: 0 },
      { index: 7, label: 'Trading', createdAt: 0 },
    ]);
    const picked = await dapps.connect('https://a.example', 7);
    assert.equal(picked.subWallet, 7);
    assert.equal(picked.label, 'Trading');
    assert.equal((await dapps.connect('https://a.example')).subWallet, a.subWallet);
    assert.equal(made.length, 2);
    await dapps.connect('https://c.example', 7);
    assert.equal((await dapps.connect('https://c.example')).label, 'c.example', 'a site first connected to an own account gets a new one');
    assert.equal(made.length, 3);
  });

  void it('works in demo mode, with signatures a site can check', async () => {
    const snap = createMockSnap({ mockSpeed: 0 });
    await snap.keys.create('correct horse');
    const c = await snap.dapps!.connect('https://demo.example');
    assert.notEqual(c.address, snap.keys.address());
    const sig = await snap.dapps!.signer(c.subWallet).signMessage('hi');
    assert.ok(await verifyMessage({ address: c.address, message: 'hi', signature: sig }));
    const hex = await snap.dapps!.signer(c.subWallet).signMessage('0x6869');
    assert.ok(await verifyMessage({ address: c.address, message: 'hi', signature: hex }));
    await assert.rejects(snap.dapps!.rpc('eth_blockNumber', []), /Demo mode/);
  });
});
