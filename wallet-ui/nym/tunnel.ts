// The Nym mixnet tunnel: started once per page, in the browser only (the mix-fetch module is ~6.5 MB gzipped, so it
// is imported on demand). About half of Nym's exits report "ready" but forward nothing, so a tunnel only counts as
// ready after one real request has come back through it. That request is the wallet's own: requests waiting for the
// tunnel (the private balance's read, above all) go out the moment it connects (whenConnected), and the first answer
// to any request makes it ready. The tunnel carries requests roughly one after another (20 sent together come back
// about 1.2 s apart, and each new connection to a host costs several round trips), so nothing else is sent before
// them: only when the wallet asks nothing at connect (e.g. the unlock screen) does the tunnel ask the IP echo and the
// first RPC node itself (WARM_TARGETS). Zama's relayer is opened once the tunnel is ready (the decryption asks it
// right after the balance read), and the IP echo after the first balance (warmLater). The tunnel is a singleton inside
// mix-fetch and cannot be set up again on the same page: reconnecting means reloading the page (reloadToReconnect).
import type { SetupMixTunnelOpts } from "@nymproject/mix-fetch";

import { classify, IP_ECHO_URL, loggedPath, RPC_URL, rpcMethod, withoutPath, ZAMA_RELAYER_URL } from "./hosts";
import { networkMode } from "./mode";
import { errorText, recordRoute, type RouteTag } from "./routeLog";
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
  /** From connected to the first answer through the tunnel (to the wallet's own first request, usually). */
  probeMs?: number;
  /** The host whose answer came back first and made the tunnel ready. */
  firstHost?: string;
  /** From the start to ready, all of the above. */
  totalMs?: number;
  /** The IP address the echo service saw: the exit's, not yours. It may arrive after the tunnel is ready. */
  exitIp?: string;
  /**
   * The echo service's request: still waiting for it, or it got no answer (exitIp then stays unknown). Not asked yet
   * (undefined, no exitIp) while the wallet's first reads use the tunnel: it is asked after the first balance.
   */
  echo?: "waiting" | "failed";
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
/** How long the first answer through a new tunnel may take, counted from the requests sent once it connects. */
const PROBE_TIMEOUT_MS = 45_000;
/**
 * After connecting, how long the wallet has to send its first request before the tunnel asks the echo itself. The
 * wallet's reads wait for the connection and leave within a few milliseconds of it (viem's 25 ms batch window).
 */
const PROBE_GRACE_MS = 250;
/** Nothing answered this long after connecting: ask the echo too (another host, in case the wallet's one is slow). */
const PROBE_BACKUP_MS = 15_000;
/** How long each warm-up request may take (the request inside the tunnel runs on after that, and still opens its connection). */
const WARM_TIMEOUT_MS = 60_000;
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
/** Resolves once the tunnel has connected, before anything has come back through it (whenConnected). */
let connected: Promise<MixFetch> | undefined;
let settleConnected: { resolve: (mixFetch: MixFetch) => void; reject: (error: unknown) => void } | undefined;
let watch: ReturnType<typeof setInterval> | undefined;
let live: MixModule | undefined;

/**
 * Starts the tunnel on the first call and resolves with mix-fetch's `mixFetch` once a request has come back through
 * it. Every later call returns the same promise. If anything fails, the promise rejects with a TunnelError and the
 * state says why; only a reload can try again.
 */
export function ensureTunnel(): Promise<MixFetch> {
  start();
  return pending!;
}

/**
 * Starts the tunnel on the first call and resolves with `mixFetch` as soon as it has connected, before anything has
 * come back through it: for the wallet's own requests, which then go out first, and whose first answer makes the
 * tunnel ready. Rejects with a TunnelError if it can't connect, or if nothing answers through it in time.
 */
export function whenConnected(): Promise<MixFetch> {
  start();
  return connected!;
}

/**
 * `work` (a request sent through the tunnel), failing with the tunnel's TunnelError if the tunnel gives up before
 * proving it works (no answer through it in time): a request sent as it connected then fails with it, rather than
 * waiting for its own timeout. Once the tunnel is ready, `work` as it is.
 */
export function unlessTunnelFails<T>(work: Promise<T>): Promise<T> {
  if (!pending || store.get().phase === "ready") return work;
  return Promise.race([work, pending.then(() => new Promise<never>(() => {}))]);
}

function start() {
  if (pending) return;
  connected = new Promise<MixFetch>((resolve, reject) => (settleConnected = { resolve, reject }));
  // Callers see the rejections; an unawaited warm start shouldn't be "unhandled".
  connected.catch(() => {});
  pending = connect();
  pending.catch(() => {});
  for (const task of onStart.splice(0)) task();
}

/** While the tunnel waits for its first answer: what each mixnet request's outcome tells it (noteMixnetResult). */
let probing: { answered: (host: string) => void; failed: () => void } | undefined;
/** Mixnet requests the wallet sent since the tunnel connected (noteMixnetSend). */
let sentSinceConnect = 0;

async function connect(): Promise<MixFetch> {
  if (typeof window === "undefined") throw new TunnelError("The Nym mixnet tunnel only runs in a browser.");
  const t0 = performance.now();
  patch({ phase: "connecting", startedAt: Date.now(), error: undefined, detail: undefined });
  const fail = (error: string, cause?: unknown): never => {
    const detail = cause === undefined ? undefined : errorText(cause);
    patch({ phase: "failed", error, detail, totalMs: since(t0) });
    rotateClient();
    const e = new TunnelError(detail ? `${error} (${detail})` : error);
    settleConnected?.reject(e); // no-op once connected: requests already sent fail on their own
    throw e;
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

  // "Ready" doesn't mean the exit forwards anything: an answer must come back through it before it is trusted. The
  // check is the wallet's own first request: the requests waiting for the tunnel go out now (whenConnected), and the
  // first answer to any of them proves the exit forwards. Any HTTP status counts: the request went out through the
  // exit and a server answered. Nothing else goes out before them, as the tunnel carries requests about one at a
  // time. Only if the wallet sends nothing within PROBE_GRACE_MS (the unlock screen), one of its requests fails
  // without an answer, or nothing has answered after PROBE_BACKUP_MS, does the tunnel ask the echo and the first RPC
  // node itself. The wait is bounded by PROBE_TIMEOUT_MS.
  const tProbe = performance.now();
  const mixFetch = mix.mixFetch;
  let firstHost: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let grace: ReturnType<typeof setTimeout> | undefined;
  let backup: ReturnType<typeof setTimeout> | undefined;
  let asked = false;
  let refuse: (e: unknown) => void = () => {};
  const askOurselves = () => {
    if (asked || !probing) return;
    asked = true;
    const answers = [askEcho(mixFetch), ...(extraWarm.length ? extraWarm : WARM_TARGETS).map((t) => warmOnce(mixFetch, t, WARM_TIMEOUT_MS))];
    // Every one failing outright (rather than waiting) means the exit refuses everything: give up now, not at the bound.
    void Promise.any(answers.map((p) => p.then(answered))).catch((e: unknown) => refuse(e instanceof AggregateError ? e.errors[0] : e));
  };
  const first = new Promise<string>((resolve, reject) => {
    refuse = reject;
    probing = { answered: resolve, failed: askOurselves };
    timer = setTimeout(() => reject(new Error(`no answer through the tunnel within ${PROBE_TIMEOUT_MS / 1000} s`)), PROBE_TIMEOUT_MS);
  });
  sentSinceConnect = 0;
  settleConnected?.resolve(mixFetch);
  grace = setTimeout(() => sentSinceConnect === 0 && askOurselves(), PROBE_GRACE_MS);
  backup = setTimeout(askOurselves, PROBE_BACKUP_MS);
  try {
    firstHost = await first;
  } catch (e) {
    fail("The mixnet exit isn't forwarding traffic. Reload to connect through another one.", e);
  } finally {
    probing = undefined;
    clearTimeout(timer);
    clearTimeout(grace);
    clearTimeout(backup);
  }

  // A working tunnel starts the count again, here as in sessionStorage, so a later drop gets its full retries.
  patch({ phase: "ready", attempt: 1, probeMs: since(tProbe), firstHost, totalMs: since(t0), connected: true });
  try {
    sessionStorage.removeItem(ATTEMPT_KEY);
  } catch {}
  live = mix;
  lastAnswerAt = Date.now();
  watchTunnel(mix);
  // Zama's relayer: the decryption asks it right after the balance read. Opened now, while the SDK's chain reads run.
  for (const t of READY_TARGETS) void warmOnce(mixFetch, t, WARM_TIMEOUT_MS);
  return mixFetch;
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

/** Called by routedFetch as it hands a request to the tunnel. */
export function noteMixnetSend() {
  sentSinceConnect++;
}

/**
 * Called by routedFetch after each mixnet request: `answered` if any HTTP response came back (whatever its status),
 * from `host`. While the tunnel waits for its first answer, that answer makes it ready.
 */
export function noteMixnetResult(answered: boolean, ms: number, host = "") {
  if (probing) {
    if (answered) probing.answered(host);
    else probing.failed();
  }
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
  const rpc = WARM_TARGETS[0]!;
  try {
    await Promise.any([sendCheck(mix.mixFetch, IP_ECHO_URL, undefined, "probe", CHECK_TIMEOUT_MS), sendCheck(mix.mixFetch, rpc.url, rpc.init, "probe", CHECK_TIMEOUT_MS)].map((p) => p.then(answered)));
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

/** A check's host if it got an answer; otherwise rejects, for Promise.any. */
const answered = (r: WarmResult) => (r.ok ? r.host : Promise.reject(new Error(`${r.host}: ${r.error ?? "no answer"}`)));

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

/**
 * Whether the network mode lets the page reload by itself to reconnect: only in Maximum, where nothing works without
 * the tunnel. In Balanced the main account works without it, so a reload is the user's choice.
 */
export const autoReconnectAllowed = () => networkMode() === "maximum";

/**
 * Whether the app may reload by itself to reconnect: the mode allows it, fewer than `maxAttempts` page loads in a row,
 * and not too often.
 */
export function canAutoReconnect(maxAttempts = 3): boolean {
  return autoReconnectAllowed() && store.get().attempt < maxAttempts && recentAutoReconnects().length < AUTO_MAX;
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
  if (s.phase !== "failed" || !autoReconnectAllowed()) return false;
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

/**
 * Opened by the tunnel itself only when the wallet asks nothing as it connects (the unlock screen): the public BNB
 * testnet node the core asks first (utils/src/rpc.ts), so the balance read after unlocking finds its connection open.
 * The first request to a host through the mixnet takes seconds (a DNS lookup over DoH, then TCP and TLS, all through
 * the mixnet); after it, smolmix keeps the connection open for the next request. A warm-up sent beside the wallet's own
 * request to the same host would only open a second connection, so none is sent then. Also the stall check's request.
 * No request names an address.
 */
export const WARM_TARGETS: WarmTarget[] = [rpcPing(RPC_URL)];

/**
 * Opened once the tunnel is ready (its first answer): Zama's relayer, which the decryption asks right after the
 * balance handles are read, while the SDK's chain reads (seconds, one after another) leave the tunnel mostly idle.
 */
const READY_TARGETS: WarmTarget[] = [{ url: `${ZAMA_RELAYER_URL}/v2/keyurl` }];

export interface WarmResult {
  host: string;
  /** Any HTTP answer came back, whatever its status. */
  ok: boolean;
  ms: number;
  status?: number;
  error?: string;
}

const extraWarm: WarmTarget[] = [];
/**
 * Open `target` instead of WARM_TARGETS when the wallet asks nothing as the tunnel connects, e.g. the user's own RPC.
 * Call it before the tunnel starts; once it has, this sends the warm-up when it is ready. A path that may carry an
 * API key is masked in the route log (nym/hosts.ts loggedPath).
 */
export function warmOnConnect(target: WarmTarget) {
  if (pending) void warmHosts([target]);
  else extraWarm.push(target);
}

let laterSent = false;
/**
 * What the tunnel holds back while the wallet's first reads use it: the IP echo (the exit's address, for the Network
 * panel), unless it was asked as the tunnel connected. Call once the first balance has been read; sent once the tunnel
 * is ready. It never starts the tunnel itself: in Balanced the tunnel opens when the wallet needs it, and the echo
 * follows then. No other host is warmed: Zama's Sepolia key check is made (and kept for a day) by the encryption setup
 * itself (live/zama.ts), and the SNAP! backend is opened by Home's own reads, so a warm-up would only open a second
 * connection beside theirs. Never throws.
 */
export function warmLater() {
  if (laterSent) return;
  laterSent = true;
  const ask = () =>
    void pending!.then(
      (mixFetch) => void askEcho(mixFetch),
      () => undefined,
    );
  if (pending) ask();
  else onStart.push(ask);
}
/** Run when the tunnel starts (warmLater before it has). */
const onStart: (() => void)[] = [];

/** Each warm-up sent on this page, by method and URL: a host is warmed once, however often it is asked for. */
const warming = new Map<string, Promise<WarmResult>>();

/** One warm-up request (or the one already sent to the same URL). Never throws. */
function warmOnce(mixFetch: MixFetch, t: string | WarmTarget, timeoutMs: number): Promise<WarmResult> {
  const { url, init } = typeof t === "string" ? { url: t, init: undefined } : t;
  const method = (init?.method ?? "GET").toUpperCase();
  const key = `${method} ${url}`;
  let result = warming.get(key);
  if (!result) {
    result = sendCheck(mixFetch, url, init, "warm-up", timeoutMs);
    warming.set(key, result);
  }
  return result;
}

/** A request made by the tunnel's own plumbing, logged with `tag`. Any HTTP answer is `ok`. Never throws. */
async function sendCheck(mixFetch: MixFetch, url: string, init: RequestInit | undefined, tag: RouteTag, timeoutMs: number, read?: (res: Response) => Promise<void>): Promise<WarmResult> {
  let u: URL;
  try {
    u = new URL(url);
  } catch (e) {
    return { host: String(url), ok: false, ms: 0, error: errorText(e) };
  }
  const method = (init?.method ?? "GET").toUpperCase();
  const kind = classify(u, false);
  const base = { host: u.host, path: loggedPath(u, kind), method, kind, rpc: rpcMethod(init?.body), tag };
  if (u.protocol !== "https:") {
    recordRoute({ ...base, via: "blocked", ms: 0, ok: false, error: "not https" });
    return { host: u.host, ok: false, ms: 0, error: "not https" };
  }
  const t0 = performance.now();
  try {
    const headers = new Headers(init?.headers);
    if (!headers.has("accept")) headers.set("accept", "application/json");
    const res = await mixFetch(url, { ...init, headers, signal: AbortSignal.timeout(timeoutMs) });
    await (read ? read(res) : res.arrayBuffer());
    noteMixnetResult(true, since(t0), u.host);
    recordRoute({ ...base, via: "mixnet", ms: since(t0), ok: true, status: res.status });
    return { host: u.host, ok: true, ms: since(t0), status: res.status };
  } catch (e) {
    const error = withoutPath(errorText(e), u, kind);
    recordRoute({ ...base, via: "mixnet", ms: since(t0), ok: false, error });
    return { host: u.host, ok: false, ms: since(t0), error };
  }
}

let echo: Promise<WarmResult> | undefined;
/** The echo service's request (once a page): its answer counts towards ready like any other, and records the exit's IP. */
function askEcho(mixFetch: MixFetch): Promise<WarmResult> {
  if (echo) return echo;
  patch({ echo: "waiting" });
  echo = sendCheck(mixFetch, IP_ECHO_URL, undefined, "probe", WARM_TIMEOUT_MS, async (res) => {
    const body = (await res.json().catch(() => undefined)) as { ip?: unknown } | undefined;
    if (res.ok && typeof body?.ip === "string") patch({ exitIp: body.ip, echo: undefined });
  }).then((r) => {
    if (store.get().echo === "waiting") patch({ echo: "failed" });
    return r;
  });
  return echo;
}

/**
 * Sends one cheap request to each host in parallel, so the exit has already resolved it and opened a connection
 * before the wallet needs it. A host already warmed on this page is not asked again: its result comes back as it
 * finishes. Any HTTP answer counts. Never throws.
 */
export async function warmHosts(targets: Array<string | WarmTarget> = WARM_TARGETS): Promise<WarmResult[]> {
  let mixFetch: MixFetch;
  try {
    mixFetch = await ensureTunnel();
  } catch (e) {
    return targets.map((t) => ({ host: hostOf(t), ok: false, ms: 0, error: errorText(e) }));
  }
  return Promise.all(targets.map((t) => warmOnce(mixFetch, t, WARM_TIMEOUT_MS)));
}

const hostOf = (t: string | WarmTarget) => {
  try {
    return new URL(typeof t === "string" ? t : t.url).host;
  } catch {
    return String(t);
  }
};
