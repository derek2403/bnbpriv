"use client";
// A small "via Nym" marker for anything that names one of the user's accounts: its balance line, its activity, a
// transfer to it. Shown only while accounts' requests really go through the Nym mixnet (Balanced and Maximum, live);
// nothing in Fast or demo mode. Styles: .viaNym in wallet.css.
import { useSyncExternalStore } from "react";
import { ShieldCheck } from "lucide-react";

import { subscribeNetworkMode } from "./nym/mode";
import { accountVia } from "./snap";

export const VIA_NYM_TITLE = "Read and sent through the Nym mixnet: the RPC and SNAP!'s server can't tie this account to your IP address.";

export default function ViaNym({
  compact = false,
  before,
}: {
  /** The icon only, with the text for screen readers. */
  compact?: boolean;
  /** Text shown before the chip, only when it shows (a separator such as " · "). */
  before?: string;
}) {
  // Follows a switch at runtime; nothing on the server (no mode there).
  const via = useSyncExternalStore(subscribeNetworkMode, accountVia, () => "direct" as const);
  if (via !== "nym") return null;
  return (
    <>
      {before}
      <span className={`viaNym${compact ? " compact" : ""}`} title={VIA_NYM_TITLE}>
        <ShieldCheck size={compact ? 13 : 12} aria-hidden />
        {compact ? <span className="viaNymText">via Nym</span> : "via Nym"}
      </span>
    </>
  );
}
