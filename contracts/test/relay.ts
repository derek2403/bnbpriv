import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import { getAddress, maxUint256, parseEther, parseUnits, type Address, type Hex } from 'viem';

const usd = (n: number) => parseUnits(String(n), 6);
const FAR = 2n ** 47n; // operator approval that does not expire in tests
const NO_FEE_CAP = (1n << 64n) - 1n;

async function setup(bucketSize = 4) {
  const { viem, fhevm } = await network.create();
  const publicClient = await viem.getPublicClient();
  const wallets = await viem.getWalletClients();
  const [owner, submitter, alice, bob, carol, sub, stranger, sub2] = wallets;
  type Wallet = (typeof wallets)[number];
  const addr = (w: Wallet) => getAddress(w.account.address);

  const usdc = await viem.deployContract('TestAsset', ['Test USD Coin', 'USDC', 6]);
  const cUsdc = await viem.deployContract('ConfidentialAsset', [usdc.address, 'Confidential USDC', 'cUSDC']);
  const relay = await viem.deployContract('SnapRelay', [cUsdc.address, BigInt(bucketSize), addr(submitter)]);

  const shield = async (who: Wallet, amount: bigint) => {
    await usdc.write.mint([addr(who), amount]);
    await usdc.write.approve([cUsdc.address, maxUint256], { account: who.account });
    await cUsdc.write.wrap([addr(who), amount], { account: who.account });
  };
  const approveRelay = async (who: Wallet) => cUsdc.write.setOperator([relay.address, Number(FAR)], { account: who.account });

  /** Deposits `amount` for `recipient` under `secret`: the lock is secret XOR bindingOf(recipient). */
  const deposit = async (who: Wallet, amount: bigint, secret: bigint, recipient: Address) => {
    const lock = secret ^ (await relay.read.bindingOf([recipient]));
    const { encryptedValues, inputProof } = await fhevm.client.encryptValues({
      values: [{ type: 'euint64', value: amount }, { type: 'euint64', value: lock }],
      contractAddress: relay.address,
      userAddress: addr(who),
    });
    const [a, l] = encryptedValues as unknown as [Hex, Hex];
    return relay.write.deposit([a, l, inputProof], { account: who.account });
  };
  const encSecret = (forUser: Wallet, secret: bigint) =>
    fhevm.helpers.encryptUint64({ value: secret, contractAddress: relay.address, userAddress: addr(forUser) });

  const withdraw = async (who: Wallet, bucket: bigint, secret: bigint, publicPayout = false) => {
    const e = await encSecret(who, secret);
    return relay.write.withdraw([bucket, e.externalEuint64, e.inputProof, publicPayout], { account: who.account });
  };

  const domain = async () => ({
    name: 'SnapRelay', version: '1', chainId: await publicClient.getChainId(), verifyingContract: relay.address,
  });
  const types = {
    Withdrawal: [
      { name: 'recipient', type: 'address' },
      { name: 'bucket', type: 'uint256' },
      { name: 'secret', type: 'bytes32' },
      { name: 'publicPayout', type: 'bool' },
      { name: 'maxFee', type: 'uint64' },
      { name: 'deadline', type: 'uint256' },
    ],
  } as const;
  /** The recipient signs; the submitter sends. The secret is encrypted for the submitter (the transaction sender). */
  const signedWithdrawal = async (
    recipient: Wallet,
    bucket: bigint,
    secret: bigint,
    publicPayout: boolean,
    { signer = recipient, deadline = maxUint256, maxFee = NO_FEE_CAP }: { signer?: Wallet; deadline?: bigint; maxFee?: bigint } = {},
  ) => {
    const e = await encSecret(submitter, secret);
    const w = { recipient: addr(recipient), bucket, secret: e.externalEuint64 as Hex, publicPayout, maxFee, deadline };
    const signature = await signer.signTypedData({ account: signer.account, domain: await domain(), types, primaryType: 'Withdrawal', message: w });
    return { w, inputProof: e.inputProof as Hex, signature };
  };
  const submit = (s: Awaited<ReturnType<typeof signedWithdrawal>>, from: Wallet = submitter) =>
    relay.write.withdrawFor([s.w, s.inputProof, s.signature], { account: from.account });

  const read64 = async (h: Hex) => (BigInt(h) === 0n ? 0n : await fhevm.cleartextDb.readUint64({ euint64: h }));
  const balance = async (who: Wallet | Hex) =>
    read64(await cUsdc.read.confidentialBalanceOf([typeof who === 'string' ? who : addr(who)]));
  const lastWithdrawn = async () =>
    (await publicClient.getContractEvents({ address: relay.address, abi: relay.abi, eventName: 'Withdrawn' })).at(-1)!.args;
  /** What the backend does after a public payout: finalize the unwrap, then claim the gas allowance. */
  const finalizePublic = async (requestId: Hex) => {
    const handle = await cUsdc.read.unwrapAmount([requestId]);
    const { clearValue, checkSignaturesArgs } = await fhevm.helpers.decryptPublicUint64WithSignatures({ euint64: handle });
    await cUsdc.write.finalizeUnwrap([requestId, clearValue, checkSignaturesArgs.decryptionProof]);
    const [recipient, payout] = await relay.read.gasClaims([requestId]);
    if (recipient !== '0x0000000000000000000000000000000000000000') {
      const p = await fhevm.helpers.decryptPublicUint64WithSignatures({ euint64: payout });
      await relay.write.claimGas([requestId, p.clearValue, p.checkSignaturesArgs.decryptionProof]);
    }
    return clearValue;
  };

  return { viem, fhevm, publicClient, owner, submitter, alice, bob, carol, sub, sub2, stranger, usdc, cUsdc, relay, addr, shield, approveRelay, deposit, withdraw, signedWithdrawal, submit, read64, balance, lastWithdrawn, finalizePublic };
}

type T = Awaited<ReturnType<typeof setup>>;

/**
 * Bucket 0: Alice deposits 100 for herself (secret 111), Bob 250 for `sub` (secret 222), Carol 40 for herself
 * (secret 333), and a stranger with no tokens makes a cover deposit of zero.
 */
async function fillBucket(t: T) {
  for (const [w, amount] of [[t.alice, usd(100)], [t.bob, usd(250)], [t.carol, usd(40)]] as const) {
    await t.shield(w, amount);
    await t.approveRelay(w);
  }
  await t.approveRelay(t.stranger);
  await t.deposit(t.alice, usd(100), 111n, t.addr(t.alice));
  await t.deposit(t.bob, usd(250), 222n, t.addr(t.sub));
  await t.deposit(t.carol, usd(40), 333n, t.addr(t.carol));
  await t.deposit(t.stranger, usd(5), 444n, t.addr(t.stranger));
}

void describe('SnapRelay', () => {
  void it('pays each recipient what was locked to it, and nothing else', async () => {
    const t = await setup();
    await fillBucket(t);
    assert.equal(await t.balance(t.relay.address), usd(390));
    await t.withdraw(t.sub, 0n, 222n);
    assert.equal(await t.balance(t.sub), usd(250));
    await t.withdraw(t.alice, 0n, 111n);
    await t.withdraw(t.carol, 0n, 333n);
    assert.equal(await t.balance(t.alice), usd(100));
    assert.equal(await t.balance(t.carol), usd(40));
    assert.equal(await t.balance(t.relay.address), 0n);
  });

  void it('pays nothing for the right secret with another recipient', async () => {
    const t = await setup();
    await fillBucket(t);
    await t.withdraw(t.stranger, 0n, 222n); // Bob's secret, but locked to `sub`
    assert.equal(await t.balance(t.stranger), 0n);
    await t.withdraw(t.sub, 0n, 222n);
    assert.equal(await t.balance(t.sub), usd(250), 'the deposit is still there for its recipient');
  });

  void it('refuses a bucket that is not full yet', async () => {
    const t = await setup();
    await t.shield(t.alice, usd(10));
    await t.approveRelay(t.alice);
    await t.deposit(t.alice, usd(10), 1n, t.addr(t.alice));
    await assert.rejects(t.withdraw(t.alice, 0n, 1n), /BucketNotFull|0x/);
    assert.equal(await t.relay.read.fullBuckets(), 0n);
  });

  void it('pays zero for a wrong secret and for a second withdrawal of the same deposit', async () => {
    const t = await setup();
    await fillBucket(t);
    await t.withdraw(t.sub, 0n, 999n);
    assert.equal(await t.balance(t.sub), 0n);
    await t.withdraw(t.sub, 0n, 222n);
    await t.withdraw(t.sub, 0n, 222n);
    assert.equal(await t.balance(t.sub), usd(250), 'the deposit is paid once');
    await t.withdraw(t.alice, 0n, 111n);
    assert.equal(await t.balance(t.alice), usd(100), 'other deposits are unaffected');
  });

  void it('rewrites every amount handle in the bucket on each withdrawal', async () => {
    const t = await setup();
    await fillBucket(t);
    const before = await Promise.all([0n, 1n, 2n, 3n].map((i) => t.relay.read.depositHandles([i])));
    await t.withdraw(t.carol, 0n, 333n);
    const after = await Promise.all([0n, 1n, 2n, 3n].map((i) => t.relay.read.depositHandles([i])));
    for (let i = 0; i < 4; i++) assert.notEqual(after[i]![0], before[i]![0], `deposit ${i} amount handle changed`);
  });

  void it('lets nobody but the depositor read a deposit amount, and nobody read a lock', async () => {
    const t = await setup();
    await fillBucket(t);
    const [amount, lock] = await t.relay.read.depositHandles([0n]);
    const can = (h: Hex, who: typeof t.alice) =>
      t.fhevm.helpers.decryptUint64({ euint64: h, contractAddress: t.relay.address, userAddress: t.addr(who) }).then(() => true, () => false);
    // The token itself lets the depositor read what it moved: their own amount, so nothing new to them.
    assert.equal(await can(amount, t.alice), true);
    for (const who of [t.submitter, t.owner, t.bob]) assert.equal(await can(amount, who), false);
    for (const who of [t.alice, t.submitter, t.owner, t.bob]) assert.equal(await can(lock, who), false);
    // After any withdrawal in the bucket, the amount handle is new and readable by no one.
    await t.withdraw(t.carol, 0n, 333n);
    const [fresh] = await t.relay.read.depositHandles([0n]);
    for (const who of [t.alice, t.submitter, t.owner, t.sub]) assert.equal(await can(fresh, who), false);
  });

  void it('sends a signed public payout with the fee taken, then the gas allowance once the payout is proven', async () => {
    const t = await setup();
    await fillBucket(t);
    await t.relay.write.setFees([usd(1), parseEther('0.002'), usd(10)]);
    await t.owner.sendTransaction({ to: t.relay.address, value: parseEther('1') });

    const gasBefore = await t.publicClient.getBalance({ address: t.addr(t.sub) });
    await t.submit(await t.signedWithdrawal(t.sub, 0n, 222n, true, { maxFee: usd(1) }));
    const ev = await t.lastWithdrawn();
    assert.equal(ev.recipient, t.addr(t.sub));
    assert.equal(await t.publicClient.getBalance({ address: t.addr(t.sub) }), gasBefore, 'no gas before the payout is proven');
    assert.equal(await t.finalizePublic(ev.unwrapRequestId as Hex), usd(249), 'payout less the 1 USDC fee');
    assert.equal(await t.usdc.read.balanceOf([t.addr(t.sub)]), usd(249), 'public tokens in the sub-wallet');
    assert.equal(await t.publicClient.getBalance({ address: t.addr(t.sub) }), gasBefore + parseEther('0.002'));
    assert.equal(await t.relay.read.gasSent([t.addr(t.sub)]), true);

    await t.relay.write.collectFees([t.addr(t.owner)]);
    assert.equal(await t.balance(t.owner), usd(1));
  });

  void it('sends no gas for a public payout that matched nothing', async () => {
    const t = await setup();
    await fillBucket(t);
    await t.relay.write.setFees([usd(1), parseEther('0.002'), usd(10)]);
    await t.owner.sendTransaction({ to: t.relay.address, value: parseEther('1') });
    const before = await t.publicClient.getBalance({ address: t.addr(t.sub2) });

    await t.submit(await t.signedWithdrawal(t.sub2, 0n, 987654n, true)); // wrong secret
    const id = (await t.lastWithdrawn()).unwrapRequestId as Hex;
    assert.equal(await t.finalizePublic(id), 0n);
    assert.equal(await t.publicClient.getBalance({ address: t.addr(t.sub2) }), before, 'no gas for an empty payout');
    assert.equal(await t.relay.read.gasSent([t.addr(t.sub2)]), false);
    await assert.rejects(t.relay.write.claimGas([id, 0n, '0x']), /UnknownGasClaim|0x/);
  });

  void it('stops the submitter from taking a withdrawal it relays', async () => {
    const t = await setup();
    await fillBucket(t);
    // The submitter holds a secret encrypted for itself, as every relayed withdrawal gives it.
    const s = await t.signedWithdrawal(t.sub, 0n, 222n, false);
    // 1. Replaying it through withdraw() pays the submitter, which the lock is not bound to: nothing.
    await t.relay.write.withdraw([0n, s.w.secret, s.inputProof, false], { account: t.submitter.account });
    assert.equal(await t.balance(t.submitter), 0n);
    // 2. Signing its own withdrawal to itself with the same secret: nothing either.
    await t.submit(await t.signedWithdrawal(t.submitter, 0n, 222n, false));
    assert.equal(await t.balance(t.submitter), 0n);
    // The real withdrawal still works.
    await t.submit(s);
    assert.equal(await t.balance(t.sub), usd(250));
  });

  void it('accepts signed withdrawals only from the submitter, signed by the recipient, once, in time, within the fee cap', async () => {
    const t = await setup();
    await fillBucket(t);
    const good = await t.signedWithdrawal(t.sub, 0n, 222n, false, { maxFee: usd(1) });
    await assert.rejects(t.submit(good, t.stranger), /NotSubmitter|0x/);

    await assert.rejects(t.submit(await t.signedWithdrawal(t.sub, 0n, 222n, false, { signer: t.stranger })), /BadSignature|0x/);
    const redirected = { ...good, w: { ...good.w, recipient: t.addr(t.submitter) } };
    await assert.rejects(t.submit(redirected), /BadSignature|0x/);

    const now = (await t.publicClient.getBlock()).timestamp;
    await assert.rejects(t.submit(await t.signedWithdrawal(t.sub, 0n, 222n, false, { deadline: now - 1n })), /Expired|0x/);

    // The owner raises the fee above what the recipient signed for: refused.
    await t.relay.write.setFees([usd(2), 0n, 0n]);
    await assert.rejects(t.submit(good), /FeeTooHigh|0x/);
    await t.relay.write.setFees([usd(1), 0n, 0n]);

    await t.submit(good);
    assert.equal(await t.balance(t.sub), usd(249));
    await assert.rejects(t.submit(good), /SignatureUsed|0x/);
  });

  void it('rejects a secret encrypted for someone else', async () => {
    const t = await setup();
    await fillBucket(t);
    const e = await t.fhevm.helpers.encryptUint64({ value: 222n, contractAddress: t.relay.address, userAddress: t.addr(t.bob) });
    await assert.rejects(t.relay.write.withdraw([0n, e.externalEuint64, e.inputProof, false], { account: t.stranger.account }));
  });

  void it('refuses bucket sizes it could not withdraw from', async () => {
    const t = await setup();
    const max = await t.relay.read.MAX_BUCKET_SIZE();
    await assert.rejects(t.viem.deployContract('SnapRelay', [t.cUsdc.address, max + 1n, t.addr(t.submitter)]));
    await assert.rejects(t.viem.deployContract('SnapRelay', [t.cUsdc.address, 1n, t.addr(t.submitter)]));
  });

  void it('stays within Zama limits per transaction (20M HCU, 5M depth) up to the largest bucket', async () => {
    for (const size of [8, 32, 40]) {
      const t = await setup(size);
      await t.shield(t.alice, usd(size));
      await t.approveRelay(t.alice);
      let depositHash: Hex = '0x';
      for (let i = 0; i < size; i++) depositHash = await t.deposit(t.alice, usd(1), BigInt(i + 1), t.addr(t.sub));
      const dep = await t.fhevm.computeTransactionHCU(depositHash);
      const wd = await t.fhevm.computeTransactionHCU(await t.withdraw(t.sub, 0n, 3n, true));
      // The most expensive path: signed, with a fee, a public payout and a gas claim recorded.
      await t.relay.write.setFees([usd(0.1), parseEther('0.001'), usd(0.5)]);
      const sw = await t.fhevm.computeTransactionHCU(await t.submit(await t.signedWithdrawal(t.sub, 0n, 4n, true)));
      console.log(`      bucket ${size}: deposit ${dep.globalHCU} HCU; withdraw ${wd.globalHCU} HCU (depth ${wd.maxHCUDepth}); signed withdraw ${sw.globalHCU} HCU (depth ${sw.maxHCUDepth})`);
      for (const r of [wd, sw]) {
        assert.ok(r.globalHCU <= 20_000_000, `bucket ${size}: ${r.globalHCU} HCU`);
        assert.ok(r.maxHCUDepth <= 5_000_000, `bucket ${size}: depth ${r.maxHCUDepth}`);
      }
    }
  });

  void it('keeps a gas claim while the pool is empty, and judges it by the settings it was made under', async () => {
    const t = await setup();
    await fillBucket(t);
    await assert.rejects(t.relay.write.setFees([0n, parseEther('0.002'), usd(10)]), /GasWithoutFee|0x/);
    await t.relay.write.setFees([usd(1), parseEther('0.002'), usd(10)]);
    await t.submit(await t.signedWithdrawal(t.sub, 0n, 222n, true));
    const id = (await t.lastWithdrawn()).unwrapRequestId as Hex;
    // The owner changes the settings afterwards: the claim keeps the old ones.
    await t.relay.write.setFees([usd(1), parseEther('0.5'), usd(1_000)]);
    const handle = await t.cUsdc.read.unwrapAmount([id]);
    const u = await t.fhevm.helpers.decryptPublicUint64WithSignatures({ euint64: handle });
    await t.cUsdc.write.finalizeUnwrap([id, u.clearValue, u.checkSignaturesArgs.decryptionProof]);
    const [, payout] = await t.relay.read.gasClaims([id]);
    const p = await t.fhevm.helpers.decryptPublicUint64WithSignatures({ euint64: payout });
    // Empty pool: a stranger's claim reverts and the claim survives.
    await assert.rejects(t.relay.write.claimGas([id, p.clearValue, p.checkSignaturesArgs.decryptionProof], { account: t.stranger.account }), /GasPoolEmpty|0x/);
    await t.owner.sendTransaction({ to: t.relay.address, value: parseEther('1') });
    const before = await t.publicClient.getBalance({ address: t.addr(t.sub) });
    await t.relay.write.claimGas([id, p.clearValue, p.checkSignaturesArgs.decryptionProof], { account: t.stranger.account });
    assert.equal(await t.publicClient.getBalance({ address: t.addr(t.sub) }), before + parseEther('0.002'), 'the allowance in force at withdrawal');
  });
});
