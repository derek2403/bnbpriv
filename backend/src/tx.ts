import { parseGwei, type Abi, type Address, type SignedAuthorizationList, type TransactionReceipt } from 'viem';

import { account, publicClient, walletClient } from './config.ts';

export const log = (message: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${message}`);
export const reason = (error: unknown) =>
  (error as { shortMessage?: string }).shortMessage ?? (error instanceof Error ? error.message : String(error));

/**
 * Transactions go out one at a time so their nonces never clash. Urgent ones (prices, batch callbacks,
 * relay withdrawals) go before routine ones (claims, unwrap finalization), so a long queue of routine work
 * can't let a price go stale.
 */
export type Lane = 'urgent' | 'routine';
type Job = { run: () => Promise<TransactionReceipt>; resolve: (r: TransactionReceipt) => void; reject: (e: unknown) => void };
const lanes: Record<Lane, Job[]> = { urgent: [], routine: [] };
let draining = false;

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
  /** Gas limit; estimated when omitted. */
  gas?: bigint;
}

/** BNB testnet nodes refuse a tip below 0.1 gwei (contracts/scripts/check-7702.ts). */
const MIN_TIP = parseGwei('0.2');

export function send(call: Call, lane: Lane = 'urgent'): Promise<TransactionReceipt> {
  return new Promise((resolve, reject) => {
    lanes[lane].push({ run: () => sendNow(call), resolve, reject });
    void drain();
  });
}

export const queued = (lane: Lane) => lanes[lane].length;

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

const next = () => lanes.urgent.shift() ?? lanes.routine.shift();

async function sendNow(call: Call): Promise<TransactionReceipt> {
  // Offer twice the quoted price: BNB testnet nodes refuse tips at the floor.
  const gasPrice = (await publicClient.getGasPrice()) * 2n;
  let hash;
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
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`${call.functionName} failed in ${hash}`);
  return receipt;
}
