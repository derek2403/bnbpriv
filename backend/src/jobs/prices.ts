// Posts oracle prices from Hyperliquid's public API to the PriceFeed: on a heartbeat, and early when a price
// moves. The swap batchers' minimum output (and later perps and rules) depend on these prices being fresh.
import { priceFeedAbi } from '@snap/utils/generated/abis';

import { contracts, markets, marketSymbol, publicClient, settings } from '../config.ts';
import { log, send } from '../tx.ts';

const API = 'https://api.hyperliquid.xyz/info';
const posted = new Map<number, { price: bigint; at: number }>();
/**
 * A move larger than this from the last posted price is posted only once two fetches in a row show it, so one
 * bad answer from the source can't push a wild price on-chain (and fire every check and rule at it).
 */
const MAX_JUMP = Number(process.env.PRICE_MAX_JUMP || 0.2);
/** The latest fetched price of a market whose jump from the last post is waiting to be confirmed. */
const unconfirmed = new Map<number, bigint>();
let seeded = false;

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

/** Starts from the prices already on-chain, so the jump check also holds for the first post after a restart. */
async function seed() {
  // Two eth_calls (multicall) however many markets. `latest` reverts for a market never posted (a fresh feed, a new
  // stock): its round number is read first, so such a market is simply left unseeded.
  const feed = { address: contracts.priceFeed, abi: priceFeedAbi } as const;
  const rounds = await publicClient.multicall({
    allowFailure: false,
    contracts: markets.map((m) => ({ ...feed, functionName: 'latestRound', args: [BigInt(m.id)] }) as const),
  });
  const known = markets.filter((_, i) => rounds[i]! > 0n);
  const latest = await publicClient.multicall({
    allowFailure: false,
    contracts: known.map((m) => ({ ...feed, functionName: 'getRound', args: [BigInt(m.id), rounds[markets.indexOf(m)]!] }) as const),
  });
  known.forEach((m, i) => {
    if (latest[i]!.price > 0n) posted.set(m.id, { price: BigInt(latest[i]!.price), at: 0 });
  });
  seeded = true;
}

/** Whether a price may be posted: small moves always, a large jump only when the previous fetch showed it too. */
function confirmed(id: number, price: bigint) {
  const last = posted.get(id);
  if (!last) return true;
  const move = Number(price - last.price) / Number(last.price);
  if (Math.abs(move) <= MAX_JUMP) {
    unconfirmed.delete(id);
    return true;
  }
  const before = unconfirmed.get(id);
  unconfirmed.set(id, price);
  const seenBefore = before !== undefined && Math.sign(Number(before - last.price)) === Math.sign(move) && Math.abs(Number(before - last.price)) / Number(last.price) > MAX_JUMP;
  if (!seenBefore) log(`prices: ${marketSymbol(id)} jumped ${(move * 100).toFixed(1)}% to ${Number(price) / 1e8}; waiting for the next fetch to confirm`);
  return seenBefore;
}

export async function postPrices() {
  if (!seeded) await seed();
  const prices = await fetchPrices();
  const due = [...prices].filter(([id, price]) => {
    const last = posted.get(id);
    if (last && Date.now() - last.at <= settings.heartbeatMs && Math.abs(Number(price - last.price)) / Number(last.price) < settings.moveThreshold) return false;
    return confirmed(id, price);
  });
  if (due.length === 0) return;
  // Its own lane, drained before everything else: no backlog of user or keeper work can let a price go stale.
  await send({ address: contracts.priceFeed, abi: priceFeedAbi, functionName: 'post', args: [due.map(([id]) => BigInt(id)), due.map(([, p]) => p)] }, 'prices');
  for (const id of due.map(([id]) => id)) unconfirmed.delete(id);
  for (const [id, price] of due) posted.set(id, { price, at: Date.now() });
  log(`prices ${due.map(([id, p]) => `${marketSymbol(id)} ${Number(p) / 1e8}`).join(', ')}`);
}
