"use client";

import { useRef, useState } from "react";
import { useConnection } from "wagmi";

import { deployment, MARKETS } from "@/lib/deployment";
import { encrypt } from "@/lib/fhevm";
import { formatPrice, formatSignedUsd, formatTime, formatUsd, parseDecimal } from "@/lib/format";
import { exchange, explain, Status, useSend, type PositionView } from "@/lib/hooks";
import { liquidationPrice, MAX_U64, payoutAt } from "@/lib/math";
import { Secret, type useSecrets } from "./privacy";
import { useToast } from "./toasts";

type Secrets = ReturnType<typeof useSecrets>;
type Price = { price: bigint; timestamp: bigint } | undefined;

export const isActive = (p: PositionView) =>
  p.status === Status.Pending || p.status === Status.Open || p.status === Status.Closing;

/** Everything about a position that only its owner can work out. */
export function reveal(p: PositionView, secrets: Secrets, price: Price) {
  const size = secrets.uint(p.size);
  const collateral = secrets.uint(p.collateral);
  const isLong = secrets.bool(p.isLong);
  const lower = secrets.uint(p.lowerTrigger);
  const upper = secrets.uint(p.upperTrigger);
  if (size === undefined || collateral === undefined || isLong === undefined || lower === undefined || upper === undefined) return null;
  const low = lower === 0n ? null : lower;
  const high = upper === MAX_U64 ? null : upper;
  const triggers = { stop: isLong ? low : high, target: isLong ? high : low };
  const opened = p.status === Status.Open || p.status === Status.Closing;
  const rejected = opened && size === 0n;
  if (!opened || rejected || !price) return { size, collateral, isLong, rejected, pnl: null, liquidation: null, ...triggers };

  const market = MARKETS[p.marketId]!;
  const open = { size, collateral, isLong, entryPrice: p.entryPrice, openedAt: p.openedAt };
  return {
    size, collateral, isLong, rejected, ...triggers,
    pnl: payoutAt(open, market, price.price, price.timestamp) - collateral,
    liquidation: liquidationPrice(open, market, price.timestamp),
  };
}

const tone = (value: bigint) => (value > 0n ? "text-up" : value < 0n ? "text-down" : "");
const TH = "px-3 py-2 text-left font-normal whitespace-nowrap";
const TD = "px-3 py-3 whitespace-nowrap font-mono tabular-nums";

export function OpenPositions({ positions, secrets, prices }: { positions: PositionView[]; secrets: Secrets; prices: Price[] }) {
  const send = useSend();
  const toast = useToast();
  const [busy, setBusy] = useState<bigint | null>(null);
  const [editing, setEditing] = useState<PositionView | null>(null);

  async function act(p: PositionView, functionName: "cancelOrder" | "requestClose", message: string) {
    setBusy(p.id);
    try {
      await send({ ...exchange, functionName, args: [p.id] });
      toast(message);
    } catch (error) {
      toast(explain(error), "error");
    } finally {
      setBusy(null);
    }
  }

  if (positions.length === 0) return <p className="px-4 py-8 text-sm text-muted">No open positions.</p>;
  return (
    <>
      <div className="relative overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="border-b border-line text-muted">
            <tr>
              {["Market", "Side", "Size", "Collateral", "Entry", "Price now", "Profit", "Liquidation", "Stop / target"].map((h) => (
                <th key={h} className={TH}>{h}</th>
              ))}
              <th className={TH}><span className="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            {positions.map((p) => {
              const price = prices[p.marketId];
              const r = reveal(p, secrets, price);
              const pending = p.status === Status.Pending;
              return (
                <tr key={p.id} className="border-b border-line last:border-0">
                  <td className={`${TD} font-sans font-medium`}>{MARKETS[p.marketId]?.symbol}</td>
                  <td className={TD}>
                    <Secret handle={p.isLong} width="2.5rem">
                      {r && <span className={r.rejected ? "text-muted" : r.isLong ? "text-up" : "text-down"}>{r.rejected ? "Rejected" : r.isLong ? "Long" : "Short"}</span>}
                    </Secret>
                  </td>
                  <td className={TD}><Secret handle={p.size}>{r && formatUsd(r.size)}</Secret></td>
                  <td className={TD}><Secret handle={p.collateral}>{r && formatUsd(r.collateral)}</Secret></td>
                  <td className={TD}>{pending ? "Next price" : formatPrice(p.entryPrice)}</td>
                  <td className={TD}>{price ? formatPrice(price.price) : "–"}</td>
                  <td className={TD}>
                    {pending ? "–" : <Secret>{r && (r.pnl === null ? "–" : <span className={tone(r.pnl)}>{formatSignedUsd(r.pnl)}</span>)}</Secret>}
                  </td>
                  <td className={TD}>
                    {pending ? "–" : <Secret>{r && (r.liquidation === null ? "–" : formatPrice(r.liquidation))}</Secret>}
                  </td>
                  <td className={TD}>
                    <Secret handle={p.lowerTrigger} width="7rem">
                      {r && `${r.stop ? formatPrice(r.stop) : "–"} / ${r.target ? formatPrice(r.target) : "–"}`}
                    </Secret>
                  </td>
                  <td className="px-3 py-3">
                    <div className="flex justify-end gap-2">
                      {pending && (
                        <button className="btn-quiet" disabled={busy === p.id} onClick={() => act(p, "cancelOrder", "Order cancelled and keeper fee returned.")}>
                          Cancel
                        </button>
                      )}
                      {p.status === Status.Open && (
                        <>
                          {r && !r.rejected && <button className="btn-quiet" onClick={() => setEditing(p)}>Edit</button>}
                          <button
                            className="btn-quiet"
                            disabled={busy === p.id}
                            onClick={() => act(p, "requestClose", r?.rejected ? "Clearing the rejected order." : "Closing at the next price.")}
                          >
                            {r?.rejected ? "Clear" : "Close"}
                          </button>
                        </>
                      )}
                      {p.status === Status.Closing && <span className="text-muted">Closing at next price</span>}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {positions.some((p) => reveal(p, secrets, undefined)?.rejected) && (
        <p className="border-t border-line px-4 py-3 text-sm text-muted">
          A rejected order broke a rule when it was filled, such as too much collateral or a full pool. Nothing was taken
          from your margin. Clear it to trade this market again.
        </p>
      )}
      {editing && <TriggerDialog key={editing.id} position={editing} secrets={secrets} price={prices[editing.marketId]} onClose={() => setEditing(null)} />}
    </>
  );
}

const asText = (price: bigint | null | undefined) => (price ? (Number(price) / 1e8).toString() : "");

function TriggerDialog({ position, secrets, price, onClose }: { position: PositionView; secrets: Secrets; price: Price; onClose: () => void }) {
  const { address } = useConnection();
  const dialog = useRef<HTMLDialogElement | null>(null);
  const current = reveal(position, secrets, undefined);
  const [stopText, setStop] = useState(asText(current?.stop));
  const [targetText, setTarget] = useState(asText(current?.target));
  const [busy, setBusy] = useState(false);
  const send = useSend();
  const toast = useToast();

  const stop = parseDecimal(stopText, 8);
  const target = parseDecimal(targetText, 8);
  const isLong = current?.isLong ?? true;
  const problem =
    (stopText && !stop) || (targetText && !target)
      ? "Enter valid prices, or leave a field empty."
      : price && stop && (isLong ? stop >= price.price : stop <= price.price)
        ? `The stop-loss must be ${isLong ? "below" : "above"} the current price.`
        : price && target && (isLong ? target <= price.price : target >= price.price)
          ? `The take-profit must be ${isLong ? "above" : "below"} the current price.`
          : null;

  async function save() {
    if (!address) return;
    setBusy(true);
    try {
      const { handles, inputProof } = await encrypt(deployment.exchange, address, [
        { type: "euint64", value: (isLong ? stop : target) ?? 0n },
        { type: "euint64", value: (isLong ? target : stop) ?? MAX_U64 },
      ]);
      await send({ ...exchange, functionName: "updateTriggers", args: [position.id, ...handles, inputProof] });
      toast("Stop-loss and take-profit updated.");
      onClose();
    } catch (error) {
      toast(explain(error), "error");
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={(node) => {
        dialog.current = node;
        if (node && !node.open) node.showModal();
      }}
      onClose={onClose}
      className="m-auto w-80 rounded-md border border-ink bg-sheet p-5 backdrop:bg-ink/40"
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <h2 className="font-medium">{MARKETS[position.marketId]?.symbol} triggers</h2>
        <label className="flex flex-col gap-1.5 text-sm">
          Stop-loss
          <input className="field" inputMode="decimal" placeholder="None" value={stopText} onChange={(e) => setStop(e.target.value)} />
        </label>
        <label className="flex flex-col gap-1.5 text-sm">
          Take-profit
          <input className="field" inputMode="decimal" placeholder="None" value={targetText} onChange={(e) => setTarget(e.target.value)} />
        </label>
        {problem && <p className="text-sm text-down">{problem}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-quiet h-10" onClick={() => dialog.current?.close()}>Cancel</button>
          <button className="btn" disabled={busy || !!problem}>{busy ? "Saving…" : "Save"}</button>
        </div>
      </form>
    </dialog>
  );
}

export function History({ positions, secrets }: { positions: PositionView[]; secrets: Secrets }) {
  if (positions.length === 0) return <p className="px-4 py-8 text-sm text-muted">No closed positions yet.</p>;
  return (
    <div className="relative overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="border-b border-line text-muted">
          <tr>
            {["Closed", "Market", "Side", "Size", "Entry", "Exit", "Profit", "Closed by"].map((h) => <th key={h} className={TH}>{h}</th>)}
          </tr>
        </thead>
        <tbody>
          {positions.map((p) => {
            const r = reveal(p, secrets, undefined);
            const payout = secrets.uint(p.payout);
            const pnl = r && payout !== undefined ? payout - r.collateral : undefined;
            const cancelled = p.status === Status.Cancelled;
            return (
              <tr key={p.id} className="border-b border-line last:border-0">
                <td className={TD}>{cancelled ? "–" : formatTime(p.closedAt)}</td>
                <td className={`${TD} font-sans font-medium`}>{MARKETS[p.marketId]?.symbol}</td>
                <td className={TD}>
                  <Secret handle={p.isLong} width="2.5rem">{r && (r.isLong ? "Long" : "Short")}</Secret>
                </td>
                <td className={TD}><Secret handle={p.size}>{r && formatUsd(r.size)}</Secret></td>
                <td className={TD}>{cancelled ? "–" : formatPrice(p.entryPrice)}</td>
                <td className={TD}>{cancelled ? "–" : formatPrice(p.exitPrice)}</td>
                <td className={TD}>
                  {cancelled ? "–" : (
                    <Secret handle={p.payout}>{pnl === undefined ? undefined : <span className={tone(pnl)}>{formatSignedUsd(pnl)}</span>}</Secret>
                  )}
                </td>
                <td className={`${TD} font-sans`}>{cancelled ? "Cancelled" : p.closedByCheck ? "Close check" : "You"}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
