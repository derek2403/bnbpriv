// Reconnecting the Nym tunnel in the page, without a reload. Pure: no imports, no network, no timers of its own
// unless given (the unit tests drive it with a fake tunnel: utils/test/nym-reconnect.test.ts). nym/tunnel.ts plugs the
// real mix-fetch client into it.
//
// The rules:
// - A connection attempt is one Nym client: it connects (a gateway and an exit), then must prove its exit forwards (the
//   first answer through it). Up to MAX_ATTEMPTS attempts in a row, with a growing wait between them; each attempt
//   after the first starts a new client first (restart: a new identity, so a new gateway and exit). When they all
//   fail, the state is "failed" and the app shows "Couldn't reach the mixnet" with Try again (retry()).
// - A working connection that stops answering (lost()) starts a new series of attempts at once: requests that arrive
//   meanwhile wait for the next connection instead of failing. Writes still in flight on the old one get a short while
//   to finish before it is torn down.
// - Each connection is a generation. A request in flight on a generation that is torn down (or whose exit never
//   proved it forwards) fails with a TunnelResetError. A read is then sent once more, on the next connection. A write
//   is never sent again: it fails, saying it may have gone through, because it was handed to the old connection.
// - A write only ever goes out on a connection that has proved its exit forwards; one that never found such a
//   connection fails saying nothing was sent.

export type FetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** No working mixnet connection. Never retried in the clear. */
export class TunnelError extends Error {
  override name = "TunnelError";
}

/**
 * The connection a request was using was replaced (its exit stopped forwarding, or never did). `sent`: the request had
 * been handed to that connection, so a write may have gone through.
 */
export class TunnelResetError extends TunnelError {
  override name = "TunnelResetError";
  readonly sent: boolean;
  constructor(message: string, sent: boolean) {
    super(message);
    this.sent = sent;
  }
}

/** What the app says while a new route is set up. */
export const RECONNECTING_TEXT = "Reconnecting to the mixnet…";
/** The state's error once every attempt failed (the banner adds Try again). */
export const UNREACHABLE_TEXT = "Couldn't reach the mixnet.";
/** A read that couldn't go out: every attempt failed. */
export const READ_UNREACHABLE_TEXT = "Couldn't reach the mixnet. Try again.";
/** A write that never went out: no connection proved its exit forwards. */
export const WRITE_NOT_SENT_TEXT = "Couldn't reach the mixnet, so nothing was sent. Try again.";
/** A write in flight when its connection was torn down: it may have gone through. */
export const WRITE_MAYBE_SENT_TEXT = "The mixnet connection dropped while this was being sent, so it may have gone through. Check before sending it again.";

export const MAX_ATTEMPTS = 3;
/** The wait before attempt n of a series (n = 1, 2, 3...): none for the first, then 2 s, then 6 s, plus up to a quarter. */
export const BACKOFF_MS: readonly number[] = [0, 2_000, 6_000];
/** Writes in flight on a lost connection get this long to finish before it is torn down. */
export const WRITE_HOLD_MS = 30_000;

export type SupervisorStatus = "idle" | "connecting" | "ready" | "reconnecting" | "failed";

export interface SupervisorState {
  status: SupervisorStatus;
  /** The attempt under way (or the last one) in the current series: 1 to maxAttempts; 0 before the first. */
  attempt: number;
  /** The connection's generation once one has connected (1, 2...); 0 before. */
  generation: number;
  /** A new route is being set up after a connection dropped or an attempt failed. */
  reconnecting: boolean;
  /** Set when failed: UNREACHABLE_TEXT. */
  error?: string;
  /** The last attempt's failure, for the routing report. */
  cause?: unknown;
}

export interface AttemptContext {
  /** 1-based, within the current series. */
  readonly n: number;
  /** True once this attempt is no longer wanted (a newer series started). */
  readonly cancelled: boolean;
  /**
   * Call once the client has connected, before its exit has proved anything: requests waiting for a connection go out
   * on `fetch` now (the first answer to one of them is the proof). Returns the generation's number.
   */
  connected(fetch: FetchFn): number;
}

export interface SupervisorOptions {
  /** One attempt: connect, call ctx.connected(fetch), resolve once an answer came back through it; reject if not. */
  open(ctx: AttemptContext): Promise<void>;
  /** A fresh client before every attempt after the first on this page (e.g. a new worker with a new identity). */
  restart?(): Promise<void>;
  /** Whether restart() can work here; without it, the first failure is final (the app may reload instead). */
  canRestart?(): boolean;
  maxAttempts?: number;
  /** The wait before attempt `n` (n >= 2). */
  backoffMs?(n: number): number;
  writeHoldMs?: number;
  sleep?(ms: number): Promise<void>;
  /** Checked before each attempt: false stops the series (e.g. the mode no longer uses Nym). */
  shouldContinue?(): boolean;
  onChange?(state: SupervisorState): void;
}

interface Generation {
  id: number;
  fetch: FetchFn;
  /** Rejects with a TunnelResetError when the generation is torn down. */
  dead: Promise<never>;
  killed: boolean;
  proven: boolean;
  writes: number;
  idle: Array<() => void>;
  kill(e: TunnelResetError): void;
}

interface Deferred<T> {
  promise: Promise<T>;
  settled: boolean;
  resolve(v: T): void;
  reject(e: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  promise.catch(() => {});
  const d: Deferred<T> = {
    promise,
    settled: false,
    resolve: (v) => {
      if (d.settled) return;
      d.settled = true;
      resolve(v);
    },
    reject: (e) => {
      if (d.settled) return;
      d.settled = true;
      reject(e);
    },
  };
  return d;
}

/** Rejects as soon as `signal` aborts. */
export function abortable<T>(work: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export interface SendOptions {
  /** Changes something (a transaction, an upload): only on a proven connection, never sent twice. */
  write: boolean;
  signal?: AbortSignal | null;
}

export interface Supervisor {
  getState(): SupervisorState;
  /** Starts the first series if nothing has started yet. */
  start(): void;
  /** Resolves with a fetch on a connection whose exit has answered; rejects once every attempt failed. */
  ready(): Promise<FetchFn>;
  /** Resolves with a fetch on a connection as soon as it connects (proved or not); rejects once every attempt failed. */
  connected(): Promise<FetchFn>;
  /**
   * `work` (a request already sent on generation `generation`) failing with a TunnelResetError if that connection is
   * torn down first. A promise from a generation that is no longer current fails at once.
   */
  guard<T>(generation: number, work: Promise<T>): Promise<T>;
  /**
   * One request through the tunnel: `run(fetch, generation)` sends it. A read waits for a connection and, if that
   * connection is torn down under it, is sent once more on the next one. A write waits for a proven connection and is
   * never sent twice.
   */
  send(run: (fetch: FetchFn, generation: number) => Promise<Response>, opts: SendOptions): Promise<Response>;
  /** A working connection stopped answering: set up a new one. `generation` (if given) must still be the current one. */
  lost(cause?: unknown, generation?: number): void;
  /** The user's Try again once failed (or a first start): a new series of attempts. Returns whether one started. */
  retry(): boolean;
  /** The current generation's number, if one has connected and is still alive. */
  currentGeneration(): number | undefined;
}

export function createSupervisor(o: SupervisorOptions): Supervisor {
  const max = Math.max(1, o.maxAttempts ?? MAX_ATTEMPTS);
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const backoff = o.backoffMs ?? ((n: number) => {
    const base = BACKOFF_MS[Math.min(n - 1, BACKOFF_MS.length - 1)] ?? 0;
    return base + Math.random() * base * 0.25;
  });
  const holdMs = o.writeHoldMs ?? WRITE_HOLD_MS;
  const canRestart = () => (o.restart ? (o.canRestart?.() ?? true) : false);

  let state: SupervisorState = { status: "idle", attempt: 0, generation: 0, reconnecting: false };
  let current: Generation | undefined;
  let nextId = 0;
  /** Bumped by every new series: an older series' loop stops at its next step. */
  let series = 0;
  /** A client has been set up on this page: the next attempt needs a fresh one (restart). */
  let opened = false;
  let waitConnected = deferred<Generation>();
  let waitReady = deferred<Generation>();

  const set = (p: Partial<SupervisorState>) => {
    state = { ...state, ...p };
    o.onChange?.(state);
  };

  /** New waiters for the next connection (the old ones were settled with a connection that is gone, or a failure). */
  function renewWaiters() {
    if (waitConnected.settled) waitConnected = deferred();
    if (waitReady.settled) waitReady = deferred();
  }

  function makeGeneration(fetch: FetchFn): Generation {
    let reject!: (e: unknown) => void;
    const dead = new Promise<never>((_, rej) => (reject = rej));
    dead.catch(() => {});
    const g: Generation = {
      id: ++nextId,
      fetch,
      dead,
      killed: false,
      proven: false,
      writes: 0,
      idle: [],
      kill(e) {
        if (g.killed) return;
        g.killed = true;
        reject(e);
        for (const f of g.idle.splice(0)) f();
      },
    };
    return g;
  }

  function startSeries(reconnecting: boolean) {
    const my = ++series;
    renewWaiters();
    set({ status: reconnecting ? "reconnecting" : "connecting", attempt: 0, reconnecting, error: undefined, cause: undefined });
    void run(my, reconnecting);
  }

  async function run(my: number, reconnecting: boolean) {
    let cause: unknown;
    for (let n = 1; n <= max; n++) {
      if (my !== series) return;
      if (o.shouldContinue && !o.shouldContinue()) break;
      if (opened) {
        if (!canRestart()) break;
        const wait = n > 1 ? backoff(n) : 0;
        if (wait > 0) await sleep(wait);
        if (my !== series) return;
        try {
          await o.restart!();
        } catch (e) {
          cause = e;
          break;
        }
        if (my !== series) return;
      }
      opened = true;
      set({ status: reconnecting ? "reconnecting" : "connecting", attempt: n, reconnecting });
      let gen: Generation | undefined;
      const ctx: AttemptContext = {
        n,
        get cancelled() {
          return my !== series;
        },
        connected(fetch) {
          if (gen) return gen.id;
          gen = makeGeneration(fetch);
          if (my !== series) {
            gen.kill(new TunnelResetError(RECONNECTING_TEXT, false));
            return gen.id;
          }
          current = gen;
          set({ generation: gen.id });
          waitConnected.resolve(gen);
          return gen.id;
        },
      };
      try {
        await o.open(ctx);
        if (!gen) throw new TunnelError("The Nym client didn't connect.");
        if (my !== series) {
          gen.kill(new TunnelResetError(RECONNECTING_TEXT, false));
          return;
        }
        gen.proven = true;
        waitConnected.resolve(gen);
        waitReady.resolve(gen);
        set({ status: "ready", attempt: n, generation: gen.id, reconnecting: false, error: undefined, cause: undefined });
        return;
      } catch (e) {
        cause = e;
        // Reads sent on it while it was proving itself fail now and go again on the next one.
        gen?.kill(new TunnelResetError(RECONNECTING_TEXT, true));
        if (current === gen) current = undefined;
        renewWaiters();
        if (my !== series) return;
        reconnecting = true;
      }
    }
    if (my !== series) return;
    const failure = new TunnelError(READ_UNREACHABLE_TEXT);
    waitConnected.reject(failure);
    waitReady.reject(failure);
    set({ status: "failed", reconnecting: false, error: UNREACHABLE_TEXT, cause });
  }

  /** The next live connection, from `which` waiter (skips one that died while the waiter still held it). */
  async function nextGeneration(which: "connected" | "ready"): Promise<Generation> {
    for (;;) {
      const d = which === "ready" ? waitReady : waitConnected;
      const g = await d.promise;
      if (!g.killed) return g;
      // The waiter still holds a connection that is gone (not renewed yet): wait for the next one.
      if (which === "ready" && waitReady === d) waitReady = deferred();
      if (which === "connected" && waitConnected === d) waitConnected = deferred();
    }
  }

  function start() {
    if (state.status === "idle") startSeries(false);
  }

  function guard<T>(generation: number, work: Promise<T>): Promise<T> {
    const g = current;
    if (!g || g.id !== generation) {
      work.catch(() => {});
      return Promise.reject(new TunnelResetError(RECONNECTING_TEXT, true));
    }
    return Promise.race([work, g.dead]);
  }

  async function send(runRequest: (fetch: FetchFn, generation: number) => Promise<Response>, opts: SendOptions): Promise<Response> {
    start();
    if (opts.write) {
      let g: Generation;
      try {
        g = await abortable(nextGeneration("ready"), opts.signal);
      } catch (e) {
        if (e instanceof TunnelError) throw new TunnelError(WRITE_NOT_SENT_TEXT);
        throw e;
      }
      g.writes++;
      try {
        return await abortable(Promise.race([runRequest(g.fetch, g.id), g.dead]), opts.signal);
      } catch (e) {
        if (e instanceof TunnelResetError) throw new TunnelResetError(WRITE_MAYBE_SENT_TEXT, true);
        throw e;
      } finally {
        g.writes--;
        if (g.writes === 0) for (const f of g.idle.splice(0)) f();
      }
    }
    let retried = false;
    for (;;) {
      const g = await abortable(nextGeneration("connected"), opts.signal);
      try {
        return await abortable(Promise.race([runRequest(g.fetch, g.id), g.dead]), opts.signal);
      } catch (e) {
        // Only a request whose connection was torn down under it goes again, once, and never once its caller gave up.
        if (!(e instanceof TunnelResetError) || retried || opts.signal?.aborted) throw e;
        retried = true;
      }
    }
  }

  function lost(cause?: unknown, generation?: number) {
    const g = current;
    if (!g || g.killed || !g.proven || state.status !== "ready") return;
    if (generation !== undefined && generation !== g.id) return;
    const my = ++series;
    // Requests from now on wait for the next connection.
    renewWaiters();
    set({ status: "reconnecting", attempt: 0, reconnecting: true, error: undefined, cause });
    void (async () => {
      if (g.writes > 0) await Promise.race([new Promise<void>((r) => g.idle.push(r)), sleep(holdMs)]);
      if (my !== series) return;
      g.kill(new TunnelResetError(RECONNECTING_TEXT, true));
      if (current === g) current = undefined;
      await run(my, true);
    })();
  }

  function retry(): boolean {
    if (state.status === "idle") {
      startSeries(false);
      return true;
    }
    if (state.status !== "failed") return false;
    startSeries(true);
    return true;
  }

  return {
    getState: () => state,
    start,
    ready: () => {
      start();
      return nextGeneration("ready").then((g) => g.fetch);
    },
    connected: () => {
      start();
      return nextGeneration("connected").then((g) => g.fetch);
    },
    guard,
    send,
    lost,
    retry,
    currentGeneration: () => (current && !current.killed ? current.id : undefined),
  };
}

/** The parts of the tunnel state (nym/tunnel.ts TunnelState) the network bar reads. */
export interface BarTunnel {
  phase: "idle" | "connecting" | "probing" | "ready" | "failed";
  reconnecting?: boolean;
  reloading?: boolean;
}

/**
 * What the network bar (NetworkBanner.tsx) shows: nothing, "Reconnecting to the mixnet…", or "Couldn't reach the
 * mixnet." with Try again ("down"). Only live and outside Fast; in Balanced only once an account's request needed the
 * tunnel and couldn't get through after every attempt (`needed`, which stays set while the user's Try again runs).
 */
export function networkBar(t: BarTunnel, o: { live: boolean; mode: "balanced" | "maximum" | "fast"; needed: boolean }): "none" | "reconnecting" | "down" {
  if (!o.live || o.mode === "fast" || (o.mode === "balanced" && !o.needed)) return "none";
  if (t.phase === "failed") return t.reloading ? "none" : "down";
  if (t.reconnecting && t.phase !== "ready" && t.phase !== "idle") return "reconnecting";
  return "none";
}
