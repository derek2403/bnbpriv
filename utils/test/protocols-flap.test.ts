// Flap (meme coins on bonding curves): the pure helpers the live adapter and the demo share, and the demo adapter's
// buy/sell flow against a stand-in MockProtocolContext (auto-approving confirmation, an in-memory ledger).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeFunctionData, encodeFunctionData, parseEther, toFunctionSelector, zeroAddress, type Hex } from 'viem';

import type { AssetSymbol } from '../src/api.ts';
import { FLAP_PORTAL, buyIntent, flapPortalAbi, portalCall, sellIntent, stageOf, valueAt, type FlapToken } from '../src/protocols/flap.ts';
import { createFlapMock } from '../src/protocols/flap.mock.ts';
import type { MockProtocolContext, SubWalletCall } from '../src/protocols/types.ts';

const ME = '0x1111111111111111111111111111111111111111' as const;

function fakeCtx() {
  const usdc = new Map<number, bigint>([[0, 20_000_000n]]);
  let gas = parseEther('0.001');
  const sent: SubWalletCall[] = [];
  const titles: string[] = [];
  const mem = new Map<number, unknown>();
  let n = 0;
  const ctx: MockProtocolContext = {
    key: 'flap',
    confirm: async () => {},
    address: () => ME,
    sleep: async () => {},
    async send(_i, calls, opts) {
      if (opts?.intent) titles.push(opts.intent.title);
      sent.push(...calls);
      return calls.map(() => ({ hash: `0x${(++n).toString(16).padStart(64, '0')}` as Hex }));
    },
    signTypedData: async () => '0x',
    signMessage: async () => '0x',
    wallet: {
      balance: (_i: number, a: AssetSymbol) => (a === 'USDC' ? (usdc.get(0) ?? 0n) : 0n),
      adjust(_i: number, a: AssetSymbol, d: bigint) {
        if (a !== 'USDC') return;
        const v = (usdc.get(0) ?? 0n) + d;
        if (v < 0n) throw new Error('below zero');
        usdc.set(0, v);
      },
      gas: () => gas,
      spendGas(_i: number, w: bigint) {
        gas -= w;
      },
    },
    memory<T>(i: number, init: () => T): T {
      if (!mem.has(i)) mem.set(i, init());
      return mem.get(i) as T;
    },
  };
  return { ctx, sent, titles, usdc: () => usdc.get(0)!, gas: () => gas };
}

test('stages and value helpers', () => {
  assert.equal(stageOf(1), 'curve');
  assert.equal(stageOf(4), 'dex');
  assert.equal(stageOf(0), 'other');
  assert.equal(valueAt(parseEther('1000'), parseEther('0.000001')), parseEther('0.001'));
});

test('portalCall encodes swapExactInput with BNB as value on a buy only', () => {
  const token = '0x30D27C327AFb3bFd3F8F83719Db22dD0b0497777' as const;
  const buy = portalCall(zeroAddress, token, 5n, 4n);
  assert.equal(buy.address, FLAP_PORTAL);
  assert.equal(buy.value, 5n);
  const data = encodeFunctionData({ abi: flapPortalAbi, functionName: 'swapExactInput', args: buy.args });
  assert.equal(data.slice(0, 10), toFunctionSelector('swapExactInput((address,address,uint256,uint256,bytes))'));
  const d = decodeFunctionData({ abi: flapPortalAbi, data });
  assert.equal(d.functionName, 'swapExactInput');
  assert.equal((d.args[0] as { minOutputAmount: bigint }).minOutputAmount, 4n);
  assert.equal(portalCall(token, zeroAddress, 5n, 4n).value, undefined);
});

const T: FlapToken = {
  address: '0x30D27C327AFb3bFd3F8F83719Db22dD0b0497777',
  name: 'Loose Goose',
  symbol: 'LGOOSE',
  stage: 'curve',
  price: 1n,
  reserve: 0n,
  circulating: 0n,
  progress: 0.01,
  marketCap: 0n,
  buyTaxBps: 300,
  sellTaxBps: 500,
  nativeQuote: true,
};

test('the buy sheet plans the USDC swap before the Portal buy, and names the tax', () => {
  const viaUsdc = buyIntent(T, { token: T.address, pay: 'USDC', amount: 1_000_000n }, parseEther('0.002'), parseEther('1000'), 500, ME);
  assert.deepEqual(
    viaUsdc.steps!.map((s) => s.functionName),
    ['approve', 'swapExactTokensForETH', 'swapExactInput'],
  );
  assert.ok(viaUsdc.rows!.some((r) => r.value.includes('3% buy tax')));
  const direct = buyIntent(T, { token: T.address, pay: 'BNB', amount: 1n }, 1n, 1n, 500, ME);
  assert.deepEqual(direct.steps!.map((s) => s.functionName), ['swapExactInput']);
  const sell = sellIntent(T, { token: T.address, amount: 1n, receive: 'USDC' }, 1n, 500, ME, 1n);
  assert.deepEqual(sell.steps!.map((s) => s.functionName), ['approve', 'swapExactInput', 'swapExactETHForTokens']);
  assert.ok(sell.steps![0]!.optional);
});

test('demo: list, buy with USDC, sell back to USDC', async () => {
  const f = fakeCtx();
  const flap = createFlapMock(f.ctx);
  assert.equal(flap.meta.category, 'meme');
  const list = await flap.actions.tokens();
  assert.ok(list.length >= 3);
  assert.equal(list[0]!.stage, 'curve');
  const t = list[0]!;

  const q = await flap.actions.quoteBuy(t.address, parseEther('0.001'));
  assert.ok(q.amountOut > 0n);

  const bought = await flap.actions.buy(0, { token: t.address, pay: 'USDC', amount: 2_000_000n });
  assert.ok(bought.tokensOut > 0n);
  assert.equal(f.usdc(), 18_000_000n);
  assert.equal(f.sent.length, 3);
  assert.equal(f.sent[2]!.functionName, 'swapExactInput');

  let s = await flap.state(0);
  assert.equal(s.positions.length, 1);
  assert.equal(s.balances.find((b) => b.token === t.address)?.amount, bought.tokensOut);

  // Price moved up after the buy: selling everything back returns less than paid (fees both ways).
  const sold = await flap.actions.sell(0, { token: t.address, amount: bought.tokensOut, receive: 'USDC' });
  assert.ok(sold.bnbOut > 0n);
  assert.ok(f.usdc() > 18_000_000n && f.usdc() < 20_000_000n, `usdc ${f.usdc()}`);
  s = await flap.state(0);
  assert.equal(s.positions.length, 0);
});

test('demo: refuses what the sub-wallet cannot pay, and unknown tokens', async () => {
  const f = fakeCtx();
  const flap = createFlapMock(f.ctx);
  const [t] = await flap.actions.tokens();
  await assert.rejects(flap.actions.buy(0, { token: t!.address, pay: 'BNB', amount: parseEther('1') }), /Not enough BNB/);
  await assert.rejects(flap.actions.buy(0, { token: t!.address, pay: 'USDC', amount: 999_000_000n }), /has 20 USDC/);
  await assert.rejects(flap.actions.sell(0, { token: t!.address, amount: 1n }), /has 0/);
  await assert.rejects(flap.actions.token('0x0000000000000000000000000000000000000001'), /not a Flap token/);
  assert.equal(f.sent.length, 0);
});
