import { erc20Abi, maxUint256 } from 'viem';

import type { ActionOptions, Hex } from '../api.ts';
import { testTokenAbi } from './abis.ts';
import { MOCK_PRICES } from './mock-shared.ts';
import { fmt, testTokenIntent } from './shared.ts';
import type { ActionResult, MockProtocolContext, ProtocolAdapter, SignIntent, SubWalletCall } from './types.ts';
import {
  borrowIntent,
  maxBorrow,
  maxWithdraw,
  collateralIntent,
  comptrollerAbi,
  preview,
  repayBuffer,
  repayIntent,
  summarize,
  supplyIntent,
  vBnbAbi,
  VENUS_ASSETS,
  VENUS_COMPTROLLER,
  VENUS_MARKETS,
  VENUS_META,
  venusFaucet,
  venusState,
  vTokenAbi,
  withdrawIntent,
  type VenusAccount,
  type VenusActions,
  type VenusAsset,
  type VenusMarketData,
} from './venus.ts';

/**
 * Demo Venus: the same sheets and the same health rules as live, with plausible mainnet-like rates. Venus's test
 * tokens live in memory per sub-wallet; BNB is the demo sub-wallet's gas balance, so it can't be supplied here.
 */

const DEMO_MARKETS: Record<VenusAsset, VenusMarketData> = {
  USDC: { asset: 'USDC', priceUsd: 1, collateralFactor: 0.8, liquidationThreshold: 0.85, supplyApy: 3.42, borrowApy: 5.61, canBorrow: true },
  USDT: { asset: 'USDT', priceUsd: 1, collateralFactor: 0.8, liquidationThreshold: 0.85, supplyApy: 4.08, borrowApy: 6.27, canBorrow: true },
  BNB: { asset: 'BNB', priceUsd: MOCK_PRICES.BNB, collateralFactor: 0.78, liquidationThreshold: 0.8, supplyApy: 0.91, borrowApy: 2.35, canBorrow: false },
};

interface Book {
  wallet: Record<VenusAsset, bigint>;
  supplied: Record<VenusAsset, bigint>;
  borrowed: Record<VenusAsset, bigint>;
  collateral: Set<VenusAsset>;
}

const zero = (): Record<VenusAsset, bigint> => ({ USDC: 0n, USDT: 0n, BNB: 0n });

export function createVenusMock(ctx: MockProtocolContext): ProtocolAdapter<VenusActions> {
  const book = (i: number) => ctx.memory<Book>(i, () => ({ wallet: zero(), supplied: zero(), borrowed: zero(), collateral: new Set() }));

  function account(i: number): VenusAccount {
    const b = book(i);
    const gas = ctx.wallet.gas(i);
    const markets = VENUS_ASSETS.map((asset) => {
      const info = VENUS_MARKETS[asset];
      return {
        ...info,
        ...DEMO_MARKETS[asset],
        wallet: asset === 'BNB' ? gas : b.wallet[asset],
        supplied: b.supplied[asset],
        // 1 vToken = 0.02 underlying, as Venus's starting exchange rate.
        vTokens: (b.supplied[asset] * 50n * 10n ** 8n) / 10n ** BigInt(info.decimals),
        borrowed: b.borrowed[asset],
        allowance: 0n,
        collateral: b.collateral.has(asset),
      };
    });
    return summarize(ctx.address(i), markets, gas);
  }

  const wallet = (i: number) => ({ address: ctx.address(i) });
  const send = async (i: number, calls: SubWalletCall[], intent: SignIntent, opts?: ActionOptions): Promise<Hex[]> =>
    (await ctx.send(i, calls, { ...opts, intent: opts?.intent ?? intent })).map((r) => r.hash);
  const refuse = (r: { refusal: string | null }) => {
    if (r.refusal) throw new Error(r.refusal);
  };
  const noBnb = (asset: VenusAsset) => {
    if (asset === 'BNB') throw new Error('The demo keeps BNB for gas: supply USDC or USDT here, or switch to live mode to supply BNB');
  };

  const actions: VenusActions = {
    preview,
    maxBorrow,
    maxWithdraw,
    async account(i) {
      await ctx.sleep(300);
      return account(i);
    },

    async getTestTokens(i, p, opts) {
      if (p.amount <= 0n) throw new Error('Enter an amount above zero');
      const f = venusFaucet(p.asset);
      const call: SubWalletCall = { address: f.address, abi: testTokenAbi, functionName: 'allocateTo', args: [ctx.address(i), p.amount] };
      const hashes = await send(i, [call], testTokenIntent(f, p.amount, wallet(i)), opts);
      book(i).wallet[p.asset] += p.amount;
      return { hashes, detail: `Got ${fmt(p.amount, f.decimals)} ${f.symbol} (Venus test tokens)` };
    },

    async supply(i, p, opts) {
      noBnb(p.asset);
      const m = VENUS_MARKETS[p.asset];
      const a = account(i);
      refuse(preview(a, { kind: 'supply', asset: p.asset, amount: p.amount }));
      const b = book(i);
      const enter = !!p.collateral && !b.collateral.has(p.asset);
      const calls: SubWalletCall[] = [
        { address: m.underlying!, abi: erc20Abi, functionName: 'approve', args: [m.vToken, p.amount] },
        { address: m.vToken, abi: vTokenAbi, functionName: 'mint', args: [p.amount] },
        ...(enter ? [{ address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'enterMarkets', args: [[m.vToken]] }] : []),
      ];
      const hashes = await send(i, calls, supplyIntent(a, p.asset, p.amount, !!p.collateral, wallet(i)), opts);
      b.wallet[p.asset] -= p.amount;
      b.supplied[p.asset] += p.amount;
      if (enter) b.collateral.add(p.asset);
      return { hashes, detail: `Supplied ${fmt(p.amount, m.decimals)} ${m.symbol}${enter ? ' as collateral' : ''}` };
    },

    async withdraw(i, p, opts) {
      const m = VENUS_MARKETS[p.asset];
      const a = account(i);
      const cur = a.markets.find((x) => x.asset === p.asset)!;
      if (cur.supplied === 0n) throw new Error(`No ${m.symbol} is supplied`);
      const all = p.amount === 'all' || p.amount >= cur.supplied;
      const amount = all ? cur.supplied : (p.amount as bigint);
      refuse(preview(a, { kind: 'withdraw', asset: p.asset, amount }));
      const abi = m.underlying ? vTokenAbi : vBnbAbi;
      const call: SubWalletCall = all
        ? { address: m.vToken, abi, functionName: 'redeem', args: [cur.vTokens] }
        : { address: m.vToken, abi, functionName: 'redeemUnderlying', args: [amount] };
      const hashes = await send(i, [call], withdrawIntent(a, p.asset, amount, all, wallet(i)), opts);
      const b = book(i);
      b.supplied[p.asset] -= amount;
      b.wallet[p.asset] += amount;
      return { hashes, detail: `Withdrew ${all ? 'all ' : ''}${fmt(amount, m.decimals)} ${m.symbol}` };
    },

    async setCollateral(i, p, opts) {
      const m = VENUS_MARKETS[p.asset];
      const a = account(i);
      const b = book(i);
      if (b.collateral.has(p.asset) === p.enabled) return { hashes: [], detail: `${m.symbol} is already ${p.enabled ? 'collateral' : 'not collateral'}` };
      refuse(preview(a, { kind: 'collateral', asset: p.asset, enabled: p.enabled }));
      const call: SubWalletCall = p.enabled
        ? { address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'enterMarkets', args: [[m.vToken]] }
        : { address: VENUS_COMPTROLLER, abi: comptrollerAbi, functionName: 'exitMarket', args: [m.vToken] };
      const hashes = await send(i, [call], collateralIntent(a, p.asset, p.enabled, wallet(i)), opts);
      if (p.enabled) b.collateral.add(p.asset);
      else b.collateral.delete(p.asset);
      return { hashes, detail: p.enabled ? `${m.symbol} is now collateral` : `${m.symbol} is no longer collateral` };
    },

    async borrow(i, p, opts) {
      const m = VENUS_MARKETS[p.asset];
      const a = account(i);
      refuse(preview(a, { kind: 'borrow', asset: p.asset, amount: p.amount }));
      const call: SubWalletCall = { address: m.vToken, abi: m.underlying ? vTokenAbi : vBnbAbi, functionName: 'borrow', args: [p.amount] };
      const hashes = await send(i, [call], borrowIntent(a, p.asset, p.amount, wallet(i)), opts);
      const b = book(i);
      b.borrowed[p.asset] += p.amount;
      b.wallet[p.asset] += p.amount;
      return { hashes, detail: `Borrowed ${fmt(p.amount, m.decimals)} ${m.symbol}` };
    },

    async repay(i, p, opts): Promise<ActionResult> {
      noBnb(p.asset);
      const m = VENUS_MARKETS[p.asset];
      const a = account(i);
      const b = book(i);
      const debt = b.borrowed[p.asset];
      if (debt === 0n) throw new Error(`Nothing to repay: no ${m.symbol} is borrowed`);
      const all = p.amount === 'all' || p.amount >= debt;
      const amount = all ? debt : (p.amount as bigint);
      if (amount <= 0n) throw new Error('Enter an amount above zero');
      const need = all ? amount + repayBuffer(amount) : amount;
      let topUp = 0n;
      if (b.wallet[p.asset] < need) {
        if (!all) throw new Error(`This sub-wallet has only ${fmt(b.wallet[p.asset], m.decimals)} ${m.symbol}`);
        topUp = need - b.wallet[p.asset];
      }
      const calls: SubWalletCall[] = [
        ...(topUp > 0n ? [{ address: m.underlying!, abi: testTokenAbi, functionName: 'allocateTo', args: [ctx.address(i), topUp] }] : []),
        { address: m.underlying!, abi: erc20Abi, functionName: 'approve', args: [m.vToken, need] },
        { address: m.vToken, abi: vTokenAbi, functionName: 'repayBorrow', args: [all ? maxUint256 : amount] },
      ];
      const hashes = await send(i, calls, repayIntent(a, p.asset, amount, all, topUp, wallet(i)), opts);
      b.wallet[p.asset] += topUp - amount;
      b.borrowed[p.asset] -= amount;
      return { hashes, detail: `Repaid ${all ? 'all ' : ''}${fmt(amount, m.decimals)} ${m.symbol}` };
    },
  };

  return {
    meta: VENUS_META,
    async state(i) {
      await ctx.sleep(300);
      return venusState(i, account(i));
    },
    actions,
  };
}
