"use client";

import { useState } from "react";
import { useConnection } from "wagmi";

import { explain } from "@/lib/hooks";
import { usePrivacy } from "./privacy";
import { useToast } from "./toasts";

/** Asks for the one signature that lets this browser read the wallet's own encrypted values. */
export function UnlockBar() {
  const { address } = useConnection();
  const { permit, unlock, view } = usePrivacy();
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  if (!address || permit || view === "public") return null;

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-md bg-mark px-4 py-3 text-sm">
      <p>Your balances and positions are encrypted. Sign once to read them in this browser. It costs nothing.</p>
      <button
        className="btn h-9"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          try {
            await unlock();
          } catch (error) {
            toast(explain(error), "error");
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? "Waiting for signature…" : "Unlock"}
      </button>
    </div>
  );
}
