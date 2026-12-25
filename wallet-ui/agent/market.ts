import { formatUnits, parseUnits } from "viem";
import { coreMode, getSnap } from "../snap";

export type RequestName =
  | "quote_swap"
  | "prepare_swap"
  | "check_funds"
  | "get_job_status"
  | "pause_routine"
  | "read_memory";
export type Request = { id: string; name: RequestName; amount?: string; jobId?: string };
export function validAmount(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^(?:0|[1-9]\d?)(?:\.\d{1,6})?$/.test(value) &&
    Number(value) > 0 &&
    Number(value) <= 20
  );
}
export function validRequest(req: Request) {
  return (
    typeof req?.id === "string" &&
    /^[a-f0-9]{48}$/.test(req.id) &&
    ["quote_swap", "prepare_swap", "check_funds", "get_job_status", "pause_routine", "read_memory"].includes(
      req.name,
    ) &&
    (["get_job_status", "pause_routine", "read_memory"].includes(req.name) || validAmount(req.amount)) &&
    (!["get_job_status", "prepare_swap"].includes(req.name) ||
      (typeof req.jobId === "string" && /^[\w-]{1,48}$/.test(req.jobId)))
  );
}
export async function market() {
  return (await getSnap()).protocols.get("pancakeswap").actions;
}
export function order(amount: string) {
  if (!validAmount(amount)) throw Error("Enter more than zero and at most 20 USDC.");
  return { from: "USDC", to: "BNB", amountIn: parseUnits(amount, 6), slippageBps: 50 };
}
export async function price(amount: string, signal: AbortSignal) {
  const params = order(amount);
  const pool = await market();
  signal.throwIfAborted();
  const q = await pool.poolQuote(params, signal);
  signal.throwIfAborted();
  if (q.minOut <= 0n) throw Error("Amount too small for this pool.");
  const fee = q.kind === "v2" ? 0.25 : (q.fee ?? 0) / 10000;
  return {
    amount,
    output: formatUnits(q.amountOut, 18),
    minimum: formatUnits(q.minOut, 18),
    impact: q.impactBps / 100,
    route: q.route.join(" → "),
    fee,
    at: Date.now(),
    mode: coreMode(),
  };
}
export type Price = Awaited<ReturnType<typeof price>>;
export const summary = (q: Price) =>
  `${q.mode === "demo" ? "Demo" : "BSC testnet"} · PancakeSwap · ${q.amount} USDC → ≈${q.output} BNB. Minimum ${q.minimum} BNB. Impact ${q.impact}%. Pool fee ${q.fee}% per hop included. Gas excluded. Refresh after ${new Date(q.at + 30000).toISOString()}.`;
