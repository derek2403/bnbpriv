// The assets the wallet core knows, from its asset list (ASSETS, which takes the stocks from the deployment JSON), so
// screens follow the deployment instead of naming tickers.
import { ASSETS, STOCKS, isAssetSymbol, type AssetSymbol } from "@snap/utils/mock";

import { tokens } from "./data";

/** Every asset the core can hold privately, send, request or shield, in the core's order. */
export const ASSET_SYMBOLS: AssetSymbol[] = Object.keys(ASSETS);

/** The SNAP! stocks: worthless test tokens standing in for real shares on testnet, in listing order. */
export const STOCK_SYMBOLS: readonly AssetSymbol[] = STOCKS;

export const isAsset = isAssetSymbol;

/** The company or coin name the UI shows ("Apple"), not the core's "Test Apple (not a real share)". */
export const displayName = (symbol: string) =>
  tokens.find((t) => t.symbol === symbol)?.name ?? ASSETS[symbol]?.name.replace(/^Test (.+) \(not a real share\)$/, "$1") ?? symbol;
