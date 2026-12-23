"use client";
// A bar on every screen about the Nym mixnet connection. Reconnecting is automatic and happens in the page (nym/tunnel.ts:
// a new Nym client with a new gateway and exit, up to 3 attempts, nothing on screen is lost and the page never
// reloads), so the bar only asks the user once every attempt has failed: "Couldn't reach the mixnet." with Try again,
// which starts a new series of attempts in the page (and Not now, which hides it: on a phone it covers the top bar;
// Profile's network panel keeps a Reconnect button). While a reconnect the user can be waiting on runs, it says
// "Reconnecting to the mixnet…".
//
// Maximum, where everything goes through Nym: "Reconnecting to the mixnet…" whenever a reconnect runs, and the
// failure says nothing goes out until it reconnects. Balanced (the default): only the accounts' requests go through
// Nym and the main account works without the tunnel, so the bar shows only once an account's request couldn't get
// through after every attempt (and then while the user's Try again runs). In Fast there is no tunnel.
//
// Live, it also shows once the notice that an existing wallet moved to Balanced from the old Nym switch.
import { useEffect, useState } from "react";
import { LoaderCircle, ShieldCheck, WifiOff } from "lucide-react";

import { useModeNotice, useNetworkMode, useNymNeeded, useTunnel } from "./nym/hooks";
import { dismissModeNotice } from "./nym/mode";
import { networkBar } from "./nym/reconnect";
import { reconnectTunnel } from "./nym/tunnel";
import { coreMode, nymAvailable } from "./snap";

export default function NetworkBanner() {
  const tunnel = useTunnel();
  const mode = useNetworkMode();
  const needed = useNymNeeded();
  const notice = useModeNotice();
  const live = coreMode() === "live" && nymAvailable();
  const bar = networkBar(tunnel, { live, mode, needed });
  const down = bar === "down";
  const reconnecting = bar === "reconnecting";
  const balanced = mode === "balanced";
  const [held, setHeld] = useState(false);

  // Each failure starts afresh: Not now hides this one, not the next.
  useEffect(() => {
    if (!down) setHeld(false);
  }, [down]);

  if (!down && !reconnecting && notice && live)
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
  if (reconnecting)
    return (
      <div className="netBanner netReconnecting">
        <LoaderCircle size={18} className="lnSpin" aria-hidden />
        <span role="status">
          <strong>Reconnecting to the mixnet…</strong> {balanced ? "Your main account works as usual." : "Nothing goes out until it reconnects."}
        </span>
      </div>
    );
  if (!down || held) return null;
  return (
    <div className="netBanner">
      <WifiOff size={18} aria-hidden />
      <span role="alert">
        <strong>Couldn&apos;t reach the mixnet.</strong>{" "}
        {balanced ? "Your accounts can't be refreshed privately right now. Your main account works as usual." : "Nothing was sent. Nothing goes out until it reconnects."}
      </span>
      <span className="netBannerButtons">
        <button type="button" className="netGhost" onClick={() => setHeld(true)}>
          Not now
        </button>
        <button type="button" className="netPrimary" onClick={reconnectTunnel}>
          Try again
        </button>
      </span>
    </div>
  );
}
