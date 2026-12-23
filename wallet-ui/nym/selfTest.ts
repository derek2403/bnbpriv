// The routing self-test behind the Network panel and the routing report:
//   (a) the IP an echo service sees through the mixnet vs. through the browser's own fetch (blocked by the CSP once
//       the routed fetch is in place: that block is the proof that nothing can go around the mixnet);
//   (b) a direct request to a host the page's policy doesn't list must fail, while the same request through the
//       mixnet works (Maximum: the blockchain RPC host; Balanced, which lets that host through for public and
//       main-account reads: the IP echo, which is outside DIRECT_HOSTS);
//   (c) latency per kind of request, from the route log.
import { viaFor, type NetworkMode, type RouteClass } from "@snap/utils/mock";

import { classify, DIRECT_HOSTS, IP_ECHO_URL, KIND_LABEL, RPC_URL, type RouteKind } from "./hosts";
import { networkMode } from "./mode";
import { errorText, getRouteCounts, getRouteLog, recordRoute, type RouteEntry, type Via } from "./routeLog";
import { nativeFetch, taggedFetch } from "./routedFetch";
import { createStore } from "./store";
import { ensureTunnel, getTunnelSnapshot, type TunnelState } from "./tunnel";

export type Verdict = "pass" | "fail";

export interface DirectAttempt {
  /** The request never got an answer. */
  blocked: boolean;
  /** A Content Security Policy violation was reported for it: blocked by the page's policy, not by bad luck. */
  byCsp: boolean;
  status?: number;
  error?: string;
}

export interface IpComparison {
  verdict: Verdict;
  summary: string;
  mixnetIp?: string;
  mixnetMs?: number;
  mixnetError?: string;
  /** Only when the direct request got through, which means the CSP isn't in place. */
  directIp?: string;
  direct: DirectAttempt;
}

export interface BypassTest {
  verdict: Verdict;
  summary: string;
  host: string;
  directFetch: DirectAttempt;
  xhr: DirectAttempt;
  routed: { ok: boolean; ms: number; blockNumber?: number; error?: string };
}

export interface KindStats {
  kind: RouteKind;
  label: string;
  via: Via;
  count: number;
  errors: number;
  medianMs?: number;
  p90Ms?: number;
  minMs?: number;
  maxMs?: number;
}

export interface SelfTestResult {
  at: number;
  verdict: Verdict;
  tunnel: TunnelState;
  ip: IpComparison;
  bypass: BypassTest;
}

const self = taggedFetch("self-test");
const since = (t: number) => Math.round(performance.now() - t);
const rpcBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] });
const rpcInit = (): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: rpcBody, cache: "no-store" });

/**
 * Runs `attempt` (a direct request to `url`) and watches for a CSP violation on that host while it runs. The
 * violation event can arrive just after the request fails, so wait a moment for it.
 */
async function watchCsp<T>(url: string, attempt: () => Promise<T>): Promise<{ value?: T; error?: unknown; byCsp: boolean }> {
  const host = new URL(url).host;
  let byCsp = false;
  const onViolation = (e: SecurityPolicyViolationEvent) => {
    try {
      if (new URL(e.blockedURI).host === host) byCsp = true;
    } catch {}
  };
  document.addEventListener("securitypolicyviolation", onViolation);
  try {
    const value = await attempt();
    return { value, byCsp };
  } catch (error) {
    for (let i = 0; i < 10 && !byCsp; i++) await new Promise((r) => setTimeout(r, 50));
    return { error, byCsp };
  } finally {
    document.removeEventListener("securitypolicyviolation", onViolation);
  }
}

/** A direct request with the browser's own fetch, logged as such. */
async function directFetch(url: string, init?: RequestInit): Promise<{ attempt: DirectAttempt; res?: Response }> {
  const u = new URL(url);
  const t0 = performance.now();
  const { value: res, error, byCsp } = await watchCsp(url, () => nativeFetch()(url, { cache: "no-store", ...init }));
  const kind = classify(u, false);
  if (res) {
    recordRoute({ host: u.host, path: u.pathname, method: init?.method ?? "GET", kind, via: "direct", ms: since(t0), ok: res.ok, status: res.status, tag: "self-test" });
    return { attempt: { blocked: false, byCsp: false, status: res.status }, res };
  }
  const message = `${errorText(error)}${byCsp ? " (blocked by the content security policy)" : ""}`;
  recordRoute({ host: u.host, path: u.pathname, method: init?.method ?? "GET", kind, via: "blocked", ms: since(t0), ok: false, error: message, tag: "self-test" });
  return { attempt: { blocked: true, byCsp, error: errorText(error) } };
}

/** (a) The IP the echo service sees through the mixnet, and what happens to the same request without it. */
export async function compareIps(): Promise<IpComparison> {
  let mixnetIp: string | undefined;
  let mixnetError: string | undefined;
  const t0 = performance.now();
  try {
    await ensureTunnel();
    const res = await self(IP_ECHO_URL, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    mixnetIp = String(((await res.json()) as { ip?: unknown }).ip ?? "");
  } catch (e) {
    mixnetError = errorText(e);
  }
  const mixnetMs = since(t0);

  const { attempt: direct, res } = await directFetch(IP_ECHO_URL);
  let directIp: string | undefined;
  if (res) {
    try {
      directIp = String(((await res.json()) as { ip?: unknown }).ip ?? "");
    } catch {}
  }

  let verdict: Verdict = "fail";
  let summary: string;
  if (!mixnetIp) summary = `No answer through the mixnet: ${mixnetError ?? "unknown error"}.`;
  else if (direct.blocked && direct.byCsp)
    [verdict, summary] = ["pass", `The echo service saw ${mixnetIp}, a Nym exit. Without the mixnet the request was blocked by the content security policy, so your own IP address never reached it.`];
  else if (direct.blocked)
    [verdict, summary] = ["pass", `The echo service saw ${mixnetIp}, a Nym exit. The direct request failed (${direct.error}), but no policy block was reported: check the CSP is in place.`];
  else if (directIp && directIp !== mixnetIp)
    [verdict, summary] = ["pass", `Through the mixnet the echo service saw ${mixnetIp}; directly it saw ${directIp}. The mixnet hides your IP, but direct requests aren't blocked on this page.`];
  else summary = `The echo service saw the same address (${mixnetIp}) with and without the mixnet.`;
  return { verdict, summary, mixnetIp, mixnetMs, mixnetError, directIp, direct };
}

/** Opens and sends an XMLHttpRequest; resolves with its status, rejects if it's refused or errors. */
function xhrSend(url: string, body?: string) {
  return new Promise<number>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(body === undefined ? "GET" : "POST", url); // the leak guard throws here
    if (body !== undefined) xhr.setRequestHeader("content-type", "application/json");
    xhr.timeout = 15_000;
    xhr.onload = () => resolve(xhr.status);
    xhr.onerror = () => reject(new TypeError("XMLHttpRequest failed"));
    xhr.ontimeout = () => reject(new TypeError("XMLHttpRequest timed out"));
    xhr.send(body);
  });
}

/** The host the bypass check sends to: one the page's policy must block in the current mode. */
const bypassTarget = () => (DIRECT_HOSTS.includes(new URL(RPC_URL).host) && networkMode() !== "maximum" ? IP_ECHO_URL : RPC_URL);

/** (b) A direct request to a host outside the page's policy must fail; the same request through the mixnet should work. */
export async function testBypass(url = bypassTarget()): Promise<BypassTest> {
  const host = new URL(url).host;
  const rpc = url !== IP_ECHO_URL;
  const init = (): RequestInit => (rpc ? rpcInit() : { cache: "no-store" });
  const { attempt: directFetchResult } = await directFetch(url, init());

  const x = await watchCsp(url, () => xhrSend(url, rpc ? rpcBody : undefined));
  const xhr: DirectAttempt = x.error === undefined ? { blocked: false, byCsp: false, status: x.value } : { blocked: true, byCsp: x.byCsp, error: errorText(x.error) };

  const t0 = performance.now();
  let routed: BypassTest["routed"];
  try {
    const res = await self(url, { ...init(), signal: AbortSignal.timeout(60_000) });
    const json = (await res.json()) as { result?: unknown };
    routed = { ok: res.ok, ms: since(t0), blockNumber: typeof json.result === "string" ? Number(BigInt(json.result)) : undefined };
  } catch (e) {
    routed = { ok: false, ms: since(t0), error: errorText(e) };
  }

  const blocked = directFetchResult.blocked && xhr.blocked;
  const confirmed = directFetchResult.byCsp || xhr.byCsp || xhr.error?.includes("Blocked a direct XMLHttpRequest");
  const verdict: Verdict = blocked && confirmed ? "pass" : "fail";
  const through = routed.ok ? `Through the mixnet the same request worked${routed.blockNumber ? ` (block ${routed.blockNumber})` : ""} in ${(routed.ms / 1000).toFixed(1)} s.` : `Through the mixnet it failed too: ${routed.error ?? "no answer"}.`;
  const summary = !blocked
    ? `A direct request to ${host} got through${directFetchResult.status ? ` (HTTP ${directFetchResult.status})` : ""}: the content security policy isn't blocking it.`
    : confirmed
      ? `Direct requests to ${host} were blocked${directFetchResult.byCsp ? " by the content security policy" : ""}. ${through}`
      : `Direct requests to ${host} failed, but no policy block was reported, so this may just be a network error. ${through}`;
  return { verdict, summary, host, directFetch: directFetchResult, xhr, routed };
}

const quantile = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];

/**
 * (c) Latency per kind of request and route, from the route log. Probe and warm-up requests are left out: they
 * include setting up a connection to a new host, which the requests after them don't pay for. `errors` counts
 * requests that failed or got an error status.
 */
export function latencyByKind(entries: readonly RouteEntry[] = getRouteLog()): KindStats[] {
  const groups = new Map<string, RouteEntry[]>();
  for (const e of entries) {
    if (e.via === "local" || e.via === "blocked" || e.tag === "probe" || e.tag === "warm-up" || e.tag === "keepalive") continue;
    const key = `${e.kind}|${e.via}`;
    groups.set(key, [...(groups.get(key) ?? []), e]);
  }
  return [...groups.values()]
    .map((list): KindStats => {
      // Any HTTP answer is a latency sample, even an error status; requests that got no answer are not.
      const ms = list.filter((e) => e.status !== undefined).map((e) => e.ms).sort((a, b) => a - b);
      const { kind, via } = list[0]!;
      return {
        kind,
        label: KIND_LABEL[kind],
        via,
        count: list.length,
        errors: list.filter((e) => !e.ok).length,
        medianMs: ms.length ? quantile(ms, 0.5) : undefined,
        p90Ms: ms.length ? quantile(ms, 0.9) : undefined,
        minMs: ms[0],
        maxMs: ms[ms.length - 1],
      };
    })
    .sort((a, b) => b.count - a.count);
}

const store = createStore<SelfTestResult | null>(null);
export const getSelfTest = store.get;
export const subscribeSelfTest = store.subscribe;

let running: Promise<SelfTestResult> | undefined;
/** Runs (a) and (b) one after the other (not at once, so the CSP events can't be mixed up). */
export function runSelfTest(): Promise<SelfTestResult> {
  running ??= (async () => {
    try {
      const ip = await compareIps();
      const bypass = await testBypass();
      const result: SelfTestResult = { at: Date.now(), verdict: ip.verdict === "pass" && bypass.verdict === "pass" ? "pass" : "fail", tunnel: getTunnelSnapshot(), ip, bypass };
      store.set(result);
      return result;
    } finally {
      running = undefined;
    }
  })();
  return running;
}

// ---- The routing report (Nym track) -------------------------------------------------------------------------------

const MODE_NAME: Record<NetworkMode, string> = { balanced: "Balanced", maximum: "Maximum", fast: "Fast" };
const viaText = (mode: NetworkMode, route: RouteClass) => (viaFor(mode, route) === "nym" ? "Nym mixnet" : "Direct");

/** Every outbound flow, its route class and its route in `mode`. */
function flows(mode: NetworkMode): Array<[string, string, string, string]> {
  return [
    ["Prices, pool reserves, block number, gas price, relay events not filtered to you, token data", "Public", viaText(mode, "public"), "Names none of your addresses"],
    ["Zama public key data (Sepolia key check, key URL), public decryptions", "Public", viaText(mode, "public"), "Names none of your addresses"],
    ["Main account: balances, handles, nonce, transactions, Zama proofs and decryption, gas station, faucet", "Main account", viaText(mode, "main"), "Your public identity; Zama keeps its amounts encrypted"],
    ["Accounts: balances, nonce, code, allowances, positions, sends, sponsor quote and execute, relay withdrawals and sweeps, their Zama proofs and decryption", "Account", viaText(mode, "account"), mode === "fast" ? "Fast mode: your RPC provider can link your accounts to you" : "Nym hides your IP address, so no server can tie an account to you"],
    ["App servers (Aster, Predict.fun, Flap, Venus)", "Account", viaText(mode, "account"), "Only contacted because an account uses the app"],
    ["Anything the wallet can't classify", "Account (fail-closed)", viaText(mode, "account"), ""],
    ["Zama public key and CRS (~4.6 MB)", "–", "Same origin", "Mirrored on our origin and checked against the on-chain digests"],
    ["App pages and assets", "–", "Same origin", "Our own server; it learns nothing it doesn't already know"],
    ["Nym directory (validator.nymtech.net) and entry gateway (wss:)", "–", mode === "fast" ? "Not used" : "Clearnet", "Needed to join the mixnet; they see that you use Nym, not what for"],
  ];
}

const secs = (ms?: number) => (ms === undefined ? "–" : `${(ms / 1000).toFixed(1)} s`);

/** A Markdown routing report: the mode, every flow and its route, the counts, the tunnel, the self-test and latency. */
export function routingReport(): string {
  const mode = networkMode();
  const t = getTunnelSnapshot();
  const test = getSelfTest();
  const log = getRouteLog();
  const c = getRouteCounts();
  const lines = [
    "# SNAP! routing report",
    "",
    `Generated ${new Date().toISOString()}. Network mode: ${MODE_NAME[mode]}.`,
    "",
    "Never, in any mode: one request naming two of your addresses (except a fee the gas account pays for an account, which the sheet asks about). Outside Fast: your own RPC URL carrying an account's request.",
    "",
    "## Flows",
    "",
    "| Flow | Class | Route | Why |",
    "|---|---|---|---|",
    ...flows(mode).map(([flow, cls, route, why]) => `| ${flow} | ${cls} | ${route} | ${why || "–"} |`),
    "",
    "## Requests this session",
    "",
    "| Class | Direct | Nym | Blocked |",
    "|---|---|---|---|",
    ...(["public", "main", "account"] as const).map((r) => `| ${r === "main" ? "Main account" : r === "account" ? "Accounts" : "Public"} | ${c.direct[r]} | ${c.mixnet[r]} | ${c.blocked[r]} |`),
    `| Unclassified | ${c.direct.local} | ${c.mixnet.local} | ${c.blocked.local} |`,
    "",
    "## Tunnel",
    "",
    `- State: ${t.phase}${t.error ? ` (${t.error})` : ""}, attempt ${t.attempt}, ${t.host === "shared" ? `shared by the site's tabs (${t.tabs ?? 1} now)` : "this tab's own"}`,
    `- Setup: keeper ${secs(t.importMs)}, gateway and exit ${secs(t.setupMs)}${t.reused ? " (known identity)" : ""}, first answer ${secs(t.probeMs)}${t.firstHost ? ` (${t.firstHost})` : ""}, total ${secs(t.totalMs)}`,
    `- Connected since ${t.connectedSince ? new Date(t.connectedSince).toISOString() : "–"}; exits switched in the background: ${t.reconnects ?? 0}`,
    `- Gateway ${t.gateway ?? "–"}, exit ${t.exit ?? "–"} (Nym node keys)`,
    `- Last health check: ${t.lastCheck ? `${t.lastCheck.ok ? "answered" : "no answer"} in ${secs(t.lastCheck.ms)} (${t.lastCheck.host}) at ${new Date(t.lastCheck.at).toISOString()}` : "–"}`,
    `- Exit IP seen by the echo service: ${t.exitIp ?? "–"}`,
    ...(t.detail ? [`- Detail: ${t.detail}`] : []),
    "",
    "## Self-test",
    "",
  ];
  if (!test) lines.push("Not run yet.");
  else
    lines.push(
      `- Overall: ${test.verdict.toUpperCase()} (${new Date(test.at).toISOString()})`,
      `- IP comparison: ${test.ip.verdict.toUpperCase()}. ${test.ip.summary}`,
      `- Bypass check: ${test.bypass.verdict.toUpperCase()}. ${test.bypass.summary}`,
    );
  const stats = latencyByKind(log);
  lines.push("", "## Latency", "", "| Kind | Route | Requests | Errors | Median | p90 |", "|---|---|---|---|---|---|");
  for (const s of stats) lines.push(`| ${s.label} | ${s.via} | ${s.count} | ${s.errors} | ${secs(s.medianMs)} | ${secs(s.p90Ms)} |`);
  if (!stats.length) lines.push("| No requests yet | | | | | |");

  const hosts = new Map<string, { vias: Set<string>; classes: Set<string> }>();
  for (const e of log) {
    if (e.via === "local") continue;
    const h = hosts.get(e.host) ?? { vias: new Set(), classes: new Set() };
    h.vias.add(e.via);
    if (e.route) h.classes.add(e.route);
    hosts.set(e.host, h);
  }
  lines.push("", "## Hosts seen this session", "", "| Host | Kind | Classes | Routes |", "|---|---|---|---|");
  for (const [host, h] of hosts) lines.push(`| ${host} | ${KIND_LABEL[log.find((e) => e.host === host)!.kind]} | ${[...h.classes].join(", ") || "–"} | ${[...h.vias].join(", ")} |`);
  return lines.join("\n");
}
