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
//
// How soon a bucket gets cover depends on the relay profile (config.ts relaySettings). Private (mainnet): once per
// round of the main loop, after the bucket has gone a minute without a new deposit. Fast (testnet): the job looks
// for new deposits on its own timer every couple of seconds and fills a bucket as soon as a user's deposit in it
// is seen, its deposits encrypted together; a transfer's bucket is full within seconds rather than minutes.
import { createZama, type Address } from '@snap/utils';
import { confidentialAssetAbi, snapRelayAbi } from '@snap/utils/generated/abis';
import { isAddressEqual, parseEther, type Hex, type PublicClient } from 'viem';

import { account, publicClient, relayProfile, relaySettings, settings } from '../config.ts';
import { CoverBudget, coverLimitsFromEnv, planCover, type CoverCandidate, type CoverGrant } from '../coverBook.ts';
import { follow } from '../events.ts';
import type { RelayEntry } from '../relayList.ts';
import { RELAYS, relayChain } from '../relays.ts';
import { keeperBalance, log, reason, send } from '../tx.ts';

const env = (name: string, fallback: number) => Number(process.env[name] || fallback);
/** How long a bucket must sit partly filled, with no new deposit, before it gets cover (config.ts relaySettings). */
const COVER_AFTER_MS = relaySettings.coverAfterMs;
/** Deposits from someone other than the backend a bucket must hold before it gets cover: no covering only cover. */
const COVER_MIN_REAL = BigInt(env('COVER_MIN_REAL', 1));
/** The job's own timer (0: it runs once per round of the main loop instead). */
const POLL_MS = Number.isFinite(relaySettings.coverPollMs) && relaySettings.coverPollMs > 0 ? Math.max(500, relaySettings.coverPollMs) : 0;
/** No cover while the keeper holds less than this: withdrawals, sweeps and prices need the gas more. */
const COVER_MIN_KEEPER_BNB = parseEther(process.env.COVER_MIN_KEEPER_BNB || '0.2');

const budget = new CoverBudget(coverLimitsFromEnv(relayProfile === 'fast'));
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
/**
 * Relays whose count changed at the last read and whose bucket is partly filled: read again at the next look (not
 * only every TICK_MS), so a bucket gets cover as soon as its count has held still for one look.
 */
const unsettled = new Set<Address>();
/**
 * The least count each relay is known to have reached: a fill's own deposits are mined. A read below it comes from
 * a node that lags behind, and filling on it would overfill the bucket into the next one.
 */
const floor = new Map<Address, bigint>();
/** When the deposit counts were last read. */
let lastRead = 0;
let looping = false;
/** Messages already logged, so a bucket waiting for real deposits or for a cap logs once. */
const logged = new Set<string>();
const once = (key: string, message: string) => {
  if (logged.has(key)) return;
  logged.add(key);
  if (logged.size > 1_000) logged.delete(logged.values().next().value!);
  log(message);
};

/**
 * The main loop's call. With a timer of its own (COVER_POLL_MS, the fast profile), the first call starts it and the
 * rest return at once; otherwise each call is one look.
 */
export async function runCover() {
  if (!deposits) return;
  if (POLL_MS === 0) return look();
  if (looping) return;
  looping = true;
  log(`cover: ${relayProfile} profile, looking every ${POLL_MS} ms, cover ${COVER_AFTER_MS > 0 ? `after ${COVER_AFTER_MS} ms without a new deposit` : 'as soon as a deposit has settled'}`);
  // The encrypt client (a key of several MB, checked on Sepolia) starts now, not during the first fill: cold, the
  // first proof took 14 s against 3 s warm. One throwaway proof starts it (prewarm() alone waits up to 90 s).
  const z = (zama ??= createZama(publicClient as PublicClient, () => []));
  void z.encrypt(relays[0]!.address, account.address, [0n]).catch(() => z.prewarm());
  const tick = async () => {
    try {
      await look();
    } catch (error) {
      // Every couple of seconds: the same failure is logged once a minute, not on every look.
      const why = reason(error);
      once(`look:${why}:${Math.floor(Date.now() / 60_000)}`, `cover failed: ${why}`);
    }
    // Unref'd: on shutdown the main loop's end is what lets the process exit.
    setTimeout(() => void tick(), POLL_MS).unref();
  };
  void tick();
}

/** One look: new deposits, then (when something may have changed) every idle relay's count, then fills. */
async function look() {
  if (!deposits) return;
  /** Relays with a new deposit in this look. */
  const fresh = new Set<Address>();
  for (const l of await deposits.poll()) {
    const { index, depositor } = (l as unknown as { args: { index: bigint; depositor: Address } }).args;
    const relay = relays.find((r) => isAddressEqual(r.address, l.address))?.address;
    if (!relay) continue;
    const byIndex = depositors.get(relay) ?? new Map<bigint, Address>();
    byIndex.set(index, depositor);
    depositors.set(relay, byIndex);
    fresh.add(relay);
  }
  // The counts are read when a deposit was seen, when a count has yet to settle, and at least every TICK_MS (a
  // bucket can be waiting on its quiet time or a cap, and a deposit older than the logs looked at is caught here).
  if (fresh.size === 0 && unsettled.size === 0 && Date.now() - lastRead < settings.tickMs) return;
  lastRead = Date.now();
  const idle = relays.filter((r) => !busy.has(r.address));
  if (idle.length === 0) return;
  // One multicall for every relay's count, rather than one read each per round.
  const counts = await publicClient.multicall({
    contracts: idle.map((r) => ({ address: r.address, abi: snapRelayAbi, functionName: 'depositCount' }) as const),
    allowFailure: true,
  });
  const now = Date.now();
  const candidates: (CoverCandidate & { r: Relay; bucketStart: bigint; count: bigint })[] = [];
  idle.forEach((r, i) => {
    const result = counts[i]!;
    if (result.status !== 'success') {
      once(`count:${r.address}:${Math.floor(now / 600_000)}`, `relay ${r.entry.symbol}: depositCount failed: ${reason(result.error)}`);
      return;
    }
    const count = result.result as bigint;
    // A node behind the deposits this job already saw mined: wait for one that has them.
    if (count < (floor.get(r.address) ?? 0n)) {
      unsettled.add(r.address);
      return;
    }
    const last = seen.get(r.address);
    if (!last || last.count !== count) {
      seen.set(r.address, { count, since: now });
      if (count % r.size === 0n) unsettled.delete(r.address);
      else unsettled.add(r.address);
      return;
    }
    unsettled.delete(r.address);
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
    candidates.push({ relay: r.address, missing: Number(missing), waitingSince: last.since, cap: r.cap, r, bucketStart, count });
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
    const { r, count } = candidates.find((c) => c.relay === grant.relay)!;
    // In the background: encrypting and sending several deposits takes a while, and the other jobs go on.
    busy.add(r.address);
    unsettled.delete(r.address);
    const started = Date.now();
    void fill(r, grant)
      .then((sent) => {
        // Counts only grow: the deposits this fill saw mined are a floor for the next read.
        if (sent > 0) floor.set(r.address, count + BigInt(sent));
        if (sent > 0) log(`relay ${r.entry.symbol}: ${sent} cover deposit${sent === 1 ? '' : 's'} sent in ${((Date.now() - started) / 1000).toFixed(1)} s`);
      })
      .catch((error: unknown) => log(`relay ${r.entry.symbol}: cover deposits failed: ${reason(error)}`))
      .finally(() => {
        busy.delete(r.address);
        seen.delete(r.address); // start the wait over from the new count
      });
  }
}

/** Runs `jobs` at most `n` at a time, in order; each promise settles with its own job. */
function limited<T>(n: number, jobs: (() => Promise<T>)[]): Promise<T>[] {
  let active = 0;
  const queue: (() => void)[] = [];
  return jobs.map(
    (job) =>
      new Promise<T>((resolve, reject) => {
        const run = () => {
          active++;
          job()
            .then(resolve, reject)
            .finally(() => {
              active--;
              queue.shift()?.();
            });
        };
        if (active < n) run();
        else queue.push(run);
      }),
  );
}

/** Sends the grant's cover deposits; resolves with how many were mined. */
async function fill(r: Relay, grant: CoverGrant): Promise<number> {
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
    const z = (zama ??= createZama(publicClient as PublicClient, () => []));
    // Each deposit needs its own input proof from Zama's relayer, seconds each: they are asked for together
    // (COVER_ENCRYPT_PARALLEL at a time) and the deposits go out in order as their proofs arrive.
    const proofs = limited(
      relaySettings.coverEncryptParallel,
      Array.from({ length: grant.n }, () => () => {
        const lock = BigInt(`0x${Buffer.from(crypto.getRandomValues(new Uint8Array(8))).toString('hex')}`);
        return z.encrypt(r.address, account.address, [0n, lock]);
      }),
    );
    // A failure is met where its deposit's turn comes; the ones after it are dropped, never left unhandled.
    for (const p of proofs) p.catch(() => {});
    for (; done < grant.n; done++) {
      const { handles, inputProof } = await proofs[done]!;
      attempted++;
      await send({ address: r.address, abi: snapRelayAbi, functionName: 'deposit', args: [handles[0] as Hex, handles[1] as Hex, inputProof] }, 'routine');
    }
  } finally {
    grant.done(attempted); // the rest of the reservation is given back
    if (done > 0 && done < grant.n) log(`relay ${r.entry.symbol}: ${done} of ${grant.n} cover deposits sent`);
  }
  return done;
}
