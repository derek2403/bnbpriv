// Running Nym clients (smolmix-wasm instances) directly, instead of through mix-tunnel's one-per-page worker.
//
// What mix-fetch 3.1.2 allows (it is a thin layer over @nymproject/mix-tunnel 0.3.7):
// - mix-tunnel spawns ONE dedicated Web Worker per page from a blob: URL (rollup-plugin-web-worker-loader: the worker
//   script, with the ~10 MB smolmix wasm inlined as base64, sits in index.js as a base64 string) and keeps it in a
//   module-level singleton. setupMixTunnel() is idempotent; after disconnectMixTunnel() "the WASM is unusable until
//   page reload". There is no way to open a second client, and nothing to hand a SharedWorker.
// - setupMixTunnel's options: clientId (keys and gateway registration are kept in IndexedDB under it, so the same id
//   reconnects without registering again: ~5 s instead of ~9 s, measured), preferredGateway (refused with an error
//   when the id is already registered with another gateway), preferredIpr (an exit to connect to, skipping discovery),
//   forceTls, connectTimeoutMs, iprAttemptTimeoutMs, iprMaxAttempts, dohEndpoints, tcpKeepaliveMs, open/dataReplySurbs,
//   storagePassphrase, disableCoverTraffic / disablePoissonTraffic (left alone here), debug.
// - The worker never says which gateway or exit it picked, except in its debug log ("finished registration with gateway
//   X", "[smolmix] IPR connected: Y"), which goes to its own console.
// - Chrome doesn't offer Worker inside a SharedWorker, so a SharedWorker can't host mix-tunnel's worker.
//
// So this module takes mix-tunnel's worker script (the blob: URL it builds, captured once) and turns it into a factory
// (transformWorkerSource): each call makes a fresh smolmix instance with its own wasm memory, sharing one compiled
// module. Its timers, sockets and console are the ones passed in, so an instance can be torn down completely and its
// log read for the gateway and exit. The SharedWorker (hub.worker.ts) runs instances in its own thread; a page that
// can't share (no SharedWorker, the extension) runs each instance in its own dedicated Web Worker (workerClient).
// The transformation checks every pattern it relies on and throws if the library changed (every connection attempt
// then fails with that message), so the version is pinned (package.json: "@nymproject/mix-fetch": "3.1.2") and a unit
// test runs the transformation on the installed script (utils/test/nym-host.test.ts).
import type { ClientStage, TunnelClient, WireRequest, WireResponse } from "./hostCore";

/** The setup options every client gets (clientId and preferredIpr are added per client). */
export interface BaseSetup {
  connectTimeoutMs?: number;
  iprMaxAttempts?: number;
  iprAttemptTimeoutMs?: number;
  dohEndpoints?: string[];
  forceTls?: boolean;
}

/** The global the transformed script defines. */
export const FACTORY_GLOBAL = "__snapSmolmix";

/** What one call of the factory returns. */
export interface SmolmixInstance {
  loadWasm(): Promise<void>;
  createTunnelApi(): {
    setupMixTunnel(opts: Record<string, unknown>): Promise<void>;
    disconnectMixTunnel(): Promise<void>;
    getTunnelState(): Promise<{ state: string; reason?: unknown }>;
    mixFetch(url: string, init: unknown): Promise<WireResponse>;
  };
  setDebugLogging(on: boolean): void;
}

/** What an instance uses instead of the globals. */
export interface SmolmixEnv {
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
  setInterval: typeof setInterval;
  clearInterval: typeof clearInterval;
  WebSocket: typeof WebSocket;
  console: Pick<Console, "log" | "warn" | "error" | "info" | "debug">;
  /** The compiled wasm module, compiled once for all instances. */
  module(compile: () => Promise<unknown>): Promise<unknown>;
}

export type SmolmixFactory = (env: SmolmixEnv) => SmolmixInstance;

const HEAD = "(function () {\n  'use strict';\n";
const TAIL = "  main().catch(";
const PATCHES: [string, string][] = [
  // The glue's three timer calls: bare names resolve to the env's; these two would bypass it.
  ["const ret = globalThis.setTimeout(arg0, arg1);", "const ret = setTimeout(arg0, arg1);"],
  ["const ret = arg0.setTimeout(arg1, arg2);", "const ret = setTimeout(arg1, arg2);"],
  // One compiled module for every instance (the base64 decode and compile happen once).
  ["const bytes = await getSmolmixWasmBytes();", "const bytes = await __snapEnv.module(getSmolmixWasmBytes);"],
];
/** Names the instance must not see from the global scope. */
const SHADOWED = ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "WebSocket", "console"];

/**
 * mix-tunnel's worker script (as its blob: URL serves it) → a script that defines `self.__snapSmolmix(env)`, a factory
 * of smolmix instances. Throws if the script isn't the one this was written for.
 */
export function transformWorkerSource(src: string): string {
  if (src.startsWith("/*")) src = src.slice(src.indexOf("\n") + 1);
  if (!src.startsWith(HEAD)) throw new Error("Unexpected Nym worker script (start).");
  const tailAt = src.lastIndexOf(TAIL);
  if (tailAt < 0) throw new Error("Unexpected Nym worker script (end).");
  let body = src.slice(HEAD.length, tailAt);
  for (const [from, to] of PATCHES) {
    const n = body.split(from).length - 1;
    if (n !== 1) throw new Error(`Unexpected Nym worker script (${n} × ${from.slice(0, 40)}).`);
    body = body.replace(from, to);
  }
  for (const name of ["const createTunnelApi = ", "function setDebugLogging(", "async function loadWasm("]) {
    if (!body.includes(name)) throw new Error(`Unexpected Nym worker script (no ${name}).`);
  }
  return (
    `self.${FACTORY_GLOBAL} = function (__snapEnv) {\n'use strict';\n` +
    `const { ${SHADOWED.join(", ")} } = __snapEnv;\n` +
    body +
    `\nreturn { loadWasm, createTunnelApi, setDebugLogging };\n};\n`
  );
}

// ---- Reading the client's log --------------------------------------------------------------------------------------

export interface ClientInfo {
  gateway?: string;
  exit?: string;
  stage: ClientStage;
}

/** The log lines worth reading (the rest, per-packet lines included, are dropped where they are made). */
export const isInfoLine = (line: string) => line.includes("[smolmix]") || line.includes("with gateway");

/** Updates `info` from one log line of the client. */
export function readLogLine(info: ClientInfo, line: string): ClientInfo {
  const gw = /registration with gateway ([1-9A-HJ-NP-Za-km-z]{32,})/.exec(line) ?? /already registered with gateway:? ([1-9A-HJ-NP-Za-km-z]{32,})/.exec(line);
  if (gw) return { ...info, gateway: gw[1], stage: info.stage === "start" ? "gateway" : info.stage };
  if (line.includes("[smolmix] starting tunnel")) return { ...info, stage: info.stage === "start" ? "gateway" : info.stage };
  const connecting = /\[smolmix\] connecting to IPR ([^\s.]+\.[^\s.]+@[^\s.]+)/.exec(line);
  if (connecting) return { ...info, exit: connecting[1], stage: info.stage === "ready" ? "ready" : "exit" };
  if (/\[smolmix\] (no IPR specified|auto-discovered|connecting to IPR)/.test(line)) return { ...info, stage: info.stage === "ready" ? "ready" : "exit" };
  const connected = /\[smolmix\] IPR connected: ([^\s.]+\.[^\s.]+@[^\s.(]+)/.exec(line);
  if (connected) return { ...info, exit: connected[1], stage: info.stage === "ready" ? "ready" : "exit" };
  if (line.includes("[smolmix] tunnel ready")) return { ...info, stage: "ready" };
  return info;
}

/** WireRequest → the plain init smolmix reads. */
const initOf = (req: WireRequest) => ({ method: req.method, headers: req.headers, ...(req.body !== undefined ? { body: req.body } : {}), ...(req.redirect ? { redirect: req.redirect } : {}) });

// ---- The worker script, captured from mix-tunnel ------------------------------------------------------------------

let rawSource: Promise<string> | undefined;

/**
 * mix-tunnel's worker script. mix-tunnel creates its worker synchronously inside the first getMixTunnel() call, with
 * the global Worker constructor and a blob: URL; for that one call Worker is a stand-in that keeps the URL and never
 * starts anything (mix-tunnel's own tunnel is then never used on this page or in this worker).
 */
export function rawWorkerSource(): Promise<string> {
  return (rawSource ??= (async () => {
    const mt = await import("@nymproject/mix-tunnel");
    const g = globalThis as { Worker?: unknown };
    const Native = g.Worker;
    let url: string | undefined;
    class Capture extends EventTarget {
      constructor(u: string | URL) {
        super();
        url = String(u);
      }
      postMessage() {}
      terminate() {}
    }
    g.Worker = Capture;
    try {
      void mt.getMixTunnel().catch(() => {});
    } finally {
      if (Native === undefined) delete g.Worker;
      else g.Worker = Native;
    }
    if (!url) throw new Error("Couldn't find the Nym worker script.");
    const res = await fetch(url);
    return res.text();
  })());
}

// ---- Instances in this thread (the SharedWorker) -------------------------------------------------------------------

let factory: Promise<SmolmixFactory> | undefined;
let compiled: Promise<unknown> | undefined;

/** Loads the factory into this worker (classic worker: importScripts of a blob: URL). */
export function loadFactory(): Promise<SmolmixFactory> {
  return (factory ??= (async () => {
    const src = transformWorkerSource(await rawWorkerSource());
    const url = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
    const g = globalThis as unknown as { importScripts?: (u: string) => void } & Record<string, unknown>;
    if (typeof g.importScripts === "function") g.importScripts(url);
    else await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ /* @vite-ignore */ url);
    const f = g[FACTORY_GLOBAL];
    if (typeof f !== "function") throw new Error("The Nym client didn't load.");
    return f as SmolmixFactory;
  })());
}

/** An env whose timers, intervals and sockets are tracked, so kill() frees everything the instance left running. */
export function trackedEnv(onLine: (line: string) => void, debug: boolean): SmolmixEnv & { kill(): void } {
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const intervals = new Set<ReturnType<typeof setInterval>>();
  const sockets = new Set<WebSocket>();
  const Native = globalThis.WebSocket;
  class TrackedWebSocket extends Native {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      sockets.add(this);
      this.addEventListener("close", () => sockets.delete(this));
    }
  }
  const say =
    (level: "log" | "warn" | "error" | "info" | "debug") =>
    (...args: unknown[]) => {
      const line = args.map(String).join(" ");
      if (isInfoLine(line)) onLine(line);
      if (debug) console[level](...args);
    };
  return {
    setTimeout: ((fn: () => void, ms?: number) => {
      const id = setTimeout(() => {
        timers.delete(id);
        fn();
      }, ms);
      timers.add(id);
      return id;
    }) as typeof setTimeout,
    clearTimeout: ((id: ReturnType<typeof setTimeout>) => {
      timers.delete(id);
      clearTimeout(id);
    }) as typeof clearTimeout,
    setInterval: ((fn: () => void, ms?: number) => {
      const id = setInterval(fn, ms);
      intervals.add(id);
      return id;
    }) as typeof setInterval,
    clearInterval: ((id: ReturnType<typeof setInterval>) => {
      intervals.delete(id);
      clearInterval(id);
    }) as typeof clearInterval,
    WebSocket: TrackedWebSocket as typeof WebSocket,
    console: { log: say("log"), warn: say("warn"), error: say("error"), info: say("info"), debug: say("debug") },
    module: (compile) => (compiled ??= compile()),
    kill() {
      for (const t of timers) clearTimeout(t);
      for (const i of intervals) clearInterval(i);
      for (const s of sockets) {
        try {
          s.close();
        } catch {}
      }
      timers.clear();
      intervals.clear();
      sockets.clear();
    },
  };
}

/** A client running in this thread. */
export function inThreadClient(make: SmolmixFactory, base: BaseSetup, debug = false): TunnelClient {
  let info: ClientInfo = { stage: "start" };
  const env = trackedEnv((line) => (info = readLogLine(info, line)), debug);
  const inst = make(env);
  let api: ReturnType<SmolmixInstance["createTunnelApi"]> | undefined;
  const loaded = inst.loadWasm().then(() => (api = inst.createTunnelApi()));
  let closed = false;
  return {
    async setup(opts) {
      const a = await loaded;
      // The debug log is what says which gateway and exit were picked; it is read, not printed (unless debugging).
      await a.setupMixTunnel({ ...base, ...opts, debug: true });
      const s = await a.getTunnelState();
      if (s.state !== "ready") throw new Error(`The Nym tunnel is ${s.state} after setup${s.reason ? ` (${JSON.stringify(s.reason)})` : ""}.`);
      info = { ...info, stage: "ready", exit: opts.preferredIpr ?? info.exit };
      // Per-packet logging off from here on.
      if (!debug) inst.setDebugLogging(false);
    },
    fetch: async (req) => {
      if (!api || closed) throw new Error("The Nym client is closed.");
      return api.mixFetch(req.url, initOf(req));
    },
    async alive() {
      if (!api || closed) return false;
      try {
        return (await api.getTunnelState()).state === "ready";
      } catch {
        return false;
      }
    },
    info: () => info,
    close() {
      if (closed) return;
      closed = true;
      void loaded
        .then((a) => Promise.race([a.disconnectMixTunnel(), new Promise((r) => setTimeout(r, 2_000))]))
        .catch(() => {})
        .finally(() => env.kill());
    },
  };
}

// ---- Instances in their own dedicated worker (a page that can't share) --------------------------------------------

/** The dedicated worker's own code, after the factory script. Plain JS, posted to and from workerClient below. */
const WORKER_MAIN = `
(function () {
  var isInfo = ${isInfoLine.toString()};
  var debug = /[?&]debug=1/.test(self.name || "");
  function say(level) { return function () { var line = Array.prototype.map.call(arguments, String).join(" "); if (isInfo(line)) self.postMessage({ t: "log", line: line }); if (debug) console[level].apply(console, arguments); }; }
  var compiled;
  var env = { setTimeout: self.setTimeout.bind(self), clearTimeout: self.clearTimeout.bind(self), setInterval: self.setInterval.bind(self), clearInterval: self.clearInterval.bind(self), WebSocket: self.WebSocket,
    console: { log: say("log"), warn: say("warn"), error: say("error"), info: say("info"), debug: say("debug") },
    module: function (c) { return compiled || (compiled = c()); } };
  var inst = self.${FACTORY_GLOBAL}(env);
  var api;
  var loaded = inst.loadWasm().then(function () { api = inst.createTunnelApi(); self.postMessage({ t: "loaded" }); }, function (e) { self.postMessage({ t: "load-error", message: String(e && e.message || e) }); });
  self.onmessage = function (ev) {
    var m = ev.data || {};
    var reply = function (p) { p.then(function (v) { self.postMessage({ t: "ok", id: m.id, v: v }); }, function (e) { self.postMessage({ t: "err", id: m.id, message: String(e && e.message || e) }); }); };
    if (m.t === "setup") reply(loaded.then(function () { return api.setupMixTunnel(m.opts); }).then(function () { if (!debug) inst.setDebugLogging(false); return api.getTunnelState(); }));
    else if (m.t === "fetch") reply(loaded.then(function () { return api.mixFetch(m.url, m.init); }));
    else if (m.t === "state") reply(loaded.then(function () { return api.getTunnelState(); }));
    else if (m.t === "close") reply(loaded.then(function () { return api.disconnectMixTunnel(); }));
  };
})();
`;

let workerUrl: Promise<string> | undefined;

/** The dedicated worker's script: the factory, then WORKER_MAIN. */
function dedicatedWorkerUrl(): Promise<string> {
  return (workerUrl ??= rawWorkerSource().then((raw) => URL.createObjectURL(new Blob([transformWorkerSource(raw), WORKER_MAIN], { type: "text/javascript" }))));
}

/** A client in its own dedicated Web Worker; close() terminates the worker (and so everything the client had). */
export async function workerClient(base: BaseSetup, debug = false, loadTimeoutMs = 60_000): Promise<TunnelClient> {
  const url = await dedicatedWorkerUrl();
  const worker = new Worker(url, { name: debug ? "snap-nym?debug=1" : "snap-nym" });
  let info: ClientInfo = { stage: "start" };
  let nextId = 0;
  const calls = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
  let closed = false;
  let failure: Error | undefined;
  const loaded = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`The Nym client didn't load within ${Math.round(loadTimeoutMs / 1000)} s.`)), loadTimeoutMs);
    worker.addEventListener("message", (ev: MessageEvent) => {
      const m = ev.data as { t: string; id?: number; v?: unknown; message?: string; line?: string };
      if (m.t === "loaded") {
        clearTimeout(timer);
        resolve();
      } else if (m.t === "load-error") {
        clearTimeout(timer);
        reject(new Error(m.message));
      } else if (m.t === "log" && m.line) info = readLogLine(info, m.line);
      else if ((m.t === "ok" || m.t === "err") && m.id !== undefined) {
        const c = calls.get(m.id);
        calls.delete(m.id);
        if (m.t === "ok") c?.resolve(m.v);
        else c?.reject(new Error(m.message));
      }
    });
    worker.addEventListener("error", (ev) => {
      failure = new Error(`The Nym client stopped: ${(ev as ErrorEvent).message ?? "error"}`);
      clearTimeout(timer);
      reject(failure);
      for (const c of calls.values()) c.reject(failure);
      calls.clear();
    });
  });
  // A client that never loaded is of no use: its worker goes now rather than live on with nobody to close it.
  loaded.catch(() => {
    closed = true;
    worker.terminate();
  });
  const call = <T>(msg: Record<string, unknown>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (closed || failure) return reject(failure ?? new Error("The Nym client is closed."));
      const id = ++nextId;
      calls.set(id, { resolve: resolve as (v: unknown) => void, reject });
      worker.postMessage({ ...msg, id });
    });
  await loaded;
  return {
    async setup(opts) {
      const s = await call<{ state: string; reason?: unknown }>({ t: "setup", opts: { ...base, ...opts, debug: true } });
      if (s?.state !== "ready") throw new Error(`The Nym tunnel is ${s?.state ?? "unknown"} after setup.`);
      info = { ...info, stage: "ready", exit: opts.preferredIpr ?? info.exit };
    },
    fetch: (req) => call<WireResponse>({ t: "fetch", url: req.url, init: initOf(req) }),
    async alive() {
      try {
        return (await call<{ state: string }>({ t: "state" })).state === "ready";
      } catch {
        return false;
      }
    },
    info: () => info,
    close() {
      if (closed) return;
      void Promise.race([call({ t: "close" }), new Promise((r) => setTimeout(r, 1_000))])
        .catch(() => {})
        .finally(() => {
          closed = true;
          worker.terminate();
          const e = new Error("The Nym client is closed.");
          for (const c of calls.values()) c.reject(e);
          calls.clear();
        });
    },
  };
}

// ---- Identities ----------------------------------------------------------------------------------------------------

/** A Web Lock per identity, held while a client uses it: no other tab's tunnel (one that can't share) takes it too. */
export function claimIdentity(id: string): Promise<(() => void) | null> {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks;
  if (!locks) return Promise.resolve(() => {});
  return new Promise((resolve) => {
    void locks
      .request(`snap-nym-identity:${id}`, { ifAvailable: true }, (lock) => {
        if (!lock) {
          resolve(null);
          return undefined;
        }
        return new Promise<void>((release) => resolve(() => release()));
      })
      .catch(() => resolve(() => {}));
  });
}

/**
 * A dropped identity's storage (its keys and gateway registration in IndexedDB). Only while no client anywhere on this
 * site holds it (its Web Lock is free): another tab's own keeper, or a second hub after a deploy, may still use it.
 */
export function forgetIdentity(id: string) {
  const idb = globalThis.indexedDB as (IDBFactory & { databases?: () => Promise<{ name?: string }[]> }) | undefined;
  if (!idb?.databases) return;
  const drop = () =>
    idb
      .databases()
      .then((list) => {
        for (const d of list) if (d.name && d.name.includes(id)) idb.deleteDatabase(d.name);
      })
      .catch(() => undefined);
  const locks = (globalThis.navigator as Navigator | undefined)?.locks;
  if (!locks) return void drop();
  // Its own client's lock is released just before this is called, and a release lands a moment later: ask again a
  // few times before deciding someone else holds it.
  const attempt = (left: number) =>
    void locks
      .request(`snap-nym-identity:${id}`, { ifAvailable: true }, (lock) => {
        if (lock) return drop();
        if (left > 0) setTimeout(() => attempt(left - 1), 1_000);
        return undefined;
      })
      .catch(() => undefined);
  attempt(3);
}
