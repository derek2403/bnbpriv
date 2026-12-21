import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import { getAddress, maxUint256, parseEther, type Hex } from 'viem';

const ONE = 1n << 20n;
const MAX_U64 = (1n << 64n) - 1n;
const KEEPER_FEE = parseEther('0.0005');
const FAR = 2n ** 47n; // operator approval that does not expire in tests
const usd = (n: number) => BigInt(Math.round(n * 1e6));
const px = (n: number) => BigInt(Math.round(n * 1e8));

/** BTC, PriceFeed market 0. */
const MARKET = {
  symbol: 'BTC',
  listed: true,
  openingPaused: false,
  maxLeverage: 20,
  maintenanceRate: ONE / 100n,
  tradingFeeRate: ONE / 2000n,
  borrowRatePerSecond: (1n << 64n) / 10_000n / 3600n,
  maxOpenInterest: usd(500_000),
} as const;

const Status = { Resting: 1, Open: 2, Closing: 3, Closed: 4, Cancelled: 5 };

type OrderInput = {
  size: bigint;
  isLong: boolean;
  margin: bigint;
  /** Omitted: a market order. */
  limit?: bigint;
  lower?: bigint;
  upper?: bigint;
};

const LONG: OrderInput = { size: usd(10_000), isLong: true, margin: usd(1_000) };

async function setup() {
  const { viem, fhevm } = await network.create();
  const testClient = await viem.getTestClient();
  const publicClient = await viem.getPublicClient();
  const [owner, alice, bob, keeper, stranger] = await viem.getWalletClients();
  type Wallet = typeof alice;
  const addr = (w: Wallet) => getAddress(w.account.address);

  const usdc = await viem.deployContract('TestAsset', ['Test USD Coin', 'USDC', 6]);
  const cUsdc = await viem.deployContract('ConfidentialAsset', [usdc.address, 'Confidential USDC', 'cUSDC']);
  const feed = await viem.deployContract('PriceFeed');
  const perps = await viem.deployContract('SnapPerps', [cUsdc.address, feed.address, addr(keeper), KEEPER_FEE]);
  await perps.write.listMarket([0n, MARKET]);

  /** Wraps fresh test dollars into `who`'s confidential balance and makes the perps an operator. */
  async function fund(who: Wallet, amount: bigint) {
    await usdc.write.mint([addr(who), amount]);
    await usdc.write.approve([cUsdc.address, maxUint256], { account: who.account });
    await cUsdc.write.wrap([addr(who), amount], { account: who.account });
    await cUsdc.write.setOperator([perps.address, Number(FAR)], { account: who.account });
  }

  async function fundPool(amount: bigint) {
    await fund(owner, amount);
    const enc = await fhevm.helpers.encryptUint64({ value: amount, contractAddress: perps.address, userAddress: addr(owner) });
    return perps.write.fundPool([enc.externalEuint64, enc.inputProof]);
  }

  async function withdrawPool(amount: bigint, who: Wallet = owner) {
    const enc = await fhevm.helpers.encryptUint64({ value: amount, contractAddress: perps.address, userAddress: addr(who) });
    return perps.write.withdrawPool([enc.externalEuint64, enc.inputProof], { account: who.account });
  }

  const post = (price: number, marketId = 0n) => feed.write.post([[marketId], [px(price)]]);

  async function encryptOrder(who: Wallet, o: OrderInput) {
    const { encryptedValues, inputProof } = await fhevm.client.encryptValues({
      values: [
        { type: 'euint64', value: o.size },
        { type: 'ebool', value: o.isLong },
        { type: 'euint64', value: o.margin },
        { type: 'euint64', value: o.limit ?? (o.isLong ? MAX_U64 : 0n) },
        { type: 'euint64', value: o.lower ?? 0n },
        { type: 'euint64', value: o.upper ?? MAX_U64 },
      ],
      contractAddress: perps.address,
      userAddress: addr(who),
    });
    const h = encryptedValues as unknown as Hex[];
    return [h[0]!, h[1]!, h[2]!, h[3]!, h[4]!, h[5]!, inputProof as Hex] as const;
  }

  async function place(who: Wallet, o: OrderInput, marketId = 0n) {
    const args = await encryptOrder(who, o);
    await perps.write.placeOrder([marketId, ...args], { account: who.account, value: 2n * KEEPER_FEE });
    return perps.read.positionCount();
  }

  /** Runs a check the way the keeper does. `finalize` submits the answer the network signed. */
  async function runCheck(id: bigint) {
    await perps.write.requestCheck([id], { account: keeper.account });
    const checkId = await perps.read.checkCount();
    const [, , , , , answerHandle] = await perps.read.checks([checkId]);
    const { clearValue, checkSignaturesArgs } = await fhevm.helpers.decryptPublicBoolWithSignatures({ ebool: answerHandle });
    const proof = checkSignaturesArgs.decryptionProof as Hex;
    const finalize = (answer = clearValue) => perps.write.finalizeCheck([checkId, answer, proof], { account: keeper.account });
    return { checkId, answer: clearValue, finalize, proof };
  }

  /** Places a market order and fills it at `price`. */
  async function open(who: Wallet, o: OrderInput, price: number, marketId = 0n) {
    const id = await place(who, o, marketId);
    await post(price, marketId);
    const check = await runCheck(id);
    if (check.answer) await check.finalize();
    return id;
  }

  async function updateTriggers(who: Wallet, id: bigint, lower: bigint, upper: bigint, answerProof: Hex = '0x') {
    const { encryptedValues, inputProof } = await fhevm.client.encryptValues({
      values: [{ type: 'euint64', value: lower }, { type: 'euint64', value: upper }],
      contractAddress: perps.address,
      userAddress: addr(who),
    });
    const h = encryptedValues as unknown as Hex[];
    return perps.write.updateTriggers([id, h[0]!, h[1]!, inputProof as Hex, answerProof], { account: who.account });
  }

  const read64 = async (handle: Hex) => (BigInt(handle) === 0n ? 0n : await fhevm.cleartextDb.readUint64({ euint64: handle }));
  /** Confidential cUSDC held by an address. */
  const wallet = async (who: Wallet | Hex) =>
    read64(await cUsdc.read.confidentialBalanceOf([typeof who === 'string' ? who : addr(who)]));
  const position = (id: bigint) => perps.read.getPosition([id]);
  const later = async (seconds: number) => {
    await testClient.increaseTime({ seconds });
    await testClient.mine({ blocks: 1 });
  };

  return {
    fhevm, viem, testClient, publicClient, owner, alice, bob, keeper, stranger, usdc, cUsdc, feed, perps,
    addr, fund, fundPool, withdrawPool, post, encryptOrder, place, open, runCheck, updateTriggers, read64, wallet, position, later,
  };
}

const clamp = (r: bigint) => (r > ONE ? ONE : r);

/** Plaintext copy of the contract's settlement maths, in exact integers. */
function modelEquity(o: { size: bigint; isLong: boolean; margin: bigint }, entry: bigint, exit: bigint, elapsed: bigint, extraRate = 0n) {
  const up = exit >= entry;
  const move = clamp(((up ? exit - entry : entry - exit) << 20n) / entry);
  const cost = clamp(2n * MARKET.tradingFeeRate + ((MARKET.borrowRatePerSecond * elapsed) >> 44n) + extraRate);
  const win = up === o.isLong;
  const change = o.size * move;
  return { credit: (o.margin << 20n) + (win ? change : 0n), debit: o.size * cost + (win ? 0n : change) };
}

function modelPayout(...args: Parameters<typeof modelEquity>) {
  const { credit, debit } = modelEquity(...args);
  return credit > debit ? (credit - debit) >> 20n : 0n;
}

async function ready() {
  const t = await setup();
  await t.fundPool(usd(100_000));
  await t.fund(t.alice, usd(5_000));
  await t.post(40_000);
  return t;
}

void describe('SnapPerps margin', () => {
  void it('pulls the margin confidentially with the operator transfer', async () => {
    const t = await ready();
    const hash = await t.perps.write.placeOrder([0n, ...(await t.encryptOrder(t.alice, LONG))], {
      account: t.alice.account, value: 2n * KEEPER_FEE,
    });
    assert.equal(await t.wallet(t.alice), usd(4_000));
    assert.equal(await t.wallet(t.perps.address), usd(101_000));

    // The only record of the move is the token's encrypted transfer: no amount in clear, none publicly decryptable.
    const receipt = await t.publicClient.getTransactionReceipt({ hash });
    const transfers = await t.publicClient.getContractEvents({
      address: t.cUsdc.address, abi: t.cUsdc.abi, eventName: 'ConfidentialTransfer', blockHash: receipt.blockHash,
    });
    assert.equal(transfers.length, 1);
    assert.equal(getAddress(transfers[0]!.args.from!), t.addr(t.alice));
    assert.equal(getAddress(transfers[0]!.args.to!), getAddress(t.perps.address));
    await assert.rejects(t.fhevm.helpers.decryptPublicUint64({ euint64: transfers[0]!.args.amount as Hex }));
    const [, , margin] = await t.perps.read.positionHandles([1n]);
    const seen = await t.fhevm.helpers.decryptUint64({ euint64: margin, contractAddress: t.perps.address, userAddress: t.addr(t.alice) });
    assert.equal(seen, usd(1_000));
  });

  void it('needs the trader to have made the perps an operator', async () => {
    const t = await ready();
    await t.cUsdc.write.setOperator([t.perps.address, 0], { account: t.alice.account });
    await assert.rejects(t.place(t.alice, LONG), /ERC7984UnauthorizedSpender/);
  });

  void it('funds the pool only from the owner, in confidential tokens', async () => {
    const t = await setup();
    await t.fundPool(usd(1_000));
    assert.equal(await t.wallet(t.perps.address), usd(1_000));
    assert.equal(await t.wallet(t.owner), 0n);
    await t.fund(t.alice, usd(10));
    const enc = await t.fhevm.helpers.encryptUint64({ value: usd(10), contractAddress: t.perps.address, userAddress: t.addr(t.alice) });
    await assert.rejects(t.perps.write.fundPool([enc.externalEuint64, enc.inputProof], { account: t.alice.account }), /OwnableUnauthorizedAccount/);
  });

  void it('lets only the owner take out the free part of the pool, so open positions are still paid in full', async () => {
    const t = await ready();
    const id = await t.open(t.alice, LONG, 40_000); // reserves 10,000 of the 100,000 pool
    await assert.rejects(t.withdrawPool(usd(1), t.alice), /OwnableUnauthorizedAccount/);

    await t.withdrawPool(usd(90_001));
    assert.equal(await t.wallet(t.owner), 0n, 'more than is free sends nothing');
    assert.equal(await t.wallet(t.perps.address), usd(101_000));
    await t.withdrawPool(usd(90_000));
    assert.equal(await t.wallet(t.owner), usd(90_000));
    await t.withdrawPool(usd(1));
    assert.equal(await t.wallet(t.owner), usd(90_000), 'nothing is free any more');

    // The pool is down to exactly the open size, and the biggest possible win is still paid.
    await t.perps.write.requestClose([id], { account: t.alice.account });
    await t.post(400_000);
    await t.perps.write.executeClose([id, '0x']);
    const p = await t.position(id);
    const payout = await t.read64(p.payout);
    assert.equal(payout, modelPayout(LONG, px(40_000), px(400_000), p.closedAt - p.openedAt));
    assert.equal(await t.wallet(t.alice), usd(4_000) + payout);

    // With nothing open, the rest is free.
    const rest = usd(11_000) - payout;
    await t.withdrawPool(rest + 1n);
    assert.equal(await t.wallet(t.owner), usd(90_000));
    await t.withdrawPool(rest);
    assert.equal(await t.wallet(t.owner), usd(90_000) + rest);
    assert.equal(await t.wallet(t.perps.address), 0n);
  });

});

void describe('SnapPerps orders', () => {
  void it('fills a market order at the first price after it, not a later one', async () => {
    const t = await ready();
    const id = await t.place(t.alice, LONG);
    await assert.rejects(t.perps.write.requestCheck([id], { account: t.keeper.account }), /NoNewPrice/, 'no fill at a price known before the order');
    await t.post(41_000);
    const check = await t.runCheck(id);
    assert.equal(check.answer, true);
    await t.post(45_000);
    await check.finalize();
    const p = await t.position(id);
    assert.equal(p.status, Status.Open);
    assert.equal(p.entryPrice, px(41_000));
    assert.equal(await t.wallet(t.alice), usd(4_000), 'the refund on a fill the pool takes is zero');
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

    await t.fund(t.bob, usd(1_000));
    const sell = await t.place(t.bob, { ...LONG, isLong: false, limit: px(41_000) });
    await t.post(40_999);
    assert.equal((await t.runCheck(sell)).answer, false);
    await t.post(41_000);
    assert.equal((await t.runCheck(sell)).answer, true);
  });

  void it('cancels a resting order with the margin and keeper fees returned', async () => {
    const t = await ready();
    const id = await t.place(t.alice, { ...LONG, limit: px(39_000) });
    await assert.rejects(t.perps.write.cancelOrder([id, '0x'], { account: t.bob.account }), /NotTrader/);
    await t.post(39_500);
    const no = await t.runCheck(id);
    assert.equal(no.answer, false);
    await assert.rejects(t.perps.write.cancelOrder([id, '0x'], { account: t.alice.account }), 'an open check needs its proof');
    await t.perps.write.cancelOrder([id, no.proof], { account: t.alice.account });
    assert.equal((await t.position(id)).status, Status.Cancelled);
    assert.equal(await t.wallet(t.alice), usd(5_000));
    assert.equal(await t.publicClient.getBalance({ address: t.perps.address }), 0n);
    assert.equal(await t.perps.read.activePositionOf([t.addr(t.alice), 0n]), 0n);
  });

  void it('cannot be cancelled once a fill check has said yes', async () => {
    const t = await ready();
    const id = await t.place(t.alice, LONG);
    await t.post(40_100);
    const yes = await t.runCheck(id);
    assert.equal(yes.answer, true);
    // Zama's verifier refuses the proof of a yes presented as a no.
    await assert.rejects(t.perps.write.cancelOrder([id, yes.proof], { account: t.alice.account }), /KMSInvalidSigner|CheckPending/);
    await yes.finalize();
    assert.equal((await t.position(id)).status, Status.Open);
    await assert.rejects(t.place(t.alice, { ...LONG, limit: px(30_000) }), /AlreadyActive/, 'still one position per market');
  });

  void it('can be cancelled after an unanswered check expires', async () => {
    const t = await ready();
    const id = await t.place(t.alice, LONG);
    await t.post(40_100);
    await t.perps.write.requestCheck([id], { account: t.keeper.account });
    await t.later(181);
    await t.perps.write.cancelOrder([id, '0x'], { account: t.alice.account });
    assert.equal((await t.position(id)).status, Status.Cancelled);
  });

  void it('cannot be held by a keeper that keeps checking and never finalizes: the trader finalizes', async () => {
    const t = await ready();
    const id = await t.place(t.alice, LONG);
    for (let i = 1; i <= 4; i++) {
      await t.post(40_000 + 10 * i);
      await t.perps.write.requestCheck([id], { account: t.keeper.account });
    }
    await t.post(40_050);
    const yes = await t.runCheck(id);
    assert.equal(yes.answer, true);
    await assert.rejects(t.perps.write.cancelOrder([id, '0x'], { account: t.alice.account }), /EmptyDecryptionProof|CheckPending/);
    await assert.rejects(t.perps.write.cancelOrder([id, yes.proof], { account: t.alice.account }), /KMSInvalidSigner|CheckPending/);

    await t.perps.write.finalizeCheck([yes.checkId, true, yes.proof], { account: t.alice.account });
    const p = await t.position(id);
    assert.equal(p.status, Status.Open);
    assert.equal(p.entryPrice, px(40_050), 'filled at the checked price');
    assert.equal(await t.publicClient.getBalance({ address: t.perps.address }), KEEPER_FEE, 'the fill fee went to the trader');
    await assert.rejects(yes.finalize(), /InvalidCheck/);

    // And out again without the keeper.
    await t.perps.write.requestClose([id], { account: t.alice.account });
    await t.post(40_050);
    await t.perps.write.executeClose([id, '0x'], { account: t.alice.account });
    assert.equal((await t.position(id)).status, Status.Closed);
    assert.equal(await t.publicClient.getBalance({ address: t.perps.address }), 0n);
  });

  const rejections: Array<[string, Partial<OrderInput>]> = [
    ['leverage above the limit', { size: usd(20_001) }],
    ['more margin than the wallet holds', { margin: usd(5_001), size: usd(50_000) }],
    ['margin larger than size', { size: usd(500) }],
    ['margin below the minimum', { margin: usd(9), size: usd(100) }],
    ['a size chosen to wrap around', { size: MAX_U64 - usd(1) }],
    ['a margin chosen to wrap the leverage product', { size: MAX_U64, margin: MAX_U64 }],
  ];
  for (const [name, change] of rejections) {
    void it(`turns a broken order into size zero, pulling nothing, without reverting: ${name}`, async () => {
      const t = await ready();
      const id = await t.place(t.alice, { ...LONG, ...change });
      const p = await t.position(id);
      assert.equal(await t.read64(p.size), 0n);
      assert.equal(await t.read64(p.margin), 0n);
      assert.equal(await t.wallet(t.alice), usd(5_000));
      await t.perps.write.cancelOrder([id, '0x'], { account: t.alice.account });
      assert.equal(await t.wallet(t.alice), usd(5_000));
      await t.open(t.alice, LONG, 40_000);
      assert.equal(await t.wallet(t.alice), usd(4_000));
    });
  }

  void it('sends the margin back when the pool cannot take the order', async () => {
    const t = await setup();
    await t.fundPool(usd(15_000));
    await t.fund(t.alice, usd(1_000));
    await t.fund(t.bob, usd(1_000));
    await t.post(40_000);
    const a = await t.open(t.alice, LONG, 40_000);
    const b = await t.open(t.bob, LONG, 40_000);
    assert.equal(await t.read64((await t.position(a)).size), LONG.size);
    assert.equal(await t.read64((await t.position(b)).size), 0n);
    assert.equal(await t.read64((await t.position(b)).margin), 0n);
    assert.equal(await t.wallet(t.bob), usd(1_000));
    assert.equal(await t.wallet(t.alice), 0n);
  });

  void it('allows one order or position per market, refuses stale prices, and checks the keeper fee', async () => {
    const t = await ready();
    const args = await t.encryptOrder(t.alice, LONG);
    await assert.rejects(t.perps.write.placeOrder([0n, ...args], { account: t.alice.account, value: KEEPER_FEE }), /WrongKeeperFee/);
    await t.place(t.alice, LONG);
    await assert.rejects(t.place(t.alice, LONG), /AlreadyActive/);
    await t.fund(t.bob, usd(1_000));
    await t.later(301);
    await assert.rejects(t.place(t.bob, LONG), /StalePrice/);
  });

  void it('trades other PriceFeed markets under their own ids', async () => {
    const t = await ready();
    const NVDA = { ...MARKET, symbol: 'NVDA', maxLeverage: 5, maintenanceRate: ONE / 50n };
    await assert.rejects(t.perps.write.listMarket([0n, MARKET]), /InvalidMarket/, 'listed once');
    await assert.rejects(t.perps.write.listMarket([3n, NVDA], { account: t.alice.account }), /OwnableUnauthorizedAccount/);
    await t.perps.write.listMarket([3n, NVDA]);
    assert.deepEqual(await t.perps.read.marketIds(), [0n, 3n]);
    await t.post(180, 3n);
    await assert.rejects(t.place(t.alice, { size: usd(600), isLong: false, margin: usd(100) }, 2n), /UnknownMarket/);
    const id = await t.open(t.alice, { size: usd(500), isLong: false, margin: usd(100) }, 180, 3n);
    const p = await t.position(id);
    assert.equal(p.marketId, 3);
    assert.equal(p.entryPrice, px(180));
    assert.equal(await t.read64(p.size), usd(500));
    await t.perps.write.setOpeningPaused([3n, true]);
    await t.fund(t.bob, usd(100));
    await assert.rejects(t.place(t.bob, { size: usd(100), isLong: true, margin: usd(100) }, 3n), /OpeningIsPaused/);
  });

  void it('lists an owner\'s positions and gives the keeper the active ones', async () => {
    const t = await ready();
    const a = await t.open(t.alice, LONG, 40_000);
    await t.fund(t.bob, usd(1_000));
    const b = await t.place(t.bob, { ...LONG, limit: px(1_000) });
    assert.deepEqual(await t.perps.read.positionsOf([t.addr(t.alice)]), [a]);
    assert.deepEqual(await t.perps.read.positionsOf([t.addr(t.bob)]), [b]);
    assert.deepEqual(await t.perps.read.activePositions([0n, 10n]), [a, b]);
    assert.equal(await t.perps.read.activePositionCount(), 2n);
    const h = await t.perps.read.positionHandles([a]);
    const p = await t.position(a);
    assert.deepEqual(h, [p.size, p.isLong, p.margin, p.limitPrice, p.lowerTrigger, p.upperTrigger, p.payout]);
    await t.perps.write.requestClose([a], { account: t.alice.account });
    await t.post(40_000);
    await t.perps.write.executeClose([a, '0x']);
    assert.deepEqual(await t.perps.read.activePositions([0n, 10n]), [b]);
  });
});

void describe('SnapPerps closing', () => {
  const cases = [
    { name: 'long wins', isLong: true, exit: 44_000 },
    { name: 'long loses', isLong: true, exit: 38_500 },
    { name: 'short wins', isLong: false, exit: 37_000 },
    { name: 'short loses', isLong: false, exit: 41_000 },
    { name: 'long loses more than its margin', isLong: true, exit: 20_000 },
    { name: 'profit is capped at the size', isLong: true, exit: 100_000 },
  ];
  for (const c of cases) {
    void it(`pays exactly the plaintext model, confidentially: ${c.name}`, async () => {
      const t = await ready();
      const order = { ...LONG, isLong: c.isLong };
      const id = await t.open(t.alice, order, 40_000);
      await t.testClient.increaseTime({ seconds: 7200 });
      await t.perps.write.requestClose([id], { account: t.alice.account });
      await t.post(c.exit);
      await t.perps.write.executeClose([id, '0x'], { account: t.stranger.account });

      const p = await t.position(id);
      const expected = modelPayout(order, px(40_000), px(c.exit), p.closedAt - p.openedAt);
      assert.equal(await t.read64(p.payout), expected);
      assert.ok(expected <= order.margin + order.size);
      assert.equal(await t.wallet(t.alice), usd(4_000) + expected);
      const seen = await t.fhevm.helpers.decryptUint64({ euint64: p.payout, contractAddress: t.perps.address, userAddress: t.addr(t.alice) });
      assert.equal(seen, expected);
    });
  }

  void it('caps profit at the size, so a pool equal to the open size can always pay', async () => {
    const t = await setup();
    await t.fundPool(LONG.size);
    await t.fund(t.alice, LONG.margin);
    await t.post(40_000);
    const id = await t.open(t.alice, LONG, 40_000);
    assert.equal(await t.read64((await t.position(id)).size), LONG.size, 'the pool exactly covers it');
    await t.perps.write.requestClose([id], { account: t.alice.account });
    await t.post(400_000); // ten times the entry: uncapped profit would be 90x the size
    await t.perps.write.executeClose([id, '0x']);
    const p = await t.position(id);
    const payout = await t.read64(p.payout);
    assert.equal(payout, modelPayout(LONG, px(40_000), px(400_000), p.closedAt - p.openedAt));
    assert.ok(payout <= LONG.margin + LONG.size);
    assert.ok(payout > LONG.size, 'a full 100% profit, less fees');
    assert.equal(await t.wallet(t.alice), payout);
    assert.equal(await t.wallet(t.perps.address), LONG.size + LONG.margin - payout, 'the pool keeps the rest');
  });

  void it('keeps orders and positions unreadable to others', async () => {
    const t = await ready();
    const id = await t.open(t.alice, { ...LONG, lower: px(38_000) }, 40_000);
    const p = await t.position(id);
    for (const euint64 of [p.size, p.margin, p.limitPrice, p.lowerTrigger, p.upperTrigger]) {
      for (const who of [t.bob, t.keeper, t.owner]) {
        await assert.rejects(t.fhevm.helpers.decryptUint64({ euint64, contractAddress: t.perps.address, userAddress: t.addr(who) }));
      }
      await assert.rejects(t.fhevm.helpers.decryptPublicUint64({ euint64 }));
    }
    await assert.rejects(t.fhevm.helpers.decryptPublicBool({ ebool: p.isLong }));
  });
});

void describe('SnapPerps one-bit checks', () => {
  async function opened(order: Partial<OrderInput> = {}) {
    const t = await ready();
    const id = await t.open(t.alice, { ...LONG, ...order }, 40_000);
    return { t, id };
  }

  void it('lets only the keeper request checks, and only the keeper or the trader finalize them', async () => {
    const { t, id } = await opened();
    await t.post(40_100);
    await assert.rejects(t.perps.write.requestCheck([id], { account: t.alice.account }), /NotKeeper/);
    const check = await t.runCheck(id);
    for (const who of [t.bob, t.stranger, t.owner]) {
      await assert.rejects(t.perps.write.finalizeCheck([check.checkId, check.answer, check.proof], { account: who.account }), /NotKeeperOrTrader/);
    }
    await check.finalize();
    await assert.rejects(t.perps.write.setKeeper([t.addr(t.alice)], { account: t.alice.account }), /OwnableUnauthorizedAccount/);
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
    void it(`closes on the hidden ${name} through a one-bit check, at the checked price`, async () => {
      const { t, id } = await opened(order);
      await t.post(quiet);
      assert.equal((await t.runCheck(id)).answer, false);
      await t.post(hit);
      const after = await t.runCheck(id);
      assert.equal(after.answer, true);
      await t.post(hit * 1.1);
      await after.finalize();
      const p = await t.position(id);
      assert.equal(p.status, Status.Closed);
      assert.equal(p.closedByCheck, true);
      assert.equal(p.exitPrice, px(hit));
      const expected = modelPayout({ ...LONG, ...order }, px(40_000), px(hit), p.closedAt - p.openedAt);
      assert.equal(await t.wallet(t.alice), usd(4_000) + expected, 'paid confidentially to the wallet');
    });
  }

  void it('rejects a false answer, a proof from another check, a second finalization and an expired check', async () => {
    const { t, id } = await opened({ lower: px(39_000) });
    const no = await t.runCheck(id);
    await assert.rejects(no.finalize(true), 'a "no" cannot be submitted as a "yes"');
    await t.post(38_900);
    const yes = await t.runCheck(id);
    await assert.rejects(t.perps.write.finalizeCheck([yes.checkId, false, no.proof], { account: t.keeper.account }), 'a proof only works for its own check');
    await yes.finalize();
    await assert.rejects(yes.finalize(), /InvalidCheck/);

    const second = await opened({ lower: px(39_000) });
    await second.t.post(38_900);
    const late = await second.t.runCheck(second.id);
    await second.t.later(181);
    await assert.rejects(late.finalize(), /InvalidCheck/);
  });

  void it('counts only the latest check of a position', async () => {
    const { t, id } = await opened({ lower: px(39_000) });
    await t.post(38_900);
    const old = await t.runCheck(id);
    assert.equal(old.answer, true, 'the stop-loss was hit');
    await t.post(39_500);
    const fresh = await t.runCheck(id);
    assert.equal(fresh.answer, false, 'the price recovered');
    await assert.rejects(old.finalize(), /InvalidCheck/, 'a saved yes cannot be cashed in after a newer check');
    await fresh.finalize();
    assert.equal((await t.position(id)).status, Status.Open);
  });

  void it('applies new triggers only from the next price, and never to a price already known', async () => {
    const { t, id } = await opened();
    await t.post(41_000);
    // The trader sets "close at any price" hoping to close at 41,000, a price already posted.
    await t.updateTriggers(t.alice, id, MAX_U64, MAX_U64);
    assert.equal((await t.runCheck(id)).answer, false, 'only the liquidation test counts at 41,000');
    await t.post(40_500);
    const check = await t.runCheck(id);
    assert.equal(check.answer, true);
    await check.finalize();
    assert.equal((await t.position(id)).exitPrice, px(40_500));
  });

  void it('refuses a trigger change while a check says yes, and needs proof of a no', async () => {
    const { t, id } = await opened({ lower: px(39_000) });
    await t.post(38_900);
    const yes = await t.runCheck(id);
    assert.equal(yes.answer, true);
    await assert.rejects(t.updateTriggers(t.alice, id, 0n, MAX_U64), /EmptyDecryptionProof|CheckPending/, 'a fired stop-loss cannot be taken back');
    await assert.rejects(t.updateTriggers(t.alice, id, 0n, MAX_U64, yes.proof), /KMSInvalidSigner|CheckPending/);
    await yes.finalize();
    assert.equal((await t.position(id)).status, Status.Closed);

    const other = await opened({ lower: px(39_000) });
    await other.t.post(39_500);
    const no = await other.t.runCheck(other.id);
    assert.equal(no.answer, false);
    await other.t.updateTriggers(other.t.alice, other.id, px(39_400), MAX_U64, no.proof);
    await assert.rejects(no.finalize(), /InvalidCheck/, 'the proven no is closed');
    await other.t.post(39_300);
    await (await other.t.runCheck(other.id)).finalize();
    assert.equal((await other.t.position(other.id)).exitPrice, px(39_300), 'the new stop-loss fires');
  });

  void it('cannot be escaped by asking to close', async () => {
    const { t, id } = await opened();
    await t.post(36_300);
    const check = await t.runCheck(id);
    assert.equal(check.answer, true);
    await t.perps.write.requestClose([id], { account: t.alice.account });
    await check.finalize();
    const p = await t.position(id);
    assert.equal(p.status, Status.Closed);
    assert.equal(p.exitPrice, px(36_300));
  });

  void it('cannot be escaped by asking to close and settling at a better price posted before the finalize', async () => {
    const { t, id } = await opened({ lower: px(39_000) });
    await t.post(38_000);
    const yes = await t.runCheck(id);
    assert.equal(yes.answer, true, 'the hidden stop-loss fired');
    await t.perps.write.requestClose([id], { account: t.alice.account });
    await assert.rejects(t.perps.write.requestCheck([id], { account: t.keeper.account }), /WrongStatus/);
    await t.post(40_500); // better for the long, posted before the keeper finalizes
    await assert.rejects(t.perps.write.executeClose([id, '0x'], { account: t.alice.account }), /EmptyDecryptionProof|CheckPending/);
    await assert.rejects(t.perps.write.executeClose([id, yes.proof], { account: t.alice.account }), /KMSInvalidSigner|CheckPending/);
    await yes.finalize();
    const p = await t.position(id);
    assert.equal(p.status, Status.Closed);
    assert.equal(p.closedByCheck, true);
    assert.equal(p.exitPrice, px(38_000), 'settled at the checked price, not the later one');
    await assert.rejects(t.perps.write.executeClose([id, '0x']), /WrongStatus/);
  });

  void it('settles a requested close once the open check is proven no, or has expired', async () => {
    const { t, id } = await opened({ lower: px(39_000) });
    await t.post(39_500);
    const no = await t.runCheck(id);
    assert.equal(no.answer, false);
    await t.perps.write.requestClose([id], { account: t.alice.account });
    await t.post(40_500);
    await t.perps.write.executeClose([id, no.proof], { account: t.stranger.account });
    const p = await t.position(id);
    assert.equal(p.status, Status.Closed);
    assert.equal(p.closedByCheck, false);
    assert.equal(p.exitPrice, px(40_500));
    await assert.rejects(no.finalize(), /InvalidCheck/, 'the proven no is closed');

    // A keeper that never finalizes holds the close only until its check expires.
    const other = await opened({ lower: px(39_000) });
    await other.t.post(38_000);
    await other.t.perps.write.requestCheck([other.id], { account: other.t.keeper.account });
    await other.t.perps.write.requestClose([other.id], { account: other.t.alice.account });
    await other.t.post(40_500);
    await assert.rejects(other.t.perps.write.executeClose([other.id, '0x']), /EmptyDecryptionProof|CheckPending/);
    await other.t.later(181);
    await other.t.perps.write.executeClose([other.id, '0x']);
    assert.equal((await other.t.position(other.id)).exitPrice, px(40_500));
  });
});

void describe('SnapPerps accounting', () => {
  void it('never creates or loses money across many random trades', async () => {
    const t = await setup();
    await t.fundPool(usd(60_000));
    await t.fund(t.alice, usd(6_000));
    await t.fund(t.bob, usd(6_000));
    let seed = 7;
    const rand = (a: number, b: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return a + (seed / 2147483648) * (b - a);
    };
    let price = 40_000;
    await t.post(price);
    for (let i = 0; i < 12; i++) {
      const who = i % 2 ? t.alice : t.bob;
      const margin = usd(rand(5, 2_500));
      const order = { margin, size: BigInt(Math.round(Number(margin) * rand(0.5, 24))), isLong: rand(0, 1) > 0.5 };
      const id = await t.open(who, order, price);
      await t.later(Math.round(rand(1, 250)));
      if ((await t.position(id)).status === Status.Open) {
        await t.perps.write.requestClose([id], { account: who.account });
        price = Math.round(price * rand(0.8, 1.25));
        await t.post(price);
        await t.perps.write.executeClose([id, '0x'], { account: t.keeper.account });
      }
    }
    const traders = (await t.wallet(t.alice)) + (await t.wallet(t.bob));
    const held = await t.wallet(t.perps.address);
    assert.equal(traders + held, usd(72_000), 'every token is with a trader or the perps');
    // Everything closed: what the perps holds is exactly its encrypted pool.
    let found = false;
    for (let slot = 0n; slot < 24n && !found; slot++) {
      const value = await t.publicClient.getStorageAt({ address: t.perps.address, slot: `0x${slot.toString(16)}` });
      try { found = (await t.read64(value!)) === held; } catch { /* not a ciphertext */ }
    }
    assert.ok(found, 'the pool holds exactly the rest');
    assert.equal(await t.publicClient.getBalance({ address: t.perps.address }), 0n, 'every keeper fee was paid out');
  });
});

void describe('SnapPerps compute limits', () => {
  void it('keeps open, check and close inside Zama limits (20M HCU, 5M depth)', async () => {
    const t = await setup();
    const measure = async (label: string, hash: Hex) => {
      const { globalHCU, maxHCUDepth } = await t.fhevm.computeTransactionHCU(hash);
      const { gasUsed } = await t.publicClient.getTransactionReceipt({ hash });
      console.log(`      ${label}: ${globalHCU} HCU, depth ${maxHCUDepth}, gas ${gasUsed}`);
      assert.ok(globalHCU <= 20_000_000, `${label}: ${globalHCU} HCU`);
      assert.ok(maxHCUDepth <= 5_000_000, `${label}: depth ${maxHCUDepth}`);
    };
    await measure('fundPool', await t.fundPool(usd(100_000)));
    await t.fund(t.alice, usd(5_000));
    await t.post(40_000);
    const args = await t.encryptOrder(t.alice, { ...LONG, limit: px(40_100), lower: px(39_000) });
    await measure('placeOrder (open)', await t.perps.write.placeOrder([0n, ...args], { account: t.alice.account, value: 2n * KEEPER_FEE }));
    const id = await t.perps.read.positionCount();
    await t.post(40_000);
    await measure('requestCheck (fill)', await t.perps.write.requestCheck([id], { account: t.keeper.account }));
    const fill = await t.runCheck(id);
    await measure('finalizeCheck (fill)', await fill.finalize());
    await t.post(40_050);
    await measure('requestCheck (close)', await t.perps.write.requestCheck([id], { account: t.keeper.account }));
    await t.post(38_000);
    const stop = await t.runCheck(id);
    assert.equal(stop.answer, true);
    await measure('finalizeCheck (close)', await stop.finalize());

    const again = await t.place(t.alice, LONG);
    await t.post(40_000);
    await (await t.runCheck(again)).finalize();
    await t.perps.write.requestClose([again], { account: t.alice.account });
    await t.post(40_100);
    await measure('executeClose', await t.perps.write.executeClose([again, '0x']));

    const resting = await t.place(t.alice, { ...LONG, limit: px(1_000) });
    await measure('cancelOrder', await t.perps.write.cancelOrder([resting, '0x'], { account: t.alice.account }));
    await measure('withdrawPool', await t.withdrawPool(usd(1_000)));
  });
});
