import type { Abi, Address, TransactionReceipt } from 'viem';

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
}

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
  const { request } = await publicClient.simulateContract({ ...call, args: call.args ?? [], account, gasPrice } as never);
  const hash = await walletClient.writeContract(request as never);
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`${call.functionName} failed in ${hash}`);
  return receipt;
}
