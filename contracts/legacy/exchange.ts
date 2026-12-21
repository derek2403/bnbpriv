import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parseSignature } from 'viem';

import { KEEPER_FEE, MARKET, MAX_U64, modelEquity, modelPayout, px, setup, usd } from './helpers.js';

const LONG = { size: usd(10_000), isLong: true, collateral: usd(1_000) };
const Status = { Resting: 1, Open: 2, Closing: 3, Closed: 4, Cancelled: 5 };

void describe('Balance', () => {
  void it('deposits in public and withdraws an encrypted amount', async () => {
    const t = await setup();
    await t.deposit(t.alice, usd(5_000));
    assert.equal(await t.balance(t.alice), usd(5_000));

    const w = await t.withdraw(t.alice, usd(2_000));
    assert.equal(await t.balance(t.alice), usd(3_000));
    assert.deepEqual(await t.exchange.read.pendingWithdrawals([0n, 10n]), [w.id]);
    await t.exchange.write.finalizeWithdrawal([w.id, w.amount, w.proof], { account: t.keeper.account });
    assert.equal(await t.usdToken.read.balanceOf([t.addr(t.alice)]), usd(2_000));
    assert.deepEqual(await t.exchange.read.pendingWithdrawals([0n, 10n]), []);
    await assert.rejects(t.exchange.write.finalizeWithdrawal([w.id, w.amount, w.proof]), /InvalidWithdrawal/);
  });

  void it('withdraws nothing when asked for more than is free, and refuses a forged amount', async () => {
    const t = await setup();
    await t.deposit(t.alice, usd(100));
    const w = await t.withdraw(t.alice, usd(101));
    assert.equal(w.amount, 0n);
    await assert.rejects(t.exchange.write.finalizeWithdrawal([w.id, usd(101), w.proof]));
    await t.exchange.write.finalizeWithdrawal([w.id, 0n, w.proof]);
    assert.equal(await t.balance(t.alice), usd(100));
  });

  void it('deposits in one transaction with a signed approval', async () => {
    const t = await setup();
    await t.usdToken.write.mint([t.addr(t.alice), usd(50)]);
    const deadline = BigInt(2 ** 40);
    const signature = await t.alice.signTypedData({
      domain: { name: 'Test USD', version: '1', chainId: await t.publicClient.getChainId(), verifyingContract: t.usdToken.address },
      types: { Permit: [
        { name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' },
        { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' },
      ] },
      primaryType: 'Permit',
      message: { owner: t.addr(t.alice), spender: t.exchange.address, value: usd(50), nonce: 0n, deadline },
    });
    const { v, r, s } = parseSignature(signature);
    await t.exchange.write.depositWithPermit([usd(50), deadline, Number(v), r, s], { account: t.alice.account });
    assert.equal(await t.balance(t.alice), usd(50));
  });

  void it('funds the pool only from the owner', async () => {
    const t = await setup();
    await assert.rejects(t.exchange.write.fundPool([1n], { account: t.alice.account }), /OwnableUnauthorizedAccount/);
    await assert.rejects(t.exchange.write.deposit([0n], { account: t.alice.account }), /InvalidAmount/);
  });
});

void describe('Orders', () => {
  async function ready() {
    const t = await setup();
    await t.fundPool(usd(100_000));
    await t.deposit(t.alice, usd(5_000));
    await t.post(40_000);
    return t;
  }

  void it('sets collateral aside when placed and fills a market order at the next price', async () => {
    const t = await ready();
    const id = await t.place(t.alice, LONG);
    assert.equal(await t.balance(t.alice), usd(4_000));
    await assert.rejects(t.exchange.write.requestCheck([id]), /NoNewPrice/, 'no fill at a price known before the order');
    await t.post(41_000);
    const check = await t.runCheck(id);
    assert.equal(check.answer, true);
    await t.post(45_000);
    await check.finalize();
    const p = await t.position(id);
    assert.equal(p.status, Status.Open);
    assert.equal(p.entryPrice, px(41_000), 'fills at the checked price, not a later one');
  });

  void it('keeps a limit order resting until its hidden price is reached', async () => {
    const t = await ready();
    const buy = await t.place(t.alice, { ...LONG, limit: px(39_000) });
    for (const price of [40_000, 39_001]) {
      await t.post(price);
      assert.equal((await t.runCheck(buy)).answer, false);
    }
    await t.post(38_990);
    await (await t.runCheck(buy)).finalize();
    assert.equal((await t.position(buy)).entryPrice, px(38_990));

    await t.deposit(t.bob, usd(1_000));
    const sell = await t.place(t.bob, { ...LONG, isLong: false, limit: px(41_000) });
    await t.post(40_999);
    assert.equal((await t.runCheck(sell)).answer, false);
    await t.post(41_000);
    assert.equal((await t.runCheck(sell)).answer, true);
  });

  void it('cancels a resting order with everything returned', async () => {
    const t = await ready();
    const id = await t.place(t.alice, { ...LONG, limit: px(39_000) });
    await assert.rejects(t.exchange.write.cancelOrder([id, '0x'], { account: t.bob.account }), /NotTrader/);
    await t.post(39_500);
    const no = await t.runCheck(id);
    assert.equal(no.answer, false);
    await assert.rejects(t.exchange.write.cancelOrder([id, '0x'], { account: t.alice.account }), 'an open check needs its proof');
    await t.exchange.write.cancelOrder([id, no.proof], { account: t.alice.account });
    assert.equal((await t.position(id)).status, Status.Cancelled);
    assert.equal(await t.balance(t.alice), usd(5_000));
    assert.equal(await t.publicClient.getBalance({ address: t.exchange.address }), 0n);
  });

  void it('cannot be cancelled once a fill check has said yes', async () => {
    const t = await ready();
    const id = await t.place(t.alice, LONG);
    await t.post(40_100);
    const yes = await t.runCheck(id);
    assert.equal(yes.answer, true);
    // Zama's verifier refuses the proof of a yes presented as a no.
    await assert.rejects(t.exchange.write.cancelOrder([id, yes.proof], { account: t.alice.account }), /KMSInvalidSigner|FillCheckPending/);
    await yes.finalize();
    assert.equal((await t.position(id)).status, Status.Open);

    const late = await t.place(t.alice, { ...LONG, limit: px(30_000) }, 0n).catch(() => null);
    assert.equal(late, null, 'still one position per market');
  });

  void it('can be cancelled after an unanswered check expires', async () => {
    const t = await ready();
    const id = await t.place(t.alice, LONG);
    await t.post(40_100);
    await t.exchange.write.requestCheck([id]);
    await t.testClient.increaseTime({ seconds: 181 });
    await t.testClient.mine({ blocks: 1 });
    await t.exchange.write.cancelOrder([id, '0x'], { account: t.alice.account });
    assert.equal((await t.position(id)).status, Status.Cancelled);
  });

  const rejections: Array<[string, Partial<typeof LONG>]> = [
    ['leverage above the limit', { size: usd(20_001) }],
    ['more collateral than the balance', { collateral: usd(5_001), size: usd(50_000) }],
    ['collateral larger than size', { size: usd(500) }],
    ['collateral below the minimum', { collateral: usd(9), size: usd(100) }],
    ['a size chosen to wrap around', { size: MAX_U64 - usd(1) }],
    ['a collateral chosen to wrap the leverage product', { size: MAX_U64, collateral: MAX_U64 }],
  ];
  for (const [name, change] of rejections) {
    void it(`turns a broken order into size zero without reverting: ${name}`, async () => {
      const t = await ready();
      const id = await t.place(t.alice, { ...LONG, ...change });
      const p = await t.position(id);
      assert.equal(await t.read64(p.size), 0n);
      assert.equal(await t.read64(p.collateral), 0n);
      assert.equal(await t.balance(t.alice), usd(5_000));
      await t.exchange.write.cancelOrder([id, '0x'], { account: t.alice.account });
      await t.open(t.alice, LONG, 40_000);
    });
  }

  void it('returns the collateral when the pool cannot take the order', async () => {
    const t = await setup();
    await t.fundPool(usd(15_000));
    await t.deposit(t.alice, usd(1_000));
    await t.deposit(t.bob, usd(1_000));
    await t.post(40_000);
    const a = await t.open(t.alice, LONG, 40_000);
    const b = await t.open(t.bob, LONG, 40_000);
    assert.equal(await t.read64((await t.position(a)).size), LONG.size);
    assert.equal(await t.read64((await t.position(b)).size), 0n);
    assert.equal(await t.balance(t.bob), usd(1_000));
  });

  void it('allows one order or position per market, refuses stale prices, and checks the keeper fee', async () => {
    const t = await ready();
    const args = await t.encryptOrder(t.alice, LONG);
    await assert.rejects(
      t.exchange.write.placeOrder([0n, ...args], { account: t.alice.account, value: KEEPER_FEE }),
      /WrongKeeperFee/,
    );
    await t.place(t.alice, LONG);
    await assert.rejects(t.place(t.alice, LONG), /AlreadyActive/);
    await t.testClient.increaseTime({ seconds: 301 });
    await t.testClient.mine({ blocks: 1 });
    await assert.rejects(t.place(t.bob, LONG), /StalePrice/);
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
      assert.equal(await t.balance(t.alice), usd(4_000) + expected);
      const seen = await t.fhevm.helpers.decryptUint64({
        euint64: p.payout, contractAddress: t.exchange.address, userAddress: t.addr(t.alice),
      });
      assert.equal(seen, expected);
    });
  }

  void it('keeps orders and positions unreadable to others', async () => {
    const t = await setup();
    await t.fundPool(usd(100_000));
    await t.deposit(t.alice, usd(5_000));
    await t.post(40_000);
    const id = await t.open(t.alice, { ...LONG, lower: px(38_000) }, 40_000);
    const p = await t.position(id);
    for (const euint64 of [p.size, p.collateral, p.limitPrice, p.lowerTrigger, p.upperTrigger, await t.exchange.read.balanceOf([t.addr(t.alice)])]) {
      await assert.rejects(t.fhevm.helpers.decryptUint64({ euint64, contractAddress: t.exchange.address, userAddress: t.addr(t.bob) }));
      await assert.rejects(t.fhevm.helpers.decryptPublicUint64({ euint64 }));
    }
    await assert.rejects(t.fhevm.helpers.decryptPublicBool({ ebool: p.isLong }));
  });
});

void describe('Close check', () => {
  async function opened(order = {}) {
    const t = await setup();
    await t.fundPool(usd(100_000));
    await t.deposit(t.alice, usd(5_000));
    await t.post(40_000);
    const id = await t.open(t.alice, { ...LONG, ...order }, 40_000);
    return { t, id };
  }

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
    assert.equal(p.status, Status.Closed);
    assert.equal(p.closedByCheck, true);
  });

  const triggers = [
    { name: 'long stop-loss', isLong: true, lower: px(39_000), quiet: 39_001, hit: 39_000 },
    { name: 'long take-profit', isLong: true, upper: px(42_000), quiet: 41_999, hit: 42_000 },
    { name: 'short stop-loss', isLong: false, upper: px(41_000), quiet: 40_999, hit: 41_050 },
    { name: 'short take-profit', isLong: false, lower: px(38_000), quiet: 38_001, hit: 37_900 },
  ];
  for (const { name, quiet, hit, ...order } of triggers) {
    void it(`fires the hidden ${name} at the checked price`, async () => {
      const { t, id } = await opened(order);
      await t.post(quiet);
      assert.equal((await t.runCheck(id)).answer, false);
      await t.post(hit);
      const after = await t.runCheck(id);
      assert.equal(after.answer, true);
      await t.post(hit * 1.1);
      await after.finalize();
      assert.equal((await t.position(id)).exitPrice, px(hit));
    });
  }

  void it('rejects a false answer, a proof from another check, a second finalisation and an expired check', async () => {
    const { t, id } = await opened({ lower: px(39_000) });
    const no = await t.runCheck(id);
    await assert.rejects(no.finalize(true), 'a "no" cannot be submitted as a "yes"');
    await t.post(38_900);
    const yes = await t.runCheck(id);
    await assert.rejects(t.exchange.write.finalizeCheck([yes.checkId, false, no.proof]), 'a proof only works for its own check');
    await yes.finalize();
    await assert.rejects(yes.finalize(), /InvalidCheck/);

    const second = await opened({ lower: px(39_000) });
    await second.t.post(38_900);
    const late = await second.t.runCheck(second.id);
    await second.t.testClient.increaseTime({ seconds: 181 });
    await assert.rejects(late.finalize(), /InvalidCheck/);
  });

  void it('ignores a saved yes once a newer check or a trigger change exists', async () => {
    const { t, id } = await opened();
    const triggers = async (lower: bigint) => {
      const { encryptedValues, inputProof } = await t.fhevm.client.encryptValues({
        values: [{ type: 'euint64', value: lower }, { type: 'euint64', value: MAX_U64 }],
        contractAddress: t.exchange.address, userAddress: t.addr(t.alice),
      });
      const h = encryptedValues as unknown as `0x${string}`[];
      return t.exchange.write.updateTriggers([id, h[0]!, h[1]!, inputProof], { account: t.alice.account });
    };
    // The trader makes a check say yes at a good price, then turns the trigger off again.
    await t.post(44_000);
    await triggers(MAX_U64);
    const saved = await t.runCheck(id);
    assert.equal(saved.answer, true);
    await triggers(0n);
    await assert.rejects(saved.finalize(), /InvalidCheck/, 'a trigger change voids it');

    await triggers(MAX_U64);
    const again = await t.runCheck(id);
    await triggers(0n);
    await t.post(40_000);
    await t.runCheck(id);
    await assert.rejects(again.finalize(), /InvalidCheck/, 'a newer check voids it');
    assert.equal((await t.position(id)).status, Status.Open);
  });

  void it('cannot be escaped by asking to close', async () => {
    const { t, id } = await opened();
    await t.post(36_300);
    const check = await t.runCheck(id);
    assert.equal(check.answer, true);
    await t.exchange.write.requestClose([id], { account: t.alice.account });
    await check.finalize();
    assert.equal((await t.position(id)).status, Status.Closed);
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
      const order = { collateral, size: BigInt(Math.round(Number(collateral) * rand(0.5, 24))), isLong: rand(0, 1) > 0.5 };
      const id = await t.open(who, order, price);
      await t.testClient.increaseTime({ seconds: Math.round(rand(1, 250)) });
      if ((await t.position(id)).status === Status.Open) {
        await t.exchange.write.requestClose([id], { account: who.account });
        price = Math.round(price * rand(0.8, 1.25));
        await t.post(price);
        await t.exchange.write.executeClose([id], { account: t.keeper.account });
      }
    }
    const traders = (await t.balance(t.alice)) + (await t.balance(t.bob));
    const held = await t.usdToken.read.balanceOf([t.exchange.address]);
    assert.equal(held, usd(72_000));
    // Everything the exchange holds belongs to the traders or the pool.
    const owed = held - traders;
    let found = false;
    for (let slot = 0n; slot < 24n && !found; slot++) {
      const value = await t.publicClient.getStorageAt({ address: t.exchange.address, slot: `0x${slot.toString(16)}` });
      try { found = (await t.read64(value!)) === owed; } catch { /* not a ciphertext */ }
    }
    assert.ok(found, 'the pool holds exactly the rest');
    assert.equal(await t.publicClient.getBalance({ address: t.exchange.address }), 0n, 'every keeper fee was paid out');
  });
});

void describe('Compute limits', () => {
  void it('keeps every transaction inside the protocol limits', async () => {
    const t = await setup();
    await t.fundPool(usd(100_000));
    await t.post(40_000);
    const measure = async (label: string, hash: `0x${string}`) => {
      const { globalHCU, maxHCUDepth } = await t.fhevm.computeTransactionHCU(hash);
      const { gasUsed } = await t.publicClient.getTransactionReceipt({ hash });
      console.log(`      ${label}: ${globalHCU} HCU, depth ${maxHCUDepth}, gas ${gasUsed}`);
      assert.ok(globalHCU < 20_000_000 && maxHCUDepth < 5_000_000);
    };
    await measure('deposit', await t.deposit(t.alice, usd(5_000)));
    const args = await t.encryptOrder(t.alice, { ...LONG, limit: px(40_100) });
    await measure('placeOrder', await t.exchange.write.placeOrder([0n, ...args], { account: t.alice.account, value: 2n * KEEPER_FEE }));
    const id = await t.exchange.read.positionCount();
    await t.post(40_000);
    await measure('requestCheck (fill)', await t.exchange.write.requestCheck([id]));
    const fill = await t.runCheck(id);
    await measure('finalizeCheck (fill)', await fill.finalize());
    await measure('requestCheck (close)', await t.exchange.write.requestCheck([id]));
    await t.exchange.write.requestClose([id], { account: t.alice.account });
    await t.post(40_100);
    await measure('executeClose', await t.exchange.write.executeClose([id]));
    const enc = await t.fhevm.helpers.encryptUint64({ value: usd(10), contractAddress: t.exchange.address, userAddress: t.addr(t.alice) });
    await measure('requestWithdrawal', await t.exchange.write.requestWithdrawal([enc.externalEuint64, enc.inputProof], { account: t.alice.account }));
  });
});
