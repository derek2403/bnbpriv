// Flap (meme coins on bonding curves): the pure helpers the live adapter and the demo share, and the demo adapter's
// flows (trade, launch, dividends, paging, routes) against a stand-in MockProtocolContext (auto-approving
// confirmation, an in-memory ledger), plus the launch encoding, salt mining and upload body the live adapter sends.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeFunctionData, encodeFunctionData, getContractAddress, keccak256 as k256, parseEther, toFunctionSelector, zeroAddress, type Hex } from 'viem';

import type { AssetSymbol } from '../src/api.ts';
import { FLAP_PORTAL, buyIntent, flapPortalAbi, portalCall, sellIntent, stageOf, valueAt, type FlapToken } from '../src/protocols/flap.ts';
import { createFlapMock } from '../src/protocols/flap.mock.ts';
import {
  FLAP_STANDARD_IMPL,
  FLAP_TAX_IMPL,
  MIN_SHARE,
  checkNames,
  checkSchedule,
  checkTax,
  releasedAt,
  claimIntent,
  cloneCodeHash,
  distributeIntent,
  findSalt,
  freshCurveOut,
  launchCall,
  launchIntent,
  routeOf,
  routerCall,
  tradeCall,
  uploadBody,
} from '../src/protocols/flap.ts';
import { ROUTER } from '../src/protocols/pancake-router.ts';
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
    async sendCalls(i, calls, opts) {
      const r = await ctx.send(i, calls, opts);
      return { hash: r.at(-1)!.hash, hashes: [...new Set(r.map((x) => x.hash))] };
    },
    gasless: () => true,
    feeReserve: async () => 0n,
    signTypedData: async () => '0x',
    signMessage: async () => '0x',
    ensureFunds: () => Promise.reject(new Error('no funding in this test')),
    planFunding: () => Promise.reject(new Error('no funding in this test')),
    wallet: {
      addGas() {},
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

// ------------------------------------------------------------------ full coverage: launch, routes, dividends, paging


const TAX = { buyBps: 300, sellBps: 500, days: 30, creatorBps: 5000, holdersBps: 5000, burnBps: 0, liquidityBps: 0 };

test('findSalt mines a CREATE2 address with the suffix the Portal requires, as viem predicts it', async () => {
  for (const [kind, impl, suffix] of [['standard', FLAP_STANDARD_IMPL, '8888'], ['tax', FLAP_TAX_IMPL, '7777']] as const) {
    const { salt, token } = await findSalt(kind);
    assert.ok(token.toLowerCase().endsWith(suffix), token);
    const bytecode = `0x3d602d80600a3d3981f3363d3d373d3d3d363d73${impl.slice(2).toLowerCase()}5af43d82803e903d91602b57fd5bf3` as Hex;
    assert.equal(k256(bytecode), cloneCodeHash(impl));
    assert.equal(getContractAddress({ from: FLAP_PORTAL, salt, bytecode, opcode: 'CREATE2' }), token);
  }
});

test('launch rules: tax rates 0 or 1-10%, shares sum to 100%, names and symbols', () => {
  assert.deepEqual(checkTax(TAX), TAX);
  assert.throws(() => checkTax({ ...TAX, buyBps: 50 }), /buy tax must be 0, or 1% to 10%/);
  assert.throws(() => checkTax({ ...TAX, sellBps: 1100 }), /sell tax/);
  assert.throws(() => checkTax({ ...TAX, buyBps: 0, sellBps: 0 }), /needs a buy or sell tax/);
  assert.throws(() => checkTax({ ...TAX, burnBps: 100 }), /add up to 100%/);
  assert.throws(() => checkTax({ ...TAX, days: 0 }), /1 to 3,650 days/);
  assert.throws(() => checkTax(undefined), /Set the tax/);
  assert.deepEqual(checkNames({ name: ' Snap Sun ', symbol: 'SUN' }), { name: 'Snap Sun', symbol: 'SUN' });
  assert.throws(() => checkNames({ name: '', symbol: 'X' }), /name/);
  assert.throws(() => checkNames({ name: 'x', symbol: 'BAD SYM' }), /symbol/);
});

test('launchCall: newTokenV7 for a standard token, newTokenV6 for a tax token, the first buy as value', () => {
  const salt = `0x${'11'.repeat(32)}` as Hex;
  const std = launchCall({ name: 'Snap Sun', symbol: 'SUN', kind: 'standard' }, salt, 'bafkreiabc', 5n, ME);
  assert.equal(std.functionName, 'newTokenV7');
  assert.equal(std.value, 5n);
  const a7 = std.args[0] as unknown as { tokenVersion: number; migratorType: number; dexThresh: number; quoteAmt: bigint; meta: string; feeConfigs: { feeType: number; bps: number; minimumShareBalance: bigint }[] };
  assert.equal(a7.tokenVersion, 7);
  assert.equal(a7.migratorType, 3);
  assert.equal(a7.dexThresh, 1);
  assert.equal(a7.meta, 'bafkreiabc');
  assert.deepEqual([a7.feeConfigs[0]!.feeType, a7.feeConfigs[0]!.bps, a7.feeConfigs[0]!.minimumShareBalance], [2, 10_000, MIN_SHARE]);
  const data = encodeFunctionData({ abi: flapPortalAbi, functionName: 'newTokenV7', args: std.args as never });
  assert.equal(decodeFunctionData({ abi: flapPortalAbi, data }).functionName, 'newTokenV7');

  const tax = launchCall({ name: 'Snap Div', symbol: 'DIV', kind: 'tax', tax: TAX }, salt, '', 0n, ME);
  assert.equal(tax.functionName, 'newTokenV6');
  assert.equal(tax.value, undefined);
  const a6 = tax.args[0] as unknown as Record<string, unknown>;
  assert.equal(a6.tokenVersion, 6);
  assert.equal(a6.migratorType, 1);
  assert.equal(a6.beneficiary, ME);
  assert.equal(a6.buyTaxRate, 300);
  assert.equal(a6.sellTaxRate, 500);
  assert.equal(a6.mktBps, 5000);
  assert.equal(a6.dividendBps, 5000);
  assert.equal(a6.taxDuration, 30n * 86_400n);
  assert.equal(a6.minimumShareBalance, MIN_SHARE);
  assert.equal(a6.commissionReceiver, zeroAddress);
  const data6 = encodeFunctionData({ abi: flapPortalAbi, functionName: 'newTokenV6', args: tax.args as never });
  assert.equal(data6.slice(0, 10), '0x8cb5772c'); // the selector found in the testnet Portal's implementation
});

test('the launch sheet: lock, USDC swap, then the launch (planned twice: sheet first, then the call)', () => {
  const plan = { token: '0x173A41D6333F60f885B890A2cA5A207927208888' as const, salt: '0x' as Hex, bnbIn: parseEther('0.0003'), tokensOut: parseEther('53000'), gas: 1n, lockFee: parseEther('0.01') };
  const i = launchIntent({ name: 'Snap Sun', symbol: 'SUN', kind: 'standard', lockSalt: true, initialBuy: { pay: 'USDC', amount: 500_000n }, image: { bytes: new Uint8Array([1]), type: 'image/png' } }, plan, ME);
  assert.deepEqual(i.steps!.map((s) => s.functionName), ['lockSalt', 'approve', 'swapExactTokensForETH', 'newTokenV7']);
  assert.equal(i.steps![3]!.repeat, 2);
  assert.ok(i.rows!.some((r) => r.label === 'Image' && /IPFS after you confirm/.test(r.value)));
  assert.ok(i.public!.some((p) => /image and description/.test(p)));
  const t = launchIntent({ name: 'Snap Div', symbol: 'DIV', kind: 'tax', tax: TAX }, { ...plan, bnbIn: 0n, lockFee: 0n }, ME);
  assert.deepEqual(t.steps!.map((s) => s.functionName), ['newTokenV6']);
  assert.ok(t.rows!.some((r) => r.label === 'Tax goes' && r.value.includes('50% to you')));
  const c = claimIntent({ token: T.address, symbol: 'DIV', pending: 1n, claimed: 0n, waiting: 2n, balance: MIN_SHARE, minimumShare: MIN_SHARE }, ME, true);
  assert.deepEqual(c.steps!.map((s) => s.functionName), ['dispatch', 'withdrawDividends']);
  assert.deepEqual(distributeIntent(T, 5n, undefined, ME).steps!.map((s) => s.functionName), ['dispatch']);
});

test('uploadBody: Flap GraphQL multipart with the image bytes, links checked, no creator address', () => {
  const img = new Uint8Array([137, 80, 78, 71, 0, 255, 1, 2]);
  const { body, contentType } = uploadBody({ name: 'x', symbol: 'X', kind: 'standard', image: { bytes: img, type: 'image/png' }, description: 'hi', website: 'https://example.com' });
  const boundary = contentType.split('boundary=')[1]!;
  assert.ok(contentType.startsWith('multipart/form-data; boundary='));
  const text = new TextDecoder('latin1').decode(body);
  assert.ok(text.includes(`--${boundary}\r\nContent-Disposition: form-data; name="operations"`));
  assert.ok(text.includes('{"0":["variables.file"]}'));
  assert.ok(text.includes('filename="image.png"\r\nContent-Type: image/png'));
  assert.ok(text.includes('"creator":"0x0000000000000000000000000000000000000000"'));
  assert.ok(text.includes('"website":"https://example.com"'));
  assert.ok(text.endsWith(`\r\n--${boundary}--\r\n`));
  const at = text.indexOf('Content-Type: image/png\r\n\r\n') + 'Content-Type: image/png\r\n\r\n'.length;
  assert.deepEqual([...body.slice(at, at + img.length)], [...img]);
  assert.throws(() => uploadBody({ name: 'x', symbol: 'X', kind: 'standard', image: { bytes: img, type: 'image/png' }, website: 'http://plain.example' }), /https/);
});

test('routes: curve tokens through the Portal, graduated v2 tokens through the PancakeSwap fee-on-transfer swaps', () => {
  const curve = { ...T, stage: 'curve' as const };
  const grad = { ...T, stage: 'dex' as const, route: 'pancakeswap' as const };
  assert.equal(routeOf(curve), 'curve');
  assert.equal(routeOf({ ...T, stage: 'dex' }), 'flap');
  assert.equal(tradeCall(curve, 'buy', 5n, 1n, ME).functionName, 'swapExactInput');
  const buy = tradeCall(grad, 'buy', 5n, 1n, ME);
  assert.equal(buy.address, ROUTER);
  assert.equal(buy.functionName, 'swapExactETHForTokensSupportingFeeOnTransferTokens');
  assert.equal(buy.value, 5n);
  const sell = routerCall('sell', T.address, 7n, 1n, ME);
  assert.equal(sell.functionName, 'swapExactTokensForETHSupportingFeeOnTransferTokens');
  assert.deepEqual((sell.args as readonly unknown[]).slice(0, 2), [7n, 1n]);
  // A fresh curve: 0.0003 BNB buys about 53,500 tokens (testnet's r, h, k), less with a buy tax.
  const out = Number(freshCurveOut(parseEther('0.0003')) / 10n ** 18n);
  assert.ok(out > 53_000 && out < 54_000, String(out));
  assert.ok(freshCurveOut(parseEther('0.0003'), 1000) < freshCurveOut(parseEther('0.0003')));
});

test('demo: launch a tax token with a first buy in USDC (one sheet), find it in your launches, earn and claim dividends', async () => {
  const f = fakeCtx();
  const confirms: string[] = [];
  f.ctx.confirm = async (_i, _d, o) => {
    confirms.push(o?.intent?.title ?? '');
  };
  const flap = createFlapMock(f.ctx);
  await assert.rejects(flap.actions.planLaunch(0, { name: 'Snap Div', symbol: 'DIV', kind: 'tax', tax: { ...TAX, burnBps: 1 } }), /add up to 100%/);
  const plan = await flap.actions.planLaunch(0, { name: 'Snap Div', symbol: 'DIV', kind: 'tax', tax: TAX, initialBuy: { pay: 'USDC', amount: 2_000_000n } });
  assert.ok(plan.tokensOut > 0n && plan.gas > 0n);
  const r = await flap.actions.launch(0, { name: 'Snap Div', symbol: 'DIV', kind: 'tax', tax: TAX, initialBuy: { pay: 'USDC', amount: 2_000_000n } });
  assert.ok(r.token.endsWith('7777'));
  assert.ok(r.tokensOut > MIN_SHARE);
  assert.deepEqual(confirms, ['Launch DIV on Flap']);
  assert.deepEqual(f.titles, ['Launch DIV on Flap']);
  assert.deepEqual(f.sent.map((c) => c.functionName), ['approve', 'swapExactTokensForETH', 'newTokenV6']);
  assert.equal(f.usdc(), 18_000_000n);

  const mine = await flap.actions.launched(0);
  assert.equal(mine[0]!.token.symbol, 'DIV');
  assert.equal(mine[0]!.token.version, 6);

  // Someone (here: the same sub-wallet) buys: the holders' half of the 3% tax becomes dividends.
  await flap.actions.buy(0, { token: r.token, pay: 'USDC', amount: 5_000_000n });
  const d = await flap.actions.dividends(0, r.token);
  assert.ok(d.pending > 0n, 'dividends accrue');
  const s = await flap.state(0);
  assert.ok(s.positions.find((p) => p.id === r.token)!.rows.some((x) => x.label === 'Dividends to claim'));
  const c = await flap.actions.claimDividends(0, r.token);
  assert.equal(c.amount, d.pending);
  assert.equal((await flap.actions.dividends(0, r.token)).pending, 0n);
  await assert.rejects(flap.actions.claimDividends(0, r.token), /No dividends/);

  const details = await flap.actions.details(r.token);
  assert.equal(details.tax!.holdersBps, 5000);
  const h = await flap.actions.history(r.token);
  assert.equal(h.trades[0]!.side, 'buy');
});

test('demo: board and activity page, a Pool Launch token trades on PancakeSwap, big trades are refused', async () => {
  const f = fakeCtx();
  const flap = createFlapMock(f.ctx);
  const p1 = await flap.actions.board();
  assert.ok(p1.next);
  const p2 = await flap.actions.board({ cursor: p1.next });
  assert.equal(p2.next, undefined);
  const a1 = await flap.actions.activity();
  assert.ok(a1.next !== undefined);
  const a2 = await flap.actions.activity({ before: a1.next });
  const a3 = await flap.actions.activity({ before: a2.next });
  assert.match(a3.note ?? '', /no older logs/);

  const list = await flap.actions.tokens();
  const pool = list.find((t) => t.kind === 'pool')!;
  assert.equal(pool.route, 'pancakeswap');
  const q = await flap.actions.quoteBuy(pool.address, parseEther('0.001'));
  assert.equal(q.route, 'pancakeswap');
  const b = await flap.actions.buy(0, { token: pool.address, pay: 'USDC', amount: 1_000_000n });
  assert.equal(f.sent.at(-1)!.functionName, 'swapExactETHForTokensSupportingFeeOnTransferTokens');
  await flap.actions.sell(0, { token: pool.address, amount: b.tokensOut });
  assert.equal(f.sent.at(-1)!.functionName, 'swapExactTokensForETHSupportingFeeOnTransferTokens');
  assert.equal(f.sent.at(-2)!.functionName, 'approve');
  assert.equal((f.sent.at(-2)!.args as readonly unknown[])[0], ROUTER);

  const big = await flap.actions.quoteBuy(pool.address, parseEther('2'));
  assert.ok(big.impactBps! >= 2000, `impact ${big.impactBps}`);
  const img = await flap.actions.image((await flap.actions.details(pool.address)).imageCid!);
  assert.ok(img.startsWith('data:image/svg+xml;base64,'));
});

test('locker schedules: future start, full lock or a vesting cycle, release date', () => {
  const now = 1_800_000_000;
  assert.deepEqual(checkSchedule({ start: now + 86_400, firstBps: 10_000, everyDays: 0, eachBps: 0 }, now), { tgeDate: BigInt(now + 86_400), tgeBps: 10_000, cycle: 0n, cycleBps: 0 });
  assert.deepEqual(checkSchedule({ start: now + 86_400, firstBps: 2000, everyDays: 30, eachBps: 1000 }, now).cycle, 30n * 86_400n);
  assert.throws(() => checkSchedule({ start: now - 1, firstBps: 10_000, everyDays: 0, eachBps: 0 }, now), /a minute from now/);
  assert.throws(() => checkSchedule({ start: now + 86_400, firstBps: 2000, everyDays: 0, eachBps: 1000 }, now), /every 1 to 3,650 days/);
  assert.throws(() => checkSchedule({ start: now + 86_400, firstBps: 2000, everyDays: 30, eachBps: 0 }, now), /each period/);
  // 20% at the start, then 10% every 30 days: all out 8 cycles (240 days) later.
  assert.equal(releasedAt({ start: now, firstBps: 2000, everyDays: 30, eachBps: 1000 }), now + 240 * 86_400);
});

test('demo: lock tokens (one sheet), list, claim when released, hand over', async () => {
  const f = fakeCtx();
  const flap = createFlapMock(f.ctx);
  const [t] = await flap.actions.tokens();
  const b = await flap.actions.buy(0, { token: t!.address, pay: 'USDC', amount: 2_000_000n });
  const start = Math.floor(Date.now() / 1000) + 3600;
  await assert.rejects(flap.actions.lockTokens(0, { token: t!.address, amount: b.tokensOut * 2n, schedule: { start, firstBps: 10_000, everyDays: 0, eachBps: 0 } }), /This account has/);
  const l = await flap.actions.lockTokens(0, { token: t!.address, amount: b.tokensOut, schedule: { start, firstBps: 10_000, everyDays: 0, eachBps: 0 } });
  assert.deepEqual(f.sent.slice(-2).map((c) => c.functionName), ['approve', 'lock']);
  assert.match(f.titles.at(-1)!, new RegExp(`^Lock [\\d,.]+ ${t!.symbol}$`));
  const [mine] = await flap.actions.locks(0);
  assert.equal(mine!.id, l.lockId);
  assert.equal(mine!.claimable, 0n);
  await assert.rejects(flap.actions.claimLock(0, l.lockId), /Nothing released yet/);
  assert.equal((await flap.state(0)).positions.length, 0); // the tokens moved into the lock
  await assert.rejects(flap.actions.transferLock(0, l.lockId, 'nope'), /new beneficiary/);
  await flap.actions.transferLock(0, l.lockId, '0x2222222222222222222222222222222222222222');
  assert.equal(f.sent.at(-1)!.functionName, 'transferBeneficiary');
  assert.equal((await flap.actions.locks(0)).length, 0);
});

