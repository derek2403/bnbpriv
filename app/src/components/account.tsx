"use client";

import { createContext, useContext, useMemo, type ReactNode } from "react";
import type { Hex } from "viem";
import { useConnection, useReadContract } from "wagmi";

import { deployment, MARKETS } from "@/lib/deployment";
import { exchange, Status, useMyPositions, usePrices, type OraclePrice, type PositionView } from "@/lib/hooks";
import { liquidationPrice, MAX_U64, payoutAt } from "@/lib/math";
import { useSecrets } from "./privacy";

/** A position or order with whatever its owner can decrypt. `undefined` fields are not decrypted yet. */
export type Row = Omit<PositionView, "size" | "isLong" | "collateral" | "payout"> & {
  known: boolean;
  size?: bigint;
  collateral?: bigint;
  isLong?: boolean;
  limit?: bigint | null; // null: a market order
  stop?: bigint | null;
  target?: bigint | null;
  payout?: bigint;
  rejected: boolean;
  value?: bigint; // what closing now would pay
  pnl?: bigint;
  liquidation?: bigint | null;
  handles: { size: Hex; isLong: Hex; collateral: Hex; limit: Hex; lower: Hex; upper: Hex; payout: Hex };
};

type AccountState = {
  rows: Row[];
  prices: (OraclePrice | undefined)[];
  balanceHandle?: Hex;
  balance?: bigint;
  equity?: bigint;
  inOrders?: bigint;
  margin?: bigint;
  unrealized?: bigint;
  decryptError: unknown;
};

const AccountContext = createContext<AccountState | null>(null);

export function useAccount() {
  const value = useContext(AccountContext);
  if (!value) throw new Error("useAccount needs an AccountProvider");
  return value;
}

const isOpen = (status: number) => status === Status.Open || status === Status.Closing;

export function AccountProvider({ children }: { children: ReactNode }) {
  const { address } = useConnection();
  const prices = usePrices();
  const positions = useMyPositions();
  const balanceHandle = useReadContract({
    ...exchange, functionName: "balanceOf", args: address && [address],
    query: { enabled: !!address, refetchInterval: 3_000 },
  }).data;
  const secrets = useSecrets(deployment.exchange, [
    ...(balanceHandle ? [balanceHandle] : []),
    ...positions.flatMap((p) => [p.size, p.isLong, p.collateral, p.limitPrice, p.lowerTrigger, p.upperTrigger, p.payout]),
  ]);

  const state = useMemo<AccountState>(() => {
    const rows = positions.map(({ size: _size, isLong: _isLong, collateral: _collateral, payout: _payout, ...rest }): Row => {
      const p = { ...rest, size: _size, isLong: _isLong, collateral: _collateral, payout: _payout };
      const handles = { size: p.size, isLong: p.isLong, collateral: p.collateral, limit: p.limitPrice, lower: p.lowerTrigger, upper: p.upperTrigger, payout: p.payout };
      const size = secrets.uint(p.size);
      const collateral = secrets.uint(p.collateral);
      const isLong = secrets.bool(p.isLong);
      const limit = secrets.uint(p.limitPrice);
      const lower = secrets.uint(p.lowerTrigger);
      const upper = secrets.uint(p.upperTrigger);
      const known = [size, collateral, isLong, limit, lower, upper].every((v) => v !== undefined);
      if (!known) return { ...rest, handles, known, rejected: false };

      const low = lower === 0n ? null : lower!;
      const high = upper === MAX_U64 ? null : upper!;
      const row: Row = {
        ...rest, handles, known, size, collateral, isLong,
        limit: limit === MAX_U64 || limit === 0n ? null : limit,
        stop: isLong ? low : high,
        target: isLong ? high : low,
        payout: secrets.uint(p.payout),
        rejected: size === 0n && p.status !== Status.Cancelled,
      };
      const price = prices[p.marketId];
      if (isOpen(p.status) && !row.rejected && price) {
        const open = { size: size!, collateral: collateral!, isLong: isLong!, entryPrice: p.entryPrice, openedAt: p.openedAt };
        const market = MARKETS[p.marketId]!;
        row.value = payoutAt(open, market, price.price, price.timestamp);
        row.pnl = row.value - collateral!;
        row.liquidation = liquidationPrice(open, market, price.timestamp);
      }
      return row;
    });

    const balance = secrets.uint(balanceHandle);
    const live = rows.filter((r) => r.status === Status.Resting || isOpen(r.status));
    const ready = balance !== undefined && live.every((r) => r.known && (!isOpen(r.status) || r.rejected || r.value !== undefined));
    const sum = (pick: (r: Row) => bigint | undefined) => live.reduce((total, r) => total + (pick(r) ?? 0n), 0n);
    const inOrders = sum((r) => (r.status === Status.Resting ? r.collateral : 0n));
    const margin = sum((r) => (isOpen(r.status) ? r.collateral : 0n));
    const value = sum((r) => r.value);
    return {
      rows, prices, balanceHandle, balance,
      equity: ready ? balance! + inOrders + value : undefined,
      inOrders: ready ? inOrders : undefined,
      margin: ready ? margin : undefined,
      unrealized: ready ? sum((r) => r.pnl) : undefined,
      decryptError: secrets.error,
    };
    // secrets changes identity each render; its values are covered by the handles it decrypts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [positions, prices, balanceHandle, secrets.version]);

  return <AccountContext value={state}>{children}</AccountContext>;
}
