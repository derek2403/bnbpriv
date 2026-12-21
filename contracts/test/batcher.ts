import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import { getAddress, maxUint256, parseUnits, type Abi, type Hex } from 'viem';

const require = createRequire(import.meta.url);
const artifact = (path: string) => JSON.parse(readFileSync(require.resolve(path), 'utf8')) as { abi: Abi; bytecode: Hex | string };
const NOISE = 1n << 20n; // about 1 USDC of noise per batch
const usd = (n: number) => parseUnits(String(n), 6);
const nvda = (n: number) => parseUnits(String(n), 18);

async function setup() {
  const { viem, fhevm } = await network.create();
  const publicClient = await viem.getPublicClient();
  const testClient = await viem.getTestClient();
  const [owner, alice, bob, keeper] = await viem.getWalletClients();
  const deployRaw = async (path: string, args: unknown[] = []) => {
    const a = artifact(path);
    const bytecode = (a.bytecode.startsWith('0x') ? a.bytecode : `0x${a.bytecode}`) as Hex;
    const hash = await owner.deployContract({ abi: a.abi, bytecode, args });
    const { contractAddress } = await publicClient.waitForTransactionReceipt({ hash });
    return { address: contractAddress!, abi: a.abi };
  };

  // PancakeSwap V2 is a fork of Uniswap V2 with the same interface.
  const weth = await deployRaw('@uniswap/v2-periphery/build/WETH9.json');
  const factory = await deployRaw('@uniswap/v2-core/build/UniswapV2Factory.json', [owner.account.address]);
  const router = await deployRaw('@uniswap/v2-periphery/build/UniswapV2Router02.json', [factory.address, weth.address]);

  const usdc = await viem.deployContract('TestAsset', ['Test USD Coin', 'USDC', 6]);
  const stock = await viem.deployContract('TestAsset', ['Test NVIDIA (not a real share)', 'tNVDA', 18]);
  const cUsdc = await viem.deployContract('ConfidentialAsset', [usdc.address, 'Confidential USDC', 'cUSDC']);
  const cStock = await viem.deployContract('ConfidentialAsset', [stock.address, 'Confidential tNVDA', 'ctNVDA']);

  // Pool at 140 USDC per tNVDA, deep enough for small test swaps.
  await usdc.write.mint([owner.account.address, usd(1_400_000)]);
  await stock.write.mint([owner.account.address, nvda(10_000)]);
  await usdc.write.approve([router.address, maxUint256]);
  await stock.write.approve([router.address, maxUint256]);
  await owner.writeContract({
    address: router.address, abi: router.abi, functionName: 'addLiquidity',
    args: [usdc.address, stock.address, usd(1_400_000), nvda(10_000), 0n, 0n, owner.account.address, maxUint256],
  });

  const feed = await viem.deployContract('PriceFeed');
  await feed.write.post([[0n], [140n * 10n ** 8n]]);
  const oracle = await viem.deployContract('SnapOracle', [feed.address, 300n]);
  await oracle.write.setSource([usdc.address, true, 0]);
  await oracle.write.setSource([stock.address, false, 0]);

  const batcher = await viem.deployContract('PancakeSwapBatcher', [
    cUsdc.address, cStock.address, router.address, oracle.address, 100, NOISE, keeper.account.address,
  ]);
  await usdc.write.mint([owner.account.address, usd(20)]);
  await usdc.write.approve([batcher.address, maxUint256]);
  await batcher.write.addReserve([usd(20)]);

  type Wallet = typeof alice;
  const addr = (w: Wallet) => getAddress(w.account.address);

  async function shield(who: Wallet, amount: bigint) {
    await usdc.write.mint([addr(who), amount]);
    await usdc.write.approve([cUsdc.address, amount], { account: who.account });
    await cUsdc.write.wrap([addr(who), amount], { account: who.account });
  }

  async function join(who: Wallet, amount: bigint) {
    const enc = await fhevm.helpers.encryptUint64({ value: amount, contractAddress: cUsdc.address, userAddress: addr(who) });
    await cUsdc.write.confidentialTransferAndCall([batcher.address, enc.externalEuint64, enc.inputProof, '0x'], { account: who.account });
  }

  /** What the keeper does: dispatch, decrypt the batch total, run the swap. Returns the public total. */
  async function runBatch() {
    const batchId = await batcher.read.currentBatchId();
    await batcher.write.dispatchBatch({ account: keeper.account });
    const requestId = await batcher.read.unwrapRequestId([batchId]);
    const handle = await cUsdc.read.unwrapAmount([requestId]);
    const { clearValue, checkSignaturesArgs } = await fhevm.helpers.decryptPublicUint64WithSignatures({ euint64: handle });
    await batcher.write.dispatchBatchCallback([batchId, clearValue, checkSignaturesArgs.decryptionProof], { account: keeper.account });
    return { batchId, total: clearValue };
  }

  const read64 = async (handle: Hex) => (BigInt(handle) === 0n ? 0n : await fhevm.cleartextDb.readUint64({ euint64: handle }));
  const balance = async (token: { read: { confidentialBalanceOf: (a: [Hex]) => Promise<Hex> } }, who: Wallet) =>
    read64(await token.read.confidentialBalanceOf([addr(who)]));

  return { fhevm, viem, testClient, owner, alice, bob, keeper, usdc, stock, cUsdc, cStock, feed, oracle, batcher, router, shield, join, runBatch, read64, balance, addr };
}

void describe('PancakeSwapBatcher', () => {
  void it('swaps two users through one PancakeSwap trade and pays each their share', async () => {
    const t = await setup();
    await t.shield(t.alice, usd(1_400));
    await t.shield(t.bob, usd(700));
    await t.join(t.alice, usd(1_400));
    await t.join(t.bob, usd(700));

    const { batchId, total } = await t.runBatch();
    assert.equal(await t.batcher.read.batchState([batchId]), 2, 'finalized');
    // The public total is the users' sum plus noise below the bound, never exactly the sum by construction.
    const sum = usd(2_100);
    assert.ok(total >= sum && total < sum + NOISE, `total ${total}`);

    await t.batcher.write.claim([batchId, t.addr(t.alice)]);
    await t.batcher.write.claim([batchId, t.addr(t.bob)]);
    const a = await t.balance(t.cStock, t.alice);
    const b = await t.balance(t.cStock, t.bob);
    console.log(`      total ${total}, alice ${a}, bob ${b}`);
    // About 10 and 5 tNVDA (wrapped to 6 decimals), less the pool fee and price impact.
    assert.ok(a > 9_800_000n && a < 10_000_000n, `alice ${a}`);
    assert.ok(b > 4_900_000n && b < 5_000_000n, `bob ${b}`);
    // Each output is proportional to the deposit, within rounding.
    assert.ok(a - 2n * b <= 2n && 2n * b - a <= 2n);
    assert.equal(await t.balance(t.cUsdc, t.alice), 0n);
  });

  void it('lets only the keeper dispatch and finish batches', async () => {
    const t = await setup();
    await t.shield(t.alice, usd(100));
    await t.join(t.alice, usd(100));
    await assert.rejects(t.batcher.write.dispatchBatch({ account: t.alice.account }), /Unauthorized|0x82b42900/);
    await assert.rejects(t.batcher.write.dispatchBatch({ account: t.bob.account }), /Unauthorized|0x82b42900/);
    await t.batcher.write.dispatchBatch({ account: t.keeper.account });
    await assert.rejects(t.batcher.write.dispatchBatchCallback([1n, 0n, '0x'], { account: t.alice.account }), /Unauthorized|0x82b42900/);
  });

  void it('refuses to dispatch an empty batch or without enough reserve for the noise', async () => {
    const t = await setup();
    await assert.rejects(t.batcher.write.dispatchBatch({ account: t.keeper.account }), /EmptyBatch/);
    const bare = await t.viem.deployContract('PancakeSwapBatcher', [
      t.cUsdc.address, t.cStock.address, t.router.address, t.oracle.address, 100, NOISE, t.keeper.account.address,
    ]);
    await t.shield(t.alice, usd(10));
    const enc = await t.fhevm.helpers.encryptUint64({ value: usd(10), contractAddress: t.cUsdc.address, userAddress: t.addr(t.alice) });
    await t.cUsdc.write.confidentialTransferAndCall([bare.address, enc.externalEuint64, enc.inputProof, '0x'], { account: t.alice.account });
    await assert.rejects(bare.write.dispatchBatch({ account: t.keeper.account }), /ReserveTooLow/);
  });

  void it('cancels instead of locking funds when the pool disagrees with the oracle, and returns deposits', async () => {
    const t = await setup();
    await t.shield(t.alice, usd(1_400));
    await t.join(t.alice, usd(1_400));
    // The oracle now says tNVDA is worth half: the pool would give far fewer tokens than the minimum.
    await t.feed.write.post([[0n], [70n * 10n ** 8n]]);
    const { batchId } = await t.runBatch();
    assert.equal(await t.batcher.read.batchState([batchId]), 3, 'cancelled');
    await t.batcher.write.quitFor([batchId, t.addr(t.alice)], { account: t.bob.account });
    assert.equal(await t.balance(t.cUsdc, t.alice), usd(1_400), 'the whole deposit is back');
    assert.equal(await t.balance(t.cStock, t.alice), 0n);
  });

  void it('cancels when the oracle price is stale', async () => {
    const t = await setup();
    await t.shield(t.alice, usd(140));
    await t.join(t.alice, usd(140));
    await t.testClient.increaseTime({ seconds: 301 });
    await t.testClient.mine({ blocks: 1 });
    const { batchId } = await t.runBatch();
    assert.equal(await t.batcher.read.batchState([batchId]), 3);
  });

  void it('hides a lone user only within the noise bound, and gives no account access to the noise', async () => {
    const t = await setup();
    await t.shield(t.alice, usd(500));
    await t.join(t.alice, usd(500));
    const { batchId, total } = await t.runBatch();
    const noise = total - usd(500);
    assert.ok(noise >= 0n && noise < NOISE, `noise ${noise}`);
    const noiseDeposit = await t.batcher.read.deposits([batchId, t.batcher.address]);
    for (const who of [t.alice, t.keeper, t.owner]) {
      await assert.rejects(
        t.fhevm.helpers.decryptUint64({ euint64: noiseDeposit, contractAddress: t.batcher.address, userAddress: t.addr(who) }),
        `${t.addr(who)} must not read the noise`,
      );
    }
  });
});
