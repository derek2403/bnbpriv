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
}

/** Thrown by ensureTunnel (and so by every mixnet request) when there is no working tunnel. Never retried in the clear. */
export class TunnelError extends Error {
  override name = "TunnelError";
}

export const SETUP_OPTIONS: SetupMixTunnelOpts = {
  // A stable id, so the client's keys (kept in IndexedDB by mix-fetch) are reused across visits.
  clientId: "snap-wallet",
  connectTimeoutMs: 60_000,
  iprMaxAttempts: 10,
  // Quad9 (the first default) timed out through every exit tried in the spike; Cloudflare first.
  dohEndpoints: ["https://1.1.1.1/dns-query", "https://8.8.8.8/dns-query", "https://9.9.9.9/dns-query"],
};
const PROBE_TIMEOUT_MS = 45_000;
const WATCH_EVERY_MS = 30_000;
const ATTEMPT_KEY = "snap-nym-attempt";

function readAttempt() {
  try {
    return Math.max(1, Number(sessionStorage.getItem(ATTEMPT_KEY)) || 1);
  } catch {
    return 1;
  }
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
    await mix.setupMixTunnel({ ...SETUP_OPTIONS, debug: debugOn() });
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

  patch({ phase: "ready", probeMs: since(tProbe), totalMs: since(t0), exitIp });
  try {
    sessionStorage.removeItem(ATTEMPT_KEY);
  } catch {}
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
    if (state === "ready") return;
    clearInterval(watch);
    patch({ phase: "failed", error: "The mixnet connection dropped. Reload to reconnect.", detail });
  }, WATCH_EVERY_MS);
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
    sessionStorage.setItem(ATTEMPT_KEY, String(store.get().attempt + 1));
  } catch {}
  location.reload();
}

/**
 * For an automatic retry: if the tunnel failed and fewer than `maxAttempts` page loads have tried, reload and
 * return true. In the spike every session had a working tunnel within two tries.
 */
export function reconnectIfFailed(maxAttempts = 3): boolean {
  const s = store.get();
  if (s.phase !== "failed" || s.attempt >= maxAttempts) return false;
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
