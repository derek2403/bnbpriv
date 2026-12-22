import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import {
  concat,
  createWalletClient,
  custom,
  encodeFunctionData,
  getAddress,
  maxUint256,
  parseEther,
  parseUnits,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';

const usd = (n: number) => parseUnits(String(n), 6);
const price = (n: number) => BigInt(Math.round(n * 1e8)); // PriceFeed prices have 8 decimals
const MARKET = 7n;
const MAX_PRICE_AGE = 300n;
const MIN_CHECK_GAP = 30n;
const BUCKET = 2n;

async function setup() {
  const connection = await network.create();
  const { viem, fhevm, provider } = connection;
  const publicClient = await viem.getPublicClient();
  const testClient = await viem.getTestClient();
  const wallets = await viem.getWalletClients();
  const [owner, keeper, main, payer, stranger] = wallets;
  type Wallet = (typeof wallets)[number];
  const addr = (w: Wallet | PrivateKeyAccount) => getAddress('account' in w ? w.account.address : w.address);

  const usdc = await viem.deployContract('TestAsset', ['Test USD Coin', 'USDC', 6]);
  const cUsdc = await viem.deployContract('ConfidentialAsset', [usdc.address, 'Confidential USDC', 'cUSDC']);
  const relay = await viem.deployContract('SnapRelay', [cUsdc.address, BUCKET, addr(keeper)]);
  const feed = await viem.deployContract('PriceFeed');
  await feed.write.post([[MARKET], [price(100)]]);
  const rules = await viem.deployContract('SnapRules', [feed.address, MAX_PRICE_AGE, MIN_CHECK_GAP, addr(keeper)]);
  const impl = await viem.deployContract('SnapSubAccount', [rules.address]);

  /** A fresh sub-wallet key with no BNB, delegated to SnapSubAccount by the keeper, who pays (type 4). */
  const newSubWallet = async ({ fund = false } = {}) => {
    const account = privateKeyToAccount(generatePrivateKey());
    const authorization = await keeper.signAuthorization({ account, contractAddress: impl.address });
    await keeper.sendTransaction({ authorizationList: [authorization], to: addr(keeper) });
    const client = createWalletClient({ account, chain: publicClient.chain, transport: custom(provider) });
    if (fund) await owner.sendTransaction({ to: account.address, value: parseEther('1') });
    const contract = await viem.getContractAt('SnapSubAccount', account.address);
    return { account, client, address: getAddress(account.address), contract };
  };
  type Sub = Awaited<ReturnType<typeof newSubWallet>>;

  /** A call sent by the sub-wallet's own key to itself. */
  const selfCall = (sub: Sub, functionName: 'execute' | 'setRuleAction' | 'createRule' | 'cancelNonce', args: readonly unknown[]) =>
    sub.client.writeContract({ address: sub.address, abi: impl.abi, functionName, args } as never);

  const shield = async (to: Address, amount: bigint) => {
    await usdc.write.mint([addr(payer), amount]);
    await usdc.write.approve([cUsdc.address, maxUint256], { account: payer.account });
    await cUsdc.write.wrap([to, amount], { account: payer.account });
  };
  const read64 = async (h: Hex) => (BigInt(h) === 0n ? 0n : await fhevm.cleartextDb.readUint64({ euint64: h }));
  const balance = async (who: Address) => read64(await cUsdc.read.confidentialBalanceOf([who]));

  /** The encrypted (amount, lock) a client makes for a relay deposit from `from` to `recipient`. */
  const encryptDeposit = async (from: Address, amount: bigint, secret: bigint, recipient: Address) => {
    const lock = secret ^ (await relay.read.bindingOf([recipient]));
    const { encryptedValues, inputProof } = await fhevm.client.encryptValues({
      values: [{ type: 'euint64', value: amount }, { type: 'euint64', value: lock }],
      contractAddress: relay.address,
      userAddress: from,
    });
    const [a, l] = encryptedValues as unknown as [Hex, Hex];
    return { encryptedAmount: a, encryptedLock: l, inputProof: inputProof as Hex };
  };

  const sweepTypes = {
    Sweep: [
      { name: 'relay', type: 'address' },
      { name: 'submitter', type: 'address' },
      { name: 'wrap', type: 'bool' },
      { name: 'amount', type: 'uint256' },
      { name: 'encryptedAmount', type: 'bytes32' },
      { name: 'encryptedLock', type: 'bytes32' },
      { name: 'maxFee', type: 'uint256' },
      { name: 'nonce', type: 'uint256' },
      { name: 'deadline', type: 'uint256' },
    ],
  } as const;
  let nextNonce = 1n;
  /**
   * The order a receive address signs: sweep `deposit` (confidential units) to the main account under `secret`.
   * With `wrap`, `deposit` is also the public amount wrapped (USDC's rate is 1).
   */
  const signSweep = async (
    sub: Sub,
    deposit: bigint,
    secret: bigint,
    { wrap = true, maxFee = usd(1), submitter = addr(keeper) as Address, deadline = maxUint256, nonce = nextNonce++, signer = sub.account }:
      { wrap?: boolean; maxFee?: bigint; submitter?: Address; deadline?: bigint; nonce?: bigint; signer?: PrivateKeyAccount } = {},
  ) => {
    const enc = await encryptDeposit(sub.address, deposit, secret, addr(main));
    const order = {
      relay: relay.address, submitter, wrap, amount: wrap ? deposit : 0n,
      encryptedAmount: enc.encryptedAmount, encryptedLock: enc.encryptedLock, maxFee, nonce, deadline,
    };
    const signature = await signer.signTypedData({
      domain: { name: 'SnapSubAccount', version: '1', chainId: await publicClient.getChainId(), verifyingContract: sub.address },
      types: sweepTypes, primaryType: 'Sweep', message: order,
    });
    return { order, inputProof: enc.inputProof, signature };
  };
  type Signed = Awaited<ReturnType<typeof signSweep>>;
  const sweep = (sub: Sub, s: Signed, fee: bigint, from: Wallet = keeper) =>
    sub.contract.write.sweepToRelay([s.order, fee, s.inputProof, s.signature], { account: from.account });

  const batchTypes = {
    Batch: [
      { name: 'calls', type: 'Call[]' },
      { name: 'submitter', type: 'address' },
      { name: 'feeToken', type: 'address' },
      { name: 'maxFee', type: 'uint256' },
      { name: 'nonce', type: 'uint256' },
      { name: 'deadline', type: 'uint256' },
    ],
    Call: [
      { name: 'target', type: 'address' },
      { name: 'value', type: 'uint256' },
      { name: 'data', type: 'bytes' },
    ],
  } as const;
  type BatchCall = { target: Address; value: bigint; data: Hex };
  /** A batch the sub-wallet's key signs for a sponsor (the keeper by default) to send, fee in USDC up to `maxFee`. */
  const signBatch = async (
    sub: Sub,
    calls: BatchCall[],
    { feeToken = usdc.address as Address, maxFee = usd(1), submitter = addr(keeper) as Address, deadline = maxUint256, nonce = nextNonce++, signer = sub.account, chainId, verifyingContract = sub.address }:
      { feeToken?: Address; maxFee?: bigint; submitter?: Address; deadline?: bigint; nonce?: bigint; signer?: PrivateKeyAccount; chainId?: number; verifyingContract?: Address } = {},
  ) => {
    const batch = { calls, submitter, feeToken, maxFee, nonce, deadline };
    const signature = await signer.signTypedData({
      domain: { name: 'SnapSubAccount', version: '1', chainId: chainId ?? (await publicClient.getChainId()), verifyingContract },
      types: batchTypes, primaryType: 'Batch', message: batch,
    });
    return { batch, signature };
  };
  type SignedBatch = Awaited<ReturnType<typeof signBatch>>;
  const runBatch = (sub: Sub, s: SignedBatch, fee: bigint, from: Wallet = keeper) =>
    sub.contract.write.executeSigned([s.batch, fee, s.signature], { account: from.account });
  const transferCall = (to: Address, amount: bigint): BatchCall =>
    ({ target: usdc.address, value: 0n, data: encodeFunctionData({ abi: usdc.abi, functionName: 'transfer', args: [to, amount] }) });

  /** A cover deposit of zero from the keeper, to fill a relay bucket. */
  const coverDeposit = async () => {
    await cUsdc.write.setOperator([relay.address, 2 ** 47], { account: keeper.account });
    const enc = await encryptDeposit(addr(keeper), 0n, 999n, addr(keeper));
    await relay.write.deposit([enc.encryptedAmount, enc.encryptedLock, enc.inputProof], { account: keeper.account });
  };

  // ---------------------------------------------------------------- rules helpers

  /** The encrypted (threshold, below) a sub-wallet makes for SnapRules. */
  const encryptRule = async (sub: Sub, threshold: bigint, below: boolean) => {
    const { encryptedValues, inputProof } = await fhevm.client.encryptValues({
      values: [{ type: 'euint64', value: threshold }, { type: 'ebool', value: below }],
      contractAddress: rules.address,
      userAddress: sub.address,
    });
    const [t, b] = encryptedValues as unknown as [Hex, Hex];
    return { t, b, inputProof: inputProof as Hex };
  };
  /** The action a test rule registers: send `proceeds` USDC to main. */
  const sendToMain = (proceeds: bigint) => encodeFunctionData({ abi: usdc.abi, functionName: 'transfer', args: [addr(main), proceeds] });
  /** The sub-wallet creates a rule and registers its action in one step: when it fires, send `proceeds` USDC to main. */
  const createRule = async (sub: Sub, threshold: bigint, below: boolean, proceeds = usd(50)) => {
    const { t, b, inputProof } = await encryptRule(sub, threshold, below);
    const hash = await selfCall(sub, 'createRule', [MARKET, t, b, inputProof, usdc.address, sendToMain(proceeds)]);
    const created = await publicClient.getContractEvents({ address: rules.address, abi: rules.abi, eventName: 'RuleCreated', blockHash: (await publicClient.getTransactionReceipt({ hash })).blockHash });
    const ruleId = created.find((e) => e.args.subAccount === sub.address)!.args.ruleId!;
    return { ruleId, hash };
  };
  const lastCheck = async () =>
    (await publicClient.getContractEvents({ address: rules.address, abi: rules.abi, eventName: 'CheckRequested' })).at(-1)!.args;
  /** Waits out the least time between two checks of a rule, then asks for one (as the keeper by default). */
  const requestCheck = async (ruleId: bigint, from: Wallet = keeper) => {
    await testClient.increaseTime({ seconds: Number(MIN_CHECK_GAP) });
    return rules.write.requestCheck([ruleId], { account: from.account });
  };
  /** What the keeper does: request a check, decrypt the one public bit, submit it. Returns the answer. */
  const check = async (ruleId: bigint) => {
    const hash = await requestCheck(ruleId);
    const ev = await lastCheck();
    const answer = await fhevm.helpers.decryptPublicBoolWithSignatures({ ebool: ev.fire as Hex });
    return { checkId: ev.checkId!, fired: answer.clearValue, proof: answer.checkSignaturesArgs.decryptionProof as Hex, hash };
  };
  const postPrice = (p: bigint) => feed.write.post([[MARKET], [p]]);

  return {
    viem, fhevm, publicClient, testClient, owner, keeper, main, payer, stranger, usdc, cUsdc, relay, feed, rules, impl, addr,
    newSubWallet, selfCall, shield, balance, encryptDeposit, signSweep, sweep, signBatch, runBatch, transferCall, coverDeposit, encryptRule, sendToMain, createRule, requestCheck, check, lastCheck, postPrice,
  };
}

const assertUnderZamaLimits = (label: string, r: { globalHCU: number; maxHCUDepth: number }) => {
  console.log(`      ${label}: ${r.globalHCU} HCU (depth ${r.maxHCUDepth})`);
  assert.ok(r.globalHCU <= 20_000_000, `${label}: ${r.globalHCU} HCU`);
  assert.ok(r.maxHCUDepth <= 5_000_000, `${label}: depth ${r.maxHCUDepth}`);
};

void describe('SnapSubAccount', () => {
  void it('is delegated to by a fresh address whose delegation someone else paid for', async () => {
    const t = await setup();
    const sub = await t.newSubWallet();
    assert.equal(await t.publicClient.getCode({ address: sub.address }), concat(['0xef0100', t.impl.address]).toLowerCase());
    assert.equal(await t.publicClient.getBalance({ address: sub.address }), 0n);
    assert.equal(await sub.contract.read.rules(), getAddress(t.rules.address));
  });

  void it('runs batched calls only for the address\'s own key', async () => {
    const t = await setup();
    const sub = await t.newSubWallet({ fund: true });
    await t.usdc.write.mint([sub.address, usd(10)]);
    const calls = [
      { target: t.usdc.address, value: 0n, data: encodeFunctionData({ abi: t.usdc.abi, functionName: 'approve', args: [t.cUsdc.address, usd(10)] }) },
      { target: t.cUsdc.address, value: 0n, data: encodeFunctionData({ abi: t.cUsdc.abi, functionName: 'wrap', args: [sub.address, usd(10)] }) },
    ];
    for (const w of [t.stranger, t.keeper, t.main]) {
      await assert.rejects(sub.contract.write.execute([calls], { account: w.account }), /OnlySelf|0x/);
      await assert.rejects(sub.contract.write.setRuleAction([1n, t.usdc.address, '0x'], { account: w.account }), /OnlySelf|0x/);
      await assert.rejects(sub.contract.write.cancelNonce([1n], { account: w.account }), /OnlySelf|0x/);
    }
    await t.selfCall(sub, 'execute', [calls]);
    assert.equal(await t.usdc.read.balanceOf([sub.address]), 0n);
    assert.equal(await t.balance(sub.address), usd(10), 'approve and wrap in one transaction');
  });

  void it('sweeps received public tokens into the relay for a signed order, paying the submitter, and the main account withdraws them', async () => {
    const t = await setup();
    const sub = await t.newSubWallet();
    await t.usdc.write.mint([sub.address, usd(100)]); // a payer sends 100 USDC to the one-time address

    // Signed for a 99 USDC deposit, fee at most 1; the keeper takes 0.4 and the rest of the cap stays.
    const s = await t.signSweep(sub, usd(99), 4242n);
    const hash = await t.sweep(sub, s, usd(0.4));
    assert.equal(await t.usdc.read.balanceOf([t.addr(t.keeper)]), usd(0.4), 'fee to the submitter');
    assert.equal(await t.usdc.read.balanceOf([sub.address]), usd(0.6), 'unused fee cap stays');
    assert.equal(await t.balance(sub.address), 0n, 'everything wrapped went into the relay');
    assert.equal(await t.balance(t.relay.address), usd(99));
    assert.equal(await t.relay.read.depositCount(), 1n);
    assert.equal(await t.cUsdc.read.isOperator([sub.address, t.relay.address]), false, 'the relay is operator only for that transaction');
    assert.equal(await sub.contract.read.nonceUsed([s.order.nonce]), true);
    assert.equal(await t.publicClient.getBalance({ address: sub.address }), 0n, 'the address never needed BNB');
    assertUnderZamaLimits('sweep with wrap', await t.fhevm.computeTransactionHCU(hash));

    await t.coverDeposit(); // fills the bucket of 2
    const e = await t.fhevm.helpers.encryptUint64({ value: 4242n, contractAddress: t.relay.address, userAddress: t.addr(t.main) });
    await t.relay.write.withdraw([0n, e.externalEuint64, e.inputProof, false], { account: t.main.account });
    assert.equal(await t.balance(t.addr(t.main)), usd(99), 'the main account received the sweep, encrypted');
  });

  void it('delegates and sweeps in the same sponsored type-4 transaction', async () => {
    const t = await setup();
    const account = privateKeyToAccount(generatePrivateKey());
    const sub = { account, address: getAddress(account.address), contract: await t.viem.getContractAt('SnapSubAccount', account.address) } as Awaited<ReturnType<typeof t.newSubWallet>>;
    await t.usdc.write.mint([sub.address, usd(20)]);
    const s = await t.signSweep(sub, usd(19), 77n);
    const authorization = await t.keeper.signAuthorization({ account, contractAddress: t.impl.address });
    await sub.contract.write.sweepToRelay([s.order, usd(1), s.inputProof, s.signature], { account: t.keeper.account, authorizationList: [authorization] });
    assert.equal(await t.balance(t.relay.address), usd(19));
    assert.equal(await t.usdc.read.balanceOf([t.addr(t.keeper)]), usd(1));
  });

  void it('sweeps funds that are already confidential, paying the fee confidentially', async () => {
    const t = await setup();
    const sub = await t.newSubWallet();
    await t.shield(sub.address, usd(50)); // received as confidential tokens
    const s = await t.signSweep(sub, usd(49), 555n, { wrap: false });
    const hash = await t.sweep(sub, s, usd(1));
    assert.equal(await t.balance(t.addr(t.keeper)), usd(1), 'confidential fee to the submitter');
    assert.equal(await t.balance(sub.address), 0n);
    assert.equal(await t.balance(t.relay.address), usd(49));
    assertUnderZamaLimits('sweep of confidential funds', await t.fhevm.computeTransactionHCU(hash));

    await t.coverDeposit();
    const e = await t.fhevm.helpers.encryptUint64({ value: 555n, contractAddress: t.relay.address, userAddress: t.addr(t.main) });
    await t.relay.write.withdraw([0n, e.externalEuint64, e.inputProof, false], { account: t.main.account });
    assert.equal(await t.balance(t.addr(t.main)), usd(49));
  });

  void it('still receives confidential transfer-and-call payments once delegated, and refuses amounts the caller may not use', async () => {
    const t = await setup();
    const sub = await t.newSubWallet();
    await t.shield(t.addr(t.payer), usd(30));
    const e = await t.fhevm.helpers.encryptUint64({ value: usd(30), contractAddress: t.cUsdc.address, userAddress: t.addr(t.payer) });
    await t.cUsdc.write.confidentialTransferAndCall([sub.address, e.externalEuint64, e.inputProof, '0x'], { account: t.payer.account });
    assert.equal(await t.balance(sub.address), usd(30));
    // A handle the caller has no right to (the sub-wallet's balance) is refused.
    const handle = await t.cUsdc.read.confidentialBalanceOf([sub.address]);
    await assert.rejects(
      sub.contract.write.onConfidentialTransferReceived([t.addr(t.stranger), t.addr(t.stranger), handle, '0x'], { account: t.stranger.account }),
      /UnauthorizedAmount|0x/,
    );
  });

  void it('refuses a bad signature, a changed order, a replay, an expired order, a fee above the cap and the wrong submitter', async () => {
    const t = await setup();
    const sub = await t.newSubWallet({ fund: true });
    await t.usdc.write.mint([sub.address, usd(100)]);
    const other = privateKeyToAccount(generatePrivateKey());

    await assert.rejects(t.sweep(sub, await t.signSweep(sub, usd(99), 1n, { signer: other }), 0n), /BadSignature|0x/);
    const good = await t.signSweep(sub, usd(40), 2n);
    await assert.rejects(t.sweep(sub, { ...good, order: { ...good.order, amount: usd(99) } }, 0n), /BadSignature|0x/);
    await assert.rejects(t.sweep(sub, { ...good, order: { ...good.order, relay: t.stranger.account.address } }, 0n), /BadSignature|0x/);
    await assert.rejects(t.sweep(sub, good, usd(1.01)), /FeeTooHigh|0x/);
    await assert.rejects(t.sweep(sub, good, 0n, t.stranger), /WrongSubmitter|0x/);
    const now = (await t.publicClient.getBlock()).timestamp;
    await assert.rejects(t.sweep(sub, await t.signSweep(sub, usd(10), 3n, { deadline: now - 1n }), 0n), /Expired|0x/);

    await t.sweep(sub, good, 0n);
    assert.equal(await t.balance(t.relay.address), usd(40));
    await assert.rejects(t.sweep(sub, good, 0n), /NonceUsed|0x/);

    // An order for anyone to submit works from a stranger; the owner can cancel a signed order first.
    const open = await t.signSweep(sub, usd(10), 4n, { submitter: zeroAddress });
    const cancelled = await t.signSweep(sub, usd(10), 5n);
    await t.selfCall(sub, 'cancelNonce', [cancelled.order.nonce]);
    await assert.rejects(t.sweep(sub, cancelled, 0n), /NonceUsed|0x/);
    await t.sweep(sub, open, usd(0.5), t.stranger);
    assert.equal(await t.balance(t.relay.address), usd(50));
  });

  void it('runs a signed batch that a sponsor sends and pays for, taking its fee from the address\'s own USDC', async () => {
    const t = await setup();
    const sub = await t.newSubWallet(); // never holds BNB
    await t.usdc.write.mint([sub.address, usd(100)]);
    const calls = [
      { target: t.usdc.address, value: 0n, data: encodeFunctionData({ abi: t.usdc.abi, functionName: 'approve', args: [t.cUsdc.address, usd(50)] }) },
      { target: t.cUsdc.address, value: 0n, data: encodeFunctionData({ abi: t.cUsdc.abi, functionName: 'wrap', args: [sub.address, usd(50)] }) },
      t.transferCall(t.addr(t.payer), usd(10)),
    ];
    const s = await t.signBatch(sub, calls, { maxFee: usd(1) });
    // The results come back (the first call's `true`), and a simulation names them before anything is sent.
    const { result } = await t.publicClient.simulateContract({ address: sub.address, abi: t.impl.abi, functionName: 'executeSigned', args: [s.batch, usd(0.3), s.signature], account: t.keeper.account });
    assert.equal(result.length, 3);
    assert.equal(BigInt(result[0]!), 1n);
    const hash = await t.runBatch(sub, s, usd(0.3));

    assert.equal(await t.usdc.read.balanceOf([t.addr(t.keeper)]), usd(0.3), 'fee to the sponsor, no more than it asked');
    assert.equal(await t.usdc.read.balanceOf([sub.address]), usd(39.7), 'the unused fee cap stays with the address');
    assert.equal(await t.balance(sub.address), usd(50), 'approve and wrap ran');
    assert.equal(await t.usdc.read.balanceOf([t.addr(t.payer)]), usd(10));
    assert.equal(await t.publicClient.getBalance({ address: sub.address }), 0n, 'the address never needed BNB');
    assert.equal(await sub.contract.read.nonceUsed([s.batch.nonce]), true);
    const receipt = await t.publicClient.getTransactionReceipt({ hash });
    const ev = await t.publicClient.getContractEvents({ address: sub.address, abi: t.impl.abi, eventName: 'ExecutedSigned', blockHash: receipt.blockHash });
    assert.equal(ev.length, 1);
    assert.equal(ev[0]!.args.submitter, t.addr(t.keeper));
    assert.equal(ev[0]!.args.fee, usd(0.3));
    assert.equal(ev[0]!.args.calls, 3n);
  });

  void it('delegates and runs a signed batch in the same sponsored type-4 transaction', async () => {
    const t = await setup();
    const account = privateKeyToAccount(generatePrivateKey());
    const sub = { account, address: getAddress(account.address), contract: await t.viem.getContractAt('SnapSubAccount', account.address) } as Awaited<ReturnType<typeof t.newSubWallet>>;
    await t.usdc.write.mint([sub.address, usd(20)]);
    const s = await t.signBatch(sub, [t.transferCall(t.addr(t.payer), usd(19))]);
    const authorization = await t.keeper.signAuthorization({ account, contractAddress: t.impl.address });
    await sub.contract.write.executeSigned([s.batch, usd(1), s.signature], { account: t.keeper.account, authorizationList: [authorization] });
    assert.equal(await t.usdc.read.balanceOf([t.addr(t.payer)]), usd(19));
    assert.equal(await t.usdc.read.balanceOf([t.addr(t.keeper)]), usd(1));
    assert.equal(await t.usdc.read.balanceOf([sub.address]), 0n);
    assert.equal(await t.publicClient.getBalance({ address: sub.address }), 0n);
  });

  void it('runs a batch with no on-chain fee when it names no fee token, and then refuses any fee', async () => {
    const t = await setup();
    const sub = await t.newSubWallet();
    await t.usdc.write.mint([sub.address, usd(5)]);
    // The cap is ignored without a fee token: the sponsor is paid off-chain (a prepaid gas account).
    const s = await t.signBatch(sub, [t.transferCall(t.addr(t.payer), usd(5))], { feeToken: zeroAddress, maxFee: usd(5) });
    await assert.rejects(t.runBatch(sub, s, 1n), /FeeTooHigh/);
    await t.runBatch(sub, s, 0n);
    assert.equal(await t.usdc.read.balanceOf([t.addr(t.payer)]), usd(5));
    assert.equal(await t.usdc.read.balanceOf([t.addr(t.keeper)]), 0n);
  });

  void it('forwards only BNB the address holds: the sponsor cannot be made to add any', async () => {
    const t = await setup();
    const sub = await t.newSubWallet({ fund: true }); // holds 1 BNB
    const to = t.addr(t.stranger);
    const before = await t.publicClient.getBalance({ address: to });
    const s = await t.signBatch(sub, [{ target: to, value: parseEther('0.4'), data: '0x' }], { feeToken: zeroAddress });
    // executeSigned is not payable: a sponsor's value is refused outright.
    await assert.rejects(t.keeper.writeContract({ address: sub.address, abi: t.impl.abi, functionName: 'executeSigned', args: [s.batch, 0n, s.signature], value: 1n } as never));
    await t.runBatch(sub, s, 0n);
    assert.equal(await t.publicClient.getBalance({ address: to }), before + parseEther('0.4'), 'a plain BNB transfer to an account');
    assert.equal(await t.publicClient.getBalance({ address: sub.address }), parseEther('0.6'));
    // More than the address holds fails, whatever the sponsor has.
    const tooMuch = await t.signBatch(sub, [{ target: to, value: parseEther('5'), data: '0x' }], { feeToken: zeroAddress });
    await assert.rejects(t.runBatch(sub, tooMuch, 0n), /CallFailed/);
    assert.equal(await sub.contract.read.nonceUsed([tooMuch.batch.nonce]), false);
  });

  void it('refuses a wrong signer, a changed batch, another address\'s or chain\'s signature, a fee above the cap, the wrong submitter, an expired batch, a replay and a cancelled nonce', async () => {
    const t = await setup();
    const sub = await t.newSubWallet();
    const other = await t.newSubWallet();
    await t.usdc.write.mint([sub.address, usd(100)]);
    await t.usdc.write.mint([other.address, usd(100)]);
    const pay = (n: number) => [t.transferCall(t.addr(t.payer), usd(n))];
    const stranger = privateKeyToAccount(generatePrivateKey());

    await assert.rejects(t.runBatch(sub, await t.signBatch(sub, pay(1), { signer: stranger }), 0n), /BadSignature/);
    await assert.rejects(t.runBatch(sub, { batch: (await t.signBatch(sub, pay(1))).batch, signature: '0x1234' }, 0n), /BadSignature/);
    const good = await t.signBatch(sub, pay(1));
    await assert.rejects(t.runBatch(sub, { ...good, batch: { ...good.batch, calls: pay(99) } }, 0n), /BadSignature/, 'calls changed');
    await assert.rejects(t.runBatch(sub, { ...good, batch: { ...good.batch, maxFee: usd(50) } }, usd(50)), /BadSignature/, 'cap raised');
    await assert.rejects(t.runBatch(sub, { ...good, batch: { ...good.batch, feeToken: t.cUsdc.address } }, 0n), /BadSignature/, 'fee token changed');
    // Signed for `other` (same key holder, other address) or for another chain: not valid here.
    const forOther = await t.signBatch(sub, pay(1), { verifyingContract: other.address });
    await assert.rejects(t.runBatch(sub, forOther, 0n), /BadSignature/);
    const otherOwn = await t.signBatch(other, pay(1));
    await assert.rejects(t.runBatch(sub, otherOwn, 0n), /BadSignature/, "other's own order presented to sub");
    await assert.rejects(t.runBatch(sub, await t.signBatch(sub, pay(1), { chainId: 56 }), 0n), /BadSignature/);
    await assert.rejects(t.runBatch(sub, good, usd(1.01)), /FeeTooHigh/);
    await assert.rejects(t.runBatch(sub, good, 0n, t.stranger), /WrongSubmitter/);
    const now = (await t.publicClient.getBlock()).timestamp;
    await assert.rejects(t.runBatch(sub, await t.signBatch(sub, pay(1), { deadline: now - 1n }), 0n), /Expired/);

    await t.runBatch(sub, good, usd(0.5));
    assert.equal(await t.usdc.read.balanceOf([t.addr(t.payer)]), usd(1));
    await assert.rejects(t.runBatch(sub, good, 0n), /NonceUsed/, 'replay');
    // The same nonce space as sweeps.
    await assert.rejects(t.runBatch(sub, await t.signBatch(sub, pay(1), { nonce: good.batch.nonce }), 0n), /NonceUsed/);

    // The owner cancels a batch it signed, with a signed batch of its own (no BNB needed): a call to itself.
    const cancelled = await t.signBatch(sub, pay(1));
    const cancel = await t.signBatch(sub, [{ target: sub.address, value: 0n, data: encodeFunctionData({ abi: t.impl.abi, functionName: 'cancelNonce', args: [cancelled.batch.nonce] }) }]);
    await t.runBatch(sub, cancel, 0n);
    await assert.rejects(t.runBatch(sub, cancelled, 0n), /NonceUsed/);
    // An order for anyone to submit works from a stranger, who takes the fee.
    const open = await t.signBatch(sub, pay(2), { submitter: zeroAddress });
    await t.runBatch(sub, open, usd(0.25), t.stranger);
    assert.equal(await t.usdc.read.balanceOf([t.addr(t.stranger)]), usd(0.25));
    assert.equal(await t.usdc.read.balanceOf([t.addr(t.payer)]), usd(3));
  });

  void it('reverts the whole batch when a call reverts, naming the call: no fee, nonce unused', async () => {
    const t = await setup();
    const sub = await t.newSubWallet();
    await t.usdc.write.mint([sub.address, usd(100)]);
    const s = await t.signBatch(sub, [t.transferCall(t.addr(t.payer), usd(10)), t.transferCall(t.addr(t.payer), usd(1000))]);
    const err = await t.publicClient
      .simulateContract({ address: sub.address, abi: t.impl.abi, functionName: 'executeSigned', args: [s.batch, usd(1), s.signature], account: t.keeper.account })
      .then(() => undefined, (e: unknown) => e as { cause?: { data?: { errorName?: string; args?: readonly unknown[] } } });
    assert.equal(err?.cause?.data?.errorName, 'CallFailed');
    assert.equal(err?.cause?.data?.args?.[0], 1n, 'the second call failed');
    await assert.rejects(t.runBatch(sub, s, usd(1)), /CallFailed/);
    assert.equal(await t.usdc.read.balanceOf([t.addr(t.payer)]), 0n, 'the first call was undone too');
    assert.equal(await t.usdc.read.balanceOf([t.addr(t.keeper)]), 0n, 'no fee');
    assert.equal(await sub.contract.read.nonceUsed([s.batch.nonce]), false, 'the owner can sign it again');

    // Calldata to an address without code, a fee the address can't pay, and re-entering are refused too.
    const noCode = await t.signBatch(sub, [{ target: t.addr(t.stranger), value: 0n, data: '0x12345678' }]);
    await assert.rejects(t.runBatch(sub, noCode, 0n), /NoCode/);
    const broke = await t.signBatch(sub, [t.transferCall(t.addr(t.payer), usd(100))]);
    await assert.rejects(t.runBatch(sub, broke, usd(1)), /ERC20InsufficientBalance/);
    const inner = await t.signBatch(sub, [t.transferCall(t.addr(t.payer), usd(1))], { submitter: zeroAddress });
    const reenter = await t.signBatch(sub, [{ target: sub.address, value: 0n, data: encodeFunctionData({ abi: t.impl.abi, functionName: 'executeSigned', args: [inner.batch, 0n, inner.signature] }) }]);
    await assert.rejects(t.runBatch(sub, reenter, 0n), /CallFailed/);
    assert.equal(await t.usdc.read.balanceOf([sub.address]), usd(100), 'nothing moved');
  });

  void it('lets only SnapRules run a registered action', async () => {
    const t = await setup();
    const sub = await t.newSubWallet({ fund: true });
    await t.usdc.write.mint([sub.address, usd(50)]);
    const { ruleId } = await t.createRule(sub, price(90), true);
    const [target] = [(await sub.contract.read.ruleAction([ruleId])).target];
    assert.equal(target, getAddress(t.usdc.address));
    for (const w of [t.keeper, t.stranger, t.owner]) {
      await assert.rejects(sub.contract.write.runRuleAction([ruleId], { account: w.account }), /OnlyRules|0x/);
    }
    assert.equal(await t.usdc.read.balanceOf([sub.address]), usd(50));
  });

  void it('registers a rule action under the id SnapRules returned, and refuses an action for a rule it does not own', async () => {
    // Regression: the owner had to guess the new rule id (ruleCount + 1) for setRuleAction; anyone creating a rule
    // in between left the owner's stop-loss with no action and no error.
    const t = await setup();
    const sub = await t.newSubWallet({ fund: true });
    await t.usdc.write.mint([sub.address, usd(50)]);
    const predicted = (await t.rules.read.ruleCount()) + 1n;
    const enc = await t.encryptRule(sub, price(90), true);
    // A stranger's rule (trivial zero handles, no proof) takes the predicted id first.
    await t.rules.write.create([MARKET, zeroHash, zeroHash, '0x'], { account: t.stranger.account });
    assert.equal((await t.rules.read.rule([predicted])).subAccount, t.addr(t.stranger));

    // The old guess-the-id batch now reverts as a whole instead of failing silently.
    await assert.rejects(
      t.selfCall(sub, 'execute', [[
        { target: t.rules.address, value: 0n, data: encodeFunctionData({ abi: t.rules.abi, functionName: 'create', args: [MARKET, enc.t, enc.b, enc.inputProof] }) },
        { target: sub.address, value: 0n, data: encodeFunctionData({ abi: t.impl.abi, functionName: 'setRuleAction', args: [predicted, t.usdc.address, t.sendToMain(usd(50))] }) },
      ]]),
      /NotOwnRule|0x/,
    );
    await assert.rejects(t.selfCall(sub, 'setRuleAction', [999n, t.usdc.address, '0x']), /NotOwnRule|0x/, 'no such rule');

    // createRule binds the action to the id it got back.
    const { ruleId } = await t.createRule(sub, price(90), true);
    assert.notEqual(ruleId, predicted);
    assert.equal((await t.rules.read.rule([ruleId])).subAccount, sub.address);
    assert.equal((await sub.contract.read.ruleAction([ruleId])).target, getAddress(t.usdc.address));
    assert.equal((await sub.contract.read.ruleAction([predicted])).target, zeroAddress);
    // Replacing the action of its own rule still works.
    await t.selfCall(sub, 'setRuleAction', [ruleId, t.usdc.address, t.sendToMain(usd(50))]);

    await t.postPrice(price(85));
    const c = await t.check(ruleId);
    await t.rules.write.finalize([ruleId, c.checkId, true, c.proof]);
    assert.equal(await t.usdc.read.balanceOf([t.addr(t.main)]), usd(50), 'the stop closed the position');
  });

  void it('lets the submitter see that a confidential-fee sweep from an empty address paid nothing (stated limit)', async () => {
    // Accepted limit, like relayed withdrawals that match nothing: the sweep succeeds and pays zero. The submitter
    // can decrypt what it was actually sent and stop serving such addresses.
    const t = await setup();
    const sub = await t.newSubWallet();
    const s = await t.signSweep(sub, usd(10), 9n, { wrap: false });
    const hash = await t.sweep(sub, s, usd(1));
    const block = (await t.publicClient.getTransactionReceipt({ hash })).blockHash;
    const sent = (await t.publicClient.getContractEvents({ address: t.cUsdc.address, abi: t.cUsdc.abi, eventName: 'ConfidentialTransfer', blockHash: block }))
      .find((e) => e.args.from === sub.address && e.args.to === t.addr(t.keeper))!;
    const paid = await t.fhevm.helpers.decryptUint64({ euint64: sent.args.amount as Hex, contractAddress: t.cUsdc.address, userAddress: t.addr(t.keeper) });
    assert.equal(BigInt(paid), 0n, 'the submitter can tell it was paid nothing');
    assert.equal(await t.balance(t.addr(t.keeper)), 0n);
    assert.equal(await sub.contract.read.nonceUsed([s.order.nonce]), true);
  });
});

void describe('SnapRules', () => {
  void it('fires below the threshold and runs the action once; does not fire above it', async () => {
    const t = await setup();
    const sub = await t.newSubWallet({ fund: true });
    await t.usdc.write.mint([sub.address, usd(50)]); // stands in for an open position
    const { ruleId, hash: createHash } = await t.createRule(sub, price(90), true);
    assertUnderZamaLimits('create rule', await t.fhevm.computeTransactionHCU(createHash));

    // Price 100, rule "fire at or below 90": no.
    let c = await t.check(ruleId);
    assert.equal(c.fired, false);
    await t.rules.write.finalize([ruleId, c.checkId, c.fired, c.proof], { account: t.stranger.account });
    assert.equal(await t.usdc.read.balanceOf([t.addr(t.main)]), 0n);
    assert.equal((await t.rules.read.rule([ruleId])).active, true);

    // Price 85: yes. Anyone may submit the proven answer; the action runs.
    await t.postPrice(price(85));
    const checkHash = await t.requestCheck(ruleId);
    const ev = await t.lastCheck();
    assertUnderZamaLimits('request check', await t.fhevm.computeTransactionHCU(checkHash));
    const answer = await t.fhevm.helpers.decryptPublicBoolWithSignatures({ ebool: ev.fire as Hex });
    assert.equal(answer.clearValue, true);
    const fin = await t.rules.write.finalize([ruleId, ev.checkId!, true, answer.checkSignaturesArgs.decryptionProof as Hex], { account: t.stranger.account });
    assertUnderZamaLimits('finalize', await t.fhevm.computeTransactionHCU(fin));
    assert.equal(await t.usdc.read.balanceOf([t.addr(t.main)]), usd(50), 'proceeds sent back');
    assert.equal((await t.rules.read.rule([ruleId])).active, false);
    assert.equal((await sub.contract.read.ruleAction([ruleId])).target, zeroAddress, 'the permission is used up');

    // Once: the same answer again, or a new check, is refused.
    await assert.rejects(t.rules.write.finalize([ruleId, ev.checkId!, true, answer.checkSignaturesArgs.decryptionProof as Hex]), /RuleInactive|0x/);
    await assert.rejects(t.rules.write.requestCheck([ruleId], { account: t.keeper.account }), /RuleInactive|0x/);
  });

  void it('fires at or above the threshold for the other hidden direction', async () => {
    const t = await setup();
    const sub = await t.newSubWallet({ fund: true });
    await t.usdc.write.mint([sub.address, usd(50)]);
    const { ruleId } = await t.createRule(sub, price(120), false);
    assert.equal((await t.check(ruleId)).fired, false, 'price 100 is not >= 120');
    await t.postPrice(price(85));
    assert.equal((await t.check(ruleId)).fired, false, 'price 85 is not >= 120');
    await t.postPrice(price(120));
    const c = await t.check(ruleId);
    assert.equal(c.fired, true, '120 >= 120');
    await t.rules.write.finalize([ruleId, c.checkId, true, c.proof]);
    assert.equal(await t.usdc.read.balanceOf([t.addr(t.main)]), usd(50));
  });

  void it('cannot be triggered without a valid "fired" answer', async () => {
    const t = await setup();
    const sub = await t.newSubWallet({ fund: true });
    await t.usdc.write.mint([sub.address, usd(50)]);
    const { ruleId } = await t.createRule(sub, price(90), true);
    const c = await t.check(ruleId); // price 100: not fired
    assert.equal(c.fired, false);
    await assert.rejects(t.rules.write.finalize([ruleId, c.checkId, true, c.proof]), 'claiming "fired" with the proof of "not fired"');
    await assert.rejects(t.rules.write.finalize([ruleId, c.checkId, true, '0x']), 'no proof');

    // A real "fired" answer for another rule does not count for this one.
    const other = await t.newSubWallet({ fund: true });
    await t.usdc.write.mint([other.address, usd(1)]);
    const { ruleId: otherRule } = await t.createRule(other, price(200), true, usd(1)); // 100 <= 200: fires
    await t.rules.write.requestCheck([otherRule], { account: t.keeper.account });
    const oev = await t.lastCheck();
    const oa = await t.fhevm.helpers.decryptPublicBoolWithSignatures({ ebool: oev.fire as Hex });
    assert.equal(oa.clearValue, true);
    await assert.rejects(t.rules.write.finalize([ruleId, c.checkId, true, oa.checkSignaturesArgs.decryptionProof as Hex]));
    await assert.rejects(t.rules.write.finalize([ruleId, oev.checkId!, true, oa.checkSignaturesArgs.decryptionProof as Hex]), /NotLatestCheck|0x/);

    // Strangers can't ask for checks (and so can't keep replacing the keeper's), nor cancel the rule.
    await assert.rejects(t.rules.write.requestCheck([ruleId], { account: t.stranger.account }), /NotKeeperOrSubAccount|0x/);
    await assert.rejects(t.rules.write.cancel([ruleId], { account: t.stranger.account }), /NotSubAccount|0x/);
    assert.equal(await t.usdc.read.balanceOf([sub.address]), usd(50), 'nothing ran');
  });

  void it('counts only the latest check, and an answer expires once its own price round is stale', async () => {
    const t = await setup();
    const sub = await t.newSubWallet({ fund: true });
    await t.usdc.write.mint([sub.address, usd(50)]);
    const { ruleId } = await t.createRule(sub, price(90), true);
    await t.postPrice(price(80));
    const first = await t.check(ruleId);
    assert.equal(first.fired, true);
    await t.postPrice(price(79));
    const second = await t.check(ruleId);
    await assert.rejects(t.rules.write.finalize([ruleId, first.checkId, true, first.proof]), /NotLatestCheck|0x/);

    // The answer's round goes stale before it is submitted: refused, and so is a check at a stale price.
    await t.testClient.increaseTime({ seconds: Number(MAX_PRICE_AGE) + 1 });
    await t.testClient.mine({ blocks: 1 });
    await assert.rejects(t.rules.write.finalize([ruleId, second.checkId, true, second.proof]), /AnswerExpired|0x/);
    await assert.rejects(t.rules.write.requestCheck([ruleId], { account: t.keeper.account }), /StalePrice|0x/);
    assert.equal(await t.usdc.read.balanceOf([sub.address]), usd(50), 'nothing ran');

    // The sub-wallet cancels; nothing can fire after that.
    await t.postPrice(price(80));
    const third = await t.check(ruleId);
    await sub.client.writeContract({ address: t.rules.address, abi: t.rules.abi, functionName: 'cancel', args: [ruleId] });
    await assert.rejects(t.rules.write.finalize([ruleId, third.checkId, true, third.proof]), /RuleInactive|0x/);
  });

  void it('accepts a fired answer after newer price rounds were posted, while its own round is fresh', async () => {
    // Regression: an answer used to expire as soon as any newer round was posted, so in a fast market (a round
    // every few seconds) a fired stop could never be submitted in time.
    const t = await setup();
    const sub = await t.newSubWallet({ fund: true });
    await t.usdc.write.mint([sub.address, usd(50)]);
    const { ruleId } = await t.createRule(sub, price(90), true);
    await t.postPrice(price(85));
    const c = await t.check(ruleId);
    assert.equal(c.fired, true);
    for (const p of [80, 76, 95]) await t.postPrice(price(p)); // the market keeps moving, and even bounces back
    await t.rules.write.finalize([ruleId, c.checkId, true, c.proof], { account: t.stranger.account });
    assert.equal(await t.usdc.read.balanceOf([t.addr(t.main)]), usd(50), 'the stop ran at the round it fired on');
    assert.equal((await t.rules.read.rule([ruleId])).active, false);

    // Fresh newer rounds do not keep an old answer alive: only the age of the answer's own round counts.
    const other = await t.newSubWallet({ fund: true });
    await t.usdc.write.mint([other.address, usd(5)]);
    const { ruleId: otherRule } = await t.createRule(other, price(90), true, usd(5));
    await t.postPrice(price(85));
    const old = await t.check(otherRule);
    assert.equal(old.fired, true);
    await t.testClient.increaseTime({ seconds: Number(MAX_PRICE_AGE) + 1 });
    await t.postPrice(price(84));
    await assert.rejects(t.rules.write.finalize([otherRule, old.checkId, true, old.proof]), /AnswerExpired|0x/);
    const fresh = await t.check(otherRule);
    await t.rules.write.finalize([otherRule, fresh.checkId, true, fresh.proof]);
    assert.equal(await t.usdc.read.balanceOf([t.addr(t.main)]), usd(55));
  });

  void it('checks a rule at most once per price round and once every minCheckGap seconds', async () => {
    // Regression: the reporter-keeper could post chosen prices and check after each, finding a threshold in ~34
    // probes within seconds. Now each probe needs its own public round and its own gap.
    const t = await setup();
    const sub = await t.newSubWallet({ fund: true });
    const { ruleId } = await t.createRule(sub, price(91.37), true);
    assert.equal(await t.rules.read.minCheckGap(), MIN_CHECK_GAP);
    await t.rules.write.requestCheck([ruleId], { account: t.keeper.account }); // the first check needs no wait

    // A burst of posted prices: no second check until the gap has passed, from the keeper or the sub-wallet.
    for (const p of [95, 92, 91.5]) {
      await t.postPrice(price(p));
      await assert.rejects(t.rules.write.requestCheck([ruleId], { account: t.keeper.account }), /CheckTooSoon|0x/);
    }
    await assert.rejects(
      sub.client.writeContract({ address: t.rules.address, abi: t.rules.abi, functionName: 'requestCheck', args: [ruleId] }),
      /CheckTooSoon|0x/,
    );
    await t.requestCheck(ruleId); // after the gap, on the latest round
    // The same round again, even after another gap, is refused.
    await assert.rejects(t.requestCheck(ruleId), /RoundAlreadyChecked|0x/);
    await t.postPrice(price(91));
    const c = await t.check(ruleId);
    assert.equal(c.fired, true);
  });

  void it('lets nobody but the sub-wallet read the threshold or the direction', async () => {
    const t = await setup();
    const sub = await t.newSubWallet({ fund: true });
    const { ruleId } = await t.createRule(sub, price(90), true);
    const r = await t.rules.read.rule([ruleId]);
    const can = (h: Hex, user: Address, kind: 'uint64' | 'bool') =>
      (kind === 'uint64'
        ? t.fhevm.helpers.decryptUint64({ euint64: h, contractAddress: t.rules.address, userAddress: user })
        : t.fhevm.helpers.decryptBool({ ebool: h, contractAddress: t.rules.address, userAddress: user })
      ).then(() => true, () => false);
    // The sub-wallet's key is not a node account, so its access is checked in the ACL (user decryption also
    // needs the contract's access, which SnapRules has).
    const { ACLAddress } = await t.fhevm.getCoprocessorConfig(t.rules.address);
    const aclAbi = [{ type: 'function', name: 'persistAllowed', stateMutability: 'view', inputs: [{ name: 'handle', type: 'bytes32' }, { name: 'account', type: 'address' }], outputs: [{ type: 'bool' }] }] as const;
    const allowed = (h: Hex, who: Address) => t.publicClient.readContract({ address: ACLAddress, abi: aclAbi, functionName: 'persistAllowed', args: [h, who] });
    for (const w of [t.keeper, t.owner, t.stranger, t.main]) {
      assert.equal(await can(r.threshold, t.addr(w), 'uint64'), false);
      assert.equal(await can(r.below, t.addr(w), 'bool'), false);
      assert.equal(await allowed(r.threshold, t.addr(w)), false);
      assert.equal(await allowed(r.below, t.addr(w)), false);
    }
    assert.equal(await allowed(r.threshold, sub.address), true, 'the owner can read its own rule');
    assert.equal(await allowed(r.below, sub.address), true);
    assert.equal(await allowed(r.threshold, t.rules.address), true);
    // Public decryption works only for the one-bit answer, not for the threshold.
    await assert.rejects(t.fhevm.helpers.decryptPublicUint64({ euint64: r.threshold }));
  });
});
