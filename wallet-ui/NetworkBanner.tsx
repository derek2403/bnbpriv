"use client";
// A bar on every screen when the Nym mixnet connection is down (it never connected, or it stopped answering). Nothing
// is sent outside the mixnet meanwhile, so the wallet can't load or send anything until it reconnects, which means
// reloading the page (mix-fetch sets its tunnel up once per page). It reconnects by itself after a short countdown,
// unless the user is typing, a transaction or upload is still waiting for its answer, or the user says not now
// (which also hides the bar: on a phone it covers the top bar; Profile's network panel keeps a Reconnect button).
// It stops reconnecting on its own after a few tries (canAutoReconnect).
//
// It only shows once a connection attempt has ended in failure, never while the first one is still under way (Home's
// loading line covers that), and never when the page is already reloading to reconnect. A first connection that
// failed reads "Couldn't connect privately", not "lost": nothing was ever connected on this page.
//
// That is Maximum, where everything goes through Nym. In Balanced (the default) only the accounts' requests do, so the
// main account works without the tunnel: the bar shows only once an account's request waited for it and failed, says
// just that, and never reloads by itself (Reconnect is the user's choice). In Fast there is no tunnel.
//
// Live, it also shows once the notice that an existing wallet moved to Balanced from the old Nym switch.
import { useEffect, useRef, useState } from "react";
import { ShieldCheck, WifiOff } from "lucide-react";

import { useModeNotice, useNetworkMode, useNymNeeded, useTunnel } from "./nym/hooks";
import { dismissModeNotice } from "./nym/mode";
import { mixnetWritesInFlight } from "./nym/routedFetch";
import { autoReconnect, canAutoReconnect, reloadToReconnect } from "./nym/tunnel";
import { coreMode, nymAvailable } from "./snap";

const COUNTDOWN_S = 10;
/** Waiting for a transaction or upload in flight (it may still answer, which brings the tunnel back) at most this long. */
const HOLD_MAX_MS = 120_000;
const TEXT_INPUTS = new Set(["text", "search", "email", "number", "password", "tel", "url"]);

/** True while the user is in the middle of typing something a reload would lose. */
function typing() {
  const el = document.activeElement;
  if (el instanceof HTMLTextAreaElement) return el.value !== "";
  if (el instanceof HTMLInputElement) return TEXT_INPUTS.has(el.type) && el.value !== "";
  return el instanceof HTMLElement && el.isContentEditable;
}

type Wait = "typing" | "busy" | undefined;

export default function NetworkBanner() {
  const tunnel = useTunnel();
  const mode = useNetworkMode();
  const needed = useNymNeeded();
  const notice = useModeNotice();
  const live = coreMode() === "live" && nymAvailable();
  // Balanced: only when an account's request needed the tunnel and couldn't get through.
  const down = tunnel.phase === "failed" && !tunnel.reloading && live && mode !== "fast" && (mode === "maximum" || needed);
  const balanced = mode === "balanced";
  const lost = !!tunnel.connected;
  const auto = down && canAutoReconnect();
  const [left, setLeft] = useState(COUNTDOWN_S);
  const [held, setHeld] = useState(false);
  const [wait, setWait] = useState<Wait>();
  const downAt = useRef(0);

  // Each drop starts afresh: the tunnel can come back by itself (a slow answer) and drop again later.
  useEffect(() => {
    if (down) {
      downAt.current = Date.now();
      return;
    }
    setLeft(COUNTDOWN_S);
    setHeld(false);
    setWait(undefined);
  }, [down]);

  useEffect(() => {
    if (!auto || held) return;
    const t = setInterval(() => {
      const w: Wait = typing() ? "typing" : mixnetWritesInFlight() > 0 && Date.now() - downAt.current < HOLD_MAX_MS ? "busy" : undefined;
      setWait(w);
      if (!w) setLeft((n) => Math.max(0, n - 1));
    }, 1000);
    return () => clearInterval(t);
  }, [auto, held]);

  const reloading = useRef(false);
  useEffect(() => {
    if (!auto || held || left > 0 || reloading.current) return;
    reloading.current = true;
    autoReconnect();
  }, [auto, held, left]);

  if ((!down || held) && notice && live)
    return (
      <div className="netBanner netModeNotice">
        <ShieldCheck size={18} aria-hidden />
        <span role="status">
          <strong>Network privacy is now Balanced:</strong> Nym for your accounts, direct for your main account. Change it in Profile.
        </span>
        <span className="netBannerButtons">
          <button type="button" className="netPrimary" onClick={dismissModeNotice}>
            OK
          </button>
        </span>
      </div>
    );
  if (!down || held) return null;
  if (balanced)
    return (
      <div className="netBanner">
        <WifiOff size={18} aria-hidden />
        <span role="alert">
          <strong>Your accounts can&apos;t be refreshed privately right now.</strong> Your main account works as usual.
        </span>
        <span className="netBannerButtons">
          <button type="button" className="netGhost" onClick={() => setHeld(true)}>
            Not now
          </button>
          <button type="button" className="netPrimary" onClick={reloadToReconnect}>
            Reconnect
          </button>
        </span>
      </div>
    );
  return (
    <div className="netBanner">
      <WifiOff size={18} aria-hidden />
      <span>
        <span role="alert">
          {lost ? (
            <>
              <strong>Private network connection lost.</strong> Nothing goes out until it reconnects.
            </>
          ) : (
            <>
              <strong>Couldn&apos;t connect privately.</strong> Nothing was sent. It needs a new route through the mixnet.
            </>
          )}
        </span>
        {/* Not a live region: it changes every second. */}
        {auto && (
          <span>
            {" "}
            {wait === "busy" ? "Reconnecting once the request in progress ends." : wait === "typing" ? "Reconnecting when you finish typing." : `Reconnecting in ${left} s.`}
          </span>
        )}
      </span>
      <span className="netBannerButtons">
        <button type="button" className="netGhost" onClick={() => setHeld(true)}>
          Not now
        </button>
        <button type="button" className="netPrimary" onClick={reloadToReconnect}>
          {lost ? "Reconnect" : "Try again"}
        </button>
      </span>
    </div>
  );
}
