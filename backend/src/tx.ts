import { parseGwei, type Abi, type Address, type Hex, type SignedAuthorizationList, type TransactionReceipt } from 'viem';

import { account, publicClient, walletClient } from './config.ts';

export const log = (message: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${message}`);
export const reason = (error: unknown) =>
  (error as { shortMessage?: string }).shortMessage ?? (error instanceof Error ? error.message : String(error));

/**
 * Transactions go out one at a time so their nonces never clash. Lanes drain in order: price posts first, so
 * nothing (user requests included) can ever delay a price; then urgent ones (batch callbacks, relay withdrawals,
 * sweeps, check answers, faucet claims); then routine ones (new checks, claims, unwrap finalization).
 */
export type Lane = 'prices' | 'urgent' | 'routine';
type Job = { tag?: string; run: () => Promise<TransactionReceipt>; resolve: (r: TransactionReceipt) => void; reject: (e: unknown) => void };
const lanes: Record<Lane, Job[]> = { prices: [], urgent: [], routine: [] };
let draining = false;

/** A transaction that was mined but reverted: it cost gas, unlike a refused simulation. */
export class Reverted extends Error {
  readonly hash: Hex;
  constructor(functionName: string, hash: Hex) {
    super(`${functionName} failed in ${hash}`);
    this.hash = hash;
  }
}

export interface Call {
  address: Address;
  abi: Abi;
  functionName: string;
  args?: readonly unknown[];
  value?: bigint;
  /**
   * EIP-7702 authorizations to carry (a sponsored type-4 transaction). The target usually has no code until
   * they apply, so such a call is not simulated here: the caller simulates it first (with a state override)
   * and passes `gas`.
   */
  authorizationList?: SignedAuthorizationList;
  /**
   * Gas limit; estimated when omitted. Set it on calls into code someone else controls (a rule's action, a
   * payout recipient): the simulation runs under the same limit, so a call that would burn more is refused
   * before it costs anything.
   */
  gas?: bigint;
}

/**
 * Errors of transactions that never reached the network (refused in simulation, or the node refused them):
 * they cost nothing, so a caller can give back the rate-limit slots it reserved for them.
 */
const unsent = new WeakSet<object>();
export const neverSent = (error: unknown) => typeof error === 'object' && error !== null && unsent.has(error);

/** BNB testnet nodes refuse a tip below 0.1 gwei (contracts/scripts/check-7702.ts). */
const MIN_TIP = parseGwei('0.2');

/**
 * Queues a transaction. `tag` names whose work it is, so a job can budget its own queued transactions
 * (`queuedTagged`) without counting everyone else's.
 */
export function send(call: Call, lane: Lane = 'urgent', tag?: string): Promise<TransactionReceipt> {
  return enqueue(lane, tag, () => sendNow(call.functionName, () => broadcast(call)));
}

/** Queues a plain value transfer (no calldata), estimated first so a transfer the node would refuse costs nothing. */
export function sendValue(to: Address, value: bigint, lane: Lane = 'urgent', tag?: string): Promise<TransactionReceipt> {
  return enqueue(lane, tag, () => sendNow('transfer', () => broadcastValue(to, value)));
}

function enqueue(lane: Lane, tag: string | undefined, run: () => Promise<TransactionReceipt>): Promise<TransactionReceipt> {
  return new Promise((resolve, reject) => {
    lanes[lane].push({ tag, run, resolve, reject });
    void drain();
  });
}

/** Transactions waiting in a lane (not counting the one being sent). */
export const queued = (lane: Lane) => lanes[lane].length;

/** Transactions with this tag waiting in any lane (not counting the one being sent). */
export const queuedTagged = (tag: string) => Object.values(lanes).reduce((n, jobs) => n + jobs.filter((j) => j.tag === tag).length, 0);

async function drain() {
  if (draining) return;
  draining = true;
  try {
    for (let job = next(); job; job = next()) {
      try {
        job.resolve(await job.run());
      } catch (error) {
        job.reject(error);
      }
    }
  } finally {
    draining = false;
  }
}

const next = () => lanes.prices.shift() ?? lanes.urgent.shift() ?? lanes.routine.shift();

async function sendNow(label: string, broadcastIt: () => Promise<Hex>): Promise<TransactionReceipt> {
  let hash: Hex;
  try {
    hash = await broadcastIt();
  } catch (error) {
    if (typeof error === 'object' && error !== null) unsent.add(error);
    throw error;
  }
  let receipt: TransactionReceipt;
  try {
    receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS });
  } catch (error) {
    // Not mined in time: the next transaction reuses this nonce at a higher price and replaces it, so one
    // stalled or dropped transaction can't hold up every later one.
    stalled = sentWith && { ...sentWith };
    throw error;
  }
  stalled = undefined;
  if (sentWith) confirmedNext = sentWith.nonce + 1;
  if (receipt.status !== 'success') throw new Reverted(label, hash);
  return receipt;
}

/** How long to wait for a receipt before treating the transaction as stalled. */
const RECEIPT_TIMEOUT_MS = Number(process.env.RECEIPT_TIMEOUT_MS || 60_000);
/** The nonce and price of the last transaction that wasn't mined in time, and of the one just sent. */
let stalled: { nonce: number; gasPrice: bigint } | undefined;
let sentWith: { nonce: number; gasPrice: bigint } | undefined;
/** The nonce after our last mined transaction: a lagging RPC node may still report less. */
let confirmedNext = 0;

/**
 * The nonce and gas price for the next transaction. Transactions go out one at a time and each waits for its
 * receipt, so the next nonce is the account's confirmed count. (Asking a load-balanced RPC for the "pending"
 * count is what left gaps before: one node counted a transaction another never saw.) A nonce that stalled is
 * reused at 1.5 times its price, which replaces the stalled transaction.
 */
async function nextNonceAndPrice(): Promise<{ nonce: number; gasPrice: bigint }> {
  const [latest, quoted] = await Promise.all([
    publicClient.getTransactionCount({ address: account.address, blockTag: 'latest' }),
    publicClient.getGasPrice(),
  ]);
  const nonce = Math.max(latest, confirmedNext);
  // Offer twice the quoted price: BNB testnet nodes refuse tips at the floor.
  let gasPrice = quoted * 2n > MIN_TIP ? quoted * 2n : MIN_TIP;
  if (stalled && stalled.nonce === nonce) {
    const bumped = (stalled.gasPrice * 3n) / 2n;
    if (bumped > gasPrice) gasPrice = bumped;
  }
  sentWith = { nonce, gasPrice };
  return sentWith;
}

async function broadcast(call: Call): Promise<Hex> {
  const { nonce, gasPrice } = await nextNonceAndPrice();
  let hash: Hex;
  if (call.authorizationList?.length) {
    // Type 4 is EIP-1559 priced: the fees that worked on BNB testnet in check-7702.ts.
    const { authorizationList, gas, ...rest } = call;
    hash = await walletClient.writeContract({
      ...rest,
      args: rest.args ?? [],
      authorizationList,
      gas,
      nonce,
      maxFeePerGas: gasPrice,
      // A replacement must raise the tip too.
      maxPriorityFeePerGas: stalled && stalled.nonce === nonce ? gasPrice : MIN_TIP,
    } as never);
  } else {
    const { request } = await publicClient.simulateContract({ ...call, args: call.args ?? [], account, gasPrice } as never);
    hash = await walletClient.writeContract({ ...(request as object), nonce, gasPrice } as never);
  }
  return hash;
}

async function broadcastValue(to: Address, value: bigint): Promise<Hex> {
  // The estimate doubles as the simulation: a recipient contract that refuses the value fails it here.
  const gas = await publicClient.estimateGas({ account, to, value });
  const { nonce, gasPrice } = await nextNonceAndPrice();
  return walletClient.sendTransaction({ account, chain: walletClient.chain, to, value, gas, nonce, gasPrice });
}
