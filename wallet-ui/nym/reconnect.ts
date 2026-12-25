// The words and errors of reconnecting to the mixnet, and what the network bar shows. Pure: no imports (unit-tested in
// utils/test/nym-host.test.ts). The rules themselves (connecting early, keepalive checks, replacing a dead exit beside
// the old connection, sending a cut-off read once more, never a write) live in the tunnel's keeper, nym/hostCore.ts,
// which repeats these texts (it has no imports either; the test checks they match).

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

/** A wait for the tunnel to connect ran out (whenConnected, ensureTunnel): the read fails and the screen offers Try again. */
export const CONNECT_TIMEOUT_TEXT = "The mixnet took too long to connect. Try again.";

export const MAX_ATTEMPTS = 3;

/** The parts of the tunnel state a wait looks at. */
export interface WaitTunnel {
  phase: "idle" | "connecting" | "probing" | "ready" | "failed";
  retrying?: boolean;
  attempt?: number;
}

/** What counts as the keeper making progress: a new phase or a new attempt restarts a wait's limit. */
export const tunnelProgress = (s: WaitTunnel) => `${s.phase}/${s.attempt ?? 0}`;

/**
 * Resolves once the tunnel's state passes `ok`. Rejects with a TunnelError once every attempt failed (READ_UNREACHABLE_TEXT),
 * or once `timeoutMs` has passed with no progress (CONNECT_TIMEOUT_TEXT): nothing waits on the tunnel for ever, so a
 * read shows its error and Try again instead of spinning. Progress (a new phase or attempt, `progress`) restarts the
 * limit, so a slow but working connect isn't cut off a moment before it succeeds; the keeper's attempts are bounded,
 * so the wait is too. `firstMs`: the first window, if shorter (time already spent). `timeoutMs` 0 or Infinity: no limit.
 */
export function untilTunnel<S extends WaitTunnel>(
  get: () => S,
  subscribe: (listener: () => void) => () => void,
  ok: (s: S) => boolean,
  timeoutMs: number,
  opts: { progress?: (s: S) => string; firstMs?: number } = {},
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let done = false;
    let unsubscribe: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limited = timeoutMs > 0 && Number.isFinite(timeoutMs);
    let mark = opts.progress?.(get());
    const finish = (error?: Error) => {
      if (done) return;
      done = true;
      unsubscribe?.();
      if (timer !== undefined) clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    const arm = (ms: number) => {
      if (!limited) return;
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => finish(new TunnelError(CONNECT_TIMEOUT_TEXT)), Math.max(1, ms));
    };
    const check = () => {
      const s = get();
      if (ok(s)) return finish();
      if (s.phase === "failed" && !s.retrying) return finish(new TunnelError(READ_UNREACHABLE_TEXT));
      const next = opts.progress?.(s);
      if (next !== mark && timer !== undefined) {
        mark = next;
        arm(timeoutMs);
      }
    };
    check();
    if (done) return;
    arm(opts.firstMs ?? timeoutMs);
    unsubscribe = subscribe(check);
    if (done) unsubscribe();
  });
}

/** The parts of the tunnel state (nym/tunnel.ts TunnelState) the network bar reads. */
export interface BarTunnel {
  phase: "idle" | "connecting" | "probing" | "ready" | "failed";
  reconnecting?: boolean;
  /** The user's Try again after a failure is under way. */
  retrying?: boolean;
  /** The keeper's own retry after a failure is under way. */
  autoRetry?: boolean;
  reloading?: boolean;
}

/**
 * What the network bar (NetworkBanner.tsx) shows: nothing, "Reconnecting to the mixnet…", or "Couldn't reach the
 * mixnet." with Try again ("down"). Only live and outside Fast; in Balanced only once an account's request needed the
 * tunnel and couldn't get through after every attempt (`needed`, which stays set while the user's Try again runs). An
 * automatic reconnect (a dead exit replaced in the background) shows nothing: only the user's Try again, after a
 * failure the bar already showed, says "Reconnecting…". While the keeper retries by itself after a failure, the failure
 * stays on screen (no flicker, and Not now keeps it hidden) until a connection works.
 */
export function networkBar(t: BarTunnel, o: { live: boolean; mode: "balanced" | "maximum" | "fast"; needed: boolean }): "none" | "reconnecting" | "down" {
  if (!o.live || o.mode === "fast" || (o.mode === "balanced" && !o.needed)) return "none";
  if (t.phase === "failed") return t.reloading ? "none" : "down";
  if (t.phase === "ready" || t.phase === "idle") return "none";
  if (t.retrying) return "reconnecting";
  if (t.autoRetry) return "down";
  return "none";
}
