import { existsSync, readFileSync } from 'node:fs';

import { createFhevmBaseClient, setFhevmRuntimeConfig } from '@fhevm/sdk/viem';
import { createFhevmCleartextClient } from '@fhevm/sdk/viem/cleartext';
import { bscTestnet as fhevmBscTestnet, type FhevmChain } from '@fhevm/sdk/chains';
import { createPublicClient, createWalletClient, http, type Address, type Hex, type PublicClient } from 'viem';
import { mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';
import { bscTestnet, hardhat } from 'viem/chains';

const envFile = new URL('../.env', import.meta.url);
if (existsSync(envFile)) process.loadEnvFile(envFile);

const chainId = Number(process.env.CHAIN_ID || 31337);
const isLocal = chainId === 31337;
if (!isLocal && chainId !== 97) throw new Error(`Unsupported CHAIN_ID ${chainId}`);

const generated = (name: string) => new URL(`../../app/src/generated/${name}`, import.meta.url);
const readJson = <T>(name: string): T => JSON.parse(readFileSync(generated(name), 'utf8')) as T;

type Deployment = { priceFeed: Address; exchange: Address; fhevmChain?: FhevmChain };
const found = readJson<Record<string, Deployment>>('deployments.json')[chainId];
if (!found) throw new Error(`No deployment for chain ${chainId}. Run the deploy script first.`);
export const deployment = found;
export const markets = readJson<Array<{ symbol: string; source: string }>>('markets.json');

const key = process.env.KEEPER_PRIVATE_KEY as Hex | undefined;
if (!isLocal && !key) throw new Error('KEEPER_PRIVATE_KEY is required outside the local chain');
// The second account of Hardhat's public test mnemonic. Only ever used on chain 31337.
export const account = key
  ? privateKeyToAccount(key)
  : mnemonicToAccount('test test test test test test test test test test test junk', { addressIndex: 1 });

const chain = isLocal ? hardhat : bscTestnet;
const transport = http(process.env.RPC_URL || (isLocal ? 'http://127.0.0.1:8545' : undefined));
export const publicClient = createPublicClient({ chain, transport, pollingInterval: 500 }) as PublicClient;
export const walletClient = createWalletClient({ chain, transport, account });

setFhevmRuntimeConfig({});
// Public decryption only, so Zama's large encryption key is never loaded.
export const fhevm = isLocal
  ? createFhevmCleartextClient({ chain: deployment.fhevmChain!, publicClient })
  : createFhevmBaseClient({ chain: fhevmBscTestnet, publicClient });

export const settings = {
  /** Pause between two rounds of work. */
  tickMs: Number(process.env.TICK_MS || (isLocal ? 3_000 : 5_000)),
  /** Post a price at least this often, so that it never counts as stale. */
  heartbeatMs: Number(process.env.HEARTBEAT_MS || 60_000),
  /** Post early when a price moved by this share. */
  moveThreshold: Number(process.env.MOVE_THRESHOLD || 0.0005),
  /** Least time between two checks of the same resting order, after its first one. */
  restingCheckMs: Number(process.env.RESTING_CHECK_MS || 20_000),
  /** Routine checks waiting to be sent before new ones are left for a later tick. */
  maxQueuedChecks: Number(process.env.MAX_QUEUED_CHECKS || 20),
};
