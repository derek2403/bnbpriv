"use client";
// Profile > Privacy > Network privacy: the network mode (Balanced, Maximum, Fast; NetworkModeSetting), and the panel
// below it: the routing rule for the mode, how many requests went direct and through Nym this session (by route class),
// the Nym tunnel (state and setup time), the IP address websites see, the routing self-test (IP comparison and the
// direct-request block), latency per kind of request, the recent route log, and a copyable routing report. Reads the
// stores in ./nym; the app starts the tunnel (see nym/README.md).
import { useEffect, useId, useState } from "react";
import { TriangleAlert } from "lucide-react";
import { NETWORK_MODES, type NetworkMode, type RouteClass } from "@snap/utils/mock";

import { KIND_LABEL } from "./nym/hosts";
import { useNetworkMode, useRouteCounts, useRouteLog, useSelfTest, useTunnel } from "./nym/hooks";
import { canSwitchNow, setNetworkMode, switchReloads } from "./nym/mode";
import type { Via } from "./nym/routeLog";
import { latencyByKind, routingReport, runSelfTest, type Verdict } from "./nym/selfTest";
import { ensureTunnel, MAX_ATTEMPTS, reconnectTunnel, switchExit, type TunnelState } from "./nym/tunnel";
import { errorText } from "./errors";
import { transfersSending } from "./relayWatcher";
import { coreMode } from "./snap";

const secs = (ms?: number) => (ms === undefined ? "" : `${(ms / 1000).toFixed(1)} s`);
const time = (ms?: number) => (ms === undefined ? "–" : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);
const VIA_LABEL: Record<Via, string> = { mixnet: "Nym", local: "This app", direct: "Direct", blocked: "Blocked" };
const CLASS_LABEL: Record<RouteClass, string> = { public: "Public", main: "Main", account: "Account" };
const RECENT = 12;
/** A Nym node identity, shortened (it is a public key, not an IP address). */
const nodeId = (id?: string) => {
  if (!id) return "–";
  // An exit's Nym address is <identity>.<encryption key>@<gateway>: its identity names it.
  const key = id.split(".")[0] ?? id;
  return key.length <= 12 ? key : `${key.slice(0, 6)}…${key.slice(-4)}`;
};
const clock = (at?: number) => (at === undefined ? "–" : new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }));

// ---- The three modes (copy shared by the setting, the panel and the e2e test) ---------------------------------------

export const MODE_NAME: Record<NetworkMode, string> = { balanced: "Balanced", maximum: "Maximum", fast: "Fast" };
/** The muted value on the Privacy card's row. */
export const MODE_SUMMARY: Record<NetworkMode, string> = {
  balanced: "Balanced · Nym for your accounts",
  maximum: "Maximum · everything through Nym",
  fast: "Fast · no Nym",
};
const MODE_TEXT: Record<NetworkMode, string> = {
  balanced:
    "Nym where it protects you. Anything that names one of your accounts goes through the Nym mixnet. Prices, public chain data and your main account go direct, so Home loads in seconds.",
  maximum: "Everything through the Nym mixnet, your main account too. Slower: your balance takes about half a minute to load, and each request about a second.",
  fast: "No Nym. Every request goes straight from this device.",
};
export const FAST_WARNING = "Your RPC provider can link your accounts to you.";
const FAST_WARNING_MORE = "It sees your IP address on every request, your main account's and your accounts' alike, and so does SNAP!'s server.";

function FastWarning() {
  return (
    <p className="netModeWarn" role="alert">
      <TriangleAlert size={16} aria-hidden />
      <span>
        <strong>{FAST_WARNING}</strong> {FAST_WARNING_MORE}
      </span>
    </p>
  );
}

/**
 * The Privacy card's "Network privacy" row and, when opened, the radio group of the three modes. A switch the page's
 * connection policy can't take reloads the wallet (it stays unlocked), after a confirmation. Not while a transaction
 * is still being sent. In demo mode the choice is saved, and applies in live mode.
 */
export function NetworkModeSetting() {
  const mode = useNetworkMode();
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState<NetworkMode | null>(null);
  const [error, setError] = useState("");
  const id = useId();
  const demo = coreMode() !== "live";

  /** Not while a transaction or a transfer's deposit is still being sent (a transfer waiting in the relay is fine). */
  function blocked(): string | undefined {
    const can = canSwitchNow();
    if (!can.ok) return can.reason;
    if (transfersSending() > 0) return "Wait until your transfer has been sent.";
  }
  function choose(next: NetworkMode) {
    setError("");
    if (next === mode) return setConfirming(null);
    const why = blocked();
    if (why) return setError(why);
    if (switchReloads(next)) return setConfirming(next);
    setConfirming(null);
    setNetworkMode(next);
  }
  function confirm() {
    if (!confirming) return;
    const why = blocked();
    if (why) return setError(why);
    setNetworkMode(confirming);
  }

  const shown = confirming ?? mode;
  return (
    <>
      <button aria-expanded={open} aria-controls={`${id}-modes`} onClick={() => setOpen(!open)}>
        Network privacy
        <span className="dkMuted">{MODE_SUMMARY[mode]}</span>
      </button>
      {open && (
        <div className="netMode" id={`${id}-modes`}>
          <div role="radiogroup" aria-label="Network privacy" className="netModeGroup">
            {NETWORK_MODES.map((m) => (
              <label key={m} className={`netModeOption${shown === m ? " on" : ""}`}>
                <input type="radio" name={`${id}-mode`} value={m} checked={shown === m} onChange={() => choose(m)} aria-labelledby={`${id}-${m}`} aria-describedby={`${id}-${m}-text`} />
                <span className="netModeText">
                  <span className="netModeName" id={`${id}-${m}`}>
                    {MODE_NAME[m]}
                  </span>
                  {m === "balanced" && <span className="chip private netModeBadge">Recommended</span>}
                  <small id={`${id}-${m}-text`}>{MODE_TEXT[m]}</small>
                  {m === "fast" && <FastWarning />}
                </span>
              </label>
            ))}
          </div>
          {confirming && (
            <div className="netModeConfirm" role="group" aria-label="Confirm the switch">
              <p>{`Switching to ${MODE_NAME[confirming]} reloads the wallet. It stays unlocked.`}</p>
              <span className="abButtons">
                <button type="button" className="key sm" onClick={() => (setConfirming(null), setError(""))}>
                  Cancel
                </button>
                <button type="button" className="key sm primary" onClick={confirm}>
                  Confirm
                </button>
              </span>
            </div>
          )}
          {error && <p className="asError">{error}</p>}
          <p className="netModeNote">Your main account is public on-chain already. Zama keeps its amounts encrypted in every mode.</p>
          {demo && <p className="netModeNote">Applies in live mode. Demo mode only asks for public prices, directly.</p>}
        </div>
      )}
    </>
  );
}

// ---- The panel --------------------------------------------------------------------------------------------------------

/** Seconds since `from` while `on`, ticking once a second. */
function useElapsed(from: number | undefined, on: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [on]);
  return from && on ? Math.max(0, Math.round((now - from) / 1000)) : 0;
}

function tunnelText(t: TunnelState, elapsed: number, mode: NetworkMode) {
  switch (t.phase) {
    case "idle":
      return {
        word: "Not connected",
        tone: "",
        line: mode === "balanced" ? "Connects in the background once the page has loaded (Home doesn't wait for it)" : "Starts when the wallet first needs the network",
      };
    case "connecting":
      if (t.reconnecting)
        return { word: "Reconnecting", tone: "busy", line: `Reconnecting to the mixnet: a new gateway and exit${t.attempt > 1 ? `, attempt ${t.attempt} of ${MAX_ATTEMPTS}` : ""} · ${elapsed} s` };
      return { word: "Connecting", tone: "busy", line: `Finding a gateway and an exit · ${elapsed} s` };
    case "probing":
      return {
        word: t.reconnecting ? "Reconnecting" : "Connecting",
        tone: "busy",
        line: `Connected to a gateway; waiting for the first answer through the exit${t.reconnecting && t.attempt > 1 ? ` (attempt ${t.attempt} of ${MAX_ATTEMPTS})` : ""} · ${elapsed} s`,
      };
    case "ready":
      // Up, but its requests are going unanswered: the keeper counts them, or is replacing the exit. Not "Connected".
      if (t.slow) {
        const why = t.slowWhy ?? "requests through this exit went unanswered";
        return {
          word: "Slow",
          tone: "busy",
          line: t.switching ? `Slow, finding a better route… Setting up a new exit beside this one: ${why}` : `Slow: ${why}`,
        };
      }
      return {
        word: "Connected",
        tone: "up",
        line: `${t.switching ? "Moving to a new exit in the background · " : ""}Ready in ${secs(t.totalMs)} (connect ${secs(t.setupMs)}${t.reused ? ", known identity" : ""}, first answer ${secs(t.probeMs)}${t.firstHost ? ` from ${t.firstHost}` : ""})`,
      };
    case "failed":
      return { word: "Not connected", tone: "down", line: `${t.error ?? "Couldn't reach the mixnet."} ${t.attempt === 1 ? "1 attempt" : `${t.attempt} attempts`} failed${t.detail ? `; the last: ${t.detail}` : ""}.` };
  }
}

/** The connection the tunnel uses now: since when, through which gateway and exit, its last check, and switches. */
function Connection({ tunnel: t }: { tunnel: TunnelState }) {
  const check = t.lastCheck;
  const shared = t.host === "shared";
  return (
    <>
      <div className="nymRow">
        <span className="nymText">
          Connection
          <small>
            {t.slow ? `Up since ${clock(t.connectedSince)} (slow)` : `Connected since ${clock(t.connectedSince)}`}
            {shared ? ` · shared by ${t.tabs && t.tabs > 1 ? `${t.tabs} tabs` : "this site's tabs"}` : " · this tab's own"}
            {` · ${t.reconnects ? `switched exit ${t.reconnects}× in the background` : "no switch yet"}`}
          </small>
        </span>
        <button className="key sm nymAction" disabled={!!t.switching} onClick={() => switchExit()}>
          {t.switching ? "Switching…" : "New exit"}
        </button>
      </div>
      <div className="nymRow">
        <span className="nymText">
          Route
          <small>{`Gateway ${nodeId(t.gateway)} · exit ${nodeId(t.exit)} (Nym node keys, not addresses)`}</small>
        </span>
      </div>
      <div className="nymRow">
        <span className="nymText">
          Health check
          <small>
            {check
              ? `${check.ok ? "Answered" : "No answer"} at ${clock(check.at)}${check.ok ? ` in ${time(check.ms)}` : ""} (${check.host}) · checked about every 50 s while idle`
              : "A small request that names nobody goes through the tunnel about every 50 s while it is idle"}
          </small>
        </span>
      </div>
    </>
  );
}

function VerdictBadge({ verdict }: { verdict: Verdict }) {
  return <span className={`nymVerdict ${verdict}`}>{verdict === "pass" ? "Passed" : "Failed"}</span>;
}

/** The routing rule for `mode`, as the panel states it. */
function Rule({ mode }: { mode: NetworkMode }) {
  if (mode === "fast") return <FastWarning />;
  if (mode === "maximum")
    return (
      <ul className="netModeRule">
        <li>
          <strong>Through Nym:</strong> everything goes through Nym.
        </li>
        <li>
          <strong>Never:</strong> one request naming two of your addresses, or your own RPC carrying an account&apos;s request.
        </li>
      </ul>
    );
  return (
    <ul className="netModeRule">
      <li>
        <strong>Direct:</strong> prices, pool data, block and gas price, Zama&apos;s public keys, and your main account (its balances, transactions, gas station and faucet).
      </li>
      <li>
        <strong>Through Nym:</strong> anything that names one of your accounts: its balances, transactions, the sponsor, and the apps&apos; servers (Aster, Predict.fun, Flap, Venus).
      </li>
      <li>
        <strong>Never:</strong> one request naming two of your addresses, or your own RPC carrying an account&apos;s request.
      </li>
    </ul>
  );
}

/** "This session: 142 direct · 37 through Nym · 2 blocked", and the class by route table. */
function Counts({ mode }: { mode: NetworkMode }) {
  const c = useRouteCounts();
  const sum = (r: Record<string, number>) => Object.values(r).reduce((a, b) => a + b, 0);
  const rows: Array<[RouteClass, string]> = [
    ["public", "Public"],
    ["main", "Main account"],
    ["account", "Accounts"],
  ];
  const leak = mode !== "fast" && c.direct.account > 0;
  return (
    <div className="nymBlock netModeCounts">
      <h4>Requests this session</h4>
      <p className="nymEmpty">{`This session: ${sum(c.direct)} direct · ${sum(c.mixnet)} through Nym · ${sum(c.blocked)} blocked`}</p>
      <table className="nymTable">
        <thead>
          <tr>
            <th>Class</th>
            <th>Direct</th>
            <th>Nym</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([r, label]) => (
            <tr key={r}>
              <td>{label}</td>
              <td className={r === "account" && leak ? "nymErr" : undefined}>{c.direct[r]}</td>
              <td>{c.mixnet[r]}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {leak && <p className="nymErr netModeLeak">This shouldn&apos;t happen: copy the routing report.</p>}
    </div>
  );
}

export default function NetworkPanel() {
  const mode = useNetworkMode();
  const tunnel = useTunnel();
  const log = useRouteLog();
  const test = useSelfTest();
  const [testing, setTesting] = useState(false);
  const [testError, setTestError] = useState("");
  const [copied, setCopied] = useState(false);
  const busy = tunnel.phase === "connecting" || tunnel.phase === "probing";
  const status = tunnelText(tunnel, useElapsed(tunnel.startedAt, busy), mode);
  const usesNym = mode !== "fast";

  const external = log.filter((e) => e.via !== "local");
  const recent = external.slice(-RECENT).reverse();
  const localCount = log.length - external.length;
  const stats = latencyByKind(log);

  async function run() {
    setTesting(true);
    setTestError("");
    try {
      await runSelfTest();
    } catch (e) {
      setTestError(errorText(e, "The self-test couldn't run."));
    } finally {
      setTesting(false);
    }
  }

  async function copyReport() {
    try {
      await navigator.clipboard.writeText(routingReport());
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {}
  }

  return (
    <section className="dkCard dkSettings nymPanel">
      <span className="dkLabel">{`Network privacy · ${MODE_NAME[mode]}`}</span>

      <div className="nymBlock">
        <Rule mode={mode} />
      </div>

      <Counts mode={mode} />

      {usesNym ? (
        <div className="nymRow">
          <span className="nymText">
            Nym mixnet
            <small>{status.line}</small>
          </span>
          {tunnel.phase === "idle" ? (
            <button className="key sm nymAction" onClick={() => void ensureTunnel().catch(() => {})}>
              Connect
            </button>
          ) : tunnel.phase === "failed" ? (
            <button className="key sm nymAction" onClick={reconnectTunnel}>
              Reconnect
            </button>
          ) : (
            <span className={`nymState ${status.tone}`}>
              <i aria-hidden />
              {status.word}
            </span>
          )}
        </div>
      ) : (
        <div className="nymRow">
          <span className="nymText">
            Nym mixnet
            <small>Not used in Fast mode</small>
          </span>
        </div>
      )}

      {usesNym && tunnel.phase === "ready" && <Connection tunnel={tunnel} />}

      {usesNym && (
        <div className="nymRow">
          <span className="nymText">
            {mode === "balanced" ? "Servers see, for your accounts" : "Websites see"}
            <small>
              {tunnel.exitIp
                ? "A Nym exit's address, not yours"
                : tunnel.phase === "ready" && tunnel.echo === "waiting"
                  ? "Asking an echo service through the mixnet…"
                  : tunnel.phase === "ready" && tunnel.echo === "failed"
                    ? "The echo service didn't answer. The routing self-test asks again"
                    : "The address of a Nym exit, once connected"}
            </small>
          </span>
          <span className="nymValue">{tunnel.exitIp ?? "–"}</span>
        </div>
      )}

      {usesNym && test && (
        <div className="nymRow">
          <span className="nymText">
            Without the mixnet
            <small>{test.ip.direct.blocked ? "Direct requests to other hosts are blocked, so your address stays hidden" : "Direct requests get through on this page"}</small>
          </span>
          <span className="nymValue">{test.ip.direct.blocked ? "Blocked" : (test.ip.directIp ?? "–")}</span>
        </div>
      )}

      {usesNym && (
        <div className="nymRow">
          <span className="nymText">
            Routing self-test
            <small>{test ? `Last run ${new Date(test.at).toLocaleTimeString()}` : "Checks that direct requests are blocked and the mixnet answers"}</small>
          </span>
          {test && !testing ? <VerdictBadge verdict={test.verdict} /> : null}
          <button className="key sm nymAction" disabled={testing} onClick={run}>
            {testing ? "Testing…" : test ? "Run again" : "Run"}
          </button>
        </div>
      )}
      {testError && <p className="asError">{testError}</p>}
      {usesNym && test && (
        <div className="nymBlock">
          <ul className="nymChecks">
            <li>
              <span>
                IP comparison
                <small>{test.ip.summary}</small>
              </span>
              <VerdictBadge verdict={test.ip.verdict} />
            </li>
            <li>
              <span>
                Direct request blocked
                <small>{test.bypass.summary}</small>
              </span>
              <VerdictBadge verdict={test.bypass.verdict} />
            </li>
          </ul>
        </div>
      )}

      <div className="nymBlock">
        <h4>Latency</h4>
        {stats.length ? (
          <table className="nymTable">
            <thead>
              <tr>
                <th>Kind</th>
                <th>Route</th>
                <th>Requests</th>
                <th>Median</th>
                <th>Slowest 10%</th>
              </tr>
            </thead>
            <tbody>
              {stats.map((s) => (
                <tr key={`${s.kind}|${s.via}`}>
                  <td>{s.label}</td>
                  <td>{VIA_LABEL[s.via]}</td>
                  <td>
                    {s.count}
                    {s.errors ? <span className="nymErr"> · {s.errors} failed</span> : null}
                  </td>
                  <td>{time(s.medianMs)}</td>
                  <td>{time(s.p90Ms)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="nymEmpty">No requests yet.</p>
        )}
      </div>

      <div className="nymBlock">
        <h4>Recent requests</h4>
        {recent.length ? (
          <ul className="nymLog">
            {recent.map((e) => (
              <li key={e.id} title={e.error}>
                <span className="nymHost">
                  {e.host}
                  <small>
                    {KIND_LABEL[e.kind]}
                    {e.rpc ? ` · ${e.rpc}` : ""}
                    {e.tag ? ` · ${e.tag}` : ""}
                    {e.ok ? "" : ` · ${e.status ? `HTTP ${e.status}` : "failed"}`}
                  </small>
                </span>
                {e.route && <span className={`netModeClass ${e.route}`}>{CLASS_LABEL[e.route]}</span>}
                <span className={`nymVia ${e.via}`}>{VIA_LABEL[e.via]}</span>
                <span className={`nymMs ${e.ok ? "" : "nymErr"}`}>{time(e.ms)}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="nymEmpty">No requests have left this device yet.</p>
        )}
        {localCount > 0 && <p className="nymEmpty">{`${localCount === 1 ? "1 request" : `${localCount} requests`} to this app's own server not shown.`}</p>}
      </div>

      <button onClick={copyReport}>
        Copy routing report
        <span className="dkMuted">{copied ? "Copied" : "Markdown"}</span>
      </button>
    </section>
  );
}
