import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import { getAddress, maxUint256, parseUnits, type Hex } from 'viem';

const usd = (n: number) => parseUnits(String(n), 6);
const FAR = 2n ** 47n; // operator approval that does not expire in tests
const HOUR = 3600n;
const MAX64 = (1n << 64n) - 1n;

async function setup(feeBps = 0) {
  const { viem, fhevm } = await network.create();
  const publicClient = await viem.getPublicClient();
  const testClient = await viem.getTestClient();
  const wallets = await viem.getWalletClients();
  const [owner, resolver, alice, bob, carol, dave, keeper] = wallets;
  type Wallet = (typeof wallets)[number];
  const addr = (w: Wallet) => getAddress(w.account.address);

  const usdc = await viem.deployContract('TestAsset', ['Test USD Coin', 'USDC', 6]);
  const cUsdc = await viem.deployContract('ConfidentialAsset', [usdc.address, 'Confidential USDC', 'cUSDC']);
  const markets = await viem.deployContract('SnapMarkets', [cUsdc.address, feeBps]);

  const shield = async (who: Wallet, amount: bigint) => {
    await usdc.write.mint([addr(who), amount]);
    await usdc.write.approve([cUsdc.address, maxUint256], { account: who.account });
    await cUsdc.write.wrap([addr(who), amount], { account: who.account });
    await cUsdc.write.setOperator([markets.address, Number(FAR)], { account: who.account });
  };

  const now = async () => (await publicClient.getBlock()).timestamp;
  /** Creates a market closing in an hour; returns its id. */
  const create = async (outcomes = 2, question = 'Will BNB close above $1,000 on 31 Jan 2027? 0: yes, 1: no') => {
    const id = await markets.read.marketCount();
    await markets.write.createMarket([question, outcomes, (await now()) + HOUR, addr(resolver)]);
    return id;
  };

  /** Stakes one encrypted amount per outcome: the real amount on the chosen side, zero on the others. */
  const stakeAmounts = async (who: Wallet, id: bigint, amounts: bigint[]) => {
    const { encryptedValues, inputProof } = await fhevm.client.encryptValues({
      values: amounts.map((value) => ({ type: 'euint64' as const, value })),
      contractAddress: markets.address,
      userAddress: addr(who),
    });
    return markets.write.stake([id, encryptedValues as unknown as Hex[], inputProof as Hex], { account: who.account });
  };
  const stakeOn = async (who: Wallet, id: bigint, outcome: number, amount: bigint, outcomes = 2) =>
    stakeAmounts(who, id, Array.from({ length: outcomes }, (_, i) => (i === outcome ? amount : 0n)));

  const close = async () => {
    await testClient.increaseTime({ seconds: Number(HOUR) + 1 });
    await testClient.mine({ blocks: 1 });
  };
  const info = async (id: bigint) => {
    const [question, outcomes, closesAt, res, feeBps_, status, winner, pool, winnerTotal, fee, totals] = await markets.read.market([id]);
    return { question, outcomes, closesAt, resolver: res, feeBps: feeBps_, status, winner, pool, winnerTotal, fee, totals: totals as readonly Hex[] };
  };
  /** What the keeper does after resolution: decrypt the totals publicly and post them with the proof. */
  const settle = async (id: bigint) => {
    const { totals } = await info(id);
    const res = await fhevm.client.decryptPublicValuesWithSignatures({ encryptedValues: [...totals] });
    const clear = res.clearValues.map((v) => BigInt(v.value as bigint | number));
    const hash = await markets.write.settle([id, clear, res.checkSignaturesArgs.decryptionProof as Hex], { account: keeper.account });
    return { clear, hash };
  };
  const resolveAndSettle = async (id: bigint, winner: number) => {
    await close();
    await markets.write.resolve([id, winner], { account: resolver.account });
    return settle(id);
  };

  const read64 = async (h: Hex) => (BigInt(h) === 0n ? 0n : await fhevm.cleartextDb.readUint64({ euint64: h }));
  const balance = async (who: Wallet | Hex) =>
    read64(await cUsdc.read.confidentialBalanceOf([typeof who === 'string' ? who : addr(who)]));
  const stakes = async (id: bigint, who: Wallet) =>
    Promise.all((await markets.read.stakesOf([id, addr(who)])).map((h) => read64(h as Hex)));
  const canDecrypt = (h: Hex, who: Wallet) =>
    fhevm.helpers.decryptUint64({ euint64: h, contractAddress: markets.address, userAddress: addr(who) }).then(() => true, () => false);
  const canDecryptPublic = (h: Hex) => fhevm.helpers.decryptPublicUint64({ euint64: h }).then(() => true, () => false);

  return { viem, fhevm, publicClient, testClient, owner, resolver, alice, bob, carol, dave, keeper, usdc, cUsdc, markets, addr, shield, create, stakeAmounts, stakeOn, close, info, settle, resolveAndSettle, read64, balance, stakes, canDecrypt, canDecryptPublic };
}

enum Status { Open, Resolved, Settled, Cancelled }

void describe('SnapMarkets', () => {
  void it('pays winners in proportion to their stakes, less the fee, with the sides hidden until the end', async () => {
    const t = await setup(100); // 1% fee
    for (const w of [t.alice, t.bob, t.carol]) await t.shield(w, usd(1_000));
    const id = await t.create();
    const before = await t.info(id);

    await t.stakeOn(t.alice, id, 0, usd(100));
    const afterAlice = await t.info(id);
    // Every outcome total is rewritten, so nobody can tell which side Alice took.
    for (let i = 0; i < 2; i++) assert.notEqual(afterAlice.totals[i], before.totals[i], `total ${i} rewritten`);
    // Alice holds a handle for every outcome, and the encrypted zero looks like any other stake.
    const handles = await t.markets.read.stakesOf([id, t.addr(t.alice)]);
    for (const h of handles) assert.notEqual(BigInt(h), 0n);

    await t.stakeOn(t.bob, id, 1, usd(300));
    await t.stakeOn(t.carol, id, 0, usd(60));
    await t.stakeOn(t.carol, id, 0, usd(40)); // a second stake adds up
    assert.deepEqual(await t.stakes(id, t.carol), [usd(100), 0n]);
    assert.equal(await t.balance(t.markets.address), usd(500));

    const { clear } = await t.resolveAndSettle(id, 0);
    assert.deepEqual(clear, [usd(200), usd(300)], 'only the totals are revealed');
    const s = await t.info(id);
    assert.equal(s.status, Status.Settled);
    assert.equal(s.pool, usd(500));
    assert.equal(s.winnerTotal, usd(200));
    assert.equal(s.fee, usd(5));
    assert.equal(await t.markets.read.feesOwed(), usd(5), 'fee kept for the owner');
    assert.equal(await t.balance(t.owner), 0n, 'settling sends nothing');

    for (const w of [t.alice, t.bob, t.carol]) await t.markets.write.claim([id], { account: w.account });
    // 495 net pool split 100:100 among the winners on outcome 0.
    assert.equal(await t.balance(t.alice), usd(900) + usd(247.5));
    assert.equal(await t.balance(t.carol), usd(900) + usd(247.5));
    assert.equal(await t.balance(t.bob), usd(700), 'the loser gets nothing back');
    assert.equal(await t.balance(t.markets.address), usd(5), 'only the fee is left');

    await assert.rejects(t.markets.write.withdrawFees([t.addr(t.alice)], { account: t.alice.account }), 'owner only');
    await assert.rejects(t.markets.write.withdrawFees(['0x0000000000000000000000000000000000000000']), /ZeroRecipient|0x/);
    await t.markets.write.withdrawFees([t.addr(t.owner)]);
    assert.equal(await t.balance(t.owner), usd(5), 'fee to the owner');
    assert.equal(await t.markets.read.feesOwed(), 0n);
    assert.equal(await t.balance(t.markets.address), 0n);
    await t.markets.write.withdrawFees([t.addr(t.owner)]); // nothing owed: a no-op
    assert.equal(await t.balance(t.owner), usd(5));
  });

  void it('settles and pays out a fee market even after ownership is renounced', async () => {
    const t = await setup(100);
    for (const w of [t.alice, t.bob]) await t.shield(w, usd(100));
    const id = await t.create();
    await t.stakeOn(t.alice, id, 0, usd(50));
    await t.stakeOn(t.bob, id, 1, usd(50));
    await t.close();
    await t.markets.write.resolve([id, 0], { account: t.resolver.account });
    await t.markets.write.renounceOwnership();
    await t.settle(id);
    const s = await t.info(id);
    assert.equal(s.status, Status.Settled);
    assert.equal(s.fee, usd(1));
    await t.markets.write.claim([id], { account: t.alice.account });
    assert.equal(await t.balance(t.alice), usd(50) + usd(99));
    assert.equal(await t.markets.read.feesOwed(), usd(1), 'the fee stays in the contract');
  });

  void it('lets anyone cancel a resolved market nobody settled within the settle window', async () => {
    const t = await setup(100);
    for (const w of [t.alice, t.bob]) await t.shield(w, usd(100));
    const id = await t.create();
    await t.stakeOn(t.alice, id, 0, usd(40));
    await t.stakeOn(t.bob, id, 1, usd(60));
    await t.close();
    // Resolved late in the resolve window: the settle window still starts at resolution.
    await t.testClient.increaseTime({ seconds: 29 * 24 * 3600 });
    await t.testClient.mine({ blocks: 1 });
    await t.markets.write.resolve([id, 0], { account: t.resolver.account });
    await t.testClient.increaseTime({ seconds: 2 * 24 * 3600 });
    await t.testClient.mine({ blocks: 1 });
    await assert.rejects(t.markets.write.cancel([id], { account: t.keeper.account }), /NotAllowedToCancel|0x/, 'too early');
    await assert.rejects(t.markets.write.claim([id], { account: t.alice.account }), /WrongStatus|0x/);
    await t.testClient.increaseTime({ seconds: 5 * 24 * 3600 });
    await t.testClient.mine({ blocks: 1 });
    await t.markets.write.cancel([id], { account: t.keeper.account });
    assert.equal((await t.info(id)).status, Status.Cancelled);
    await assert.rejects(t.settle(id), /WrongStatus|0x/);
    for (const w of [t.alice, t.bob]) await t.markets.write.claim([id], { account: w.account });
    assert.equal(await t.balance(t.alice), usd(100));
    assert.equal(await t.balance(t.bob), usd(100));
    assert.equal(await t.markets.read.feesOwed(), 0n, 'no fee from a cancelled market');
  });

  void it('splits unequal winning stakes proportionally and keeps only rounding dust', async () => {
    const t = await setup();
    for (const w of [t.alice, t.bob, t.carol]) await t.shield(w, usd(1_000));
    const id = await t.create();
    await t.stakeOn(t.alice, id, 1, usd(10));
    await t.stakeOn(t.bob, id, 1, usd(20));
    await t.stakeOn(t.carol, id, 0, usd(7));
    await t.resolveAndSettle(id, 1);
    for (const w of [t.alice, t.bob, t.carol]) await t.markets.write.claimFor([id, t.addr(w)], { account: t.keeper.account });
    // Pool 37, winners 30: Alice gets 37 * 10/30, Bob 37 * 20/30, rounded down to a token unit.
    assert.equal(await t.balance(t.alice), usd(990) + (usd(10) * usd(37)) / usd(30));
    assert.equal(await t.balance(t.bob), usd(980) + (usd(20) * usd(37)) / usd(30));
    assert.equal(await t.balance(t.carol), usd(993));
    assert.ok((await t.balance(t.markets.address)) <= 2n, 'at most one unit of dust per winner');
  });

  void it('refunds everyone, with no fee, when nobody staked on the winner', async () => {
    const t = await setup(100);
    for (const w of [t.alice, t.bob]) await t.shield(w, usd(100));
    // A stake spread over two outcomes counts on both.
    const id = await t.create(3);
    await t.stakeOn(t.alice, id, 0, usd(30), 3);
    await t.stakeAmounts(t.bob, id, [0n, usd(15), usd(5)]);
    await t.resolveAndSettle(id, 2);
    await t.markets.write.claim([id], { account: t.bob.account });
    assert.equal(await t.balance(t.bob), usd(80) + usd(49.5), 'Bob alone backed outcome 2: the whole pool of 50 less 1%');
    // Now a market where the winning outcome got nothing.
    const id2 = await t.create(3);
    await t.stakeOn(t.alice, id2, 0, usd(30), 3);
    await t.stakeOn(t.bob, id2, 1, usd(20), 3);
    await t.resolveAndSettle(id2, 2);
    const s = await t.info(id2);
    assert.equal(s.winnerTotal, 0n);
    assert.equal(s.fee, 0n);
    const aliceBefore = await t.balance(t.alice);
    const bobBefore = await t.balance(t.bob);
    await t.markets.write.claim([id2], { account: t.alice.account });
    await t.markets.write.claim([id2], { account: t.bob.account });
    assert.equal(await t.balance(t.alice), aliceBefore + usd(30));
    assert.equal(await t.balance(t.bob), bobBefore + usd(20));
  });

  void it('refunds everyone from a cancelled market, and lets anyone cancel one the resolver abandoned', async () => {
    const t = await setup(100);
    for (const w of [t.alice, t.bob]) await t.shield(w, usd(100));
    const id = await t.create();
    await t.stakeOn(t.alice, id, 0, usd(40));
    await t.stakeOn(t.bob, id, 1, usd(60));
    await assert.rejects(t.markets.write.cancel([id], { account: t.keeper.account }), /NotAllowedToCancel|0x/);
    await t.markets.write.cancel([id]);
    assert.equal((await t.info(id)).status, Status.Cancelled);
    await assert.rejects(t.stakeOn(t.alice, id, 0, usd(1)), /MarketClosed|0x/);
    await assert.rejects(t.markets.write.resolve([id, 0], { account: t.resolver.account }), /WrongStatus|0x/);
    await t.markets.write.claim([id], { account: t.alice.account });
    await t.markets.write.claim([id], { account: t.bob.account });
    assert.equal(await t.balance(t.alice), usd(100));
    assert.equal(await t.balance(t.bob), usd(100));

    const id2 = await t.create();
    await t.stakeOn(t.alice, id2, 0, usd(10));
    await t.close();
    await assert.rejects(t.markets.write.cancel([id2], { account: t.keeper.account }), /NotAllowedToCancel|0x/);
    await t.testClient.increaseTime({ seconds: 30 * 24 * 3600 });
    await t.testClient.mine({ blocks: 1 });
    await t.markets.write.cancel([id2], { account: t.keeper.account });
    await t.markets.write.claimFor([id2, t.addr(t.alice)], { account: t.keeper.account });
    assert.equal(await t.balance(t.alice), usd(100));
  });

  void it('pays each claim once', async () => {
    const t = await setup();
    for (const w of [t.alice, t.bob]) await t.shield(w, usd(100));
    const id = await t.create();
    await t.stakeOn(t.alice, id, 0, usd(50));
    await t.stakeOn(t.bob, id, 1, usd(50));
    await assert.rejects(t.markets.write.claim([id], { account: t.alice.account }), /WrongStatus|0x/, 'no claims before settlement');
    await t.resolveAndSettle(id, 0);
    await t.markets.write.claim([id], { account: t.alice.account });
    assert.equal(await t.balance(t.alice), usd(150));
    await assert.rejects(t.markets.write.claim([id], { account: t.alice.account }), /AlreadyClaimed|0x/);
    await assert.rejects(t.markets.write.claimFor([id, t.addr(t.alice)], { account: t.keeper.account }), /AlreadyClaimed|0x/);
    await assert.rejects(t.markets.write.claim([id], { account: t.carol.account }), /NothingStaked|0x/);
    assert.equal(await t.balance(t.alice), usd(150));
    assert.equal(await t.markets.read.claimed([id, t.addr(t.alice)]), true);
  });

  void it('takes stakes only while open, and resolution only from the resolver after closing', async () => {
    const t = await setup();
    await t.shield(t.alice, usd(100));
    const id = await t.create();
    await assert.rejects(t.markets.write.resolve([id, 0], { account: t.resolver.account }), /MarketNotClosed|0x/);
    await assert.rejects(t.stakeAmounts(t.alice, id, [usd(1)]), /WrongAmountCount|0x/);
    await t.close();
    await assert.rejects(t.stakeOn(t.alice, id, 0, usd(10)), /MarketClosed|0x/);
    await assert.rejects(t.markets.write.resolve([id, 0], { account: t.alice.account }), /NotResolver|0x/);
    await assert.rejects(t.markets.write.resolve([id, 2], { account: t.resolver.account }), /BadOutcome|0x/);
    await t.markets.write.resolve([id, 1], { account: t.resolver.account });
    await assert.rejects(t.markets.write.resolve([id, 0], { account: t.resolver.account }), /WrongStatus|0x/);
    assert.equal(await t.balance(t.alice), usd(100));
    // Only the owner creates markets, with 2 to 4 outcomes, closing in the future.
    const later = (await t.publicClient.getBlock()).timestamp + HOUR;
    await assert.rejects(t.markets.write.createMarket(['q', 2, later, t.addr(t.resolver)], { account: t.alice.account }));
    await assert.rejects(t.markets.write.createMarket(['q', 5, later, t.addr(t.resolver)]), /BadOutcomes|0x/);
    await assert.rejects(t.markets.write.createMarket(['q', 1, later, t.addr(t.resolver)]), /BadOutcomes|0x/);
    await assert.rejects(t.markets.write.createMarket(['q', 2, later - 2n * HOUR, t.addr(t.resolver)]), /BadCloseTime|0x/);
    await assert.rejects(t.markets.write.setFee([501]), /FeeTooHigh|0x/);
  });

  void it('credits nothing when the balance is short or the amounts overflow', async () => {
    const t = await setup();
    await t.shield(t.dave, usd(10));
    await t.shield(t.alice, usd(100));
    const id = await t.create();
    await t.stakeOn(t.dave, id, 0, usd(50)); // more than Dave has
    assert.deepEqual(await t.stakes(id, t.dave), [0n, 0n]);
    assert.equal(await t.balance(t.dave), usd(10));
    // Split across both outcomes: 8 + 8 = 16 > 10, so neither part counts.
    await t.stakeAmounts(t.dave, id, [usd(8), usd(8)]);
    assert.deepEqual(await t.stakes(id, t.dave), [0n, 0n]);
    // Amounts that wrap around 2^64 to a sum Dave can pay: still nothing.
    await t.stakeAmounts(t.dave, id, [MAX64, usd(5) + 1n]);
    assert.deepEqual(await t.stakes(id, t.dave), [0n, 0n]);
    assert.equal(await t.balance(t.dave), usd(10));
    // Exactly the balance works.
    await t.stakeAmounts(t.dave, id, [usd(4), usd(6)]);
    assert.deepEqual(await t.stakes(id, t.dave), [usd(4), usd(6)]);
    assert.equal(await t.balance(t.dave), 0n);

    await t.stakeOn(t.alice, id, 1, usd(10));
    const { clear } = await t.resolveAndSettle(id, 1);
    assert.deepEqual(clear, [usd(4), usd(16)], 'failed stakes left the totals alone');
  });

  void it('lets only the staker decrypt their stakes', async () => {
    const t = await setup();
    for (const w of [t.alice, t.bob]) await t.shield(w, usd(100));
    const id = await t.create();
    await t.stakeOn(t.alice, id, 1, usd(30));
    await t.stakeOn(t.bob, id, 0, usd(20));
    const handles = (await t.markets.read.stakesOf([id, t.addr(t.alice)])) as readonly Hex[];
    assert.equal(
      await t.fhevm.helpers.decryptUint64({ euint64: handles[1]!, contractAddress: t.markets.address, userAddress: t.addr(t.alice) }),
      usd(30),
    );
    for (const h of handles) {
      assert.equal(await t.canDecrypt(h, t.alice), true);
      for (const who of [t.bob, t.owner, t.resolver, t.keeper]) assert.equal(await t.canDecrypt(h, who), false);
      assert.equal(await t.canDecryptPublic(h), false);
    }
    // Still private after the market settles: only totals are revealed.
    await t.resolveAndSettle(id, 0);
    for (const h of handles) assert.equal(await t.canDecryptPublic(h), false);
  });

  void it('keeps the outcome totals unreadable until resolution', async () => {
    const t = await setup();
    for (const w of [t.alice, t.bob]) await t.shield(w, usd(100));
    const id = await t.create();
    await t.stakeOn(t.alice, id, 0, usd(30));
    await t.stakeOn(t.bob, id, 1, usd(20));
    let { totals } = await t.info(id);
    for (const h of totals) {
      assert.equal(await t.canDecryptPublic(h), false);
      for (const who of [t.owner, t.resolver, t.alice, t.bob]) assert.equal(await t.canDecrypt(h, who), false);
    }
    await t.close();
    ({ totals } = await t.info(id));
    for (const h of totals) assert.equal(await t.canDecryptPublic(h), false, 'closing alone reveals nothing');
    await assert.rejects(t.settle(id), /WrongStatus|0x|not|decrypt/i);

    await t.markets.write.resolve([id, 0], { account: t.resolver.account });
    ({ totals } = await t.info(id));
    assert.equal(await t.fhevm.helpers.decryptPublicUint64({ euint64: totals[0]! }), usd(30));
    assert.equal(await t.fhevm.helpers.decryptPublicUint64({ euint64: totals[1]! }), usd(20));

    // Totals that don't match the proof are refused.
    const res = await t.fhevm.client.decryptPublicValuesWithSignatures({ encryptedValues: [...totals] });
    const proof = res.checkSignaturesArgs.decryptionProof as Hex;
    await assert.rejects(t.markets.write.settle([id, [usd(30), usd(1)], proof], { account: t.keeper.account }));
    await assert.rejects(t.markets.write.settle([id, [usd(30)], proof], { account: t.keeper.account }), /WrongAmountCount|0x/);
    await t.markets.write.settle([id, [usd(30), usd(20)], proof], { account: t.keeper.account });
    await assert.rejects(t.markets.write.settle([id, [usd(30), usd(20)], proof], { account: t.keeper.account }), /WrongStatus|0x/);
  });

  void it('stays within Zama limits per transaction (20M HCU, 5M depth) up to the largest market', async () => {
    const t = await setup(100);
    const max = Number(await t.markets.read.MAX_OUTCOMES());
    for (const w of [t.alice, t.bob, t.carol]) await t.shield(w, usd(1_000));
    const report: string[] = [];
    const check = async (label: string, hash: Hex) => {
      const r = await t.fhevm.computeTransactionHCU(hash);
      report.push(`${label} ${r.globalHCU} HCU (depth ${r.maxHCUDepth})`);
      assert.ok(r.globalHCU <= 20_000_000, `${label}: ${r.globalHCU} HCU`);
      assert.ok(r.maxHCUDepth <= 5_000_000, `${label}: depth ${r.maxHCUDepth}`);
    };
    for (const n of [2, max]) {
      const id = await t.create(n);
      await check(`${n} outcomes: first stake`, await t.stakeOn(t.alice, id, 0, usd(10), n));
      await check(`${n} outcomes: second stake`, await t.stakeOn(t.alice, id, 1, usd(10), n));
      await t.stakeOn(t.bob, id, n - 1, usd(5), n);
      const { hash } = await t.resolveAndSettle(id, 0);
      await check(`${n} outcomes: settle`, hash);
      await check(`${n} outcomes: winning claim`, await t.markets.write.claim([id], { account: t.alice.account }));
      await check(`${n} outcomes: losing claim`, await t.markets.write.claim([id], { account: t.bob.account }));
      // Refund path: sums every outcome.
      const r = await t.create(n);
      await t.stakeOn(t.carol, r, 1, usd(3), n);
      await t.resolveAndSettle(r, 0);
      await check(`${n} outcomes: refund claim`, await t.markets.write.claim([r], { account: t.carol.account }));
    }
    await check('fee withdrawal', await t.markets.write.withdrawFees([t.addr(t.owner)]));
    console.log(`      ${report.join('\n      ')}`);
  });
});
