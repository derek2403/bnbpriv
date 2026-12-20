import { markets } from './config.ts';

const API = 'https://api.hyperliquid.xyz/info';

async function allMids(dex?: string): Promise<Record<string, string>> {
  const response = await fetch(API, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'allMids', ...(dex ? { dex } : {}) }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Price source answered ${response.status}`);
  return (await response.json()) as Record<string, string>;
}

/** Latest price per market id, 8 decimals. A market without a usable price is left out. */
export async function fetchPrices(): Promise<Map<number, bigint>> {
  const dexes = [...new Set(markets.map((m) => (m.source.includes(':') ? m.source.split(':')[0]! : '')))];
  const mids = Object.assign({}, ...(await Promise.all(dexes.map((dex) => allMids(dex || undefined))))) as Record<
    string,
    string
  >;
  const prices = new Map<number, bigint>();
  markets.forEach((market, id) => {
    const price = Number(mids[market.source]);
    if (Number.isFinite(price) && price > 0) prices.set(id, BigInt(Math.round(price * 1e8)));
  });
  return prices;
}
