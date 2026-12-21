"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { BaseError, ContractFunctionRevertedError, type Abi, type Address, type TransactionReceipt } from "viem";
import { useConnection, useReadContract, useReadContracts } from "wagmi";
import { getGasPrice, simulateContract, waitForTransactionReceipt, writeContract } from "wagmi/actions";

import { blindspotExchangeAbi, priceFeedAbi, testUSDAbi } from "@/generated/abis";
import { chainId, deployment, isLocal, MARKETS, type Market } from "./deployment";
import { config } from "./wagmi";

export const exchange = { address: deployment.exchange, abi: blindspotExchangeAbi, chainId } as const;
export const feed = { address: deployment.priceFeed, abi: priceFeedAbi, chainId } as const;
export const usd = { address: deployment.testUsd, abi: testUSDAbi, chainId } as const;

export const Status = { None: 0, Resting: 1, Open: 2, Closing: 3, Closed: 4, Cancelled: 5 } as const;

export type OraclePrice = { round: bigint; price: bigint; timestamp: bigint };

/** Latest on-chain price per market id. */
export function usePrices(): (OraclePrice | undefined)[] {
  const { data } = useReadContracts({
    contracts: MARKETS.map((m) => ({ ...feed, functionName: "latest" as const, args: [BigInt(m.id)] as const })),
    query: { refetchInterval: 3_000 },
  });
  return MARKETS.map((_, i) => {
    const result = data?.[i]?.result;
    return result && { round: result[0], price: result[1].price, timestamp: result[1].timestamp };
  });
}

const read = (ids: readonly bigint[]) =>
  ids.map((id) => ({ ...exchange, functionName: "getPosition" as const, args: [id] as const }));

export function useMyPositions() {
  const { address } = useConnection();
  const ids = useReadContract({
    ...exchange, functionName: "positionsOf", args: address && [address],
    query: { enabled: !!address, refetchInterval: 3_000 },
  });
  // Newest first. Older history than this is not shown.
  const shown = [...(ids.data ?? [])].reverse().slice(0, 60);
  const positions = useReadContracts({ contracts: read(shown), query: { enabled: shown.length > 0, refetchInterval: 3_000 } });
  return shown.flatMap((id, i) => {
    const result = positions.data?.[i]?.result;
    return result && result.trader === address ? [{ id, ...result }] : [];
  });
}

export type PositionView = ReturnType<typeof useMyPositions>[number];

/** The most recent orders and positions of every trader, as anyone can read them on-chain. */
export function useRecentPositions(count = 40) {
  const total = useReadContract({ ...exchange, functionName: "positionCount", query: { refetchInterval: 3_000 } }).data ?? 0n;
  const ids: bigint[] = [];
  for (let id = total; id > 0n && ids.length < count; id--) ids.push(id);
  const positions = useReadContracts({ contracts: read(ids), query: { enabled: ids.length > 0, refetchInterval: 3_000 } });
  return ids.flatMap((id, i) => {
    const result = positions.data?.[i]?.result;
    return result ? [{ id, ...result }] : [];
  });
}

type MarketStats = { change24h: number; high24h: number; low24h: number };

/** 24-hour figures of the reference price the oracle follows. */
export function useMarketStats(market: Market) {
  return useQuery({
    queryKey: ["stats", market.source],
    refetchInterval: 60_000,
    queryFn: async (): Promise<MarketStats> => {
      const endTime = Date.now();
      const response = await fetch("https://api.hyperliquid.xyz/info", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "candleSnapshot", req: { coin: market.source, interval: "1h", startTime: endTime - 24 * 3600_000, endTime } }),
      });
      if (!response.ok) throw new Error(`Market data: ${response.status}`);
      const candles = (await response.json()) as { o: string; h: string; l: string; c: string }[];
      const first = Number(candles[0]!.o);
      const last = Number(candles.at(-1)!.c);
      return {
        change24h: ((last - first) / first) * 100,
        high24h: Math.max(...candles.map((c) => Number(c.h))),
        low24h: Math.min(...candles.map((c) => Number(c.l))),
      };
    },
  });
}

const MESSAGES: Record<string, string> = {
  StalePrice: "This market has no recent price, so it takes no orders right now.",
  AlreadyActive: "You already have an order or position in this market. Close or cancel it first.",
  OpeningIsPaused: "This market is not taking new orders.",
  WrongStatus: "This order or position has just changed. Try again.",
  FaucetCooldown: "The faucet gives each wallet test USD once a day.",
  NoNewPrice: "Waiting for a new price.",
  ERC20InsufficientBalance: "Your wallet does not hold that much test USD.",
};

export function explain(error: unknown): string {
  if (error instanceof BaseError) {
    const revert = error.walk((e) => e instanceof ContractFunctionRevertedError);
    const name = revert instanceof ContractFunctionRevertedError ? revert.data?.errorName : undefined;
    if (name) return MESSAGES[name] ?? `The contract refused: ${name}.`;
    if (/rejected|denied/i.test(error.shortMessage)) return "You declined the request in your wallet.";
    if (/insufficient funds|exceeds the balance/i.test(error.message)) return "This wallet has too little BNB for the network fee.";
    return error.shortMessage;
  }
  return error instanceof Error ? error.message : String(error);
}

type Call = { address: Address; abi: Abi; functionName: string; args?: readonly unknown[]; value?: bigint };

/** Simulates, sends and waits for a transaction, then refreshes everything on screen. */
export function useSend() {
  const queryClient = useQueryClient();
  const { address } = useConnection();
  return useCallback(
    async (call: Call): Promise<TransactionReceipt> => {
      // Busy BNB testnet nodes refuse transactions priced at the floor, so offer twice the quote.
      const gasPrice = isLocal ? undefined : (await getGasPrice(config, { chainId })) * 2n;
      const { request } = await simulateContract(config, { ...call, account: address, chainId, gasPrice });
      const hash = await writeContract(config, request);
      const receipt = await waitForTransactionReceipt(config, { hash, chainId });
      if (receipt.status !== "success") throw new Error("The transaction failed.");
      await queryClient.invalidateQueries({ predicate: (q) => !["secrets", "candles", "stats"].includes(q.queryKey[0] as string) });
      return receipt;
    },
    [address, queryClient],
  );
}
