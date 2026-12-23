import { getAddress } from 'viem';

import type { ActivityItem, Address, AssetSymbol, Hex } from '../api.ts';
import type { RouteClass } from '../routing.ts';
import type { LiveModuleDeps } from './deps.ts';

/**
 * The SNAP! backend's activity index (GET /activity/:address): every confidential token transfer touching an
 * address, with the amount as an encrypted handle. Shared by the owner's own history, an accountant's view and the
 * public view; each decides which amounts it can read.
 */
export interface IndexedTransfer {
  hash: Hex;
  at: number;
  token: AssetSymbol;
  tokenAddress: Address;
  from: Address;
  to: Address;
  amountHandle: Hex;
  kind?: ActivityItem['kind'];
}

/**
 * Reads in flight, by fetch and URL: Home's first-run check and the Activity page ask for the same list together, and
 * through the mixnet each duplicate costs seconds. Nothing is kept once it settles.
 */
const inFlight = new WeakMap<object, Map<string, Promise<IndexedTransfer[]>>>();

/**
 * GET /activity/<address>. `route` (routing.ts): 'main' for the main account or a third party the main account looks at
 * (an accountant's owner, a public view of a stranger's address); 'account' for one of the user's accounts, the
 * default (fail-closed: through Nym outside Fast).
 */
export function fetchActivity(d: Pick<LiveModuleDeps, 'fetch' | 'accountFetch' | 'backendUrl'>, address: Address, limit = 50, route: RouteClass = 'account'): Promise<IndexedTransfer[]> {
  const url = `${d.backendUrl}/activity/${address}?limit=${limit}`;
  const send = route === 'account' ? d.accountFetch : d.fetch;
  let running = inFlight.get(send);
  if (!running) inFlight.set(send, (running = new Map()));
  const shared = running.get(url);
  if (shared) return shared;
  const p = (async () => {
    const res = await send(url);
    if (!res.ok) throw new Error(`The activity service answered ${res.status}`);
    const { items } = (await res.json()) as { items: IndexedTransfer[] };
    return items ?? [];
  })().finally(() => running.delete(url));
  running.set(url, p);
  return p;
}

/**
 * Decrypts the amounts `decrypt` may read, one request per token, all tokens at once. A token whose request fails
 * (a handle the reader may not read) leaves its amounts hidden rather than failing the list.
 */
export async function decryptAmounts(
  items: IndexedTransfer[],
  decrypt: (token: Address, handles: Hex[]) => Promise<bigint[]>,
  tokens?: (token: Address) => boolean,
): Promise<Map<Hex, bigint | null>> {
  const byToken = new Map<Address, Hex[]>();
  for (const i of items) {
    if (tokens && !tokens(i.tokenAddress)) continue;
    const list = byToken.get(i.tokenAddress) ?? [];
    if (!list.includes(i.amountHandle)) list.push(i.amountHandle);
    byToken.set(i.tokenAddress, list);
  }
  const amounts = new Map<Hex, bigint | null>();
  await Promise.all(
    [...byToken].map(async ([token, handles]) => {
      try {
        const values = await decrypt(token, handles);
        handles.forEach((h, k) => amounts.set(h, values[k] ?? null));
      } catch {
        for (const h of handles) amounts.set(h, null);
      }
    }),
  );
  return amounts;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Turns indexed transfers into activity rows seen from `address`. `amounts` holds what could be read; anything else
 * is `null` (hidden). With `skipZeroReturns`, a zero transfer back from a swap, request or relay (a refusal returned
 * by a transfer-and-call) is left out: only someone who can read the amount knows it is zero.
 */
export function activityRows(items: IndexedTransfer[], address: Address, amounts: Map<Hex, bigint | null>, skipZeroReturns: boolean): ActivityItem[] {
  const rows: ActivityItem[] = [];
  items.forEach((i, n) => {
    const outgoing = same(i.from, address);
    const amount = amounts.get(i.amountHandle) ?? null;
    if (skipZeroReturns && !outgoing && amount === 0n && (i.kind === 'request' || i.kind === 'swap' || i.kind === 'relay')) return;
    const describe: Record<string, string> = {
      shield: `Shielded ${i.token}`,
      unshield: `Unshielded ${i.token}`,
      send: `Sent ${i.token}`,
      receive: `Received ${i.token}`,
      relay: outgoing ? `Moved ${i.token} into the relay` : `${i.token} from the relay`,
      swap: outgoing ? `Swapped ${i.token}` : `Swap output in ${i.token}`,
      request: outgoing ? `Paid a request in ${i.token}` : `Payment received for a request, in ${i.token}`,
      gas: 'Gas account top-up',
    };
    const kind = i.kind ?? 'send';
    rows.push({
      id: `${i.hash}-${n}`, kind, at: i.at, hash: i.hash, counterparty: getAddress(outgoing ? i.to : i.from), outgoing, asset: i.token,
      amount, description: describe[kind] ?? 'Transfer',
    });
  });
  return rows;
}
