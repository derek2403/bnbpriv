// Posts oracle prices from Hyperliquid's public API to the PriceFeed: on a heartbeat, and early when a price
// moves. The swap batchers' minimum output (and later perps and rules) depend on these prices being fresh.
import { priceFeedAbi } from '@snap/utils/generated/abis';

import { contracts, markets, settings } from '../config.ts';
import { log, send } from '../tx.ts';

const API = 'https://api.hyperliquid.xyz/info';
const posted = new Map<number, { price: bigint; at: number }>();

async function allMids(dex?: string): Promise<Record<string, string>> {
  const response = await fetch(API, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'allMids', ...(dex ? { dex } : {}) }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Hyperliquid answered ${response.status}`);
  return (await response.json()) as Record<string, string>;
}

/** Latest price per market id, 8 decimals. A market without a usable price is left out. */
export async function fetchPrices(): Promise<Map<number, bigint>> {
  const dexes = [...new Set(markets.map((m) => (m.source.includes(':') ? m.source.split(':')[0]! : '')))];
  // One source failing must not stop the others.
  const results = await Promise.allSettled(dexes.map((dex) => allMids(dex || undefined)));
  if (results.every((r) => r.status === 'rejected')) throw (results[0] as PromiseRejectedResult).reason;
  const mids = Object.assign({}, ...results.map((r) => (r.status === 'fulfilled' ? r.value : {}))) as Record<string, string>;
  const prices = new Map<number, bigint>();
  for (const m of markets) {
    const price = Number(mids[m.source]);
    if (Number.isFinite(price) && price > 0) prices.set(m.id, BigInt(Math.round(price * 1e8)));
  }
  return prices;
}

export async function postPrices() {
  const prices = await fetchPrices();
  const due = [...prices].filter(([id, price]) => {
    const last = posted.get(id);
    if (!last || Date.now() - last.at > settings.heartbeatMs) return true;
    return Math.abs(Number(price - last.price)) / Number(last.price) >= settings.moveThreshold;
  });
  if (due.length === 0) return;
  await send({ address: contracts.priceFeed, abi: priceFeedAbi, functionName: 'post', args: [due.map(([id]) => BigInt(id)), due.map(([, p]) => p)] });
  for (const [id, price] of due) posted.set(id, { price, at: Date.now() });
  log(`prices ${due.map(([id, p]) => `${markets[id]!.symbol} ${Number(p) / 1e8}`).join(', ')}`);
}
