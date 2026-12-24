// The Nym mixnet tunnel, in the browser only. The page doesn't run it: a keeper does (nym/hostCore.ts), shared by every
// tab of the site in a SharedWorker where the browser allows it (nym/hub.worker.ts), else in this page (nym/hostClient.ts).
// The keeper connects early (startTunnel, right after the page has painted, before any account read), keeps the
// connection checked while idle (a request that names nobody every ~50 s), and when the exit dies or turns very slow
// it sets up a new one beside it and moves traffic over once it answers (make before break): reads cut off are sent
// once more on the new one, writes never twice. It remembers which exits answered fast and reuses its Nym identities,
// so a reconnect skips registering at a gateway. Only when every attempt fails does the app ask (Try again); the
// keeper also keeps trying by itself.
//
// About half of Nym's exits report "ready" but forward nothing, so a connection only counts as ready once an answer
// has come back through it: the wallet's own first read when one is waiting, else the keeper's own check (the RPC's
// eth_chainId). Zama's relayer is opened once it is ready, and the IP echo after the first balance (warmLater).
import { toMixRequest, toResponse } from "@nymproject/mix-fetch/dist/request.js";

import type { HealthCheck, HostConfig, HostMemory, HostState, WireRequest } from "./hostCore";
import { openTunnelHost, type HostKind } from "./hostClient";
import { BACKEND_HOST, classify, IP_ECHO_URL, loggedPath, RPC_URL, rpcMethod, withoutPath, ZAMA_RELAYER_URL } from "./hosts";
import { CONNECT_TIMEOUT_TEXT, TunnelError, TunnelResetError, tunnelProgress, UNREACHABLE_TEXT, untilTunnel } from "./reconnect";
import type { OwnRequestEntry, PortClient } from "./relay";
import { forgetIdentity } from "./smolmix";
import { errorText, recordRoute, type RouteTag } from "./routeLog";
import { createStore } from "./store";

export { CONNECT_TIMEOUT_TEXT, MAX_ATTEMPTS, RECONNECTING_TEXT, TunnelError, TunnelResetError, UNREACHABLE_TEXT } from "./reconnect";

export type MixFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export type TunnelPhase = "idle" | "connecting" | "probing" | "ready" | "failed";

export interface TunnelState {
  phase: TunnelPhase;
  /** The connection attempt under way, or the last one: 1 to MAX_ATTEMPTS within the current series. */
  attempt: number;
  /**
   * The connection stopped working and a new one is being set up ("Reconnecting to the mixnet…"): requests wait for
   * it rather than fail. The phase is then "connecting" or "probing".
   */
  reconnecting?: boolean;
  /** A new connection is being set up beside a working one (nothing waits; nothing to show). */
  switching?: boolean;
  /**
   * Requests through the current connection are going unanswered (the keeper counts them, and replaces the exit after
   * a few), or it is being replaced for that: the Network panel says "Slow, finding a better route…", not "Connected".
   */
  slow?: boolean;
  /** Why it is slow, short and plain (hostCore.ts SLOW_REQUESTS_TEXT, SLOW_KEEPALIVE_TEXT). */
  slowWhy?: string;
  /** The user's Try again (after every attempt failed) is under way. */
  retrying?: boolean;
  /** The keeper's own retry after every attempt failed is under way (the failure stays on screen until it works). */
  autoRetry?: boolean;
  /** Which connection this is: 1, then 2 after the first switch, and so on. */
  generation?: number;
  /** When the current attempt started (epoch ms). */
  startedAt?: number;
  /** Opening the keeper (the shared one answering, or this page's starting). */
  importMs?: number;
  /** Setting up the Nym client: a gateway and an exit (IPR). */
  setupMs?: number;
  /** From connected to the first answer through the exit. */
  probeMs?: number;
  /** The host whose answer came back first and made the connection ready. */
  firstHost?: string;
  /** From the start of the attempt to ready, all of the above. */
  totalMs?: number;
  /** The IP address the echo service saw: the exit's, not yours. It may arrive after the tunnel is ready. */
  exitIp?: string;
  /** Kept for older callers: the keeper asks the echo itself now. */
  echo?: "waiting" | "failed";
  /** Why it failed, in a sentence for the user ("Couldn't reach the mixnet."). Only once every attempt failed. */
  error?: string;
  /** The underlying error, for the routing report (and the last attempt's, while reconnecting). */
  detail?: string;
  /** A connection has worked at some point: a failure now is a dropped connection, not a failed first one. */
  connected?: boolean;
  /** Never set any more (reconnecting never reloads the page); kept for older callers. */
  reloading?: boolean;
  /** When the current connection was proven (epoch ms). */
  connectedSince?: number;
  /** The current connection's gateway and exit: Nym node identities, not IP addresses. */
  gateway?: string;
  exit?: string;
  /** The keeper's last health check through the tunnel. */
  lastCheck?: HealthCheck;
  /** Connections replaced since the keeper started (with no request failing, when it went well). */
  reconnects?: number;
  /** The current connection reused a known Nym identity (no new gateway registration). */
  reused?: boolean;
  /** Shared by every tab of the site, or this page's own. */
  host?: HostKind;
  /** How many tabs share it. */
  tabs?: number;
}

/** What every Nym client is set up with (its identity and exit are added per client by the keeper). */
export const SETUP_OPTIONS = {
  connectTimeoutMs: 60_000,
  iprMaxAttempts: 10,
  // An exit's handshake answers in 1 to 5 s when it works (measured); smolmix waits 12 s by default before trying the
  // next one, and exits that never answer are common, so a dead one cost 12 s of every slow setup.
  iprAttemptTimeoutMs: 8_000,
  // Quad9 (the first default) timed out through every exit tried in the spike; Cloudflare first.
  dohEndpoints: ["https://1.1.1.1/dns-query", "https://8.8.8.8/dns-query", "https://9.9.9.9/dns-query"],
};

const IDLE: TunnelState = { phase: "idle", attempt: 1 };
const store = createStore<TunnelState>(IDLE);

/** The tunnel's state, for useSyncExternalStore(subscribeTunnel, getTunnelSnapshot, () => SERVER_TUNNEL_STATE). */
export const getTunnelSnapshot = store.get;
export const subscribeTunnel = store.subscribe;
/** The snapshot to render on the server: always idle. */
export const SERVER_TUNNEL_STATE = IDLE;

const patch = (p: Partial<TunnelState>) => store.set({ ...store.get(), ...p });
const since = (t: number) => Math.round(performance.now() - t);

// ---- What the keeper asks by itself -----------------------------------------------------------------------------

export interface WarmTarget {
  url: string;
  init?: RequestInit;
}

const rpcPing = (url: string): WarmTarget => ({
  url,
  init: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) },
});

/**
 * The keeper's own check that a new connection's exit forwards (when the wallet has nothing waiting): the public BNB
 * testnet node the core asks first (utils/src/rpc.ts), so the account reads later find their connection to it open.
 * Names no address.
 */
export const WARM_TARGETS: WarmTarget[] = [rpcPing(RPC_URL)];

/** The keepalive, in turn while idle: the same RPC ping and the backend's /health. Neither names anybody. */
const KEEPALIVE_TARGETS: WarmTarget[] = [rpcPing(RPC_URL), { url: `https://${BACKEND_HOST}/health` }];

/** Opened once a connection is ready: Zama's relayer, which the decryption asks right after the balance read. */
const READY_TARGETS: WarmTarget[] = [{ url: `${ZAMA_RELAYER_URL}/v2/keyurl` }];

/** WarmTarget → the keeper's request shape (no body other than a string: these are all small JSON). */
function wire(t: WarmTarget): WireRequest {
  const headers: Record<string, string> = {};
  new Headers(t.init?.headers).forEach((v, k) => (headers[k] = v));
  if (!headers.accept) headers.accept = "application/json";
  const body = typeof t.init?.body === "string" ? t.init.body : undefined;
  return { url: t.url, method: (t.init?.method ?? "GET").toUpperCase(), headers, ...(body !== undefined ? { body } : {}) };
}

const extraWarm: WarmTarget[] = [];

function hostConfig(echo: boolean): HostConfig {
  return {
    probeTargets: [...(extraWarm.length ? extraWarm : WARM_TARGETS), { url: IP_ECHO_URL }].map(wire),
    keepaliveTargets: KEEPALIVE_TARGETS.map(wire),
    readyTargets: READY_TARGETS.map(wire),
    ...(echo ? { echo: wire({ url: IP_ECHO_URL }) } : {}),
  };
}

// ---- What the keeper remembers between page loads ---------------------------------------------------------------
// Its Nym identities (their keys and gateway registration stay in IndexedDB under the id, so the next client with the
// same id doesn't register again) and the exits that answered (tried first next time; failed ones skipped for a
// while). Kept in localStorage: every tab of the site reads and writes the same.

const MEMORY_KEY = "snap-nym-memory";
/** The single identity the tunnel used before the keeper (one id, rotated on every failure). */
const OLD_CLIENT_KEY = "snap-nym-client";

function loadMemory(): HostMemory {
  try {
    const raw = localStorage.getItem(MEMORY_KEY);
    if (raw) {
      const m = JSON.parse(raw) as Partial<HostMemory>;
      return { identities: Array.isArray(m.identities) ? m.identities : [], exits: Array.isArray(m.exits) ? m.exits : [] };
    }
    const old = localStorage.getItem(OLD_CLIENT_KEY);
    // The old id has connected before (it was kept only after a working tunnel or a rotation): reuse it.
    if (old) return { identities: [{ id: old }], exits: [] };
  } catch {}
  return { identities: [], exits: [] };
}

function saveMemory(m: HostMemory) {
  try {
    localStorage.setItem(MEMORY_KEY, JSON.stringify(m));
  } catch {}
}

/** localStorage["snap-nym-debug"]: "1" prints the Nym clients' own logs; any value adds the console hook below. */
function debugFlag(): string | null {
  try {
    return localStorage.getItem("snap-nym-debug");
  } catch {
    return null;
  }
}
const debugOn = () => debugFlag() === "1";

// ---- Opening the keeper -----------------------------------------------------------------------------------------

let opening: Promise<PortClient> | undefined;
let kind: HostKind | undefined;
let importMs: number | undefined;
let echoWanted = false;

function fromHost(h: HostState, tabs: number): TunnelState {
  return {
    phase: h.phase,
    attempt: Math.max(1, h.attempt),
    reconnecting: h.reconnecting,
    switching: h.switching,
    slow: h.slow,
    slowWhy: h.slowWhy,
    retrying: h.retrying,
    autoRetry: h.autoRetry,
    generation: h.generation || undefined,
    startedAt: h.startedAt,
    importMs,
    setupMs: h.setupMs,
    probeMs: h.probeMs,
    firstHost: h.firstHost,
    totalMs: h.totalMs,
    exitIp: h.exitIp,
    error: h.error,
    detail: h.detail,
    connected: h.connected,
    connectedSince: h.connectedSince,
    gateway: h.gateway,
    exit: h.exit,
    lastCheck: h.lastCheck,
    reconnects: h.reconnects,
    reused: h.reused,
    host: kind,
    tabs,
  };
}

/** The keeper's own requests (probe, keepalive, warm-up, echo) in this page's route log. */
function logOwn(e: OwnRequestEntry) {
  let u: URL;
  try {
    u = new URL(`https://${e.host}${e.path}`);
  } catch {
    return;
  }
  const kindOf = classify(u, false);
  const tag: RouteTag = e.kind === "warm" ? "warm-up" : e.kind === "keepalive" ? "keepalive" : "probe";
  recordRoute({ host: e.host, path: loggedPath(u, kindOf), method: e.method, kind: kindOf, via: "mixnet", ms: e.ms, ok: e.ok, status: e.status, error: e.error ? withoutPath(e.error, u, kindOf) : undefined, tag });
}

/**
 * Opens the keeper (joining the site's shared one if there is one) and asks it to connect. Once per page; later calls
 * return the same. Never on the server.
 */
function begin(): Promise<PortClient> {
  if (opening) return opening;
  const t0 = performance.now();
  if (store.get().phase === "idle") patch({ phase: "connecting", startedAt: Date.now() });
  // This page's keeper from now on (the callbacks below run only after it is assigned: messages arrive later).
  const mine: Promise<PortClient> = (async () => {
    if (typeof window === "undefined") throw new TunnelError("The Nym mixnet tunnel only runs in a browser.");
    const opened = await openTunnelHost(
      { memory: loadMemory(), config: { ...hostConfig(echoWanted), setup: SETUP_OPTIONS, debug: debugOn() } },
      {
        state: (s, tabs) => {
          // Only the keeper this page uses now (after a lost hub, a late message from the old one is ignored).
          if (opening === mine) store.set(fromHost(s, tabs));
        },
        memory: saveMemory,
        own: logOwn,
        lost: () => {
          // The shared tunnel's worker died. Open it again (a fresh hub, or this page's own); requests cut off on the
          // old one were ended there and are sent again on the new one (viaKeeper).
          if (opening !== mine) return;
          opening = undefined;
          kind = undefined;
          const was = store.get();
          store.set({ ...IDLE, phase: "connecting", attempt: 1, reconnecting: !!was.connected, connected: was.connected, reconnects: was.reconnects, startedAt: Date.now(), detail: "The shared tunnel stopped answering." });
          startTunnel();
        },
      },
    );
    kind = opened.kind;
    importMs = since(t0);
    patch({ host: kind, importMs });
    opened.client.post({ t: "start" });
    return opened.client;
  })();
  opening = mine;
  mine.catch((e: unknown) => opening === mine && patch({ phase: "failed", error: UNREACHABLE_TEXT, detail: errorText(e) }));
  return mine;
}

/**
 * Connects early: opens the keeper and starts the tunnel now, before anything needs it. snap.ts calls it once the page
 * has painted (in Balanced, after Home's first paint, so it never holds up the main balance, which goes direct).
 */
export function startTunnel(): void {
  void begin().catch(() => undefined);
}

/** A keeper failure for callers: TunnelResetError and TunnelError as such, anything else (a request's own error) as is. */
function asError(e: unknown): unknown {
  const wire = (e as { wire?: { name: string; message: string; sent?: boolean } }).wire;
  if (!wire) return e;
  if (wire.name === "TunnelResetError") return new TunnelResetError(wire.message, !!wire.sent);
  if (wire.name === "TunnelError") return new TunnelError(wire.message);
  return new Error(wire.message);
}

/** One request through the keeper. A read may be sent again once on a new connection; a write never. */
async function viaKeeper(input: RequestInfo | URL, init: RequestInit | undefined, write: boolean): Promise<Response> {
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  const { url, init: mixInit } = await toMixRequest(input, init);
  const req: WireRequest = { url, ...mixInit, redirect: mixInit.redirect as WireRequest["redirect"] };
  try {
    return toResponse(await (await begin()).send(req, write, signal));
  } catch (e) {
    // The shared tunnel's worker died under it: a read (or a write it never received) goes once more on the tunnel
    // opened in its place. A write it had received may have gone through: never sent twice.
    const wire = (e as { wire?: { lost?: boolean; sent?: boolean } }).wire;
    if (wire?.lost && (!write || !wire.sent)) {
      try {
        return toResponse(await (await begin()).send(req, write, signal));
      } catch (again) {
        throw asError(again);
      }
    }
    throw asError(e);
  }
}

/** A fetch through the tunnel: GET and HEAD as reads, anything else as a write (never sent twice). */
const tunnelFetch: MixFetch = (input, init) => {
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  return viaKeeper(input, init, method !== "GET" && method !== "HEAD");
};

/**
 * How long a caller waits for the tunnel with nothing happening before its request fails with a TunnelError
 * (CONNECT_TIMEOUT_TEXT), so a stuck connect never leaves a screen spinning: whenConnected (the core's account reads,
 * snap.ts networkReady) and ensureTunnel (a proven connection: the self-test, Maximum's account list). A new phase or
 * attempt restarts the limit (the keeper's attempt may take setupTimeoutMs 75 s, plus its probe), so they are sized
 * above one attempt's longest step plus opening the keeper (up to 10 s for the shared one's welcome). The keeper keeps
 * trying meanwhile, and gives up by itself after its attempts (the wait then rejects at once).
 */
export const CONNECT_WAIT_MS = 90_000;
export const READY_WAIT_MS = 90_000;

/**
 * Resolves once the state passes `ok`; rejects with a TunnelError once every attempt failed, or after `timeoutMs`
 * with no progress. Opening the keeper counts toward the first window.
 */
async function until(ok: (s: TunnelState) => boolean, timeoutMs: number): Promise<void> {
  const t0 = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new TunnelError(CONNECT_TIMEOUT_TEXT)), timeoutMs)));
  late.catch(() => undefined);
  try {
    await Promise.race([begin().catch((e: unknown) => Promise.reject(new TunnelError(errorText(e)))), late]);
  } finally {
    clearTimeout(timer);
  }
  await untilTunnel(store.get, store.subscribe, ok, timeoutMs, { progress: tunnelProgress, firstMs: timeoutMs - (Date.now() - t0) });
}

/**
 * Starts the tunnel on the first call and resolves with a fetch through it once a request has come back through it.
 * Rejects with a TunnelError once every attempt has failed, or after READY_WAIT_MS with no progress.
 */
export async function ensureTunnel(timeoutMs = READY_WAIT_MS): Promise<MixFetch> {
  await until((s) => s.phase === "ready", timeoutMs);
  return tunnelFetch;
}

/**
 * Starts the tunnel on the first call and resolves with a fetch through it as soon as it has connected, before
 * anything has come back through it: for the wallet's own reads, which then go out first, and whose first answer
 * makes it ready. Rejects with a TunnelError once every attempt has failed, or after CONNECT_WAIT_MS with no progress
 * (the read then shows its error and Try again rather than waiting for ever; the core's RPC timeout only starts once
 * this resolves).
 */
export async function whenConnected(timeoutMs = CONNECT_WAIT_MS): Promise<MixFetch> {
  await until((s) => s.phase === "ready" || s.phase === "probing", timeoutMs);
  return tunnelFetch;
}

/**
 * One request through the tunnel (routedFetch): `run(mixFetch)` sends it, once. The keeper sends a read as soon as a
 * connection is up and, if that connection is replaced under it, once more on the new one. A write waits for a
 * connection whose exit has answered and is never sent twice: if its connection dies before answering, it fails with a
 * TunnelResetError saying it may have gone through.
 */
export function sendThroughTunnel(run: (mixFetch: MixFetch) => Promise<Response>, opts: { write: boolean; signal?: AbortSignal | null; host: string }): Promise<Response> {
  return run((input, init) => viaKeeper(input, init, opts.write));
}

/**
 * Resolves once the tunnel is ready or has given up (never rejects), or after CONNECT_WAIT_MS at most: for reads that
 * wait out a reconnect (the read then goes ahead, and its own wait, whenConnected, is bounded too).
 */
export function whenTunnelSettled(): Promise<void> {
  const settled = (p: TunnelPhase) => p === "ready" || p === "failed" || p === "idle";
  return untilTunnel(store.get, store.subscribe, (s) => settled(s.phase), CONNECT_WAIT_MS).catch(() => undefined);
}

/** Whether a new route is being set up right now and requests wait for it. */
export const tunnelReconnecting = () => !!store.get().reconnecting && store.get().phase !== "failed" && store.get().phase !== "ready";

/**
 * The user's Try again (the network bar, Profile's network panel, a screen's loading line): once every attempt has
 * failed, a new series of attempts starts at once (the keeper also retries by itself, less and less often). Before the
 * tunnel ever started, it starts it. While it is connecting or reconnecting already, nothing more. Never reloads.
 */
export function reconnectTunnel(): void {
  const wasStarted = !!opening;
  void begin().then(
    (c) => wasStarted && c.post({ t: "retry" }),
    () => {
      // The keeper itself couldn't open (it never does in practice): open it again from scratch.
      opening = undefined;
      startTunnel();
    },
  );
}

/** The older name of reconnectTunnel, kept for callers that still use it: it never reloads the page. */
export const reloadToReconnect = reconnectTunnel;

/**
 * Moves the tunnel to another exit: a new connection beside the current one, and traffic moves once it answers.
 * `hard` (debugging): treat the current exit as dead, so requests wait for the new one.
 */
export function switchExit(hard = false): void {
  void begin().then(
    (c) => c.post({ t: "replace", reason: hard ? "The exit was dropped, as asked." : "Another exit, as asked.", hard }),
    () => undefined,
  );
}

/**
 * The wallet was removed from this device: the tunnel drops its Nym identities (keys and gateway registration deleted)
 * and connects afresh with a new one, so the next wallet never shares a Nym client, a gateway registration or an
 * exit session with the removed one. Requests still on the old connection end there (a read isn't sent again on the
 * new identity). Before the tunnel started, only the remembered identities are dropped.
 */
export function resetTunnel(): void {
  if (opening) {
    void opening.then((c) => c.post({ t: "reset" }), () => undefined);
    return;
  }
  const m = loadMemory();
  for (const i of m.identities) forgetIdentity(i.id);
  saveMemory({ identities: [], exits: m.exits });
  try {
    localStorage.removeItem(OLD_CLIENT_KEY);
  } catch {}
}

// With localStorage["snap-nym-debug"] set (e.g. "hook"): the tunnel's state and a forced switch from the console (and
// for the measurements in nym/README.md).
if (typeof window !== "undefined" && debugFlag() !== null)
  (window as unknown as { __snapNym?: unknown }).__snapNym = { state: () => store.get(), switchExit, reconnect: reconnectTunnel };

/**
 * Open `target` instead of WARM_TARGETS as the keeper's own check of a new connection, e.g. the user's own RPC (its
 * path, where an API key may be, is masked in the route log: nym/hosts.ts loggedPath). Once the tunnel has started,
 * it is also asked now.
 */
export function warmOnConnect(target: WarmTarget) {
  extraWarm.push(target);
  if (opening) {
    void opening.then((c) => c.post({ t: "configure", config: { probeTargets: hostConfig(echoWanted).probeTargets } }), () => undefined);
    void warmHosts([target]);
  }
}

/**
 * The IP echo (the exit's address, for the Network panel), held back while the wallet's first reads use the tunnel.
 * Call once the first balance has been read: the keeper then asks it on this connection and on every later one. It
 * never starts the tunnel itself. Never throws.
 */
export function warmLater() {
  if (echoWanted) return;
  echoWanted = true;
  void opening?.then(
    (c) => {
      c.post({ t: "configure", config: { echo: wire({ url: IP_ECHO_URL }) } });
      c.post({ t: "echo" });
    },
    () => undefined,
  );
}

export interface WarmResult {
  host: string;
  /** Any HTTP answer came back, whatever its status. */
  ok: boolean;
  ms: number;
  status?: number;
  error?: string;
}

/** Each warm-up sent on a connection, by connection, method and URL: a host is warmed once per connection. */
const warming = new Map<string, Promise<WarmResult>>();

/**
 * Sends one cheap request to each host in parallel, so the exit has already resolved it and opened a connection
 * before the wallet needs it. A host already warmed on this connection is not asked again. Any HTTP answer counts.
 * Never throws.
 */
export async function warmHosts(targets: Array<string | WarmTarget> = WARM_TARGETS): Promise<WarmResult[]> {
  try {
    await ensureTunnel();
  } catch (e) {
    return targets.map((t) => ({ host: hostOf(t), ok: false, ms: 0, error: errorText(e) }));
  }
  return Promise.all(
    targets.map((t) => {
      const target = typeof t === "string" ? { url: t } : t;
      const key = `${store.get().generation ?? 0} ${(target.init?.method ?? "GET").toUpperCase()} ${target.url}`;
      let result = warming.get(key);
      if (!result) {
        result = sendWarm(target);
        warming.set(key, result);
      }
      return result;
    }),
  );
}

/** A warm-up through the tunnel, logged as such. Never throws. */
async function sendWarm(t: WarmTarget): Promise<WarmResult> {
  let u: URL;
  try {
    u = new URL(t.url);
  } catch (e) {
    return { host: String(t.url), ok: false, ms: 0, error: errorText(e) };
  }
  const method = (t.init?.method ?? "GET").toUpperCase();
  const kindOf = classify(u, false);
  const base = { host: u.host, path: loggedPath(u, kindOf), method, kind: kindOf, rpc: rpcMethod(t.init?.body), tag: "warm-up" as const };
  const t0 = performance.now();
  try {
    const headers = new Headers(t.init?.headers);
    if (!headers.has("accept")) headers.set("accept", "application/json");
    const res = await viaKeeper(t.url, { ...t.init, headers, signal: AbortSignal.timeout(60_000) }, false);
    await res.arrayBuffer();
    recordRoute({ ...base, via: "mixnet", ms: since(t0), ok: true, status: res.status });
    return { host: u.host, ok: true, ms: since(t0), status: res.status };
  } catch (e) {
    const error = withoutPath(errorText(e), u, kindOf);
    recordRoute({ ...base, via: "mixnet", ms: since(t0), ok: false, error });
    return { host: u.host, ok: false, ms: since(t0), error };
  }
}

const hostOf = (t: string | WarmTarget) => {
  try {
    return new URL(typeof t === "string" ? t : t.url).host;
  } catch {
    return String(t);
  }
};
