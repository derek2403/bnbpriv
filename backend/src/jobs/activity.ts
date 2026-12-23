// Activity index: every confidential token transfer that touches an address, from the tokens' public
// ConfidentialTransfer events, so the apps don't need to scan logs themselves (public BNB testnet RPCs limit log
// queries). Only public data is indexed: who, when, which token, and the encrypted amount handle. The app
// decrypts the amounts its own keys may read. The index lives in memory and is rebuilt from recent blocks on start.
import { confidentialAssetAbi } from '@snap/utils/generated/abis';
import { getAddress, type Address, type Hex } from 'viem';

import { account, contracts, publicClient, snapDeployment } from '../config.ts';
import { follow } from '../events.ts';
import { RELAYS } from '../relays.ts';

const ZERO = '0x0000000000000000000000000000000000000000';
const tokenSymbol = new Map(contracts.tokens.map((t) => [t.address, t.symbol]));
const transfers = follow(contracts.tokens.map((t) => t.address), confidentialAssetAbi, 'ConfidentialTransfer');

/** Contracts that give a transfer its meaning. */
const roles = new Map<Address, 'relay' | 'swap' | 'request' | 'gas'>();
for (const b of contracts.batchers) roles.set(b.batcher, 'swap');
for (const r of RELAYS) roles.set(r.address, 'relay');
if (snapDeployment?.paymentRequests) roles.set(getAddress(snapDeployment.paymentRequests), 'request');
// The gas station is the keeper's address: a confidential transfer to it is a gas-account top-up (gas.ts).
roles.set(getAddress(account.address), 'gas');

export interface IndexedTransfer {
  hash: Hex;
  block: string;
  at: number;
  token: string;
  tokenAddress: Address;
  from: Address;
  to: Address;
  amountHandle: Hex;
  /** What the transfer is, seen from the address queried. */
  kind?: 'shield' | 'unshield' | 'send' | 'receive' | 'relay' | 'swap' | 'request' | 'gas';
}

const byAddress = new Map<Address, IndexedTransfer[]>();
const blockTimes = new Map<bigint, number>();
const MAX_PER_ADDRESS = 500;
/**
 * Most transfers held in all. Anyone can make transfers to fresh addresses, so without a bound the index would
 * grow for as long as the backend runs; past it, the addresses that saw no transfer for longest are forgotten.
 */
const MAX_ITEMS = Number(process.env.ACTIVITY_MAX_ITEMS || 200_000);
let items = 0;

async function timeOf(block: bigint) {
  let t = blockTimes.get(block);
  if (t === undefined) {
    t = Number((await publicClient.getBlock({ blockNumber: block })).timestamp) * 1000;
    blockTimes.set(block, t);
    if (blockTimes.size > 5_000) blockTimes.delete(blockTimes.keys().next().value!);
  }
  return t;
}

function add(address: Address, item: IndexedTransfer) {
  if (address === ZERO || roles.has(address)) return;
  const list = byAddress.get(address) ?? [];
  if (list.some((x) => x.hash === item.hash && x.amountHandle === item.amountHandle)) return;
  list.unshift(item);
  items++;
  if (list.length > MAX_PER_ADDRESS) {
    list.pop();
    items--;
  }
  // Re-inserted, so the map's order is by latest transfer and the first key is the one to forget.
  byAddress.delete(address);
  byAddress.set(address, list);
  while (items > MAX_ITEMS && byAddress.size > 1) {
    const [oldest, dropped] = byAddress.entries().next().value!;
    byAddress.delete(oldest);
    items -= dropped.length;
  }
}

export async function runActivity() {
  for (const l of await transfers.poll()) {
    const { from, to, amount } = (l as unknown as { args: { from: Address; to: Address; amount: Hex } }).args;
    const tokenAddress = getAddress(l.address);
    const item: IndexedTransfer = {
      hash: l.transactionHash!,
      block: l.blockNumber!.toString(),
      at: await timeOf(l.blockNumber!),
      token: tokenSymbol.get(tokenAddress) ?? tokenAddress,
      tokenAddress,
      from: getAddress(from),
      to: getAddress(to),
      amountHandle: amount,
    };
    add(item.from, item);
    add(item.to, item);
  }
}

function kindFor(address: Address, t: IndexedTransfer): IndexedTransfer['kind'] {
  if (t.from === ZERO) return 'shield';
  if (t.to === ZERO) return 'unshield';
  const other = t.from === address ? t.to : t.from;
  const role = roles.get(other);
  if (role) return role;
  return t.from === address ? 'send' : 'receive';
}

export function activityOf(address: Address, limit = 50): IndexedTransfer[] {
  const a = getAddress(address);
  return (byAddress.get(a) ?? []).slice(0, Math.min(limit, MAX_PER_ADDRESS)).map((t) => ({ ...t, kind: kindFor(a, t) }));
}
