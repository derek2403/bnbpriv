import { parseGwei, type PublicClient } from 'viem';

import type { Hex } from '../api.ts';

/**
 * The gas price this wallet offers on BNB testnet. It used to offer twice eth_gasPrice (2 gwei while blocks took
 * 0.2 gwei: a relay withdrawal cost ~0.003 BNB instead of ~0.0003). It now offers what recent blocks actually took,
 * with a small margin, and only goes higher when a node refuses the price.
 */

/** What BNB testnet takes today (the backend's MIN_TIP, mined at that price): never offer less. */
export const MIN_OFFER_WEI = parseGwei('0.2');
/** Margin over recent prices. */
export const OFFER_MARGIN = { num: 11n, den: 10n } as const;
/** Blocks of fee history read. */
export const FEE_HISTORY_BLOCKS = 20;
/** An offer is kept this long per client. */
export const OFFER_TTL_MS = 15_000;

/** The network's quoted price (eth_gasPrice) and the price offered from it. */
export interface GasPrices {
  quoted: bigint;
  offer: bigint;
}

const kept = new WeakMap<object, { at: number; p: Promise<GasPrices> }>();

const median = (xs: bigint[]): bigint => {
  const s = [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return s[Math.floor((s.length - 1) / 2)]!;
};

/** The offer from what was read (pure): median × 1.1, at least MIN_OFFER_WEI, at most eth_gasPrice (unless that is under the floor). */
export function offerFrom(quoted: bigint, rewards: readonly bigint[] | undefined): bigint {
  const cap = quoted > MIN_OFFER_WEI ? quoted : MIN_OFFER_WEI;
  const seen = (rewards ?? []).filter((x) => x > 0n);
  // No fee history (or only empty blocks): the quoted price itself, never twice it.
  const want = seen.length ? (median(seen) * OFFER_MARGIN.num + OFFER_MARGIN.den - 1n) / OFFER_MARGIN.den : quoted;
  if (want < MIN_OFFER_WEI) return MIN_OFFER_WEI;
  return want > cap ? cap : want;
}

/**
 * eth_gasPrice and the price a transaction offers: the median 50th-percentile price of the last 20 blocks
 * (eth_feeHistory; BSC's base fee is 0, added anyway) × 1.1, at least MIN_OFFER_WEI, at most eth_gasPrice. Kept
 * OFFER_TTL_MS per client. eth_feeHistory failing: eth_gasPrice × 1 (never × 2). Route: whatever client is passed
 * (publicClient: public/main; siteClient: account).
 */
export function readGasPrices(client: PublicClient, now: number = Date.now()): Promise<GasPrices> {
  const k = kept.get(client);
  if (k && now - k.at < OFFER_TTL_MS) return k.p;
  const history = typeof (client as Partial<PublicClient>).getFeeHistory === 'function'
    ? client
        .getFeeHistory({ blockCount: FEE_HISTORY_BLOCKS, rewardPercentiles: [50] })
        .then((h) => (h.reward ?? []).map((r, i) => (r[0] ?? 0n) + (r[0] ? (h.baseFeePerGas[i] ?? 0n) : 0n)))
        .catch(() => undefined)
    : Promise.resolve(undefined);
  // Both go in one JSON-RPC batch on a batched client: a node (or proxy) that fails the whole batch over
  // eth_feeHistory is asked eth_gasPrice once more, alone.
  const p = Promise.allSettled([client.getGasPrice(), history]).then(async ([q, h]) => {
    const quoted = q.status === 'fulfilled' ? q.value : await client.getGasPrice();
    const rewards = h.status === 'fulfilled' ? h.value : undefined;
    return { quoted, offer: offerFrom(quoted, rewards) };
  });
  const entry = { at: now, p };
  kept.set(client, entry);
  p.catch(() => {
    if (kept.get(client) === entry) kept.delete(client);
  });
  return p;
}

/** The price a main-account (or self-paid) transaction offers (readGasPrices' offer). */
export function offerGasPrice(client: PublicClient, now?: number): Promise<bigint> {
  return readGasPrices(client, now).then((x) => x.offer);
}

/** Drops the kept offer of `client` (a node refused it). */
export function forgetGasPrice(client: PublicClient): void {
  kept.delete(client);
}

/** Whether a node refused a transaction for its price. */
export function isUnderpriced(error: unknown): boolean {
  let e: unknown = error;
  for (let depth = 0; e && depth < 8; depth++) {
    const x = e as { message?: string; details?: string; shortMessage?: string; cause?: unknown };
    if (/underpriced|gas price too low|fee too low|max fee per gas less than|gas tip cap .* below|below the minimum/i.test(`${x.message ?? ''} ${x.details ?? ''} ${x.shortMessage ?? ''}`)) return true;
    e = x.cause;
  }
  return false;
}

/**
 * Sends at `price`; when the node answers "underpriced" (or "gas price too low"), once more at eth_gasPrice read
 * afresh (at least 1.25× the refused price, so the retry can't be refused the same way).
 */
export async function withUnderpricedRetry(client: PublicClient, price: bigint, send: (price: bigint) => Promise<Hex>): Promise<Hex> {
  try {
    return await send(price);
  } catch (error) {
    if (!isUnderpriced(error)) throw error;
    forgetGasPrice(client);
    const quoted = await client.getGasPrice().catch(() => 0n);
    const least = (price * 5n) / 4n;
    return send(quoted > least ? quoted : least);
  }
}
