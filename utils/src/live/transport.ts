import { createTransport, http, type EIP1193RequestFn, type Transport } from 'viem';
import { bscTestnet } from 'viem/chains';

import { rpcOrder, scrubRpcUrl } from '../rpc.ts';

/**
 * The live core's RPC transport: each call goes to the RPCs utils/src/rpc.ts lists for its method, tried in turn
 * (event logs to bsc-prebsc-dataseed first, everything else to the user's own RPC first when set, then the public
 * nodes). One provider refusing a Nym exit, stalling or capping a method doesn't stop the wallet.
 *
 * Failing over is fast: no retry on the same provider (viem's default retries a 403 or "limit exceeded" with backoff,
 * which only repeats the refusal), and a timeout per provider that counts from when the network is ready (`ready`,
 * the Nym tunnel in the apps), so a slow tunnel connect doesn't use up every provider's timeout at once.
 */

export interface RpcTransportOptions {
  /** The user's own RPC (SnapConfig.rpcUrl), read for every request so a change applies at once. */
  own: () => string | undefined;
  fetchFn?: typeof fetch;
  /** Per provider, from when `ready` resolves. */
  timeout: number;
  /** JSON-RPC batching (the main account's client only: one request must never name two of the wallet's addresses). */
  batch?: { batchSize: number; wait: number };
  /** Resolves once requests can leave (SnapConfig.networkReady). */
  ready?: () => Promise<unknown>;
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
  const { own, fetchFn, timeout, batch, ready } = options;
  const instances = new Map<string, ReturnType<Transport>>();
  /**
   * One viem http transport per URL. Event logs get their own instances on the public nodes (the same host with a
   * trailing slash): viem batches by URL, so the recovery scan's large log batches don't hold up, or fail with, the
   * balance reads made at the same moment.
   */
  const instance = (url: string, logs: boolean) => {
    const target = logs && new URL(url).pathname === '/' && !url.endsWith('/') ? `${url}/` : url;
    let t = instances.get(target);
    if (!t) {
      t = http(target, { ...(fetchFn ? { fetchFn } : {}), timeout, retryCount: 0, ...(batch ? { batch } : {}) })({ chain: bscTestnet, retryCount: 0 });
      instances.set(target, t);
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
        const mine = own();
        let last: unknown;
        for (const url of rpcOrder(method, mine)) {
          try {
            return await instance(url, method === 'eth_getLogs').request({ method, params } as never, opts);
          } catch (error) {
            last = error;
            if (isFinal(error)) break;
          }
        }
        throw mine ? scrubRpcUrl(last, mine) : last;
      }) as EIP1193RequestFn,
    });
}
