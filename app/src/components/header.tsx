"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import { useConnect, useConnection, useConnectors, useDisconnect, useSwitchChain } from "wagmi";

import { chain, chainId, isLocal } from "@/lib/deployment";
import { shortHex } from "@/lib/format";
import { explain } from "@/lib/hooks";
import { usePrivacy } from "./privacy";
import { useToast } from "./toasts";

const LINKS = [
  { href: "/trade", label: "Trade" },
  { href: "/funds", label: "Funds" },
] as const;

export function Header() {
  const pathname = usePathname();
  return (
    <header className="flex flex-wrap items-center gap-x-6 gap-y-3 border-b border-line px-4 py-3 sm:px-6">
      <Link href="/" className="text-lg font-semibold tracking-tight">
        Blind<span className="bg-ink px-1 text-sheet">spot</span>
      </Link>
      <nav className="flex gap-4 text-sm">
        {LINKS.map(({ href, label }) => (
          <Link
            key={href}
            href={href}
            aria-current={pathname === href ? "page" : undefined}
            className={pathname === href ? "font-medium underline decoration-2 underline-offset-4" : "text-muted hover:text-ink"}
          >
            {label}
          </Link>
        ))}
      </nav>
      <div className="ml-auto flex flex-wrap items-center gap-3">
        <span className="hidden text-sm text-muted md:inline">{isLocal ? "Local chain" : chain.name}</span>
        <ViewSwitch />
        <Wallet />
      </div>
    </header>
  );
}

function ViewSwitch() {
  const { view, setView } = usePrivacy();
  return (
    <div role="group" aria-label="Who is looking" className="flex rounded border border-line p-0.5 text-sm">
      {(["yours", "public"] as const).map((option) => (
        <button
          key={option}
          aria-pressed={view === option}
          onClick={() => setView(option)}
          className={`rounded-sm px-2.5 py-1 ${view === option ? "bg-ink text-sheet" : "text-muted hover:text-ink"}`}
        >
          {option === "yours" ? "Your view" : "Everyone else"}
        </button>
      ))}
    </div>
  );
}

function Wallet() {
  const connection = useConnection();
  const disconnect = useDisconnect();
  const switchChain = useSwitchChain();
  const toast = useToast();
  const [open, setOpen] = useState(false);

  if (connection.address && connection.chainId !== chainId) {
    return (
      <button
        className="btn h-9"
        onClick={() => switchChain.mutate({ chainId }, { onError: (e) => toast(explain(e), "error") })}
      >
        Switch to {chain.name}
      </button>
    );
  }
  if (connection.address) {
    return (
      <button className="btn-quiet h-9 font-mono" title="Disconnect" onClick={() => disconnect.mutate({})}>
        {shortHex(connection.address)}
      </button>
    );
  }
  return (
    <div className="relative">
      <button className="btn h-9" aria-expanded={open} onClick={() => setOpen(!open)}>
        Connect wallet
      </button>
      {open && (
        <div className="absolute right-0 z-40 mt-2 w-64 rounded-md border border-ink bg-sheet p-2 shadow-lg">
          <WalletList onDone={() => setOpen(false)} />
        </div>
      )}
    </div>
  );
}

export function WalletList({ onDone }: { onDone?: () => void }) {
  const connectors = useConnectors();
  const connect = useConnect();
  const toast = useToast();
  // Wallets that announce themselves come with a name. The generic entry is only a fallback.
  const named = connectors.filter((c) => c.type === "injected" && c.id !== "injected");
  const generic = connectors.filter((c) => c.id === "injected");
  const local = connectors.filter((c) => c.type === "mock");
  const browser = named.length > 0 ? named : generic;

  return (
    <div className="flex flex-col gap-1">
      {[...browser, ...local].map((connector) => (
        <button
          key={connector.uid}
          className="rounded px-3 py-2 text-left text-sm hover:bg-paper"
          onClick={() =>
            connect.mutate(
              { connector, chainId },
              { onSuccess: onDone, onError: (e) => toast(explain(e), "error") },
            )
          }
        >
          {connector.type === "mock"
            ? `Local test wallet ${local.indexOf(connector) + 1}`
            : connector.id === "injected"
              ? "Browser wallet"
              : connector.name}
        </button>
      ))}
    </div>
  );
}
