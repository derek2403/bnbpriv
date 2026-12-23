// A relay deposit whose answer was lost (an "unsure" send): settled from the relay's PUBLIC data, which names nobody,
// when the account route (Nym) can't answer; pruned or refused event logs fall back to the next RPC, then to the lock
// handle the ticket recorded; once found, the main account's withdrawal starts as normal. A deposit that truly never
// landed is reported as not sent once its batch's deadline has passed; with no path able to answer, the status says so
// (the funds are where they came from or in the relay) instead of failing. No network: fake clients and a fake fetch.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createPublicClient, encodeAbiParameters, encodeEventTopics, getAddress, numberToHex, type Hex, type PublicClient } from 'viem';
import { bscTestnet } from 'viem/chains';

import type { Address, RelayTicket } from '../src/api.ts';
import { ASSETS, relayOf } from '../src/chain.ts';
import { snapRelayAbi } from '../src/generated/abis.ts';
import { createKeys, memoryStore } from '../src/keys.ts';
import type { LiveModuleDeps } from '../src/live/deps.ts';
import { createRelay, LOG_CHUNK, type StoredTicket } from '../src/live/relay.ts';
import { unsure } from '../src/live/sponsor.ts';
import { rpcTransport } from '../src/live/transport.ts';
import { PREBSC_RPC_URL, PUBLICNODE_RPC_URL } from '../src/rpc.ts';

const PHRASE = 'test test test test test test test test test test test junk';
const COVER = getAddress('0x92c7aa46DBF0CC9C6D77782C579f8c2f77E41028');
const STRANGER = getAddress('0x3333333333333333333333333333333333333333');
const DEPOSIT_HASH = `0x${'d1'.repeat(32)}` as Hex;
const WITHDRAW_HASH = `0x${'e2'.repeat(32)}` as Hex;
const LOCK = `0x${'1c'.repeat(32)}` as Hex;
const AMOUNT = `0x${'a0'.repeat(32)}` as Hex;
const FROM = 150_123_456n;
const big = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v);

interface Dep {
  relay: Address;
  index: bigint;
  depositor: Address;
  block: bigint;
  hash: Hex;
}

async function wallet() {
  const keys = createKeys(memoryStore());
  await keys.restore(PHRASE, 'pass1234');
  const session = keys.session();
  return { session, main: session.main.address, account: session.subWallet(0).address };
}

function recordsOf(initial: [string, unknown][]) {
  const store = new Map<string, unknown>(initial);
  return {
    store,
    load: async <T>(name: string, fallback: T) => (store.has(name) ? (store.get(name) as T) : fallback),
    update: async <T>(name: string, fallback: T, change: (v: T) => T) => {
      const next = change(store.has(name) ? (store.get(name) as T) : fallback);
      // Stored as the device stores it (JSON): a field set to undefined is gone.
      store.set(name, JSON.parse(JSON.stringify(next, big)) as T);
      return next;
    },
  };
}

/** The relay's bucket `b` of `asset`: our deposit at its first index, cover deposits filling the rest 70 s later. */
function bucketOf(asset: 'NVDA' | 'BNB', b: bigint, ours: Address, at: bigint): Dep[] {
  const r = relayOf(asset)!;
  const size = BigInt(r.bucketSize);
  const start = b * size;
  return [
    { relay: getAddress(r.address), index: start - 1n, depositor: STRANGER, block: at - 500n, hash: `0x${'0f'.repeat(32)}` },
    { relay: getAddress(r.address), index: start, depositor: ours, block: at, hash: DEPOSIT_HASH },
    ...Array.from({ length: Number(size) - 1 }, (_, i): Dep => ({ relay: getAddress(r.address), index: start + 1n + BigInt(i), depositor: COVER, block: at + 155n, hash: `0x${'c0'.repeat(31)}${(i + 1).toString(16).padStart(2, '0')}` })),
  ];
}

const rawLog = (d: Dep) => ({
  address: d.relay.toLowerCase(),
  topics: encodeEventTopics({ abi: snapRelayAbi, eventName: 'Deposited', args: { index: d.index, depositor: d.depositor } }),
  data: '0x' as Hex,
  blockNumber: d.block, transactionHash: d.hash, logIndex: 0, blockHash: d.hash, transactionIndex: 0, removed: false,
});

/**
 * Fake chain clients. `public` is the main + public route (direct in Balanced); `solo` the account route, which can be
 * dead (every read fails, as through a dead Nym exit). Every request is logged with its parameters.
 */
function chain(o: { deposits: Dep[]; head: bigint; blockTime?: (block: bigint) => number; publicLogs?: 'ok' | 'pruned'; handles?: Hex[]; main: Address; soloCount?: bigint }) {
  const requests: { route: 'public' | 'solo'; method: string; params: string }[] = [];
  let soloDead = false;
  const log = (route: 'public' | 'solo', method: string, params: unknown = {}) => requests.push({ route, method, params: JSON.stringify(params, big).toLowerCase() });
  const events = (q: { address: string; fromBlock: bigint; toBlock: bigint; args?: { index?: bigint | bigint[] } }) => {
    const want = q.args?.index === undefined ? undefined : ([] as bigint[]).concat(q.args.index);
    return o.deposits
      .filter((d) => d.relay.toLowerCase() === q.address.toLowerCase() && d.block >= q.fromBlock && d.block <= q.toBlock && (!want || want.includes(d.index)))
      .map((d) => ({ address: d.relay, args: { index: d.index, depositor: d.depositor }, blockNumber: d.block, transactionHash: d.hash }));
  };
  const withdrawn = (relay: string, bucket: bigint) => ({
    status: 'success', blockNumber: o.head + 5n, transactionHash: WITHDRAW_HASH,
    logs: [{
      address: relay.toLowerCase(),
      topics: encodeEventTopics({ abi: snapRelayAbi, eventName: 'Withdrawn', args: { bucket, recipient: o.main } }),
      data: encodeAbiParameters([{ type: 'bool' }, { type: 'bytes32' }], [false, `0x${'0'.repeat(64)}`]),
      blockNumber: o.head + 5n, transactionHash: WITHDRAW_HASH, logIndex: 0, blockHash: WITHDRAW_HASH, transactionIndex: 0, removed: false,
    }],
  });
  let lastWithdraw: { relay: string; bucket: bigint } | undefined;
  const publicClient = {
    getBlockNumber: async () => (log('public', 'eth_blockNumber'), o.head),
    getBlock: async (q: { blockNumber: bigint }) => (log('public', 'eth_getBlockByNumber', q), { timestamp: BigInt(o.blockTime ? o.blockTime(q.blockNumber) : Math.floor(Date.now() / 1000)) }),
    getContractEvents: async (q: { address: string; fromBlock: bigint; toBlock: bigint; args?: { index?: bigint } }) => {
      log('public', 'eth_getLogs', q);
      if (o.publicLogs === 'pruned') throw new Error('pruned history unavailable');
      return events(q);
    },
    readContract: async (c: { address: string; functionName: string; args?: unknown[] }) => {
      log('public', `call:${c.functionName}`, c);
      if (c.functionName === 'depositCount') return BigInt(o.handles?.length ?? 0);
      throw new Error(`unexpected public read ${c.functionName}`);
    },
    multicall: async (p: { contracts: { functionName: string; args: [bigint] }[] }) => {
      log('public', 'multicall', p.contracts.map((c) => [c.functionName, c.args]));
      return p.contracts.map((c) => ({ status: 'success', result: [AMOUNT, o.handles?.[Number(c.args[0])] ?? `0x${'00'.repeat(32)}`] }));
    },
    getTransactionReceipt: async (q: { hash: Hex }) => {
      log('public', 'eth_getTransactionReceipt', q);
      if (q.hash === WITHDRAW_HASH && lastWithdraw) return withdrawn(lastWithdraw.relay, lastWithdraw.bucket);
      const mine = o.deposits.find((d) => d.hash === q.hash);
      if (mine) return { status: 'success', blockNumber: mine.block, transactionHash: mine.hash, logs: [rawLog(mine)] };
      throw new Error('unknown transaction');
    },
    getTransaction: async () => {
      throw new Error('unknown transaction');
    },
  };
  const dead = (method: string) => async (params?: unknown) => {
    log('solo', method, params);
    if (soloDead) throw new Error('The Nym exit did not answer');
    return undefined;
  };
  const soloClient = {
    getBlockNumber: dead('eth_blockNumber'),
    getContractEvents: async (q: Parameters<typeof events>[0]) => {
      await dead('eth_getLogs')(q);
      return events(q);
    },
    readContract: async (c: { functionName: string }) => {
      await dead(`call:${c.functionName}`)(c);
      if (c.functionName === 'depositCount') return o.soloCount ?? 1_000n;
      if (c.functionName === 'isOperator') return true;
      throw new Error(`unexpected solo read ${c.functionName}`);
    },
    multicall: async (p: { contracts: { address: string; functionName: string }[] }) => {
      await dead('multicall')(p.contracts.map((c) => c.functionName));
      return p.contracts.map((c) => ({
        status: 'success',
        result: c.functionName === 'getEthBalance' ? 10n ** 15n : c.functionName === 'isOperator' ? false : c.functionName === 'confidentialBalanceOf' ? `0x${'0'.repeat(64)}` : c.functionName === 'allowance' ? 0n : getAddress(c.address) === getAddress(ASSETS.BNB!.underlying) ? 10n ** 17n : getAddress(c.address) === getAddress(ASSETS.USDC!.underlying) ? 5_000_000n : 0n,
      }));
    },
    getTransactionReceipt: dead('eth_getTransactionReceipt'),
    getTransaction: dead('eth_getTransactionByHash'),
    getBlock: dead('eth_getBlockByNumber'),
    chain: undefined,
  };
  return {
    publicClient: publicClient as unknown as PublicClient,
    soloClient: soloClient as unknown as PublicClient,
    requests,
    killSolo: () => void (soloDead = true),
    setWithdraw: (relay: string, bucket: bigint) => void (lastWithdraw = { relay, bucket }),
  };
}

function relayWith(o: { session: Awaited<ReturnType<typeof wallet>>['session']; records: ReturnType<typeof recordsOf>; c: ReturnType<typeof chain>; extra?: Record<string, unknown> }) {
  const writes: { from: string; address: string; functionName: string; args: readonly unknown[] }[] = [];
  const deps = {
    session: () => o.session,
    ready: async () => {},
    records: o.records,
    publicClient: o.c.publicClient,
    soloClient: o.c.soloClient,
    delayMs: { min: 0, max: 0 },
    minCrowd: 1,
    zama: { encrypt: async () => ({ handles: [AMOUNT, LOCK], inputProof: '0x' }) },
    gate: { isAhead: () => true, ahead: async (_a: unknown, _c: unknown, x: unknown) => x, batch: async () => true, typedData: async () => {} },
    write: async (from: { address: string }, call: { address: string; functionName: string; args: readonly unknown[] }, _o: unknown, onHash?: (h: Hex) => unknown) => {
      writes.push({ from: from.address, address: call.address.toLowerCase(), functionName: call.functionName, args: call.args });
      o.c.setWithdraw(call.address, call.args[0] as bigint);
      await onHash?.(WITHDRAW_HASH);
      return { hash: WITHDRAW_HASH };
    },
    ...o.extra,
  } as unknown as LiveModuleDeps;
  return { relay: createRelay(deps), writes };
}

const asTicket = (t: StoredTicket) => ({ id: t.id, direction: t.direction, subWallet: t.subWallet, asset: t.asset, amount: BigInt(t.amount), createdAt: t.createdAt }) as RelayTicket;

/** A move back recorded before sending whose answer was lost: no hash, no index. */
function lostTicket(asset: 'NVDA' | 'BNB', voucher: number, account: Address, main: Address, o: Partial<StoredTicket> = {}): StoredTicket {
  return {
    id: `relay-${voucher}`, batch: 'b1', direction: 'to-main', subWallet: 0, asset, amount: asset === 'NVDA' ? '792600' : '58995',
    createdAt: Date.now() - 3 * 3_600_000, relay: getAddress(relayOf(asset)!.address), recipient: main, voucher, depositor: account,
    fromBlock: FROM.toString(), deadline: Date.now() - 3 * 3_600_000 + 300_000, ...o,
  };
}

const stored = (records: ReturnType<typeof recordsOf>, id: string) => (records.store.get('relay') as StoredTicket[]).find((t) => t.id === id)!;

void describe('a move back whose answer was lost, with the account route dead', () => {
  void it('records the batch deadline and keeps the tickets when sendCalls ends unsure', async () => {
    const { session, main, account } = await wallet();
    const records = recordsOf([['subwallets', [{ index: 0, label: 'PancakeSwap 1', createdAt: 1 }]]]);
    const c = chain({ deposits: [], head: FROM, main });
    let signedAt = 0n;
    const { relay } = relayWith({
      session, records, c,
      extra: {
        feeFor: async () => ({ payer: 'account', token: 'USDC', amount: 30_000n, max: 60_000n, usd: 0.03, text: '', detail: '', estimate: true, gas: 1n, transactions: 1 }),
        sendCalls: async (_a: unknown, _calls: unknown, opts: { onChunk?: (g: number[]) => unknown; onSigned?: (d: bigint) => unknown }) => {
          await opts.onChunk?.([0]);
          signedAt = BigInt(Math.floor(Date.now() / 1000) + 300);
          await opts.onSigned?.(signedAt);
          // The /sponsor/execute answer was lost and the follow-up reads (account route) failed too.
          throw unsure(new Error("Couldn't confirm whether it went through. Check your activity in a minute before trying again."));
        },
      },
    });
    const r = await relay.returnMany(0, [{ asset: 'BNB', amount: 58_995n }]);
    assert.equal(r.tickets.length, 1, 'kept as under way, not "not sent"');
    const t = stored(records, r.tickets[0]!.id);
    assert.equal(t.deadline, Number(signedAt) * 1000, 'the signed batch deadline is on the ticket');
    assert.equal(t.lockHandle, LOCK, 'and the lock handle the relay stores');
    assert.equal(t.depositor, account);
    assert.equal(t.fromBlock, FROM.toString());
    assert.equal(t.hash, undefined);
  });

  void it('settles both deposits from public relay data and the main account withdraws each, nothing on the account route', async () => {
    const { session, main, account } = await wallet();
    const nvda = lostTicket('NVDA', 7, account, main);
    const bnb = lostTicket('BNB', 8, account, main);
    const records = recordsOf([['subwallets', [{ index: 0, label: 'PancakeSwap 1', createdAt: 1 }]], ['relay', [nvda, bnb]]]);
    const deposits = [...bucketOf('NVDA', 5n, account, FROM + 12n), ...bucketOf('BNB', 3n, account, FROM + 12n)];
    const c = chain({ deposits, head: FROM + 24_000n, main });
    c.killSolo();
    let changed = 0;
    const { relay, writes } = relayWith({ session, records, c, extra: { onPrivateChanged: () => void changed++ } });

    for (const t of [nvda, bnb]) {
      const s = await relay.relayStatus(asTicket(t));
      assert.equal(s.state, 'done', `${t.asset}: found in the relay's public data, withdrawn by the main account`);
    }
    const sizeN = BigInt(relayOf('NVDA')!.bucketSize);
    const sizeB = BigInt(relayOf('BNB')!.bucketSize);
    assert.deepEqual(stored(records, nvda.id).depositIndex, (5n * sizeN).toString());
    assert.deepEqual(stored(records, bnb.id).depositIndex, (3n * sizeB).toString());
    assert.equal(stored(records, nvda.id).hash, DEPOSIT_HASH);
    assert.deepEqual(
      writes.map((w) => [w.from, w.address, w.functionName, w.args[0], w.args[3]]),
      [
        [main, relayOf('NVDA')!.address.toLowerCase(), 'withdraw', 5n, false],
        [main, relayOf('BNB')!.address.toLowerCase(), 'withdraw', 3n, false],
      ],
      'each token withdrawn from its own bucket by the main account, into its private balance',
    );
    assert.equal(changed, 2);

    // The dead account route was never needed: the bucket was seen full in the same public window.
    assert.deepEqual(c.requests.filter((r) => r.route === 'solo'), []);
    const logs = c.requests.filter((r) => r.method === 'eth_getLogs');
    assert.ok(logs.length > 0);
    for (const r of logs) {
      const q = JSON.parse(r.params) as { fromblock: string; args?: unknown };
      assert.equal(q.args, undefined, 'never filtered by depositor');
      assert.ok(BigInt(q.fromblock) % LOG_CHUNK === 0n, 'windows start on a chunk boundary, not at the send block');
      assert.ok(BigInt(q.fromblock) >= (FROM / LOG_CHUNK) * LOG_CHUNK && BigInt(q.fromblock) <= FROM + 6_000n, 'bounded near the send');
    }
    // No request names the account, and none names two of the user's addresses.
    const acct = account.toLowerCase().slice(2);
    const m = main.toLowerCase().slice(2);
    assert.ok(!c.requests.some((r) => r.params.includes(acct)), 'no read names the account');
    assert.ok(!c.requests.some((r) => r.params.includes(acct) && r.params.includes(m)), 'no read names two user addresses');
  });

  void it('a move back whose hash is known but whose receipt was lost: public data first, the dead account route never waited on', async () => {
    const { session, main, account } = await wallet();
    const t = lostTicket('BNB', 8, account, main, { hash: DEPOSIT_HASH });
    const records = recordsOf([['relay', [t]]]);
    const c = chain({ deposits: bucketOf('BNB', 3n, account, FROM + 12n), head: FROM + 24_000n, main });
    c.killSolo();
    const s = await relayWith({ session, records, c }).relay.relayStatus(asTicket(t));
    assert.equal(s.state, 'done');
    assert.deepEqual(c.requests.filter((r) => r.route === 'solo'), [], 'its receipt (account route) was not needed');
  });

  void it('Add funds from the main account: an unsure deposit is read on the main route, not through Nym', async () => {
    const { session, main } = await wallet();
    const sub = session.subWallet(0).address;
    const t: StoredTicket = {
      id: 'relay-9', direction: 'to-sub-wallet', subWallet: 0, asset: 'BNB', amount: '100000', createdAt: Date.now() - 60_000,
      relay: getAddress(relayOf('BNB')!.address), recipient: sub, voucher: 9, depositor: main, fromBlock: FROM.toString(), hash: DEPOSIT_HASH,
    };
    const records = recordsOf([['subwallets', [{ index: 0, label: 'Trading', createdAt: 1 }]], ['relay', [t]]]);
    const c = chain({ deposits: bucketOf('BNB', 3n, main, FROM + 5n).slice(0, 2), head: FROM + 40n, main, soloCount: 3n * BigInt(relayOf('BNB')!.bucketSize) + 1n });
    const { relay } = relayWith({ session, records, c });
    const s = await relay.relayStatus(asTicket(t));
    assert.equal(s.state, 'waiting-bucket', 'found from its receipt, now waiting for the bucket to fill');
    assert.equal(stored(records, t.id).depositIndex, (3n * BigInt(relayOf('BNB')!.bucketSize)).toString());
    assert.ok(c.requests.some((r) => r.route === 'public' && r.method === 'eth_getTransactionReceipt'), 'the main account\'s own transaction, on the main route');
    assert.ok(!c.requests.some((r) => r.route === 'solo' && r.params.includes(DEPOSIT_HASH.slice(2))), 'never through the account route');
  });
});

void describe('pruned or refused event logs', () => {
  void it('fall back to the next RPC (pruned on bsc-prebsc, refused on a data-seed node), and the deposit still settles', async () => {
    const { session, main, account } = await wallet();
    const t = lostTicket('NVDA', 7, account, main);
    const records = recordsOf([['subwallets', [{ index: 0, label: 'PancakeSwap 1', createdAt: 1 }]], ['relay', [t]]]);
    const deposits = bucketOf('NVDA', 5n, account, FROM + 12n);
    const head = FROM + 24_000n;
    const DATASEED = 'https://bsc-testnet-dataseed.bnbchain.org';
    const asked: { url: string; method: string }[] = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input).replace(/\/$/, '');
      const body = JSON.parse(String(init?.body)) as { id: number; method: string; params: [{ fromBlock: Hex; toBlock: Hex; address: string }] };
      asked.push({ url, method: body.method });
      const reply = (x: object) => new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, ...x }), { headers: { 'content-type': 'application/json' } });
      if (body.method === 'eth_blockNumber') return reply({ result: numberToHex(head) });
      if (body.method === 'eth_getLogs') {
        if (url === PREBSC_RPC_URL) return reply({ error: { code: -32000, message: 'pruned history unavailable' } });
        if (url === DATASEED) return reply({ error: { code: -32005, message: 'Request exceeds defined limit' } });
        const q = body.params[0];
        const list = deposits.filter((d) => d.relay.toLowerCase() === q.address.toLowerCase() && d.block >= BigInt(q.fromBlock) && d.block <= BigInt(q.toBlock));
        return reply({ result: list.map((d) => ({ ...rawLog(d), blockNumber: numberToHex(d.block), logIndex: '0x0', transactionIndex: '0x0' })) });
      }
      return reply({ error: { code: -32601, message: `not in this test: ${body.method}` } });
    }) as typeof fetch;
    // The user's own RPC (a data-seed node here) may carry public reads in Balanced; it refuses logs.
    const publicClient = createPublicClient({ chain: bscTestnet, transport: rpcTransport({ route: 'public', mode: () => 'balanced', own: () => DATASEED, fetchFn, timeout: 2_000 }) }) as PublicClient;
    const c = chain({ deposits, head, main });
    c.killSolo();
    const { relay, writes } = relayWith({ session, records, c: { ...c, publicClient } });
    const s = await relay.relayStatus(asTicket(t));
    assert.equal(stored(records, t.id).depositIndex, (5n * BigInt(relayOf('NVDA')!.bucketSize)).toString(), 'settled from publicnode\'s answer');
    assert.equal(writes[0]?.functionName, 'withdraw', 'the main account\'s withdrawal started');
    assert.equal(s.state, 'withdrawing', '(its receipt is not served by this fake fetch, so it says it will check again)');
    const firstLogs = asked.filter((a) => a.method === 'eth_getLogs').slice(0, 3).map((a) => a.url);
    assert.deepEqual(firstLogs, [PREBSC_RPC_URL, DATASEED, PUBLICNODE_RPC_URL], 'each refusal goes on to the next RPC at once');
    assert.deepEqual(c.requests.filter((r) => r.route === 'solo'), [], 'the dead account route was not needed');
  });

  void it('pruned everywhere: the lock handle the ticket recorded finds the deposit among the newest, read in whole ranges', async () => {
    const { session, main, account } = await wallet();
    const t = lostTicket('NVDA', 7, account, main, { lockHandle: LOCK });
    const records = recordsOf([['subwallets', [{ index: 0, label: 'PancakeSwap 1', createdAt: 1 }]], ['relay', [t]]]);
    const handles = Array.from({ length: 450 }, (_, i): Hex => `0x${i.toString(16).padStart(64, '0')}`);
    handles[123] = LOCK;
    const c = chain({ deposits: [], head: FROM + 24_000n, publicLogs: 'pruned', handles, main });
    c.killSolo();
    const { relay, writes } = relayWith({ session, records, c });
    const s = await relay.relayStatus(asTicket(t));
    assert.equal(stored(records, t.id).depositIndex, '123');
    assert.equal(stored(records, t.id).bucketFull, true, 'the count already covers its bucket');
    assert.equal(s.state, 'done');
    assert.equal(writes[0]?.args[0], 123n / BigInt(relayOf('NVDA')!.bucketSize));
    const scans = c.requests.filter((r) => r.method === 'multicall').map((r) => (JSON.parse(r.params) as unknown[]).length);
    assert.deepEqual(scans, [200, 200], 'newest first, 200 a read: never a single index');
  });
});

void describe('when nothing can be found', () => {
  void it('a deposit that truly never landed is reported as not sent once its deadline has passed, never before', async () => {
    const { session, main, account } = await wallet();
    const head = FROM + 2_000n;
    const others = bucketOf('BNB', 3n, STRANGER, FROM + 12n);
    const early = lostTicket('BNB', 8, account, main, { createdAt: Date.now() - 60_000, deadline: Date.now() + 240_000 });
    const late = lostTicket('BNB', 8, account, main, { createdAt: Date.now() - 15 * 60_000, deadline: Date.now() - 10 * 60_000 });

    const records1 = recordsOf([['relay', [early]]]);
    const c1 = chain({ deposits: others, head, main });
    const s1 = await relayWith({ session, records: records1, c: c1 }).relay.relayStatus(asTicket(early));
    assert.deepEqual([s1.state, s1.unsure, s1.detail], ['depositing', 'checking', 'Checking whether it went through']);

    const records2 = recordsOf([['relay', [late]]]);
    const c2 = chain({ deposits: others, head, main });
    const s2 = await relayWith({ session, records: records2, c: c2 }).relay.relayStatus(asTicket(late));
    assert.equal(s2.state, 'failed');
    assert.match(s2.detail!, /never reached the relay, so nothing moved: the funds are still in the account/);
    assert.deepEqual(c2.requests.filter((r) => r.route === 'solo'), [], 'an empty public window answered: the account route is not asked');
  });

  void it('an empty answer from far back in history proves nothing (pruned ranges may come back empty): unknown, not failed', async () => {
    const { session, main, account } = await wallet();
    const t = lostTicket('BNB', 8, account, main);
    const records = recordsOf([['relay', [t]]]);
    const c = chain({ deposits: [], head: FROM + 24_000n, main });
    const s = await relayWith({ session, records, c }).relay.relayStatus(asTicket(t));
    assert.equal(s.state, 'depositing');
    assert.equal(s.unsure, 'unknown');
  });

  void it('neither path able to answer: checking until the deadline, then "still in the account or safe in the relay"; Retry asks again', async () => {
    const { session, main, account } = await wallet();
    const fresh = lostTicket('NVDA', 7, account, main, { createdAt: Date.now() - 60_000, deadline: Date.now() + 240_000 });
    const old = lostTicket('BNB', 8, account, main);
    const records = recordsOf([['relay', [fresh, old]]]);
    const c = chain({ deposits: [], head: FROM + 24_000n, publicLogs: 'pruned', main });
    c.killSolo();
    const { relay, writes } = relayWith({ session, records, c });
    const a = await relay.relayStatus(asTicket(fresh));
    assert.deepEqual([a.state, a.unsure], ['depositing', 'checking']);
    const b = await relay.relayStatus(asTicket(old));
    assert.deepEqual([b.state, b.unsure], ['depositing', 'unknown']);
    assert.match(b.detail!, /either still in the account or safe in the relay, locked to your wallet/);
    assert.equal(stored(records, old.id).error, undefined, 'never marked failed while unknown');

    const soloLogs = () => c.requests.filter((r) => r.route === 'solo' && r.method === 'eth_getLogs').length;
    const before = soloLogs();
    assert.ok(before > 0, 'the account route was tried as the second path');
    await relay.relayStatus(asTicket(old));
    assert.equal(soloLogs(), before, 'not again within a minute on its own');
    await relay.retryWithdrawals([asTicket(old)]);
    assert.ok(soloLogs() > before, 'Retry asks the account route again now');
    assert.deepEqual(writes, [], 'nothing withdrawn while the deposit is unconfirmed');
  });
});
