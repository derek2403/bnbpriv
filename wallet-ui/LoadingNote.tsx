"use client";
// An honest loading line for live mode. A request goes direct or through the Nym mixnet by its route class and the
// network mode (utils/src/routing.ts): in Balanced, the default, the main account's reads go direct and only an
// account's go through Nym, whose connection takes about 10 to 15 seconds. So the line says "connecting" only when
// the screen's own read waits for Nym (`route`), then whatever the screen is reading (the private balance, an app's
// account...). The connection part follows the tunnel's real state (nym/hooks.ts); the step after it comes from the
// caller. It counts the seconds and says so when the wait runs past the usual, rather than promising a time it can't
// keep. When the tunnel is being replaced (its exit stopped forwarding: nym/tunnel.ts reconnects in the page), it says
// "Reconnecting to the mixnet…"; only once every attempt failed does it say "Couldn't reach the mixnet" with Try again,
// which reconnects in the page.
import { useEffect, useState, useSyncExternalStore } from "react";
import { LoaderCircle, ShieldCheck, TriangleAlert } from "lucide-react";
import { DEFAULT_NETWORK_MODE, viaFor, type RouteClass } from "@snap/utils/mock";

import { useNetworkMode, useTunnel } from "./nym/hooks";
import { networkMode, subscribeNetworkMode } from "./nym/mode";
import { coreMode, nymAvailable } from "./snap";
import { MAX_ATTEMPTS, reconnectTunnel, type TunnelState } from "./nym/tunnel";

/** What the screen is waiting for once the mixnet connection is up. */
export type LoadingStep = "balance" | "positions" | "activity" | "app" | "send" | "custom";

/** About how long connecting to the mixnet takes, in seconds (finding a gateway and an exit; measured about 10 s). */
export const TYPICAL_CONNECT_S = 15;

/** The route class a step's read is on, unless the caller says: the main account's reads, or an account's. */
const STEP_ROUTE: Record<LoadingStep, RouteClass> = { balance: "main", send: "main", activity: "main", custom: "main", positions: "account", app: "account" };

const STEPS: Record<Exclude<LoadingStep, "custom" | "app">, { title: string; hint: string }> = {
  balance: {
    title: "Reading your private balance…",
    hint: "Your key decrypts it here, in this browser. Nobody else sees the amount.",
  },
  positions: {
    title: "Reading your positions…",
    hint: "Each platform is read from the accounts you used in it, through the Nym mixnet.",
  },
  activity: {
    title: "Reading your activity…",
    hint: "Fetched through the Nym mixnet, so the server doesn't see your IP address.",
  },
  send: {
    title: "Preparing your private transfer…",
    hint: "The amount is encrypted here before it leaves this browser.",
  },
};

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
  route: routeProp,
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
  /** Shown as "Try again" when the connection failed (default: reconnect in the page, nym/tunnel.ts reconnectTunnel). */
  onRetry?: () => void;
  /** One line, no hint: for inside a card or a list. */
  compact?: boolean;
  /** A fixed tunnel state instead of the live one (previews and tests). */
  tunnel?: TunnelState;
  /** The route class of the screen's read (default by step: balance, send, activity, custom → main; positions, app → account). */
  route?: RouteClass;
}) {
  const real = useTunnel();
  const tunnel = override ?? real;
  const mode = useNetworkMode();
  const route = routeProp ?? STEP_ROUTE[step];
  // Only a read that goes through Nym waits for its connection: in Balanced, Home's balance never says "connecting".
  const viaNym = useSyncExternalStore(
    subscribeNetworkMode,
    () => nymAvailable() && coreMode() === "live" && viaFor(networkMode(), route) === "nym",
    () => viaFor(DEFAULT_NETWORK_MODE, route) === "nym",
  );
  const mixnet = !!override || viaNym;
  const live = liveProp && mixnet;
  const forAccount = route === "account" && mode === "balanced";
  // Reloading to reconnect (only where a new client can't start in the page) is still connecting, to the user.
  const reloading = live && tunnel.phase === "failed" && !!tunnel.reloading;
  // A new route being set up after the last one stopped forwarding: the screen's read waits for it.
  const reconnecting = live && !!tunnel.reconnecting && (tunnel.phase === "connecting" || tunnel.phase === "probing");
  // "probing" (connected, its first answer still on the way) is not connecting: the screen's own read is being sent.
  const connecting = live && (tunnel.phase === "idle" || tunnel.phase === "connecting" || reloading || reconnecting);
  const failed = live && tunnel.phase === "failed" && !reloading;
  const seconds = useSecondsSince(tunnel.startedAt, connecting && tunnel.phase !== "idle");
  const retry = onRetry ?? reconnectTunnel;

  let line: string;
  let sub: string | undefined;
  if (failed) {
    line = "Couldn't reach the mixnet";
    sub = "Nothing was sent in the clear. Try again to set up a new route through the mixnet.";
  } else if (reloading || reconnecting) {
    line = "Reconnecting to the mixnet…";
    sub =
      tunnel.attempt > 1
        ? `Setting up a new route, attempt ${tunnel.attempt} of ${MAX_ATTEMPTS}. Nothing is sent in the clear meanwhile.`
        : "The last route stopped forwarding, so a new one is being set up. Nothing is sent in the clear meanwhile.";
  } else if (connecting) {
    const slow = seconds > TYPICAL_CONNECT_S + 10;
    line = slow
      ? "Still connecting through the Nym mixnet…"
      : forAccount
        ? `Connecting to Nym for your account… about ${TYPICAL_CONNECT_S} s`
        : `Connecting privately through the Nym mixnet… about ${TYPICAL_CONNECT_S} s`;
    sub = slow
      ? "Taking longer than usual. Some gateways are slow; it keeps trying and never falls back to a direct connection."
      : forAccount
        ? "Your account's requests go through the Nym mixnet, so no server can tie it to your IP address. Your main account doesn't wait for this."
        : "Your requests hop through several relays so no server sees your IP address. Only the first connection is slow.";
  } else if (step === "app") {
    line = title ?? `Opening ${appName ?? "the app"}: reading your account…`;
    sub = hint ?? (mixnet ? "Accounts are funded privately through the relay. Their balances are read through the Nym mixnet." : "Accounts are funded privately through the relay.");
  } else if (step === "custom") {
    line = title ?? "Loading…";
    sub = hint;
  } else {
    line = title ?? STEPS[step].title;
    // The activity and positions hints are about the mixnet: left out when this read doesn't use it.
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
      {failed && (
        <button type="button" className="lnRetry" onClick={retry}>
          Try again
        </button>
      )}
    </div>
  );
}
