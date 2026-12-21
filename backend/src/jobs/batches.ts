// Runs the private swap batches (docs/ARCHITECTURE.md, section 6.1). For each batcher: once the current batch
// has deposits and has waited long enough, dispatch it (the contract adds random noise), publicly decrypt the
// noisy total, run the callback (the PancakeSwap trade, or a cancel), then claim every depositor's share (or
// return their deposit after a cancel). The backend only ever learns the noisy batch total.
import { pancakeSwapBatcherAbi } from '@snap/utils/generated/abis';
import { BaseError, ContractFunctionRevertedError, getAddress, type Address, type Hex } from 'viem';

import { contracts, fhevm, publicClient, settings } from '../config.ts';
import { follow } from '../events.ts';
import { log, reason, send } from '../tx.ts';

const State = { Pending: 0, Dispatched: 1, Finalized: 2, Canceled: 3 } as const;
const batchers = contracts.batchers.map((b) => b.batcher);
const joins = follow(batchers, pancakeSwapBatcherAbi, 'Joined');
const claims = follow(batchers, pancakeSwapBatcherAbi, 'Claimed');
const quits = follow(batchers, pancakeSwapBatcherAbi, 'Quit');
/** Shares already paid out (by the backend, or by users themselves), so a restart doesn't pay them again. */
const paid = new Set<string>();
/**
 * Failed claims per share. A claim that fails for a passing reason (the RPC, a nonce race) is tried again on
 * later ticks; one that keeps failing is given up after this many, so a broken share can't cost gas forever.
 */
const claimFailures = new Map<string, number>();
const MAX_CLAIM_FAILURES = 10;
const givenUp = new Set<string>();

/** The custom error a call reverted with, if the error says. */
const revertName = (error: unknown) =>
  error instanceof BaseError
    ? (error.walk((e) => e instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null)?.data?.errorName
    : undefined;

/** Per batcher and batch: who joined, and when the first deposit came in. */
const batches = new Map<string, { batcher: Address; batchId: bigint; joiners: Set<Address>; firstSeen: number; settled: boolean }>();
const busy = new Set<string>();
const keyOf = (batcher: Address, batchId: bigint) => `${batcher}:${batchId}`;

export async function runBatches() {
  for (const l of [...(await claims.poll()), ...(await quits.poll())]) {
    const { batchId, account } = (l as unknown as { args: { batchId: bigint; account: Address } }).args;
    paid.add(`${keyOf(getAddress(l.address), batchId)}:${getAddress(account)}`);
  }
  for (const l of await joins.poll()) {
    const { batchId, account } = (l as unknown as { args: { batchId: bigint; account: Address } }).args;
    const batcher = getAddress(l.address);
    if (getAddress(account) === batcher) continue; // the noise deposit
    const k = keyOf(batcher, batchId);
    const entry = batches.get(k) ?? { batcher, batchId, joiners: new Set<Address>(), firstSeen: Date.now(), settled: false };
    entry.joiners.add(getAddress(account));
    batches.set(k, entry);
  }
  for (const [k, entry] of batches) {
    if (entry.settled || busy.has(k)) continue;
    busy.add(k);
    void advance(entry)
      .catch((error: unknown) => log(`batch ${short(entry.batcher)} #${entry.batchId}: ${reason(error)}`))
      .finally(() => busy.delete(k));
  }
}

async function advance(entry: { batcher: Address; batchId: bigint; joiners: Set<Address>; firstSeen: number; settled: boolean }) {
  const batcher = { address: entry.batcher, abi: pancakeSwapBatcherAbi } as const;
  const name = `${pair(entry.batcher)} #${entry.batchId}`;
  let state = Number(await publicClient.readContract({ ...batcher, functionName: 'batchState', args: [entry.batchId] }));

  if (state === State.Pending) {
    if (Date.now() - entry.firstSeen < settings.batchWaitMs) return;
    await send({ ...batcher, functionName: 'dispatchBatch' });
    log(`dispatched ${name} (${entry.joiners.size} swaps)`);
    state = State.Dispatched;
  }
  if (state === State.Dispatched) {
    const requestId = (await publicClient.readContract({ ...batcher, functionName: 'unwrapRequestId', args: [entry.batchId] })) as Hex;
    const fromToken = (await publicClient.readContract({ ...batcher, functionName: 'fromToken' })) as Address;
    const handle = (await publicClient.readContract({
      address: fromToken,
      abi: [{ type: 'function', name: 'unwrapAmount', stateMutability: 'view', inputs: [{ name: 'id', type: 'bytes32' }], outputs: [{ type: 'bytes32' }] }],
      functionName: 'unwrapAmount',
      args: [requestId],
    })) as Hex;
    const { clearValues, checkSignaturesArgs } = await fhevm.decryptPublicValuesWithSignatures({ encryptedValues: [handle] });
    const total = clearValues[0]!.value as bigint;
    await send({ ...batcher, functionName: 'dispatchBatchCallback', args: [entry.batchId, total, checkSignaturesArgs.decryptionProof] });
    state = Number(await publicClient.readContract({ ...batcher, functionName: 'batchState', args: [entry.batchId] }));
    log(`${name}: public total ${total} (noise included), ${state === State.Finalized ? 'traded on PancakeSwap' : 'cancelled'}`);
  }
  if (state === State.Finalized || state === State.Canceled) {
    const fn = state === State.Finalized ? 'claim' : 'quitFor';
    let count = 0;
    let left = 0;
    for (const account of entry.joiners) {
      const share = `${keyOf(entry.batcher, entry.batchId)}:${account}`;
      if (paid.has(share) || givenUp.has(share)) continue;
      try {
        await send({ ...batcher, functionName: fn, args: [entry.batchId, account] }, 'routine');
        paid.add(share);
        count++;
      } catch (error) {
        // No deposit to pay out: nothing is owed, so the share is done.
        if (revertName(error) === 'ZeroDeposits') {
          paid.add(share);
          continue;
        }
        const failures = (claimFailures.get(share) ?? 0) + 1;
        claimFailures.set(share, failures);
        if (failures >= MAX_CLAIM_FAILURES) {
          givenUp.add(share);
          claimFailures.delete(share);
          log(`${name}: ${fn} for ${short(account)} given up after ${failures} failures (${reason(error)})`);
        } else {
          left++;
          if (failures === 1) log(`${name}: ${fn} for ${short(account)} failed (${reason(error)}); retrying next tick`);
        }
      }
    }
    // Settled only once every share is paid (by us or the user) or given up; otherwise the next tick goes on.
    entry.settled = left === 0;
    if (count > 0) log(`${name}: ${count} ${state === State.Finalized ? 'shares claimed' : 'deposits returned'}`);
  }
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const pair = (batcher: Address) => {
  const b = contracts.batchers.find((x) => x.batcher === batcher);
  return b ? `${b.from}→${b.to}` : short(batcher);
};
