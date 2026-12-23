// The gas station (automatic gas in the shared write path, demo gas account), on-demand funding (fundAndWait's
// progress, the small-crowd choice, ensureFunds) and main-account mode for in-app platforms. The live core runs
// against a fake JSON-RPC endpoint and a fake backend: no network.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { decodeFunctionData, encodeFunctionResult, getAddress, keccak256, multicall3Abi, parseAbi, parseEther, recoverTypedDataAddress, toHex, type Hex, type PublicClient } from 'viem';

import { GasAccountEmptyError, RelayHeldError, type RelayStatus, type RelayTicket, type SignRequest } from '../src/api.ts';
import { ZAMA_ACL } from '../src/chain.ts';
import { createGate } from '../src/confirm.ts';
import { fundAndWaitWith, fundingDeposit } from '../src/funding.ts';
import { gasDripTyped, MainGasError, refOfAccount } from '../src/gas.ts';
import { createKeys, deriveAccount, memoryStore } from '../src/keys.ts';
import { aclAbi } from '../src/live/access.ts';
import type { LiveModuleDeps } from '../src/live/deps.ts';
import { createLive } from '../src/live/index.ts';
import { createMockSnap } from '../src/mock-entry.ts';
import { createProtocolContext } from '../src/protocols/context.ts';
import { MAIN_ACCOUNT } from '../src/protocols/types.ts';

// The standard Hardhat test phrase: public, never use it for real funds.
const PHRASE = 'test test test test test test test test test test test junk';
const VIEWER = getAddress('0x1111111111111111111111111111111111111111');
const STATION = getAddress('0x2222222222222222222222222222222222222222');
const BACKEND = 'https://api.test';
const DRIP_HASH = `0x${'ee'.repeat(32)}` as Hex;

const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';
const ethBalanceAbi = parseAbi(['function getEthBalance(address) view returns (uint256)']);

type Rpc = { id: number; method: string; params: unknown[] };

/** A fake BNB testnet RPC and SNAP! backend: answers what a write and a drip need, and logs every request in order. */
function fakeNetwork(opts: { balance: bigint; gasAccount?: 'ok' | 'empty' | 'enough' }) {
  const events: string[] = [];
  const drips: Record<string, unknown>[] = [];
  const answer = (r: Rpc): unknown => {
    events.push(`rpc:${r.method}`);
    switch (r.method) {
      case 'eth_chainId':
        return '0x61';
      case 'eth_gasPrice':
        return toHex(1_000_000_000n);
      case 'eth_feeHistory':
        // Recent blocks took 0.2 gwei: the wallet offers 0.22 (gasPrice.ts), not twice eth_gasPrice.
        return { oldestBlock: '0x1', baseFeePerGas: Array(21).fill('0x0'), gasUsedRatio: Array(20).fill(0.1), reward: Array(20).fill([toHex(200_000_000n)]) };
      case 'eth_estimateGas':
        return toHex(150_000n);
      case 'eth_getBalance':
        return toHex(opts.balance);
      case 'eth_call': {
        // The main account's balance rides in a Multicall3 call (getEthBalance), batched with its other reads.
        const call = r.params[0] as { to: string; data: Hex };
        if (call.to.toLowerCase() === MULTICALL3) {
          events.push('rpc:getEthBalance');
          const { args } = decodeFunctionData({ abi: multicall3Abi, data: call.data });
          const calls = (args[0] as readonly { callData: Hex }[]).map(() => ({ success: true, returnData: encodeFunctionResult({ abi: ethBalanceAbi, functionName: 'getEthBalance', result: opts.balance }) }));
          return encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result: calls });
        }
        return encodeFunctionResult({ abi: aclAbi, functionName: 'multicall', result: [] });
      }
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
          status: '0x1', logs: [], blockNumber: '0x10', blockHash: `0x${'ab'.repeat(32)}`, transactionHash: r.params[0],
          transactionIndex: '0x0', from: VIEWER, to: ZAMA_ACL, cumulativeGasUsed: '0x1', gasUsed: '0x1', effectiveGasPrice: '0x1',
          logsBloom: `0x${'00'.repeat(256)}`, type: '0x0', contractAddress: null,
        };
      default:
        throw new Error(`unexpected ${r.method}`);
    }
  };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetch = (async (url: string, init?: { body?: string }) => {
    if (url.startsWith(BACKEND)) {
      const path = url.slice(BACKEND.length);
      events.push(`backend:${path}`);
      if (path === '/gas/info') return json({ station: STATION, feeBps: 500, minTopUp: '1000000', maxDripWei: parseEther('0.005').toString(), bnbUsd: 600 });
      if (path === '/gas/drip') {
        const body = JSON.parse(init!.body!) as Record<string, unknown>;
        drips.push(body);
        if (opts.gasAccount === 'empty') return json({ error: 'Your gas account is too low for this network fee: top up your gas account or add BNB' }, 402);
        if (opts.gasAccount === 'enough') return json({ hash: null, sentWei: '0', cost: '0', balance: '2400000' });
        return json({ hash: DRIP_HASH, sentWei: body.wantWei, cost: '300000', balance: '2100000' });
      }
      return json({ error: 'not found' }, 404);
    }
    const body = JSON.parse(init!.body!) as Rpc | Rpc[];
    const one = (r: Rpc) =>
      r.method === 'eth_fillTransaction'
        ? { jsonrpc: '2.0', id: r.id, error: { code: -32601, message: 'the method eth_fillTransaction does not exist' } }
        : { jsonrpc: '2.0', id: r.id, result: answer(r) };
    return json(Array.isArray(body) ? body.map(one) : one(body));
  }) as unknown as typeof globalThis.fetch;
  return { fetch, events, drips };
}

async function liveWith(net: ReturnType<typeof fakeNetwork>, autoGas: boolean | (() => boolean), confirm?: (r: SignRequest) => Promise<boolean>) {
  const store = memoryStore();
  const keys = createKeys(store);
  await keys.restore(PHRASE, 'pass1234');
  const live = createLive({ config: { mode: 'live', fetch: net.fetch, rpcUrl: 'https://rpc.test', backendUrl: BACKEND, autoGas, confirm }, session: () => keys.session(), store });
  return { live, keys };
}

/** 150,000 gas at the price offered: recent blocks' 0.2 gwei x 1.1 (was twice the quoted 1 gwei). */
const FEE = 150_000n * 220_000_000n;

void describe('automatic gas from the gas account', () => {
  void it('drips BNB to an account short of 1.1x the fee (up to 1.25x, no more), after the sheet and before sending, with one sheet', async () => {
    const net = fakeNetwork({ balance: FEE });
    const asked: SignRequest[] = [];
    const { live, keys } = await liveWith(net, true, async (r) => (asked.push(r), true));
    await live.access.grant(VIEWER, 7);

    // One sheet: the transaction's, saying the fee comes from the gas account. The drip itself asks nothing more.
    assert.equal(asked.length, 1);
    assert.equal(asked[0]!.kind, 'transaction');
    assert.deepEqual(asked[0]!.gasAccount, { wei: (FEE * 5n) / 4n - FEE });
    assert.match(asked[0]!.notes!.join(' '), /comes from your gas account/);

    // The drip: signed by the main account for itself, topping it up to 1.25x the fee (DRIP_TARGET; was 2x).
    assert.equal(net.drips.length, 1);
    const d = net.drips[0]!;
    assert.equal(d.main, keys.address());
    assert.equal(d.to, keys.address());
    assert.equal(d.wantWei, ((FEE * 5n) / 4n).toString());
    assert.equal(typeof d.deadline, 'number');
    const signer = await recoverTypedDataAddress({
      ...gasDripTyped({ main: d.main as Hex, to: d.to as Hex, wantWei: BigInt(d.wantWei as string), nonce: BigInt(d.nonce as string), deadline: BigInt(d.deadline as number) }),
      signature: d.signature as Hex,
    });
    assert.equal(signer, keys.address());

    // In order: the drip, its receipt on the wallet's own RPC, then the transaction.
    const drip = net.events.indexOf('backend:/gas/drip');
    const sent = net.events.indexOf('rpc:eth_sendRawTransaction');
    assert.ok(drip >= 0 && sent > drip, 'the drip comes before the transaction');
    assert.ok(net.events.slice(drip, sent).includes('rpc:eth_getTransactionReceipt'), "the drip's receipt is awaited first");
  });

  void it('does nothing extra when the account holds enough BNB, or when the setting is off', async () => {
    const rich = fakeNetwork({ balance: parseEther('1') });
    await (await liveWith(rich, true)).live.access.grant(VIEWER, 7);
    assert.equal(rich.drips.length, 0);
    assert.ok(rich.events.includes('rpc:getEthBalance'), 'the balance was checked');
    assert.ok(rich.events.includes('rpc:eth_sendRawTransaction'));

    let on = false;
    const off = fakeNetwork({ balance: 0n });
    await (await liveWith(off, () => on)).live.access.grant(VIEWER, 7);
    assert.equal(off.drips.length, 0);
    assert.ok(!off.events.includes('rpc:getEthBalance') && !off.events.includes('rpc:eth_getBalance'), 'no balance read while the setting is off');

    // The switch is read before each transaction: turned on, the next one drips.
    on = true;
    const later = fakeNetwork({ balance: 0n });
    const { live } = await liveWith(later, () => on);
    await live.access.grant(VIEWER, 7);
    assert.equal(later.drips.length, 1);
  });

  void it('fails clearly, with nothing sent, when the gas account is empty', async () => {
    const net = fakeNetwork({ balance: 0n, gasAccount: 'empty' });
    const { live } = await liveWith(net, true, async () => true);
    // The station's answer, and what was (not) sent: never a silent wait.
    await assert.rejects(live.access.grant(VIEWER, 7), (e: unknown) => e instanceof MainGasError && /Top up your gas account or add BNB/.test(e.message) && /Nothing was sent/.test(e.message));
    assert.ok(!net.events.includes('rpc:eth_sendRawTransaction'), 'nothing was sent');
  });

  void it('goes ahead when the station cannot help but the account holds the fee itself', async () => {
    const net = fakeNetwork({ balance: (FEE * 21n) / 20n, gasAccount: 'empty' });
    const { live } = await liveWith(net, true, async () => true);
    await live.access.grant(VIEWER, 7);
    assert.equal(net.drips.length, 1, 'the drip was asked for');
    assert.ok(net.events.includes('rpc:eth_sendRawTransaction'), 'and the transaction went out anyway');
  });

  void it('puts the gas-account note on a sheet asked ahead of the encryption when the account is low', async () => {
    const asked: SignRequest[] = [];
    const call = { address: VIEWER, abi: aclAbi, functionName: 'multicall', args: [[]] } as const;
    const low = createGate({
      confirm: async (r) => (asked.push(r), true),
      accountOf: async (a) => ({ kind: 'main', address: getAddress(a.address) }),
      gasExtra: async () => ({ gasAccount: { wei: 5n }, notes: ['from the gas account'] }),
    });
    await low.ahead({ address: VIEWER }, call, undefined, { notes: ['the action\'s own note'] });
    assert.deepEqual(asked[0]!.gasAccount, { wei: 5n });
    assert.deepEqual(asked[0]!.notes, ['from the gas account', "the action's own note"]);
    // A failed read shows the sheet without the note.
    const failing = createGate({ confirm: async (r) => (asked.push(r), true), accountOf: async (a) => ({ kind: 'main', address: getAddress(a.address) }), gasExtra: () => Promise.reject(new Error('offline')) });
    await failing.ahead({ address: VIEWER }, call);
    assert.equal(asked[1]!.gasAccount, undefined);
  });

  void it('asks for a drip on its own as "Network fee from your gas account"', async () => {
    const net = fakeNetwork({ balance: 0n });
    const asked: SignRequest[] = [];
    const { live } = await liveWith(net, false, async (r) => (asked.push(r), true));
    const res = await live.gas.ensureGas({ kind: 'subWallet', index: 2 }, parseEther('0.001'));
    assert.equal(res.toppedUp, true);
    assert.equal(res.hash, DRIP_HASH);
    assert.equal(res.costUsd, 0.3);
    assert.equal(asked.length, 1);
    assert.equal(asked[0]!.intent?.title, 'Network fee from your gas account');
    assert.equal(asked[0]!.kind, 'typed-data');
    assert.equal(asked[0]!.functionName, 'GasDrip');
    assert.equal(asked[0]!.account.kind, 'main');
    assert.equal(net.drips[0]!.to, await subWalletAddress(2));
  });
});

void it('drips to the account that signs: main, a sub-wallet or a receive address, never anyone else', () => {
  const main = deriveAccount(PHRASE, 'main');
  assert.deepEqual(refOfAccount(main.address, main), { kind: 'main' });
  assert.deepEqual(refOfAccount(main.address, deriveAccount(PHRASE, 'subWallet', 3)), { kind: 'subWallet', index: 3 });
  assert.deepEqual(refOfAccount(main.address, deriveAccount(PHRASE, 'receive', 1)), { kind: 'receive', index: 1 });
  assert.equal(refOfAccount(main.address, { address: VIEWER }), undefined);
});

void it("takes the station's 'already enough' answer (no hash) as nothing sent", async () => {
  const net = fakeNetwork({ balance: 0n, gasAccount: 'enough' });
  const { live } = await liveWith(net, false);
  assert.deepEqual(await live.gas.ensureGas({ kind: 'main' }, parseEther('0.001')), { toppedUp: false, balanceUsd: 2.4 });
});

async function subWalletAddress(i: number) {
  const keys = createKeys(memoryStore());
  await keys.restore(PHRASE, 'pass1234');
  return keys.session().subWallet(i).address;
}

void describe('on-demand funding', () => {
  const ticket: RelayTicket = { id: 't1', direction: 'to-sub-wallet', subWallet: 0, asset: 'USDC', amount: 10_000_000n, createdAt: 0 };
  /** A relay that walks through `statuses`, one per check (a thrown Error is a failed read). */
  function relayOf(statuses: (RelayStatus | Error)[]) {
    const accepted: string[] = [];
    let n = 0;
    return {
      accepted,
      api: {
        fund: async () => ticket,
        async relayStatus() {
          const s = statuses[Math.min(n++, statuses.length - 1)]!;
          if (s instanceof Error) throw s;
          return s;
        },
        acceptSmallCrowd: async (t: RelayTicket) => void accepted.push(t.id),
      },
    };
  }
  const noWait = async () => {};

  void it('reports every relay step, offers the small-crowd choice once, and resolves when the funds arrive', async () => {
    const { api, accepted } = relayOf([
      { state: 'depositing' },
      new Error('mixnet hiccup'),
      { state: 'waiting-bucket', bucketFill: { have: 5, need: 8 } },
      { state: 'waiting-bucket', bucketFill: { have: 8, need: 8 }, crowd: { have: 2, need: 3 } },
      { state: 'waiting-delay', readyAt: Date.now() },
      { state: 'withdrawing' },
      { state: 'unwrapping' },
      { state: 'done' },
    ]);
    const seen: string[] = [];
    const details: string[] = [];
    let offered = 0;
    const res = await fundAndWaitWith(api, noWait, 10, 0, 'USDC', 10_000_000n, {
      onStatus: (s) => seen.push(s.state),
      onProgress: (p) => p.detail && details.push(`${p.step}: ${p.detail}`),
      onSmallCrowd: async (s) => (offered++, assert.deepEqual(s.crowd, { have: 2, need: 3 }), true),
    });
    assert.equal(res.status.state, 'done');
    assert.equal(res.ticket, ticket);
    assert.deepEqual(seen, ['depositing', 'waiting-bucket', 'waiting-bucket', 'waiting-delay', 'withdrawing', 'unwrapping', 'done']);
    assert.equal(offered, 1);
    assert.deepEqual(accepted, ['t1']);
    assert.ok(details.includes('waiting-relay: Waiting for the relay batch to fill: 5 of 8 deposits'));
    assert.ok(details.some((d) => d.startsWith('unwrapping:')));
  });

  void it('stops with RelayHeldError when the crowd is too small and nobody accepts it, and on a failed transfer', async () => {
    const small: RelayStatus = { state: 'waiting-bucket', bucketFill: { have: 8, need: 8 }, crowd: { have: 1, need: 3 } };
    await assert.rejects(fundAndWaitWith(relayOf([small]).api, noWait, 10, 0, 'USDC', 1n), RelayHeldError);
    const declined = relayOf([small]);
    await assert.rejects(fundAndWaitWith(declined.api, noWait, 10, 0, 'USDC', 1n, { onSmallCrowd: () => false }), RelayHeldError);
    assert.deepEqual(declined.accepted, []);
    await assert.rejects(fundAndWaitWith(relayOf([{ state: 'failed', detail: 'The deposit never reached the chain' }]).api, noWait, 10, 0, 'USDC', 1n), /never reached the chain/);
  });

  void it('sizes a top-up: shortfall, buffer and fee, in whole units, at least what the relay accepts', () => {
    assert.equal(fundingDeposit('USDC', 0n, 1_000_000n, 6_000_000n), 0n);
    // 3.2 short + 0.5 buffer + 1 fee = 4.7, rounded up to 5, raised to the relay's least of 6.
    assert.equal(fundingDeposit('USDC', 3_200_000n, 1_000_000n, 6_000_000n), 6_000_000n);
    // 100 short + 2 (2%) + 1 fee = 103.
    assert.equal(fundingDeposit('USDC', 100_000_000n, 1_000_000n, 6_000_000n), 103_000_000n);
  });

  void it('demo mode: ensureFunds tops a sub-wallet up through the relay quickly, and only when short', async () => {
    const asked: SignRequest[] = [];
    const snap = createMockSnap({ mockSpeed: 0, confirm: async (r) => (asked.push(r), true) });
    await snap.keys.create('correct horse');
    const plan = await snap.protocols.planFunding(2, 'USDC', 200_000_000n);
    assert.deepEqual([plan.have, plan.shortfall, plan.deposit], [150_000_000n, 50_000_000n, 52_000_000n]);
    // 50 short + 1 (2%) + the relay's 1 USDC fee: 51 arrives.
    const states: string[] = [];
    const res = await snap.protocols.ensureFunds(2, 'USDC', 200_000_000n, { onStatus: (s) => states.push(s.state) });
    assert.equal(res.funded, true);
    assert.equal(states.at(-1), 'done');
    assert.equal(asked.length, 1, 'one sheet: the relay deposit');
    assert.match(asked[0]!.intent!.title, /^Top up account 3 privately with 52 USDC/);
    const sub = (await snap.subWallets.list()).find((w) => w.index === 2)!;
    assert.equal(sub.balances.find((b) => b.asset === 'USDC')!.amount, 201_000_000n);
    assert.equal((await snap.protocols.ensureFunds(2, 'USDC', 200_000_000n)).funded, false, 'enough now: nothing moves');
    await assert.rejects(snap.protocols.ensureFunds(MAIN_ACCOUNT, 'USDC', 1n), /main account/);
  });
});

void describe('main-account mode for platforms', () => {
  void it('the live context acts as the main account for MAIN_ACCOUNT, and the sheet names it', async () => {
    const keys = createKeys(memoryStore());
    await keys.restore(PHRASE, 'pass1234');
    const main = keys.session().main;
    const writes: string[] = [];
    const asked: SignRequest[] = [];
    const gate = createGate({
      confirm: async (r) => (asked.push(r), true),
      accountOf: async (a) => (a.address === main.address ? { kind: 'main', address: a.address } : { kind: 'sub-wallet', address: a.address, index: 0 }),
    });
    const offline = new Proxy({}, { get: () => () => Promise.reject(new Error('no network in this test')) }) as unknown as PublicClient;
    const deps = {
      session: () => keys.session(), gate, publicClient: offline, soloClient: offline, fetch: globalThis.fetch,
      write: async (account: { address: string }) => (writes.push(account.address), { hash: DRIP_HASH }),
    } as unknown as LiveModuleDeps;
    const funding = { planFunding: () => Promise.reject(new Error('unused')), fundAndWait: () => Promise.reject(new Error('unused')) };
    const ctx = createProtocolContext(deps, 'pancakeswap', funding);

    assert.equal(ctx.address(MAIN_ACCOUNT), main.address);
    assert.equal(ctx.address(0), keys.session().subWallet(0).address);
    await ctx.send(MAIN_ACCOUNT, { address: VIEWER, abi: aclAbi, functionName: 'multicall', args: [[]] });
    assert.deepEqual(writes, [main.address]);
    await ctx.signMessage(MAIN_ACCOUNT, 'Sign in');
    assert.equal(asked[0]!.account.kind, 'main');
    // Marked public, so the sheet says "Main account (public)"; a sub-wallet's signature isn't.
    assert.equal(asked[0]!.account.kind === 'main' && asked[0]!.account.public, true);
    await ctx.signMessage(0, 'Sign in');
    assert.equal(asked[1]!.account.kind, 'sub-wallet');
    assert.equal((asked[1]!.account as { public?: boolean }).public, undefined);
    // Its own agent key, different from every sub-wallet's.
    assert.notEqual(ctx.agent(MAIN_ACCOUNT).address, ctx.agent(0).address);
    assert.throws(() => ctx.address(-2), /No such account/);
    await assert.rejects(ctx.ensureFunds(MAIN_ACCOUNT, 'USDC', 1n), /main account/);
  });

  void it('demo mode: a platform reads and spends the main account\'s public balances, signed as the main account', async () => {
    const asked: SignRequest[] = [];
    const snap = createMockSnap({ mockSpeed: 0, confirm: async (r) => (asked.push(r), true) });
    await snap.keys.create('correct horse');
    const state = await snap.protocols.get('pancakeswap').state(MAIN_ACCOUNT);
    assert.equal(state.address, snap.keys.address());
    const usdc = state.balances.find((b) => b.symbol === 'USDC')!;
    assert.equal(usdc.amount, 120_000_000n, "the demo main account's public USDC");
    const bnb = state.balances.find((b) => b.symbol === 'BNB')!;
    assert.equal(bnb.amount, parseEther('0.21'), "and its public BNB");
  });

  void it('demo mode: the gas account drips to a sub-wallet and refuses what it cannot cover', async () => {
    const asked: SignRequest[] = [];
    const snap = createMockSnap({ mockSpeed: 0, autoGas: true, confirm: async (r) => (asked.push(r), true) });
    await snap.keys.create('correct horse');
    const before = await snap.gas.account();
    assert.equal(before.balanceUsd, 2.4);
    const fresh = await snap.subWallets.create('New', 'pancakeswap');
    const res = await snap.gas.ensureGas({ kind: 'subWallet', index: fresh.index }, parseEther('0.0006'));
    assert.equal(res.toppedUp, true);
    assert.equal(res.sentWei, parseEther('0.0006'));
    assert.equal(asked.at(-1)!.intent?.title, 'Network fee from your gas account');
    assert.equal((await snap.subWallets.list()).find((w) => w.index === fresh.index)!.gas, parseEther('0.0006'));
    const after = await snap.gas.account();
    assert.ok(after.balanceUsd < 2.4);
    assert.deepEqual(after.history[0]!.account, { kind: 'subWallet', index: fresh.index, label: 'New' });
    // Already enough: nothing signed.
    const n = asked.length;
    assert.equal((await snap.gas.ensureGas({ kind: 'subWallet', index: fresh.index }, parseEther('0.0001'))).toppedUp, false);
    assert.equal(asked.length, n);
    // The most one drip sends costs more than is left.
    await assert.rejects(snap.gas.ensureGas({ kind: 'subWallet', index: fresh.index }, parseEther('1')), GasAccountEmptyError);
    // A top-up refills it from the private balance.
    const top = await snap.gas.topUp(5_000_000n);
    assert.equal(top.credited, true);
    assert.ok(top.balanceUsd! > 5);
  });
});
