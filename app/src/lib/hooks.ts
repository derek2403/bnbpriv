"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { BaseError, ContractFunctionRevertedError, type Abi, type Address, type TransactionReceipt } from "viem";
import { useConnection, useReadContract, useReadContracts } from "wagmi";
import { simulateContract, waitForTransactionReceipt, writeContract } from "wagmi/actions";

import { blindspotExchangeAbi, priceFeedAbi } from "@/generated/abis";
import { chainId, deployment, MARKETS } from "./deployment";
import { config } from "./wagmi";

export const exchange = { address: deployment.exchange, abi: blindspotExchangeAbi, chainId } as const;
const feed = { address: deployment.priceFeed, abi: priceFeedAbi, chainId } as const;

export const Status = { None: 0, Pending: 1, Open: 2, Closing: 3, Closed: 4, Cancelled: 5 } as const;

/** Latest on-chain price per market id. */
export function usePrices() {
  const { data } = useReadContracts({
    contracts: MARKETS.map((m) => ({ ...feed, functionName: "latest" as const, args: [BigInt(m.id)] as const })),
    query: { refetchInterval: 3_000 },
  });
  return MARKETS.map((_, i) => data?.[i]?.result?.[1]);
}

export function usePositions() {
  const { address } = useConnection();
  const ids = useReadContract({
    ...exchange,
    functionName: "positionsOf",
    args: address && [address],
    query: { enabled: !!address, refetchInterval: 3_000 },
  });
  // Newest first. Older history than this is not shown.
  const shown = [...(ids.data ?? [])].reverse().slice(0, 50);
  const positions = useReadContracts({
    contracts: shown.map((id) => ({ ...exchange, functionName: "getPosition" as const, args: [id] as const })),
    query: { enabled: shown.length > 0, refetchInterval: 3_000 },
  });
  return shown.flatMap((id, i) => {
    const result = positions.data?.[i]?.result;
    return result && result.trader === address ? [{ id, ...result }] : [];
  });
}

export type PositionView = ReturnType<typeof usePositions>[number];

const MESSAGES: Record<string, string> = {
  StalePrice: "This market has no recent price, so it takes no orders right now.",
  AlreadyActive: "You already have an order or position in this market.",
  PriceAlreadyPosted: "Too late to cancel: the price for this order is already posted.",
  OpeningIsPaused: "This market is not taking new positions.",
  WrongStatus: "This position has just changed. Refresh and try again.",
  FaucetCooldown: "The faucet gives each wallet test USD once a day.",
};

export function explain(error: unknown): string {
  if (error instanceof BaseError) {
    const revert = error.walk((e) => e instanceof ContractFunctionRevertedError);
    const name = revert instanceof ContractFunctionRevertedError ? revert.data?.errorName : undefined;
    if (name) return MESSAGES[name] ?? `The contract refused: ${name}.`;
    if (/rejected|denied/i.test(error.shortMessage)) return "You declined the request in your wallet.";
    if (/insufficient funds|exceeds the balance/i.test(error.message)) return "This wallet has too little BNB for the fee.";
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
      const { request } = await simulateContract(config, { ...call, account: address, chainId });
      const hash = await writeContract(config, request);
      const receipt = await waitForTransactionReceipt(config, { hash, chainId });
      if (receipt.status !== "success") throw new Error("The transaction failed.");
      await queryClient.invalidateQueries({ predicate: (q) => q.queryKey[0] !== "secrets" });
      return receipt;
    },
    [address, queryClient],
  );
}
