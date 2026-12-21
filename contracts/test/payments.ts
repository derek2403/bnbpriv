import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import { getAddress, maxUint256, parseUnits, type Hex } from 'viem';

const usd = (n: number) => parseUnits(String(n), 6);

async function setup() {
  const { viem, fhevm } = await network.create();
  const publicClient = await viem.getPublicClient();
  const [, payer, shop, stranger] = await viem.getWalletClients();
  type Wallet = typeof payer;
  const addr = (w: Wallet) => getAddress(w.account.address);

  const usdc = await viem.deployContract('TestAsset', ['Test USD Coin', 'USDC', 6]);
  const cUsdc = await viem.deployContract('ConfidentialAsset', [usdc.address, 'Confidential USDC', 'cUSDC']);
  const other = await viem.deployContract('ConfidentialAsset', [usdc.address, 'Other confidential USDC', 'oUSDC']);
  const requests = await viem.deployContract('PaymentRequests');

  const shield = async (who: Wallet, token: { address: Hex }, amount: bigint) => {
    await usdc.write.mint([addr(who), amount]);
    await usdc.write.approve([token.address, maxUint256], { account: who.account });
    await (token as typeof cUsdc).write.wrap([addr(who), amount], { account: who.account });
  };
  const enc = (who: Wallet, contract: Hex, value: bigint) =>
    fhevm.helpers.encryptUint64({ value, contractAddress: contract, userAddress: addr(who) });

  const create = async (amount: bigint, token: Hex = cUsdc.address) => {
    const e = await enc(shop, requests.address, amount);
    await requests.write.create([token, e.externalEuint64, e.inputProof], { account: shop.account });
    const events = await publicClient.getContractEvents({ address: requests.address, abi: requests.abi, eventName: 'RequestCreated' });
    return events.at(-1)!.args.id as Hex;
  };
  const pay = async (who: Wallet, id: Hex, amount: bigint, token = cUsdc) => {
    const e = await enc(who, token.address, amount);
    await token.write.confidentialTransferAndCall([requests.address, e.externalEuint64, e.inputProof, id], { account: who.account });
  };
  const read64 = async (h: Hex) => (BigInt(h) === 0n ? 0n : await fhevm.cleartextDb.readUint64({ euint64: h }));
  const readBool = async (h: Hex) => (BigInt(h) === 0n ? false : await fhevm.cleartextDb.readBool({ ebool: h }));
  const status = async (id: Hex) => {
    const r = await requests.read.request([id]);
    return { paid: await read64(r.paid), full: await readBool(r.paidInFull), handle: r.paidInFull };
  };
  const balance = async (who: Wallet, token = cUsdc) => read64(await token.read.confidentialBalanceOf([addr(who)]));
  return { fhevm, viem, publicClient, payer, shop, stranger, usdc, cUsdc, other, requests, addr, shield, create, pay, status, balance };
}

void describe('PaymentRequests', () => {
  void it('marks a request paid in full, forwards the money, and only the payee can read it', async () => {
    const t = await setup();
    await t.shield(t.payer, t.cUsdc, usd(100));
    const id = await t.create(usd(45));
    await t.pay(t.payer, id, usd(30));
    assert.equal((await t.status(id)).full, false);
    await t.pay(t.payer, id, usd(15));
    const s = await t.status(id);
    assert.equal(s.paid, usd(45));
    assert.equal(s.full, true);
    assert.equal(await t.balance(t.shop), usd(45), 'the money went straight to the payee');
    assert.equal(await t.balance(t.payer), usd(55));
    const can = (who: typeof t.shop) =>
      t.fhevm.helpers.decryptBool({ ebool: s.handle, contractAddress: t.requests.address, userAddress: t.addr(who) }).then(() => true, () => false);
    assert.equal(await can(t.shop), true);
    assert.equal(await can(t.stranger), false);
  });

  void it('credits only what actually moved: a payer without the balance pays nothing', async () => {
    const t = await setup();
    await t.shield(t.payer, t.cUsdc, usd(10));
    const id = await t.create(usd(45));
    await t.pay(t.payer, id, usd(45)); // only 10 available: the token moves zero
    const s = await t.status(id);
    assert.equal(s.paid, 0n);
    assert.equal(s.full, false);
    assert.equal(await t.balance(t.payer), usd(10));
  });

  void it('rejects the wrong token and unknown requests', async () => {
    const t = await setup();
    await t.shield(t.payer, t.other, usd(45));
    await t.shield(t.stranger, t.cUsdc, usd(45));
    const id = await t.create(usd(45));
    await assert.rejects(t.pay(t.payer, id, usd(45), t.other), /WrongToken|0x/);
    assert.equal((await t.status(id)).full, false);
    assert.equal(await t.balance(t.payer, t.other), usd(45), 'a rejected payment stays with the payer');
    await assert.rejects(t.pay(t.stranger, `0x${'ab'.repeat(32)}`, usd(1)), /UnknownRequest|0x/);
    await assert.rejects(t.requests.write.create(['0x0000000000000000000000000000000000000000', `0x${'00'.repeat(32)}`, '0x'], { account: t.shop.account }));
  });

  void it('refuses a fake token that passes a handle it may not use (another request\'s amount)', async () => {
    const t = await setup();
    const victim = await t.create(usd(4_242));
    const fake = await t.viem.deployContract('FakeToken');
    // The attacker makes a request paid in its fake token, then has the fake token pay it with the victim's
    // encrypted amount, hoping to read it back as its own "paid" total.
    const e = await t.fhevm.helpers.encryptUint64({ value: 1n, contractAddress: t.requests.address, userAddress: t.addr(t.stranger) });
    await t.requests.write.create([fake.address, e.externalEuint64, e.inputProof], { account: t.stranger.account });
    const events = await t.publicClient.getContractEvents({ address: t.requests.address, abi: t.requests.abi, eventName: 'RequestCreated' });
    const own = events.at(-1)!.args.id as Hex;
    const { expected } = await t.requests.read.request([victim]);
    await assert.rejects(fake.write.poke([t.requests.address, expected, own], { account: t.stranger.account }), /UnauthorizedAmount|0x/);
  });
});
