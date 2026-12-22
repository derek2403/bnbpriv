"use client";
// An honest loading line for live mode. Every request goes through the Nym mixnet, and connecting takes about 10 to
// 20 seconds, so instead of a bare spinner this says what the wait is: connecting privately, then whatever the screen
// is reading (the private balance, an app's sub-wallet...). The connection part follows the tunnel's real state
// (nym/hooks.ts); the step after it comes from the caller. Once the tunnel has connected, the screen's own read is the
// first request through it (nym/tunnel.ts whenConnected), so from then on the line says what is being read. It counts
// the seconds and says so when the wait runs past the usual, rather than promising a time it can't keep.
import { useEffect, useState, useSyncExternalStore } from "react";
import { LoaderCircle, ShieldCheck, TriangleAlert } from "lucide-react";

import { useTunnel } from "./nym/hooks";
import { nymEnabled } from "./snap";
import type { TunnelState } from "./nym/tunnel";

/** What the screen is waiting for once the mixnet connection is up. */
export type LoadingStep = "balance" | "positions" | "activity" | "app" | "send" | "custom";

/** About how long connecting to the mixnet takes, in seconds (finding a gateway and an exit). */
export const TYPICAL_CONNECT_S = 20;

const STEPS: Record<Exclude<LoadingStep, "custom" | "app">, { title: string; hint: string }> = {
  balance: {
    title: "Reading your private balance…",
    hint: "Your key decrypts it here, in this browser. Nobody else sees the amount.",
  },
  positions: {
    title: "Reading your positions…",
    hint: "Each platform is read from its own sub-wallet, through the mixnet.",
  },
  activity: {
    title: "Reading your activity…",
    hint: "Fetched through the mixnet, so the server doesn't see your IP address.",
  },
  send: {
    title: "Preparing your private transfer…",
    hint: "The amount is encrypted here before it leaves this browser.",
  },
};

/** nymEnabled() changes only with a page reload. */
const noChange = () => () => {};

function useSecondsSince(start: number | undefined, running: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running, start]);
  return start ? Math.max(0, Math.round((now - start) / 1000)) : 0;
}

export default function LoadingNote({
  step = "balance",
  appName,
  title,
  hint,
  live: liveProp = true,
  onRetry,
  compact = false,
  tunnel: override,
}: {
  /** What the screen reads once connected. */
  step?: LoadingStep;
  /** For step "app": the app being opened, e.g. "Venus". */
  appName?: string;
  /** For step "custom" (or to override a step's wording). */
  title?: string;
  hint?: string;
  /** Live mode only: in demo mode nothing goes through the mixnet, so the note shows just the step. */
  live?: boolean;
  /** Shown as "Try again" when the connection failed. */
  onRetry?: () => void;
  /** One line, no hint: for inside a card or a list. */
  compact?: boolean;
  /** A fixed tunnel state instead of the live one (previews and tests). */
  tunnel?: TunnelState;
}) {
  const real = useTunnel();
  const tunnel = override ?? real;
  // With network privacy off (Profile), nothing goes through the mixnet: no connection to wait for.
  const mixnet = useSyncExternalStore(noChange, nymEnabled, () => true);
  const live = liveProp && (mixnet || !!override);
  // Reloading to reconnect (nym/tunnel.ts reloadToReconnect) is still connecting, as far as the user is concerned.
  const reloading = live && tunnel.phase === "failed" && !!tunnel.reloading;
  // "probing" (connected, its first answer still on the way) is not: the screen's own read is already being sent.
  const connecting = live && (tunnel.phase === "idle" || tunnel.phase === "connecting" || reloading);
  const failed = live && tunnel.phase === "failed" && !reloading;
  const seconds = useSecondsSince(tunnel.startedAt, connecting && tunnel.phase !== "idle");

  let line: string;
  let sub: string | undefined;
  if (failed) {
    line = "The private connection failed";
    sub = tunnel.error ?? "Nothing was sent in the clear. Try again to pick a new route through the mixnet.";
  } else if (reloading) {
    line = "Reconnecting through a new route…";
    sub = "The page reloads to pick another way through the mixnet. Nothing is sent in the clear meanwhile.";
  } else if (connecting) {
    line = seconds > TYPICAL_CONNECT_S + 10 ? "Still connecting through the Nym mixnet…" : `Connecting privately through the Nym mixnet… about ${TYPICAL_CONNECT_S} s`;
    sub =
      seconds > TYPICAL_CONNECT_S + 10
        ? "Taking longer than usual. Some gateways are slow; it keeps trying and never falls back to a direct connection."
        : "Your requests hop through several relays so no server sees your IP address. Only the first connection is slow.";
  } else if (step === "app") {
    line = title ?? `Opening ${appName ?? "the app"}: reading its sub-wallet…`;
    sub = hint ?? "Each app has its own sub-wallet, funded privately through the relay. Its balances are read through the mixnet.";
  } else if (step === "custom") {
    line = title ?? "Loading…";
    sub = hint;
  } else {
    line = title ?? STEPS[step].title;
    // The activity and positions hints are about the mixnet: left out when it is off.
    sub = hint ?? (mixnet || step === "balance" || step === "send" ? STEPS[step].hint : undefined);
  }

  const showClock = connecting && tunnel.phase !== "idle" && seconds > 0;
  return (
    <div
      className={`lnNote${compact ? " compact" : ""}${failed ? " failed" : ""}`}
      role="status"
      aria-live="polite"
      data-phase={live ? tunnel.phase : "demo"}
    >
      <span className="lnIcon" aria-hidden>
        {failed ? <TriangleAlert size={18} /> : connecting ? <LoaderCircle size={18} className="lnSpin" /> : <ShieldCheck size={18} />}
      </span>
      <span className="lnText">
        <span className="lnLine">
          {line}
          {showClock && <span className="lnClock">{seconds} s</span>}
        </span>
        {!compact && sub && <small>{sub}</small>}
        {connecting && !compact && (
          <span className="lnBar" aria-hidden>
            <i style={{ width: `${Math.min(95, (seconds / TYPICAL_CONNECT_S) * 90)}%` }} />
          </span>
        )}
      </span>
      {failed && onRetry && (
        <button type="button" className="lnRetry" onClick={onRetry}>
          Try again
        </button>
      )}
    </div>
  );
}
