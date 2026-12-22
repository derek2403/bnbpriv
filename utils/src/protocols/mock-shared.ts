import type { AssetSymbol } from '../api.ts';
import type { MockProtocolContext, ProtocolPosition, ProtocolState, TokenAmount } from './types.ts';

/** Demo prices, as mock.ts. */
export const MOCK_PRICES: Record<AssetSymbol, number> = { USDC: 1, BNB: 620.4, NVDA: 141.25, TSLA: 248.9 };

/** The demo sub-wallet's USDC and gas BNB (from the shared ledger) as TokenAmounts, plus `extra`. */
export function mockBalances(ctx: MockProtocolContext, subWallet: number, extra: TokenAmount[] = []): TokenAmount[] {
  const usdc = ctx.wallet.balance(subWallet, 'USDC');
  const gas = ctx.wallet.gas(subWallet);
  return [
    { symbol: 'USDC', decimals: 6, amount: usdc, usd: Number(usdc) / 1e6 },
    { symbol: 'BNB', decimals: 18, amount: gas, usd: (Number(gas) / 1e18) * MOCK_PRICES.BNB },
    ...extra,
  ];
}

export async function mockState(ctx: MockProtocolContext, subWallet: number, extra: TokenAmount[] = [], positions: ProtocolPosition[] = []): Promise<ProtocolState> {
  await ctx.sleep(300);
  return { subWallet, address: ctx.address(subWallet), balances: mockBalances(ctx, subWallet, extra), positions, at: Date.now() };
}

/** 6-decimal ledger units from a token's own units. */
export const toLedger = (amount: bigint, decimals: number) => (decimals >= 6 ? amount / 10n ** BigInt(decimals - 6) : amount * 10n ** BigInt(6 - decimals));
/** A token's own units from 6-decimal ledger units. */
export const fromLedger = (amount: bigint, decimals: number) => (decimals >= 6 ? amount * 10n ** BigInt(decimals - 6) : amount / 10n ** BigInt(6 - decimals));
