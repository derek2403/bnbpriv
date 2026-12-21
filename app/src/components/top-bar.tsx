"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useConnect, useConnection, useConnectors, useDisconnect, useSwitchChain } from "wagmi";

import { chain, chainId, isLocal } from "@/lib/deployment";
import { formatUsd, shortHex } from "@/lib/format";
import { explain } from "@/lib/hooks";
import { useAccount } from "./account";
import { EyeIcon } from "./icons";
import { Logo } from "./logo";
import { Secret, usePrivacy } from "./privacy";
import { useToast } from "./toasts";
import { useTransfer } from "./transfer";

export function TopBar() {
  const { address } = useConnection();
  const { view, setView } = usePrivacy();
  const { equity, balanceHandle } = useAccount();
  const openTransfer = useTransfer();

  return (
    <header className="flex h-12 shrink-0 items-center gap-4 border-b border-line bg-panel px-3 sm:px-4">
      <Link href="/" aria-label="Blindspot home"><Logo /></Link>
      <span className="hidden rounded border border-line-strong px-1.5 py-0.5 text-[11px] text-muted sm:inline">
        {isLocal ? "Local" : "Testnet"}
      </span>
      <div className="ml-auto flex items-center gap-2">
        <button
          onClick={() => setView(view === "public" ? "yours" : "public")}
          aria-pressed={view === "public"}
          title="Show this page the way everyone else sees your account"
          className={`chip h-8 gap-1.5 ${view === "public" ? "border-accent text-accent" : ""}`}
        >
          <EyeIcon className="size-3.5" />
          <span className="hidden md:inline">Public view</span>
        </button>
        {address && (
          <>
            <div className="hidden text-right leading-tight sm:block">
              <div className="text-[11px] text-muted">Equity</div>
              <div className="num text-[13px]">
                <Secret handle={balanceHandle} width="4.5rem">{equity === undefined ? undefined : formatUsd(equity)}</Secret>
              </div>
            </div>
            <button className="h-8 rounded-md bg-accent px-3 text-[13px] font-semibold text-bg hover:opacity-90" onClick={() => openTransfer("deposit")}>
              Deposit
            </button>
          </>
        )}
        <Wallet />
      </div>
    </header>
  );
}

function Wallet() {
  const connection = useConnection();
  const disconnect = useDisconnect();
  const switchChain = useSwitchChain();
  const toast = useToast();

  if (connection.address && connection.chainId !== chainId) {
    return (
      <button className="chip h-8 border-short text-short" onClick={() => switchChain.mutate({ chainId }, { onError: (e) => toast(explain(e), "error") })}>
        Switch to {chain.name}
      </button>
    );
  }
  if (connection.address) {
    return (
      <button className="chip num h-8" title="Disconnect" onClick={() => disconnect.mutate({})}>
        {shortHex(connection.address)}
      </button>
    );
  }
  return <ConnectButton className="h-8 rounded-md bg-text px-3 text-[13px] font-semibold text-bg hover:opacity-90" />;
}

export function ConnectButton({ className, label = "Connect wallet" }: { className: string; label?: string }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => !box.current?.contains(event.target as Node) && setOpen(false);
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);

  return (
    <div className="relative" ref={box}>
      <button className={className} aria-expanded={open} onClick={() => setOpen(!open)}>{label}</button>
      {open && (
        <div className="absolute right-0 z-50 mt-2 w-60 rounded-lg border border-line-strong bg-raised p-1.5 shadow-2xl">
          <WalletList onDone={() => setOpen(false)} />
        </div>
      )}
    </div>
  );
}

function WalletList({ onDone }: { onDone: () => void }) {
  const connectors = useConnectors();
  const connect = useConnect();
  const toast = useToast();
  // Wallets that announce themselves come with a name. The generic entry is only a fallback.
  const named = connectors.filter((c) => c.type === "injected" && c.id !== "injected");
  const local = connectors.filter((c) => c.type === "mock");
  const browser = named.length > 0 ? named : connectors.filter((c) => c.id === "injected");
  return (
    <div className="flex flex-col">
      {[...browser, ...local].map((connector) => (
        <button
          key={connector.uid}
          className="rounded-md px-3 py-2 text-left text-[13px] hover:bg-line"
          onClick={() => connect.mutate({ connector, chainId }, { onSuccess: onDone, onError: (e) => toast(explain(e), "error") })}
        >
          {connector.type === "mock" ? `Local test wallet ${local.indexOf(connector) + 1}` : connector.id === "injected" ? "Browser wallet" : connector.name}
        </button>
      ))}
    </div>
  );
}
