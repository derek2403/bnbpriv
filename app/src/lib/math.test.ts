import assert from "node:assert/strict";
import { test } from "node:test";

import { liquidationPrice, ONE, payoutAt, tradingFee } from "./math.ts";

const rates = {
  tradingFeeRate: ONE / 2000n,
  maintenanceRate: ONE / 100n,
  borrowRatePerSecond: (1n << 64n) / 10_000n / 3600n,
};
const long = { size: 10_000_000000n, collateral: 1_000_000000n, isLong: true, entryPrice: 40_000_00000000n, openedAt: 0n };
const near = (a: bigint, b: number, tolerance: number) =>
  assert.ok(Math.abs(Number(a) - b) <= tolerance, `${a} is not near ${b}`);

test("payout follows price, direction and fees", () => {
  near(payoutAt(long, rates, 44_000_00000000n, 0n), 1_990_000000, 50_000);
  near(payoutAt({ ...long, isLong: false }, rates, 44_000_00000000n, 0n), 0, 0);
  near(payoutAt(long, rates, 40_000_00000000n, 3600n), 989_000000, 50_000);
});

test("profit is capped at the size and losses at the collateral", () => {
  near(payoutAt(long, rates, 200_000_00000000n, 0n), 10_990_000000, 50_000);
  assert.equal(payoutAt(long, rates, 1n, 0n), 0n);
});

test("liquidation price sits where equity meets maintenance", () => {
  for (const isLong of [true, false]) {
    const position = { ...long, isLong };
    const price = liquidationPrice(position, rates, 3600n)!;
    const maintenance = Number((long.size * rates.maintenanceRate) >> 20n);
    near(payoutAt(position, rates, price, 3600n), maintenance, 50_000);
  }
});

test("trading fee covers opening and closing", () => near(tradingFee(long.size, rates), 10_000000, 50_000));
