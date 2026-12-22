// Cover deposits (docs/ARCHITECTURE.md, section 4.3). A relay bucket can only be withdrawn from once it is full.
// When a bucket has been partly filled for a while, the backend fills it with deposits of an encrypted zero, so
// nobody's funds wait forever. On-chain they look like any other deposit. The backend knows they are its own,
// so from its point of view a bucket's crowd is smaller: the app spreads funds across buckets for that reason.
//
// There is one relay per token (relays.ts). A cover deposit moves an encrypted zero of the relay's own token,
// which needs no balance (a deposit larger than the balance moves zero anyway, and the amount is encrypted), so
// the keeper never mints or wraps test tokens for cover: it only lets each relay move its token (setOperator).
//
// Cover costs gas, so it is limited (coverBook.ts): only buckets holding a deposit from someone else, a cap per
// relay per hour, caps for all relays together per hour and per day, a few fills at once, the longest-waiting
// bucket first, and none while the keeper is low on BNB. Fills run in the background so the other jobs never
// wait for them.
import { createZama, type Address } from '@snap/utils';
import { confidentialAssetAbi, snapRelayAbi } from '@snap/utils/generated/abis';
import { isAddressEqual, parseEther, type Hex, type PublicClient } from 'viem';

import { account, publicClient } from '../config.ts';
import { CoverBudget, coverLimitsFromEnv, planCover, type CoverCandidate, type CoverGrant } from '../coverBook.ts';
import { follow } from '../events.ts';
import type { RelayEntry } from '../relayList.ts';
import { RELAYS, relayChain } from '../relays.ts';
import { keeperBalance, log, reason, send } from '../tx.ts';

const env = (name: string, fallback: number) => Number(process.env[name] || fallback);
/** How long a bucket must sit partly filled before it gets cover. */
const COVER_AFTER_MS = env('COVER_AFTER_MS', 60_000);
/** Deposits from someone other than the backend a bucket must hold before it gets cover: no covering only cover. */
const COVER_MIN_REAL = BigInt(env('COVER_MIN_REAL', 1));
/** No cover while the keeper holds less than this: withdrawals, sweeps and prices need the gas more. */
const COVER_MIN_KEEPER_BNB = parseEther(process.env.COVER_MIN_KEEPER_BNB || '0.2');

const budget = new CoverBudget(coverLimitsFromEnv());
/** A relay's own hourly cap: COVER_MAX_PER_HOUR_<SYMBOL>, else the list's coverPerHour, else the default. */
const capOf = (r: RelayEntry) => {
  const own = process.env[`COVER_MAX_PER_HOUR_${r.symbol.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`];
  const n = own ? Number(own) : NaN;
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : (r.coverPerHour ?? budget.limits.perRelayPerHour);
};

const relays = RELAYS.filter((r) => r.cover).map((r) => ({ entry: r, address: r.address, size: BigInt(r.bucketSize), cap: capOf(r) }));
type Relay = (typeof relays)[number];
const deposits = relays.length ? follow(relays.map((r) => r.address), snapRelayAbi, 'Deposited') : null;
let zama: ReturnType<typeof createZama> | undefined;
const seen = new Map<Address, { count: bigint; since: number }>();
/** Token and relay pairs whose operator approval is known to be in place. */
const operatorSet = new Set<string>();
/** Who made each deposit of a relay's current bucket, by index (from Deposited events). */
const depositors = new Map<Address, Map<bigint, Address>>();
/** Relays with a fill running in the background. */
const busy = new Set<Address>();
/** Messages already logged, so a bucket waiting for real deposits or for a cap logs once. */
const logged = new Set<string>();
const once = (key: string, message: string) => {
  if (logged.has(key)) return;
  logged.add(key);
  if (logged.size > 1_000) logged.delete(logged.values().next().value!);
  log(message);
};

export async function runCover() {
  if (!deposits) return;
  for (const l of await deposits.poll()) {
    const { index, depositor } = (l as unknown as { args: { index: bigint; depositor: Address } }).args;
    const relay = relays.find((r) => isAddressEqual(r.address, l.address))?.address;
    if (!relay) continue;
    const byIndex = depositors.get(relay) ?? new Map<bigint, Address>();
    byIndex.set(index, depositor);
    depositors.set(relay, byIndex);
  }
  const idle = relays.filter((r) => !busy.has(r.address));
  if (idle.length === 0) return;
  // One multicall for every relay's count, rather than one read each per round.
  const counts = await publicClient.multicall({
    contracts: idle.map((r) => ({ address: r.address, abi: snapRelayAbi, functionName: 'depositCount' }) as const),
    allowFailure: true,
  });
  const now = Date.now();
  const candidates: (CoverCandidate & { r: Relay; bucketStart: bigint })[] = [];
  idle.forEach((r, i) => {
    const result = counts[i]!;
    if (result.status !== 'success') {
      once(`count:${r.address}:${Math.floor(now / 600_000)}`, `relay ${r.entry.symbol}: depositCount failed: ${reason(result.error)}`);
      return;
    }
    const count = result.result as bigint;
    const last = seen.get(r.address);
    if (!last || last.count !== count) {
      seen.set(r.address, { count, since: now });
      return;
    }
    const bucketStart = count - (count % r.size);
    const byIndex = depositors.get(r.address);
    for (const k of byIndex?.keys() ?? []) if (k < bucketStart) byIndex!.delete(k);
    const missing = count % r.size === 0n ? 0n : r.size - (count % r.size);
    if (missing === 0n || now - last.since < COVER_AFTER_MS) return;

    // A deposit whose event is older than the lookback isn't known, so it doesn't count as real.
    let real = 0n;
    for (let k = bucketStart; k < count; k++) {
      const who = byIndex?.get(k);
      if (who && !isAddressEqual(who, account.address)) real++;
    }
    if (real < COVER_MIN_REAL) {
      once(`real:${r.address}:${bucketStart}`, `relay ${r.entry.symbol}: the bucket from deposit ${bucketStart} has ${real} known deposits from users (cover needs ${COVER_MIN_REAL})`);
      return;
    }
    candidates.push({ relay: r.address, missing: Number(missing), waitingSince: last.since, cap: r.cap, r, bucketStart });
  });
  if (candidates.length === 0) return;

  if ((await keeperBalance()) < COVER_MIN_KEEPER_BNB) {
    once(`low:${Math.floor(now / 3_600_000)}`, `cover paused: the keeper holds less than ${process.env.COVER_MIN_KEEPER_BNB || '0.2'} tBNB`);
    return;
  }
  const grants = planCover(candidates, budget);
  for (const c of candidates) {
    if (grants.some((g) => g.relay === c.relay)) continue;
    const why = budget.blockedBy(c.relay, c.cap);
    if (why) once(`cap:${c.relay}:${c.bucketStart}:${why}`, `relay ${c.r.entry.symbol}: ${why}; the bucket waits`);
  }
  for (const grant of grants) {
    const r = candidates.find((c) => c.relay === grant.relay)!.r;
    // In the background: encrypting and sending several deposits takes a while, and the other jobs go on.
    busy.add(r.address);
    void fill(r, grant)
      .catch((error: unknown) => log(`relay ${r.entry.symbol}: cover deposits failed: ${reason(error)}`))
      .finally(() => {
        busy.delete(r.address);
        seen.delete(r.address); // start the wait over from the new count
      });
  }
}

async function fill(r: Relay, grant: CoverGrant) {
  let done = 0;
  /** Deposits handed to the queue: one that failed may still have reached the chain, so it counts as used. */
  let attempted = 0;
  try {
    // The relay's own token (checked against the list): it moves the encrypted zero, so it must let the relay.
    const { token } = await relayChain(r.address);
    const pair = `${token}:${r.address}`;
    if (!operatorSet.has(pair)) {
      const ok = await publicClient.readContract({ address: token, abi: confidentialAssetAbi, functionName: 'isOperator', args: [account.address, r.address] });
      if (!ok) await send({ address: token, abi: confidentialAssetAbi, functionName: 'setOperator', args: [r.address, Math.floor(Date.now() / 1000) + 365 * 86_400] }, 'routine');
      operatorSet.add(pair);
    }
    // Encryption is bound to the relay (the contract) and the keeper, whatever the token: one client serves all.
    zama ??= createZama(publicClient as PublicClient, () => []);
    for (; done < grant.n; done++) {
      const lock = BigInt(`0x${Buffer.from(crypto.getRandomValues(new Uint8Array(8))).toString('hex')}`);
      const { handles, inputProof } = await zama.encrypt(r.address, account.address, [0n, lock]);
      attempted++;
      await send({ address: r.address, abi: snapRelayAbi, functionName: 'deposit', args: [handles[0] as Hex, handles[1] as Hex, inputProof] }, 'routine');
    }
  } finally {
    grant.done(attempted); // the rest of the reservation is given back
    if (done > 0) log(`relay ${r.entry.symbol}: ${done} cover deposit${done === 1 ? '' : 's'} sent`);
  }
}
