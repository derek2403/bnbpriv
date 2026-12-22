// The tokenized stocks generated from utils/src/generated/stocks-97.json, and how decryptions of many assets are
// grouped (one request per permit of 10 contracts and per 2048 bits), without the network.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { getAddress, toHex } from 'viem';

import type { Address, Hex } from '../src/api.ts';
import { ASSETS, BATCHERS, isAssetSymbol, STOCK_LIST, STOCKS, stocksFrom, type StockDeployment } from '../src/chain.ts';
import { chunk, handleBits, MAX_PERMIT_CONTRACTS, planRequests } from '../src/live/zama.ts';

const ZERO = '0x0000000000000000000000000000000000000000';
const addr = (n: number) => getAddress(toHex(n, { size: 20 }));
const stock = (symbol: string, marketId: number, set: Partial<StockDeployment> = {}): StockDeployment => ({
  symbol, name: symbol, marketId, decimals: 18, underlying: ZERO, confidential: ZERO, batcherBuy: ZERO, batcherSell: ZERO, pair: ZERO, ...set,
});
/** A handle of FHE type `type` (byte 30): 5 is euint64, 0 ebool. */
const handleOf = (n: number, type = 5): Hex => `0x${n.toString(16).padStart(60, '0')}${type.toString(16).padStart(2, '0')}00`;

void describe('generated stocks', () => {
  void it('takes a stock once its tokens are deployed, and its batchers once the pool is', () => {
    const full = { underlying: addr(1), confidential: addr(2), batcherBuy: addr(3), batcherSell: addr(4), pair: addr(5) };
    const { assets, batchers } = stocksFrom({
      stocks: [
        stock('AAPL', 5, full),
        stock('MSFT', 6), // placeholder: nothing deployed yet
        stock('GOOGL', 7, { underlying: addr(6), confidential: addr(7), batcherBuy: addr(8), batcherSell: addr(9) }), // no pool yet
        stock('NVDA', 3, full), // already known
        stock('bad symbol', 8, full),
      ],
    }, ['USDC', 'BNB', 'NVDA', 'TSLA']);
    assert.deepEqual(assets.map((a) => a.symbol), ['AAPL', 'GOOGL']);
    assert.deepEqual(assets[0], {
      symbol: 'AAPL', name: 'Test AAPL (not a real share)', market: 5, decimals: 6, confidential: addr(2), underlying: addr(1),
      underlyingDecimals: 18, official: false, testOnly: true,
    });
    assert.deepEqual(batchers, [
      { from: 'USDC', to: 'AAPL', batcher: addr(3) },
      { from: 'AAPL', to: 'USDC', batcher: addr(4) },
    ]);
  });

  void it('builds ASSETS and BATCHERS from the generated file, keeping USDC, BNB, NVDA and TSLA', () => {
    assert.deepEqual(Object.keys(ASSETS).slice(0, 4), ['USDC', 'BNB', 'NVDA', 'TSLA']);
    assert.deepEqual(STOCKS.slice(0, 2), ['NVDA', 'TSLA']);
    for (const s of ['NVDA', 'TSLA']) {
      assert.ok(BATCHERS.some((b) => b.from === 'USDC' && b.to === s));
      assert.ok(BATCHERS.some((b) => b.from === s && b.to === 'USDC'));
    }
    const symbols = STOCK_LIST.map((s) => s.symbol);
    assert.equal(new Set(symbols).size, symbols.length, 'no symbol twice');
    const ids = [2, 3, 4, ...STOCK_LIST.map((s) => s.marketId)];
    assert.equal(new Set(ids).size, ids.length, 'every market id is its own (0-4 are BTC, ETH, BNB, NVDA, TSLA)');
    for (const s of STOCK_LIST) {
      const deployed = s.underlying !== ZERO && s.confidential !== ZERO;
      assert.equal(isAssetSymbol(s.symbol), deployed, `${s.symbol} is an asset once deployed`);
      if (!deployed) continue;
      const a = ASSETS[s.symbol]!;
      assert.equal(a.market, s.marketId);
      assert.equal(a.decimals, 6);
      assert.equal(a.underlyingDecimals, s.decimals);
      assert.equal(a.testOnly, true);
      assert.ok(STOCKS.includes(s.symbol));
    }
    const addresses = Object.values(ASSETS).flatMap((a) => [getAddress(a.confidential), getAddress(a.underlying)]);
    assert.equal(new Set(addresses).size, addresses.length, 'no token address twice');
    assert.equal(isAssetSymbol('NOPE'), false);
    assert.equal(isAssetSymbol('toString'), false);
  });
});

void describe('decrypting many assets', () => {
  void it('reads the encrypted width of a handle', () => {
    assert.equal(handleBits(handleOf(1)), 64);
    assert.equal(handleBits(handleOf(1, 0)), 2);
    assert.equal(handleBits(handleOf(1, 7)), 160);
  });

  void it('groups by permit (10 contracts) and splits a request at 2048 bits', () => {
    const contracts: Address[] = Array.from({ length: 17 }, (_, i) => addr(100 + i));
    const groups = chunk(contracts, MAX_PERMIT_CONTRACTS);
    assert.deepEqual(groups.map((g) => g.length), [10, 7]);

    // 14 balances, one per token: two requests, one per permit.
    const balances = contracts.slice(0, 14).map((contract, i) => ({ contract, handle: handleOf(i + 1) }));
    const plan = planRequests(balances, groups);
    assert.deepEqual(plan.map((p) => p.indexes), [[0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [10, 11, 12, 13]]);
    assert.deepEqual(plan.map((p) => p.group), groups);

    // 40 euint64 values of one contract: 32 fit in 2048 bits.
    const many = Array.from({ length: 40 }, (_, i) => ({ contract: contracts[0]!, handle: handleOf(i + 1) }));
    assert.deepEqual(planRequests(many, groups).map((p) => p.indexes.length), [32, 8]);

    assert.throws(() => planRequests([{ contract: addr(999), handle: handleOf(1) }], groups), /doesn't cover/);
  });
});
