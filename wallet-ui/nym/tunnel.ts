// The Nym mixnet tunnel: started once per page, in the browser only (the mix-fetch module is ~6.5 MB gzipped, so it
// is imported on demand). About half of Nym's exits report "ready" but forward nothing, so a tunnel only counts as
// ready after one real request has come back through it. The tunnel is a singleton inside mix-fetch and cannot be
// set up again on the same page: reconnecting means reloading the page (reloadToReconnect).
import type { SetupMixTunnelOpts } from "@nymproject/mix-fetch";

import { classify, IP_ECHO_URL, rpcMethod } from "./hosts";
import { errorText, recordRoute } from "./routeLog";
import { createStore } from "./store";

type MixModule = typeof import("@nymproject/mix-fetch");
export type MixFetch = MixModule["mixFetch"];

export type TunnelPhase = "idle" | "connecting" | "probing" | "ready" | "failed";

export interface TunnelState {
  phase: TunnelPhase;
  /** Which page load this is since the last good tunnel: 1, then 2 after one reload to reconnect, and so on. */
  attempt: number;
  /** When ensureTunnel started (epoch ms). */
  startedAt?: number;
  /** Loading the mix-fetch module. */
  importMs?: number;
  /** setupMixTunnel: picking a gateway and an exit (IPR). */
  setupMs?: number;
  /** The first request through the tunnel. */
  probeMs?: number;
  /** From the start to ready, all of the above. */
  totalMs?: number;
  /** The IP address the probe's echo service saw: the exit's, not yours. */
  exitIp?: string;
  /** Why it failed, in a sentence for the user. */
  error?: string;
  /** The underlying error, for the routing report. */
  detail?: string;
  /** This page had a working tunnel at some point: a failure now is a dropped connection, not a failed first one. */
  connected?: boolean;
  /** The page is about to reload to reconnect: nothing to ask the user. */
  reloading?: boolean;
}

/** Thrown by ensureTunnel (and so by every mixnet request) when there is no working tunnel. Never retried in the clear. */
export class TunnelError extends Error {
  override name = "TunnelError";
}

export const SETUP_OPTIONS: SetupMixTunnelOpts = {
  // Overridden per connection by clientId() below.
  clientId: "snap-wallet",
  connectTimeoutMs: 60_000,
  iprMaxAttempts: 10,
  // Quad9 (the first default) timed out through every exit tried in the spike; Cloudflare first.
  dohEndpoints: ["https://1.1.1.1/dns-query", "https://8.8.8.8/dns-query", "https://9.9.9.9/dns-query"],
};

// mix-fetch keeps the client's keys and its gateway registration in IndexedDB under the clientId, so the same id
// reconnects to the same gateway. When a connection fails or stalls, the next one must start with a new identity,
// or every reload goes back to the gateway that just failed. A fresh identity also means no long-lived client
// sits at one gateway. The id lives in localStorage so it survives the reload that reconnects.
const CLIENT_KEY = "snap-nym-client";
function clientId(): string {
  try {
    return localStorage.getItem(CLIENT_KEY) || "snap-wallet";
  } catch {
    return "snap-wallet";
  }
}
/** Use a new Nym identity (and so a new gateway) on the next connection. */
function rotateClient() {
  try {
    localStorage.setItem(CLIENT_KEY, `snap-wallet-${crypto.randomUUID().slice(0, 8)}`);
  } catch {}
}
const PROBE_TIMEOUT_MS = 45_000;
const WATCH_EVERY_MS = 30_000;
/** A failed request that took at least this long looks like a stalled tunnel rather than a quick error. */
const SLOW_FAIL_MS = 15_000;
/** Slow failures in a row, with nothing answered for STALL_QUIET_MS, before the tunnel is checked. */
const STALL_FAILS = 3;
const STALL_QUIET_MS = 45_000;
/** How long each check request may take. */
const CHECK_TIMEOUT_MS = 20_000;
const ATTEMPT_KEY = "snap-nym-attempt";
/** reloadToReconnect's count only carries over to the page load it started, which follows within this time. */
const ATTEMPT_CARRY_MS = 2 * 60_000;

/**
 * Which page load this is since the last good tunnel. Counted only across the reloads reloadToReconnect makes: when
 * the user reloads or comes back later, the count starts again at 1. (It used to carry over for the whole tab session,
 * so after a few failed tries earlier, a later reload that failed once could no longer reconnect by itself and sat at
 * "connection lost" until Reconnect was pressed: the UX audit's 180 s.)
 */
function readAttempt() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(ATTEMPT_KEY) ?? "null") as { n?: unknown; at?: unknown } | null;
    if (saved && typeof saved.n === "number" && typeof saved.at === "number" && Date.now() - saved.at < ATTEMPT_CARRY_MS) return Math.max(1, saved.n);
  } catch {}
  return 1;
}

const IDLE: TunnelState = { phase: "idle", attempt: 1 };
const store = createStore<TunnelState>(typeof window === "undefined" ? IDLE : { ...IDLE, attempt: readAttempt() });

/** The tunnel's state, for useSyncExternalStore(subscribeTunnel, getTunnelSnapshot, () => SERVER_TUNNEL_STATE). */
export const getTunnelSnapshot = store.get;
export const subscribeTunnel = store.subscribe;
/** The snapshot to render on the server: always idle. */
export const SERVER_TUNNEL_STATE = IDLE;

const patch = (p: Partial<TunnelState>) => store.set({ ...store.get(), ...p });
const since = (t: number) => Math.round(performance.now() - t);

let pending: Promise<MixFetch> | undefined;
let watch: ReturnType<typeof setInterval> | undefined;
let live: MixModule | undefined;

/**
 * Starts the tunnel on the first call and resolves with mix-fetch's `mixFetch` once a probe request has come back
 * through it. Every later call returns the same promise. If anything fails, the promise rejects with a TunnelError
 * and the state says why; only a reload can try again.
 */
export function ensureTunnel(): Promise<MixFetch> {
  if (!pending) {
    pending = connect();
    pending.catch(() => {}); // callers see the rejection; an unawaited warm start shouldn't be "unhandled"
  }
  return pending;
}

async function connect(): Promise<MixFetch> {
  if (typeof window === "undefined") throw new TunnelError("The Nym mixnet tunnel only runs in a browser.");
  const t0 = performance.now();
  patch({ phase: "connecting", startedAt: Date.now(), error: undefined, detail: undefined });
  const fail = (error: string, cause?: unknown): never => {
    const detail = cause === undefined ? undefined : errorText(cause);
    patch({ phase: "failed", error, detail, totalMs: since(t0) });
    rotateClient();
    throw new TunnelError(detail ? `${error} (${detail})` : error);
  };

  let mix: MixModule | undefined;
  try {
    mix = await import("@nymproject/mix-fetch");
  } catch (e) {
    fail("Couldn't load the Nym client. Check your connection and reload.", e);
  }
  if (!mix) throw new TunnelError("unreachable");
  patch({ importMs: since(t0) });

  const tSetup = performance.now();
  try {
    await mix.setupMixTunnel({ ...SETUP_OPTIONS, clientId: clientId(), debug: debugOn() });
  } catch (e) {
    fail("Couldn't connect to the Nym mixnet. Reload to try another gateway.", e);
  }
  let tunnel: Awaited<ReturnType<MixModule["getTunnelState"]>> | undefined;
  try {
    tunnel = await mix.getTunnelState();
  } catch (e) {
    fail("The Nym client stopped while connecting. Reload to try again.", e);
  }
  if (tunnel?.state !== "ready") fail(`The Nym tunnel is ${tunnel?.state ?? "unknown"} after setup. Reload to try again.`, describe(tunnel));
  patch({ phase: "probing", setupMs: since(tSetup) });

  // "Ready" doesn't mean the exit forwards anything: send one real request before trusting it.
  const tProbe = performance.now();
  const url = new URL(IP_ECHO_URL);
  let exitIp: string | undefined;
  try {
    const res = await mix.mixFetch(IP_ECHO_URL, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { ip?: unknown };
    exitIp = typeof body.ip === "string" ? body.ip : undefined;
    recordRoute({ host: url.host, path: url.pathname, method: "GET", kind: "ipecho", via: "mixnet", ms: since(tProbe), ok: true, status: res.status, tag: "probe" });
  } catch (e) {
    recordRoute({ host: url.host, path: url.pathname, method: "GET", kind: "ipecho", via: "mixnet", ms: since(tProbe), ok: false, error: errorText(e), tag: "probe" });
    fail("The mixnet exit isn't forwarding traffic. Reload to connect through another one.", e);
  }

  // A working tunnel starts the count again, here as in sessionStorage, so a later drop gets its full retries.
  patch({ phase: "ready", attempt: 1, probeMs: since(tProbe), totalMs: since(t0), exitIp, connected: true });
  try {
    sessionStorage.removeItem(ATTEMPT_KEY);
  } catch {}
  live = mix;
  lastAnswerAt = Date.now();
  watchTunnel(mix);
  return mix.mixFetch;
}

/** Notices a tunnel that dies after it was ready, so the panel doesn't keep saying "connected". */
function watchTunnel(mix: MixModule) {
  if (watch) return;
  watch = setInterval(async () => {
    let state: string;
    let detail: string | undefined;
    try {
      const s = await mix.getTunnelState();
      state = s.state;
      detail = describe(s);
    } catch (e) {
      state = "failed";
      detail = errorText(e);
    }
    if (state === "ready" || store.get().phase !== "ready") return;
    stopWatch();
    stalled = false; // the client itself says it is down: a late answer doesn't bring it back
    patch({ phase: "failed", error: "The mixnet connection dropped. Reload to reconnect.", detail });
    rotateClient();
  }, WATCH_EVERY_MS);
}

function stopWatch() {
  if (watch) clearInterval(watch);
  watch = undefined;
}

// ---- Noticing a tunnel that stops answering ----------------------------------------------------------------------
// Nym's client can keep reporting "ready" while its gateway or exit has stopped forwarding anything: every request
// then just waits for its timeout. routedFetch reports how each mixnet request ended; after a few slow failures with
// nothing answered for a while, two quick check requests go out, and if neither comes back the tunnel is marked
// failed (the app then offers to reconnect, and requests fail at once instead of waiting). A very slow tunnel can
// look the same (everything queued behind a long upload), so if a request still in flight answers after that, the
// tunnel counts as ready again.

let lastAnswerAt = 0;
let slowFails = 0;
let checking = false;
/** The tunnel was marked failed by the check below (not by the Nym client), so a late answer undoes it. */
let stalled = false;

/** Called by routedFetch after each mixnet request: `answered` if any HTTP response came back (whatever its status). */
export function noteMixnetResult(answered: boolean, ms: number) {
  if (answered) {
    lastAnswerAt = Date.now();
    slowFails = 0;
    if (stalled && live && store.get().phase === "failed") {
      stalled = false;
      patch({ phase: "ready", error: undefined, detail: undefined });
      watchTunnel(live);
    }
    return;
  }
  if (ms < SLOW_FAIL_MS) return;
  slowFails++;
  if (slowFails >= STALL_FAILS && Date.now() - lastAnswerAt >= STALL_QUIET_MS) void checkStalled();
}

/** The tunnel is ready but nothing is coming back: send two cheap requests; if neither answers, mark it failed. */
async function checkStalled() {
  const mix = live;
  if (checking || !mix || store.get().phase !== "ready") return;
  checking = true;
  const startedAt = Date.now();
  const t0 = performance.now();
  const probe = async ({ url, init }: WarmTarget) => {
    const u = new URL(url);
    const base = { host: u.host, path: u.pathname, method: (init?.method ?? "GET").toUpperCase(), kind: classify(u, false), rpc: rpcMethod(init?.body), tag: "probe" as const };
    try {
      const headers = new Headers(init?.headers);
      if (!headers.has("accept")) headers.set("accept", "application/json");
      const res = await mix.mixFetch(url, { ...init, headers, signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
      recordRoute({ ...base, via: "mixnet", ms: since(t0), ok: true, status: res.status });
    } catch (e) {
      recordRoute({ ...base, via: "mixnet", ms: since(t0), ok: false, error: errorText(e) });
      throw e;
    }
  };
  try {
    await Promise.any([probe({ url: IP_ECHO_URL }), probe(WARM_TARGETS[0]!)]);
    lastAnswerAt = Date.now();
    slowFails = 0;
  } catch (e) {
    // Any other request answering meanwhile shows the tunnel still works, just slowly.
    if (lastAnswerAt >= startedAt) slowFails = 0;
    else if (store.get().phase === "ready") {
      stopWatch();
      stalled = true;
      const first = e instanceof AggregateError ? e.errors[0] : e;
      patch({ phase: "failed", error: "The mixnet connection stopped answering. Reconnect to get a new route.", detail: errorText(first) });
      rotateClient();
    }
  } finally {
    checking = false;
  }
}

const describe = (s: unknown) => (s && typeof s === "object" ? JSON.stringify(s) : undefined);

function debugOn() {
  try {
    return localStorage.getItem("snap-nym-debug") === "1";
  } catch {
    return false;
  }
}

/** Reloads the page to set up a new tunnel (mix-fetch can't set one up twice on a page), counting the attempt. */
export function reloadToReconnect() {
  try {
    sessionStorage.setItem(ATTEMPT_KEY, JSON.stringify({ n: store.get().attempt + 1, at: Date.now() }));
  } catch {}
  patch({ reloading: true });
  location.reload();
}

const AUTO_KEY = "snap-nym-auto";
/** Automatic reconnects allowed within AUTO_WINDOW_MS. A working tunnel resets `attempt`, so on its own that counter
 * wouldn't stop a loop of tunnels that connect, stall, reload and connect again. */
const AUTO_MAX = 3;
const AUTO_WINDOW_MS = 15 * 60_000;

function recentAutoReconnects(): number[] {
  try {
    const list: unknown = JSON.parse(sessionStorage.getItem(AUTO_KEY) ?? "[]");
    return Array.isArray(list) ? list.filter((t): t is number => typeof t === "number" && Date.now() - t < AUTO_WINDOW_MS) : [];
  } catch {
    return [];
  }
}

/** Whether the app may reload by itself to reconnect: fewer than `maxAttempts` page loads in a row, and not too often. */
export function canAutoReconnect(maxAttempts = 3): boolean {
  return store.get().attempt < maxAttempts && recentAutoReconnects().length < AUTO_MAX;
}

/** reloadToReconnect, counted against canAutoReconnect's limit. */
export function autoReconnect() {
  try {
    sessionStorage.setItem(AUTO_KEY, JSON.stringify([...recentAutoReconnects(), Date.now()]));
  } catch {}
  reloadToReconnect();
}

/**
 * For an automatic retry: if the tunnel failed and fewer than `maxAttempts` page loads have tried, reload and
 * return true. In the spike every session had a working tunnel within two tries.
 */
export function reconnectIfFailed(maxAttempts = 3): boolean {
  const s = store.get();
  if (s.phase !== "failed") return false;
  if (canAutoReconnect(maxAttempts)) {
    autoReconnect();
    return true;
  }
  if (quickRetry(s)) return true;
  return false;
}

const QUICK_KEY = "snap-nym-quick-retry";
/** A first connection that fails this fast never really tried a gateway (see quickRetry). */
const QUICK_FAIL_MS = 8_000;
/** At most one such extra reload in this time. */
const QUICK_WINDOW_MS = 5 * 60_000;

/**
 * A first connection that fails within seconds of the page loading, before any gateway could answer, is usually the
 * page reloading too soon after the last one (the gateway may still hold the old session of this client identity;
 * the failure has already switched to a new one). That is worth one more reload even when the automatic reconnects
 * are used up, at most once in QUICK_WINDOW_MS, so it can't loop.
 */
function quickRetry(s: TunnelState): boolean {
  if (s.connected || s.totalMs === undefined || s.totalMs > QUICK_FAIL_MS) return false;
  try {
    const last = Number(sessionStorage.getItem(QUICK_KEY)) || 0;
    if (Date.now() - last < QUICK_WINDOW_MS) return false;
    sessionStorage.setItem(QUICK_KEY, String(Date.now()));
  } catch {
    return false;
  }
  reloadToReconnect();
  return true;
}

export interface WarmTarget {
  url: string;
  init?: RequestInit;
}

const rpcPing = (url: string): WarmTarget => ({
  url,
  init: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) },
});

/** The hosts the wallet uses right after unlocking. The first request to a host through the mixnet takes seconds. */
export const WARM_TARGETS: WarmTarget[] = [
  rpcPing("https://bsc-testnet-rpc.publicnode.com"),
  rpcPing("https://ethereum-sepolia-rpc.publicnode.com"),
  { url: "https://relayer.testnet.zama.org/v2/keyurl" },
];

export interface WarmResult {
  host: string;
  ok: boolean;
  ms: number;
  error?: string;
}

/**
 * Once the tunnel is ready, sends one cheap request to each host in parallel so the exit has already resolved it
 * and opened a connection before the wallet needs it. Any HTTP answer counts. Never throws.
 */
export async function warmHosts(targets: Array<string | WarmTarget> = WARM_TARGETS): Promise<WarmResult[]> {
  let mixFetch: MixFetch;
  try {
    mixFetch = await ensureTunnel();
  } catch (e) {
    return targets.map((t) => ({ host: hostOf(t), ok: false, ms: 0, error: errorText(e) }));
  }
  return Promise.all(
    targets.map(async (t): Promise<WarmResult> => {
      const { url, init } = typeof t === "string" ? { url: t, init: undefined } : t;
      const u = new URL(url);
      const method = (init?.method ?? "GET").toUpperCase();
      const base = { host: u.host, path: u.pathname, method, kind: classify(u, false), rpc: rpcMethod(init?.body), tag: "warm-up" as const };
      const t0 = performance.now();
      if (u.protocol !== "https:") {
        recordRoute({ ...base, via: "blocked", ms: 0, ok: false, error: "not https" });
        return { host: u.host, ok: false, ms: 0, error: "not https" };
      }
      try {
        const headers = new Headers(init?.headers);
        if (!headers.has("accept")) headers.set("accept", "application/json");
        const res = await mixFetch(url, { ...init, headers, signal: AbortSignal.timeout(60_000) });
        await res.arrayBuffer();
        noteMixnetResult(true, since(t0));
        recordRoute({ ...base, via: "mixnet", ms: since(t0), ok: true, status: res.status });
        return { host: u.host, ok: true, ms: since(t0) };
      } catch (e) {
        recordRoute({ ...base, via: "mixnet", ms: since(t0), ok: false, error: errorText(e) });
        return { host: u.host, ok: false, ms: since(t0), error: errorText(e) };
      }
    }),
  );
}

const hostOf = (t: string | WarmTarget) => {
  try {
    return new URL(typeof t === "string" ? t : t.url).host;
  } catch {
    return String(t);
  }
};
