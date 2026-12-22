"use client";
// The address chip: shows an account's short address and copies the full one.
import { useState } from "react";
import { Check, Copy } from "lucide-react";

import type { Account } from "./data";
import { sourceOf } from "./snap";

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export default function CopyAddress({ account, className = "" }: { account: Account; className?: string }) {
  const [copied, setCopied] = useState(false);
  const full = sourceOf(account)?.address ?? account.address;
  return (
    <button
      className={`addrChip ${className}`}
      title="Copy address"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(full);
          setCopied(true);
          setTimeout(() => setCopied(false), 1400);
        } catch {}
      }}
    >
      <span>{copied ? "Copied" : full.startsWith("0x") && full.length === 42 ? short(full) : account.address}</span>
      {copied ? <Check size={15} /> : <Copy size={15} />}
    </button>
  );
}

