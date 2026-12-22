// The wallet's fetch. data:, blob: and this app's own origin use the browser's fetch; every other request goes
// through the Nym mixnet and must be https. There is no fallback to the clearnet: if the tunnel is down the request
// fails. The one exception is fast mode, which the user turns on: then only Zama's encryption proof upload for the
// main account goes direct (see FAST_MODE_PATH, fastModeDirect), and only if the page's Content Security Policy
// allows the relayer.
import { classify, FAST_MODE_HOST, FAST_MODE_PATH, loggedPath, rpcMethod, withoutPath } from "./hosts";
import { errorText, recordRoute, type RouteEntry, type RouteTag } from "./routeLog";
import { ensureTunnel, getTunnelSnapshot, noteMixnetResult, noteMixnetSend, TunnelError, unlessTunnelFails, whenConnected } from "./tunnel";

/** Mixnet requests without their own signal give up after this long (the tunnel's own request still finishes). */
export const DEFAULT_TIMEOUT_MS = 120_000;

let native: typeof fetch | undefined;
/** The browser's own fetch, saved before installGlobalFetch replaced it. Only for local requests and the self-test. */
export function nativeFetch(): typeof fetch {
  return native ?? globalThis.fetch.bind(globalThis);
}

// ---- Same-origin mirrors (e.g. Zama's key bucket, too big for the mixnet) -------------------------------------

const mirrors = new Map<string, { prefix: string; paths?: ReadonlySet<string> }>();
/** Serve GET requests for `host` from this origin under `localPrefix` instead, e.g. mirrorHost(ZAMA_KEY_HOST, "/zama-keys"). */
/** Serve GETs for `host` from `localPrefix` on this origin; with `paths`, only those paths (the rest are routed). */
export function mirrorHost(host: string, localPrefix: string, paths?: Iterable<string>) {
  mirrors.set(host.toLowerCase(), { prefix: localPrefix.replace(/\/$/, ""), paths: paths ? new Set(paths) : undefined });
}

// ---- Fast mode ---------------------------------------------------------------------------------------------------

const FAST_KEY = "snap-fast-mode";
const FAST_EVENT = "snap-fast-mode";

/** Off unless the user turned it on on this device. */
export function isFastMode(): boolean {
  try {
    return localStorage.getItem(FAST_KEY) === "1";
  } catch {
    return false;
  }
}
export function setFastMode(on: boolean) {
  try {
    if (on) localStorage.setItem(FAST_KEY, "1");
    else localStorage.removeItem(FAST_KEY);
  } catch {}
  window.dispatchEvent(new Event(FAST_EVENT));
}
export function subscribeFastMode(update: () => void) {
  window.addEventListener("storage", update);
  window.addEventListener(FAST_EVENT, update);
  return () => {
    window.removeEventListener("storage", update);
    window.removeEventListener(FAST_EVENT, update);
  };
}
const isFastModeRequest = (url: URL) => url.host === FAST_MODE_HOST && url.pathname.startsWith(FAST_MODE_PATH);

/**
 * The main account's address (the app sets it once the core exists). Fast mode sends only that account's proofs
 * direct: a proof names the address it is for, so a sub-wallet's or one-time address's proof sent with the user's IP
 * address would let the relayer link it to the main account. Until it is set, every proof goes through the mixnet.
 */
let fastModeAccount: () => string | undefined = () => undefined;
export function setFastModeAccount(get: () => string | undefined) {
  fastModeAccount = get;
}
/** Proof jobs whose upload went direct: their polls go direct too. Every other job is polled through the mixnet. */
const directJobs = new Set<string>();

/** A fast-mode request that may go direct: the main account's proof upload, or a poll of a job it started. */
function fastModeDirect(url: URL, method: string, init?: RequestInit): boolean {
  if (!isFastModeRequest(url) || !isFastMode()) return false;
  if (method === "GET") return directJobs.has(url.pathname.slice(FAST_MODE_PATH.length + 1));
  const main = fastModeAccount()?.toLowerCase();
  if (method !== "POST" || url.pathname !== FAST_MODE_PATH || !main || typeof init?.body !== "string") return false;
  try {
    const user = (JSON.parse(init.body) as { userAddress?: unknown }).userAddress;
    return typeof user === "string" && user.toLowerCase() === main;
  } catch {
    return false;
  }
}

// ---- The routed fetch ----------------------------------------------------------------------------------------------

/** Refused before anything was sent: not https, or a direct request the leak guard caught. */
export class RouteRefusedError extends TypeError {
  override name = "RouteRefusedError";
}

const pageOrigin = () => (typeof location === "undefined" ? undefined : location.origin);
const isLocal = (url: URL) => url.protocol === "data:" || url.protocol === "blob:" || url.origin === pageOrigin();
const since = (t: number) => Math.round(performance.now() - t);

function urlOf(input: RequestInfo | URL): URL | undefined {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  try {
    return new URL(raw, typeof location === "undefined" ? undefined : location.href);
  } catch {
    return undefined;
  }
}

/** The caller's signal, else the default timeout (a Request always carries a signal, so combine it with the timeout). */
function signalFor(input: RequestInfo | URL, init?: RequestInit): AbortSignal {
  if (init?.signal) return init.signal;
  const timeout = AbortSignal.timeout(DEFAULT_TIMEOUT_MS);
  if (init?.signal === undefined && input instanceof Request && typeof AbortSignal.any === "function") return AbortSignal.any([input.signal, timeout]);
  return timeout;
}

/** Rejects as soon as `signal` aborts, so a caller isn't kept waiting on a tunnel that is still connecting. */
function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

async function send(input: RequestInfo | URL, init: RequestInit | undefined, tag?: RouteTag): Promise<Response> {
  const url = urlOf(input);
  if (!url) return nativeFetch()(input, init); // not a URL at all: let the browser throw its usual TypeError
  const local = isLocal(url);
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  const kind = classify(url, local);
  const base: Omit<RouteEntry, "id" | "at" | "via" | "ms" | "ok"> = {
    host: url.protocol === "data:" || url.protocol === "blob:" ? url.protocol : url.host,
    // A blockchain RPC's path may hold the user's API key (their own RPC): never kept in the log (hosts.ts).
    path: url.protocol === "data:" ? "" : loggedPath(url, kind),
    method,
    kind,
    rpc: rpcMethod(init?.body),
    tag,
  };
  const failure = (e: unknown) => withoutPath(errorText(e), url, kind);
  const t0 = performance.now();
  const run = async (via: RouteEntry["via"], go: () => Promise<Response>) => {
    try {
      const res = await go();
      recordRoute({ ...base, via, ms: since(t0), ok: res.ok, status: res.status });
      return res;
    } catch (e) {
      recordRoute({ ...base, via, ms: since(t0), ok: false, error: failure(e) });
      throw e;
    }
  };

  if (local) return run("local", () => nativeFetch()(input, init));

  const mirror = mirrors.get(url.host.toLowerCase());
  if (mirror !== undefined && method === "GET" && (!mirror.paths || mirror.paths.has(url.pathname))) {
    const target = `${mirror.prefix}${url.pathname}${url.search}`;
    return run("local", () => nativeFetch()(input instanceof Request ? new Request(target, input) : target, init));
  }

  if (url.protocol !== "https:") {
    const error = new RouteRefusedError(`Refused a ${url.protocol} request to ${url.host}: only https can go through the mixnet.`);
    recordRoute({ ...base, via: "blocked", ms: 0, ok: false, error: error.message });
    throw error;
  }

  if (fastModeDirect(url, method, init)) {
    try {
      const res = await nativeFetch()(input, init);
      recordRoute({ ...base, via: "direct", ms: since(t0), ok: res.ok, status: res.status });
      if (method === "POST") {
        // Read before the SDK sees the answer, so its first poll already knows the job went direct.
        const job = (await res.clone().json().catch(() => undefined)) as { result?: { jobId?: unknown } } | undefined;
        if (typeof job?.result?.jobId === "string") directJobs.add(job.result.jobId);
      }
      return res;
    } catch (e) {
      // Blocked by the page's CSP (or offline). Going through the mixnet instead is still private, so do that.
      if (!(e instanceof TypeError)) throw e;
      recordRoute({ ...base, via: "blocked", ms: since(t0), ok: false, error: `Fast mode: ${failure(e)}; sent through the mixnet instead` });
    }
  }

  // A tunnel known to be down: fail at once rather than make every request wait for its timeout.
  const tunnel = getTunnelSnapshot();
  if (tunnel.phase === "failed") {
    const error = new TunnelError(tunnel.error ?? "The mixnet connection is down. Reconnect to try again.");
    recordRoute({ ...base, via: "mixnet", ms: 0, ok: false, error: error.message });
    throw error;
  }

  const signal = signalFor(input, init);
  return run("mixnet", async () => {
    // A read is sent as soon as the tunnel connects, not after a check request: the first answer to it is what proves
    // the exit forwards (nym/tunnel.ts), so the wallet's first read is the first thing through the tunnel. A write
    // waits until an answer has proved the exit (it is never sent through one that may forward nothing).
    const write = changesState(method, base.rpc);
    const mixFetch = await abortable(write ? ensureTunnel() : whenConnected(), signal);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    // mix-fetch would otherwise send a browser's HTML Accept header, and some APIs answer that with a web page.
    if (!headers.has("accept")) headers.set("accept", "application/json");
    const t = performance.now();
    if (write) writesInFlight++;
    try {
      noteMixnetSend();
      // A read sent as the tunnel connected fails with it if no answer ever comes through. A write waits for its own
      // answer or timeout: it may have gone through, and failing it early could make the user send it twice.
      const sent = mixFetch(input, { ...init, headers, signal });
      const res = await (write ? sent : unlessTunnelFails(sent));
      noteMixnetResult(true, since(t), url.host);
      return res;
    } catch (e) {
      noteMixnetResult(false, since(t), url.host);
      throw e;
    } finally {
      if (write) writesInFlight--;
    }
  });
}

/** Anything but a GET or a JSON-RPC read: a transaction, a proof upload, a relay or faucet call. */
const changesState = (method: string, rpc: string | undefined) => method !== "GET" && (rpc === undefined || /eth_send/.test(rpc));
let writesInFlight = 0;
/** Mixnet requests that may change something (see changesState) still waiting for their answer. */
export const mixnetWritesInFlight = () => writesInFlight;

/** A drop-in fetch: pass it as the wallet core's `config.fetch` and viem's `fetchFn`. */
export function routedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return send(input, init);
}

/** routedFetch with its log entries tagged (the self-test's own requests). */
export const taggedFetch =
  (tag: RouteTag): typeof fetch =>
  (input, init) =>
    send(input, init, tag);

// ---- Installing it for the whole page ----------------------------------------------------------------------------

let installed = false;

/**
 * Replaces window.fetch with routedFetch, for code that calls the global fetch (the Zama SDK does). Keeps the
 * browser's fetch for local requests, and installs the leak guard. Safe to call more than once; does nothing on
 * the server.
 */
export function installGlobalFetch() {
  if (installed || typeof window === "undefined") return;
  installed = true;
  native = window.fetch.bind(window);
  window.fetch = routedFetch as typeof window.fetch;
  installLeakGuard();
}

let guarded = false;

/**
 * Blocks the direct request paths that don't go through fetch: XMLHttpRequest and navigator.sendBeacon to any
 * other origin are refused here and logged as blocked. (The CSP blocks them too; this says so in the route log.)
 */
export function installLeakGuard() {
  if (guarded || typeof window === "undefined") return;
  guarded = true;

  const open = XMLHttpRequest.prototype.open as (this: XMLHttpRequest, ...args: unknown[]) => void;
  XMLHttpRequest.prototype.open = function guardedOpen(this: XMLHttpRequest, ...args: unknown[]) {
    const url = urlOf(String(args[1]));
    if (url && !isLocal(url)) {
      const message = `Blocked a direct XMLHttpRequest to ${url.host}: requests leave only through the mixnet.`;
      const kind = classify(url, false);
      recordRoute({ host: url.host, path: loggedPath(url, kind), method: String(args[0]).toUpperCase(), kind, via: "blocked", ms: 0, ok: false, error: message });
      throw new DOMException(message, "SecurityError");
    }
    return open.apply(this, args);
  } as typeof XMLHttpRequest.prototype.open;

  if (typeof navigator.sendBeacon === "function") {
    const beacon = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = (target: string | URL, data?: BodyInit | null) => {
      const url = urlOf(target);
      if (url && !isLocal(url)) {
        const kind = classify(url, false);
        recordRoute({ host: url.host, path: loggedPath(url, kind), method: "POST", kind, via: "blocked", ms: 0, ok: false, error: "sendBeacon bypasses the mixnet" });
        return false;
      }
      return beacon(target, data);
    };
  }
}
