// Clear signing: the confirmation hook (SnapConfig.confirm) in the live write path, the plan of one action, the mock
// core and websites' signatures. The live core runs against a fake JSON-RPC endpoint: no network.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { encodeFunctionResult, erc20Abi, getAddress, keccak256, toHex, type Hex, type PublicClient } from 'viem';

import { UserRejectedError, type SignIntent, type SignRequest } from '../src/api.ts';
import { ASSETS, ZAMA_ACL } from '../src/chain.ts';
import { createGate, followUp } from '../src/confirm.ts';
import { confidentialAssetAbi, snapRelayAbi } from '../src/generated/abis.ts';
import { createKeys, deriveAccount, memoryStore } from '../src/keys.ts';
import { aclAbi } from '../src/live/access.ts';
import { signerFor } from '../src/live/dapp.ts';
import { createLive } from '../src/live/index.ts';
import { createMockSnap } from '../src/mock-entry.ts';

// The standard Hardhat test phrase: public, never use it for real funds.
const PHRASE = 'test test test test test test test test test test test junk';
const VIEWER = getAddress('0x1111111111111111111111111111111111111111');

it('refuses a revoked remote request even if the open confirmation is accepted', async () => {
  const session = new AbortController();
  const gate = createGate({
    accountOf: async ({ address }) => ({ kind: 'other', address }),
    confirm: async () => {
      session.abort();
      return true;
    },
  });
  await assert.rejects(gate.message({ address: VIEWER }, 'Expired request', { signal: session.signal }), { name: 'AbortError' });
});

it('refuses a sponsored batch whose remote request was revoked while its sheet was open', async () => {
  const session = new AbortController();
  const gate = createGate({
    accountOf: async ({ address }) => ({ kind: 'other', address }),
    confirm: async () => {
      session.abort();
      return true;
    },
  });
  await assert.rejects(gate.batch({ address: VIEWER }, [{ address: VIEWER, data: '0x12345678' }], { signal: session.signal }), { name: 'AbortError' });
});

type Rpc = { id: number; method: string; params: unknown[] };

/** A fake BNB testnet RPC: answers what a write needs, and records every HTTP request (batched or not). */
function fakeRpc() {
  const bodies: (Rpc | Rpc[])[] = [];
  const methods: string[] = [];
  const answer = (r: Rpc): unknown => {
    methods.push(r.method);
    switch (r.method) {
      case 'eth_chainId':
        return '0x61';
      case 'eth_gasPrice':
        return toHex(1_000_000_000n);
      case 'eth_feeHistory':
        return { oldestBlock: '0x1', baseFeePerGas: Array(21).fill('0x0'), gasUsedRatio: Array(20).fill(0.1), reward: Array(20).fill([toHex(200_000_000n)]) };
      case 'eth_estimateGas':
        return toHex(150_000n);
      case 'eth_call':
        return encodeFunctionResult({ abi: aclAbi, functionName: 'multicall', result: [] });
      case 'eth_blockNumber':
        return '0x10';
      case 'eth_getTransactionCount':
        return '0x0';
      case 'eth_getBlockByNumber':
        return { baseFeePerGas: null, number: '0x10', hash: `0x${'ab'.repeat(32)}`, timestamp: '0x1', transactions: [] };
      case 'eth_maxPriorityFeePerGas':
        return '0x0';
      case 'eth_sendRawTransaction':
        return keccak256(r.params[0] as Hex);
      case 'eth_getTransactionReceipt':
        return {
          status: '0x1', logs: [], blockNumber: '0x10', blockHash: `0x${'ab'.repeat(32)}`, transactionHash: `0x${'cd'.repeat(32)}`,
          transactionIndex: '0x0', from: VIEWER, to: ZAMA_ACL, cumulativeGasUsed: '0x1', gasUsed: '0x1', effectiveGasPrice: '0x1',
          logsBloom: `0x${'00'.repeat(256)}`, type: '0x0', contractAddress: null,
        };
      default:
        throw new Error(`unexpected ${r.method}`);
    }
  };
  const fetch = (async (_url: string, init?: { body?: string }) => {
    const body = JSON.parse(init!.body!) as Rpc | Rpc[];
    bodies.push(body);
    const one = (r: Rpc) => {
      // Newer nodes fill a transaction in one call; viem falls back to the separate reads when a node can't.
      if (r.method === 'eth_fillTransaction') return { jsonrpc: '2.0', id: r.id, error: { code: -32601, message: 'the method eth_fillTransaction does not exist' } };
      return { jsonrpc: '2.0', id: r.id, result: answer(r) };
    };
    return new Response(JSON.stringify(Array.isArray(body) ? body.map(one) : one(body)), { headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, bodies, methods };
}

async function liveWith(confirm?: (r: SignRequest) => Promise<boolean>) {
  const store = memoryStore();
  const keys = createKeys(store);
  await keys.restore(PHRASE, 'pass1234');
  const rpc = fakeRpc();
  const live = createLive({ config: { mode: 'live', fetch: rpc.fetch, rpcUrl: 'https://rpc.test', confirm }, session: () => keys.session(), store });
  return { live, rpc, keys };
}

void describe('clear signing', () => {
  void it('asks before a live transaction, and sends nothing when the user cancels', async () => {
    const asked: SignRequest[] = [];
    const { live, rpc, keys } = await liveWith(async (r) => (asked.push(r), false));
    await assert.rejects(live.access.grant(VIEWER, 7, 'Accountant'), UserRejectedError);
    assert.ok(!rpc.methods.includes('eth_sendRawTransaction'), 'nothing was sent');
    assert.equal(asked.length, 1);
    const r = asked[0]!;
    assert.equal(r.kind, 'transaction');
    assert.deepEqual(r.account, { kind: 'main', address: keys.address() });
    assert.deepEqual(r.contract, { address: getAddress(ZAMA_ACL), name: 'Zama ACL' });
    assert.equal(r.functionName, 'multicall');
    // The ACL's inner calls are decoded too, with full addresses and token names.
    assert.match(r.args![0]!.value, new RegExp(`delegateForUserDecryption\\(${VIEWER}, ${getAddress(ASSETS.USDC.confidential)} \\(cUSDC\\)`));
    // The fee estimate: 150,000 gas at the offered price (recent tips of 0.2 gwei x 1.1, under the node's 1 gwei),
    // asked in the same batch as the gas price.
    assert.equal(r.fee, 150_000n * 220_000_000n);
    assert.ok(rpc.bodies.some((b) => Array.isArray(b) && b.some((x) => x.method === 'eth_gasPrice') && b.some((x) => x.method === 'eth_estimateGas')));
    assert.equal(r.step, 1);
    assert.equal(r.planned, true);
  });

  void it('sends once the user confirms, and signs as before without a hook', async () => {
    const yes = await liveWith(async () => true);
    await yes.live.access.grant(VIEWER, 7);
    assert.ok(yes.rpc.methods.includes('eth_sendRawTransaction'));

    const none = await liveWith();
    await none.live.access.grant(VIEWER, 7);
    assert.ok(none.rpc.methods.includes('eth_sendRawTransaction'));
    // Without a sheet to show it in, there is no fee estimate beside the gas price (fee history and the node's price).
    const first = none.rpc.bodies[0]!;
    assert.deepEqual((Array.isArray(first) ? first.map((x) => x.method) : [first.method]).sort(), ['eth_feeHistory', 'eth_gasPrice']);
  });

  void it('asks once for a planned action and again for anything outside the plan', async () => {
    const asked: SignRequest[] = [];
    const gate = createGate({ confirm: async (r) => (asked.push(r), true), accountOf: async (a) => ({ kind: 'main', address: a.address }) });
    const me = deriveAccount(PHRASE, 'main');
    const usdc = ASSETS.USDC;
    const intent: SignIntent = {
      title: 'Shield 5 USDC',
      steps: [
        { label: 'Allow', functionName: 'approve', contract: usdc.underlying, optional: true },
        { label: 'Shield', functionName: 'wrap', contract: usdc.confidential },
      ],
    };
    const other = { address: ZAMA_ACL, abi: aclAbi, functionName: 'multicall', args: [[]] } as const;
    await gate.transaction(me, { address: usdc.underlying, abi: erc20Abi, functionName: 'approve', args: [usdc.confidential, 5_000_000n] }, { intent });
    await gate.transaction(me, { address: usdc.confidential, abi: confidentialAssetAbi, functionName: 'wrap', args: [me.address, 5_000_000n] }, { intent });
    assert.equal(asked.length, 1, 'the planned second step goes ahead without a sheet');
    assert.equal(asked[0]!.intent, intent);
    assert.equal(asked[0]!.contract?.name, 'USDC');
    assert.deepEqual(asked[0]!.args?.map((a) => a.name), ['spender', 'amount']);
    assert.match(asked[0]!.args![0]!.value, /\(cUSDC\)$/);

    // A second wrap is not in the plan (it was used), nor is a call to another contract: both ask again.
    await gate.transaction(me, { address: usdc.confidential, abi: confidentialAssetAbi, functionName: 'wrap', args: [me.address, 1n] }, { intent });
    await gate.transaction(me, other, { intent });
    assert.equal(asked.length, 3);
    assert.deepEqual(asked.slice(1).map((r) => [r.step, r.planned]), [[3, false], [4, false]]);

    // Rejected: the error says nothing was sent.
    const no = createGate({ confirm: async () => false, accountOf: async (a) => ({ kind: 'main', address: a.address }) });
    await assert.rejects(no.transaction(me, other, { intent: { title: 'x' } }), /Cancelled\. Nothing was sent\./);
  });

  void it('lets a follow-up the user already confirmed through, and only that one', async () => {
    let asked = 0;
    const gate = createGate({ confirm: async () => (asked++, true), accountOf: async (a) => ({ kind: 'main', address: a.address }) });
    const me = deriveAccount(PHRASE, 'main');
    const relay = getAddress('0x249949ae20734f570fa28824d69bcd7c964aeef3');
    const opts = followUp('Finish moving 5 USDC', { label: 'Withdraw', functionName: 'withdraw', contract: relay });
    const withdraw = { address: relay, abi: snapRelayAbi, functionName: 'withdraw', args: [0n, `0x${'00'.repeat(32)}`, '0x', false] } as const;
    await gate.transaction(me, withdraw, opts);
    assert.equal(asked, 0);
    await gate.transaction(me, withdraw, opts);
    assert.equal(asked, 1, 'a second withdrawal under the same confirmation asks');
  });

  void it('asks ONE sheet for a batch of calls, listing each, and lets a planned batch of a confirmed action through', async () => {
    const shown: SignRequest[] = [];
    const gate = createGate({ confirm: async (r) => (shown.push(r), true), accountOf: async (a) => ({ kind: 'sub-wallet', address: a.address, index: 0, label: 'Trading' }) });
    const account = { address: deriveAccount(PHRASE, 'subWallet', 0).address };
    const usdc = getAddress(ASSETS.USDC.underlying);
    const cUsdc = getAddress(ASSETS.USDC.confidential);
    const approve = { address: usdc, abi: erc20Abi, functionName: 'approve', args: [cUsdc, 5n] } as const;
    const wrap = { address: cUsdc, abi: confidentialAssetAbi, functionName: 'wrap', args: [account.address, 5n] } as const;
    const intent: SignIntent = { title: 'Make 5 USDC private', steps: [{ label: 'Allow', functionName: 'approve', optional: true }, { label: 'Wrap', functionName: 'wrap' }] };
    const networkFee = { payer: 'account', token: 'USDC', amount: 1n, max: 2n, usd: 0, text: 'About 0.01 USDC from Trading', detail: '', estimate: true, gas: 1n, transactions: 1 } as const;
    await gate.batch(account, [approve, wrap], { intent }, { networkFee });
    assert.equal(shown.length, 1);
    const r = shown[0]!;
    assert.deepEqual(r.calls!.map((c) => [c.contract.address, c.functionName]), [[usdc, 'approve'], [cUsdc, 'wrap']]);
    assert.equal(r.functionName, 'wrap', 'the main call is the last one that is not an approval');
    assert.equal(r.networkFee?.text, 'About 0.01 USDC from Trading');
    assert.equal(r.planned, true);
    // The plan is used up: the same calls again ask again.
    await gate.batch(account, [approve, wrap], { intent });
    assert.equal(shown.length, 2);
    assert.equal(shown[1]!.planned, false);
    // A follow-up the user already confirmed (a relay unwrap) goes through without a sheet.
    await gate.batch(account, [wrap], followUp('Unwrap', { label: 'Wrap', functionName: 'wrap' }));
    assert.equal(shown.length, 2);
    // A raw call (a website's) is listed with its data.
    await gate.batch(account, [{ address: VIEWER, data: '0x12345678', value: 3n }]);
    assert.equal(shown[2]!.calls![0]!.data, '0x12345678');
    assert.equal(shown[2]!.value, 3n);
    const no = createGate({ confirm: async () => false, accountOf: async (a) => ({ kind: 'other', address: a.address }) });
    await assert.rejects(no.batch(account, [wrap]), UserRejectedError);
  });

  void it('asks in demo mode with the same requests, and changes nothing on a cancel', async () => {
    const asked: SignRequest[] = [];
    let answer = false;
    const snap = createMockSnap({ mockSpeed: 0, confirm: async (r) => (asked.push(r), answer) });
    await snap.keys.create('correct horse');
    const before = (await snap.balances.private()).find((b) => b.asset === 'USDC')!.amount;
    const to = getAddress('0x000000000000000000000000000000000000dEaD');
    await assert.rejects(snap.payments.send('USDC', to, 5_000_000n), UserRejectedError);
    assert.equal((await snap.balances.private()).find((b) => b.asset === 'USDC')!.amount, before, 'nothing moved');
    const r = asked[0]!;
    assert.equal(r.contract?.name, 'cUSDC');
    assert.equal(r.functionName, 'confidentialTransfer');
    assert.deepEqual(r.args, [
      { name: 'to', value: to },
      { name: 'encryptedAmount', value: 'hidden amount' },
      { name: 'inputProof', value: 'proof for the hidden values (made after you confirm)' },
    ]);

    // Shield plans two signatures: one sheet.
    answer = true;
    asked.length = 0;
    const intent: SignIntent = { title: 'Shield 5 USDC', steps: [{ label: 'Allow', functionName: 'approve', optional: true }, { label: 'Shield', functionName: 'wrap' }] };
    await snap.payments.shield('USDC', 5_000_000n, { intent });
    assert.equal(asked.length, 1);
    assert.equal(asked[0]!.functionName, 'approve');
  });

  void it("asks before a website's signature unless its own sheet already did", async () => {
    const asked: SignRequest[] = [];
    let answer = false;
    const account = deriveAccount(PHRASE, 'subWallet', 3);
    const gate = createGate({ confirm: async (r) => (asked.push(r), answer), accountOf: async (a) => ({ kind: 'sub-wallet', address: a.address, index: 3, website: 'https://a.example' }) });
    const offline = new Proxy({}, { get: () => () => Promise.reject(new Error('no network in this test')) }) as unknown as PublicClient;
    const signer = signerFor(account, offline, gate);
    await assert.rejects(signer.signMessage('Sign in'), UserRejectedError);
    assert.equal(asked[0]!.kind, 'message');
    assert.equal(asked[0]!.message, 'Sign in');
    answer = true;
    const pre = { intent: { title: 'a.example asks you to sign a message', preConfirmed: true, steps: [{ label: 'Sign', kind: 'message' as const }] } };
    await signer.signMessage('Sign in', pre);
    assert.equal(asked.length, 1, 'no second sheet for a request the website sheet confirmed');
  });

  void it("keeps websites' reads out of the wallet's JSON-RPC batches", async () => {
    const { live, rpc } = await liveWith();
    await Promise.all([live.siteClient.getBlockNumber({ cacheTime: 0 }), live.siteClient.getGasPrice()]);
    assert.equal(rpc.bodies.length, 2);
    assert.ok(rpc.bodies.every((b) => !Array.isArray(b)), 'one request per HTTP call');
    rpc.bodies.length = 0;
    await Promise.all([live.publicClient.getBlockNumber({ cacheTime: 0 }), live.publicClient.getGasPrice()]);
    assert.equal(rpc.bodies.length, 1, "the wallet's own reads are still batched");
  });
});
