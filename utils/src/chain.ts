import { bscTestnet } from 'viem/chains';

import type { Address, Asset, AssetSymbol } from './api.ts';
import stocksFile from './generated/stocks-97.json' with { type: 'json' };

export { bscTestnet };
export const CHAIN_ID = 97 as const;

/** One tokenized stock of contracts/deployments/stocks-97.json (copied to utils/src/generated/stocks-97.json). */
export interface StockDeployment {
  symbol: string;
  /** The company, e.g. "Apple". */
  name: string;
  /** PriceFeed market id of its price (posted by the backend from Hyperliquid's "xyz:<symbol>"). */
  marketId: number;
  /** TestAsset: the public ERC-20 (decimals below). */
  underlying: string;
  /** ConfidentialAsset: the ERC-7984 wrapper (6 decimals). */
  confidential: string;
  decimals: number;
  /** PancakeSwapBatcher USDC to the stock. */
  batcherBuy: string;
  /** PancakeSwapBatcher the stock to USDC. */
  batcherSell: string;
  /** PancakeSwap v2 USDC/stock pair. */
  pair: string;
}

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const isSet = (a: string | undefined): a is Address => typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a) && a !== ZERO_ADDRESS;
/** Confidential wrappers have 6 decimals, whatever the underlying token has. */
const CONFIDENTIAL_DECIMALS = 6;

/**
 * The assets and batchers of a stocks file. A stock comes in once both its tokens are deployed (the file starts
 * as a placeholder with zero addresses), and each batcher once it and the pool are; a symbol already known, or one
 * that isn't a plain ticker, is left out.
 */
export function stocksFrom(file: { stocks: StockDeployment[] }, known: readonly string[] = []) {
  const assets: Asset[] = [];
  const batchers: { from: AssetSymbol; to: AssetSymbol; batcher: Address }[] = [];
  const seen = new Set(known);
  for (const s of file.stocks) {
    if (seen.has(s.symbol) || !/^[A-Z][A-Z0-9.]{0,9}$/.test(s.symbol) || !isSet(s.underlying) || !isSet(s.confidential)) continue;
    seen.add(s.symbol);
    assets.push({
      symbol: s.symbol,
      name: `Test ${s.name} (not a real share)`,
      market: s.marketId,
      decimals: CONFIDENTIAL_DECIMALS,
      confidential: s.confidential,
      underlying: s.underlying,
      underlyingDecimals: s.decimals,
      official: false,
      testOnly: true,
    });
    // A batcher trades on the pool: without one every batch would be cancelled, so it waits for the pair too.
    if (!isSet(s.pair)) continue;
    if (isSet(s.batcherBuy)) batchers.push({ from: 'USDC', to: s.symbol, batcher: s.batcherBuy });
    if (isSet(s.batcherSell)) batchers.push({ from: s.symbol, to: 'USDC', batcher: s.batcherSell });
  }
  return { assets, batchers };
}

/** Every stock in the stocks file, deployed or not (the backend posts their prices; the UI may list them). */
export const STOCK_LIST: readonly StockDeployment[] = (stocksFile as { stocks: StockDeployment[] }).stocks;

const BASE_ASSETS = {
  USDC: {
    symbol: 'USDC',
    name: 'USD Coin',
    decimals: 6,
    confidential: '0xbD875FBC6048461f703691793049Da082CeF9e78',
    underlying: '0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC',
    underlyingDecimals: 6,
    official: true,
    testOnly: false,
  },
  BNB: {
    symbol: 'BNB',
    name: 'BNB',
    decimals: 6,
    confidential: '0x773d2292ef3e49084102ca5c2530f4d2b8f503a3',
    underlying: '0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd', // WBNB
    underlyingDecimals: 18,
    official: false,
    testOnly: false,
    market: 2,
  },
  NVDA: {
    symbol: 'NVDA',
    name: 'Test NVIDIA (not a real share)',
    market: 3,
    decimals: 6,
    confidential: '0x17a9704f035bc3c66e08694f3a382ede6fabf1f5',
    underlying: '0xb80ab786cd778bc6773e64e2f8f2c01e07fe4d11',
    underlyingDecimals: 18,
    official: false,
    testOnly: true,
  },
  TSLA: {
    symbol: 'TSLA',
    name: 'Test Tesla (not a real share)',
    market: 4,
    decimals: 6,
    confidential: '0x3936dbc1ad6fd00c5e2fb56792be3195ae254c95',
    underlying: '0xa5c0b5a93382e30ed42084d0ca5841c0e09cd432',
    underlyingDecimals: 18,
    official: false,
    testOnly: true,
  },
} satisfies Record<'USDC' | 'BNB' | 'NVDA' | 'TSLA', Asset>;

const STOCKS_DEPLOYED = stocksFrom({ stocks: [...STOCK_LIST] }, Object.keys(BASE_ASSETS));

/**
 * Assets on BNB testnet. cUSDC is Zama's official confidential USDC; the others are our ERC-7984 wrappers. NVDA and
 * TSLA (deployed earlier with the swap batchers and still live) and the stocks of generated/stocks-97.json are
 * worthless test tokens. A symbol not listed here is not an asset: check with `isAssetSymbol`.
 */
export const ASSETS: Record<AssetSymbol, Asset> = { ...BASE_ASSETS, ...Object.fromEntries(STOCKS_DEPLOYED.assets.map((a) => [a.symbol, a])) };

/**
 * The asset `symbol` names. Throws for a symbol that isn't listed (a stock not deployed yet, a stale record), so
 * callers get an Asset, never undefined, under any compiler settings (the extension checks indexed access).
 */
export function assetOf(symbol: AssetSymbol): Asset {
  const a = Object.hasOwn(ASSETS, symbol) ? ASSETS[symbol] : undefined;
  if (!a) throw new Error(`Unknown asset ${symbol}`);
  return a;
}

/** Whether `symbol` is one of ASSETS (a string from a link, the UI or a stored record). */
export const isAssetSymbol = (symbol: unknown): symbol is AssetSymbol => typeof symbol === 'string' && Object.hasOwn(ASSETS, symbol);

/** The tokenized stocks among ASSETS (test tokens priced from Hyperliquid's stock dex), in listing order. */
export const STOCKS: AssetSymbol[] = Object.values(ASSETS)
  .filter((a) => a.testOnly)
  .map((a) => a.symbol);

/** Swap batchers on BNB testnet, one per direction (keeper-dispatched, PancakeSwap V2). */
export const BATCHERS: { from: AssetSymbol; to: AssetSymbol; batcher: Address }[] = [
  { from: 'USDC', to: 'BNB', batcher: '0x1cc1b0a457056023f64c910ab4acab6288a08a8a' },
  { from: 'BNB', to: 'USDC', batcher: '0x68595474f54ed3105953d81ea7a6132b684639f4' },
  { from: 'USDC', to: 'NVDA', batcher: '0xff2d6df9b014c1ca0dfe73da273f1a5d3f5873eb' },
  { from: 'NVDA', to: 'USDC', batcher: '0x65714899af838e8ca7b781d97da7580d7ff1a3ec' },
  { from: 'USDC', to: 'TSLA', batcher: '0x5847d0bb05b935b96e97e91842b1ab0e3b0db327' },
  { from: 'TSLA', to: 'USDC', batcher: '0x98da080976faef5f60e5a2f1a87ae8a776519374' },
  ...STOCKS_DEPLOYED.batchers,
];

/** Other live testnet contracts reused from the earlier deployment. */
export const CONTRACTS = {
  priceFeed: '0xa8b1c1c13dade03e5b987d88550966e9bb6056c4',
  oracle: '0x84faf39fe20b22edc9805f5d79ea1a26309b8b8a',
  pancakeRouter: '0xD99D1c33F9fC3444f8101754aBC46c52416550D1',
} as const satisfies Record<string, Address>;

/** Zama's relayer for BNB testnet. */
export const ZAMA_RELAYER_URL = 'https://relayer.testnet.zama.org';

/**
 * Zama's access-control list on BNB testnet (ACL v0.5.0, the address in @fhevm/sdk's bscTestnet chain). It records
 * who may decrypt what, including read access an account gives another (delegateForUserDecryption).
 */
export const ZAMA_ACL: Address = '0x9Adac873Ae2f737AF011f0778305Cff0B220ac36';

/** BIP-44 branches derived from the one recovery phrase (account index in m/44'/60'/account'/0/i). */
export const BRANCH = {
  main: 0,
  subWallet: 1,
  receive: 2,
  voucher: 3,
} as const;
