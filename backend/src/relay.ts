// Submits withdrawals that sub-wallets signed (docs/ARCHITECTURE.md, section 4.2). A sub-wallet has no BNB, so
// it sends its signed withdrawal here and the backend sends `withdrawFor`. The relay binds every deposit to its
// recipient, so the backend can delay a withdrawal but never redirect it. Before sending, the backend checks the
// request locally and simulates it, so a bad request costs no gas. There is one relay per token (relays.ts): a
// withdrawal names its token, and may name the relay too (a retired relay of that token, for older vouchers).
import { snapRelayAbi } from '@snap/utils/generated/abis';
import { getAddress, isAddress, isHex, type Address, type Hex } from 'viem';

import { account, publicClient } from './config.ts';
import { RequestError } from './errors.ts';
import { Gate, giveBackCount, MAX_UINT64, parseUint } from './guards.ts';
import { keeperSubmits, relayFor } from './relays.ts';
import { keepReserve, log, neverSent, queuedTagged, send } from './tx.ts';

export interface SignedWithdrawal {
  token: string;
  /** The relay, when the app names it (optional: the token's current relay otherwise). */
  relay?: Address;
  withdrawal: { recipient: Address; bucket: string; secret: Hex; publicPayout: boolean; maxFee: string; deadline: string };
  inputProof: Hex;
  signature: Hex;
}

/** Recipients with a withdrawal in flight: one at a time each, so a burst from one address can't hog the queue. */
const inFlight = new Set<Address>();
const recent: number[] = [];
const MAX_PER_HOUR = 120;
/** Relayed withdrawals per relay per hour, so one token's relay can't use up the hour for all the others. */
const MAX_PER_RELAY_HOUR = Number(process.env.WITHDRAW_MAX_PER_RELAY_HOUR || 60);
const recentByRelay = new Map<Address, number[]>();
/**
 * Relayed withdrawals per bucket. A withdrawal that matches nothing still costs the backend its gas and pays no
 * fee, and the backend can't tell (the secret is encrypted), so it caps them: a bucket holds `bucketSize`
 * deposits, so more relayed withdrawals than that from one bucket can't all be real.
 */
const perBucket = new Map<string, number>();

export { RequestError };

/** Tag of the transactions users asked for (relayed withdrawals and sweeps), so their backlog can be capped. */
export const USER_TAG = 'user';
/** Most user transactions waiting to be sent: past that, new requests are turned away rather than queued. */
const MAX_USER_QUEUED = 3;

/** Turns a request away while the transaction queue already holds a backlog of user requests. */
export function checkUserBacklog() {
  if (queuedTagged(USER_TAG) > MAX_USER_QUEUED) throw new RequestError('The backend is busy, try again in a minute', 429);
}

/**
 * Sweeps and relayed withdrawals being checked (RPC reads and a simulation) at once. A refused request gives its
 * rate-limit slot back, so this is what bounds the RPC load junk requests can cause.
 */
export const checking = new Gate(4);

/** Removes one timestamp from a sliding-window list (a reservation given back). */
export function unreserve(list: number[], at: number) {
  const i = list.lastIndexOf(at);
  if (i >= 0) list.splice(i, 1);
}

export async function submitWithdrawal(body: SignedWithdrawal): Promise<{ hash: Hex }> {
  // Looked up in a list, not an object: "__proto__" or "constructor" can't count as a relay.
  const relay = relayFor(body?.token, body?.relay);
  if (!relay) throw new RequestError(body?.relay === undefined ? 'No relay for that token' : 'Not a SNAP! relay for that token');
  if (!keeperSubmits(relay)) throw new RequestError('This relay takes withdrawals from another submitter', 503);
  const w = body.withdrawal;
  if (!w || !isAddress(w.recipient) || !isHex(w.secret) || w.secret.length !== 66 || !isHex(body.inputProof) || !isHex(body.signature)) {
    throw new RequestError('Malformed withdrawal');
  }
  const recipient = getAddress(w.recipient);
  const withdrawal = {
    recipient,
    bucket: parseUint(w.bucket, 'bucket'),
    secret: w.secret,
    publicPayout: w.publicPayout === true,
    maxFee: parseUint(w.maxFee, 'fee cap', MAX_UINT64),
    deadline: parseUint(w.deadline, 'deadline'),
  };
  if (withdrawal.deadline < BigInt(Math.floor(Date.now() / 1000)) + 60n) throw new RequestError('Deadline too soon');
  checkUserBacklog();
  await keepReserve('urgent');
  if (inFlight.has(recipient)) throw new RequestError('A withdrawal for this address is already in flight', 429);
  const now = Date.now();
  while (recent.length && now - recent[0]! > 3_600_000) recent.shift();
  if (recent.length >= MAX_PER_HOUR) throw new RequestError('Too many withdrawals, try again later', 429);
  const relayRecent = recentByRelay.get(relay.address) ?? [];
  while (relayRecent.length && now - relayRecent[0]! > 3_600_000) relayRecent.shift();
  recentByRelay.set(relay.address, relayRecent);
  if (relayRecent.length >= MAX_PER_RELAY_HOUR) throw new RequestError(`Too many ${relay.symbol} withdrawals, try again later`, 429);
  const bucketKey = `${relay.address}:${withdrawal.bucket}`;
  if ((perBucket.get(bucketKey) ?? 0) >= relay.bucketSize) throw new RequestError('This bucket has had all the relayed withdrawals it can', 429);
  // Reserve the slots now, before the first await: otherwise requests arriving together all pass the checks
  // above and blow through the limits. They are given back if the request is refused before anything is sent.
  const leave = checking.enter();
  inFlight.add(recipient);
  recent.push(now);
  relayRecent.push(now);
  perBucket.set(bucketKey, (perBucket.get(bucketKey) ?? 0) + 1);

  const call = { address: relay.address, abi: snapRelayAbi, functionName: 'withdrawFor', args: [withdrawal, body.inputProof, body.signature] } as const;
  const giveBack = () => {
    unreserve(recent, now);
    unreserve(relayRecent, now);
    giveBackCount(perBucket, bucketKey);
  };
  try {
    await publicClient.simulateContract({ ...call, account });
  } catch (error) {
    inFlight.delete(recipient);
    giveBack();
    throw new RequestError(`The relay would refuse this withdrawal: ${(error as { shortMessage?: string }).shortMessage ?? 'simulation failed'}`);
  } finally {
    leave();
  }
  try {
    const receipt = await send(call, 'urgent', USER_TAG);
    log(`${relay.symbol} relay withdrawal for ${recipient.slice(0, 8)}… from bucket ${withdrawal.bucket} (${withdrawal.publicPayout ? 'public' : 'confidential'})`);
    return { hash: receipt.transactionHash };
  } catch (error) {
    // Never reached the network (the state moved since the simulation, or the node refused it): it cost
    // nothing, so it doesn't use up the bucket's scarce relayed withdrawals.
    if (neverSent(error)) giveBack();
    throw error;
  } finally {
    inFlight.delete(recipient);
  }
}
