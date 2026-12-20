import type { FhevmChain } from "@fhevm/sdk/chains";
import type { Address } from "viem";
import { bscTestnet, hardhat } from "viem/chains";

import deployments from "@/generated/deployments.json";
import marketList from "@/generated/markets.json";

type Deployment = {
  testUsd: Address;
  confidentialUsd: Address;
  priceFeed: Address;
  exchange: Address;
  keeperFee: string;
  fhevmChain?: FhevmChain;
};

const all = deployments as unknown as Record<string, Deployment | undefined>;
const requested = process.env.NEXT_PUBLIC_CHAIN_ID;
const picked = requested ? Number(requested) : all["97"] ? 97 : 31337;
if (picked !== 97 && picked !== 31337) throw new Error(`Unsupported NEXT_PUBLIC_CHAIN_ID ${requested}`);
export const chainId: 97 | 31337 = picked;

const found = all[String(chainId)];
if (!found) throw new Error(`Blindspot is not deployed on chain ${chainId}`);

export const deployment = found;
export const isLocal = chainId === 31337;
export const chain = isLocal ? hardhat : bscTestnet;

export type Market = {
  id: number;
  symbol: string;
  name: string;
  kind: "crypto" | "stock";
  source: string;
  maxLeverage: number;
  maintenanceRate: bigint;
  tradingFeeRate: bigint;
  borrowRatePerSecond: bigint;
};

export const MARKETS: Market[] = marketList.map((m, id) => ({
  id,
  symbol: m.symbol,
  name: m.name,
  kind: m.kind as Market["kind"],
  source: m.source,
  maxLeverage: m.maxLeverage,
  maintenanceRate: BigInt(m.maintenanceRate),
  tradingFeeRate: BigInt(m.tradingFeeRate),
  borrowRatePerSecond: BigInt(m.borrowRatePerSecond),
}));
