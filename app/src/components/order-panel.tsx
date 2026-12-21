"use client";

import { useState, type ReactNode } from "react";
import { useConnection } from "wagmi";

import { chainId, deployment, type Market } from "@/lib/deployment";
import { encrypt } from "@/lib/fhevm";
import { formatPrice, formatUsd, parseDecimal } from "@/lib/format";
import { exchange, explain, useSend } from "@/lib/hooks";
import { liquidationPrice, MAX_U64, tradingFee } from "@/lib/math";
import { useAccount } from "./account";
import { LockIcon } from "./icons";
import { Secret, usePrivacy } from "./privacy";
import { useToast } from "./toasts";
import { ConnectButton } from "./top-bar";
import { useTransfer } from "./transfer";

const MIN_COLLATERAL = 10_000000n;
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

export function OrderPanel({ market, price, busy }: { market: Market; price: bigint | undefined; busy: boolean }) {
  const { address, chainId: connectedChain } = useConnection();
  const { permit, unlock } = usePrivacy();
  const { balance, balanceHandle } = useAccount();
  const openTransfer = useTransfer();
  const toast = useToast();
  const send = useSend();

  const [type, setType] = useState<"market" | "limit">("market");
  const [isLong, setIsLong] = useState(true);
  const [sizeText, setSize] = useState("");
  const [leverageChoice, setLeverage] = useState(5);
  const [limitText, setLimit] = useState("");
  const [withTriggers, setWithTriggers] = useState(false);
  const [stopText, setStop] = useState("");
  const [targetText, setTarget] = useState("");
  const [step, setStep] = useState<string | null>(null);

  const leverage = Math.min(leverageChoice, market.maxLeverage);
  const size = parseDecimal(sizeText, 6);
  const collateral = size ? ceilDiv(size, BigInt(leverage)) : null;
  const limit = type === "limit" ? parseDecimal(limitText, 8) : null;
  const entry = limit ?? price;
  const stop = withTriggers ? parseDecimal(stopText, 8) : null;
  const target = withTriggers ? parseDecimal(targetText, 8) : null;
  const maxSize = balance !== undefined ? balance * BigInt(leverage) : undefined;
  const sizeShare = maxSize && size ? Math.min(100, Number((size * 100n) / maxSize)) : 0;
  const liquidation = entry && size && collateral ? liquidationPrice({ size, collateral, isLong, entryPrice: entry, openedAt: 0n }, market, 0n) : null;

  // Anything the contract would silently reject is caught here, where it can still be explained.
  const problem = (() => {
    if (busy) return `You already have a ${market.symbol} order or position. Close or cancel it first.`;
    if (!price) return "Waiting for a price.";
    if (type === "limit" && !limit) return "Enter a limit price.";
    if (!size) return "Enter a size.";
    if (collateral! < MIN_COLLATERAL) return `The minimum margin is $10, so the minimum size at ${leverage}× is ${formatUsd(MIN_COLLATERAL * BigInt(leverage), 0)}.`;
    if (balance !== undefined && collateral! > balance) return "Not enough available balance.";
    if (withTriggers && stopText && !stop) return "The stop-loss is not a valid price.";
    if (withTriggers && targetText && !target) return "The take-profit is not a valid price.";
    if (stop && entry && (isLong ? stop >= entry : stop <= entry)) return `The stop-loss must be ${isLong ? "below" : "above"} the entry price.`;
    if (target && entry && (isLong ? target <= entry : target >= entry)) return `The take-profit must be ${isLong ? "above" : "below"} the entry price.`;
    return null;
  })();

  async function submit() {
    if (!address || !size || !collateral) return;
    try {
      setStep("Encrypting…");
      const { handles, inputProof } = await encrypt(deployment.exchange, address, [
        { type: "euint64", value: size },
        { type: "ebool", value: isLong },
        { type: "euint64", value: collateral },
        { type: "euint64", value: limit ?? (isLong ? MAX_U64 : 0n) },
        { type: "euint64", value: (isLong ? stop : target) ?? 0n },
        { type: "euint64", value: (isLong ? target : stop) ?? MAX_U64 },
      ]);
      setStep("Confirm in wallet…");
      await send({ ...exchange, functionName: "placeOrder", args: [BigInt(market.id), ...handles, inputProof], value: 2n * BigInt(deployment.keeperFee) });
      toast(type === "market" ? "Order placed. It fills at the next price." : "Limit order placed. Its price is hidden.");
      setSize("");
      setStop("");
      setTarget("");
    } catch (error) {
      toast(explain(error), "error");
    } finally {
      setStep(null);
    }
  }

  let action: ReactNode;
  if (!address) action = <ConnectButton className="primary bg-text text-bg" label="Connect wallet to trade" />;
  else if (!permit) {
    action = (
      <button className="primary bg-accent text-bg" onClick={() => unlock().catch((e: unknown) => toast(explain(e), "error"))}>
        Enable private trading
      </button>
    );
  } else if (balance === 0n) action = <button className="primary bg-accent text-bg" onClick={() => openTransfer("deposit")}>Deposit to trade</button>;
  else {
    action = (
      <button className={`primary text-white ${isLong ? "bg-long" : "bg-short"}`} disabled={!!problem || !!step || connectedChain !== chainId} onClick={submit}>
        {step ?? `${isLong ? "Long" : "Short"} ${market.symbol}`}
      </button>
    );
  }

  return (
    <section aria-label="Place order" className="flex flex-col gap-3 p-3">
      <div className="flex gap-4 border-b border-line" role="tablist">
        {(["market", "limit"] as const).map((t) => (
          <button key={t} role="tab" aria-selected={type === t} className="tab capitalize" onClick={() => setType(t)}>{t}</button>
        ))}
      </div>

      <div className="grid grid-cols-2 gap-1 rounded-md bg-raised p-1" role="group" aria-label="Direction">
        {[true, false].map((long) => (
          <button
            key={String(long)} aria-pressed={isLong === long} onClick={() => setIsLong(long)}
            className={`h-8 rounded text-[13px] font-semibold transition-colors ${isLong === long ? (long ? "bg-long text-white" : "bg-short text-white") : "text-muted hover:text-text"}`}
          >
            {long ? "Long" : "Short"}
          </button>
        ))}
      </div>

      <div className="flex items-center justify-between text-xs">
        <span className="text-muted">Available</span>
        <span className="num"><Secret handle={balanceHandle}>{balance === undefined ? undefined : formatUsd(balance)}</Secret></span>
      </div>

      {type === "limit" && (
        <Field label="Limit price" suffix="USD" value={limitText} onChange={setLimit}
          action={price && <button className="text-[11px] text-accent" onClick={() => setLimit((Number(price) / 1e8).toString())}>Last</button>} />
      )}
      <Field label="Size" suffix="USD" value={sizeText} onChange={setSize} />

      <div className="flex items-center gap-3">
        <input
          type="range" min={0} max={100} step={1} aria-label="Share of available balance"
          className="h-1 flex-1 accent-text"
          value={sizeShare}
          onChange={(e) => maxSize && setSize((Number((maxSize * BigInt(e.target.value)) / 100n) / 1e6).toFixed(2))}
          disabled={!maxSize}
        />
        <div className="flex gap-1">
          {[25, 50, 100].map((pct) => (
            <button key={pct} className="chip h-6 px-1.5 text-[11px]" disabled={!maxSize} onClick={() => maxSize && setSize((Number((maxSize * BigInt(pct)) / 100n) / 1e6).toFixed(2))}>
              {pct === 100 ? "Max" : `${pct}%`}
            </button>
          ))}
        </div>
      </div>

      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between text-xs">
          <span className="text-muted">Leverage</span>
          <span className="num">{leverage}×</span>
        </div>
        <input type="range" min={1} max={market.maxLeverage} value={leverage} aria-label="Leverage" className="h-1 accent-text" onChange={(e) => setLeverage(Number(e.target.value))} />
        <div className="num flex justify-between text-[10px] text-dim">
          {[1, Math.round(market.maxLeverage / 4), Math.round(market.maxLeverage / 2), Math.round((market.maxLeverage * 3) / 4), market.maxLeverage].map((x, i) => <span key={i}>{x}×</span>)}
        </div>
      </div>

      <label className="flex items-center gap-2 text-xs text-muted">
        <input type="checkbox" checked={withTriggers} onChange={(e) => setWithTriggers(e.target.checked)} className="accent-text" />
        Take-profit / stop-loss
      </label>
      {withTriggers && (
        <div className="grid grid-cols-2 gap-2">
          <Field label="TP" value={targetText} onChange={setTarget} compact />
          <Field label="SL" value={stopText} onChange={setStop} compact />
        </div>
      )}

      <div className="mt-1 flex flex-col gap-3">
        {action}
        {address && permit && <p className="min-h-8 text-[11px] leading-snug text-muted">{problem ?? (type === "market" ? "Fills at the next oracle price." : "Rests until the oracle price reaches your hidden limit. When it fills, its side can be worked out from the prices it waited through.")}</p>}
      </div>

      <dl className="flex flex-col gap-1.5 border-t border-line pt-3 text-xs">
        <Line label="Margin">{collateral ? formatUsd(collateral) : "–"}</Line>
        <Line label="Entry price">{entry ? formatPrice(entry) : "–"}</Line>
        <Line label="Liquidation price">{liquidation ? formatPrice(liquidation) : "–"}</Line>
        <Line label="Fees, open and close">{size ? formatUsd(tradingFee(size, market)) : "–"}</Line>
        <Line label="Network keeper fee">{(2 * Number(deployment.keeperFee)) / 1e18} BNB</Line>
      </dl>

      <p className="flex gap-2 rounded-md bg-raised p-2.5 text-[11px] leading-snug text-muted">
        <LockIcon className="mt-px size-3.5 shrink-0 text-accent" />
        Size, side, margin, limit, take-profit and stop-loss are encrypted in your browser. Nobody else can read them, including us. Set TP/SL here: adding them later shows that something changed.
      </p>
    </section>
  );
}

function Field({ label, suffix, value, onChange, action, compact }: { label: string; suffix?: string; value: string; onChange: (v: string) => void; action?: ReactNode; compact?: boolean }) {
  return (
    <label className="input">
      <span className={`shrink-0 text-xs text-muted ${compact ? "" : "w-16"}`}>{label}</span>
      <input inputMode="decimal" placeholder={compact ? "Price" : "0.00"} value={value} onChange={(e) => onChange(e.target.value)} />
      {action}
      {suffix && <span className="text-xs text-dim">{suffix}</span>}
    </label>
  );
}

function Line({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex justify-between gap-3">
      <dt className="text-muted">{label}</dt>
      <dd className="num">{children}</dd>
    </div>
  );
}
