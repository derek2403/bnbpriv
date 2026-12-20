import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { MARKET, KEEPER_FEE, MAX_U64, modelEquity, modelPayout, px, setup, usd } from './helpers.js';

const LONG = { size: usd(10_000), isLong: true, collateral: usd(1_000) };

void describe('Margin account', () => {
  void it('deposits and withdraws encrypted amounts', async () => {
    const t = await setup();
    await t.deposit(t.alice, usd(5_000));
    assert.equal(await t.freeMargin(t.alice), usd(5_000));

    const enc = await t.fhevm.helpers.encryptUint64({
      value: usd(2_000), contractAddress: t.exchange.address, userAddress: t.addr(t.alice),
    });
    await t.exchange.write.withdraw([enc.externalEuint64, enc.inputProof], { account: t.alice.account });
    assert.equal(await t.freeMargin(t.alice), usd(3_000));
    assert.equal(await t.read64(await t.token.read.confidentialBalanceOf([t.addr(t.alice)])), usd(2_000));
  });

  void it('sends nothing when asked for more than is free', async () => {
    const t = await setup();
    await t.deposit(t.alice, usd(100));
    const enc = await t.fhevm.helpers.encryptUint64({
      value: usd(101), contractAddress: t.exchange.address, userAddress: t.addr(t.alice),
    });
    await t.exchange.write.withdraw([enc.externalEuint64, enc.inputProof], { account: t.alice.account });
    assert.equal(await t.freeMargin(t.alice), usd(100));
    assert.equal(await t.read64(await t.token.read.confidentialBalanceOf([t.addr(t.alice)])), 0n);
  });

  void it('rejects callbacks from anything but the token, and pool funding from strangers', async () => {
    const t = await setup();
    await t.wrapFor(t.alice, usd(100));
    await assert.rejects(t.transferIn(t.alice, usd(100), '0x01'));
    await assert.rejects(
      t.exchange.write.onConfidentialTransferReceived([t.addr(t.alice), t.addr(t.alice), `0x${'11'.repeat(32)}`, '0x']),
      /OnlyToken/,
    );
  });
});

void describe('Opening', () => {
  void it('fills at the first price posted after the order, whoever executes it and whenever', async () => {
    const t = await setup();
    await t.fundPool(usd(100_000));
    await t.deposit(t.alice, usd(5_000));
    await t.post(40_000);
    const id = await t.submit(t.alice, LONG);
    await assert.rejects(t.exchange.write.executeOrder([id]), /RoundNotPosted/);
    await t.post(41_000);
    await t.post(42_000);
    await t.exchange.write.executeOrder([id], { account: t.bob.account });

    const p = await t.position(id);
    assert.equal(p.entryPrice, px(41_000));
    assert.equal(await t.read64(p.size), LONG.size);
    assert.equal(await t.freeMargin(t.alice), usd(4_000));
  });

  const rejections: Array<[string, Partial<typeof LONG>]> = [
    ['leverage above the limit', { size: usd(20_001) }],
    ['more collateral than free margin', { collateral: usd(5_001), size: usd(50_000) }],
    ['collateral larger than size', { size: usd(500) }],
    ['collateral below the minimum', { collateral: usd(9), size: usd(100) }],
    ['size above the pool', { collateral: usd(5_000), size: usd(100_001) }],
    ['a size chosen to wrap around', { size: MAX_U64 - usd(1), collateral: usd(1_000) }],
    ['a collateral chosen to wrap the leverage product', { size: MAX_U64, collateral: MAX_U64 }],
  ];
  for (const [name, change] of rejections) {
    void it(`opens as zero instead of reverting: ${name}`, async () => {
      const t = await setup();
      await t.fundPool(usd(100_000));
      await t.deposit(t.alice, usd(5_000));
      await t.post(40_000);
      const id = await t.open(t.alice, { ...LONG, ...change }, 40_000);
      const p = await t.position(id);
      assert.equal(p.status, 2);
      assert.equal(await t.read64(p.size), 0n);
      assert.equal(await t.read64(p.collateral), 0n);
      assert.equal(await t.freeMargin(t.alice), usd(5_000));

      // the slot can be cleared and used again, and nothing was lost
      await t.exchange.write.requestClose([id], { account: t.alice.account });
      await t.post(50_000);
      await t.exchange.write.executeClose([id]);
      assert.equal(await t.freeMargin(t.alice), usd(5_000));
      const again = await t.open(t.alice, LONG, 40_000);
      assert.equal(await t.read64((await t.position(again)).size), LONG.size);
    });
  }

  void it('handles a trader who never deposited', async () => {
    const t = await setup();
    await t.fundPool(usd(100_000));
    await t.post(40_000);
    const id = await t.open(t.bob, LONG, 40_000);
    assert.equal(await t.read64((await t.position(id)).size), 0n);
  });

  void it('counts open positions against the pool', async () => {
    const t = await setup();
    await t.fundPool(usd(15_000));
    await t.deposit(t.alice, usd(1_000));
    await t.deposit(t.bob, usd(1_000));
    await t.post(40_000);
    const a = await t.open(t.alice, LONG, 40_000);
    const b = await t.open(t.bob, LONG, 40_000);
    assert.equal(await t.read64((await t.position(a)).size), LONG.size);
    assert.equal(await t.read64((await t.position(b)).size), 0n);
  });

  void it('allows one position per market, refuses stale prices, and checks the keeper fee', async () => {
    const t = await setup();
    await t.deposit(t.alice, usd(5_000));
    await t.post(40_000);
    const args = await t.encryptOrder(t.alice, LONG);
    await assert.rejects(
      t.exchange.write.submitOrder([0n, ...args], { account: t.alice.account, value: KEEPER_FEE }),
      /WrongKeeperFee/,
    );
    await t.submit(t.alice, LONG);
    await assert.rejects(t.submit(t.alice, LONG), /AlreadyActive/);
    await t.testClient.increaseTime({ seconds: 301 });
    await t.testClient.mine({ blocks: 1 });
    await assert.rejects(t.submit(t.bob, LONG), /StalePrice/);
  });

  void it('cancels only while the price is unknown, with a full refund', async () => {
    const t = await setup();
    await t.post(40_000);
    const id = await t.submit(t.alice, LONG);
    await assert.rejects(t.exchange.write.cancelOrder([id], { account: t.bob.account }), /NotTrader/);
    await t.exchange.write.cancelOrder([id], { account: t.alice.account });
    const client = await t.viem.getPublicClient();
    assert.equal(await client.getBalance({ address: t.exchange.address }), 0n);

    const second = await t.submit(t.alice, LONG);
    await t.post(39_000);
    await assert.rejects(t.exchange.write.cancelOrder([second], { account: t.alice.account }), /PriceAlreadyPosted/);
  });
});

void describe('Closing', () => {
  const cases = [
    { name: 'long wins', isLong: true, exit: 44_000 },
    { name: 'long loses', isLong: true, exit: 38_500 },
    { name: 'short wins', isLong: false, exit: 37_000 },
    { name: 'short loses', isLong: false, exit: 41_000 },
    { name: 'long loses more than its collateral', isLong: true, exit: 20_000 },
    { name: 'profit is capped at the size', isLong: true, exit: 100_000 },
  ];
  for (const c of cases) {
    void it(`settles exactly like the plaintext model: ${c.name}`, async () => {
      const t = await setup();
      await t.fundPool(usd(100_000));
      await t.deposit(t.alice, usd(5_000));
      await t.post(40_000);
      const order = { ...LONG, isLong: c.isLong };
      const id = await t.open(t.alice, order, 40_000);
      await t.testClient.increaseTime({ seconds: 7200 });
      await t.exchange.write.requestClose([id], { account: t.alice.account });
      await t.post(c.exit);
      await t.exchange.write.executeClose([id], { account: t.keeper.account });

      const p = await t.position(id);
      const expected = modelPayout(order, px(40_000), px(c.exit), p.closedAt - p.openedAt);
      assert.equal(await t.read64(p.payout), expected);
      assert.equal(await t.freeMargin(t.alice), usd(4_000) + expected);
      assert.ok(expected <= order.collateral + order.size);

      // the trader can decrypt the payout through the real permission path
      const seen = await t.fhevm.helpers.decryptUint64({
        euint64: p.payout, contractAddress: t.exchange.address, userAddress: t.addr(t.alice),
      });
      assert.equal(seen, expected);
    });
  }

  void it('keeps positions unreadable to others', async () => {
    const t = await setup();
    await t.fundPool(usd(100_000));
    await t.deposit(t.alice, usd(5_000));
    await t.post(40_000);
    const id = await t.open(t.alice, LONG, 40_000);
    const p = await t.position(id);
    for (const euint64 of [p.size, p.collateral, p.lowerTrigger, p.upperTrigger]) {
      await assert.rejects(
        t.fhevm.helpers.decryptUint64({ euint64, contractAddress: t.exchange.address, userAddress: t.addr(t.bob) }),
      );
      await assert.rejects(t.fhevm.helpers.decryptPublicUint64({ euint64 }));
    }
    await assert.rejects(t.fhevm.helpers.decryptPublicBool({ ebool: p.isLong }));
  });
});

void describe('One-bit check', () => {
  async function opened(order = {}) {
    const t = await setup();
    await t.fundPool(usd(100_000));
    await t.deposit(t.alice, usd(5_000));
    await t.post(40_000);
    const id = await t.open(t.alice, { ...LONG, ...order }, 40_000);
    return { t, id };
  }

  void it('says no to a healthy position and leaves it open', async () => {
    const { t, id } = await opened();
    const check = await t.runCheck(id);
    assert.equal(check.answer, false);
    await check.finalize();
    assert.equal((await t.position(id)).status, 2);
  });

  void it('liquidates exactly where the plaintext model does', async () => {
    const { t, id } = await opened();
    const openedAt = (await t.position(id)).openedAt;
    for (const price of [38_000, 36_600, 36_440, 36_420, 36_350]) {
      await t.post(price);
      const round = await t.feed.read.latest([0n]);
      const check = await t.runCheck(id);
      const m = modelEquity(LONG, px(40_000), px(price), round[1].timestamp - openedAt, MARKET.maintenanceRate);
      assert.equal(check.answer, m.credit < m.debit, `at ${price}`);
      await check.finalize();
      if (check.answer) break;
    }
    const p = await t.position(id);
    assert.equal(p.status, 4);
    assert.equal(p.closedByCheck, true);
    assert.ok((await t.read64(p.payout)) > 0n, 'what is left after the loss goes back to the trader');
  });

  const triggers = [
    { name: 'long stop-loss', isLong: true, lower: px(39_000), quiet: 39_001, hit: 39_000 },
    { name: 'long take-profit', isLong: true, upper: px(42_000), quiet: 41_999, hit: 42_000 },
    { name: 'short stop-loss', isLong: false, upper: px(41_000), quiet: 40_999, hit: 41_050 },
    { name: 'short take-profit', isLong: false, lower: px(38_000), quiet: 38_001, hit: 37_900 },
  ];
  for (const { name, quiet, hit, ...order } of triggers) {
    void it(`fires the hidden ${name}`, async () => {
      const { t, id } = await opened(order);
      await t.post(quiet);
      const before = await t.runCheck(id);
      assert.equal(before.answer, false);
      await before.finalize();
      await t.post(hit);
      const after = await t.runCheck(id);
      assert.equal(after.answer, true);
      await t.post(hit * 1.1); // the price moves on before the answer lands
      await after.finalize();
      assert.equal((await t.position(id)).exitPrice, px(hit));
    });
  }

  void it('uses updated triggers', async () => {
    const { t, id } = await opened({ lower: px(39_000) });
    const { encryptedValues, inputProof } = await t.fhevm.client.encryptValues({
      values: [{ type: 'euint64', value: px(35_000) }, { type: 'euint64', value: MAX_U64 }],
      contractAddress: t.exchange.address,
      userAddress: t.addr(t.alice),
    });
    const h = encryptedValues as unknown as `0x${string}`[];
    await t.exchange.write.updateTriggers([id, h[0]!, h[1]!, inputProof], { account: t.alice.account });
    await t.post(38_900);
    assert.equal((await t.runCheck(id)).answer, false);
  });

  void it('rejects a false answer, a reused proof, a second finalisation and an expired check', async () => {
    const { t, id } = await opened({ lower: px(39_000) });
    const no = await t.runCheck(id);
    await assert.rejects(no.finalize(true), 'a "no" cannot be submitted as a "yes"');

    await t.post(38_900);
    const yes = await t.runCheck(id);
    await t.post(40_000);
    const other = await t.runCheck(id);
    await assert.rejects(
      t.exchange.write.finalizeCheck([other.checkId, true, yes.proof]),
      'a proof only works for its own check',
    );
    await yes.finalize();
    await assert.rejects(yes.finalize(), /InvalidCheck/);

    const second = await opened({ lower: px(39_000) });
    await second.t.post(38_900);
    const late = await second.t.runCheck(second.id);
    await second.t.testClient.increaseTime({ seconds: 601 });
    await assert.rejects(late.finalize(), /InvalidCheck/);
  });

  void it('cannot be escaped by asking to close', async () => {
    const { t, id } = await opened();
    await t.post(36_300);
    const check = await t.runCheck(id);
    assert.equal(check.answer, true);
    await t.exchange.write.requestClose([id], { account: t.alice.account });
    await check.finalize();
    assert.equal((await t.position(id)).status, 4);
  });
});

void describe('Accounting', () => {
  void it('never creates or loses money across many random trades', async () => {
    const t = await setup();
    await t.fundPool(usd(60_000));
    await t.deposit(t.alice, usd(6_000));
    await t.deposit(t.bob, usd(6_000));
    let seed = 7;
    const rand = (a: number, b: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return a + (seed / 2147483648) * (b - a);
    };
    let price = 40_000;
    await t.post(price);
    for (let i = 0; i < 12; i++) {
      const who = i % 2 ? t.alice : t.bob;
      const collateral = usd(rand(5, 2_500));
      const order = {
        collateral,
        size: BigInt(Math.round(Number(collateral) * rand(0.5, 24))),
        isLong: rand(0, 1) > 0.5,
      };
      const id = await t.open(who, order, price);
      await t.testClient.increaseTime({ seconds: Math.round(rand(1, 250)) });
      await t.exchange.write.requestClose([id], { account: who.account });
      price = Math.round(price * rand(0.8, 1.25));
      await t.post(price);
      await t.exchange.write.executeClose([id], { account: t.keeper.account });
    }
    // The exchange's whole token balance is owed to someone: the traders or the pool.
    const held = await t.read64(await t.token.read.confidentialBalanceOf([t.exchange.address]));
    assert.equal(held, usd(72_000));
    const client = await t.viem.getPublicClient();
    const slot = async (n: bigint) => t.read64((await client.getStorageAt({ address: t.exchange.address, slot: `0x${n.toString(16)}` }))!);
    // find _pool by value instead of hardcoding the layout
    const owed = held - (await t.freeMargin(t.alice)) - (await t.freeMargin(t.bob));
    let found = false;
    for (let s = 0n; s < 24n && !found; s++) {
      try { found = (await slot(s)) === owed; } catch { /* not a ciphertext handle */ }
    }
    assert.ok(found, 'the pool holds exactly the rest');
    assert.equal(await client.getBalance({ address: t.exchange.address }), 0n, 'every keeper fee was paid out');
  });
});

void describe('Compute limits', () => {
  void it('keeps every transaction inside the protocol limits', async () => {
    const t = await setup();
    await t.fundPool(usd(100_000));
    await t.deposit(t.alice, usd(5_000));
    await t.post(40_000);
    const measure = async (label: string, hash: `0x${string}`) => {
      const { globalHCU, maxHCUDepth } = await t.fhevm.computeTransactionHCU(hash);
      const client = await t.viem.getPublicClient();
      const { gasUsed } = await client.getTransactionReceipt({ hash });
      console.log(`      ${label}: ${globalHCU} HCU, depth ${maxHCUDepth}, gas ${gasUsed}`);
      assert.ok(globalHCU < 20_000_000 && maxHCUDepth < 5_000_000);
    };
    await measure('deposit', await t.deposit(t.alice, usd(10)));
    const args = await t.encryptOrder(t.alice, LONG);
    await measure('submitOrder', await t.exchange.write.submitOrder([0n, ...args], { account: t.alice.account, value: 2n * KEEPER_FEE }));
    const id = await t.exchange.read.positionCount();
    await t.post(40_000);
    await measure('executeOrder', await t.exchange.write.executeOrder([id]));
    await measure('requestCheck', await t.exchange.write.requestCheck([id]));
    await t.exchange.write.requestClose([id], { account: t.alice.account });
    await t.post(40_100);
    await measure('executeClose', await t.exchange.write.executeClose([id]));
  });
});
