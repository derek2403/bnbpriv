// The messages between the pages and the tunnel's keeper (nym/hostCore.ts), over a MessagePort: a SharedWorker's port
// when every tab shares one tunnel (nym/hub.worker.ts), or a MessageChannel inside the page when it can't share. Pure:
// no imports but types (unit-tested with Node's MessageChannel: utils/test/nym-host.test.ts).
import type { HostConfig, HostMemory, HostState, TunnelHost, WireError, WireRequest, WireResponse } from "./hostCore";

/** What a page tells the keeper when it connects: what it remembers, what to ask, and the clients' setup options. */
export type HelloConfig = HostConfig & { setup?: Record<string, unknown>; debug?: boolean };

/** What a page asks for. */
export type ToHost =
  | { t: "hello"; memory: HostMemory; config: HelloConfig }
  | { t: "start" }
  | { t: "send"; id: number; req: WireRequest; write: boolean }
  | { t: "cancel"; id: number }
  | { t: "retry" }
  | { t: "replace"; reason: string; hard: boolean }
  | { t: "configure"; config: Partial<HostConfig> }
  | { t: "echo" }
  | { t: "bye" };

export interface OwnRequestEntry {
  host: string;
  path: string;
  method: string;
  ms: number;
  ok: boolean;
  status?: number;
  error?: string;
  kind: "probe" | "keepalive" | "warm" | "echo";
}

/** What the keeper tells the pages. */
export type FromHost =
  | { t: "welcome"; state: HostState; shared: boolean; clients: number }
  | { t: "state"; state: HostState; clients: number }
  | { t: "memory"; memory: HostMemory }
  | { t: "res"; id: number; res: WireResponse }
  | { t: "err"; id: number; error: WireError }
  | { t: "own"; entry: OwnRequestEntry };

/** The part of MessagePort the relay uses (Node's and the browser's both fit). */
export interface PortLike {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (ev: { data: unknown }) => void): void;
  start?(): void;
  close?(): void;
}

export interface Relay {
  /** A page connected (a SharedWorker's connect event, or the page's own channel). */
  connect(port: PortLike): void;
  /** The keeper's events, to pass on to every page. */
  state(s: HostState): void;
  memory(m: HostMemory): void;
  own(entry: OwnRequestEntry): void;
  /** How many pages are connected. */
  clients(): number;
}

/**
 * One keeper for every page that connects. `makeHost` runs on the first hello (with that page's memory and config);
 * later pages share it, and their hello only adds what they know (config).
 */
export function createRelay(makeHost: (first: { memory: HostMemory; config: HelloConfig }) => TunnelHost, shared: boolean): Relay {
  let host: TunnelHost | undefined;
  const ports = new Set<PortLike>();
  const post = (port: PortLike, m: FromHost) => {
    try {
      port.postMessage(m);
    } catch {
      ports.delete(port);
    }
  };
  const all = (m: FromHost) => {
    for (const p of [...ports]) post(p, m);
  };
  let lastState: HostState | undefined;

  function connect(port: PortLike) {
    /** This page's requests by its own id (another page uses the same numbers). */
    const mine = new Map<number, string>();
    let tag = `${Math.random().toString(36).slice(2)}:`;
    port.addEventListener("message", (ev) => {
      const m = ev.data as ToHost;
      if (!m || typeof m !== "object") return;
      switch (m.t) {
        case "hello": {
          ports.add(port);
          if (!host) host = makeHost({ memory: m.memory, config: m.config });
          else host.configure(m.config);
          post(port, { t: "welcome", state: host.getState(), shared, clients: ports.size });
          // Every page learns there is one more.
          if (lastState) all({ t: "state", state: lastState, clients: ports.size });
          break;
        }
        case "start":
          host?.start();
          break;
        case "send": {
          if (!host) return post(port, { t: "err", id: m.id, error: { name: "TunnelError", message: "Not connected to the tunnel." } });
          const key = tag + m.id;
          mine.set(m.id, key);
          host.send(m.req, { write: m.write, id: key }).then(
            (res) => {
              mine.delete(m.id);
              post(port, { t: "res", id: m.id, res });
            },
            (e: unknown) => {
              mine.delete(m.id);
              const wire = (e as { wire?: WireError }).wire ?? { name: "Error" as const, message: e instanceof Error ? e.message : String(e) };
              post(port, { t: "err", id: m.id, error: wire });
            },
          );
          break;
        }
        case "cancel": {
          const key = mine.get(m.id);
          if (key) host?.cancel(key);
          break;
        }
        case "retry":
          host?.retry();
          break;
        case "replace":
          host?.replace(m.reason, m.hard);
          break;
        case "configure":
          host?.configure(m.config);
          break;
        case "echo":
          host?.askEcho();
          break;
        case "bye":
          // Its requests that haven't gone out yet are dropped; the ones on their way run on.
          for (const key of mine.values()) host?.cancel(key);
          mine.clear();
          ports.delete(port);
          tag = `${Math.random().toString(36).slice(2)}:`;
          if (lastState) all({ t: "state", state: lastState, clients: ports.size });
          break;
      }
    });
    port.start?.();
  }

  return {
    connect,
    state(s) {
      lastState = s;
      all({ t: "state", state: s, clients: ports.size });
    },
    memory: (m) => all({ t: "memory", memory: m }),
    own: (entry) => all({ t: "own", entry }),
    clients: () => ports.size,
  };
}

// ---- The page's side --------------------------------------------------------------------------------------------

export interface PortClient {
  /** Resolves with the keeper's welcome (its state, whether it is shared, how many pages use it). */
  welcome: Promise<{ state: HostState; shared: boolean; clients: number }>;
  /** One request; rejects with an Error carrying `wire` (the keeper's WireError) when the tunnel couldn't carry it. */
  send(req: WireRequest, write: boolean, signal?: AbortSignal | null): Promise<WireResponse>;
  post(m: ToHost): void;
  /** Tells the keeper this page is gone (its requests that haven't left are dropped). */
  bye(): void;
}

export interface PortClientEvents {
  state?(s: HostState, clients: number): void;
  memory?(m: HostMemory): void;
  own?(e: OwnRequestEntry): void;
}

/** A page's end of the port: sends hello at once, then requests; passes the keeper's events on. */
export function createPortClient(port: PortLike, hello: { memory: HostMemory; config: HelloConfig }, on: PortClientEvents = {}): PortClient {
  let nextId = 0;
  const calls = new Map<number, { resolve: (r: WireResponse) => void; reject: (e: unknown) => void }>();
  let welcomed!: (w: { state: HostState; shared: boolean; clients: number }) => void;
  const welcome = new Promise<{ state: HostState; shared: boolean; clients: number }>((r) => (welcomed = r));
  port.addEventListener("message", (ev) => {
    const m = ev.data as FromHost;
    if (!m || typeof m !== "object") return;
    switch (m.t) {
      case "welcome":
        welcomed({ state: m.state, shared: m.shared, clients: m.clients });
        on.state?.(m.state, m.clients);
        break;
      case "state":
        on.state?.(m.state, m.clients);
        break;
      case "memory":
        on.memory?.(m.memory);
        break;
      case "own":
        on.own?.(m.entry);
        break;
      case "res": {
        const c = calls.get(m.id);
        calls.delete(m.id);
        c?.resolve(m.res);
        break;
      }
      case "err": {
        const c = calls.get(m.id);
        calls.delete(m.id);
        c?.reject(Object.assign(new Error(m.error.message), { name: m.error.name, wire: m.error }));
        break;
      }
    }
  });
  port.start?.();
  const post = (m: ToHost) => port.postMessage(m);
  post({ t: "hello", memory: hello.memory, config: hello.config });
  return {
    welcome,
    post,
    send(req, write, signal) {
      return new Promise<WireResponse>((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason);
        const id = ++nextId;
        const onAbort = () => {
          // Not sent yet: dropped there. Already on its way: it runs on, its answer is ignored.
          post({ t: "cancel", id });
          calls.delete(id);
          reject(signal!.reason);
        };
        calls.set(id, {
          resolve: (r) => (signal?.removeEventListener("abort", onAbort), resolve(r)),
          reject: (e) => (signal?.removeEventListener("abort", onAbort), reject(e)),
        });
        signal?.addEventListener("abort", onAbort, { once: true });
        post({ t: "send", id, req, write });
      });
    },
    bye() {
      post({ t: "bye" });
      const e = Object.assign(new Error("This page left the tunnel."), { name: "TunnelError" });
      for (const c of calls.values()) c.reject(e);
      calls.clear();
    },
  };
}

/**
 * Whether a page can share the site's one tunnel (a SharedWorker hub): the browser has SharedWorker, and it is the web
 * or mobile site (an extension page, chrome-extension:, keeps its own). `forcePage` is a test switch.
 */
export function canShare(env: { SharedWorker?: unknown; protocol?: string; forcePage?: boolean }): boolean {
  if (env.forcePage) return false;
  if (typeof env.SharedWorker !== "function") return false;
  return env.protocol === "https:" || env.protocol === "http:";
}
