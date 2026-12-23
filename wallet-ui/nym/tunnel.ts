// The Nym mixnet tunnel, in the browser only (the mix-fetch module is ~6.5 MB gzipped, so it is imported on demand).
// About half of Nym's exits report "ready" but forward nothing, so a tunnel only counts as ready after one real request
// has come back through it. That request is the wallet's own: requests waiting for the tunnel (an account's balance,
// above all) go out the moment it connects (whenConnected), and the first answer to any request makes it ready. The
// tunnel carries requests roughly one after another (20 sent together come back about 1.2 s apart, and each new
// connection to a host costs several round trips), so nothing else is sent before them: only when the wallet asks
// nothing at connect (e.g. the unlock screen) does the tunnel ask the IP echo and the first RPC node itself
// (WARM_TARGETS). Zama's relayer is opened once the tunnel is ready, and the IP echo after the first balance
// (warmLater).
//
// Reconnecting happens in the page, never by a reload (nym/reconnect.ts has the rules): when a connection attempt
// fails (no gateway, or an exit that forwards nothing) or a working tunnel stops answering, a new Nym client starts
// with a new identity (so a new gateway and exit), up to 3 attempts with a growing wait, while requests wait for it.
// Reads cut off by the switch are sent once more on the new tunnel; writes never are. After 3 failed attempts the
// state is "failed" and the app offers Try again (reconnectTunnel). mix-fetch keeps one tunnel per page in one Web
// Worker; a new client means a new worker (nym/workerSwap.ts says how). If that isn't possible, Try again reloads.
import type { SetupMixTunnelOpts } from "@nymproject/mix-fetch";

import { classify, IP_ECHO_URL, loggedPath, RPC_URL, rpcMethod, withoutPath, ZAMA_RELAYER_URL } from "./hosts";
import { canSwitchNow, networkMode } from "./mode";
import { createSupervisor, MAX_ATTEMPTS, TunnelError, type AttemptContext, type FetchFn, type SupervisorState } from "./reconnect";
import { errorText, recordRoute, type RouteTag } from "./routeLog";
import { createStore } from "./store";
import { captureWorker, type SwappableWorker } from "./workerSwap";

export { MAX_ATTEMPTS, RECONNECTING_TEXT, TunnelError, TunnelResetError, UNREACHABLE_TEXT } from "./reconnect";

type MixModule = typeof import("@nymproject/mix-fetch");
export type MixFetch = FetchFn;

export type TunnelPhase = "idle" | "connecting" | "probing" | "ready" | "failed";

export interface TunnelState {
  phase: TunnelPhase;
  /** The connection attempt under way, or the last one: 1 to MAX_ATTEMPTS within the current series. */
  attempt: number;
  /**
   * A new route is being set up after a connection attempt failed or a working tunnel stopped answering ("Reconnecting
   * to the mixnet…"). The phase is then "connecting" or "probing"; requests wait for it rather than fail.
   */
  reconnecting?: boolean;
  /** Which connection this is on the page: 1, then 2 after the first reconnect, and so on. */
  generation?: number;
  /** When this connection attempt started (epoch ms). */
  startedAt?: number;
  /** Loading the mix-fetch module. */
  importMs?: number;
  /** setupMixTunnel: picking a gateway and an exit (IPR). */
  setupMs?: number;
  /** From connected to the first answer through the tunnel (to the wallet's own first request, usually). */
  probeMs?: number;
  /** The host whose answer came back first and made the tunnel ready. */
  firstHost?: string;
  /** From the start of this attempt to ready, all of the above. */
  totalMs?: number;
  /** The IP address the echo service saw: the exit's, not yours. It may arrive after the tunnel is ready. */
  exitIp?: string;
  /**
   * The echo service's request: still waiting for it, or it got no answer (exitIp then stays unknown). Not asked yet
   * (undefined, no exitIp) while the wallet's first reads use the tunnel: it is asked after the first balance.
   */
  echo?: "waiting" | "failed";
  /** Why it failed, in a sentence for the user ("Couldn't reach the mixnet."). Only once every attempt failed. */
  error?: string;
  /** The underlying error, for the routing report (and the last attempt's, while reconnecting). */
  detail?: string;
  /** This page had a working tunnel at some point: a failure now is a dropped connection, not a failed first one. */
  connected?: boolean;
  /** The page is about to reload to reconnect (only where a new client can't be started in the page). */
  reloading?: boolean;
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
// reconnects to the same gateway. When a connection fails or stalls, the next one must start with a new identity, or
// it goes back to the gateway that just failed. A fresh identity also means no long-lived client sits at one gateway.
// The id lives in localStorage so the next page load starts from it too.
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
/** A polite disconnect of the old client before its worker ends: at most this long. */
const DISCONNECT_WAIT_MS = 1_000;
/** A new worker (decoding the ~10 MB wasm) must load within this long. */
const WORKER_LOAD_MS = 60_000;

const IDLE: TunnelState = { phase: "idle", attempt: 1 };
const store = createStore<TunnelState>(IDLE);

/** The tunnel's state, for useSyncExternalStore(subscribeTunnel, getTunnelSnapshot, () => SERVER_TUNNEL_STATE). */
export const getTunnelSnapshot = store.get;
export const subscribeTunnel = store.subscribe;
/** The snapshot to render on the server: always idle. */
export const SERVER_TUNNEL_STATE = IDLE;

const patch = (p: Partial<TunnelState>) => store.set({ ...store.get(), ...p });
const since = (t: number) => Math.round(performance.now() - t);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The mix-fetch module once loaded, and the worker stand-in that lets a new client start in this page. */
let mix: MixModule | undefined;
let swap: SwappableWorker | undefined;
/** The worker was looked for (on the first setup): if `swap` is still unset, a new client needs a reload. */
let captureTried = false;
/** The generation whose connection is current (handed out by the supervisor once it connects). */
let liveGeneration = 0;
let watch: ReturnType<typeof setInterval> | undefined;

const supervisor = createSupervisor({
  open: openOnce,
  restart,
  // Before the first setup there is nothing to tear down: trying again is just another try. After it, only a captured
  // worker whose first load worked can be replaced (else the library keeps its failed handle: only a reload helps).
  canRestart: () => !captureTried || !!swap?.loaded,
  maxAttempts: MAX_ATTEMPTS,
  shouldContinue: () => networkMode() !== "fast",
  onChange,
});

/** The supervisor's state, as the tunnel state the UI reads. */
function onChange(s: SupervisorState) {
  if (s.status === "failed") {
    stopWatch();
    patch({ phase: "failed", reconnecting: false, attempt: Math.max(1, s.attempt), error: s.error, detail: s.cause === undefined ? store.get().detail : errorText(s.cause) });
    return;
  }
  if (s.status === "connecting" || s.status === "reconnecting") {
    const now = store.get();
    // Between attempts (and while a lost connection lets its writes finish), the state reads "connecting".
    const restartClock = now.phase === "ready" || now.phase === "failed" || now.phase === "idle";
    patch({
      reconnecting: s.reconnecting,
      attempt: Math.max(1, s.attempt),
      ...(restartClock ? { phase: "connecting" as const, startedAt: Date.now(), error: undefined } : {}),
      ...(s.status === "reconnecting" && s.cause !== undefined && s.attempt === 0 ? { detail: errorText(s.cause) } : {}),
    });
  }
}

let started = false;
/** Run when the tunnel starts (warmLater before it has). */
const onStart: (() => void)[] = [];
function begin() {
  if (started) return;
  started = true;
  supervisor.start();
  for (const task of onStart.splice(0)) task();
}

/** A failure for callers: the supervisor's TunnelError as it is, anything else wrapped in one. */
const asTunnelError = (e: unknown) => (e instanceof TunnelError ? e : new TunnelError(errorText(e)));

/**
 * Starts the tunnel on the first call and resolves with a fetch through it once a request has come back through it
 * (after reconnecting, if that is under way). Rejects with a TunnelError once every attempt has failed.
 */
export function ensureTunnel(): Promise<MixFetch> {
  begin();
  return supervisor.ready().catch((e: unknown) => Promise.reject(asTunnelError(e)));
}

/**
 * Starts the tunnel on the first call and resolves with a fetch through it as soon as it has connected, before
 * anything has come back through it: for the wallet's own requests, which then go out first, and whose first answer
 * makes the tunnel ready. Rejects with a TunnelError once every attempt has failed.
 */
export function whenConnected(): Promise<MixFetch> {
  begin();
  return supervisor.connected().catch((e: unknown) => Promise.reject(asTunnelError(e)));
}

/**
 * One request through the tunnel (routedFetch): `run(mixFetch)` sends it. A read goes out as soon as a connection is
 * up, and if that connection is replaced under it (its exit stopped forwarding) it is sent once more on the new one.
 * A write waits for a connection whose exit has answered and is never sent twice: if its connection is replaced while
 * it is in flight, it fails with a TunnelResetError saying it may have gone through.
 */
export function sendThroughTunnel(run: (mixFetch: MixFetch) => Promise<Response>, opts: { write: boolean; signal?: AbortSignal | null; host: string }): Promise<Response> {
  begin();
  return supervisor.send(
    async (mixFetch, generation) => {
      const t = performance.now();
      noteMixnetSend(generation);
      try {
        const res = await run(mixFetch);
        noteMixnetResult(true, since(t), opts.host, generation);
        return res;
      } catch (e) {
        noteMixnetResult(false, since(t), opts.host, generation);
        throw e;
      }
    },
    { write: opts.write, signal: opts.signal },
  );
}

/** Resolves once the tunnel is ready or has given up (never rejects): for reads that wait out a reconnect. */
export function whenTunnelSettled(): Promise<void> {
  const s = store.get();
  if (s.phase === "ready" || s.phase === "failed" || s.phase === "idle") return Promise.resolve();
  return new Promise<void>((resolve) => {
    const stop = store.subscribe(() => {
      const p = store.get().phase;
      if (p !== "ready" && p !== "failed") return;
      stop();
      resolve();
    });
  });
}

/** Whether a new route is being set up right now (requests wait for it). */
export const tunnelReconnecting = () => !!store.get().reconnecting && store.get().phase !== "failed";

/** While the tunnel waits for its first answer: what each mixnet request's outcome tells it (noteMixnetResult). */
let probing: { generation: number; answered: (host: string) => void; failed: () => void } | undefined;
/** Mixnet requests the wallet sent since the tunnel connected (noteMixnetSend). */
let sentSinceConnect = 0;

/** One connection attempt (nym/reconnect.ts calls it; it decides whether to try again). */
async function openOnce(ctx: AttemptContext): Promise<void> {
  if (typeof window === "undefined") throw new TunnelError("The Nym mixnet tunnel only runs in a browser.");
  const t0 = performance.now();
  patch({ phase: "connecting", attempt: ctx.n, startedAt: Date.now(), importMs: undefined, setupMs: undefined, probeMs: undefined, firstHost: undefined, totalMs: undefined });
  const fail = (error: string, cause?: unknown): never => {
    const detail = cause === undefined ? undefined : errorText(cause);
    patch({ detail: detail ? `${error} (${detail})` : error, totalMs: since(t0) });
    rotateClient();
    throw new TunnelError(detail ? `${error} (${detail})` : error);
  };

  if (!mix) {
    try {
      mix = await import("@nymproject/mix-fetch");
    } catch (e) {
      fail("Couldn't load the Nym client.", e);
    }
  }
  const m = mix!;
  patch({ importMs: since(t0) });
  if (ctx.cancelled) throw new TunnelError("A newer connection attempt started.");

  const tSetup = performance.now();
  try {
    const opts = { ...SETUP_OPTIONS, clientId: clientId(), debug: debugOn() };
    if (!captureTried) {
      // The library makes its worker inside this first call (synchronously): captured, so it can be replaced later.
      captureTried = true;
      const c = captureWorker(() => m.setupMixTunnel(opts));
      swap = c.worker;
      await c.result;
    } else {
      await m.setupMixTunnel(opts);
    }
  } catch (e) {
    fail("Couldn't connect to the Nym mixnet.", e);
  }
  let tunnel: Awaited<ReturnType<MixModule["getTunnelState"]>> | undefined;
  try {
    tunnel = await m.getTunnelState();
  } catch (e) {
    fail("The Nym client stopped while connecting.", e);
  }
  if (tunnel?.state !== "ready") fail(`The Nym tunnel is ${tunnel?.state ?? "unknown"} after setup.`, describe(tunnel));
  if (ctx.cancelled) throw new TunnelError("A newer connection attempt started.");
  patch({ phase: "probing", setupMs: since(tSetup) });

  // "Ready" doesn't mean the exit forwards anything: an answer must come back through it before it is trusted. The
  // check is the wallet's own first request: the requests waiting for the tunnel go out now (ctx.connected), and the
  // first answer to any of them proves the exit forwards. Any HTTP status counts: the request went out through the
  // exit and a server answered. Nothing else goes out before them, as the tunnel carries requests about one at a
  // time. Only if the wallet sends nothing within PROBE_GRACE_MS (the unlock screen), one of its requests fails
  // without an answer, or nothing has answered after PROBE_BACKUP_MS, does the tunnel ask the echo and the first RPC
  // node itself. The wait is bounded by PROBE_TIMEOUT_MS.
  const tProbe = performance.now();
  const mixFetch: MixFetch = m.mixFetch;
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
  sentSinceConnect = 0;
  const first = new Promise<string>((resolve, reject) => {
    refuse = reject;
    timer = setTimeout(() => reject(new Error(`no answer through the tunnel within ${PROBE_TIMEOUT_MS / 1000} s`)), PROBE_TIMEOUT_MS);
    // Set before the waiting requests are released below, so their answers count.
    probing = { generation: 0, answered: resolve, failed: askOurselves };
  });
  liveGeneration = ctx.connected(mixFetch);
  probing!.generation = liveGeneration;
  grace = setTimeout(() => sentSinceConnect === 0 && askOurselves(), PROBE_GRACE_MS);
  backup = setTimeout(askOurselves, PROBE_BACKUP_MS);
  try {
    firstHost = await first;
  } catch (e) {
    fail("The mixnet exit isn't forwarding traffic.", e);
  } finally {
    probing = undefined;
    clearTimeout(timer);
    clearTimeout(grace);
    clearTimeout(backup);
  }

  patch({ phase: "ready", attempt: ctx.n, reconnecting: false, generation: liveGeneration, probeMs: since(tProbe), firstHost, totalMs: since(t0), connected: true, error: undefined, detail: undefined });
  lastAnswerAt = Date.now();
  slowFails = 0;
  watchTunnel(m, liveGeneration);
  // Zama's relayer: the decryption asks it right after the balance read. Opened now, while the SDK's chain reads run.
  for (const t of READY_TARGETS) void warmOnce(mixFetch, t, WARM_TIMEOUT_MS);
  // A new exit after a reconnect: its address, for the Network panel (once the first balance has been read).
  if (laterSent && liveGeneration > 1) void askEcho(mixFetch);
}

/**
 * Before every attempt after the first: ends the old client (a polite disconnect, then its worker) and starts a new
 * worker, so the next setup is a whole new client with a new identity (a new gateway and exit).
 */
async function restart(): Promise<void> {
  stopWatch();
  rotateClient();
  // Per connection: the warm-ups and the echo belong to the old exit.
  warming.clear();
  echo = undefined;
  patch({ exitIp: undefined, echo: undefined });
  const m = mix;
  if (!m || !captureTried) return; // never set up: nothing to end
  if (!swap?.loaded) throw new TunnelError("A new Nym client can't be started on this page.");
  await Promise.race([m.disconnectMixTunnel().catch(() => undefined), sleep(DISCONNECT_WAIT_MS)]);
  await swap.restart(WORKER_LOAD_MS);
}

/** Notices a tunnel that dies after it was ready (the client itself says so), and reconnects. */
function watchTunnel(m: MixModule, generation: number) {
  stopWatch();
  watch = setInterval(async () => {
    let state: string;
    let detail: string | undefined;
    try {
      const s = await m.getTunnelState();
      state = s.state;
      detail = describe(s);
    } catch (e) {
      state = "failed";
      detail = errorText(e);
    }
    if (state === "ready" || store.get().phase !== "ready" || generation !== liveGeneration) return;
    stopWatch();
    supervisor.lost(new Error(`The mixnet connection dropped (${detail ?? state}).`), generation);
  }, WATCH_EVERY_MS);
}

function stopWatch() {
  if (watch) clearInterval(watch);
  watch = undefined;
}

// ---- Noticing a tunnel that stops answering ----------------------------------------------------------------------
// Nym's client can keep reporting "ready" while its gateway or exit has stopped forwarding anything: every request
// then just waits for its timeout. routedFetch reports how each mixnet request ended; after a few slow failures with
// nothing answered for a while, two quick check requests go out, and if neither comes back the tunnel reconnects (in
// the page): reads cut off by it go again on the new tunnel.

let lastAnswerAt = 0;
let slowFails = 0;
let checking = false;

/** Called as a request is handed to the tunnel's connection `generation` (the current one if not given). */
export function noteMixnetSend(generation?: number) {
  if (generation !== undefined && generation !== liveGeneration) return;
  sentSinceConnect++;
}

/**
 * Called after each mixnet request: `answered` if any HTTP response came back (whatever its status), from `host`, on
 * connection `generation` (the current one if not given; an older one's outcome says nothing about this one). While
 * the tunnel waits for its first answer, that answer makes it ready.
 */
export function noteMixnetResult(answered: boolean, ms: number, host = "", generation?: number) {
  if (generation !== undefined && generation !== liveGeneration) return;
  if (probing && (generation === undefined || probing.generation === generation)) {
    if (answered) probing.answered(host);
    else probing.failed();
  }
  if (answered) {
    lastAnswerAt = Date.now();
    slowFails = 0;
    return;
  }
  if (ms < SLOW_FAIL_MS) return;
  slowFails++;
  if (slowFails >= STALL_FAILS && Date.now() - lastAnswerAt >= STALL_QUIET_MS) void checkStalled();
}

/** The tunnel is ready but nothing is coming back: send two cheap requests; if neither answers, reconnect. */
async function checkStalled() {
  const m = mix;
  const generation = liveGeneration;
  if (checking || !m || store.get().phase !== "ready") return;
  checking = true;
  const startedAt = Date.now();
  const rpc = WARM_TARGETS[0]!;
  try {
    await Promise.any([sendCheck(m.mixFetch, IP_ECHO_URL, undefined, "probe", CHECK_TIMEOUT_MS), sendCheck(m.mixFetch, rpc.url, rpc.init, "probe", CHECK_TIMEOUT_MS)].map((p) => p.then(answered)));
    lastAnswerAt = Date.now();
    slowFails = 0;
  } catch (e) {
    // Any other request answering meanwhile shows the tunnel still works, just slowly.
    if (lastAnswerAt >= startedAt) slowFails = 0;
    else if (store.get().phase === "ready" && generation === liveGeneration) {
      stopWatch();
      const firstError = e instanceof AggregateError ? e.errors[0] : e;
      supervisor.lost(new Error(`The mixnet connection stopped answering (${errorText(firstError)}).`), generation);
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

/**
 * The user's Try again (the network bar, Profile's network panel, a screen's loading line): once every attempt has
 * failed, a new series of attempts starts in the page (a new client, a new gateway and exit), keeping everything on
 * screen. Before the tunnel ever started, it starts it. While it is connecting or reconnecting already, nothing more.
 * Only where a new client can't be started in this page (see nym/workerSwap.ts) does it reload the page.
 */
export function reconnectTunnel(): void {
  const s = store.get();
  if (s.phase === "failed" && captureTried && !swap?.loaded) {
    // Never with a transaction still being sent (direct ones too, in Balanced): the reload would cut it off unseen.
    if (!canSwitchNow().ok) return;
    patch({ reloading: true });
    location.reload();
    return;
  }
  if (!started) return begin();
  supervisor.retry();
}

/** The older name of reconnectTunnel, kept for callers that still use it: it no longer reloads the page. */
export const reloadToReconnect = reconnectTunnel;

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
  if (started) void warmHosts([target]);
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
    void supervisor.ready().then(
      (mixFetch) => void askEcho(mixFetch),
      () => undefined,
    );
  if (started) ask();
  else onStart.push(ask);
}

/** Each warm-up sent on this connection, by method and URL: a host is warmed once, however often it is asked for. */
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
/** The echo service's request (once per connection): its answer counts towards ready like any other, and records the exit's IP. */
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
 * before the wallet needs it. A host already warmed on this connection is not asked again: its result comes back as it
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
