"use client";

import { useConnection } from "wagmi";

import { formatSignedUsd, formatUsd } from "@/lib/format";
import { explain } from "@/lib/hooks";
import { useAccount } from "./account";
import { Secret, usePrivacy } from "./privacy";
import { useToast } from "./toasts";
import { useTransfer } from "./transfer";

export function AccountPanel() {
  const { address } = useConnection();
  const { permit, unlock } = usePrivacy();
  const { balance, balanceHandle, equity, inOrders, margin, unrealized } = useAccount();
  const openTransfer = useTransfer();
  const toast = useToast();

  const rows: [string, bigint | undefined, boolean?][] = [
    ["Available", balance],
    ["In open orders", inOrders],
    ["Position margin", margin],
    ["Unrealized PnL", unrealized, true],
  ];

  return (
    <section aria-label="Balance" className="flex flex-col gap-3 p-3">
      <div className="flex items-baseline justify-between">
        <h2 className="text-[13px] font-medium">Account</h2>
        <span className="text-[11px] text-dim">One encrypted balance</span>
      </div>
      <div>
        <div className="text-[11px] text-muted">Equity</div>
        <div className="num text-xl">
          {address ? <Secret handle={balanceHandle} width="7rem">{equity === undefined ? undefined : formatUsd(equity)}</Secret> : "–"}
        </div>
      </div>
      <dl className="flex flex-col gap-1.5 text-xs">
        {rows.map(([label, value, signed]) => (
          <div key={label} className="flex justify-between">
            <dt className="text-muted">{label}</dt>
            <dd className="num">
              {address ? (
                <Secret>{value === undefined ? undefined : <span className={signed ? (value > 0n ? "text-long" : value < 0n ? "text-short" : "") : ""}>{signed ? formatSignedUsd(value) : formatUsd(value)}</span>}</Secret>
              ) : "–"}
            </dd>
          </div>
        ))}
      </dl>
      {address && !permit ? (
        <button className="primary h-9 bg-accent text-bg" onClick={() => unlock().catch((e: unknown) => toast(explain(e), "error"))}>Enable private trading</button>
      ) : (
        <div className="grid grid-cols-2 gap-2">
          <button className="primary h-9 bg-accent text-bg" disabled={!address} onClick={() => openTransfer("deposit")}>Deposit</button>
          <button className="primary h-9 border border-line-strong bg-transparent text-text" disabled={!address} onClick={() => openTransfer("withdraw")}>Withdraw</button>
        </div>
      )}
    </section>
  );
}
