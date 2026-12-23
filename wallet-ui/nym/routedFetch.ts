// The wallet's fetch. data:, blob: and this app's own origin use the browser's fetch. Every other request has a route
// class (utils/src/routing.ts), given by the caller (fetchFor(route), which the core gets as SnapConfig.fetchFor) or,
// for the global fetch (the Zama SDK, stray callers), worked out here fail-closed (globalRoute). The network mode
// (mode.ts) then says direct or Nym: Balanced sends public and main-account requests direct and anything naming one of
// the user's accounts through the Nym mixnet; Maximum sends everything through Nym; Fast nothing. A Nym request never
// falls back to the clearnet: while the tunnel reconnects (in the page, nym/tunnel.ts) requests wait for it, a read cut
// off by a reconnect is sent once more on the new tunnel, a write never twice; once every attempt failed, requests
// fail at once until the user tries again. Every request must be https.
import { noteRelayerJob, relayerRoute, viaFor, type RouteClass } from "@snap/utils/mock";

import { BACKEND_HOST, classify, isZamaRelayer, loggedPath, rpcMethod, SEPOLIA_RPC_URL, withoutPath, ZAMA_KEY_HOST } from "./hosts";
import { directAllowed, networkMode, writesInFlight } from "./mode";
import { errorText, recordRoute, type RouteEntry, type RouteTag } from "./routeLog";
import { createStore } from "./store";
import { getTunnelSnapshot, sendThroughTunnel, subscribeTunnel, TunnelError, TunnelResetError } from "./tunnel";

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

// ---- Route classes for requests that don't say -------------------------------------------------------------------

/**
 * The main account's address (the app sets it once the core exists; undefined while locked). A Zama relayer request
 * for it is route "main"; for any other address, or while it's unknown, "account".
 */
let mainAddress: () => string | undefined = () => undefined;
export function setMainAddress(get: () => string | undefined) {
  mainAddress = get;
}
/** Relayer jobs by id, with the route their POST took: each poll goes the same way. */
const relayerJobs = new Map<string, RouteClass>();

const SEPOLIA_HOST = new URL(SEPOLIA_RPC_URL).host;

/**
 * The route class of a request that came without one (the global fetch: the Zama SDK and anything else). Zama's
 * relayer: from the address its body names (relayerRoute). Zama's key bucket and the Sepolia RPC (its key check):
 * public. Anything else: "account", so it goes through Nym outside Fast (fail-closed).
 */
function globalRoute(url: URL, method: string, init?: RequestInit): RouteClass {
  const host = url.host.toLowerCase();
  if (isZamaRelayer(host)) return relayerRoute({ path: url.pathname, method, body: typeof init?.body === "string" ? init.body : undefined }, mainAddress()?.toLowerCase(), relayerJobs);
  if (host === ZAMA_KEY_HOST || host === SEPOLIA_HOST) return "public";
  return "account";
}

// ---- The quiet window after a main-account action ------------------------------------------------------------------
// An account's reads through Nym never leave in the same few seconds as an action on the main account (which goes
// direct in Balanced): a random 2 to 6 s gap, so the two can't be paired by timing.

const QUIET_MIN_MS = 2_000;
const QUIET_SPREAD_MS = 4_000;
let quietUntil = 0;

/** Starts (or extends) the quiet window for account reads. Called after a main-account write leaves. */
export function noteMainAction() {
  quietUntil = Math.max(quietUntil, Date.now() + QUIET_MIN_MS + Math.random() * QUIET_SPREAD_MS);
}

/** Resolves once the quiet window has passed (at once when there is none). */
async function quiet(signal: AbortSignal) {
  for (let wait = quietUntil - Date.now(); wait > 0; wait = quietUntil - Date.now()) {
    await abortable(new Promise((r) => setTimeout(r, wait)), signal);
  }
}

/**
 * An action on the main account that the quiet window follows: a transaction, an encryption proof (it precedes one),
 * a backend call that does something (a gas top-up, the faucet). Reads, decryptions and the gas account's balance
 * read aren't.
 */
function mainAction(url: URL, method: string, rpc: string | undefined): boolean {
  if (rpc !== undefined) return /eth_send/.test(rpc);
  if (method !== "POST") return false;
  const host = url.host.toLowerCase();
  if (isZamaRelayer(host)) return /\/input-proof/.test(url.pathname);
  if (host === BACKEND_HOST) return url.pathname !== "/gas/account";
  return true;
}

// ---- Account requests that couldn't go out privately --------------------------------------------------------------

const nymNeeded = createStore(false);
/**
 * True once a Nym request failed because every attempt to reach the mixnet failed (NetworkBanner, Balanced: "Couldn't
 * reach the mixnet"), until a tunnel is ready again. A reconnect under way doesn't set it: requests wait for it.
 */
export const getNymNeeded = nymNeeded.get;
export const subscribeNymNeeded = nymNeeded.subscribe;
if (typeof window !== "undefined")
  subscribeTunnel(() => {
    if (getTunnelSnapshot().phase === "ready") nymNeeded.set(false);
  });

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

interface SendOptions {
  /** The request's route class; unset: worked out from the request (globalRoute, fail-closed). */
  route?: RouteClass;
  /** Logged with the entry, and left out of the stats and counts (the tunnel's and self-test's own requests). */
  tag?: RouteTag;
  /** Through Nym whatever the mode (the self-test's mixnet side). */
  forceNym?: boolean;
}

async function send(input: RequestInfo | URL, init: RequestInit | undefined, opts: SendOptions = {}): Promise<Response> {
  const url = urlOf(input);
  if (!url) return nativeFetch()(input, init); // not a URL at all: let the browser throw its usual TypeError
  const local = isLocal(url);
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  const kind = classify(url, local);
  const rpc = rpcMethod(init?.body);
  const route = local ? undefined : (opts.route ?? globalRoute(url, method, init));
  const base: Omit<RouteEntry, "id" | "at" | "via" | "ms" | "ok"> = {
    host: url.protocol === "data:" || url.protocol === "blob:" ? url.protocol : url.host,
    // A blockchain RPC's path may hold the user's API key (their own RPC): never kept in the log (hosts.ts).
    path: url.protocol === "data:" ? "" : loggedPath(url, kind),
    method,
    kind,
    route,
    rpc,
    tag: opts.tag,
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

  if (local || !route) return run("local", () => nativeFetch()(input, init));

  const mirror = mirrors.get(url.host.toLowerCase());
  if (mirror !== undefined && method === "GET" && (!mirror.paths || mirror.paths.has(url.pathname))) {
    const target = `${mirror.prefix}${url.pathname}${url.search}`;
    return run("local", () => nativeFetch()(input instanceof Request ? new Request(target, input) : target, init));
  }

  if (url.protocol !== "https:") {
    const error = new RouteRefusedError(`Refused a ${url.protocol} request to ${url.host}: only https may leave this device.`);
    recordRoute({ ...base, via: "blocked", ms: 0, ok: false, error: error.message });
    throw error;
  }

  const write = changesState(method, rpc);
  const relayerPost = method === "POST" && isZamaRelayer(url.host.toLowerCase());
  /** After a relayer POST: its job's polls go the same way (read before the SDK sees the answer). */
  const noteJob = async (res: Response) => {
    if (relayerPost) noteRelayerJob(relayerJobs, await res.clone().json().catch(() => undefined), route);
  };
  const afterWrite = () => {
    if (write && route === "main" && mainAction(url, method, rpc)) noteMainAction();
  };

  // Direct, when the mode allows it for this route and the page's policy lets it through. A host the policy doesn't
  // list (an RPC URL saved after the page loaded) goes through Nym instead: still private, just slower.
  if (!opts.forceNym && viaFor(networkMode(), route) === "direct" && directAllowed(url.host)) {
    if (write) writesInFlight.direct++;
    try {
      const res = await run("direct", () => nativeFetch()(input, init));
      await noteJob(res);
      return res;
    } finally {
      if (write) writesInFlight.direct--;
      afterWrite();
    }
  }

  // Every attempt to reach the mixnet failed: fail at once (nothing is sent) rather than make every request wait for
  // its timeout. The user's Try again starts a new series of attempts (NetworkBanner). A reconnect under way is not
  // this: requests wait for it below.
  const tunnel = getTunnelSnapshot();
  if (tunnel.phase === "failed") {
    const error = new TunnelError(write ? "Couldn't reach the mixnet, so nothing was sent. Try again." : "Couldn't reach the mixnet. Try again.");
    recordRoute({ ...base, via: "mixnet", ms: 0, ok: false, error: error.message });
    if (!opts.tag) nymNeeded.set(true);
    throw error;
  }

  const signal = signalFor(input, init);
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  // mix-fetch would otherwise send a browser's HTML Accept header, and some APIs answer that with a web page.
  if (!headers.has("accept")) headers.set("accept", "application/json");
  try {
    return await run("mixnet", async () => {
      // An account's read waits out the quiet window after a main-account action.
      if (route === "account" && !write) await quiet(signal);
      // A read is sent as soon as the tunnel connects, not after a check request: the first answer to it is what
      // proves the exit forwards (nym/tunnel.ts). If that connection is replaced under it (its exit stopped
      // forwarding), it is sent once more on the new one. A write waits until an answer has proved the exit, waits for
      // its own answer or timeout, and is never sent twice: it may have gone through.
      const res = await sendThroughTunnel(
        async (mixFetch) => {
          if (write) writesInFlight.mixnet++;
          try {
            // A Request's body can be read once: each send gets its own copy.
            return await mixFetch(input instanceof Request ? input.clone() : input, { ...init, headers, signal });
          } finally {
            if (write) writesInFlight.mixnet--;
          }
        },
        { write, signal, host: url.host },
      );
      await noteJob(res);
      return res;
    }).finally(afterWrite);
  } catch (e) {
    // Only a failure after every attempt (not a reconnect under way, nor a read's own error) asks the user.
    if (!opts.tag && e instanceof TunnelError && !(e instanceof TunnelResetError) && getTunnelSnapshot().phase === "failed") nymNeeded.set(true);
    throw e;
  }
}

/** Anything but a GET or a JSON-RPC read: a transaction, a proof upload, a relay or faucet call. */
const changesState = (method: string, rpc: string | undefined) => method !== "GET" && (rpc === undefined || /eth_send/.test(rpc));
/** Mixnet requests that may change something (see changesState) still waiting for their answer. */
export const mixnetWritesInFlight = () => writesInFlight.mixnet;

const byRoute = new Map<RouteClass, typeof fetch>();
/**
 * The fetch for one route class: pass `fetchFor` as the wallet core's `config.fetchFor`. It decides direct or Nym on
 * every request from the current network mode (mode.ts), so a switch applies at once. Memoized per route.
 */
export function fetchFor(route: RouteClass): typeof fetch {
  let f = byRoute.get(route);
  if (!f) {
    f = (input, init) => send(input, init, { route });
    byRoute.set(route, f);
  }
  return f;
}

/** The account route's fetch, kept for older imports: through Nym outside Fast. */
export function routedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return send(input, init, { route: "account" });
}

/** A fetch that always goes through Nym, with its log entries tagged (the self-test's own requests). */
export const taggedFetch =
  (tag: RouteTag): typeof fetch =>
  (input, init) =>
    send(input, init, { tag, forceNym: true, route: "public" });

// ---- Installing it for the whole page ----------------------------------------------------------------------------

let installed = false;

/**
 * Replaces window.fetch with the routed fetch, for code that calls the global fetch (the Zama SDK does). Such a
 * request has no route class from its caller: it is worked out from the request, fail-closed (globalRoute). Keeps the
 * browser's fetch for local requests, and installs the leak guard. Safe to call more than once; does nothing on the
 * server.
 */
export function installGlobalFetch() {
  if (installed || typeof window === "undefined") return;
  installed = true;
  native = window.fetch.bind(window);
  window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => send(input, init)) as typeof window.fetch;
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
      const message = `Blocked a direct XMLHttpRequest to ${url.host}: requests leave only through the wallet's routed fetch.`;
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
        recordRoute({ host: url.host, path: loggedPath(url, kind), method: "POST", kind, via: "blocked", ms: 0, ok: false, error: "sendBeacon bypasses the routed fetch" });
        return false;
      }
      return beacon(target, data);
    };
  }
}
