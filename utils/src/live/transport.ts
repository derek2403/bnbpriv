import { createTransport, http, type EIP1193RequestFn, type Transport } from 'viem';
import { bscTestnet } from 'viem/chains';

import { rpcOrder, scrubRpcUrl } from '../rpc.ts';
import { ownRpcAllowed, type NetworkMode, type RouteClass } from '../routing.ts';

/**
 * The live core's RPC transport: each call goes to the RPCs utils/src/rpc.ts lists for its method, tried in turn
 * (event logs to bsc-prebsc-dataseed first, everything else to the user's own RPC first when set and allowed, then the
 * public nodes). One provider refusing a Nym exit, stalling or capping a method doesn't stop the wallet.
 *
 * One transport per route class (routing.ts). Its fetch decides direct or Nym per request; the transport decides which
 * RPCs a request may use: the user's own RPC (it carries their API key) never carries a request on the account route,
 * outside Fast. The mode is read per request, so a switch applies at once.
 *
 * Failing over is fast: no retry on the same provider (viem's default retries a 403 or "limit exceeded" with backoff,
 * which only repeats the refusal), and a timeout per provider that counts from when the network is ready (`ready`,
 * the Nym tunnel in the apps for a Nym route), so a slow tunnel connect doesn't use up every provider's timeout at once.
 */

export interface RpcTransportOptions {
  /** The route class of every request on this transport (routing.ts). */
  route: RouteClass;
  /** The user's own RPC (SnapConfig.rpcUrl), read for every request so a change applies at once. */
  own: () => string | undefined;
  /** The network mode, read for every request (SnapConfig.networkMode). */
  mode: () => NetworkMode;
  fetchFn?: typeof fetch;
  /** Per provider, from when `ready` resolves; a function is read per request (direct 10 s, through Nym 25 s). */
  timeout: number | (() => number);
  /** JSON-RPC batching (the main account's client only: one request must never name two of the wallet's addresses). */
  batch?: { batchSize: number; wait: number };
  /** Resolves once requests on this route can leave (SnapConfig.networkReady). */
  ready?: () => Promise<unknown>;
  /** Shared by every account-route transport: spaces request starts (createSpacer). */
  spacer?: Spacer;
}

/** Spaces the starts of the requests that wait on it. */
export interface Spacer {
  wait(): Promise<void>;
}

/**
 * Requests that wait on this start at least a random `min`..`max` ms after the previous one started, in the order
 * they asked. `range` is read per request: undefined means no spacing (Fast).
 */
export function createSpacer(range: () => { min: number; max: number } | undefined, sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)), now: () => number = Date.now): Spacer {
  let tail: Promise<void> = Promise.resolve();
  let lastStart = Number.NEGATIVE_INFINITY;
  return {
    wait() {
      if (!range()) return Promise.resolve();
      const turn = tail.then(async () => {
        const r = range();
        if (r) {
          const lo = Math.max(0, Math.min(r.min, r.max));
          const hi = Math.max(lo, r.max);
          const due = lastStart + lo + Math.random() * (hi - lo);
          const t = now();
          if (due > t) await sleep(due - t);
        }
        lastStart = now();
      });
      tail = turn.catch(() => undefined);
      return turn;
    },
  };
}

/** Errors that are the chain's answer, the same from every node: a revert, a refusal by the user. Not failed over. */
function isFinal(error: unknown): boolean {
  for (let e = error as { code?: unknown; message?: unknown; cause?: unknown } | undefined, n = 0; e && n < 8; e = e.cause as typeof e, n++) {
    if (e.code === 3 || e.code === 4001 || e.code === -32003 || e.code === 5000) return true;
    if (typeof e.message === 'string' && /execution reverted|revert/i.test(e.message)) return true;
  }
  return false;
}

export function rpcTransport(options: RpcTransportOptions): Transport {
  const { route, own, mode, fetchFn, timeout, batch, ready, spacer } = options;
  const timeoutNow = typeof timeout === 'function' ? timeout : () => timeout;
  const instances = new Map<string, ReturnType<Transport>>();
  /**
   * One viem http transport per URL (and timeout: viem's is fixed per instance). Event logs get their own instances on
   * the public nodes (the same host with a trailing slash): viem batches by URL, so the recovery scan's large log
   * batches don't hold up, or fail with, the balance reads made at the same moment.
   */
  const instance = (url: string, logs: boolean) => {
    const target = logs && new URL(url).pathname === '/' && !url.endsWith('/') ? `${url}/` : url;
    const ms = timeoutNow();
    const key = `${ms}|${target}`;
    let t = instances.get(key);
    if (!t) {
      t = http(target, { ...(fetchFn ? { fetchFn } : {}), timeout: ms, retryCount: 0, ...(batch ? { batch } : {}) })({ chain: bscTestnet, retryCount: 0 });
      instances.set(key, t);
    }
    return t;
  };

  return () =>
    createTransport({
      key: 'snap-rpc',
      name: 'SNAP! RPC',
      type: 'snap-rpc',
      retryCount: 0,
      request: (async ({ method, params }: { method: string; params?: unknown }, opts?: { signal?: AbortSignal }) => {
        if (ready) await ready();
        if (spacer) await spacer.wait();
        // The user's own RPC only where the route may use it: never an account's request outside Fast.
        const mine = ownRpcAllowed(mode(), route) ? own() : undefined;
        let last: unknown;
        for (const url of rpcOrder(method, mine)) {
          try {
            return await instance(url, method === 'eth_getLogs').request({ method, params } as never, opts);
          } catch (error) {
            last = error;
            if (isFinal(error)) break;
          }
        }
        // Scrubbed whether or not it was used this time: the error may carry an earlier attempt's URL.
        const key = own();
        throw key ? scrubRpcUrl(last, key) : last;
      }) as EIP1193RequestFn,
    });
}
