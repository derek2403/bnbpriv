// Reconnecting the Nym tunnel in the page (wallet-ui/nym/reconnect.ts, used by nym/tunnel.ts and routedFetch.ts),
// driven with a fake tunnel. The bug: one exit that stopped forwarding made every app unusable ("The mixnet exit isn't
// forwarding traffic. Reload to connect through another one."), public market data included, until the user reloaded
// the page. Now a dead exit starts a new client in the page, reads cut off by it go again once on the new tunnel,
// writes are never sent twice, and only after 3 failed attempts does the network bar ask the user.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  createSupervisor,
  MAX_ATTEMPTS,
  networkBar,
  READ_UNREACHABLE_TEXT,
  RECONNECTING_TEXT,
  TunnelError,
  TunnelResetError,
  UNREACHABLE_TEXT,
  WRITE_MAYBE_SENT_TEXT,
  WRITE_NOT_SENT_TEXT,
  type AttemptContext,
  type FetchFn,
  type SupervisorState,
} from '../../wallet-ui/nym/reconnect.ts';
import { captureWorker, SwappableWorker } from '../../wallet-ui/nym/workerSwap.ts';

const tick = () => new Promise<void>((r) => setTimeout(r, 0));
const never = <T>() => new Promise<T>(() => {});

/** One fake Nym client: whether its exit forwards, the requests it was handed, and a way to settle its probe. */
interface FakeClient {
  n: number;
  forwards: boolean;
  calls: string[];
  ctx?: AttemptContext;
  fetch: FetchFn;
  /** The probe's outcome: resolve (an answer came back) or reject (no answer in time). */
  proven: Promise<void>;
  prove(): void;
  refuse(e?: unknown): void;
}

function fakeClient(n: number, forwards: boolean): FakeClient {
  let prove!: () => void;
  let refuse!: (e?: unknown) => void;
  const proven = new Promise<void>((res, rej) => ((prove = res), (refuse = rej)));
  proven.catch(() => {});
  const c: FakeClient = {
    n,
    forwards,
    calls: [],
    proven,
    prove,
    refuse: (e) => refuse(e ?? new Error('no answer through the tunnel within 45 s')),
    fetch: async (input, init) => {
      const url = String(input);
      c.calls.push(`${init?.method ?? 'GET'} ${url}`);
      // A dead exit: the request goes in and nothing ever comes back.
      if (!c.forwards) return never<Response>();
      c.prove(); // the first answer through the tunnel proves its exit
      return new Response(JSON.stringify({ ok: true, client: n }), { status: 200 });
    },
  };
  return c;
}

/** A supervisor over fake clients: the n-th attempt gets a client whose exit forwards if `forwards[n - 1]`. */
function harness(forwards: boolean[], extra: { writeHoldMs?: number } = {}) {
  const clients: FakeClient[] = [];
  const states: SupervisorState[] = [];
  let restarts = 0;
  const waits: number[] = [];
  const sup = createSupervisor({
    open: async (ctx) => {
      const c = fakeClient(clients.length + 1, forwards[clients.length] ?? false);
      c.ctx = ctx;
      clients.push(c);
      ctx.connected(c.fetch);
      // An exit that forwards answers the tunnel's own check soon after connecting, even if the wallet asks nothing.
      if (c.forwards) void tick().then(() => c.prove());
      await c.proven;
    },
    restart: async () => {
      restarts++;
    },
    backoffMs: (n) => {
      waits.push(n);
      return 1;
    },
    // Backoff waits are instant here; a write's hold is a real wait.
    sleep: (ms) => (ms > 50 ? new Promise<void>((r) => setTimeout(r, ms)) : tick()),
    writeHoldMs: extra.writeHoldMs ?? 5,
    onChange: (s) => states.push(s),
  });
  const read = (url: string, signal?: AbortSignal) => sup.send((fetch) => fetch(url), { write: false, signal });
  const write = (url: string) => sup.send((fetch) => fetch(url, { method: 'POST' }), { write: true });
  return { sup, clients, states, read, write, restarts: () => restarts, waits };
}

void describe('Nym tunnel: reconnecting in the page', () => {
  void it('a dead exit: the read sent on it goes again on a new client and succeeds, without a reload', async () => {
    const h = harness([false, true]);
    const res = h.read('https://api.predict.fun/v1/markets');
    await tick();
    assert.equal(h.clients.length, 1);
    assert.deepEqual(h.clients[0]!.calls, ['GET https://api.predict.fun/v1/markets'], 'sent on the first connection, which forwards nothing');
    // The probe gives up on the first exit: a new client starts (a new identity, so a new gateway and exit).
    h.clients[0]!.refuse();
    const r = await res;
    assert.equal(r.status, 200);
    assert.equal((await r.json()).client, 2, 'answered through the second client');
    assert.equal(h.restarts(), 1, 'one new client, in the page');
    assert.deepEqual(h.clients[1]!.calls, ['GET https://api.predict.fun/v1/markets'], 'sent once more, on the new connection');
    const s = h.sup.getState();
    assert.equal(s.status, 'ready');
    assert.equal(s.generation, 2);
    assert.ok(h.states.some((x) => x.reconnecting && x.status === 'reconnecting'), 'said it was reconnecting meanwhile');
    assert.ok(!h.states.some((x) => x.status === 'failed'), 'never failed, so the bar never asked the user');
  });

  void it('a working tunnel that stops answering: requests in flight go again on the new one, new ones wait for it', async () => {
    const h = harness([true, true]);
    await h.sup.ready();
    // The exit stops forwarding after it was proven.
    h.clients[0]!.forwards = false;
    const inFlight = h.read('https://bsc-prebsc-dataseed.bnbchain.org/a');
    await tick();
    h.sup.lost(new Error('stopped answering'));
    assert.equal(h.sup.getState().status, 'reconnecting');
    const later = h.read('https://bsc-prebsc-dataseed.bnbchain.org/b');
    const [a, b] = await Promise.all([inFlight, later]);
    assert.equal((await a.json()).client, 2);
    assert.equal((await b.json()).client, 2);
    assert.deepEqual(h.clients[0]!.calls, ['GET https://bsc-prebsc-dataseed.bnbchain.org/a'], 'the later read never went to the dead connection');
    assert.equal(h.sup.getState().status, 'ready');
  });

  void it('a read is sent again only once: a second dead connection fails it with "Reconnecting to the mixnet…"', async () => {
    const h = harness([false, false, true]);
    const res = assert.rejects(h.read('https://api.predict.fun/v1/positions'), (e: unknown) => e instanceof TunnelResetError && e.message === RECONNECTING_TEXT);
    await tick();
    h.clients[0]!.refuse();
    await tick();
    await tick();
    assert.equal(h.clients.length, 2);
    h.clients[1]!.refuse();
    await res;
    // The third client works; the next read goes through it.
    const next = await h.read('https://api.predict.fun/v1/positions');
    assert.equal((await next.json()).client, 3);
  });

  void it('a read whose caller gave up is not sent again', async () => {
    const h = harness([false, true]);
    const abort = new AbortController();
    const res = assert.rejects(h.read('https://api.predict.fun/v1/markets', abort.signal), /timed out/);
    await tick();
    abort.abort(new Error('timed out'));
    await res;
    h.clients[0]!.refuse();
    await h.sup.ready();
    assert.deepEqual(h.clients[1]!.calls, [], 'nothing resent for a caller that is gone');
  });

  void it('a write in flight when its connection is replaced is not sent again, and says it may have gone through', async () => {
    const h = harness([true, true], { writeHoldMs: 5 });
    await h.sup.ready();
    h.clients[0]!.forwards = false;
    const res = assert.rejects(h.write('https://api.snapwallet.xyz/sponsor/execute'), (e: unknown) => e instanceof TunnelResetError && e.sent && e.message === WRITE_MAYBE_SENT_TEXT);
    await tick();
    assert.deepEqual(h.clients[0]!.calls, ['POST https://api.snapwallet.xyz/sponsor/execute']);
    h.sup.lost(new Error('stopped answering'));
    await res;
    await h.sup.ready();
    assert.equal(h.clients.length, 2);
    assert.deepEqual(h.clients[1]!.calls.filter((c) => c.startsWith('POST')), [], 'the write never went out on the new connection');
  });

  void it('a lost connection lets a write in flight finish before it is torn down', async () => {
    let answer!: (r: Response) => void;
    const h = harness([true, true], { writeHoldMs: 1_000 });
    await h.sup.ready();
    const res = h.sup.send(() => new Promise<Response>((r) => (answer = r)), { write: true });
    await tick();
    h.sup.lost(new Error('slow'));
    await tick();
    assert.equal(h.clients.length, 1, 'no new client while the write is still in flight');
    answer(new Response('{}', { status: 200 }));
    assert.equal((await res).status, 200, 'the write got its answer');
    await h.sup.ready();
    assert.equal(h.clients.length, 2, 'then the new client started');
  });

  void it('a write never goes out on a connection whose exit has not answered yet', async () => {
    const h = harness([false, false, false]);
    const res = assert.rejects(h.write('https://api.snapwallet.xyz/relay/withdraw'), (e: unknown) => e instanceof TunnelError && !(e instanceof TunnelResetError) && e.message === WRITE_NOT_SENT_TEXT);
    await tick();
    h.clients[0]!.refuse();
    await tick();
    await tick();
    h.clients[1]!.refuse();
    await tick();
    await tick();
    h.clients[2]!.refuse();
    await res;
    for (const c of h.clients) assert.deepEqual(c.calls, [], `nothing was sent through client ${c.n}`);
  });

  void it('3 failed attempts: the state fails and the network bar asks; Try again reconnects in the page', async () => {
    const h = harness([false, false, false, true]);
    const res = assert.rejects(h.read('https://api.predict.fun/v1/markets'), TunnelError);
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      await tick();
      await tick();
      h.clients[i]!.refuse();
    }
    await res;
    await assert.rejects(h.sup.ready(), TunnelError);
    const s = h.sup.getState();
    assert.equal(s.status, 'failed');
    assert.equal(s.error, UNREACHABLE_TEXT);
    assert.equal(s.attempt, MAX_ATTEMPTS);
    assert.equal(h.clients.length, MAX_ATTEMPTS, 'exactly 3 attempts');
    assert.equal(h.restarts(), MAX_ATTEMPTS - 1, 'a new client before each attempt after the first');
    assert.deepEqual(h.waits, [2, 3], 'a growing wait before attempts 2 and 3');
    // Requests fail at once now (nothing sent) rather than wait.
    await assert.rejects(h.read('https://api.predict.fun/v1/markets'), (e: unknown) => e instanceof TunnelError && e.message === READ_UNREACHABLE_TEXT);
    assert.equal(h.clients.length, MAX_ATTEMPTS);

    // The bar: "Couldn't reach the mixnet." with Try again (Maximum always; Balanced once an account needed it).
    const tunnel = { phase: 'failed' as const, reconnecting: false };
    assert.equal(networkBar(tunnel, { live: true, mode: 'maximum', needed: false }), 'down');
    assert.equal(networkBar(tunnel, { live: true, mode: 'balanced', needed: true }), 'down');
    assert.equal(networkBar(tunnel, { live: true, mode: 'balanced', needed: false }), 'none', 'Balanced: the main account works, nothing to ask');
    assert.equal(networkBar(tunnel, { live: true, mode: 'fast', needed: true }), 'none');
    assert.equal(networkBar(tunnel, { live: false, mode: 'maximum', needed: true }), 'none');

    // Try again: a new series in the page, the bar says it is reconnecting, then the new client works.
    assert.equal(h.sup.retry(), true);
    assert.equal(h.sup.getState().status, 'reconnecting');
    assert.equal(networkBar({ phase: 'connecting', reconnecting: true }, { live: true, mode: 'balanced', needed: true }), 'reconnecting');
    const r = await h.read('https://api.predict.fun/v1/markets');
    assert.equal((await r.json()).client, 4);
    assert.equal(h.sup.getState().status, 'ready');
    assert.equal(networkBar({ phase: 'ready', reconnecting: false }, { live: true, mode: 'maximum', needed: false }), 'none');
  });

  void it('an automatic reconnect never shows the failure bar, and in Balanced not even "Reconnecting…"', () => {
    const t = { phase: 'connecting' as const, reconnecting: true };
    assert.equal(networkBar(t, { live: true, mode: 'balanced', needed: false }), 'none');
    assert.equal(networkBar(t, { live: true, mode: 'maximum', needed: false }), 'reconnecting');
  });

  void it('without a way to start a new client, the first failure is final (the app then reloads on Try again)', async () => {
    const clients: FakeClient[] = [];
    const sup = createSupervisor({
      open: async (ctx) => {
        const c = fakeClient(clients.length + 1, false);
        clients.push(c);
        ctx.connected(c.fetch);
        c.refuse();
        await c.proven;
      },
      restart: async () => {},
      canRestart: () => false,
      sleep: () => tick(),
    });
    await assert.rejects(sup.ready(), TunnelError);
    assert.equal(sup.getState().status, 'failed');
    assert.equal(clients.length, 1);
  });

  void it('a stale request from a replaced connection fails at once in guard()', async () => {
    const h = harness([true, true]);
    await h.sup.ready();
    const g1 = h.sup.currentGeneration()!;
    h.sup.lost();
    await h.sup.ready();
    await assert.rejects(h.sup.guard(g1, Promise.resolve(1)), TunnelResetError);
    assert.equal(await h.sup.guard(h.sup.currentGeneration()!, Promise.resolve(2)), 2);
  });
});

/** A stand-in for the browser's Worker: records what it is sent, and answers "Loaded" when told to. */
class FakeWorker extends EventTarget {
  static made: FakeWorker[] = [];
  posted: unknown[] = [];
  terminated = false;
  url: string;
  constructor(url: string | URL) {
    super();
    this.url = String(url);
    FakeWorker.made.push(this);
  }
  postMessage(message: unknown) {
    this.posted.push(message);
  }
  terminate() {
    this.terminated = true;
  }
  emit(data: unknown) {
    this.dispatchEvent(new MessageEvent('message', { data }));
  }
}

void describe('Nym tunnel: a new worker in the same page (mix-fetch keeps one per page)', () => {
  void it('captures the worker the library makes, passes messages both ways, and restores the global Worker', () => {
    FakeWorker.made = [];
    const scope: { Worker?: unknown } = { Worker: FakeWorker };
    let made: unknown;
    const { result, worker } = captureWorker(() => {
      made = new (scope.Worker as new (u: string) => Worker)('blob:tunnel');
      return 'setup';
    }, scope);
    assert.equal(result, 'setup');
    assert.ok(worker instanceof SwappableWorker);
    assert.equal(made, worker, 'the library got the stand-in');
    assert.equal(scope.Worker, FakeWorker, 'the global Worker is back');
    const real = FakeWorker.made[0]!;
    const seen: unknown[] = [];
    worker!.addEventListener('message', (e) => seen.push((e as MessageEvent).data));
    assert.equal(worker!.loaded, false, 'not replaceable before its first load worked (the library would keep a failed handle)');
    real.emit({ kind: 'Loaded' });
    assert.equal(worker!.loaded, true);
    worker!.postMessage({ id: '1', type: 'APPLY' });
    real.emit({ id: '1', value: 'ok' });
    assert.deepEqual(real.posted, [{ id: '1', type: 'APPLY' }]);
    assert.deepEqual(seen, [{ kind: 'Loaded' }, { id: '1', value: 'ok' }], 'the first Loaded reaches the library');
  });

  void it('restart ends the old worker, starts a new one from the same script, and holds messages until it has loaded', async () => {
    FakeWorker.made = [];
    const w = new SwappableWorker(FakeWorker as unknown as new (u: string | URL) => Worker, 'blob:tunnel');
    const seen: unknown[] = [];
    w.addEventListener('message', (e) => seen.push((e as MessageEvent).data));
    const first = FakeWorker.made[0]!;
    first.emit({ kind: 'Loaded' });
    const restarted = w.restart(1_000);
    assert.equal(first.terminated, true, 'the old worker (and its Nym client) is gone');
    const second = FakeWorker.made[1]!;
    assert.equal(second.url, 'blob:tunnel');
    w.postMessage({ id: '2', type: 'APPLY', path: ['setupMixTunnel'] });
    assert.deepEqual(second.posted, [], 'held until the new worker has loaded (its handler only exists from then)');
    first.emit({ id: 'late' }); // the old one says nothing more that counts
    second.emit({ kind: 'Loaded' });
    await restarted;
    assert.deepEqual(second.posted, [{ id: '2', type: 'APPLY', path: ['setupMixTunnel'] }]);
    second.emit({ id: '2', value: null });
    assert.deepEqual(seen, [{ kind: 'Loaded' }, { id: '2', value: null }], "the restart's Loaded and the old worker's late message aren't passed on");
    assert.equal(w.spawned, 2);
  });

  void it('a new worker that never loads fails the restart', async () => {
    FakeWorker.made = [];
    const w = new SwappableWorker(FakeWorker as unknown as new (u: string | URL) => Worker, 'blob:tunnel');
    await assert.rejects(w.restart(5), /didn't load/);
  });
});
