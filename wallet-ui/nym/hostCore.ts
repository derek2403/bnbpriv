// The Nym tunnel's keeper: one place that connects, checks and replaces the mixnet connection, used by every tab of the
// site at once (nym/hub.worker.ts runs it in a SharedWorker) or, where that isn't possible, by one page alone
// (nym/hostClient.ts runs it in the page, each Nym client in its own Web Worker). Pure: no imports, no globals; the
// Nym clients, the clock and the identity locks are passed in (unit tests drive it with fakes: utils/test/nym-host.test.ts).
//
// The rules:
// - Connect early: start() opens a connection before anything needs it. A connection is one Nym client (an identity
//   registered at a gateway, and an exit, the IPR). It counts as connected once the client is set up, and as proven
//   once an answer has come back through its exit (its own check request, or the first read sent on it).
// - Reads go out on a connected link (proven or not); writes only on a proven one, and never twice.
// - Keepalive: while nothing has answered for keepaliveMs, a small request that names nobody goes through the tunnel
//   (the RPC's eth_chainId, the backend's /health). Two that both get no answer mean the exit (or gateway) is dead.
//   Several slow failures in a row, or the client reporting itself failed, trigger the same check at once.
// - Requests that go unanswered: every request goes through the keeper, so it sees each answer and each transport error
//   itself; the page tells it when it gave up waiting (its timeout: cancel with gaveUp), and a read still unanswered
//   after requestStallMs counts too. An HTTP error status is an answer, not a failure, and a failure counts only while
//   the link shows no sign of life (nothing answered through it quickly since that request went out): one host that is
//   down or slow, while others answer, never replaces the exit. requestFails such failures in a row on the current
//   link (from two hosts or more; from one host only, a keepalive to another host must fail too), or a keepalive that
//   got no answer while nothing else answered quickly, mark its exit bad and start a switch at once (make before
//   break); a quick answer, the keeper's own included, resets the count. After such a switch, another one waits
//   failSwitchCooldownMs (growing) unless the link is dead. Meanwhile the state says `slow` (the panel: "Slow"), and
//   once the new link has connected, reads go out on both it and the old one (the first answer wins); writes stay on
//   the old one until the new one is proven.
// - Make before break: when the link is dead (or keeps answering very slowly), a new client starts beside it. Reads
//   still waiting on the old link are sent once more on the new one as soon as it connects; the first answer wins.
//   The old link stays up until its writes have answered (at most writeHoldMs), then closes; a write it never
//   answered fails saying it may have gone through. Only while there is no working link at all do requests wait.
// - Fast reconnects: two Nym identities are kept (their keys and gateway registration stay in IndexedDB), so a new
//   client beside a live one uses the other identity and skips registering. Exits that answered are remembered and
//   tried first (preferredIpr); exits that failed are skipped for a while. An identity is replaced only when its
//   gateway is the problem (the client never got past the gateway).
// - After maxAttempts failed attempts with no working link, the state is "failed" (the app shows Try again) and the
//   keeper tries again by itself after a growing wait.

/** A request as it crosses to the tunnel (structured-clone safe; the init smolmix reads, plus the URL). */
export interface WireRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string | Uint8Array;
  redirect?: "follow" | "error" | "manual";
}

/** A response as it comes back from the tunnel (the shape smolmix returns; repeated headers stay separate). */
export interface WireResponse {
  status: number;
  statusText: string;
  headers: [string, string][];
  body: Uint8Array;
}

/** How far a client got while setting up: the gateway, then the exit, then ready. */
export type ClientStage = "start" | "gateway" | "exit" | "ready";

/** One Nym client (smolmix instance), as the keeper sees it. */
export interface TunnelClient {
  /** Sets up the client with this identity (and exit, when given). Resolves once it reports ready. */
  setup(opts: { clientId: string; preferredIpr?: string }): Promise<void>;
  fetch(req: WireRequest): Promise<WireResponse>;
  /** The client's own view: false once it reports failed or shut down. */
  alive(): Promise<boolean>;
  /** What its log said: the gateway it registered with, the exit it connected to, how far it got. */
  info(): { gateway?: string; exit?: string; stage: ClientStage };
  /** Disconnects and frees it. */
  close(): void;
}

export interface IdentityMemo {
  id: string;
  /** The gateway it is registered with, once known. */
  gateway?: string;
  okAt?: number;
}

export interface ExitMemo {
  ipr: string;
  okAt?: number;
  /** How long setting up a client with this exit took, last time. */
  setupMs?: number;
  failedAt?: number;
}

/** What is remembered between page loads (the pages keep it in localStorage). */
export interface HostMemory {
  identities: IdentityMemo[];
  exits: ExitMemo[];
}

export interface HealthCheck {
  at: number;
  ok: boolean;
  ms: number;
  /** The check's host (no path). */
  host: string;
}

export type HostPhase = "idle" | "connecting" | "probing" | "ready" | "failed";

export interface HostState {
  phase: HostPhase;
  /** The attempt under way (or the last one) in the current series. */
  attempt: number;
  /** No working link: requests wait for the next one ("Reconnecting to the mixnet…"). */
  reconnecting: boolean;
  /** A new link is being set up beside a working one (nothing to show the user). */
  switching: boolean;
  /**
   * Requests through the current link are going unanswered (being counted toward a switch), or a switch for that reason
   * is under way: the Network panel says "Slow" (with "finding a better route…" while switching), not "Connected".
   */
  slow: boolean;
  /** Why it is slow, short and plain for the panel (SLOW_REQUESTS_TEXT, SLOW_KEEPALIVE_TEXT). */
  slowWhy?: string;
  /** The user's Try again after every attempt failed is under way (the bar says "Reconnecting…"). */
  retrying: boolean;
  /** The keeper's own retry after every attempt failed is under way (the bar keeps saying it couldn't reach it). */
  autoRetry: boolean;
  /** The current link's number (1, 2, ...). */
  generation: number;
  /** When the current link was proven (epoch ms). */
  connectedSince?: number;
  /** When the current attempt started (epoch ms). */
  startedAt?: number;
  /** The current link's gateway and exit (Nym addresses, not IPs). */
  gateway?: string;
  exit?: string;
  /** The exit's public IP, as an echo service saw it (never the user's). */
  exitIp?: string;
  setupMs?: number;
  probeMs?: number;
  totalMs?: number;
  /** The host whose answer proved the current link. */
  firstHost?: string;
  lastCheck?: HealthCheck;
  /** Links replaced since the keeper started. */
  reconnects: number;
  /** Set once every attempt failed. */
  error?: string;
  detail?: string;
  /** A link has worked at some point. */
  connected: boolean;
  /** The identity was reused (no new registration) on the current link. */
  reused?: boolean;
}

export interface HostConfig {
  /** Asked when a new link connects and nothing else is waiting: any answer proves the exit. */
  probeTargets: WireRequest[];
  /** Asked while idle, in turn. Must name nobody. */
  keepaliveTargets: WireRequest[];
  /** Asked once on each new proven link (opens connections the wallet will need soon). */
  readyTargets: WireRequest[];
  /** An echo service that answers with the caller's IP: asked once per link, echoDelayMs after it is proven. */
  echo?: WireRequest;
}

export interface HostTimings {
  keepaliveMs: number;
  checkTimeoutMs: number;
  /** A check answering slower than this counts as slow; slowChecks in a row start a switch. */
  slowCheckMs: number;
  slowChecks: number;
  setupTimeoutMs: number;
  probeTimeoutMs: number;
  /** Nothing answered on a new link for this long: ask the other probe targets too. */
  probeBackupMs: number;
  slowFailMs: number;
  stallFails: number;
  stallQuietMs: number;
  writeHoldMs: number;
  /** Requests through the current link that failed in a row (no answer in time, a transport error) before a switch. */
  requestFails: number;
  /** A read still unanswered after this long counts as one failure (it keeps waiting for its answer). */
  requestStallMs: number;
  /**
   * After a switch for unanswered requests, the next one waits this long (index: switches in a row, the last repeats);
   * meanwhile the link shows slow and only a dead link is replaced.
   */
  failSwitchCooldownMs: number[];
  /** A request the page gave up on (its own timeout) counts as one failure once it had been on its way this long. */
  gaveUpMs: number;
  /**
   * A link replaced while it still answers keeps serving what was already on it for up to this long (a write there
   * must be allowed to finish rather than be cut off and reported as "may have gone through").
   */
  retireHoldMs: number;
  maxAttempts: number;
  /** The wait before attempt n (index n-1) of a series. */
  backoffMs: number[];
  /** After a failed series: the waits before trying again by itself. */
  autoRetryMs: number[];
  /** How long a failed exit is skipped. */
  exitFailTtlMs: number;
  /** A remembered exit older than this isn't preferred any more. */
  exitOkTtlMs: number;
  echoDelayMs: number;
}

export const DEFAULT_TIMINGS: HostTimings = {
  keepaliveMs: 50_000,
  checkTimeoutMs: 20_000,
  slowCheckMs: 12_000,
  slowChecks: 2,
  setupTimeoutMs: 75_000,
  probeTimeoutMs: 45_000,
  probeBackupMs: 15_000,
  slowFailMs: 15_000,
  stallFails: 3,
  stallQuietMs: 45_000,
  writeHoldMs: 30_000,
  requestFails: 3,
  // The core gives an RPC request through Nym 25 s (utils/src/live/index.ts RPC_TIMEOUT_MS): the page gives up first.
  requestStallMs: 30_000,
  // Below that 25 s: a read the page aborted sooner (a screen closed) doesn't count.
  gaveUpMs: 20_000,
  failSwitchCooldownMs: [120_000, 300_000, 600_000],
  // The page gives a mixnet request 120 s (nym/routedFetch.ts DEFAULT_TIMEOUT_MS).
  retireHoldMs: 120_000,
  maxAttempts: 3,
  backoffMs: [0, 2_000, 6_000],
  autoRetryMs: [30_000, 60_000, 120_000, 300_000],
  exitFailTtlMs: 30 * 60_000,
  exitOkTtlMs: 3 * 24 * 3600_000,
  echoDelayMs: 30_000,
};

export const MAX_IDENTITIES = 2;
export const MAX_EXITS = 8;

export interface HostDeps {
  createClient(): Promise<TunnelClient>;
  now?(): number;
  /** Runs fn after ms; returns a cancel function. */
  timer?(fn: () => void, ms: number): () => void;
  random?(): number;
  /** A new identity's id. */
  newId(): string;
  /**
   * Claims an identity for this keeper (a Web Lock), so no other tab's client uses it at the same time. Resolves with
   * a release function, or null if someone else holds it. Without it, every identity counts as free.
   */
  claim?(id: string): Promise<(() => void) | null>;
  /** Called when an identity is dropped (its IndexedDB can be deleted). */
  forget?(id: string): void;
  onState?(s: HostState): void;
  onMemory?(m: HostMemory): void;
  /** Each request the keeper sends itself (probe, keepalive, warm-up, echo), for the route log. */
  onOwnRequest?(e: { host: string; path: string; method: string; ms: number; ok: boolean; status?: number; error?: string; kind: "probe" | "keepalive" | "warm" | "echo" }): void;
}

/** No working mixnet connection. */
export const UNREACHABLE_TEXT = "Couldn't reach the mixnet.";
export const READ_UNREACHABLE_TEXT = "Couldn't reach the mixnet. Try again.";
export const WRITE_NOT_SENT_TEXT = "Couldn't reach the mixnet, so nothing was sent. Try again.";
export const WRITE_MAYBE_SENT_TEXT = "The mixnet connection dropped while this was being sent, so it may have gone through. Check before sending it again.";
export const RECONNECTING_TEXT = "Reconnecting to the mixnet…";
/** Why the link shows slow (HostState.slowWhy). */
export const SLOW_REQUESTS_TEXT = "requests through this exit went unanswered";
export const SLOW_KEEPALIVE_TEXT = "a health check got no answer through this exit";

/** Why a request failed, as it crosses back to the page. */
export interface WireError {
  name: "TunnelError" | "TunnelResetError" | "Error";
  message: string;
  /** For a TunnelResetError: the request had been handed to the tunnel. */
  sent?: boolean;
}

export class HostError extends Error {
  readonly wire: WireError;
  constructor(wire: WireError) {
    super(wire.message);
    this.name = wire.name;
    this.wire = wire;
  }
}

interface Link {
  id: number;
  client?: TunnelClient;
  identity: string;
  release?: () => void;
  exit?: string;
  gateway?: string;
  reused: boolean;
  startedAt: number;
  connectedAt?: number;
  proven: boolean;
  /** Its exit stopped answering, or it was replaced: no new requests go to it. */
  dead: boolean;
  /** Replaced while it still answered: it closes once everything on it has answered (at most writeHoldMs). */
  retiring: boolean;
  /** Its requests went unanswered (or a keepalive did): it is being replaced; reads also go to a new one once that connects. */
  suspect: boolean;
  /** When something last answered through it quickly (under slowCheckMs): a sign of life. */
  quickAt: number;
  closed: boolean;
  inflight: Set<Pending>;
  writes: number;
  /** Resolves with the host of the first answer through it. */
  answered: (host: string) => void;
  firstAnswer: Promise<string>;
  failedOne: () => void;
}

interface Pending {
  req: WireRequest;
  write: boolean;
  host: string;
  /** Sent on a link (for a write: once and for all). */
  sent: boolean;
  /** Sent once more after its link was replaced. */
  resent: boolean;
  done: boolean;
  cancelled: boolean;
  links: Set<Link>;
  /** Each time it went out, by link: when, and whether it already counted as a failure there. */
  trips: Map<Link, Trip>;
  resolve(r: WireResponse): void;
  reject(e: HostError): void;
}

interface Trip {
  t0: number;
  counted: boolean;
  stopStall: () => void;
}

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
};
const pathOf = (url: string) => {
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
};
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const SUPERSEDED = "superseded by a newer attempt";

export interface TunnelHost {
  /** Starts connecting if nothing is under way. */
  start(): void;
  /** One request through the tunnel. `id` lets cancel() drop it before it is sent. */
  send(req: WireRequest, opts: { write: boolean; id?: string }): Promise<WireResponse>;
  /**
   * Drops a request that hasn't been sent yet (its promise rejects); a sent read runs on but is never sent again.
   * `gaveUp`: the page stopped waiting for it (its timeout), so a sent request counts as unanswered (once it had been on
   * its way gaveUpMs). Without it (a tab leaving), or sooner, it never counts, not even later as a stalled read.
   */
  cancel(id: string, opts?: { gaveUp?: boolean }): void;
  /** Try again: a new series at once if failed (or idle); otherwise nothing. */
  retry(): void;
  /**
   * Replace the link now. `hard`: it is dead (requests wait for the next one, reads on it go again there); otherwise a
   * new one is set up beside it and it keeps serving until then (the Network panel's "Switch exit", measurements).
   */
  replace(reason: string, hard?: boolean): void;
  configure(config: Partial<HostConfig>): void;
  /** Asks the echo service (config.echo) through the current link now, once per link; later links ask by themselves. */
  askEcho(): void;
  setMemory(m: HostMemory): void;
  getMemory(): HostMemory;
  getState(): HostState;
  /**
   * The wallet was removed from this device: its Nym identities are dropped (their keys and gateway registration
   * deleted), every link is closed with what it carried (a read fails saying the connection was replaced, a write that
   * it may have gone through), and a fresh identity connects. Nothing of the old wallet's session rides into the next.
   */
  reset(): void;
  stop(): void;
}

export function createTunnelHost(deps: HostDeps, initialConfig: HostConfig, timingOverrides: Partial<HostTimings> = {}): TunnelHost {
  const T: HostTimings = { ...DEFAULT_TIMINGS, ...timingOverrides };
  const now = deps.now ?? (() => Date.now());
  const timer =
    deps.timer ??
    ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    });
  const random = deps.random ?? Math.random;
  let config: HostConfig = { ...initialConfig };
  let memory: HostMemory = { identities: [], exits: [] };

  let state: HostState = { phase: "idle", attempt: 0, reconnecting: false, switching: false, slow: false, retrying: false, autoRetry: false, generation: 0, reconnects: 0, connected: false };
  const set = (p: Partial<HostState>) => {
    state = { ...state, ...p };
    deps.onState?.(state);
  };
  const saveMemory = () => deps.onMemory?.({ identities: memory.identities.map((i) => ({ ...i })), exits: memory.exits.map((e) => ({ ...e })) });

  let nextLinkId = 0;
  /** The link requests use. */
  let cur: Link | undefined;
  /** A link being set up (beside cur, or with none). */
  let candidate: Link | undefined;
  /** Links still open: cur, candidate, and old ones letting their writes finish. */
  const links = new Set<Link>();
  const waitingReads: Pending[] = [];
  const waitingWrites: Pending[] = [];
  const byId = new Map<string, Pending>();
  let series = 0;
  let seriesRunning = false;
  let stopped = false;
  let lastAnswerAt = 0;
  let slowFails = 0;
  let slowChecks = 0;
  /** Requests through the current link that failed in a row (requestFails start a switch), and their hosts. */
  let reqFails = 0;
  const failHosts = new Set<string>();
  /** A switch for unanswered requests was due but waits out the cooldown: the link shows slow meanwhile. */
  let slowHeld = false;
  /** The series started (or taken over) for unanswered requests; when it ends, the cooldown starts. */
  let failSeries = -1;
  let failStreak = 0;
  let failQuietUntil = -Infinity;
  let checking = false;
  let checkTurn = 0;
  let failedSeries = 0;
  let cancelKeepalive: (() => void) | undefined;
  let cancelAutoRetry: (() => void) | undefined;

  // ---- Memory: identities and exits ------------------------------------------------------------------------------

  function rememberIdentity(id: string, gateway?: string) {
    const at = memory.identities.findIndex((i) => i.id === id);
    const entry: IdentityMemo = { ...(at >= 0 ? memory.identities[at] : { id }), id, gateway: gateway ?? memory.identities[at]?.gateway, okAt: now() };
    if (at >= 0) memory.identities.splice(at, 1);
    memory.identities.unshift(entry);
    while (memory.identities.length > MAX_IDENTITIES) {
      const dropped = memory.identities.pop()!;
      if (!usedByLink(dropped.id)) deps.forget?.(dropped.id);
    }
    saveMemory();
  }

  /** The identity's gateway failed: drop it (a new one takes its place next time). */
  function dropIdentity(id: string) {
    const at = memory.identities.findIndex((i) => i.id === id);
    if (at >= 0) memory.identities.splice(at, 1);
    if (!usedByLink(id)) deps.forget?.(id);
    saveMemory();
  }

  function rememberExit(ipr: string, setupMs: number) {
    const at = memory.exits.findIndex((e) => e.ipr === ipr);
    if (at >= 0) memory.exits.splice(at, 1);
    memory.exits.unshift({ ipr, okAt: now(), setupMs });
    memory.exits.length = Math.min(memory.exits.length, MAX_EXITS);
    saveMemory();
  }

  function failExit(ipr: string) {
    const at = memory.exits.findIndex((e) => e.ipr === ipr);
    const entry: ExitMemo = at >= 0 ? { ...memory.exits[at]!, failedAt: now() } : { ipr, failedAt: now() };
    if (at >= 0) memory.exits.splice(at, 1);
    // Failed exits go to the end; they are skipped until exitFailTtlMs has passed.
    memory.exits.push(entry);
    while (memory.exits.length > MAX_EXITS) memory.exits.shift();
    saveMemory();
  }

  /** A remembered exit that answered recently and hasn't failed lately, other than `not`. */
  function pickExit(not?: string): string | undefined {
    const t = now();
    const ok = memory.exits.filter((e) => e.ipr !== not && e.okAt !== undefined && t - e.okAt < T.exitOkTtlMs && !(e.failedAt !== undefined && t - e.failedAt < T.exitFailTtlMs && e.failedAt > (e.okAt ?? 0)));
    return ok[0]?.ipr;
  }

  const usedByLink = (id: string) => [...links].some((l) => l.identity === id && !l.closed);

  /** An identity no open link uses and this keeper could claim: a remembered one first (no new registration). */
  async function pickIdentity(): Promise<{ id: string; release?: () => void; reused: boolean; gateway?: string }> {
    for (const memo of [...memory.identities]) {
      if (usedByLink(memo.id)) continue;
      const release = deps.claim ? await deps.claim(memo.id) : () => {};
      // Registered before (it has connected once): its keys and gateway are in storage, so no new registration.
      if (release) return { id: memo.id, release, reused: memo.okAt !== undefined, gateway: memo.gateway };
    }
    for (let i = 0; i < 4; i++) {
      const id = deps.newId();
      const release = deps.claim ? await deps.claim(id) : () => {};
      if (!release) continue;
      // Kept for next time if there is room; otherwise it is a one-off and its storage is dropped when it closes.
      if (memory.identities.length < MAX_IDENTITIES) {
        memory.identities.push({ id });
        saveMemory();
      }
      return { id, release, reused: false };
    }
    throw new HostError({ name: "TunnelError", message: "No Nym identity is free on this device." });
  }

  // ---- Links ------------------------------------------------------------------------------------------------------

  function newLink(identity: string, release: (() => void) | undefined, exit: string | undefined, gateway: string | undefined, reused: boolean): Link {
    let answered!: (host: string) => void;
    const firstAnswer = new Promise<string>((resolve) => (answered = resolve));
    const link: Link = {
      id: ++nextLinkId,
      identity,
      release,
      exit,
      gateway,
      reused,
      startedAt: now(),
      proven: false,
      dead: false,
      retiring: false,
      suspect: false,
      quickAt: 0,
      closed: false,
      inflight: new Set(),
      writes: 0,
      answered: (h) => answered(h),
      firstAnswer,
      failedOne: () => {},
    };
    links.add(link);
    return link;
  }

  function closeLink(link: Link) {
    if (link.closed) return;
    link.closed = true;
    links.delete(link);
    if (cur === link) cur = undefined;
    if (candidate === link) candidate = undefined;
    try {
      link.client?.close();
    } catch {}
    link.release?.();
    if (!memory.identities.some((i) => i.id === link.identity)) deps.forget?.(link.identity);
    // What it still carried: reads go once more on the next link; writes may have gone through.
    link.writes = 0;
    for (const p of [...link.inflight]) {
      link.inflight.delete(p);
      p.links.delete(link);
      p.trips.get(link)?.stopStall();
      p.trips.delete(link);
      if (p.done || p.links.size > 0) continue;
      if (p.write) fail(p, { name: "TunnelResetError", message: WRITE_MAYBE_SENT_TEXT, sent: true });
      else if (!p.resent) {
        p.resent = true;
        queueRead(p);
      } else fail(p, { name: "TunnelResetError", message: RECONNECTING_TEXT, sent: true });
    }
  }

  /** A candidate that has connected (proven or not). */
  const connectedCandidate = (): Link | undefined => (candidate && candidate.client && candidate.connectedAt !== undefined && !candidate.closed ? candidate : undefined);

  /**
   * The links a read goes out on now: the current one unless dead, else a candidate that has connected. While the
   * current one is suspect (its requests went unanswered) and a candidate has connected, both: the first answer wins.
   */
  function readLinks(): Link[] {
    const next = connectedCandidate();
    if (cur && !cur.dead && !cur.closed) return cur.suspect && next ? [cur, next] : [cur];
    return next ? [next] : [];
  }
  /** Writes only on a proven link (a suspect one too: it may still carry them; never twice). */
  const writeLink = (): Link | undefined => (cur && cur.proven && !cur.dead && !cur.closed ? cur : undefined);

  // ---- Requests that go unanswered --------------------------------------------------------------------------------

  /** Whether the panel should say the link is slow: failures are adding up, or it is being replaced (or would be) for them. */
  function showSlow(why = SLOW_REQUESTS_TEXT) {
    const slow = !!cur && !cur.dead && !cur.closed && (reqFails >= Math.max(1, T.requestFails - 1) || cur.suspect || slowHeld);
    if (slow !== state.slow) set({ slow, slowWhy: slow ? (state.slowWhy ?? why) : undefined });
  }

  function clearFails() {
    reqFails = 0;
    failHosts.clear();
  }

  /** Something answered quickly through the current link: it is alive, the count starts again. */
  function answeredQuick() {
    if (reqFails === 0 && !slowHeld) return;
    clearFails();
    slowHeld = false;
    showSlow();
  }

  /**
   * A request through `link` that went out at `t0` got no answer in time, or failed in transit: one more failure in a
   * row, unless something answered through the link quickly since then (then it is that host, not the exit).
   */
  function requestFailed(link: Link, t0: number, host: string, why: string) {
    if (link !== cur || link.closed || link.dead || link.suspect) return;
    if (link.quickAt > t0) return;
    reqFails++;
    failHosts.add(host);
    if (reqFails >= T.requestFails) {
      const detail = `${reqFails} requests in a row got no answer through this exit (the last: ${why})`;
      // From one host only: it may be that host. A keepalive to another host decides (no sign of life there either:
      // the exit is replaced).
      if (failHosts.size >= 2 || !config.keepaliveTargets.length) leaveLink(link, detail, SLOW_REQUESTS_TEXT);
      else {
        showSlow();
        void checkLink(link, "confirm", host, detail);
      }
    } else showSlow();
  }

  /** One trip of a request counts as a failure, once. */
  function countTrip(link: Link, p: Pending, trip: Trip, why: string) {
    if (trip.counted) return;
    trip.counted = true;
    trip.stopStall();
    requestFailed(link, trip.t0, p.host, why);
  }

  /** A trip that must never count (the page left, or stopped waiting early). */
  function dropTrip(trip: Trip) {
    trip.counted = true;
    trip.stopStall();
  }

  const cooldownMs = () => T.failSwitchCooldownMs[Math.min(Math.max(0, failStreak - 1), T.failSwitchCooldownMs.length - 1)] ?? 0;

  /**
   * The link answers too little to use: its exit is skipped for a while and a new link is set up beside it now (make
   * before break). Once that one has connected, reads go to both; writes stay here until it is proven. Never twice at
   * once, and within failSwitchCooldownMs of the last such switch only the slow state shows (a dead link is still
   * replaced: markDead).
   */
  function leaveLink(link: Link, detail: string, why: string) {
    clearFails();
    if (link !== cur || link.closed || link.dead || link.suspect) return showSlow(why);
    const t = now();
    if (t < failQuietUntil) {
      slowHeld = true;
      if (!state.slow) set({ slowWhy: why });
      return showSlow(why);
    }
    const last = T.failSwitchCooldownMs[T.failSwitchCooldownMs.length - 1] ?? 0;
    failStreak = failStreak > 0 && t - failQuietUntil < last ? failStreak + 1 : 1;
    slowHeld = false;
    link.suspect = true;
    if (link.exit) failExit(link.exit);
    set({ detail, slowWhy: why });
    // A switch already under way (the user's New exit, a slow keepalive) carries on: no second one.
    if (!seriesRunning) startSeries(false);
    failSeries = series;
    showSlow(why);
  }

  function noteResult(link: Link, answered: boolean, ms: number, host: string) {
    if (answered) {
      lastAnswerAt = now();
      slowFails = 0;
      if (ms < T.slowCheckMs) {
        link.quickAt = now();
        if (link === cur) answeredQuick();
      }
      link.answered(host);
      return;
    }
    link.failedOne();
    if (link !== cur || ms < T.slowFailMs) return;
    slowFails++;
    if (slowFails >= T.stallFails && now() - lastAnswerAt >= T.stallQuietMs) void checkLink(link, "stalled");
  }

  function dispatch(p: Pending, link: Link) {
    p.sent = true;
    p.links.add(link);
    link.inflight.add(p);
    if (p.write) link.writes++;
    const t0 = now();
    const trip: Trip = { t0, counted: false, stopStall: () => {} };
    p.trips.set(link, trip);
    // Reads only: a write (a backend POST waiting for its receipt, a Zama proof) can take long and still work.
    if (!p.write) trip.stopStall = timer(() => countTrip(link, p, trip, `no answer within ${Math.round(T.requestStallMs / 1000)} s`), T.requestStallMs);
    // Only what is still on the link counts down its writes (closeLink may have taken it off already).
    const settle = () => {
      trip.stopStall();
      p.trips.delete(link);
      p.links.delete(link);
      if (link.inflight.delete(p) && p.write) link.writes--;
    };
    link.client!.fetch(p.req).then(
      (res) => {
        settle();
        // Any HTTP answer, whatever its status, came back through the exit: the tunnel works.
        noteResult(link, true, now() - t0, p.host);
        if (!p.done) {
          p.done = true;
          byId.forEach((v, k) => v === p && byId.delete(k));
          p.resolve(res);
        }
        drained(link);
      },
      (e: unknown) => {
        settle();
        noteResult(link, false, now() - t0, p.host);
        countTrip(link, p, trip, errText(e));
        drained(link);
        if (p.done || link.closed) return;
        // Another copy (a read sent again on a new link) may still answer.
        if (p.links.size > 0) return;
        fail(p, { name: "Error", message: errText(e) });
      },
    );
  }

  /** An old link with nothing left to finish closes: a dead one once its writes answered, a retiring one once all did. */
  function drained(link: Link) {
    if (link === cur || link === candidate || link.closed || !link.proven) return;
    if (link.retiring ? link.inflight.size === 0 : link.writes === 0) closeLink(link);
  }

  function fail(p: Pending, wire: WireError) {
    if (p.done) return;
    p.done = true;
    byId.forEach((v, k) => v === p && byId.delete(k));
    p.reject(new HostError(wire));
  }

  function queueRead(p: Pending) {
    const ls = readLinks();
    if (ls.length > 0) return ls.forEach((l) => dispatch(p, l));
    if (state.phase === "failed") return fail(p, { name: "TunnelError", message: READ_UNREACHABLE_TEXT });
    waitingReads.push(p);
    start();
  }

  function queueWrite(p: Pending) {
    const link = writeLink();
    if (link) return dispatch(p, link);
    if (state.phase === "failed") return fail(p, { name: "TunnelError", message: WRITE_NOT_SENT_TEXT });
    waitingWrites.push(p);
    start();
  }

  /** Sends what waits for a link that can now take it. */
  function flush() {
    const rs = readLinks();
    if (rs.length > 0) for (const p of waitingReads.splice(0)) if (!p.done && !p.cancelled) rs.forEach((l) => dispatch(p, l));
    const w = writeLink();
    if (w) for (const p of waitingWrites.splice(0)) if (!p.done && !p.cancelled) dispatch(p, w);
  }

  /** Reads still waiting on a dead link go once more on `link` (the first answer wins). */
  function resendFrom(old: Link, link: Link) {
    for (const p of [...old.inflight]) {
      if (p.write || p.done || p.resent || p.links.has(link)) continue;
      p.resent = true;
      dispatch(p, link);
    }
  }

  function failWaiting() {
    for (const p of waitingReads.splice(0)) fail(p, { name: "TunnelError", message: READ_UNREACHABLE_TEXT });
    for (const p of waitingWrites.splice(0)) fail(p, { name: "TunnelError", message: WRITE_NOT_SENT_TEXT });
  }

  // ---- Connecting -------------------------------------------------------------------------------------------------

  /** The keeper's own request on a link, with a time limit. Resolves with whether an answer came back. */
  async function ownRequest(link: Link, req: WireRequest, timeoutMs: number, kind: "probe" | "keepalive" | "warm" | "echo"): Promise<{ ok: boolean; ms: number; res?: WireResponse }> {
    const t0 = now();
    const host = hostOf(req.url);
    let cancel = () => {};
    const timeout = new Promise<never>((_, reject) => (cancel = timer(() => reject(new Error(`no answer within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs)));
    try {
      const res = await Promise.race([link.client!.fetch(req), timeout]);
      const ms = now() - t0;
      noteResult(link, true, ms, host);
      deps.onOwnRequest?.({ host, path: pathOf(req.url), method: req.method, ms, ok: res.status < 400, status: res.status, kind });
      return { ok: true, ms, res };
    } catch (e) {
      const ms = now() - t0;
      if (kind !== "warm" && kind !== "echo") noteResult(link, false, ms, host);
      deps.onOwnRequest?.({ host, path: pathOf(req.url), method: req.method, ms, ok: false, error: errText(e), kind });
      return { ok: false, ms };
    } finally {
      cancel();
    }
  }

  /** Waits for the first answer through a new link: the reads released onto it, or its own probe requests. */
  async function probe(link: Link, readsReleased: boolean): Promise<string> {
    let cancelBound = () => {};
    let cancelBackup = () => {};
    const targets = config.probeTargets;
    let asked = 0;
    let failedAsks = 0;
    let giveUp!: (e: Error) => void;
    const refused = new Promise<never>((_, reject) => (giveUp = reject));
    refused.catch(() => {});
    const ask = (from: number, to: number) => {
      for (let i = from; i < Math.min(to, targets.length); i++) {
        asked++;
        void ownRequest(link, targets[i]!, T.probeTimeoutMs, "probe").then((r) => {
          if (r.ok) return;
          failedAsks++;
          // Every target failed outright (not just slowly): the exit refuses everything.
          if (failedAsks >= targets.length) giveUp(new Error("no answer came back through the exit"));
        });
      }
    };
    const askRest = () => {
      if (asked < targets.length) ask(asked, targets.length);
    };
    // Something the wallet sent is on its way: its answer is the proof. Otherwise ask the first target now.
    if (!readsReleased) ask(0, 1);
    // A read on it failing, or nothing answering for probeBackupMs, asks the other targets too.
    link.failedOne = askRest;
    cancelBackup = timer(askRest, T.probeBackupMs);
    const bound = new Promise<never>((_, reject) => (cancelBound = timer(() => reject(new Error(`no answer through the exit within ${Math.round(T.probeTimeoutMs / 1000)} s`)), T.probeTimeoutMs)));
    try {
      return await Promise.race([link.firstAnswer, bound, refused]);
    } finally {
      cancelBound();
      cancelBackup();
      link.failedOne = () => {};
    }
  }

  /** One attempt: a new client beside the current link (or alone). Resolves once it is proven; rejects if not. */
  async function attempt(my: number, n: number): Promise<void> {
    const t0 = now();
    const old = cur;
    const beside = !!old && !old.dead;
    const { id, release, reused, gateway } = await pickIdentity();
    // A newer series (or reset, or stop) began while the identity was being claimed: this attempt must not take the
    // candidate slot from it.
    if (my !== series || stopped) {
      release?.();
      if (!memory.identities.some((i) => i.id === id)) deps.forget?.(id);
      throw new Error(SUPERSEDED);
    }
    const exit = pickExit(old?.exit);
    const link = newLink(id, release, exit, gateway, reused);
    candidate = link;
    set({ attempt: n, startedAt: t0, ...(beside ? {} : { phase: "connecting" as const }) });
    let stage: ClientStage = "start";
    try {
      const client = await deps.createClient();
      link.client = client;
      // Closed while the client was being made (a newer series, reset, stop): closeLink ran before there was a client
      // to close, so it is closed here, or its worker and Nym connection would live on.
      if (link.closed) {
        try {
          client.close();
        } catch {}
        throw new Error(SUPERSEDED);
      }
      if (my !== series || stopped) throw new Error(SUPERSEDED);
      let cancel = () => {};
      const limit = new Promise<never>((_, reject) => (cancel = timer(() => reject(new Error(`the client didn't connect within ${Math.round(T.setupTimeoutMs / 1000)} s`)), T.setupTimeoutMs)));
      try {
        await Promise.race([link.client.setup({ clientId: id, ...(exit ? { preferredIpr: exit } : {}) }), limit]);
      } finally {
        cancel();
      }
      const info = link.client.info();
      stage = info.stage;
      link.gateway = info.gateway ?? link.gateway;
      link.exit = exit ?? info.exit;
      if (my !== series || stopped) throw new Error(SUPERSEDED);
      if (!(await link.client.alive())) throw new Error("the client stopped right after connecting");
      link.connectedAt = now();
      const setupMs = link.connectedAt - t0;
      // Reads waiting for a link go out on it now, and reads stuck on a dead link go once more (first answer wins).
      const noWorkingLink = !cur || cur.dead;
      let releasing = false;
      if (noWorkingLink) {
        set({ phase: "probing", setupMs });
        releasing = waitingReads.length > 0 || (!!old && [...old.inflight].some((p) => !p.write && !p.resent && !p.done));
        if (old) resendFrom(old, link);
        flush();
      } else if (cur?.suspect) {
        // The current link still counts as up, but its requests go unanswered: reads go here too from now on, and those
        // waiting on it go once more here (the first answer wins), without waiting for this link to be proven.
        releasing = waitingReads.length > 0 || [...cur.inflight].some((p) => !p.write && !p.resent && !p.done);
        resendFrom(cur, link);
        flush();
      }
      const firstHost = await probe(link, releasing);
      if (my !== series || stopped) throw new Error(SUPERSEDED);
      link.proven = true;
      stage = "ready";
      if (link.exit) rememberExit(link.exit, setupMs);
      rememberIdentity(id, link.gateway);
      promote(link, { setupMs, probeMs: now() - link.connectedAt, totalMs: now() - t0, firstHost });
    } catch (e) {
      const info = link.client?.info();
      if (info && stage !== "ready") stage = info.stage;
      if (candidate === link) candidate = undefined;
      if (errText(e) !== SUPERSEDED) {
        // The gateway is the problem only if the client never got past it: then its identity is replaced. Otherwise
        // the exit is skipped for a while and the identity kept (its next client skips registering).
        if (stage === "start" || stage === "gateway") {
          if (link.client) dropIdentity(id);
        } else {
          const bad = link.exit ?? info?.exit;
          if (bad) failExit(bad);
        }
      }
      closeLink(link);
      throw e;
    }
  }

  function promote(link: Link, timings: { setupMs: number; probeMs: number; totalMs: number; firstHost: string }) {
    const old = cur;
    cur = link;
    if (candidate === link) candidate = undefined;
    slowFails = 0;
    slowChecks = 0;
    clearFails();
    slowHeld = false;
    failedSeries = 0;
    lastAnswerAt = now();
    set({
      phase: "ready",
      reconnecting: false,
      switching: false,
      slow: false,
      slowWhy: undefined,
      retrying: false,
      autoRetry: false,
      generation: link.id,
      connectedSince: now(),
      gateway: link.gateway,
      exit: link.exit,
      exitIp: undefined,
      reused: link.reused,
      ...timings,
      reconnects: state.reconnects + (old ? 1 : 0),
      connected: true,
      error: undefined,
      detail: undefined,
    });
    if (old && !old.closed) {
      if (old.dead) {
        // Its exit stopped answering: reads still waiting on it go once more here; it closes once its writes have
        // answered (or after writeHoldMs: they may have gone through).
        resendFrom(old, link);
        if (old.writes === 0) closeLink(old);
        else timer(() => closeLink(old), T.writeHoldMs);
      } else {
        // Replaced while it still answers: what is on it finishes there; nothing new goes to it.
        old.dead = true;
        old.retiring = true;
        if (old.inflight.size === 0) closeLink(old);
        else timer(() => closeLink(old), T.retireHoldMs);
      }
    }
    flush();
    scheduleKeepalive();
    for (const t of config.readyTargets) void ownRequest(link, t, 60_000, "warm");
    // The exit's IP for the Network panel, once the wallet's first reads on the new link have gone out.
    if (config.echo) timer(() => echoOn(link), T.echoDelayMs);
  }

  const echoed = new WeakSet<Link>();
  function echoOn(link: Link) {
    const echo = config.echo;
    if (!echo || cur !== link || link.closed || echoed.has(link)) return;
    echoed.add(link);
    void ownRequest(link, echo, 30_000, "echo").then((r) => {
      if (!r.ok || !r.res || cur !== link) return;
      const ip = parseIp(r.res.body);
      if (ip) set({ exitIp: ip });
    });
  }

  async function runSeries(my: number) {
    seriesRunning = true;
    let cause: unknown;
    try {
      for (let n = 1; n <= T.maxAttempts; n++) {
        if (my !== series || stopped) return;
        const wait = n > 1 ? (T.backoffMs[Math.min(n - 1, T.backoffMs.length - 1)] ?? 0) * (1 + random() * 0.25) : 0;
        if (wait > 0) await new Promise<void>((r) => timer(r, wait));
        if (my !== series || stopped) return;
        try {
          await attempt(my, n);
          return;
        } catch (e) {
          cause = e;
          if (my !== series || stopped) return;
          set({ detail: errText(e) });
        }
      }
      if (my !== series || stopped) return;
      // Every attempt failed. A link that still answers (it was only slow) stays in use.
      if (cur && !cur.dead && !cur.closed) {
        // Its requests may have gone unanswered: counted afresh from here. Its exit isn't failed again within the
        // cooldown; meanwhile only a dead link is replaced.
        cur.suspect = false;
        clearFails();
        slowHeld = false;
        set({ switching: false, phase: "ready", slow: false, slowWhy: undefined });
        flush();
        return;
      }
      failedSeries++;
      if (cur) closeLink(cur);
      set({ phase: "failed", reconnecting: false, switching: false, slow: false, slowWhy: undefined, retrying: false, autoRetry: false, error: UNREACHABLE_TEXT, detail: errText(cause) });
      failWaiting();
      // It keeps trying by itself, less and less often, while the app shows Try again.
      const wait = T.autoRetryMs[Math.min(failedSeries - 1, T.autoRetryMs.length - 1)] ?? 60_000;
      cancelAutoRetry?.();
      cancelAutoRetry = timer(() => {
        if (state.phase === "failed" && !stopped) startSeries(false, true);
      }, wait);
    } finally {
      if (my === series) seriesRunning = false;
      // A switch for unanswered requests is over (worked or not): the next one waits out the cooldown.
      if (my === failSeries) {
        failSeries = -1;
        failQuietUntil = now() + cooldownMs();
      }
    }
  }

  /**
   * A new series of attempts. `byUser`: the user's Try again (the network bar says "Reconnecting…" meanwhile). `auto`:
   * the keeper's own retry after a failure (the bar keeps saying it couldn't reach the mixnet until one works).
   */
  function startSeries(byUser: boolean, auto = false) {
    if (stopped) return;
    cancelAutoRetry?.();
    const my = ++series;
    // A candidate from an older series is dropped.
    if (candidate) closeLink(candidate);
    const noLink = !cur || cur.dead;
    set({
      reconnecting: noLink && state.connected,
      switching: !noLink,
      retrying: byUser,
      autoRetry: auto,
      ...(noLink ? { phase: "connecting" as const, error: auto ? state.error : undefined } : {}),
    });
    void runSeries(my);
  }

  // ---- Health -----------------------------------------------------------------------------------------------------

  function scheduleKeepalive() {
    cancelKeepalive?.();
    const jitter = T.keepaliveMs * 0.1 * random();
    cancelKeepalive = timer(keepaliveTick, T.keepaliveMs + jitter);
  }

  async function keepaliveTick() {
    const link = cur;
    if (stopped || !link || link.closed) return;
    try {
      if (!seriesRunning) {
        if (!(await link.client!.alive())) markDead(link, "the Nym client reported it stopped");
        else if (now() - lastAnswerAt >= T.keepaliveMs * 0.9) await checkLink(link, "keepalive");
      }
    } finally {
      if (cur && !stopped) scheduleKeepalive();
    }
  }

  /**
   * Asks a keepalive target through `link`; if no answer, another; if neither answers (and nothing else did), it's dead.
   * A target missed while another answered quickly is that host, not the exit (the backend being redeployed); missed
   * with no quick answer through the link meanwhile (or both on one host), the exit is replaced beside it.
   * `confirm`: requests to `avoid` went unanswered; only targets on other hosts are asked (all, if none): no quick
   * answer there either, and the exit is replaced (`detail` says why).
   */
  async function checkLink(link: Link, why: "keepalive" | "stalled" | "confirm", avoid?: string, detail?: string): Promise<void> {
    if (checking || link.closed || link.dead) return;
    const all = config.keepaliveTargets;
    const others = avoid ? all.filter((t) => hostOf(t.url) !== avoid) : all;
    const targets = others.length > 0 ? others : all;
    if (targets.length === 0) return;
    checking = true;
    const startedAt = now();
    const leave = () =>
      why === "confirm" ? leaveLink(link, detail ?? SLOW_REQUESTS_TEXT, SLOW_REQUESTS_TEXT) : leaveLink(link, "a keepalive got no answer through this exit", SLOW_KEEPALIVE_TEXT);
    /** The host of a target that got no answer. */
    let missed: string | undefined;
    try {
      for (let i = 0; i < Math.min(2, targets.length); i++) {
        const target = targets[(why === "confirm" ? i : checkTurn++) % targets.length]!;
        const host = hostOf(target.url);
        const r = await ownRequest(link, target, T.checkTimeoutMs, "keepalive");
        set({ lastCheck: { at: now(), ok: r.ok, ms: r.ms, host } });
        if (link.closed || link !== cur) return;
        if (r.ok) {
          const quick = r.ms < T.slowCheckMs;
          if (!quick) {
            slowChecks++;
            // Answering, but very slowly, again and again: a new link is set up beside it.
            if (slowChecks >= T.slowChecks && !seriesRunning) startSeries(false);
          } else slowChecks = 0;
          // Unanswered requests, and only a slow answer here; or a miss on the same host as this answer: replaced.
          if ((why === "confirm" && !quick) || (missed !== undefined && (!quick || missed === host))) leave();
          return;
        }
        missed = host;
      }
      if (link.closed || link !== cur) return;
      // Something answered quickly meanwhile: the exit works (it is these hosts). Only slowly: it is replaced beside it.
      if (link.quickAt >= startedAt) return;
      if (lastAnswerAt >= startedAt) return leave();
      markDead(link, why === "keepalive" ? "the exit stopped answering its keepalive" : "the mixnet connection stopped answering");
    } finally {
      checking = false;
    }
  }

  function markDead(link: Link, why: string) {
    if (link.dead || link.closed) return;
    link.dead = true;
    if (link.exit) failExit(link.exit);
    set({ detail: why, ...(link === cur ? { slow: false, slowWhy: undefined } : {}) });
    if (link !== cur) return;
    clearFails();
    slowHeld = false;
    // A new link may already be on its way (it was only slow until now): requests now wait for it.
    if (seriesRunning) set({ phase: "connecting", reconnecting: true, switching: false });
    else startSeries(false);
  }

  // ---- The interface ----------------------------------------------------------------------------------------------

  function start() {
    if (stopped) return;
    if (state.phase === "idle") startSeries(false);
  }

  return {
    start,
    send(req, opts) {
      return new Promise<WireResponse>((resolve, reject) => {
        const p: Pending = { req, write: opts.write, host: hostOf(req.url), sent: false, resent: false, done: false, cancelled: false, links: new Set(), trips: new Map(), resolve, reject };
        if (opts.id) byId.set(opts.id, p);
        if (stopped) return fail(p, { name: "TunnelError", message: UNREACHABLE_TEXT });
        if (p.write) queueWrite(p);
        else queueRead(p);
      });
    },
    cancel(id, opts) {
      const p = byId.get(id);
      byId.delete(id);
      if (!p || p.done) return;
      if (p.sent) {
        // The page stopped waiting (its timeout): each link it has been on long enough failed to answer it in time. A tab
        // leaving, or a page that stopped waiting sooner (a screen closed), never counts, not even later as a stall.
        for (const [link, trip] of [...p.trips]) {
          if (opts?.gaveUp && now() - trip.t0 >= T.gaveUpMs) countTrip(link, p, trip, `no answer within ${Math.round((now() - trip.t0) / 1000)} s`);
          else dropTrip(trip);
        }
        // A read on its way runs on, but the page has given up on it (timed out, or the tab left): it is never sent
        // again on a new connection. A write keeps counting until it answers (its connection waits for it).
        if (!p.write) {
          p.cancelled = true;
          fail(p, { name: "Error", message: "cancelled" });
        }
        return;
      }
      p.cancelled = true;
      const i = waitingReads.indexOf(p);
      if (i >= 0) waitingReads.splice(i, 1);
      const j = waitingWrites.indexOf(p);
      if (j >= 0) waitingWrites.splice(j, 1);
      fail(p, { name: "Error", message: "cancelled" });
    },
    retry() {
      if (state.phase === "failed" || state.phase === "idle") startSeries(state.phase === "failed");
      // The keeper is already trying again by itself: the user's Try again just says so.
      else if (state.autoRetry && !state.retrying) set({ retrying: true });
    },
    replace(reason, hard = false) {
      if (!cur) {
        if (!seriesRunning) startSeries(false);
      } else if (hard) markDead(cur, reason);
      else if (!seriesRunning) {
        set({ detail: reason });
        startSeries(false);
      }
    },
    configure(c) {
      config = { ...config, ...c };
    },
    askEcho() {
      if (cur?.proven) echoOn(cur);
    },
    setMemory(m) {
      memory = { identities: (m.identities ?? []).slice(0, MAX_IDENTITIES).map((i) => ({ ...i })), exits: (m.exits ?? []).slice(0, MAX_EXITS).map((e) => ({ ...e })) };
    },
    getMemory: () => ({ identities: memory.identities.map((i) => ({ ...i })), exits: memory.exits.map((e) => ({ ...e })) }),
    getState: () => state,
    reset() {
      if (stopped) return;
      const ids = memory.identities.map((i) => i.id);
      memory = { identities: [], exits: memory.exits };
      saveMemory();
      for (const id of ids) if (!usedByLink(id)) deps.forget?.(id);
      // Supersede any attempt under way, then close every link: a read on it is not sent again on the new identity.
      series++;
      cancelKeepalive?.();
      cancelAutoRetry?.();
      for (const l of [...links]) {
        for (const p of l.inflight) if (!p.write) p.resent = true;
        closeLink(l);
      }
      failWaiting();
      failedSeries = 0;
      slowFails = 0;
      slowChecks = 0;
      clearFails();
      slowHeld = false;
      failSeries = -1;
      failStreak = 0;
      failQuietUntil = -Infinity;
      state = { phase: "idle", attempt: 0, reconnecting: false, switching: false, slow: false, retrying: false, autoRetry: false, generation: 0, reconnects: state.reconnects, connected: false };
      deps.onState?.(state);
      startSeries(false);
    },
    stop() {
      stopped = true;
      series++;
      cancelKeepalive?.();
      cancelAutoRetry?.();
      for (const l of [...links]) closeLink(l);
      failWaiting();
      clearFails();
      slowHeld = false;
      set({ phase: "idle", switching: false, slow: false, slowWhy: undefined, reconnecting: false, retrying: false, autoRetry: false });
    },
  };
}

/** The IP in an echo service's answer ({"ip":"…"} or plain text). */
export function parseIp(body: Uint8Array): string | undefined {
  const text = new TextDecoder().decode(body).trim();
  try {
    const j = JSON.parse(text) as { ip?: unknown };
    if (typeof j.ip === "string") return j.ip;
  } catch {}
  return /^[0-9a-f.:]{3,45}$/i.test(text) ? text : undefined;
}
