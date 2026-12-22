// PancakeSwap inside SNAP!: the live adapter against a fake router and client (no network), and the demo adapter
// through the mock core with its confirmation sheet.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { getAddress, maxUint256, type PublicClient } from 'viem';

import { UserRejectedError, type SignRequest } from '../src/api.ts';
import { createMockSnap } from '../src/mock-entry.ts';
import { ROUTER, SWAP_TOKENS, WBNB } from '../src/protocols/pancake-router.ts';
import { createPancakeSwap, GAS_RESERVE_WEI, swapError } from '../src/protocols/pancakeswap.ts';
import type { ProtocolContext, SubWalletCall } from '../src/protocols/types.ts';

const ME = getAddress('0x00000000000000000000000000000000000000a1');
const USDC = SWAP_TOKENS.USDC.address!;
const NVDA = SWAP_TOKENS.NVDA.address!;
const TSLA = SWAP_TOKENS.TSLA.address!;

/** A fake chain: balances and allowances per token, and a router that pays 1:1 less 0.25% per hop. */
function fake(opts: { balances?: Record<string, bigint>; allowances?: Record<string, bigint>; impact?: boolean } = {}) {
  const balances: Record<string, bigint> = { native: 10n ** 16n, [USDC]: 100_000_000n, ...opts.balances };
  const allowances: Record<string, bigint> = { ...opts.allowances };
  const sent: SubWalletCall[] = [];
  const reads: string[] = [];
  const client = {
    async readContract(a: { address: string; functionName: string; args?: readonly unknown[] }) {
      reads.push(a.functionName);
      if (a.functionName === 'balanceOf') return balances[a.address] ?? 0n;
      if (a.functionName === 'allowance') return allowances[a.address] ?? 0n;
      if (a.functionName === 'getAmountsOut') {
        const [amountIn, path] = a.args as [bigint, string[]];
        const out = [amountIn];
        for (let i = 1; i < path.length; i++) {
          const prev = out[i - 1]!;
          // A shallow pool when `impact` (1,000 units a side): big trades get less per unit.
          const depth = 10n ** 9n;
          out.push(((opts.impact ? (prev * depth) / (depth + prev) : prev) * 9975n) / 10_000n);
        }
        return out;
      }
      throw new Error(`unexpected read ${a.functionName}`);
    },
    async getBalance() {
      reads.push('getBalance');
      return balances.native!;
    },
  } as unknown as PublicClient;
  const ctx = {
    key: 'pancakeswap',
    client,
    sharedClient: { readContract: () => Promise.reject(new Error('the shared client must not be used')) } as unknown as PublicClient,
    address: () => ME,
    async send(_i: number, call: SubWalletCall) {
      sent.push(call);
      if (call.functionName === 'approve') allowances[call.address] = (call.args as [string, bigint])[1];
      return { hash: `0x${String(sent.length).padStart(64, '0')}` as const };
    },
  } as unknown as ProtocolContext;
  return { ctx, sent, reads, balances, allowances };
}

describe('PancakeSwap live adapter', () => {
  it('approves the exact amount, then swaps with the minimum out from the slippage', async () => {
    const f = fake();
    const pcs = createPancakeSwap(f.ctx);
    const r = await pcs.actions.swap(0, { from: 'USDC', to: 'NVDA', amountIn: 10_000_000n, slippageBps: 100 });
    assert.equal(f.sent.length, 2);
    assert.equal(f.sent[0]!.functionName, 'approve');
    assert.deepEqual(f.sent[0]!.args, [ROUTER, 10_000_000n]);
    assert.equal(f.sent[1]!.functionName, 'swapExactTokensForTokens');
    const [amountIn, min, path, to] = f.sent[1]!.args as [bigint, bigint, string[], string];
    assert.equal(amountIn, 10_000_000n);
    assert.deepEqual(path, [USDC, NVDA]);
    assert.equal(to, ME);
    assert.equal(min, (r.quote.amountOut * 9900n) / 10_000n);
    assert.equal(r.hashes.length, 2);
    // Nothing touched the batched client.
    assert.ok(f.reads.includes('allowance'));
  });

  it('skips the approval when the allowance covers it, and approves unlimited when asked', async () => {
    const f = fake({ allowances: { [USDC]: 50_000_000n } });
    const pcs = createPancakeSwap(f.ctx);
    await pcs.actions.swap(0, { from: 'USDC', to: 'TSLA', amountIn: 5_000_000n });
    assert.deepEqual(f.sent.map((c) => c.functionName), ['swapExactTokensForTokens']);
    const g = fake({ balances: { [NVDA]: 10n ** 18n } });
    await createPancakeSwap(g.ctx).actions.swap(0, { from: 'NVDA', to: 'TSLA', amountIn: 10n ** 17n, approveUnlimited: true });
    assert.deepEqual(g.sent[0]!.args, [ROUTER, maxUint256]);
    assert.deepEqual((g.sent[1]!.args as unknown[])[2], [NVDA, USDC, TSLA], 'NVDA to TSLA routes through USDC');
  });

  it('wraps and unwraps on WBNB, and keeps a gas reserve when paying with BNB', async () => {
    const f = fake({ balances: { native: 10n ** 16n, [WBNB]: 10n ** 16n } });
    const pcs = createPancakeSwap(f.ctx);
    const q = await pcs.actions.quote(0, { from: 'BNB', to: 'WBNB', amountIn: 10n ** 15n });
    assert.equal(q.path, undefined);
    assert.equal(q.amountOut, 10n ** 15n);
    await pcs.actions.swap(0, { from: 'BNB', to: 'WBNB', amountIn: 10n ** 15n });
    await pcs.actions.swap(0, { from: 'WBNB', to: 'BNB', amountIn: 10n ** 15n });
    assert.deepEqual(f.sent.map((c) => c.functionName), ['deposit', 'withdraw']);
    assert.equal(f.sent[0]!.value, 10n ** 15n);
    assert.equal(await pcs.actions.maxIn(0, 'BNB'), 10n ** 16n - GAS_RESERVE_WEI);
    await assert.rejects(pcs.actions.swap(0, { from: 'BNB', to: 'USDC', amountIn: 10n ** 16n }), /network fees/);
    const all = await pcs.actions.quote(0, { from: 'BNB', to: 'USDC', amountIn: 10n ** 16n });
    assert.equal(all.enough, false);
    assert.ok(all.warnings.some((w) => /network fees/.test(w)));
  });

  it('refuses more than the balance and too much price impact', async () => {
    const f = fake({ impact: true, balances: { [USDC]: 10_000_000_000n } });
    const pcs = createPancakeSwap(f.ctx);
    await assert.rejects(pcs.actions.swap(0, { from: 'NVDA', to: 'USDC', amountIn: 1n }), /holds only 0 NVDA/);
    const q = await pcs.actions.quote(0, { from: 'USDC', to: 'WBNB', amountIn: 2_000_000_000n });
    assert.ok(q.impactBps >= 300, `impact ${q.impactBps}`);
    await assert.rejects(pcs.actions.swap(0, { from: 'USDC', to: 'WBNB', amountIn: 2_000_000_000n }), /too high/);
    assert.equal(f.sent.length, 0);
    await assert.rejects(pcs.actions.quote(0, { from: 'USDC', to: 'USDC', amountIn: 1n }), /two different/);
    await assert.rejects(pcs.actions.quote(0, { from: 'USDC', to: 'BNB', amountIn: 1n, slippageBps: 9_000 }), /Slippage/);
  });

  it('reads state on the unbatched client, with holdings as positions and a return-funds alert', async () => {
    const f = fake({ balances: { [TSLA]: 2n * 10n ** 18n } });
    const s = await createPancakeSwap(f.ctx).state(0);
    assert.deepEqual(s.balances.map((b) => b.symbol), ['USDC', 'BNB', 'WBNB', 'NVDA', 'TSLA']);
    assert.deepEqual(s.positions.map((p) => p.id), ['token:USDC', 'token:BNB', 'token:TSLA']);
    assert.ok(s.alerts!.some((a) => /swap TSLA to USDC/.test(a)));
  });

  it("puts the router's revert reasons in plain words", () => {
    assert.match(swapError(new Error('PancakeRouter: INSUFFICIENT_OUTPUT_AMOUNT')), /slippage/);
    assert.match(swapError(new Error('PancakeRouter: EXPIRED')), /expired/);
    assert.match(swapError(new Error('TransferHelper: TRANSFER_FROM_FAILED')), /enough of that token/);
  });
});

describe('PancakeSwap demo adapter', () => {
  it('swaps through the confirmation sheet and moves the demo balances', async () => {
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
    const r = await pcs.actions.swap(0, { from: 'USDC', to: 'NVDA', amountIn: 5_000_000n });
    assert.equal(r.hashes.length, 2, 'approve and swap');
    const after = await pcs.state(0);
    assert.equal(after.balances.find((b) => b.symbol === 'USDC')!.amount, usdc0 - 5_000_000n);
    const nvda = after.balances.find((b) => b.symbol === 'NVDA')!.amount;
    assert.ok(nvda > 0n);
    assert.ok(after.positions.some((p) => p.id === 'token:NVDA'));

    // The shallow BNB pool: a small swap has some impact, a large one is refused.
    const small = await pcs.actions.quote(0, { from: 'USDC', to: 'BNB', amountIn: 10_000_000n });
    assert.ok(small.impactBps > 50 && small.impactBps < 100, `impact ${small.impactBps}`);
    await assert.rejects(pcs.actions.swap(0, { from: 'USDC', to: 'BNB', amountIn: 100_000_000n }), /too high/);

    // Buy BNB, wrap some, sell it back.
    const gas0 = (await pcs.state(0)).balances.find((b) => b.symbol === 'BNB')!.amount;
    await pcs.actions.swap(0, { from: 'USDC', to: 'BNB', amountIn: 2_000_000n });
    const gas1 = (await pcs.state(0)).balances.find((b) => b.symbol === 'BNB')!.amount;
    assert.ok(gas1 > gas0);
    await pcs.actions.swap(0, { from: 'BNB', to: 'WBNB', amountIn: 10n ** 15n });
    assert.equal((await pcs.state(0)).balances.find((b) => b.symbol === 'WBNB')!.amount, 10n ** 15n);
    await pcs.actions.swap(0, { from: 'NVDA', to: 'USDC', amountIn: nvda });
    assert.equal((await pcs.state(0)).balances.find((b) => b.symbol === 'NVDA')!.amount, 0n);
  });
});
