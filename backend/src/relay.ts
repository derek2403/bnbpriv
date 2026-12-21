// Submits withdrawals that sub-wallets signed (docs/ARCHITECTURE.md, section 4.2). A sub-wallet has no BNB, so
// it sends its signed withdrawal here and the backend sends `withdrawFor`. The relay binds every deposit to its
// recipient, so the backend can delay a withdrawal but never redirect it. Before sending, the backend checks the
// request locally and simulates it, so a bad request costs no gas.
import { snapRelayAbi } from '@snap/utils/generated/abis';
import { getAddress, isAddress, isHex, type Address, type Hex } from 'viem';

import { account, publicClient, snapDeployment } from './config.ts';
import { log, send } from './tx.ts';

export interface SignedWithdrawal {
  token: string;
  withdrawal: { recipient: Address; bucket: string; secret: Hex; publicPayout: boolean; maxFee: string; deadline: string };
  inputProof: Hex;
  signature: Hex;
}

/** Recipients with a withdrawal in flight: one at a time each, so a burst from one address can't hog the queue. */
const inFlight = new Set<Address>();
const recent: number[] = [];
const MAX_PER_HOUR = 120;
/**
 * Relayed withdrawals per bucket. A withdrawal that matches nothing still costs the backend its gas and pays no
 * fee, and the backend can't tell (the secret is encrypted), so it caps them: a bucket holds `bucketSize`
 * deposits, so more relayed withdrawals than that from one bucket can't all be real.
 */
const perBucket = new Map<string, number>();

export class RequestError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export async function submitWithdrawal(body: SignedWithdrawal): Promise<{ hash: Hex }> {
  const relay = snapDeployment?.relay[body?.token];
  if (!relay) throw new RequestError(`No relay for ${String(body?.token)}`);
  const w = body.withdrawal;
  if (!w || !isAddress(w.recipient) || !isHex(w.secret) || !isHex(body.inputProof) || !isHex(body.signature)) {
    throw new RequestError('Malformed withdrawal');
  }
  const recipient = getAddress(w.recipient);
  const withdrawal = {
    recipient,
    bucket: BigInt(w.bucket),
    secret: w.secret,
    publicPayout: Boolean(w.publicPayout),
    maxFee: BigInt(w.maxFee),
    deadline: BigInt(w.deadline),
  };
  if (withdrawal.deadline < BigInt(Math.floor(Date.now() / 1000)) + 60n) throw new RequestError('Deadline too soon');
  if (inFlight.has(recipient)) throw new RequestError('A withdrawal for this address is already in flight', 429);
  const now = Date.now();
  while (recent.length && now - recent[0]! > 3_600_000) recent.shift();
  if (recent.length >= MAX_PER_HOUR) throw new RequestError('Too many withdrawals, try again later', 429);
  const bucketKey = `${relay.address}:${withdrawal.bucket}`;
  if ((perBucket.get(bucketKey) ?? 0) >= relay.bucketSize) throw new RequestError('This bucket has had all the relayed withdrawals it can', 429);

  const call = { address: relay.address, abi: snapRelayAbi, functionName: 'withdrawFor', args: [withdrawal, body.inputProof, body.signature] } as const;
  try {
    await publicClient.simulateContract({ ...call, account });
  } catch (error) {
    throw new RequestError(`The relay would refuse this withdrawal: ${(error as { shortMessage?: string }).shortMessage ?? String(error)}`);
  }
  inFlight.add(recipient);
  recent.push(now);
  perBucket.set(bucketKey, (perBucket.get(bucketKey) ?? 0) + 1);
  try {
    const receipt = await send(call);
    log(`relay withdrawal for ${recipient.slice(0, 8)}… from bucket ${withdrawal.bucket} (${withdrawal.publicPayout ? 'public' : 'confidential'})`);
    return { hash: receipt.transactionHash };
  } finally {
    inFlight.delete(recipient);
  }
}
