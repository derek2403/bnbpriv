import { bscTestnet } from 'viem/chains';

import type { Address, Asset, AssetSymbol } from './api.ts';

export { bscTestnet };
export const CHAIN_ID = 97 as const;

/**
 * Assets on BNB testnet. cUSDC is Zama's official confidential USDC; the others are our ERC-7984 wrappers
 * (deployed earlier with the swap batchers and still live). NVDA and TSLA are worthless test tokens.
 */
export const ASSETS: Record<AssetSymbol, Asset> = {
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
  },
  NVDA: {
    symbol: 'NVDA',
    name: 'Test NVIDIA (not a real share)',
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
    decimals: 6,
    confidential: '0x3936dbc1ad6fd00c5e2fb56792be3195ae254c95',
    underlying: '0xa5c0b5a93382e30ed42084d0ca5841c0e09cd432',
    underlyingDecimals: 18,
    official: false,
    testOnly: true,
  },
};

/** Swap batchers on BNB testnet, one per direction (keeper-dispatched, PancakeSwap V2). */
export const BATCHERS: { from: AssetSymbol; to: AssetSymbol; batcher: Address }[] = [
  { from: 'USDC', to: 'BNB', batcher: '0x1cc1b0a457056023f64c910ab4acab6288a08a8a' },
  { from: 'BNB', to: 'USDC', batcher: '0x68595474f54ed3105953d81ea7a6132b684639f4' },
  { from: 'USDC', to: 'NVDA', batcher: '0xff2d6df9b014c1ca0dfe73da273f1a5d3f5873eb' },
  { from: 'NVDA', to: 'USDC', batcher: '0x65714899af838e8ca7b781d97da7580d7ff1a3ec' },
  { from: 'USDC', to: 'TSLA', batcher: '0x5847d0bb05b935b96e97e91842b1ab0e3b0db327' },
  { from: 'TSLA', to: 'USDC', batcher: '0x98da080976faef5f60e5a2f1a87ae8a776519374' },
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
