// Cover deposits (docs/ARCHITECTURE.md, section 4.3). A relay bucket can only be withdrawn from once it is full.
// When a bucket has been partly filled for a while, the backend fills it with deposits of an encrypted zero, so
// nobody's funds wait forever. On-chain they look like any other deposit. The backend knows they are its own,
// so from its point of view a bucket's crowd is smaller: the app spreads funds across buckets for that reason.
// Cover costs gas, so it is limited: only buckets holding a deposit from someone else, at most COVER_MAX_PER_HOUR
// deposits per relay per hour, sent in the background so the other jobs never wait for them.
import { createZama, type Address } from '@snap/utils';
import { confidentialAssetAbi, snapRelayAbi } from '@snap/utils/generated/abis';
import { getAddress, isAddressEqual, type Hex, type PublicClient } from 'viem';

import { account, publicClient, snapDeployment } from '../config.ts';
import { follow } from '../events.ts';
import { log, reason, send } from '../tx.ts';

const env = (name: string, fallback: number) => Number(process.env[name] || fallback);
/** How long a bucket must sit partly filled before it gets cover. */
const COVER_AFTER_MS = env('COVER_AFTER_MS', 60_000);
/**
 * Most cover deposits per relay per hour. Each costs the backend gas, and anyone can start a bucket with one
 * deposit: the cap bounds what that can cost. A bucket bigger than the cap is filled over more than an hour.
 */
const COVER_MAX_PER_HOUR = env('COVER_MAX_PER_HOUR', 24);
/** Deposits from someone other than the backend a bucket must hold before it gets cover: no covering only cover. */
const COVER_MIN_REAL = BigInt(env('COVER_MIN_REAL', 1));

const relays = Object.entries(snapDeployment?.relay ?? {}).map(([asset, r]) => ({ asset, address: getAddress(r.address), size: BigInt(r.bucketSize) }));
const deposits = relays.length ? follow(relays.map((r) => r.address), snapRelayAbi, 'Deposited') : null;
let zama: ReturnType<typeof createZama> | undefined;
const seen = new Map<Address, { count: bigint; since: number }>();
const operatorSet = new Set<Address>();
/** Who made each deposit of a relay's current bucket, by index (from Deposited events). */
const depositors = new Map<Address, Map<bigint, Address>>();
/** Relays with a fill running in the background. */
const busy = new Set<Address>();
/** When each cover deposit of a relay was sent, for the hourly cap. */
const sentAt = new Map<Address, number[]>();
/** Messages already logged, so a bucket waiting for real deposits or for the hourly cap logs once. */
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
    const relay = getAddress(l.address);
    const byIndex = depositors.get(relay) ?? new Map<bigint, Address>();
    byIndex.set(index, getAddress(depositor));
    depositors.set(relay, byIndex);
  }
  const now = Date.now();
  for (const r of relays) {
    if (busy.has(r.address)) continue;
    const count = await publicClient.readContract({ address: r.address, abi: snapRelayAbi, functionName: 'depositCount' });
    const last = seen.get(r.address);
    if (!last || last.count !== count) {
      seen.set(r.address, { count, since: now });
      continue;
    }
    const bucketStart = count - (count % r.size);
    const byIndex = depositors.get(r.address);
    for (const i of byIndex?.keys() ?? []) if (i < bucketStart) byIndex!.delete(i);
    const missing = count % r.size === 0n ? 0n : r.size - (count % r.size);
    if (missing === 0n || now - last.since < COVER_AFTER_MS) continue;

    // A deposit whose event is older than the lookback isn't known, so it doesn't count as real.
    let real = 0n;
    for (let i = bucketStart; i < count; i++) {
      const who = byIndex?.get(i);
      if (who && !isAddressEqual(who, account.address)) real++;
    }
    if (real < COVER_MIN_REAL) {
      once(`real:${r.address}:${bucketStart}`, `relay ${r.asset}: the bucket from deposit ${bucketStart} has ${real} known deposits from users (cover needs ${COVER_MIN_REAL})`);
      continue;
    }
    const recent = (sentAt.get(r.address) ?? []).filter((t) => now - t < 3_600_000);
    sentAt.set(r.address, recent);
    const room = BigInt(Math.max(0, COVER_MAX_PER_HOUR - recent.length));
    if (room === 0n) {
      once(`cap:${r.address}:${bucketStart}:${recent[0]}`, `relay ${r.asset}: ${COVER_MAX_PER_HOUR} cover deposits in the last hour; the bucket waits`);
      continue;
    }
    // In the background: encrypting and sending several deposits takes a while, and the other jobs go on.
    busy.add(r.address);
    void fill(r, missing < room ? missing : room)
      .catch((error: unknown) => log(`relay ${r.asset}: cover deposits failed: ${reason(error)}`))
      .finally(() => {
        busy.delete(r.address);
        seen.delete(r.address); // start the wait over from the new count
      });
  }
}

async function fill(r: { asset: string; address: Address }, n: bigint) {
  const token = (await publicClient.readContract({ address: r.address, abi: snapRelayAbi, functionName: 'token' })) as Address;
  if (!operatorSet.has(token)) {
    const ok = await publicClient.readContract({ address: token, abi: confidentialAssetAbi, functionName: 'isOperator', args: [account.address, r.address] });
    if (!ok) await send({ address: token, abi: confidentialAssetAbi, functionName: 'setOperator', args: [r.address, Math.floor(Date.now() / 1000) + 365 * 86_400] }, 'routine');
    operatorSet.add(token);
  }
  zama ??= createZama(publicClient as PublicClient, () => [token]);
  let done = 0n;
  try {
    for (; done < n; done++) {
      const lock = BigInt(`0x${Buffer.from(crypto.getRandomValues(new Uint8Array(8))).toString('hex')}`);
      const { handles, inputProof } = await zama.encrypt(r.address, account.address, [0n, lock]);
      // Counted as soon as it is queued, so the hourly cap holds even while it waits.
      sentAt.get(r.address)!.push(Date.now());
      await send({ address: r.address, abi: snapRelayAbi, functionName: 'deposit', args: [handles[0] as Hex, handles[1] as Hex, inputProof] }, 'routine');
    }
  } finally {
    if (done > 0n) log(`relay ${r.asset}: ${done} cover deposit${done === 1n ? '' : 's'} sent`);
  }
}
