"use client";

import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";
import { parseSignature, type Hex } from "viem";
import { useConnection, useReadContract, useReadContracts } from "wagmi";
import { signTypedData } from "wagmi/actions";

import { chainId, deployment, isLocal } from "@/lib/deployment";
import { encrypt } from "@/lib/fhevm";
import { formatUsd, parseDecimal } from "@/lib/format";
import { exchange, explain, usd, useSend } from "@/lib/hooks";
import { config } from "@/lib/wagmi";
import { useAccount } from "./account";
import { CloseIcon } from "./icons";
import { Secret } from "./privacy";
import { useToast } from "./toasts";

type Kind = "deposit" | "withdraw";
const TransferContext = createContext<(kind: Kind) => void>(() => {});
export const useTransfer = () => useContext(TransferContext);

export function TransferProvider({ children }: { children: ReactNode }) {
  const [kind, setKind] = useState<Kind | null>(null);
  const open = useCallback((k: Kind) => setKind(k), []);
  return (
    <TransferContext value={open}>
      {children}
      {kind && <TransferDialog initial={kind} onClose={() => setKind(null)} />}
    </TransferContext>
  );
}

function TransferDialog({ initial, onClose }: { initial: Kind; onClose: () => void }) {
  const { address } = useConnection();
  const { balance, balanceHandle } = useAccount();
  const dialog = useRef<HTMLDialogElement | null>(null);
  const [kind, setKind] = useState(initial);
  const [text, setText] = useState("");
  const [step, setStep] = useState<string | null>(null);
  const send = useSend();
  const toast = useToast();

  const wallet = useReadContract({ ...usd, functionName: "balanceOf", args: address && [address], query: { enabled: !!address, refetchInterval: 4_000 } }).data;
  const pending = usePendingWithdrawals(address);
  const amount = parseDecimal(text, 6);
  const max = kind === "deposit" ? wallet : balance;
  const tooMuch = amount !== null && max !== undefined && amount > max;

  async function run(label: string, work: () => Promise<string>) {
    setStep(label);
    try {
      toast(await work());
      setText("");
    } catch (error) {
      toast(explain(error), "error");
    } finally {
      setStep(null);
    }
  }

  const faucet = () => run("Minting…", async () => {
    await send({ ...usd, functionName: "faucet" });
    return "10,000 test USD added to your wallet.";
  });

  const deposit = () => run("Depositing…", async () => {
    const value = amount!;
    let signature: { v: number; r: Hex; s: Hex } | null = null;
    try {
      const nonce = await import("wagmi/actions").then(({ readContract }) => readContract(config, { ...usd, functionName: "nonces", args: [address!] }));
      const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
      setStep("Sign in wallet…");
      const raw = await signTypedData(config, {
        account: address!,
        domain: { name: "Test USD", version: "1", chainId, verifyingContract: deployment.testUsd },
        types: { Permit: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }, { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] },
        primaryType: "Permit",
        message: { owner: address!, spender: deployment.exchange, value, nonce, deadline },
      });
      const parsed = parseSignature(raw);
      signature = { v: Number(parsed.v ?? BigInt(parsed.yParity + 27)), r: parsed.r, s: parsed.s };
      setStep("Confirm in wallet…");
      await send({ ...exchange, functionName: "depositWithPermit", args: [value, deadline, signature.v, signature.r, signature.s] });
    } catch (error) {
      if (signature || /declined|rejected|denied/i.test(explain(error))) throw error;
      // Some wallets cannot sign approvals. Fall back to a normal approval.
      setStep("Approve in wallet…");
      await send({ ...usd, functionName: "approve", args: [deployment.exchange, value] });
      setStep("Confirm in wallet…");
      await send({ ...exchange, functionName: "deposit", args: [value] });
    }
    return "Deposited. Your balance is encrypted from here on.";
  });

  const withdraw = () => run("Encrypting…", async () => {
    const { handles, inputProof } = await encrypt(deployment.exchange, address!, [{ type: "euint64", value: amount! }]);
    setStep("Confirm in wallet…");
    await send({ ...exchange, functionName: "requestWithdrawal", args: [handles[0]!, inputProof] });
    return "Withdrawal requested. It arrives in your wallet within a minute.";
  });

  const action = kind === "deposit" ? deposit : withdraw;
  return (
    <dialog
      ref={(node) => { dialog.current = node; if (node && !node.open) node.showModal(); }}
      onClose={onClose}
      className="m-auto w-[22rem] max-w-[calc(100vw-2rem)] rounded-xl border border-line-strong bg-panel p-0 text-text backdrop:bg-black/60"
    >
      <div className="flex items-center justify-between border-b border-line px-4 pt-3">
        <div role="tablist" className="flex gap-5">
          {(["deposit", "withdraw"] as const).map((k) => (
            <button key={k} role="tab" aria-selected={kind === k} className="tab pb-3 capitalize" disabled={!!step} onClick={() => { setKind(k); setText(""); }}>{k}</button>
          ))}
        </div>
        <button aria-label="Close" className="mb-3 text-muted hover:text-text" onClick={() => dialog.current?.close()}><CloseIcon /></button>
      </div>

      <form className="flex flex-col gap-3 p-4" onSubmit={(e) => { e.preventDefault(); if (amount && !tooMuch) void action(); }}>
        <div className="flex justify-between text-xs">
          <span className="text-muted">{kind === "deposit" ? "Wallet" : "Available to withdraw"}</span>
          <span className="num">
            {kind === "deposit" ? (wallet === undefined ? "–" : `${formatUsd(wallet)} tUSD`) : <Secret handle={balanceHandle}>{balance === undefined ? undefined : formatUsd(balance)}</Secret>}
          </span>
        </div>
        <label className="input h-11">
          <input autoFocus inputMode="decimal" placeholder="0.00" value={text} disabled={!!step} onChange={(e) => setText(e.target.value)} className="text-base" />
          <span className="text-xs text-dim">USD</span>
          <button type="button" className="text-xs text-accent disabled:opacity-40" disabled={!max} onClick={() => max && setText((Number(max) / 1e6).toString())}>Max</button>
        </label>
        {tooMuch && <p className="text-xs text-short">That is more than you have.</p>}
        <button className="primary bg-accent text-bg" disabled={!amount || tooMuch || !!step}>{step ?? (kind === "deposit" ? "Deposit" : "Withdraw")}</button>

        {kind === "deposit" && (
          <div className="flex items-center justify-between rounded-md bg-raised px-3 py-2 text-xs">
            <span className="text-muted">Test USD has no value.</span>
            <button type="button" className="text-accent disabled:opacity-40" disabled={!!step} onClick={faucet}>Get 10,000</button>
          </div>
        )}
        {kind === "deposit" && !isLocal && (
          <a className="text-xs text-muted underline-offset-2 hover:underline" href="https://www.bnbchain.org/en/testnet-faucet" target="_blank" rel="noreferrer">Need test BNB for network fees?</a>
        )}
        {kind === "withdraw" && pending.length > 0 && (
          <p className="rounded-md bg-raised px-3 py-2 text-xs text-muted">
            {pending.length === 1 ? "A withdrawal is" : `${pending.length} withdrawals are`} on the way to your wallet.
          </p>
        )}
        <p className="text-[11px] leading-snug text-dim">
          Amounts moving between your wallet and Blindspot are public. Your balance, and everything you do with it, stays encrypted.
        </p>
      </form>
    </dialog>
  );
}

function usePendingWithdrawals(address: Hex | undefined) {
  const ids = useReadContract({ ...exchange, functionName: "pendingWithdrawals", args: [0n, 100n], query: { refetchInterval: 4_000 } }).data ?? [];
  const details = useReadContracts({
    contracts: ids.map((id) => ({ ...exchange, functionName: "withdrawals" as const, args: [id] as const })),
    query: { enabled: ids.length > 0, refetchInterval: 4_000 },
  }).data;
  return ids.filter((_, i) => details?.[i]?.result?.[0] === address);
}
