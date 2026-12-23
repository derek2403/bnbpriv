// A new Nym client in the same page, without a reload. Pure: no imports (unit-tested with a fake Worker:
// utils/test/nym-reconnect.test.ts).
//
// What mix-fetch 3.1.2 allows: its tunnel lives in @nymproject/mix-tunnel 0.3.7, which spawns ONE Web Worker per page
// (a blob: script with smolmix-wasm inlined) and keeps it in a module-level singleton. setupMixTunnel() on that worker
// is idempotent (a second call with a new clientId does nothing new), and after disconnectMixTunnel() "the WASM is
// unusable until page reload". Neither package exports a way to drop the singleton or to make a second worker.
//
// The workaround: the library creates its worker with the page's global `Worker` constructor, synchronously inside the
// first setupMixTunnel() call. For that one call, `Worker` is swapped for SwappableWorker, which spawns the real worker
// and stands in for it towards the library (it is the endpoint the library's Comlink talks to). restart() terminates
// the real worker (its gateway connection and wasm go with it) and spawns a new one from the same script; the library's
// handle and `mixFetch` keep working and now reach the new worker, whose wasm is fresh, so setupMixTunnel() sets up a
// whole new client (a new identity, gateway and exit). Messages posted while the new worker loads wait until it says
// "Loaded" (its handler only exists from then on), and that Loaded message is not passed on. Calls that were in flight
// on the old worker never answer: nym/reconnect.ts fails them (TunnelResetError) and sends reads again.
//
// If a future version creates its worker some other way, nothing is captured: canRestart() is then false and the app
// falls back to reloading the page on Try again (nym/tunnel.ts).

type WorkerCtor = new (url: string | URL, options?: WorkerOptions) => Worker;
type PostArgs = [message: unknown, transfer?: Transferable[] | StructuredSerializeOptions];

/** The worker announces it is ready with { kind: "Loaded" } (mix-tunnel's EventKinds.Loaded). */
const isLoaded = (data: unknown) => !!data && typeof data === "object" && (data as { kind?: unknown }).kind === "Loaded";

export class SwappableWorker extends EventTarget {
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onmessageerror: ((ev: MessageEvent) => void) | null = null;
  /** How many workers this stand-in has started (1 after construction). */
  spawned = 0;
  /**
   * The first worker said "Loaded", so the library holds a working handle to this stand-in. Until then a restart can't
   * help: if that first load failed, the library keeps the failure for the page (its handle promise rejected).
   */
  loaded = false;
  private readonly Native: WorkerCtor;
  private readonly url: string | URL;
  private readonly options: WorkerOptions | undefined;
  private real: Worker;
  /** Messages posted while a restarted worker loads (null when it is ready). */
  private queue: PostArgs[] | null = null;
  private restarting: { resolve: () => void; reject: (e: unknown) => void } | null = null;

  constructor(Native: WorkerCtor, url: string | URL, options?: WorkerOptions) {
    super();
    this.Native = Native;
    this.url = url;
    this.options = options;
    this.real = this.spawn();
  }

  private spawn(): Worker {
    const w = new this.Native(this.url, this.options);
    this.spawned++;
    w.addEventListener("message", (ev) => this.fromReal(w, ev as MessageEvent));
    w.addEventListener("messageerror", (ev) => {
      if (w !== this.real) return;
      const e = new MessageEvent("messageerror", { data: (ev as MessageEvent).data });
      this.onmessageerror?.(e);
      this.dispatchEvent(e);
    });
    w.addEventListener("error", (ev) => {
      if (w !== this.real) return;
      if (this.restarting) {
        const r = this.restarting;
        this.restarting = null;
        r.reject(new Error(`The new Nym worker failed to start: ${(ev as ErrorEvent).message ?? "error"}`));
        return;
      }
      const e = new Event("error");
      this.onerror?.(e);
      this.dispatchEvent(e);
    });
    return w;
  }

  private fromReal(w: Worker, ev: MessageEvent) {
    if (w !== this.real) return;
    if (isLoaded(ev.data)) this.loaded = true;
    if (this.queue && isLoaded(ev.data)) {
      // A restarted worker is ready: what was posted meanwhile goes now; its Loaded isn't news to the library.
      const q = this.queue;
      this.queue = null;
      for (const [message, transfer] of q) this.post(w, message, transfer);
      const r = this.restarting;
      this.restarting = null;
      r?.resolve();
      return;
    }
    const e = new MessageEvent("message", { data: ev.data });
    this.onmessage?.(e);
    this.dispatchEvent(e);
  }

  private post(w: Worker, message: unknown, transfer?: Transferable[] | StructuredSerializeOptions) {
    if (transfer === undefined) w.postMessage(message);
    else w.postMessage(message, transfer as Transferable[]);
  }

  postMessage(message: unknown, transfer?: Transferable[] | StructuredSerializeOptions): void {
    if (this.queue) this.queue.push([message, transfer]);
    else this.post(this.real, message, transfer);
  }

  terminate(): void {
    this.real.terminate();
  }

  /**
   * Ends the current worker (and so its Nym client) and starts a new one from the same script. Resolves once the new
   * one has loaded; rejects if it fails to, or after `timeoutMs`.
   */
  restart(timeoutMs = 60_000): Promise<void> {
    this.restarting?.reject(new Error("restarted again"));
    this.real.terminate();
    this.queue = [];
    const done = new Promise<void>((resolve, reject) => (this.restarting = { resolve, reject }));
    this.real = this.spawn();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`The new Nym worker didn't load within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
    });
    return Promise.race([done, timeout]).finally(() => clearTimeout(timer));
  }
}

/**
 * Runs `start` with the global `Worker` replaced, for its synchronous part only, by one that returns a SwappableWorker;
 * returns `start`'s result and the worker it created, if it created one.
 */
export function captureWorker<T>(start: () => T, scope: { Worker?: unknown } = globalThis as { Worker?: unknown }): { result: T; worker: SwappableWorker | undefined } {
  const Native = scope.Worker as WorkerCtor | undefined;
  if (typeof Native !== "function") return { result: start(), worker: undefined };
  let worker: SwappableWorker | undefined;
  // A constructor that returns another object: `new Worker(url)` gives the stand-in.
  const Capturing = function CapturingWorker(url: string | URL, options?: WorkerOptions) {
    const w = new SwappableWorker(Native, url, options);
    worker ??= w;
    return w;
  } as unknown as WorkerCtor;
  scope.Worker = Capturing;
  try {
    return { result: start(), worker };
  } finally {
    if (scope.Worker === Capturing) scope.Worker = Native;
  }
}
