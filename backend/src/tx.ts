import { parseGwei, type Abi, type Address, type Hex, type SignedAuthorizationList, type TransactionReceipt } from 'viem';

import { account, publicClient, walletClient } from './config.ts';

export const log = (message: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${message}`);
export const reason = (error: unknown) =>
  (error as { shortMessage?: string }).shortMessage ?? (error instanceof Error ? error.message : String(error));

/**
 * Transactions go out one at a time so their nonces never clash. Lanes drain in order: price posts first, so
 * nothing (user requests included) can ever delay a price; then urgent ones (batch callbacks, relay withdrawals,
 * sweeps, check answers); then routine ones (new checks, claims, unwrap finalization).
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
  return new Promise((resolve, reject) => {
    lanes[lane].push({ tag, run: () => sendNow(call), resolve, reject });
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

async function sendNow(call: Call): Promise<TransactionReceipt> {
  let hash: Hex;
  try {
    hash = await broadcast(call);
  } catch (error) {
    if (typeof error === 'object' && error !== null) unsent.add(error);
    throw error;
  }
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Reverted(call.functionName, hash);
  return receipt;
}

async function broadcast(call: Call): Promise<Hex> {
  // Offer twice the quoted price: BNB testnet nodes refuse tips at the floor.
  const gasPrice = (await publicClient.getGasPrice()) * 2n;
  let hash: Hex;
  if (call.authorizationList?.length) {
    // Type 4 is EIP-1559 priced: the fees that worked on BNB testnet in check-7702.ts.
    const { authorizationList, gas, ...rest } = call;
    hash = await walletClient.writeContract({
      ...rest,
      args: rest.args ?? [],
      authorizationList,
      gas,
      maxFeePerGas: gasPrice > MIN_TIP ? gasPrice : MIN_TIP,
      maxPriorityFeePerGas: MIN_TIP,
    } as never);
  } else {
    const { request } = await publicClient.simulateContract({ ...call, args: call.args ?? [], account, gasPrice } as never);
    hash = await walletClient.writeContract(request as never);
  }
  return hash;
}
