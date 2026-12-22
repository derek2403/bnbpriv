import { existsSync, readFileSync } from 'node:fs';

import { bscTestnet as fhevmBscTestnet } from '@fhevm/sdk/chains';
import { createFhevmBaseClient, setFhevmRuntimeConfig } from '@fhevm/sdk/viem';
import { ASSETS, BATCHERS, CONTRACTS, STOCK_LIST, type Address } from '@snap/utils';
import { createPublicClient, createWalletClient, getAddress, http, type Hex, type PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { bscTestnet } from 'viem/chains';

const envFile = new URL('../.env', import.meta.url);
if (existsSync(envFile)) process.loadEnvFile(envFile);

const chainId = Number(process.env.CHAIN_ID || 97);
if (chainId !== 97) throw new Error(`Unsupported CHAIN_ID ${chainId}: the backend runs on BNB testnet (97)`);

const key = process.env.KEEPER_PRIVATE_KEY as Hex | undefined;
if (!key) throw new Error('KEEPER_PRIVATE_KEY is required (see backend/.env.example)');
export const account = privateKeyToAccount(key);

const transport = http(process.env.RPC_URL || 'https://bsc-testnet-rpc.publicnode.com');
export const publicClient = createPublicClient({ chain: bscTestnet, transport, pollingInterval: 1_000 }) as PublicClient;
export const walletClient = createWalletClient({ chain: bscTestnet, transport, account });

setFhevmRuntimeConfig({});
/** Public decryption only, so Zama's large encryption key is never downloaded. */
export const fhevm = createFhevmBaseClient({ chain: fhevmBscTestnet, publicClient });

/** The SNAP! contracts from the latest deploy (contracts/scripts/deploy-snap.ts), if there was one. */
interface SnapDeployment {
  relay: Record<string, { address: Address; bucketSize: number; submitter: Address }>;
  paymentRequests: Address;
  perps?: Address;
  markets?: Address;
  rules?: Address;
  subAccount?: Address;
}
const deploymentFile = new URL('../../utils/src/generated/deployment-97.json', import.meta.url);
export const snapDeployment: SnapDeployment | null = existsSync(deploymentFile)
  ? (JSON.parse(readFileSync(deploymentFile, 'utf8')) as SnapDeployment)
  : null;

export const contracts = {
  priceFeed: getAddress(CONTRACTS.priceFeed),
  batchers: BATCHERS.map((b) => ({ ...b, batcher: getAddress(b.batcher) })),
  tokens: Object.values(ASSETS).map((a) => ({ symbol: a.symbol, address: getAddress(a.confidential) })),
};

export interface FeedMarket {
  id: number;
  symbol: string;
  /** Hyperliquid coin: "BTC", or "xyz:NVDA" on its stock dex. */
  source: string;
}

const BASE_MARKETS: FeedMarket[] = [
  { id: 0, symbol: 'BTC', source: 'BTC' },
  { id: 1, symbol: 'ETH', source: 'ETH' },
  { id: 2, symbol: 'BNB', source: 'BNB' },
  { id: 3, symbol: 'NVDA', source: 'xyz:NVDA' },
  { id: 4, symbol: 'TSLA', source: 'xyz:TSLA' },
];

/**
 * Markets in the price feed, by id, and where their price comes from (Hyperliquid; "xyz:" is its stock dex). The
 * tokenized stocks come from utils/src/generated/stocks-97.json (ids 5 on), deployed or not: a price can be posted
 * to any id, and the deploy seeds each pool at the price already on-chain. All go out in one post (jobs/prices.ts).
 */
export const markets: FeedMarket[] = [
  ...BASE_MARKETS,
  ...STOCK_LIST.filter((s) => !BASE_MARKETS.some((m) => m.id === s.marketId || m.symbol === s.symbol)).map((s) => ({ id: s.marketId, symbol: s.symbol, source: `xyz:${s.symbol}` })),
];
{
  const ids = markets.map((m) => m.id);
  if (new Set(ids).size !== ids.length || ids.some((id) => !Number.isInteger(id) || id < 0)) throw new Error(`Price feed market ids must be distinct whole numbers: ${ids.join(', ')}`);
}
/** A market's symbol by id, for the logs. */
export const marketSymbol = (id: number) => markets.find((m) => m.id === id)?.symbol ?? `market ${id}`;

const num = (name: string, fallback: number) => Number(process.env[name] || fallback);
export const settings = {
  /** Pause between two rounds of work. */
  tickMs: num('TICK_MS', 5_000),
  /** Post a price at least this often, so that it never counts as stale (the oracle allows 300 s). */
  heartbeatMs: num('HEARTBEAT_MS', 60_000),
  /** Post early when a price moved by this share. */
  moveThreshold: num('MOVE_THRESHOLD', 0.0005),
  /** How long a swap batch collects deposits before it is traded. */
  batchWaitMs: num('BATCH_WAIT_MS', 45_000),
  /** How far back to look for events when the backend starts, in blocks. */
  lookbackBlocks: BigInt(num('LOOKBACK_BLOCKS', 10_000)),
  /** Largest block range per log query (public RPCs limit it). */
  logChunk: BigInt(num('LOG_CHUNK', 3_000)),
  /** HTTP port of the backend API. */
  port: num('PORT', 8787),
};
