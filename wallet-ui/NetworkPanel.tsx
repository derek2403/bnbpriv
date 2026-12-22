"use client";
// Profile > Network privacy: the Nym mixnet tunnel (state and setup time), the IP address websites see, fast mode,
// the routing self-test (IP comparison and the direct-request block), latency per kind of request, the recent route
// log, and a copyable routing report. Reads the stores in ./nym; the app starts the tunnel (see nym/README.md).
import { useEffect, useState } from "react";

import { KIND_LABEL } from "./nym/hosts";
import { useFastMode, useRouteLog, useSelfTest, useTunnel } from "./nym/hooks";
import type { Via } from "./nym/routeLog";
import { latencyByKind, routingReport, runSelfTest, type Verdict } from "./nym/selfTest";
import { ensureTunnel, reloadToReconnect, type TunnelState } from "./nym/tunnel";
import { errorText } from "./errors";

const secs = (ms?: number) => (ms === undefined ? "" : `${(ms / 1000).toFixed(1)} s`);
const time = (ms?: number) => (ms === undefined ? "–" : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);
const VIA_LABEL: Record<Via, string> = { mixnet: "Mixnet", local: "This app", direct: "Direct", blocked: "Blocked" };
const RECENT = 12;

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

function tunnelText(t: TunnelState, elapsed: number) {
  switch (t.phase) {
    case "idle":
      return { word: "Not connected", tone: "", line: "Starts when the wallet first needs the network" };
    case "connecting":
      return { word: "Connecting", tone: "busy", line: `Finding a gateway and an exit · ${elapsed} s` };
    case "probing":
      return { word: "Connecting", tone: "busy", line: `Connected to a gateway; waiting for the first answer through the exit · ${elapsed} s` };
    case "ready":
      return {
        word: "Connected",
        tone: "up",
        line: `Ready in ${secs(t.totalMs)} (connect ${secs(t.setupMs)}, first answer ${secs(t.probeMs)}${t.firstHost ? ` from ${t.firstHost}` : ""})`,
      };
    case "failed":
      return { word: "Not connected", tone: "down", line: t.error ?? "The mixnet connection failed" };
  }
}

function VerdictBadge({ verdict }: { verdict: Verdict }) {
  return <span className={`nymVerdict ${verdict}`}>{verdict === "pass" ? "Passed" : "Failed"}</span>;
}

export default function NetworkPanel() {
  const tunnel = useTunnel();
  const log = useRouteLog();
  const test = useSelfTest();
  const fast = useFastMode();
  const [testing, setTesting] = useState(false);
  const [testError, setTestError] = useState("");
  const [copied, setCopied] = useState(false);
  const busy = tunnel.phase === "connecting" || tunnel.phase === "probing";
  const status = tunnelText(tunnel, useElapsed(tunnel.startedAt, busy));

  const external = log.filter((e) => e.via !== "local");
  const recent = external.slice(-RECENT).reverse();
  const localCount = log.length - external.length;
  const stats = latencyByKind(log);
  // Fast mode is on, but the page's policy stopped the last proof going direct (it went through the mixnet instead).
  const lastProof = [...log].reverse().find((e) => e.kind === "proof" && e.via !== "mixnet");
  const fastBlocked = fast.on && lastProof?.via === "blocked";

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
      <span className="dkLabel">Network privacy</span>

      <div className="nymRow">
        <span className="nymText">
          Nym mixnet
          <small>{status.line}</small>
        </span>
        {tunnel.phase === "idle" ? (
          <button className="nymAction" onClick={() => void ensureTunnel().catch(() => {})}>
            Connect
          </button>
        ) : tunnel.phase === "failed" ? (
          <button className="nymAction" onClick={reloadToReconnect}>
            Reconnect
          </button>
        ) : (
          <span className={`nymState ${status.tone}`}>
            <i aria-hidden />
            {status.word}
          </span>
        )}
      </div>

      <div className="nymRow">
        <span className="nymText">
          Websites see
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

      {test && (
        <div className="nymRow">
          <span className="nymText">
            Without the mixnet
            <small>{test.ip.direct.blocked ? "Direct requests are blocked, so your address stays hidden" : "Direct requests get through on this page"}</small>
          </span>
          <span className="nymValue">{test.ip.direct.blocked ? "Blocked" : (test.ip.directIp ?? "–")}</span>
        </div>
      )}

      <button className="nymRow" role="switch" aria-checked={fast.on} onClick={() => fast.set(!fast.on)}>
        <span className="nymText">
          Fast mode
          <small>
            {fast.on
              ? "On. Sends from your main account are about 30 s faster: the proof for each hidden amount goes straight to Zama's relayer, which sees your IP address with that account. Sub-wallets, one-time addresses and everything else stay on the mixnet."
              : "Off. Everything goes through the mixnet. Turn it on to make sends from your main account about 30 s faster, but Zama's relayer would see your IP address with that account."}
          </small>
        </span>
        <span className={`dkSwitch ${fast.on ? "on" : ""}`} aria-hidden />
      </button>
      {fastBlocked && <p className="nymNote">{"This app's security policy blocks the relayer, so proofs still go through the mixnet."}</p>}

      <div className="nymRow">
        <span className="nymText">
          Routing self-test
          <small>{test ? `Last run ${new Date(test.at).toLocaleTimeString()}` : "Checks that direct requests are blocked and the mixnet answers"}</small>
        </span>
        {test && !testing ? <VerdictBadge verdict={test.verdict} /> : null}
        <button className="nymAction" disabled={testing} onClick={run}>
          {testing ? "Testing…" : test ? "Run again" : "Run"}
        </button>
      </div>
      {testError && <p className="asError">{testError}</p>}
      {test && (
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
