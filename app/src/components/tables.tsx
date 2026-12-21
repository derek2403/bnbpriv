"use client";

import { useRef, useState, type ReactNode } from "react";
import type { Hex } from "viem";
import { useConnection } from "wagmi";
import { readContract } from "wagmi/actions";

import { deployment, MARKETS } from "@/lib/deployment";
import { decryptPublic, encrypt } from "@/lib/fhevm";
import { formatPercent, formatPrice, formatSignedUsd, formatTime, formatUsd, parseDecimal } from "@/lib/format";
import { exchange, explain, Status, useSend } from "@/lib/hooks";
import { MAX_U64 } from "@/lib/math";
import { config } from "@/lib/wagmi";
import { useAccount, type Row } from "./account";
import { Activity } from "./activity";
import { PencilIcon } from "./icons";
import { MarketBadge } from "./market-bar";
import { Secret, usePrivacy } from "./privacy";
import { useToast } from "./toasts";

type Tab = "positions" | "orders" | "history" | "activity";
const TH = "px-3 py-2 text-left font-normal whitespace-nowrap";
const TD = "num px-3 py-2.5 whitespace-nowrap";
const tone = (v: bigint) => (v > 0n ? "text-long" : v < 0n ? "text-short" : "");
const isOpen = (r: Row) => r.status === Status.Open || r.status === Status.Closing;

export function Tables() {
  const { address } = useConnection();
  const { rows, decryptError } = useAccount();
  const [tab, setTab] = useState<Tab>("positions");
  const positions = rows.filter(isOpen);
  const orders = rows.filter((r) => r.status === Status.Resting);
  const history = rows.filter((r) => r.status === Status.Closed || r.status === Status.Cancelled);

  const tabs: [Tab, string, string?][] = [
    ["positions", `Positions${positions.length ? ` (${positions.length})` : ""}`],
    ["orders", `Open orders${orders.length ? ` (${orders.length})` : ""}`],
    ["history", "History"],
    ["activity", "Activity", "xl:hidden"],
  ];

  return (
    <section aria-label="Account" className="flex h-full min-h-0 flex-col">
      <div role="tablist" className="flex h-9 shrink-0 items-end gap-5 border-b border-line px-3">
        {tabs.map(([key, label, className]) => (
          <button key={key} role="tab" aria-selected={tab === key} onClick={() => setTab(key)} className={`tab ${className ?? ""}`}>{label}</button>
        ))}
      </div>
      <div className="relative min-h-0 flex-1 overflow-auto">
        {tab === "activity" ? (
          <div className="h-80"><Activity /></div>
        ) : !address ? (
          <Empty>Connect a wallet to see your positions and orders.</Empty>
        ) : tab === "positions" ? (
          <Positions rows={positions} />
        ) : tab === "orders" ? (
          <Orders rows={orders} />
        ) : (
          <History rows={history} />
        )}
      </div>
      {!!decryptError && <p className="shrink-0 border-t border-line px-3 py-2 text-xs text-short">Your account could not be decrypted. Retrying on the next change.</p>}
    </section>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="px-3 py-8 text-center text-xs text-muted">{children}</p>;
}

function useAction() {
  const send = useSend();
  const toast = useToast();
  const [busy, setBusy] = useState<bigint | null>(null);
  const run = async (id: bigint, functionName: "cancelOrder" | "requestClose", message: string) => {
    setBusy(id);
    try {
      if (functionName === "requestClose") {
        await send({ ...exchange, functionName, args: [id] });
      } else {
        // While the latest fill check is open, cancelling needs the proof that it said no. If it said
        // yes, the order has in effect filled, so it is filled instead.
        const { lastCheckId } = await readContract(config, { ...exchange, functionName: "getPosition", args: [id] });
        let proof: Hex = "0x";
        if (lastCheckId > 0n) {
          const [, , , requestedAt, finalized, answer] = await readContract(config, { ...exchange, functionName: "checks", args: [lastCheckId] });
          if (!finalized && Date.now() / 1000 - Number(requestedAt) < 240) {
            const { clearValues, checkSignaturesArgs } = await decryptPublic(answer);
            if (clearValues[0].value === true) {
              await send({ ...exchange, functionName: "finalizeCheck", args: [lastCheckId, true, checkSignaturesArgs.decryptionProof] });
              toast("Too late to cancel: the order had already reached its price, so it is now filled.");
              return;
            }
            proof = checkSignaturesArgs.decryptionProof;
          }
        }
        await send({ ...exchange, functionName, args: [id, proof] });
      }
      toast(message);
    } catch (error) {
      toast(explain(error), "error");
    } finally {
      setBusy(null);
    }
  };
  return { busy, run };
}

function Market({ r }: { r: Row }) {
  const market = MARKETS[r.marketId]!;
  return (
    <span className="flex items-center gap-2 font-sans">
      <MarketBadge market={market} />
      <span className="font-medium">{market.symbol}</span>
    </span>
  );
}

function Side({ r }: { r: Row }) {
  return (
    <Secret handle={r.handles.isLong} width="2.5rem">
      {r.known && (r.rejected ? <span className="text-muted">Rejected</span> : <span className={r.isLong ? "text-long" : "text-short"}>{r.isLong ? "Long" : "Short"}</span>)}
    </Secret>
  );
}

function Leverage({ r }: { r: Row }) {
  const { view } = usePrivacy();
  if (view === "public" || !r.known || r.rejected || !r.collateral) return null;
  return <span className="ml-1.5 rounded bg-raised px-1 text-[10px] text-muted">{Number(r.size!) / Number(r.collateral) < 9.95 ? (Number(r.size!) / Number(r.collateral)).toFixed(1) : Math.round(Number(r.size!) / Number(r.collateral))}×</span>;
}

function Positions({ rows }: { rows: Row[] }) {
  const { prices } = useAccount();
  const { busy, run } = useAction();
  const [editing, setEditing] = useState<Row | null>(null);
  if (rows.length === 0) return <Empty>No open positions.</Empty>;
  return (
    <>
      <table className="w-full text-xs">
        <thead className="sticky top-0 bg-panel text-dim">
          <tr>{["Market", "Side", "Size", "Entry", "Mark", "Liq. price", "Margin", "PnL (ROE)", "TP / SL", ""].map((h, i) => <th key={i} className={TH}>{h}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const mark = prices[r.marketId]?.price;
            return (
              <tr key={r.id} className="border-t border-line hover:bg-raised/50">
                <td className={TD}><Market r={r} /></td>
                <td className={TD}><Side r={r} /><Leverage r={r} /></td>
                <td className={TD}><Secret handle={r.handles.size}>{r.known && formatUsd(r.size!)}</Secret></td>
                <td className={TD}>{formatPrice(r.entryPrice)}</td>
                <td className={TD}>{mark ? formatPrice(mark) : "–"}</td>
                <td className={TD}><Secret>{r.known && (r.liquidation ? <span className="text-accent">{formatPrice(r.liquidation)}</span> : "–")}</Secret></td>
                <td className={TD}><Secret handle={r.handles.collateral}>{r.known && formatUsd(r.collateral!)}</Secret></td>
                <td className={TD}>
                  <Secret width="6rem">
                    {r.known && (r.pnl === undefined ? "–" : (
                      <span className={tone(r.pnl)}>{formatSignedUsd(r.pnl)} <span className="opacity-70">({formatPercent((Number(r.pnl) / Number(r.collateral || 1n)) * 100)})</span></span>
                    ))}
                  </Secret>
                </td>
                <td className={TD}>
                  <span className="inline-flex items-center gap-1.5">
                    <Secret handle={r.handles.lower} width="6rem">{r.known && `${r.target ? formatPrice(r.target) : "–"} / ${r.stop ? formatPrice(r.stop) : "–"}`}</Secret>
                    {r.status === Status.Open && r.known && !r.rejected && (
                      <button aria-label="Edit take-profit and stop-loss" className="text-muted hover:text-text" onClick={() => setEditing(r)}><PencilIcon className="size-3.5" /></button>
                    )}
                  </span>
                </td>
                <td className="px-3 py-2 text-right">
                  {r.status === Status.Closing ? <span className="text-muted">Closing…</span> : (
                    <button className="chip" disabled={busy === r.id} onClick={() => run(r.id, "requestClose", r.rejected ? "Clearing." : "Closing at the next price.")}>
                      {r.rejected ? "Clear" : "Close"}
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {editing && <TriggerDialog key={editing.id} row={editing} onClose={() => setEditing(null)} />}
    </>
  );
}

function Orders({ rows }: { rows: Row[] }) {
  const { busy, run } = useAction();
  if (rows.length === 0) return <Empty>No open orders.</Empty>;
  return (
    <table className="w-full text-xs">
      <thead className="sticky top-0 bg-panel text-dim">
        <tr>{["Placed", "Market", "Type", "Side", "Size", "Price", "Margin", "TP / SL", ""].map((h, i) => <th key={i} className={TH}>{h}</th>)}</tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.id} className="border-t border-line hover:bg-raised/50">
            <td className={`${TD} text-muted`}>{formatTime(r.submittedAt)}</td>
            <td className={TD}><Market r={r} /></td>
            <td className={TD}><Secret handle={r.handles.limit} width="3rem">{r.known && (r.limit ? "Limit" : "Market")}</Secret></td>
            <td className={TD}><Side r={r} /></td>
            <td className={TD}><Secret handle={r.handles.size}>{r.known && formatUsd(r.size!)}</Secret></td>
            <td className={TD}><Secret handle={r.handles.limit}>{r.known && (r.limit ? formatPrice(r.limit) : "Next price")}</Secret></td>
            <td className={TD}><Secret handle={r.handles.collateral}>{r.known && formatUsd(r.collateral!)}</Secret></td>
            <td className={TD}><Secret handle={r.handles.lower} width="6rem">{r.known && `${r.target ? formatPrice(r.target) : "–"} / ${r.stop ? formatPrice(r.stop) : "–"}`}</Secret></td>
            <td className="px-3 py-2 text-right">
              <button className="chip" disabled={busy === r.id} onClick={() => run(r.id, "cancelOrder", "Order cancelled. Margin and keeper fee returned.")}>Cancel</button>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function History({ rows }: { rows: Row[] }) {
  if (rows.length === 0) return <Empty>No closed positions yet.</Empty>;
  return (
    <table className="w-full text-xs">
      <thead className="sticky top-0 bg-panel text-dim">
        <tr>{["Closed", "Market", "Side", "Size", "Entry", "Exit", "PnL", "Closed by"].map((h) => <th key={h} className={TH}>{h}</th>)}</tr>
      </thead>
      <tbody>
        {rows.map((r) => {
          const cancelled = r.status === Status.Cancelled;
          const pnl = r.known && r.payout !== undefined ? r.payout - r.collateral! : undefined;
          return (
            <tr key={r.id} className="border-t border-line hover:bg-raised/50">
              <td className={`${TD} text-muted`}>{formatTime(cancelled ? r.submittedAt : r.closedAt)}</td>
              <td className={TD}><Market r={r} /></td>
              <td className={TD}><Side r={r} /></td>
              <td className={TD}><Secret handle={r.handles.size}>{r.known && formatUsd(r.size!)}</Secret></td>
              <td className={TD}>{r.entryPrice ? formatPrice(r.entryPrice) : "–"}</td>
              <td className={TD}>{r.exitPrice ? formatPrice(r.exitPrice) : "–"}</td>
              <td className={TD}>{cancelled ? "–" : <Secret handle={r.handles.payout}>{pnl === undefined ? undefined : <span className={tone(pnl)}>{formatSignedUsd(pnl)}</span>}</Secret>}</td>
              <td className={`${TD} font-sans text-muted`}>{cancelled ? "Cancelled" : r.closedByCheck ? "TP / SL / liquidation" : "You"}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

const asText = (price: bigint | null | undefined) => (price ? (Number(price) / 1e8).toString() : "");

function TriggerDialog({ row, onClose }: { row: Row; onClose: () => void }) {
  const { address } = useConnection();
  const { prices } = useAccount();
  const dialog = useRef<HTMLDialogElement | null>(null);
  const [targetText, setTarget] = useState(asText(row.target));
  const [stopText, setStop] = useState(asText(row.stop));
  const [busy, setBusy] = useState(false);
  const send = useSend();
  const toast = useToast();
  const { view } = usePrivacy();

  const stop = parseDecimal(stopText, 8);
  const target = parseDecimal(targetText, 8);
  const price = prices[row.marketId]?.price;
  const isLong = row.isLong ?? true;
  const problem =
    (stopText && !stop) || (targetText && !target)
      ? "Enter valid prices, or leave a field empty."
      : price && stop && (isLong ? stop >= price : stop <= price)
        ? `The stop-loss must be ${isLong ? "below" : "above"} the mark price.`
        : price && target && (isLong ? target <= price : target >= price)
          ? `The take-profit must be ${isLong ? "above" : "below"} the mark price.`
          : null;

  async function save() {
    if (!address) return;
    setBusy(true);
    try {
      const { handles, inputProof } = await encrypt(deployment.exchange, address, [
        { type: "euint64", value: (isLong ? stop : target) ?? 0n },
        { type: "euint64", value: (isLong ? target : stop) ?? MAX_U64 },
      ]);
      await send({ ...exchange, functionName: "updateTriggers", args: [row.id, ...handles, inputProof] });
      toast("Take-profit and stop-loss updated. Both stay encrypted.");
      onClose();
    } catch (error) {
      toast(explain(error), "error");
      setBusy(false);
    }
  }

  if (view === "public") return null;
  return (
    <dialog
      ref={(node) => { dialog.current = node; if (node && !node.open) node.showModal(); }}
      onClose={onClose}
      className="m-auto w-80 rounded-lg border border-line-strong bg-panel p-4 text-text backdrop:bg-black/60"
    >
      <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <h2 className="text-sm font-semibold">{MARKETS[row.marketId]?.symbol} take-profit and stop-loss</h2>
        <p className="num text-xs text-muted">Mark {price ? formatPrice(price) : "–"}</p>
        <label className="input"><span className="w-20 text-xs text-muted">Take-profit</span><input inputMode="decimal" placeholder="None" value={targetText} onChange={(e) => setTarget(e.target.value)} /></label>
        <label className="input"><span className="w-20 text-xs text-muted">Stop-loss</span><input inputMode="decimal" placeholder="None" value={stopText} onChange={(e) => setStop(e.target.value)} /></label>
        {problem && <p className="text-xs text-short">{problem}</p>}
        <div className="mt-1 grid grid-cols-2 gap-2">
          <button type="button" className="chip h-9" onClick={() => dialog.current?.close()}>Cancel</button>
          <button className="primary h-9 bg-text text-bg" disabled={busy || !!problem}>{busy ? "Saving…" : "Save"}</button>
        </div>
      </form>
    </dialog>
  );
}
