"use client";

import Link from "next/link";
import { useState, type ReactNode } from "react";
import { useConnection, useReadContract } from "wagmi";

import { chainId, deployment, type Market } from "@/lib/deployment";
import { encrypt } from "@/lib/fhevm";
import { formatPrice, formatUsd, parseDecimal } from "@/lib/format";
import { exchange, explain, useSend } from "@/lib/hooks";
import { liquidationPrice, MAX_U64, tradingFee } from "@/lib/math";
import { WalletList } from "./header";
import { Secret, usePrivacy, useSecrets } from "./privacy";
import { useToast } from "./toasts";

const MIN_COLLATERAL = 10_000000n;

export function OrderForm({ market, price, busy }: { market: Market; price: bigint | undefined; busy: boolean }) {
  const { address, chainId: connectedChain } = useConnection();
  const { permit } = usePrivacy();
  const toast = useToast();
  const send = useSend();
  const [isLong, setIsLong] = useState(true);
  const [collateralText, setCollateral] = useState("");
  const [leverageChoice, setLeverage] = useState(5);
  const [stopText, setStop] = useState("");
  const [targetText, setTarget] = useState("");
  const [step, setStep] = useState<string | null>(null);

  const freeHandle = useReadContract({
    ...exchange, functionName: "freeMarginOf", args: address && [address],
    query: { enabled: !!address, refetchInterval: 3_000 },
  }).data;
  const free = useSecrets(deployment.exchange, freeHandle ? [freeHandle] : []).uint(freeHandle);

  const leverage = Math.min(leverageChoice, market.maxLeverage);
  const collateral = parseDecimal(collateralText, 6);
  const size = (collateral ?? 0n) * BigInt(leverage);
  const stop = parseDecimal(stopText, 8);
  const target = parseDecimal(targetText, 8);
  const liquidation =
    price && collateral
      ? liquidationPrice({ size, collateral, isLong, entryPrice: price, openedAt: 0n }, market, 0n)
      : null;

  // Anything the contract would silently reject is caught here, where it can still be explained.
  const problem = (() => {
    if (busy) return `Close your ${market.symbol} position before opening another.`;
    if (!price) return "Waiting for a price.";
    if (!collateral) return "Enter the collateral you want to put up.";
    if (collateral < MIN_COLLATERAL) return "The minimum collateral is $10.";
    if (free !== undefined && collateral > free) return "That is more than your free margin.";
    if (stopText && !stop) return "The stop-loss is not a valid price.";
    if (targetText && !target) return "The take-profit is not a valid price.";
    if (stop && (isLong ? stop >= price : stop <= price)) return `A ${isLong ? "long" : "short"} needs a stop-loss ${isLong ? "below" : "above"} the current price.`;
    if (target && (isLong ? target <= price : target >= price)) return `A ${isLong ? "long" : "short"} needs a take-profit ${isLong ? "above" : "below"} the current price.`;
    return null;
  })();

  async function submit() {
    if (!address || !collateral) return;
    try {
      setStep("Encrypting your order…");
      const lower = (isLong ? stop : target) ?? 0n;
      const upper = (isLong ? target : stop) ?? MAX_U64;
      const { handles, inputProof } = await encrypt(deployment.exchange, address, [
        { type: "euint64", value: size },
        { type: "ebool", value: isLong },
        { type: "euint64", value: collateral },
        { type: "euint64", value: lower },
        { type: "euint64", value: upper },
      ]);
      setStep("Confirm in your wallet…");
      await send({
        ...exchange, functionName: "submitOrder",
        args: [BigInt(market.id), ...handles, inputProof],
        value: 2n * BigInt(deployment.keeperFee),
      });
      toast("Order placed. It fills at the next price.");
      setCollateral("");
      setStop("");
      setTarget("");
    } catch (error) {
      toast(explain(error), "error");
    } finally {
      setStep(null);
    }
  }

  if (!address) {
    return (
      <div className="panel p-4">
        <p className="mb-2 px-3 text-sm">Connect a wallet to trade.</p>
        <WalletList />
      </div>
    );
  }

  const noMargin = permit !== null && free === 0n;
  return (
    <form
      className="panel flex flex-col gap-4 p-4"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div className="grid grid-cols-2 gap-2" role="group" aria-label="Direction">
        {[true, false].map((long) => (
          <button
            key={String(long)}
            type="button"
            aria-pressed={isLong === long}
            onClick={() => setIsLong(long)}
            className={`h-10 rounded border text-sm font-medium ${
              isLong === long
                ? long ? "border-up bg-up text-sheet" : "border-down bg-down text-sheet"
                : "border-line text-muted hover:border-ink hover:text-ink"
            }`}
          >
            {long ? "Long" : "Short"}
          </button>
        ))}
      </div>

      <label className="flex flex-col gap-1.5 text-sm">
        <span className="flex justify-between">
          Collateral
          <button
            type="button"
            className="text-muted hover:text-ink disabled:cursor-default"
            disabled={!free}
            onClick={() => free && setCollateral((Number(free) / 1e6).toString())}
          >
            Free: <Secret handle={freeHandle}>{free === undefined ? undefined : formatUsd(free)}</Secret>
          </button>
        </span>
        <input className="field" inputMode="decimal" placeholder="0.00" value={collateralText} onChange={(e) => setCollateral(e.target.value)} />
      </label>

      <label className="flex flex-col gap-1.5 text-sm">
        <span className="flex justify-between">
          Leverage <output className="font-mono">{leverage}×</output>
        </span>
        <input
          type="range" min={1} max={market.maxLeverage} value={leverage} className="accent-ink"
          onChange={(e) => setLeverage(Number(e.target.value))}
        />
      </label>

      <div className="grid grid-cols-2 gap-2">
        <label className="flex flex-col gap-1.5 text-sm">
          Stop-loss
          <input className="field" inputMode="decimal" placeholder="None" value={stopText} onChange={(e) => setStop(e.target.value)} />
        </label>
        <label className="flex flex-col gap-1.5 text-sm">
          Take-profit
          <input className="field" inputMode="decimal" placeholder="None" value={targetText} onChange={(e) => setTarget(e.target.value)} />
        </label>
      </div>

      <dl className="flex flex-col gap-1.5 border-t border-line pt-3 text-sm">
        <Line label="Size">{collateral ? formatUsd(size) : "–"}</Line>
        <Line label="Liquidation price, about">{liquidation ? formatPrice(liquidation) : "–"}</Line>
        <Line label="Trading fees, open and close">{collateral ? formatUsd(tradingFee(size, market)) : "–"}</Line>
        <Line label="Keeper fee">{(2 * Number(deployment.keeperFee)) / 1e18} BNB</Line>
      </dl>

      {noMargin ? (
        <Link href="/funds" className="btn">Add funds to trade</Link>
      ) : (
        <button className="btn" disabled={!!problem || !!step || connectedChain !== chainId}>
          {step ?? `Place ${isLong ? "long" : "short"}`}
        </button>
      )}
      <p className="min-h-10 text-sm text-muted">
        {step?.startsWith("Encrypting") ? "The first order after opening the page can take up to a minute." : noMargin ? "You have no free margin yet." : (problem ?? "Fills at the next posted price. Size, direction, collateral and triggers are encrypted before they leave your browser.")}
      </p>
    </form>
  );
}

function Line({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex justify-between gap-3">
      <dt className="text-muted">{label}</dt>
      <dd className="font-mono tabular-nums">{children}</dd>
    </div>
  );
}
