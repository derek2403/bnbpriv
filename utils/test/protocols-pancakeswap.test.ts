// PancakeSwap inside SNAP!: the live adapter against a fake chain (no network), the shared math, and the demo adapter
// through the mock core with its confirmation sheet.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { getAddress, maxUint256, zeroAddress, type Address, type PublicClient } from 'viem';

import { UserRejectedError, type SignRequest } from '../src/api.ts';
import { ASSETS } from '../src/chain.ts';
import { createMockSnap } from '../src/mock-entry.ts';
import { PANCAKE_TESTNET_TOKENS, PANCAKE_V2_FEE_BPS, PCS, USDC, V2_FARMS, WBNB, fullRange, lpMinted, rangeAround, snapTokens, v2Out, v3Amounts, v3Pair } from '../src/protocols/pancakeswap-data.ts';
import { GAS_RESERVE_WEI, candidatePaths, checkSettings, createPancakeSwap, pancakeState, rewardText, swapError } from '../src/protocols/pancakeswap.ts';
import type { ProtocolContext, SubWalletCall } from '../src/protocols/types.ts';

const ME = getAddress('0x00000000000000000000000000000000000000a1');
const tokenOf = (id: string) => PANCAKE_TESTNET_TOKENS.find((t) => t.id === id)!.address!;
const CAKE = tokenOf('CAKE');
const OLDCAKE = tokenOf('CAKE.old');
const NVDA = getAddress(ASSETS.NVDA!.underlying);
const PAIR_CAKE_WBNB = getAddress('0x00000000000000000000000000000000000000c1');
const MC3 = getAddress('0xca11bde05977b3631167028862be2a173976ca11');
/** A pasted token whose balanceOf reverts. */
const BROKEN = getAddress('0x00000000000000000000000000000000000000d1');
const FARM_PAIR = V2_FARMS[0]!.pair;

const sorted = (a: string, b: string) => (a.toLowerCase() < b.toLowerCase() ? [a, b] : [b, a]);

/**
 * A fake chain: balances and allowances per token, v2 pairs USDC/WBNB, USDC/NVDA, CAKE/WBNB and the farm's
 * CAKE.old/WBNB (1:1 less 0.2% per hop, or shallow with `impact`), a v3 quoter that beats v2 by `v3Better`.
 */
function fake(opts: { balances?: Record<string, bigint>; allowances?: Record<string, bigint>; impact?: boolean; v3Better?: boolean; lp?: bigint; gasless?: boolean } = {}) {
  const balances: Record<string, bigint> = { native: 10n ** 16n, [USDC]: 100_000_000n, ...opts.balances };
  const allowances: Record<string, bigint> = { ...opts.allowances };
  const pairs: Record<string, Address> = {
    [sorted(USDC, WBNB).join()]: getAddress('0x00000000000000000000000000000000000000b1'),
    [sorted(USDC, NVDA).join()]: getAddress('0x00000000000000000000000000000000000000b2'),
    [sorted(CAKE, WBNB).join()]: PAIR_CAKE_WBNB,
    [sorted(OLDCAKE, WBNB).join()]: FARM_PAIR,
  };
  const hasPair = (a: string, b: string) => !!pairs[sorted(a, b).join()];
  const pairTokens = Object.fromEntries(Object.entries(pairs).map(([k, v]) => [v, k.split(',')]));
  const staked: Record<number, bigint> = {};
  const sent: SubWalletCall[] = [];
  /** Each ctx.sendCalls: the calls of one transaction. */
  const batches: SubWalletCall[][] = [];
  const reads: string[] = [];
  const multicalls: { address: string; functionName: string; args?: readonly unknown[] }[][] = [];
  /** The public route (ctx.sharedClient): its own logs. */
  const sharedReads: string[] = [];
  const sharedMulticalls: { address: string; functionName: string; args?: readonly unknown[] }[][] = [];
  /**
   * Swap pools as reserves, for the device's own math: deep 1:1 (the router's 0.25% a hop), or shallow with `impact`.
   * The account route keeps answering the liquidity tests' 1:2 pool.
   */
  const poolReserves = (): readonly [bigint, bigint, number] => (opts.impact ? [10n ** 9n, 10n ** 9n, 0] : [10n ** 30n, 10n ** 30n, 0]);
  async function answer(a: { address: string; functionName: string; args?: readonly unknown[] }, kind: 'account' | 'shared'): Promise<unknown> {
      const args = (a.args ?? []) as unknown[];
      switch (a.functionName) {
        case 'balanceOf':
          if (a.address === PCS.positions || a.address === PCS.masterChefV3) return 0n;
          if (pairTokens[a.address]) return a.address === FARM_PAIR && args[0] === PCS.masterChefV2 ? 10n ** 20n : (balances[a.address] ?? 0n);
          return balances[a.address] ?? 0n;
        case 'allowance':
          return allowances[`${a.address}:${args[1]}`] ?? 0n;
        case 'getAmountsOut': {
          const [amountIn, path] = args as [bigint, string[]];
          const out = [amountIn];
          for (let i = 1; i < path.length; i++) {
            if (!hasPair(path[i - 1]!, path[i]!)) throw new Error('PancakeLibrary: INVALID_PATH');
            const prev = out[i - 1]!;
            const depth = 10n ** 9n;
            out.push(((opts.impact ? (prev * depth) / (depth + prev) : prev) * 9980n) / 10_000n);
          }
          return out;
        }
        case 'getPair':
          return pairs[sorted(args[0] as string, args[1] as string).join()] ?? zeroAddress;
        case 'getReserves':
          return kind === 'shared' ? poolReserves() : [10n ** 21n, 2n * 10n ** 21n, 0];
        case 'token0':
          return getAddress(pairTokens[a.address]![0]!);
        case 'token1':
          return getAddress(pairTokens[a.address]![1]!);
        case 'totalSupply':
          return 10n ** 21n;
        case 'symbol':
          return 'PASTE';
        case 'name':
          return 'Pasted token';
        case 'decimals':
          return 9;
        case 'cakePerBlock':
          return 4n * 10n ** 18n;
        case 'totalRegularAllocPoint':
          return 1000n;
        case 'poolInfo':
          return [0n, 0n, 1n, 0n, true];
        case 'userInfo':
          return [staked[Number(args[0])] ?? 0n, 0n, 0n];
        case 'pendingCake':
          return 258n;
        default:
          throw new Error(`unexpected read ${a.functionName}`);
      }
  }
  const client: PublicClient = {
    async readContract(a: { address: string; functionName: string; args?: readonly unknown[] }) {
      reads.push(a.functionName);
      return answer(a, 'account');
    },
    async simulateContract(a: { functionName: string; args: [{ amountIn: bigint }] }) {
      reads.push(a.functionName);
      if (!opts.v3Better) throw new Error('no pool');
      return { result: [a.args[0].amountIn * 2n, 0n, 0, 0n] };
    },
    async getBalance() {
      reads.push('getBalance');
      return balances.native!;
    },
    chain: { contracts: { multicall3: { address: MC3 } } },
    // Multicall3 as viem's client.multicall sees it: one eth_call for every contract read.
    async multicall(a: { contracts: { address: string; functionName: string; args?: readonly unknown[] }[]; allowFailure?: boolean }) {
      reads.push('multicall');
      multicalls.push(a.contracts);
      const all = await answers(a, 'account');
      if (a.allowFailure !== false) return all;
      return all.map((r) => {
        if (r.status !== 'success') throw r.error;
        return r.result;
      });
    },
    async getCode() {
      return '0x6080';
    },
  } as unknown as PublicClient;
  const shared = {
    chain: client.chain,
    async readContract(a: { address: string; functionName: string; args?: readonly unknown[] }) {
      sharedReads.push(a.functionName);
      return answer(a, 'shared');
    },
    async multicall(a: { contracts: { address: string; functionName: string; args?: readonly unknown[] }[]; allowFailure?: boolean }) {
      sharedReads.push('multicall');
      sharedMulticalls.push(a.contracts);
      const all = await answers(a, 'shared');
      if (a.allowFailure !== false) return all;
      return all.map((r) => {
        if (r.status !== 'success') throw r.error;
        return r.result;
      });
    },
    async getCode() {
      sharedReads.push('getCode');
      return '0x6080';
    },
  } as unknown as PublicClient;
  async function answers(a: { contracts: { address: string; functionName: string; args?: readonly unknown[] }[] }, kind: 'account' | 'shared'): Promise<{ status: string; result?: unknown; error?: unknown }[]> {
      return Promise.all(
        a.contracts.map(async (x) => {
          if (x.address === BROKEN) return { status: 'failure', error: new Error('execution reverted') };
          if (x.functionName === 'getEthBalance') return { status: 'success', result: x.address === MC3 && x.args?.[0] === ME ? balances.native! : -1n };
          if (x.functionName === 'quoteExactInputSingle') {
            const amountIn = (x.args![0] as { amountIn: bigint }).amountIn;
            return opts.v3Better ? { status: 'success', result: [amountIn * 2n, 0n, 0, 0n] } : { status: 'failure', error: new Error('no pool') };
          }
          try {
            const result = await answer(x, kind);
            return { status: 'success', result };
          } catch (error) {
            return { status: 'failure', error };
          }
        }),
      );
  }
  const store = new Map<string, unknown>();
  function apply(call: SubWalletCall) {
    sent.push(call);
    if (call.functionName === 'approve') allowances[`${call.address}:${(call.args as [string, bigint])[0]}`] = (call.args as [string, bigint])[1];
    if (call.functionName === 'deposit' && call.address === PCS.masterChefV2) staked[Number((call.args as [bigint])[0])] = (staked[Number((call.args as [bigint])[0])] ?? 0n) + (call.args as [bigint, bigint])[1];
    return { hash: `0x${String(sent.length).padStart(64, '0')}` as `0x${string}` };
  }
  const ctx = {
    key: 'pancakeswap',
    client,
    sharedClient: shared,
    address: () => ME,
    async send(_i: number, call: SubWalletCall) {
      return apply(call);
    },
    async sendCalls(_i: number, calls: SubWalletCall[]) {
      batches.push(calls);
      let hash = '0x' as `0x${string}`;
      for (const call of calls) hash = apply(call).hash;
      return { hash, hashes: [hash] };
    },
    gasless: () => opts.gasless ?? true,
    feeReserve: async (_i: number, token: string) => (token === 'native' && !(opts.gasless ?? true) ? GAS_RESERVE_WEI : 0n),
    store: {
      load: async <T,>(n: string, f: T) => (store.has(n) ? (store.get(n) as T) : f),
      update: async <T,>(n: string, f: T, c: (v: T) => T) => {
        const v = c(store.has(n) ? (store.get(n) as T) : f);
        store.set(n, v);
        return v;
      },
    },
  } as unknown as ProtocolContext;
  return { ctx, sent, batches, reads, multicalls, sharedReads, sharedMulticalls, balances, allowances, staked };
}

describe('PancakeSwap shared math', () => {
  it('lists our assets from ASSETS (USDC, BNB, WBNB first) and PancakeSwap testnet tokens', () => {
    const ids = snapTokens().map((t) => t.id);
    assert.deepEqual(ids.slice(0, 3), ['USDC', 'BNB', 'WBNB']);
    for (const s of Object.keys(ASSETS)) if (s !== 'BNB') assert.ok(ids.includes(s), `${s} is listed`);
    assert.ok(PANCAKE_TESTNET_TOKENS.every((t) => t.testOnly && t.address));
  });

  it('routes through WBNB and USDC hubs without repeating a token', () => {
    const paths = candidatePaths(CAKE, NVDA);
    assert.deepEqual(paths[0], [CAKE, NVDA]);
    assert.ok(paths.some((p) => p.join() === [CAKE, WBNB, USDC, NVDA].join()));
    assert.ok(paths.every((p) => new Set(p).size === p.length));
    assert.equal(candidatePaths(USDC, WBNB).length, 1, 'USDC to WBNB has one path: direct');
  });

  it('computes v2 and v3 amounts the way the contracts do', () => {
    assert.equal(v2Out(1000n, 10_000n, 10_000n), 907n);
    assert.equal(lpMinted(10n ** 18n, 10n ** 18n, 0n, 0n, 0n), 10n ** 18n - 1000n);
    assert.equal(lpMinted(100n, 200n, 1000n, 2000n, 500n), 50n);
    const [lo, hi] = fullRange(2500);
    assert.equal(Math.abs(lo % 50), 0);
    assert.equal(hi, 887_250);
    const [tl, tu] = rangeAround(1, 2500, 20);
    assert.ok(tl < 0 && tu > 0);
    const [a0, a1] = v3Pair(10n ** 18n, 0, 1, tl, tu);
    assert.equal(a0, 10n ** 18n);
    assert.ok(a1 > 10n ** 18n && a1 < 13n * 10n ** 17n, 'a bit more token1: ±20% in price is wider above than below');
    const [x, y] = v3Amounts(1e18, 1, tl, tu);
    assert.ok(x > 0 && y > 0);
    assert.ok(v3Amounts(1e18, 10, tl, tu)[0] === 0, 'above the range: all token1');
  });

  it('checks settings and words dust rewards', () => {
    assert.deepEqual(checkSettings({ slippageBps: 50, deadlineMin: 20 }), { slippageBps: 50, deadlineMin: 20 });
    assert.throws(() => checkSettings({ slippageBps: 6_000, deadlineMin: 20 }), /Slippage/);
    assert.throws(() => checkSettings({ slippageBps: 50, deadlineMin: 0 }), /deadline/);
    assert.equal(rewardText(258n, 'CAKE'), 'a tiny amount of CAKE');
    assert.equal(rewardText(0n, 'CAKE'), 'no CAKE yet');
  });
});

describe('PancakeSwap live adapter', () => {
  it('prices a public agent request without resolving a wallet or reading its balance', async () => {
    const f = fake();
    const pcs = createPancakeSwap({ ...f.ctx, address: () => { throw Error('no wallet permission'); } });
    const q = await pcs.actions.poolQuote({ from: 'USDC', to: 'BNB', amountIn: 5_000_000n });
    assert.ok(q.minOut > 0n);
    assert.ok(f.sharedMulticalls.length);
    assert.equal(f.reads.length + f.multicalls.length, 0);
    assert.ok(!('account' in q) && !('balance' in q));
  });
  it('swaps USDC to CAKE through WBNB: exact approval, minimum out from slippage, unbatched reads', async () => {
    const f = fake();
    const pcs = createPancakeSwap(f.ctx);
    const q = await pcs.actions.quote(0, { from: 'USDC', to: 'CAKE', amountIn: 10_000_000n });
    assert.equal(q.kind, 'v2');
    assert.deepEqual(q.route, ['USDC', 'WBNB', 'CAKE']);
    const r = await pcs.actions.swap(0, { from: 'USDC', to: 'CAKE', amountIn: 10_000_000n, slippageBps: 100, deadlineMin: 5 });
    assert.deepEqual(f.sent.map((c) => c.functionName), ['approve', 'swapExactTokensForTokens']);
    assert.deepEqual(f.sent[0]!.args, [PCS.v2Router, 10_000_000n]);
    const [amountIn, min, path, to, until] = f.sent[1]!.args as [bigint, bigint, string[], string, bigint];
    assert.equal(amountIn, 10_000_000n);
    assert.deepEqual(path, [USDC, WBNB, CAKE]);
    assert.equal(to, ME);
    assert.equal(min, (r.quote.amountOut * 9900n) / 10_000n);
    const left = Number(until) - Date.now() / 1000;
    assert.ok(left > 290 && left <= 300, `deadline ${left}s`);
    assert.match(r.detail!, /^Swapped 10 USDC for about [\d.]+ CAKE$/);
  });

  it('quotes from two requests on two routes, never both in one; swaps in one transaction: [approve, swap]', async () => {
    const f = fake({ v3Better: true, balances: { [CAKE]: 10n ** 18n } });
    const pcs = createPancakeSwap(f.ctx);
    f.reads.length = 0;
    const q = await pcs.actions.quote(0, { from: 'CAKE', to: 'WBNB', amountIn: 10n ** 17n });
    // The account route: one eth_call with the balance and both routers' allowances, naming the account only.
    assert.deepEqual(f.reads, ['multicall']);
    const mine = f.multicalls.at(-1)!;
    assert.ok(mine.some((c) => c.functionName === 'balanceOf') && mine.filter((c) => c.functionName === 'allowance').length === 2);
    assert.ok(!mine.some((c) => c.functionName === 'getAmountsOut' || c.functionName === 'quoteExactInputSingle' || c.functionName === 'getReserves'), 'no pool reads on the account route');
    // The public route: routes and pairs, naming nobody.
    const pub = f.sharedMulticalls[0]!;
    assert.ok(pub.some((c) => c.functionName === 'getAmountsOut') && pub.some((c) => c.functionName === 'quoteExactInputSingle') && pub.some((c) => c.functionName === 'getPair'), 'v2, v3 and the pair addresses in one call');
    assert.ok(f.sharedMulticalls.every((m) => !m.some((c) => c.args?.includes(ME))), 'nothing public names the account');
    assert.equal(q.amountOut, 2n * 10n ** 17n, 'the v3 amountOut, not the quoter\'s gas estimate');
    assert.equal(q.accountPending, false);
    assert.ok(q.at <= Date.now() && q.at > Date.now() - 5_000);
    f.reads.length = 0;
    const r = await pcs.actions.swap(0, { from: 'CAKE', to: 'WBNB', amountIn: 10n ** 17n, quote: q });
    assert.deepEqual(f.reads, [], 'a fresh quote from the panel is reused: no reads before the sheet');
    assert.equal(f.batches.length, 1, 'one transaction');
    assert.deepEqual(f.batches[0]!.map((c) => c.functionName), ['approve', 'exactInputSingle']);
    assert.equal(r.hashes.length, 1);
    // A stale or different quote is not reused: the account is read again (the swap changed it).
    f.reads.length = 0;
    await pcs.actions.swap(0, { from: 'CAKE', to: 'WBNB', amountIn: 10n ** 16n, quote: q });
    assert.deepEqual(f.reads, ['multicall']);
    f.reads.length = 0;
    await pcs.actions.swap(0, { from: 'CAKE', to: 'WBNB', amountIn: 10n ** 17n, quote: { ...q, at: Date.now() - 60_000 } });
    assert.deepEqual(f.reads, ['multicall']);
    f.reads.length = 0;
    await pcs.actions.swap(0, { from: 'CAKE', to: 'WBNB', amountIn: 10n ** 17n, quote: { ...q, account: getAddress('0x00000000000000000000000000000000000000a2') } });
    assert.deepEqual(f.reads, ['multicall'], "another account's quote is not reused");
  });

  it('computes v2 quotes on the device from reserves: another amount within 15 s makes no public request', async () => {
    const f = fake();
    const pcs = createPancakeSwap(f.ctx);
    const first = await pcs.actions.quote(0, { from: 'USDC', to: 'CAKE', amountIn: 10_000_000n });
    await new Promise((r) => setTimeout(r, 0)); // the reserves read the first quote started in the background
    const calls = f.sharedMulticalls.length;
    assert.ok(f.sharedMulticalls.at(-1)!.some((c) => c.functionName === 'getReserves'), 'reserves read once the pairs are known');
    const second = await pcs.actions.quote(0, { from: 'USDC', to: 'CAKE', amountIn: 20_000_000n });
    assert.equal(f.sharedMulticalls.length, calls, 'no public request for the second amount');
    assert.equal(second.kind, 'v2');
    assert.deepEqual(second.path, first.path);
    // Deep 1:1 pools, two hops through WBNB: 0.2% a hop, as the router says.
    assert.deepEqual(second.route, ['USDC', 'WBNB', 'CAKE']);
    assert.equal(second.amountOut, v2Out(v2Out(20_000_000n, 10n ** 30n, 10n ** 30n), 10n ** 30n, 10n ** 30n));
    // The pair addresses are kept for good (the next session reads no getPair).
    const again = createPancakeSwap(f.ctx);
    const before = f.sharedMulticalls.length;
    await again.actions.quote(0, { from: 'USDC', to: 'CAKE', amountIn: 1_000_000n });
    assert.ok(f.sharedMulticalls.slice(before).every((m) => !m.some((c) => c.functionName === 'getPair')));
  });

  it('matches the testnet router: one read of getReserves and getAmountsOut (block 150118160, USDC to WBNB)', () => {
    // token0 is WBNB: USDC in is reserve1. The router answered 2213919936842959 for 1 USDC (0.2%: PANCAKE_V2_FEE_BPS).
    assert.equal(PANCAKE_V2_FEE_BPS, 20);
    assert.equal(v2Out(1_000_000n, 1_067_411_145n, 2_370_112_531_884_609_600n), 2_213_919_936_842_959n);
  });

  it('returns once the public part is in; onAccount brings the balance and allowances (a swap never uses the provisional one)', async () => {
    const f = fake({ balances: { [USDC]: 50_000_000n } });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = f.ctx.client.multicall.bind(f.ctx.client);
    (f.ctx.client as { multicall: unknown }).multicall = async (a: never) => (await gate, slow(a));
    const pcs = createPancakeSwap(f.ctx);
    let done: unknown;
    const q = await pcs.actions.quote(0, { from: 'USDC', to: 'CAKE', amountIn: 10_000_000n }, undefined, { onAccount: (x) => (done = x) });
    assert.equal(q.accountPending, true, 'the route and amount, before the account part');
    assert.ok(q.amountOut > 0n);
    release();
    await new Promise((r) => setTimeout(r, 0));
    const full = done as { accountPending: boolean; balance: bigint; needsApproval: boolean; amountOut: bigint };
    assert.deepEqual([full.accountPending, full.balance, full.needsApproval, full.amountOut], [false, 50_000_000n, true, q.amountOut]);
    // Swapping on the provisional quote completes it first.
    await pcs.actions.swap(0, { from: 'USDC', to: 'CAKE', amountIn: 10_000_000n, quote: q });
    assert.deepEqual(f.sent.map((c) => c.functionName), ['approve', 'swapExactTokensForTokens']);
  });

  it('keeps cancels and "no fee payer" errors as they are, and words a failed batch', async () => {
    const f = fake();
    const named = (name: string, message: string) => Object.assign(new Error(message), { name });
    let fail: Error = named('NoFeePayerError', "Trading can't pay the network fee: add USDC to Trading, or top up your gas account.");
    (f.ctx as { sendCalls: unknown }).sendCalls = async () => {
      throw fail;
    };
    const pcs = createPancakeSwap(f.ctx);
    await assert.rejects(pcs.actions.swap(0, { from: 'USDC', to: 'CAKE', amountIn: 1_000_000n }), (e: Error) => e.name === 'NoFeePayerError' && /can't pay the network fee/.test(e.message));
    fail = new Error('The batch would fail: call 1 reverted: PancakeRouter: INSUFFICIENT_OUTPUT_AMOUNT');
    await assert.rejects(pcs.actions.swap(0, { from: 'USDC', to: 'CAKE', amountIn: 1_000_000n }), /price moved past your slippage/);
    fail = new Error('The batch would fail: call 0 reverted: SomethingOdd()');
    await assert.rejects(pcs.actions.swap(0, { from: 'USDC', to: 'CAKE', amountIn: 1_000_000n }), (e: Error) => e.message === 'SomethingOdd()');
  });

  it('picks a v3 pool when it pays more, and approves the v3 router', async () => {
    const f = fake({ v3Better: true, balances: { [CAKE]: 10n ** 18n } });
    const pcs = createPancakeSwap(f.ctx);
    const q = await pcs.actions.quote(0, { from: 'CAKE', to: 'WBNB', amountIn: 10n ** 17n });
    assert.equal(q.kind, 'v3');
    assert.equal(q.spender, PCS.v3Router);
    await pcs.actions.swap(0, { from: 'CAKE', to: 'WBNB', amountIn: 10n ** 17n });
    assert.deepEqual(f.sent.map((c) => c.functionName), ['approve', 'exactInputSingle']);
    assert.equal(f.sent[0]!.address, CAKE);
    assert.deepEqual((f.sent[0]!.args as unknown[])[0], PCS.v3Router);
    // SNAP!'s USDC has no v3 pools: never quoted there.
    f.reads.length = 0;
    await pcs.actions.quote(0, { from: 'USDC', to: 'CAKE', amountIn: 1_000_000n });
    assert.ok(!f.reads.includes('quoteExactInputSingle'));
  });

  it('wraps, unwraps, keeps a gas reserve for BNB only when the account pays its own fees, and approves unlimited when asked', async () => {
    assert.equal(await createPancakeSwap(fake().ctx).actions.maxIn(0, 'BNB'), 10n ** 16n, 'SNAP! pays the fees: Max is everything');
    const f = fake({ gasless: false, balances: { native: 10n ** 16n, [WBNB]: 10n ** 16n, [NVDA]: 10n ** 18n } });
    const pcs = createPancakeSwap(f.ctx);
    const w = await pcs.actions.quote(0, { from: 'BNB', to: 'WBNB', amountIn: 10n ** 15n });
    assert.equal(w.kind, 'wrap');
    await pcs.actions.swap(0, { from: 'BNB', to: 'WBNB', amountIn: 10n ** 15n });
    await pcs.actions.swap(0, { from: 'WBNB', to: 'BNB', amountIn: 10n ** 15n });
    assert.deepEqual(f.sent.map((c) => c.functionName), ['deposit', 'withdraw']);
    assert.equal(await pcs.actions.maxIn(0, 'BNB'), 10n ** 16n - GAS_RESERVE_WEI);
    await assert.rejects(pcs.actions.swap(0, { from: 'BNB', to: 'USDC', amountIn: 10n ** 16n }), /network fees/);
    await pcs.actions.swap(0, { from: 'NVDA', to: 'USDC', amountIn: 10n ** 17n, approveUnlimited: true });
    assert.deepEqual(f.sent.at(-2)!.args, [PCS.v2Router, maxUint256]);
  });

  it('refuses more than the balance and too much price impact', async () => {
    const f = fake({ impact: true, balances: { [USDC]: 10_000_000_000n } });
    const pcs = createPancakeSwap(f.ctx);
    await assert.rejects(pcs.actions.swap(0, { from: 'NVDA', to: 'USDC', amountIn: 10n ** 15n }), /holds only 0 NVDA/);
    await assert.rejects(pcs.actions.quote(0, { from: 'NVDA', to: 'USDC', amountIn: 1n }), /too small/);
    await assert.rejects(pcs.actions.swap(0, { from: 'USDC', to: 'WBNB', amountIn: 2_000_000_000n }), /too high/);
    assert.equal(f.sent.length, 0);
    await assert.rejects(pcs.actions.quote(0, { from: 'USDC', to: 'USDC', amountIn: 1n }), /two different/);
    await assert.rejects(pcs.actions.quote(0, { from: 'USDC', to: 'BNB', amountIn: 1n, slippageBps: 9_000 }), /Slippage/);
  });

  it('reads a pasted token on chain, warns, and saves it to the list', async () => {
    const f = fake();
    const pcs = createPancakeSwap(f.ctx);
    const paste = '0x00000000000000000000000000000000000000ee';
    const r = await pcs.actions.findToken(paste);
    assert.equal(r.token.symbol, 'PASTE');
    assert.equal(r.token.decimals, 9);
    assert.equal(r.hasPool, false);
    assert.ok(r.warnings.some((w) => /Anyone can deploy/.test(w)));
    await pcs.actions.saveToken(r.token);
    assert.ok((await pcs.actions.tokens()).some((t) => t.id === getAddress(paste)));
    await assert.rejects(pcs.actions.findToken('nope'), /Paste a token/);
  });

  it('adds liquidity with BNB at the pool ratio, then removes it with minimums', async () => {
    const f = fake({ balances: { [CAKE]: 10n ** 19n, [PAIR_CAKE_WBNB]: 0n } });
    const pcs = createPancakeSwap(f.ctx);
    const info = await pcs.actions.pair(0, 'BNB', 'CAKE');
    assert.equal(info.pair, PAIR_CAKE_WBNB);
    await pcs.actions.addLiquidity(0, { a: 'CAKE', b: 'BNB', amountA: 10n ** 15n, slippageBps: 100 });
    const add = f.sent.at(-1)!;
    assert.equal(add.functionName, 'addLiquidityETH');
    const [token, amt, minT, minE] = add.args as [string, bigint, bigint, bigint];
    assert.equal(token, CAKE);
    assert.equal(amt, 10n ** 15n);
    assert.equal(minT, (10n ** 15n * 9900n) / 10_000n);
    assert.ok(add.value! > 0n && minE === (add.value! * 9900n) / 10_000n);
    f.balances[PAIR_CAKE_WBNB] = 10n ** 18n;
    await pcs.actions.removeLiquidity(0, { a: 'CAKE', b: 'BNB', percent: 50 });
    assert.deepEqual(f.sent.slice(-2).map((c) => c.functionName), ['approve', 'removeLiquidityETH']);
    assert.equal((f.sent.at(-1)!.args as [string, bigint])[1], 5n * 10n ** 17n);
    const o = await pcs.actions.overview(0);
    assert.ok(o.lp.some((l) => l.pair === PAIR_CAKE_WBNB), 'the pair is tracked after adding');
  });

  it('stakes LP in the MasterChef v2 farm, harvests and unstakes', async () => {
    const f = fake({ balances: { [FARM_PAIR]: 10n ** 18n } });
    const pcs = createPancakeSwap(f.ctx);
    await pcs.actions.stakeLp(0, 4, 10n ** 18n);
    assert.deepEqual(f.sent.map((c) => [c.functionName, c.address]), [['approve', FARM_PAIR], ['deposit', PCS.masterChefV2]]);
    await pcs.actions.harvestLp(0, 4);
    assert.deepEqual(f.sent.at(-1)!.args, [4n, 0n]);
    const r = await pcs.actions.unstakeLp(0, 4, 10n ** 18n);
    assert.equal(f.sent.at(-1)!.functionName, 'withdraw');
    assert.match(r.detail!, /tiny amount of CAKE\.old/);
    await assert.rejects(pcs.actions.unstakeLp(0, 4, 10n ** 30n), /Enter up to/);
  });

  it('lists the allowances it gave and revokes one', async () => {
    const f = fake({ allowances: { [`${USDC}:${PCS.v2Router}`]: 5n } });
    const pcs = createPancakeSwap(f.ctx);
    const rows = await pcs.actions.approvals(0);
    assert.deepEqual(rows.map((r) => [r.token.symbol, r.spenderName]), [['USDC', 'PancakeSwap v2 router']]);
    await pcs.actions.revoke(0, 'USDC', PCS.v2Router);
    assert.deepEqual(f.sent[0]!.args, [PCS.v2Router, 0n]);
  });

  it('swaps every other token to USDC in one action', async () => {
    const f = fake({ balances: { [CAKE]: 10n ** 17n, [NVDA]: 10n ** 17n } });
    const pcs = createPancakeSwap(f.ctx);
    const r = await pcs.actions.toUsdc(0);
    assert.deepEqual(f.sent.map((c) => c.functionName), ['approve', 'swapExactTokensForTokens', 'approve', 'swapExactTokensForTokens']);
    assert.match(r.detail!, /^Swapped .*CAKE.* for about [\d.,]+ USDC$/);
  });

  it('reads state on the unbatched client with test prices, holdings and a return-funds alert', async () => {
    const f = fake({ balances: { [NVDA]: 2n * 10n ** 18n, [CAKE]: 10n ** 18n } });
    const s = await createPancakeSwap(f.ctx).state(0);
    assert.ok(s.balances.some((b) => b.symbol === 'CAKE' && b.usd == null), 'no USD for PancakeSwap test tokens');
    assert.ok(s.positions.find((p) => p.id === 'token:CAKE')!.rows.some((r) => r.label === 'Test price'));
    assert.ok(!s.positions.find((p) => p.id === 'token:NVDA')!.rows.some((r) => r.label === 'Test price'), "SNAP!'s tokens trade near the oracle: no 'Test price'");
    assert.ok(s.alerts!.some((a) => /^CAKE can't move back privately: swap to USDC or another SNAP! token first/.test(a)), 'CAKE has no relay');
    assert.ok(!s.alerts!.some((a) => /NVDA/.test(a)), 'NVDA goes back through its relay');
    assert.ok(!s.alerts!.some((a) => /Low on BNB/.test(a)), 'no BNB warning when SNAP! pays the fees');
    assert.equal(s.positions.find((p) => p.id === 'token:CAKE')!.note, 'A test token with no real value. No relay for this token: swap it to USDC to move it back');
    assert.equal(s.positions.find((p) => p.id === 'token:NVDA')!.note, 'A test token with no real value');
    const low = await createPancakeSwap(fake({ gasless: false, balances: { native: 10n ** 12n } }).ctx).state(0);
    assert.ok(low.alerts!.some((a) => /^Low on BNB for network fees \(0\.000001 BNB\), and SNAP! can't send for this account right now: try again in a minute, or add BNB to it\.$/.test(a)), low.alerts!.join(' | '));
    // The main account never pays in USDC: BNB, or the gas account with the switch on.
    const mainLow = pancakeState(-1, zeroAddress, [], { lp: [], farms: [], v3: [] } as never, false);
    assert.deepEqual(mainLow.alerts, ['Low on BNB for network fees (0 BNB): add BNB to your main address, or turn on Cover network fees automatically in Profile.']);
  });

  it('reads every token balance in one multicall naming only this sub-wallet', async () => {
    const f = fake({ balances: { [NVDA]: 2n * 10n ** 18n, [CAKE]: 10n ** 18n } });
    const pcs = createPancakeSwap(f.ctx);
    const tokens = await pcs.actions.tokens();
    const s = await pcs.state(0);
    const naming = f.multicalls.filter((m) => m.some((c) => c.args?.includes(ME)));
    assert.equal(naming.length, 1, 'one eth_call for the balances (the others are market-wide prices)');
    const calls = naming[0]!;
    assert.equal(calls.length, tokens.length, 'one entry per token, BNB included');
    assert.ok(tokens.length >= 15);
    assert.ok(calls.every((c) => (c.functionName === 'balanceOf' || c.functionName === 'getEthBalance') && c.args?.length === 1 && c.args[0] === ME), 'every call names this sub-wallet and nothing else');
    assert.ok(!f.reads.includes('getBalance'), 'BNB comes through Multicall3 too');
    assert.equal(s.balances.find((b) => b.symbol === 'BNB')!.amount, 10n ** 16n);
    assert.equal(s.balances.find((b) => b.symbol === 'CAKE')!.amount, 10n ** 18n);
    assert.equal(s.balances.find((b) => b.symbol === 'USDC')!.amount, 100_000_000n);
    f.multicalls.length = 0;
    await pcs.actions.toUsdc(0);
    assert.equal(f.multicalls[0]!.length, tokens.length - 2, 'swap-all reads its balances in one call too (every token but BNB and USDC)');
  });

  it('shows a pasted token whose balanceOf reverts as zero instead of failing the whole panel', async () => {
    const f = fake({ balances: { [CAKE]: 10n ** 18n } });
    const pcs = createPancakeSwap(f.ctx);
    await f.ctx.store.update('tokens', [], () => [{ id: BROKEN, symbol: 'BRK', name: 'Broken', address: BROKEN, decimals: 18, source: 'custom' }]);
    const s = await pcs.state(0);
    assert.equal(s.balances.find((b) => b.symbol === 'CAKE')!.amount, 10n ** 18n);
    assert.ok(!s.balances.some((b) => b.symbol === 'BRK' && b.amount !== 0n));
  });

  it("puts the routers' revert reasons in plain words", () => {
    assert.match(swapError(new Error('PancakeRouter: INSUFFICIENT_OUTPUT_AMOUNT')), /slippage/);
    assert.match(swapError(new Error('Too little received')), /slippage/);
    assert.match(swapError(new Error('PancakeRouter: EXPIRED')), /expired/);
    assert.match(swapError(new Error('TransferHelper: TRANSFER_FROM_FAILED')), /enough of that token/);
  });
});

describe('PancakeSwap demo adapter', () => {
  it('swaps through one confirmation sheet and moves the demo balances', async () => {
    const asked: SignRequest[] = [];
    let answer = true;
    const snap = createMockSnap({ mockSpeed: 0, confirm: async (r) => (asked.push(r), answer) });
    await snap.keys.create('correct horse');
    const pcs = snap.protocols.get('pancakeswap');
    const before = await pcs.state(0);
    const usdc0 = before.balances.find((b) => b.symbol === 'USDC')!.amount;
    assert.ok(usdc0 >= 10_000_000n, 'the demo sub-wallet holds USDC');

    answer = false;
    await assert.rejects(pcs.actions.swap(0, { from: 'USDC', to: 'NVDA', amountIn: 5_000_000n }), UserRejectedError);
    assert.equal((await pcs.state(0)).balances.find((b) => b.symbol === 'USDC')!.amount, usdc0, 'nothing moved');
    assert.match(asked[0]!.intent?.title ?? '', /^Swap 5 USDC for NVDA/);

    answer = true;
    asked.length = 0;
    const r = await pcs.actions.swap(0, { from: 'USDC', to: 'NVDA', amountIn: 5_000_000n });
    assert.equal(r.hashes.length, 1, 'approve and swap in one transaction');
    assert.equal(asked.length, 1, 'one sheet');
    assert.match(asked[0]!.networkFee?.text ?? '', /0\.02 USDC/, 'the demo sponsor takes its fee in USDC');
    const after = await pcs.state(0);
    assert.equal(after.balances.find((b) => b.symbol === 'USDC')!.amount, usdc0 - 5_000_000n - 20_000n, 'the swap plus the 0.02 USDC network fee');
    assert.ok(!after.alerts?.some((x) => /Low on BNB|Only USDC/.test(x)), 'no BNB warning, no "only USDC goes back"');

    // The shallow BNB pool: a small swap has some impact, a large one is refused.
    const small = await pcs.actions.quote(0, { from: 'USDC', to: 'BNB', amountIn: 10_000_000n });
    assert.ok(small.impactBps > 50 && small.impactBps < 100, `impact ${small.impactBps}`);
    await assert.rejects(pcs.actions.swap(0, { from: 'USDC', to: 'BNB', amountIn: 100_000_000n }), /too high/);
  });

  it('runs the whole PancakeSwap flow: CAKE, v2 liquidity and farm, v3 position and farm, approvals, back to USDC', async () => {
    const snap = createMockSnap({ mockSpeed: 0, confirm: async () => true });
    await snap.keys.create('correct horse');
    const pcs = snap.protocols.get('pancakeswap');
    const q = await pcs.actions.quote(0, { from: 'USDC', to: 'CAKE', amountIn: 4_000_000n });
    assert.deepEqual(q.route, ['USDC', 'WBNB', 'CAKE']);
    await pcs.actions.swap(0, { from: 'USDC', to: 'CAKE', amountIn: 4_000_000n });
    await pcs.actions.swap(0, { from: 'USDC', to: 'BNB', amountIn: 2_000_000n });
    await pcs.actions.swap(0, { from: 'BNB', to: 'CAKE.old', amountIn: 10n ** 14n });
    const old = (await pcs.state(0)).balances.find((b) => b.symbol === 'CAKE.old')!.amount;

    await pcs.actions.addLiquidity(0, { a: 'CAKE.old', b: 'BNB', amountA: old / 2n });
    let o = await pcs.actions.overview(0);
    const lp = o.farms[0]!.lp;
    assert.ok(lp > 0n);
    await pcs.actions.stakeLp(0, 4, lp);
    o = await pcs.actions.overview(0);
    assert.equal(o.farms[0]!.staked, lp);
    await pcs.actions.unstakeLp(0, 4, lp);
    await pcs.actions.removeLiquidity(0, { a: 'CAKE.old', b: 'BNB', percent: 100 });

    const pools = await pcs.actions.v3Pools('CAKE', 'BNB');
    assert.ok(pools.some((p) => p.fee === 2500 && p.farmPid === 2));
    await pcs.actions.addV3(0, { a: 'CAKE', b: 'BNB', fee: 2500, amountA: 10n ** 17n, rangePct: 20 });
    o = await pcs.actions.overview(0);
    const id = o.v3[0]!.tokenId;
    assert.ok(o.v3[0]!.inRange);
    await pcs.actions.stakeV3(0, id);
    await pcs.actions.harvestV3(0, id);
    await pcs.actions.removeV3(0, { tokenId: id, percent: 100 });
    assert.equal((await pcs.actions.overview(0)).v3.length, 0);

    assert.equal((await pcs.actions.approvals(0)).length, 0, 'exact approvals are used up');
    await pcs.actions.swap(0, { from: 'USDC', to: 'CAKE', amountIn: 1_000_000n, approveUnlimited: true });
    const rows = await pcs.actions.approvals(0);
    assert.deepEqual(rows.map((r) => [r.token.symbol, r.spenderName, r.unlimited]), [['USDC', 'PancakeSwap v2 router', true]]);
    await pcs.actions.revoke(0, rows[0]!.token.address!, rows[0]!.spender);
    const r = await pcs.actions.toUsdc(0);
    assert.match(r.detail!, /USDC$/);
    const end = await pcs.state(0);
    assert.ok(!end.balances.some((b) => b.amount > 0n && !['USDC', 'BNB'].includes(b.symbol) && b.symbol !== 'CAKE.old'), 'only USDC and BNB left (dust CAKE.old may stay)');
  });
});
