// The Nym tunnel's keeper (wallet-ui/nym/hostCore.ts), its port messages (relay.ts) and the network bar
// (reconnect.ts), driven with fake Nym clients. The problems it fixes: a dead exit or a stalled tunnel left account
// reads failing ("The mixnet exit isn't forwarding traffic") until a reconnect that cut them off, a write could sit on a
// dead connection, and every new tab or reload paid ~10 s to connect. Now the tunnel connects early, one keeper serves
// every tab, a keepalive notices a dead exit before the user does, a new connection is set up beside the old one and
// takes over once it answers (reads go again once, writes never), and identities and good exits are reused.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import {
  createTunnelHost,
  READ_UNREACHABLE_TEXT as HOST_READ_UNREACHABLE,
  RECONNECTING_TEXT as HOST_RECONNECTING,
  SLOW_KEEPALIVE_TEXT,
  SLOW_REQUESTS_TEXT,
  UNREACHABLE_TEXT as HOST_UNREACHABLE,
  WRITE_MAYBE_SENT_TEXT as HOST_WRITE_MAYBE_SENT,
  WRITE_NOT_SENT_TEXT as HOST_WRITE_NOT_SENT,
  type HostConfig,
  type HostMemory,
  type HostState,
  type HostTimings,
  type TunnelClient,
  type WireRequest,
  type WireResponse,
} from '../../wallet-ui/nym/hostCore.ts';
import {
  CONNECT_TIMEOUT_TEXT,
  networkBar,
  READ_UNREACHABLE_TEXT,
  RECONNECTING_TEXT,
  UNREACHABLE_TEXT,
  WRITE_MAYBE_SENT_TEXT,
  WRITE_NOT_SENT_TEXT,
  TunnelError,
  tunnelProgress,
  untilTunnel,
  type WaitTunnel,
} from '../../wallet-ui/nym/reconnect.ts';
import { canShare, createPortClient, createRelay, LOST_READ_TEXT, LOST_WRITE_TEXT, type FromHost } from '../../wallet-ui/nym/relay.ts';
import { readLogLine, transformWorkerSource } from '../../wallet-ui/nym/smolmix.ts';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const never = <T>() => new Promise<T>(() => {});

/** Polls until `ok()` (or fails after `ms`). */
async function until(ok: () => boolean, ms = 2_000, what = 'condition') {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await sleep(2);
  }
}

interface FakeSpec {
  /** Its exit forwards (answers come back). Can be turned off later: the exit dies. */
  forwards: boolean;
  /** Setup fails at this stage. */
  fails?: 'gateway' | 'exit';
  /** Setup takes this long. */
  setupMs?: number;
  /** A request whose URL contains "slow" takes this long to answer. */
  slowMs?: number;
  /** A request whose URL contains this fails at once in transit (a transport error, no answer). */
  rejectMatch?: string;
  /** A request whose URL contains "http-error" is answered with this HTTP status by the remote server. */
  errorStatus?: number;
  /** A request whose URL contains this never answers (that host stalls; others answer). */
  hangMatch?: string;
}

interface FakeClient extends TunnelClient {
  n: number;
  spec: FakeSpec;
  calls: string[];
  setups: { clientId: string; preferredIpr?: string }[];
  closed: boolean;
}

const body = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));

/** A Nym client whose exit answers every request (or nothing, once spec.forwards is false). */
function fakeClient(n: number, spec: FakeSpec): FakeClient {
  let stage: 'start' | 'gateway' | 'exit' | 'ready' = 'start';
  let gateway: string | undefined;
  let exit: string | undefined;
  const c: FakeClient = {
    n,
    spec,
    calls: [],
    setups: [],
    closed: false,
    async setup(opts) {
      c.setups.push(opts);
      stage = 'gateway';
      gateway = `gw-${opts.clientId}`;
      await sleep(spec.setupMs ?? 1);
      if (spec.fails === 'gateway') throw new Error('gateway client error: timed out');
      stage = 'exit';
      exit = opts.preferredIpr ?? `ipr-${n}.key@gw`;
      if (spec.fails === 'exit') throw new Error('IPR connect attempts exhausted');
      stage = 'ready';
    },
    async fetch(req: WireRequest): Promise<WireResponse> {
      c.calls.push(`${req.method} ${req.url}`);
      if (c.closed) throw new Error('closed');
      if (c.spec.rejectMatch && req.url.includes(c.spec.rejectMatch)) throw new Error('connection reset by the exit');
      if (!c.spec.forwards || (c.spec.hangMatch && req.url.includes(c.spec.hangMatch))) return never();
      await sleep(req.url.includes('slow') ? (c.spec.slowMs ?? 1) : 1);
      if (!c.spec.forwards) return never();
      if (req.url.includes('http-error')) return { status: c.spec.errorStatus ?? 503, statusText: 'Service Unavailable', headers: [], body: body({ client: n, url: req.url }) };
      return { status: 200, statusText: 'OK', headers: [['content-type', 'application/json']], body: body({ client: n, url: req.url }) };
    },
    alive: async () => !c.closed,
    info: () => ({ gateway, exit, stage }),
    close() {
      c.closed = true;
    },
  };
  return c;
}

const PROBE: WireRequest = { url: 'https://rpc.example/', method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"method":"eth_chainId"}' };
const HEALTH: WireRequest = { url: 'https://api.example/health', method: 'GET', headers: {} };
const CONFIG: HostConfig = { probeTargets: [PROBE, HEALTH], keepaliveTargets: [PROBE, HEALTH], readyTargets: [] };
/** Short waits so a test runs in milliseconds; the keepalive is off unless a test turns it on. */
const FAST: Partial<HostTimings> = {
  keepaliveMs: 60_000,
  checkTimeoutMs: 30,
  slowCheckMs: 10_000,
  setupTimeoutMs: 1_000,
  probeTimeoutMs: 300,
  probeBackupMs: 50,
  writeHoldMs: 60,
  backoffMs: [0, 1, 1],
  autoRetryMs: [600_000],
  echoDelayMs: 600_000,
  stallQuietMs: 0,
  slowFailMs: 0,
};

/** A keeper over fake clients: the n-th client made gets plan[n - 1] (default: its exit forwards). */
function harness(plan: Partial<FakeSpec>[] = [], timings: Partial<HostTimings> = {}, memory?: HostMemory, createDelayMs = 0) {
  const clients: FakeClient[] = [];
  const states: HostState[] = [];
  const saved: HostMemory[] = [];
  const forgotten: string[] = [];
  let ids = 0;
  const host = createTunnelHost(
    {
      createClient: async () => {
        if (createDelayMs) await sleep(createDelayMs);
        const c = fakeClient(clients.length + 1, { forwards: true, ...plan[clients.length] });
        clients.push(c);
        return c;
      },
      newId: () => `id-${++ids}`,
      // Timers that don't keep the test process alive (the keepalive and the automatic retry run for good).
      timer: (fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref();
        return () => clearTimeout(t);
      },
      forget: (id) => forgotten.push(id),
      onState: (s) => states.push(s),
      onMemory: (m) => saved.push(m),
    },
    CONFIG,
    { ...FAST, ...timings },
  );
  if (memory) host.setMemory(memory);
  const read = (url: string) => host.send({ url, method: 'GET', headers: {} }, { write: false });
  const write = (url: string, id?: string) => host.send({ url, method: 'POST', headers: {}, body: '{}' }, { write: true, id });
  const json = (r: WireResponse) => JSON.parse(new TextDecoder().decode(r.body)) as { client: number; url: string };
  return { host, clients, states, saved, forgotten, read, write, json };
}

void describe('Nym tunnel keeper: connecting early and staying connected', () => {
  void it('connects early: start() sets up and proves a client before anything is asked, so the first read goes out at once', async () => {
    const h = harness();
    h.host.start();
    await until(() => h.host.getState().phase === 'ready', 2_000, 'ready');
    // Proven by its own check (names nobody), not by a wallet request.
    assert.deepEqual(h.clients[0]!.calls, [`POST ${PROBE.url}`]);
    const t0 = Date.now();
    const r = await h.read('https://rpc.example/balance');
    assert.ok(Date.now() - t0 < 50, 'the read did not wait for a connection');
    assert.equal(h.json(r).client, 1);
    assert.equal(h.clients.length, 1);
    assert.equal(h.host.getState().generation, 1);
    assert.ok(h.host.getState().connectedSince);
  });

  void it('a read that arrives while connecting goes out the moment the client connects, and its answer proves the exit', async () => {
    const h = harness([{ forwards: true, setupMs: 20 }]);
    const pending = h.read('https://rpc.example/balance');
    await until(() => h.host.getState().phase === 'ready');
    assert.equal(h.json(await pending).client, 1);
    // The read itself was the proof: the keeper didn't ask its own check.
    assert.deepEqual(h.clients[0]!.calls, ['GET https://rpc.example/balance']);
    assert.equal(h.host.getState().firstHost, 'rpc.example');
  });

  void it('a write never goes out on a connection whose exit has not answered yet', async () => {
    const h = harness([{ forwards: false }, { forwards: true }]);
    h.host.start();
    await until(() => h.clients.length === 1 && h.host.getState().phase === 'probing');
    const w = h.write('https://relay.example/tx');
    await sleep(20);
    assert.deepEqual(h.clients[0]!.calls.filter((c) => c.startsWith('POST https://relay')), []);
    const r = await w;
    assert.equal(h.json(r).client, 2);
    assert.equal(h.clients[0]!.calls.filter((c) => c.includes('relay.example')).length, 0);
  });

  void it('keepalive: an idle exit that stops answering is noticed, replaced beside it, and the next read just works', async () => {
    const h = harness([], { keepaliveMs: 30 });
    h.host.start();
    await until(() => h.host.getState().phase === 'ready');
    // The exit dies while nothing is being asked.
    h.clients[0]!.spec.forwards = false;
    await until(() => h.host.getState().generation === 2 && h.host.getState().phase === 'ready', 3_000, 'a new connection');
    const s = h.host.getState();
    assert.equal(s.reconnects, 1);
    assert.equal(s.connected, true);
    assert.ok(h.clients[0]!.calls.includes(`GET ${HEALTH.url}`), 'the keepalive asked the backend health too');
    assert.ok(h.states.some((x) => x.lastCheck && !x.lastCheck.ok), 'a failed check was recorded');
    // The dead exit is remembered as failed, and its client is closed.
    assert.ok(h.host.getMemory().exits.some((e) => e.ipr === 'ipr-1.key@gw' && e.failedAt));
    await until(() => h.clients[0]!.closed);
    assert.equal(h.json(await h.read('https://rpc.example/balance')).client, 2);
    // Never a failure on screen: no "failed" state along the way.
    assert.ok(!h.states.some((x) => x.phase === 'failed'));
  });

  void it('a healthy idle tunnel is checked with requests that name nobody, and stays on the same connection', async () => {
    const h = harness([], { keepaliveMs: 20 });
    h.host.start();
    await until(() => h.host.getState().phase === 'ready');
    await until(() => h.clients[0]!.calls.length >= 4, 2_000, 'keepalive checks');
    for (const c of h.clients[0]!.calls) assert.ok(c === `POST ${PROBE.url}` || c === `GET ${HEALTH.url}`, c);
    assert.equal(h.clients.length, 1);
    assert.equal(h.host.getState().lastCheck?.ok, true);
    h.host.stop();
  });
});

void describe('Nym tunnel keeper: make before break', () => {
  void it('switching exits while reads keep coming: none fails, nothing waits for a connection, the old client closes after', async () => {
    const h = harness();
    h.host.start();
    await until(() => h.host.getState().phase === 'ready');
    const results: Promise<WireResponse>[] = [];
    let stop = false;
    const pump = (async () => {
      while (!stop) {
        results.push(h.read(`https://rpc.example/r${results.length}`));
        await sleep(2);
      }
    })();
    await sleep(10);
    h.host.replace('test', false);
    await until(() => h.host.getState().generation === 2, 2_000, 'the switch');
    await sleep(10);
    stop = true;
    await pump;
    const answers = await Promise.all(results);
    assert.ok(answers.length > 5);
    assert.ok(answers.every((r) => r.status === 200));
    // The phase never left "ready": the switch happened beside the working connection.
    assert.ok(h.states.every((x) => x.phase === 'ready' || x.generation === 0 || x.reconnects === 0));
    assert.ok(!h.states.some((x) => x.reconnects === 1 && x.phase !== 'ready'));
    assert.ok(h.states.some((x) => x.switching));
    await until(() => h.clients[0]!.closed, 2_000, 'the old client to close');
    // The old exit isn't preferred for the new connection.
    assert.notEqual(h.clients[1]!.setups[0]!.preferredIpr, 'ipr-1.key@gw');
  });

  void it('a dead exit with reads in flight: they go once more on the new connection and succeed', async () => {
    const h = harness();
    h.host.start();
    await until(() => h.host.getState().phase === 'ready');
    h.clients[0]!.spec.forwards = false;
    const reads = [h.read('https://rpc.example/a'), h.read('https://rpc.example/b')];
    await sleep(5);
    h.host.replace('the exit stopped answering', true);
    const answers = await Promise.all(reads);
    assert.deepEqual(answers.map((r) => h.json(r).client), [2, 2]);
    // Each read went out once on each connection: once on the dead one, once on the new one.
    assert.equal(h.clients[0]!.calls.filter((c) => c === 'GET https://rpc.example/a').length, 1);
    assert.equal(h.clients[1]!.calls.filter((c) => c === 'GET https://rpc.example/a').length, 1);
  });

  void it('a write in flight when its exit dies is never sent again, and says it may have gone through', async () => {
    const h = harness();
    h.host.start();
    await until(() => h.host.getState().phase === 'ready');
    h.clients[0]!.spec.forwards = false;
    const w = h.write('https://relay.example/tx');
    await sleep(5);
    h.host.replace('the exit stopped answering', true);
    await assert.rejects(w, (e: Error & { wire?: { name: string; sent?: boolean } }) => {
      assert.equal(e.message, WRITE_MAYBE_SENT_TEXT);
      assert.equal(e.wire?.name, 'TunnelResetError');
      assert.equal(e.wire?.sent, true);
      return true;
    });
    const posts = h.clients.flatMap((c) => c.calls.filter((x) => x === 'POST https://relay.example/tx'));
    assert.equal(posts.length, 1, 'sent exactly once');
    // A new write goes out on the new connection.
    assert.equal(h.json(await h.write('https://relay.example/tx2')).client, 2);
  });

  void it('a write in flight on a connection replaced while it still works finishes there', async () => {
    const h = harness();
    h.host.start();
    await until(() => h.host.getState().phase === 'ready');
    const w = h.write('https://relay.example/tx');
    h.host.replace('test', false);
    assert.equal(h.json(await w).client, 1);
    await until(() => h.host.getState().generation === 2);
  });

  void it('a read sent again is sent only once: a second dead connection fails it', async () => {
    const h = harness([{ forwards: true }, { forwards: false }, { forwards: true }], { probeTimeoutMs: 40 });
    h.host.start();
    await until(() => h.host.getState().phase === 'ready');
    h.clients[0]!.spec.forwards = false;
    const r = h.read('https://rpc.example/a');
    await sleep(5);
    h.host.replace('dead', true);
    // Client 2 connects but forwards nothing: the read sent again on it dies with it.
    await assert.rejects(r, (e: Error) => e.message === RECONNECTING_TEXT);
    await until(() => h.host.getState().phase === 'ready' && h.host.getState().generation === 3, 3_000);
  });

  void it('a request cancelled before it was sent is never sent', async () => {
    const h = harness([{ forwards: true, setupMs: 30 }]);
    const w = h.write('https://relay.example/tx', 'w1');
    h.host.cancel('w1');
    await assert.rejects(w);
    await until(() => h.host.getState().phase === 'ready');
    await sleep(10);
    assert.equal(h.clients[0]!.calls.filter((c) => c.includes('relay.example')).length, 0);
  });
});

void describe('Nym tunnel keeper: fast reconnects', () => {
  void it('reuses a known identity (no new registration) and the exit that answered last time', async () => {
    const memory: HostMemory = { identities: [{ id: 'known-a', okAt: Date.now() - 1_000, gateway: 'gw-known-a' }], exits: [{ ipr: 'good.key@gw', okAt: Date.now() - 1_000, setupMs: 4_000 }] };
    const h = harness([], {}, memory);
    h.host.start();
    await until(() => h.host.getState().phase === 'ready');
    assert.deepEqual(h.clients[0]!.setups[0], { clientId: 'known-a', preferredIpr: 'good.key@gw' });
    assert.equal(h.host.getState().reused, true);
    assert.equal(h.host.getState().exit, 'good.key@gw');
  });

  void it('a switch uses the other identity, then back: two identities, alternating, never a third', async () => {
    const h = harness();
    h.host.start();
    await until(() => h.host.getState().phase === 'ready');
    for (let g = 2; g <= 4; g++) {
      h.host.replace('test', false);
      await until(() => h.host.getState().generation === g && h.host.getState().phase === 'ready', 2_000, `generation ${g}`);
    }
    assert.deepEqual(h.clients.map((c) => c.setups[0]!.clientId), ['id-1', 'id-2', 'id-1', 'id-2']);
    // From the third client on, the identity has connected before: no new registration.
    assert.deepEqual(h.states.filter((s) => s.phase === 'ready' && s.generation > 0).map((s) => s.reused).filter((v, i, a) => i === 0 || a[i - 1] !== v), [false, true]);
    assert.equal(h.host.getMemory().identities.length, 2);
  });

  void it('a gateway that fails replaces its identity; an exit that fails keeps the identity and skips the exit', async () => {
    const memory: HostMemory = { identities: [{ id: 'known-a', okAt: Date.now() - 1_000 }], exits: [{ ipr: 'bad.key@gw', okAt: Date.now() - 1_000 }] };
    const h = harness([{ forwards: true, fails: 'exit' }, { forwards: true, fails: 'gateway' }, { forwards: true }], {}, memory);
    h.host.start();
    await until(() => h.host.getState().phase === 'ready', 3_000);
    const ids = h.clients.map((c) => c.setups[0]!.clientId);
    // 1: known-a with its remembered exit, which fails at the exit; 2: known-a again (kept), no exit preferred (the bad
    // one is skipped), fails at the gateway; 3: a new identity.
    assert.deepEqual(ids, ['known-a', 'known-a', 'id-1']);
    assert.equal(h.clients[0]!.setups[0]!.preferredIpr, 'bad.key@gw');
    assert.equal(h.clients[1]!.setups[0]!.preferredIpr, undefined);
    assert.ok(h.forgotten.includes('known-a'), 'the failed identity\'s storage is dropped');
    assert.ok(!h.host.getMemory().identities.some((i) => i.id === 'known-a'));
    assert.ok(h.host.getMemory().exits.some((e) => e.ipr === 'bad.key@gw' && e.failedAt));
  });
});

void describe('Nym tunnel keeper: when every attempt fails', () => {
  void it('3 failed attempts: failed, requests fail at once; Try again says Reconnecting… and connects', async () => {
    const h = harness([{ forwards: false }, { forwards: false }, { forwards: false }, { forwards: true }], { probeTimeoutMs: 30 });
    const r = h.read('https://rpc.example/a').then(
      () => 'answered',
      (e: Error) => e.message,
    );
    await until(() => h.host.getState().phase === 'failed', 3_000, 'failed');
    // Sent on the first connection, once more on the second, then failed: never answered by a dead exit.
    assert.equal(await r, RECONNECTING_TEXT);
    const s = h.host.getState();
    assert.equal(s.error, UNREACHABLE_TEXT);
    assert.equal(s.attempt, 3);
    await assert.rejects(h.read('https://rpc.example/b'), (e: Error) => e.message === READ_UNREACHABLE_TEXT);
    await assert.rejects(h.write('https://relay.example/tx'), (e: Error) => e.message === WRITE_NOT_SENT_TEXT);
    assert.equal(networkBar(s, { live: true, mode: 'maximum', needed: false }), 'down');
    h.host.retry();
    assert.equal(h.host.getState().retrying, true);
    assert.equal(networkBar(h.host.getState(), { live: true, mode: 'maximum', needed: false }), 'reconnecting');
    await until(() => h.host.getState().phase === 'ready', 3_000);
    assert.equal(h.host.getState().retrying, false);
    assert.equal(networkBar(h.host.getState(), { live: true, mode: 'maximum', needed: false }), 'none');
  });

  void it('after a failure the keeper tries again by itself; the failure stays on screen until one works', async () => {
    const h = harness([{ forwards: false }, { forwards: false }, { forwards: false }, { forwards: false, setupMs: 40 }, { forwards: true }], { probeTimeoutMs: 20, autoRetryMs: [30] });
    h.host.start();
    await until(() => h.host.getState().phase === 'failed', 3_000, 'failed');
    await until(() => h.host.getState().autoRetry, 1_000, 'the automatic retry');
    const s = h.host.getState();
    assert.equal(s.phase, 'connecting');
    assert.equal(networkBar(s, { live: true, mode: 'maximum', needed: false }), 'down');
    // Try again while it is already retrying: no second series, the bar just says it is reconnecting.
    h.host.retry();
    assert.equal(networkBar(h.host.getState(), { live: true, mode: 'maximum', needed: false }), 'reconnecting');
    await until(() => h.host.getState().phase === 'ready', 3_000, 'ready');
    assert.equal(h.clients.length, 5);
    assert.equal(networkBar(h.host.getState(), { live: true, mode: 'maximum', needed: false }), 'none');
  });

  void it('an automatic reconnect never shows the bar; only a failure, or the user\'s Try again after one, does', () => {
    const auto = { phase: 'connecting' as const, reconnecting: true, retrying: false };
    assert.equal(networkBar(auto, { live: true, mode: 'maximum', needed: false }), 'none');
    assert.equal(networkBar(auto, { live: true, mode: 'balanced', needed: true }), 'none');
    assert.equal(networkBar({ phase: 'failed' }, { live: true, mode: 'balanced', needed: false }), 'none');
    assert.equal(networkBar({ phase: 'failed' }, { live: true, mode: 'balanced', needed: true }), 'down');
    assert.equal(networkBar({ phase: 'connecting', retrying: true }, { live: true, mode: 'balanced', needed: true }), 'reconnecting');
    assert.equal(networkBar({ phase: 'failed' }, { live: true, mode: 'fast', needed: true }), 'none');
  });

  void it('the keeper and the app say the same words', () => {
    assert.equal(HOST_UNREACHABLE, UNREACHABLE_TEXT);
    assert.equal(HOST_READ_UNREACHABLE, READ_UNREACHABLE_TEXT);
    assert.equal(HOST_WRITE_NOT_SENT, WRITE_NOT_SENT_TEXT);
    assert.equal(HOST_WRITE_MAYBE_SENT, WRITE_MAYBE_SENT_TEXT);
    assert.equal(HOST_RECONNECTING, RECONNECTING_TEXT);
    assert.equal(LOST_READ_TEXT, RECONNECTING_TEXT);
    assert.equal(LOST_WRITE_TEXT, WRITE_MAYBE_SENT_TEXT);
  });
});

void describe('Nym tunnel: one keeper for every tab', () => {
  /** A relay (the SharedWorker's, or a page's own) over a harness's keeper. */
  function hub(shared: boolean, plan: Partial<FakeSpec>[] = []) {
    const h = harness(plan);
    let made = 0;
    const relay = createRelay(({ memory }) => {
      made++;
      h.host.setMemory(memory);
      return h.host;
    }, shared);
    return { h, relay, made: () => made };
  }
  const hello = { memory: { identities: [], exits: [] }, config: CONFIG };

  void it('two tabs share one tunnel: one Nym client, both get answers, and the second tab finds it ready at once', async () => {
    const { h, relay, made } = hub(true);
    // Patch the keeper's state onto the relay, as the SharedWorker does.
    const host = h.host;
    const tab1 = new MessageChannel();
    relay.connect(tab1.port2);
    const states1: HostState[] = [];
    const c1 = createPortClient(tab1.port1, hello, { state: (s) => states1.push(s) });
    await c1.welcome;
    c1.post({ t: 'start' });
    const pollState = setInterval(() => relay.state(host.getState()), 2);
    await until(() => host.getState().phase === 'ready');
    // A second tab (or a reload while the first is open).
    const tab2 = new MessageChannel();
    relay.connect(tab2.port2);
    const c2 = createPortClient(tab2.port1, hello);
    const t0 = Date.now();
    const w = await c2.welcome;
    assert.equal(w.state.phase, 'ready', 'connected already');
    assert.equal(w.shared, true);
    assert.equal(w.clients, 2);
    assert.ok(Date.now() - t0 < 100);
    const [a, b] = await Promise.all([c1.send({ url: 'https://rpc.example/1', method: 'GET', headers: {} }, false), c2.send({ url: 'https://rpc.example/2', method: 'GET', headers: {} }, false)]);
    assert.equal(h.json(a).client, 1);
    assert.equal(h.json(b).client, 1);
    assert.equal(made(), 1);
    assert.equal(h.clients.length, 1);
    // A tab that leaves doesn't take the tunnel with it.
    c1.bye();
    assert.equal(h.json(await c2.send({ url: 'https://rpc.example/3', method: 'GET', headers: {} }, false)).client, 1);
    assert.equal(relay.clients(), 1);
    clearInterval(pollState);
    host.stop();
    tab1.port1.close();
    tab2.port1.close();
  });

  void it('errors cross the port with their kind: a write that may have gone through stays a TunnelResetError', async () => {
    const { h, relay } = hub(true);
    const ch = new MessageChannel();
    relay.connect(ch.port2);
    const c = createPortClient(ch.port1, hello);
    await c.welcome;
    c.post({ t: 'start' });
    await until(() => h.host.getState().phase === 'ready');
    h.clients[0]!.spec.forwards = false;
    const w = c.send({ url: 'https://relay.example/tx', method: 'POST', headers: {}, body: '{}' }, true);
    await sleep(5);
    c.post({ t: 'replace', reason: 'dead', hard: true });
    await assert.rejects(w, (e: Error & { wire?: { name: string; sent?: boolean } }) => e.name === 'TunnelResetError' && e.wire?.sent === true && e.message === WRITE_MAYBE_SENT_TEXT);
    h.host.stop();
    ch.port1.close();
  });

  void it('without SharedWorker (or in the extension) the page runs its own keeper, the same way', async () => {
    assert.equal(canShare({ SharedWorker: undefined, protocol: 'https:' }), false);
    assert.equal(canShare({ SharedWorker: function SharedWorker() {}, protocol: 'chrome-extension:' }), false);
    assert.equal(canShare({ SharedWorker: function SharedWorker() {}, protocol: 'https:', forcePage: true }), false);
    assert.equal(canShare({ SharedWorker: function SharedWorker() {}, protocol: 'https:' }), true);
    // The page's own keeper: the same relay and messages over a MessageChannel (nym/hostClient.ts pageHost).
    const { h, relay } = hub(false);
    const ch = new MessageChannel();
    relay.connect(ch.port2);
    const seen: FromHost[] = [];
    ch.port1.addEventListener('message', (ev) => seen.push(ev.data as FromHost));
    const c = createPortClient(ch.port1, hello);
    const w = await c.welcome;
    assert.equal(w.shared, false);
    const r = await c.send({ url: 'https://rpc.example/1', method: 'GET', headers: {} }, false);
    assert.equal(h.json(r).client, 1);
    h.host.stop();
    ch.port1.close();
  });
});

void describe('Nym tunnel keeper: review fixes (no leaks, no cut-off writes, no carry-over between wallets)', () => {
  void it('a client still being made when its attempt is superseded is closed, not leaked', async () => {
    const h = harness([], {}, undefined, 30);
    h.host.start();
    await sleep(5);
    // Stopped (or reset, or a newer series) while createClient is still under way: closeLink had no client to close.
    h.host.stop();
    await until(() => h.clients.length === 1, 1_000, 'the client to be made');
    await until(() => h.clients[0]!.closed, 1_000, 'the late client to be closed');
    assert.deepEqual(h.clients[0]!.setups, [], 'it was never set up');
  });

  void it('a read the page gave up on (timeout, tab closed) is not sent again when its connection dies', async () => {
    const h = harness();
    h.host.start();
    await until(() => h.host.getState().phase === 'ready');
    h.clients[0]!.spec.forwards = false;
    const r = h.host.send({ url: 'https://rpc.example/given-up', method: 'GET', headers: {} }, { write: false, id: 'r1' });
    await sleep(5);
    h.host.cancel('r1');
    await assert.rejects(r);
    h.host.replace('dead', true);
    await until(() => h.host.getState().generation === 2 && h.host.getState().phase === 'ready', 2_000, 'the new connection');
    await sleep(10);
    assert.ok(!h.clients[1]!.calls.some((c) => c.includes('given-up')), 'not sent again');
  });

  void it('a slow write on a connection replaced while it still works finishes there, even past writeHoldMs', async () => {
    const h = harness([{ forwards: true, slowMs: 200 }]);
    h.host.start();
    await until(() => h.host.getState().phase === 'ready');
    const w = h.write('https://relay.example/slow-tx');
    await sleep(2);
    h.host.replace('test', false);
    await until(() => h.host.getState().generation === 2, 2_000, 'the switch');
    // writeHoldMs is 60 ms here: the old connection must not be closed under the write.
    const r = await w;
    assert.equal(h.json(r).client, 1);
    assert.equal(h.clients.flatMap((c) => c.calls.filter((x) => x.includes('slow-tx'))).length, 1);
    await until(() => h.clients[0]!.closed, 1_000, 'the old client to close once its write answered');
  });

  void it('reset (the wallet was removed): identities dropped, a fresh one connects, nothing on the old connection is sent again', async () => {
    const memory: HostMemory = { identities: [{ id: 'old-a', okAt: Date.now() - 1_000 }, { id: 'old-b', okAt: Date.now() - 2_000 }], exits: [{ ipr: 'good.key@gw', okAt: Date.now() - 1_000 }] };
    const h = harness([], {}, memory);
    h.host.start();
    await until(() => h.host.getState().phase === 'ready');
    assert.equal(h.clients[0]!.setups[0]!.clientId, 'old-a');
    h.clients[0]!.spec.forwards = false;
    const r = h.read('https://rpc.example/old-wallet-read');
    const w = h.write('https://relay.example/old-wallet-tx');
    await sleep(5);
    h.host.reset();
    await assert.rejects(r, (e: Error & { wire?: { name: string } }) => e.wire?.name === 'TunnelResetError');
    await assert.rejects(w, (e: Error) => e.message === WRITE_MAYBE_SENT_TEXT);
    assert.ok(h.clients[0]!.closed);
    await until(() => h.host.getState().phase === 'ready', 2_000, 'the fresh connection');
    // A brand-new identity: neither remembered one is used again, and both are deleted.
    assert.equal(h.clients[1]!.setups[0]!.clientId, 'id-1');
    assert.ok(h.forgotten.includes('old-a') && h.forgotten.includes('old-b'));
    assert.ok(!h.host.getMemory().identities.some((i) => i.id.startsWith('old-')));
    // The new connection never carried the old wallet's requests.
    assert.ok(!h.clients[1]!.calls.some((c) => c.includes('old-wallet')));
    // Public exits are kept (they name nobody).
    assert.ok(h.host.getMemory().exits.some((e) => e.ipr === 'good.key@gw'));
    assert.equal(h.host.getState().connected, true);
  });
});

void describe('Nym tunnel: the shared hub across tabs (review)', () => {
  const hello = { memory: { identities: [], exits: [] }, config: CONFIG };

  void it('each answer reaches only the tab that asked, even when two tabs use the same request ids', async () => {
    const h = harness();
    const relay = createRelay(() => h.host, true);
    const t1 = new MessageChannel();
    const t2 = new MessageChannel();
    relay.connect(t1.port2);
    relay.connect(t2.port2);
    const c1 = createPortClient(t1.port1, hello);
    const c2 = createPortClient(t2.port1, hello);
    await Promise.all([c1.welcome, c2.welcome]);
    const seen2: FromHost[] = [];
    t2.port1.addEventListener('message', (ev) => seen2.push(ev.data as FromHost));
    // Both tabs' first request is id 1.
    const [a, b] = await Promise.all([
      c1.send({ url: 'https://rpc.example/tab1-account', method: 'GET', headers: {} }, false),
      c2.send({ url: 'https://rpc.example/tab2-account', method: 'GET', headers: {} }, false),
    ]);
    assert.equal(h.json(a).url, 'https://rpc.example/tab1-account');
    assert.equal(h.json(b).url, 'https://rpc.example/tab2-account');
    const leaked = seen2.filter((m) => m.t === 'res' && new TextDecoder().decode(m.res.body).includes('tab1'));
    assert.deepEqual(leaked, [], 'tab 2 never saw tab 1\'s answer');
    h.host.stop();
    t1.port1.close();
    t2.port1.close();
  });

  void it('with no tab left the hub can stop its keeper; the next tab makes a new one', async () => {
    let made = 0;
    const counts: number[] = [];
    const hosts: ReturnType<typeof harness>[] = [];
    const relay = createRelay(
      () => {
        made++;
        const h = harness();
        hosts.push(h);
        return h.host;
      },
      true,
      { onClients: (n) => counts.push(n) },
    );
    const t1 = new MessageChannel();
    relay.connect(t1.port2);
    const c1 = createPortClient(t1.port1, hello);
    await c1.welcome;
    c1.post({ t: 'start' });
    await until(() => hosts[0]!.host.getState().phase === 'ready');
    c1.bye();
    await until(() => counts.at(-1) === 0, 1_000, 'no tab left');
    relay.drop();
    await until(() => hosts[0]!.clients[0]!.closed, 1_000, 'the keeper\'s client to close');
    const t2 = new MessageChannel();
    relay.connect(t2.port2);
    const c2 = createPortClient(t2.port1, hello);
    await c2.welcome;
    assert.equal(made, 2);
    assert.deepEqual(counts, [1, 0, 1]);
    hosts[1]!.host.stop();
    t1.port1.close();
    t2.port1.close();
  });
});

void describe('Nym tunnel: a shared worker that dies says nothing (heartbeat)', () => {
  const hello = { memory: { identities: [], exits: [] }, config: CONFIG };

  void it('a keeper that stops answering pings is declared lost: reads may go again, writes may have gone through', async () => {
    const ch = new MessageChannel();
    // A hub that welcomes the page, then dies: it answers nothing more (no pong, no answers).
    let dead = false;
    ch.port2.addEventListener('message', (ev) => {
      const m = ev.data as { t: string; n?: number };
      if (dead) return;
      if (m.t === 'hello') ch.port2.postMessage({ t: 'welcome', state: { phase: 'ready' }, shared: true, clients: 1 });
      if (m.t === 'ping') ch.port2.postMessage({ t: 'pong', n: m.n });
    });
    ch.port2.start();
    let lost = 0;
    // Generous margins: the suite runs its files in parallel, and a pong can lag under load.
    const c = createPortClient(ch.port1, hello, { lost: () => lost++ }, { heartbeatMs: 10, lostMs: 100 });
    await c.welcome;
    await sleep(30);
    assert.equal(lost, 0, 'alive while it answers');
    dead = true;
    const r = c.send({ url: 'https://rpc.example/a', method: 'GET', headers: {} }, false);
    const w = c.send({ url: 'https://relay.example/tx', method: 'POST', headers: {}, body: '{}' }, true);
    await assert.rejects(r, (e: Error & { wire?: { name: string; lost?: boolean; sent?: boolean } }) => e.wire?.lost === true && e.wire.name === 'TunnelResetError' && e.message === RECONNECTING_TEXT);
    await assert.rejects(w, (e: Error & { wire?: { lost?: boolean; sent?: boolean } }) => e.wire?.lost === true && e.wire.sent === true && e.message === WRITE_MAYBE_SENT_TEXT);
    assert.equal(lost, 1);
    // Anything asked afterwards was never handed over: safe to send on the next keeper.
    await assert.rejects(c.send({ url: 'https://relay.example/tx2', method: 'POST', headers: {}, body: '{}' }, true), (e: Error & { wire?: { lost?: boolean; sent?: boolean } }) => e.wire?.lost === true && e.wire.sent === false);
    ch.port1.close();
  });

  void it('a keeper that never answered a ping (an older hub) is never declared lost', async () => {
    const ch = new MessageChannel();
    ch.port2.addEventListener('message', (ev) => {
      if ((ev.data as { t: string }).t === 'hello') ch.port2.postMessage({ t: 'welcome', state: { phase: 'ready' }, shared: true, clients: 1 });
    });
    ch.port2.start();
    let lost = 0;
    const c = createPortClient(ch.port1, hello, { lost: () => lost++ }, { heartbeatMs: 5, lostMs: 20 });
    await c.welcome;
    await sleep(100);
    assert.equal(lost, 0);
    c.bye();
    ch.port1.close();
  });

  void it('a keeper that answers its pings is never declared lost', async () => {
    const h = harness();
    const relay = createRelay(() => h.host, true);
    const ch = new MessageChannel();
    relay.connect(ch.port2);
    let lost = 0;
    const c = createPortClient(ch.port1, hello, { lost: () => lost++ }, { heartbeatMs: 5, lostMs: 100 });
    await c.welcome;
    await sleep(250);
    assert.equal(lost, 0);
    assert.equal(h.json(await c.send({ url: 'https://rpc.example/x', method: 'GET', headers: {} }, false)).client, 1);
    c.bye();
    h.host.stop();
    ch.port1.close();
  });
});

void describe('Nym clients without mix-tunnel\'s one worker (smolmix.ts)', () => {
  void it('turns the installed mix-tunnel worker script into a factory of clients', () => {
    const index = readFileSync(new URL('../../node_modules/@nymproject/mix-tunnel/dist/esm/index.js', import.meta.url), 'utf8');
    const b64 = /createBase64WorkerFactory\('([^']+)'/.exec(index)?.[1];
    assert.ok(b64, 'the worker is inlined as base64 (rollup-plugin-web-worker-loader)');
    const src = Buffer.from(b64, 'base64').toString('latin1');
    const out = transformWorkerSource(src);
    assert.ok(out.startsWith('self.__snapSmolmix = function (__snapEnv) {'));
    assert.ok(out.includes('const { setTimeout, clearTimeout, setInterval, clearInterval, WebSocket, console } = __snapEnv;'));
    assert.ok(out.includes('await __snapEnv.module(getSmolmixWasmBytes)'));
    assert.ok(!out.includes('globalThis.setTimeout('));
    assert.ok(out.trimEnd().endsWith('return { loadWasm, createTunnelApi, setDebugLogging };\n};'));
    assert.ok(!out.includes('main().catch('), 'nothing starts by itself');
    // Anything else is refused rather than half-patched.
    assert.throws(() => transformWorkerSource('(function () { })();'));
  });

  void it('reads the gateway, the exit and how far setup got from the client\'s log', () => {
    let info = readLogLine({ stage: 'start' }, '[smolmix] starting tunnel...');
    assert.equal(info.stage, 'gateway');
    info = readLogLine(info, 'finished registration with gateway G57eRscfokGLX1Ty3886CUMJhnn55CwNiNZvPcG4fNJr');
    assert.equal(info.gateway, 'G57eRscfokGLX1Ty3886CUMJhnn55CwNiNZvPcG4fNJr');
    info = readLogLine(info, '[smolmix] no IPR specified, auto-discovering...');
    assert.equal(info.stage, 'exit');
    info = readLogLine(info, '[smolmix] IPR connected: 9r3BaLHEtYW7A7u6tVz95seaTCZorCzWu9DjaLFRHFPw.GzMofcW9yoLTD7R4nwFtdExH41x6ryEMXaPJyK81nJPS@4S4FPLrQ3ZncmGtFXrpgWLtYRn4hcDmb7CTLwk6dkJ7A (in 1.460349s)');
    assert.equal(info.exit, '9r3BaLHEtYW7A7u6tVz95seaTCZorCzWu9DjaLFRHFPw.GzMofcW9yoLTD7R4nwFtdExH41x6ryEMXaPJyK81nJPS@4S4FPLrQ3ZncmGtFXrpgWLtYRn4hcDmb7CTLwk6dkJ7A');
    info = readLogLine(info, '[smolmix] tunnel ready');
    assert.equal(info.stage, 'ready');
  });
});

void describe('Nym tunnel keeper: requests that go unanswered replace the exit (alive but useless)', () => {
  // Seen live: after a reload the page rejoined a shared tunnel still "ready"; every account read through it timed out
  // at the page's 25 s limit while a keepalive took 17.9 s, the panel kept saying Connected and nothing switched.
  const idRead = (h: ReturnType<typeof harness>, url: string, id: string) => h.host.send({ url, method: 'GET', headers: {} }, { write: false, id });
  /** The core moves to the next RPC provider after one fails: failures come from more than one host. */
  const rpc = (i: number, path: string) => `https://rpc${i % 2}.example/${path}`;

  void it('3 requests in a row the page gave up on (its timeout): the exit is marked bad and replaced beside it at once', async () => {
    const h = harness([], { gaveUpMs: 0 });
    h.host.start();
    await until(() => h.host.getState().phase === 'ready');
    // The exit stops forwarding the wallet's requests: they never answer.
    h.clients[0]!.spec.forwards = false;
    for (let i = 1; i <= 3; i++) {
      const r = idRead(h, rpc(i, `acct${i}`), `r${i}`);
      await sleep(2);
      h.host.cancel(`r${i}`, { gaveUp: true });
      await assert.rejects(r);
      if (i === 1) assert.equal(h.host.getState().slow, false, 'one failure alone does not show slow');
      if (i === 2) {
        assert.equal(h.host.getState().slow, true, 'the state says slow while failures add up');
        assert.equal(h.host.getState().slowWhy, SLOW_REQUESTS_TEXT);
        assert.equal(h.clients.length, 1, 'no switch before the third');
      }
    }
    await until(() => h.host.getState().generation === 2 && h.host.getState().phase === 'ready', 3_000, 'the new connection');
    assert.equal(h.host.getState().slow, false, 'not slow once the new connection took over');
    assert.ok(h.states.some((x) => x.slow && x.switching && x.phase === 'ready'), 'slow and switching, never "Connected" meanwhile');
    assert.ok(!h.states.some((x) => x.phase === 'failed'));
    assert.ok(h.host.getMemory().exits.some((e) => e.ipr === 'ipr-1.key@gw' && e.failedAt), 'the useless exit is skipped next time');
    assert.equal(h.json(await h.read('https://rpc.example/next')).client, 2);
  });

  void it('transport errors count the same; a read unanswered for requestStallMs counts too', async () => {
    const h = harness([{ forwards: true, rejectMatch: 'acct' }]);
    h.host.start();
    await until(() => h.host.getState().phase === 'ready');
    for (let i = 0; i < 3; i++) await assert.rejects(h.read(rpc(i, `acct${i}`)), /connection reset/);
    await until(() => h.host.getState().generation === 2, 3_000, 'a switch after 3 transport errors');

    const s = harness([], { requestStallMs: 20 });
    s.host.start();
    await until(() => s.host.getState().phase === 'ready');
    s.clients[0]!.spec.forwards = false;
    // Nobody cancels these (a request with the page's long default timeout): the keeper's own limit counts them.
    for (let i = 0; i < 3; i++) void s.read(rpc(i, `hang${i}`)).catch(() => undefined);
    await until(() => s.host.getState().generation === 2 && s.host.getState().phase === 'ready', 3_000, 'a switch after 3 stalled reads');
    s.host.stop();
  });

  void it('an HTTP error status from the remote server is an answer, not a tunnel failure', async () => {
    const h = harness([{ forwards: true, errorStatus: 503 }]);
    h.host.start();
    await until(() => h.host.getState().phase === 'ready');
    for (let i = 0; i < 6; i++) assert.equal((await h.read(`https://app${i % 2}.example/http-error-${i}`)).status, 503);
    await sleep(20);
    assert.equal(h.clients.length, 1, 'no switch');
    assert.equal(h.host.getState().generation, 1);
    assert.ok(!h.states.some((x) => x.slow), 'never shown as slow');
  });

  void it('one host that is down or stalls while the link answers others never replaces the exit', async () => {
    // An app's API that refuses every request (or the backend while it is redeployed), with nothing else going on: the
    // keeper asks a keepalive on another host, which answers quickly, so the exit stays.
    const h = harness([{ forwards: true, rejectMatch: 'down.example' }]);
    h.host.start();
    await until(() => h.host.getState().phase === 'ready');
    for (let i = 0; i < 9; i++) {
      await assert.rejects(h.read(`https://down.example/poll${i}`), /connection reset/);
      await sleep(5);
    }
    await until(() => !h.host.getState().slow, 1_000, 'slow to clear once the check on another host answered');
    assert.ok(h.states.some((x) => x.lastCheck?.ok && x.lastCheck.host === 'api.example'), 'asked another host');
    // The same while the wallet's other requests answer in between.
    for (let i = 0; i < 6; i++) {
      await assert.rejects(h.read(`https://down.example/again${i}`));
      await h.read(`https://rpc.example/ok${i}`);
    }
    // A host that never answers (each read stalls) while another answers: not counted either.
    const s = harness([{ forwards: true, hangMatch: 'stuck.example' }], { requestStallMs: 20 });
    s.host.start();
    await until(() => s.host.getState().phase === 'ready');
    for (let i = 0; i < 4; i++) void s.read(`https://stuck.example/q${i}`).catch(() => undefined);
    for (let i = 0; i < 20; i++) {
      await s.read(`https://rpc.example/b${i}`);
      await sleep(5);
    }
    await sleep(40);
    for (const x of [h, s]) {
      assert.equal(x.clients.length, 1, 'no switch');
      assert.equal(x.host.getState().generation, 1);
      assert.ok(!x.host.getMemory().exits.some((e) => e.failedAt), 'the exit is not marked failed');
    }
    s.host.stop();
  });

  void it('one host failing with nothing answering at all: the check on another host decides, and the link is replaced', async () => {
    const h = harness([], { gaveUpMs: 0 });
    h.host.start();
    await until(() => h.host.getState().phase === 'ready');
    h.clients[0]!.spec.forwards = false;
    for (let i = 1; i <= 3; i++) {
      const r = idRead(h, `https://rpc.example/acct${i}`, `r${i}`);
      await sleep(2);
      h.host.cancel(`r${i}`, { gaveUp: true });
      await assert.rejects(r);
    }
    await until(() => h.host.getState().generation === 2 && h.host.getState().phase === 'ready', 3_000, 'the new connection');
    assert.ok(h.host.getMemory().exits.some((e) => e.ipr === 'ipr-1.key@gw' && e.failedAt));
  });

  void it('a quick answer resets the count: 2 failures, an answer, 2 failures do not switch; a third in a row does', async () => {
    const h = harness([{ forwards: true, rejectMatch: 'bad' }]);
    h.host.start();
    await until(() => h.host.getState().phase === 'ready');
    await assert.rejects(h.read(rpc(0, 'bad1')));
    await assert.rejects(h.read(rpc(1, 'bad2')));
    assert.equal(h.host.getState().slow, true);
    await h.read('https://rpc.example/good');
    assert.equal(h.host.getState().slow, false, 'an answer clears it');
    await assert.rejects(h.read(rpc(0, 'bad3')));
    await assert.rejects(h.read(rpc(1, 'bad4')));
    await sleep(20);
    assert.equal(h.clients.length, 1, 'no switch yet');
    await assert.rejects(h.read(rpc(0, 'bad5')));
    await until(() => h.host.getState().generation === 2, 3_000, 'the switch');
  });

  void it('a quick keepalive answer clears the slow state too', async () => {
    const h = harness([{ forwards: true, rejectMatch: 'bad' }], { keepaliveMs: 30 });
    h.host.start();
    await until(() => h.host.getState().phase === 'ready');
    await assert.rejects(h.read(rpc(0, 'bad1')));
    await assert.rejects(h.read(rpc(1, 'bad2')));
    assert.equal(h.host.getState().slow, true);
    await until(() => !h.host.getState().slow, 2_000, 'the keepalive to clear it');
    assert.equal(h.clients.length, 1);
    h.host.stop();
  });

  void it('no second switch while one is under way, however many more fail', async () => {
    // The new client takes a while to connect: failures keep coming meanwhile.
    const h = harness([{ forwards: true, rejectMatch: 'bad' }, { forwards: true, setupMs: 80 }]);
    h.host.start();
    await until(() => h.host.getState().phase === 'ready');
    for (let i = 0; i < 3; i++) await assert.rejects(h.read(rpc(i, `bad${i}`)));
    await until(() => h.host.getState().switching, 1_000, 'the switch to start');
    for (let i = 3; i < 12; i++) await h.read(rpc(i, `bad${i}`)).catch(() => undefined);
    await until(() => h.host.getState().generation === 2 && h.host.getState().phase === 'ready', 3_000, 'the new connection');
    await sleep(30);
    assert.equal(h.clients.length, 2, 'one new client, not one per failure');
    assert.equal(h.host.getState().reconnects, 1);
  });

  void it('after a switch for unanswered requests, the next waits out the cooldown (slow meanwhile); then it may switch again', async () => {
    const bad = { forwards: true, rejectMatch: 'bad' };
    // The older stall check (a keepalive after slow failures) is left out: here it would answer quickly and clear it.
    const h = harness([bad, bad, bad], { stallFails: 1_000 });
    h.host.start();
    await until(() => h.host.getState().phase === 'ready');
    for (let i = 0; i < 3; i++) await assert.rejects(h.read(rpc(i, `bad${i}`)));
    await until(() => h.host.getState().generation === 2 && h.host.getState().phase === 'ready', 3_000, 'the first switch');
    // The new exit is no better (a slow phone network): another 3 failures, and 3 more.
    for (let i = 3; i < 9; i++) await assert.rejects(h.read(rpc(i, `bad${i}`)));
    await sleep(30);
    assert.equal(h.clients.length, 2, 'no second switch within the cooldown');
    assert.equal(h.host.getState().slow, true, 'still shown as slow');
    assert.equal(h.host.getState().switching, false);
    assert.ok(!h.host.getMemory().exits.some((e) => e.ipr === 'ipr-2.key@gw' && e.failedAt), 'its exit is not failed meanwhile');
    await h.read('https://rpc.example/fine');
    assert.equal(h.host.getState().slow, false, 'a quick answer clears it');

    // With a short cooldown, once it is over, another switch may start.
    const s = harness([bad, bad, bad], { failSwitchCooldownMs: [40], stallFails: 1_000 });
    s.host.start();
    await until(() => s.host.getState().phase === 'ready');
    for (let i = 0; i < 3; i++) await assert.rejects(s.read(rpc(i, `bad${i}`)));
    await until(() => s.host.getState().generation === 2 && s.host.getState().phase === 'ready', 3_000, 'the first switch');
    await sleep(120);
    for (let i = 3; i < 6; i++) await assert.rejects(s.read(rpc(i, `bad${i}`)));
    await until(() => s.host.getState().generation === 3, 3_000, 'a second switch after the cooldown');
  });

  void it('while the new link connects, reads go out on both (the first answer wins) and writes stay on the old one', async () => {
    // The new client connects but its exit never answers: before, reads sent only there hung until its probe gave up.
    const h = harness([{ forwards: true, rejectMatch: 'bad' }, { forwards: false }], { probeTimeoutMs: 5_000 });
    h.host.start();
    await until(() => h.host.getState().phase === 'ready');
    for (let i = 0; i < 3; i++) await assert.rejects(h.read(rpc(i, `bad${i}`)));
    await until(() => h.clients.length === 2 && h.clients[1]!.calls.length > 0, 2_000, 'the new client to connect');
    const r = await h.read('https://rpc.example/during');
    assert.equal(h.json(r).client, 1, 'the old link answered');
    assert.ok(h.clients[1]!.calls.includes('GET https://rpc.example/during'), 'sent on the new link too');
    assert.equal(h.clients[1]!.closed, false, 'answered before the new link gave up');
    const w = await h.write('https://api.example/submit');
    assert.equal(h.json(w).client, 1, 'the write went out on the old link');
    assert.ok(!h.clients[1]!.calls.some((x) => x.includes('submit')), 'and only there');
    h.host.stop();
  });

  void it('a keepalive missed while another host answers quickly is that host; missed with only a slow answer, the exit is replaced', async () => {
    // The RPC check fails at once through this exit while the backend's health check answers quickly: the backend
    // being up proves the exit; the RPC host is the problem (or the account reads' own failures will show it).
    const ok = harness([{ forwards: true, rejectMatch: 'rpc.example' }], { keepaliveMs: 30 });
    ok.host.start();
    await until(() => ok.host.getState().phase === 'ready');
    await until(() => ok.states.filter((x) => x.lastCheck && !x.lastCheck.ok).length >= 2, 3_000, 'two missed checks');
    assert.equal(ok.clients.length, 1, 'no switch');
    ok.host.stop();
    // Every answer counts as slow here: a miss plus a slow answer is no sign of life.
    const h = harness([{ forwards: true, rejectMatch: 'rpc.example' }], { keepaliveMs: 30, slowCheckMs: 0 });
    h.host.start();
    await until(() => h.host.getState().phase === 'ready');
    await until(() => h.host.getState().generation === 2, 3_000, 'a switch after a keepalive got no answer');
    assert.ok(h.states.some((x) => x.slowWhy === SLOW_KEEPALIVE_TEXT));
    assert.ok(h.host.getMemory().exits.some((e) => e.ipr === 'ipr-1.key@gw' && e.failedAt));
    h.host.stop();
  });

  void it('through the port: a read the page aborts (its timeout) reaches the keeper as given up; a tab leaving never counts', async () => {
    // A stall limit short enough that reads left running would count, were they not dropped when the tab left.
    const h = harness([], { gaveUpMs: 0, requestStallMs: 150 });
    const relay = createRelay(() => h.host, true);
    const ch = new MessageChannel();
    relay.connect(ch.port2);
    const c = createPortClient(ch.port1, { memory: { identities: [], exits: [] }, config: CONFIG });
    await c.welcome;
    c.post({ t: 'start' });
    await until(() => h.host.getState().phase === 'ready');
    h.clients[0]!.spec.forwards = false;
    // A tab leaving with reads on their way: not counted, not even once they stall.
    const other = new MessageChannel();
    relay.connect(other.port2);
    const leaving = createPortClient(other.port1, { memory: { identities: [], exits: [] }, config: CONFIG });
    await leaving.welcome;
    for (let i = 0; i < 3; i++) void leaving.send({ url: rpc(i, `left${i}`), method: 'GET', headers: {} }, false).catch(() => undefined);
    await until(() => h.clients[0]!.calls.filter((x) => x.includes('left')).length === 3, 1_000, 'the reads to go out');
    leaving.bye();
    await sleep(400);
    assert.ok(!h.states.some((x) => x.slow), 'a tab leaving is not a failure');
    assert.equal(h.clients.length, 1, 'no switch');
    // The page's own timeouts: three in a row.
    for (let i = 0; i < 3; i++) {
      const ac = new AbortController();
      const r = c.send({ url: rpc(i, `acct${i}`), method: 'GET', headers: {} }, false, ac.signal);
      await until(() => h.clients[0]!.calls.some((x) => x.includes(`acct${i}`)), 1_000, 'the read to go out');
      ac.abort();
      await assert.rejects(r);
    }
    await until(() => h.host.getState().generation === 2 && h.host.getState().phase === 'ready', 3_000, 'the new connection');
    h.host.stop();
    ch.port1.close();
    other.port1.close();
  });
});

void describe('Nym tunnel: waiting for a connection is bounded', () => {
  function fakeStore(initial: WaitTunnel) {
    let value = initial;
    const listeners = new Set<() => void>();
    return {
      get: () => value,
      set(next: WaitTunnel) {
        value = next;
        for (const l of [...listeners]) l();
      },
      subscribe(l: () => void) {
        listeners.add(l);
        return () => void listeners.delete(l);
      },
      listeners,
    };
  }
  const connected = (s: WaitTunnel) => s.phase === 'ready' || s.phase === 'probing';

  void it('a phase stuck short of connected rejects with a TunnelError after the limit, instead of waiting for ever', async () => {
    const st = fakeStore({ phase: 'connecting' });
    await assert.rejects(untilTunnel(st.get, st.subscribe, connected, 30), (e: Error) => e instanceof TunnelError && e.message === CONNECT_TIMEOUT_TEXT);
    assert.equal(st.listeners.size, 0, 'no listener left behind');
  });

  void it('resolves as soon as it connects, at once if already connected; rejects once every attempt failed', async () => {
    const st = fakeStore({ phase: 'connecting' });
    const w = untilTunnel(st.get, st.subscribe, connected, 5_000);
    st.set({ phase: 'probing' });
    await w;
    await untilTunnel(st.get, st.subscribe, connected, 5_000);
    st.set({ phase: 'connecting' });
    const f = untilTunnel(st.get, st.subscribe, connected, 5_000);
    st.set({ phase: 'failed' });
    await assert.rejects(f, (e: Error) => e instanceof TunnelError && e.message === READ_UNREACHABLE_TEXT);
    // The user's Try again after a failure: it waits for that, still bounded.
    st.set({ phase: 'failed', retrying: true });
    await assert.rejects(untilTunnel(st.get, st.subscribe, connected, 30), (e: Error) => e.message === CONNECT_TIMEOUT_TEXT);
    assert.equal(st.listeners.size, 0);
  });

  void it('progress (a new attempt or phase) restarts the limit: a slow attempt that then connects is not cut off', async () => {
    const st = fakeStore({ phase: 'connecting', attempt: 1 });
    let outcome = 'waiting';
    const w = untilTunnel(st.get, st.subscribe, connected, 400, { progress: tunnelProgress }).then(
      () => (outcome = 'connected'),
      () => (outcome = 'rejected'),
    );
    await sleep(100);
    st.set({ phase: 'connecting', attempt: 2 });
    await sleep(100);
    st.set({ phase: 'probing', attempt: 2 });
    await w;
    assert.equal(outcome, 'connected');
    // Without progress, the limit holds.
    const s2 = fakeStore({ phase: 'connecting', attempt: 1 });
    await assert.rejects(untilTunnel(s2.get, s2.subscribe, connected, 40, { progress: tunnelProgress }), (e: Error) => e.message === CONNECT_TIMEOUT_TEXT);
    assert.equal(s2.listeners.size, 0);
  });
});
