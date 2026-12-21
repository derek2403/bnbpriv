// The perps keeper (docs/ARCHITECTURE.md, section 6.2), carried over from the Blindspot exchange keeper. Every
// tick it looks at each active order or position of SnapPerps, reading everything it needs from the chain (so a
// restart loses nothing), and takes at most one step for each:
//   - its latest check is still open: publicly decrypt the one-bit answer; a yes is finalized at once (fills the
//     order, or closes the position at the checked price); a no changes nothing, so no transaction is sent;
//   - a trader-requested close whose price round is posted: executeClose, with the proof that an open check
//     said no when there is one;
//   - otherwise, a new price round: request a fill check (orders) or a close check (stop-loss, take-profit,
//     liquidation) for positions.
// The keeper learns only these single bits, which are public by design. It never requests a check while the
// latest one may still say yes (only the latest check counts, so a new one would throw that yes away).
import { priceFeedAbi, snapPerpsAbi } from '@snap/utils/generated/abis';
import { getAddress, type Address, type Hex } from 'viem';

import { contracts, fhevm, publicClient, snapDeployment } from '../config.ts';
import { log, queuedTagged, reason, send } from '../tx.ts';

const Status = { None: 0, Resting: 1, Open: 2, Closing: 3, Closed: 4, Cancelled: 5 } as const;

/** Answers expire on-chain after this long (SnapPerps.MAX_CHECK_AGE). */
const MAX_CHECK_AGE = 180n;
/** The contract refuses prices older than 300 s (MAX_PRICE_AGE); leave a margin for the block to land. */
const MAX_PRICE_AGE = 280n;
const env = (name: string, fallback: number) => Number(process.env[name] || fallback);
/** Least time between two checks of one position, even when prices move faster (one check per round anyway). */
const CHECK_SPACING = BigInt(Math.round(env('PERPS_CHECK_SPACING_MS', 20_000) / 1000));
/** Check requests of ours allowed in the queue before new checks wait for the next tick. */
const MAX_QUEUED = env('PERPS_MAX_QUEUED', 6);
/** Tag of our check requests in the transaction queue: the budget counts only these, not others' routine work. */
const CHECK_TAG = 'perps-check';
const PAGE = 200n;

const perps = snapDeployment?.perps ? ({ address: getAddress(snapDeployment.perps), abi: snapPerpsAbi } as const) : null;
const feed = { address: contracts.priceFeed, abi: priceFeedAbi } as const;

interface PositionView {
  trader: Address;
  marketId: number;
  status: number;
  submitRound: bigint;
  closeRound: bigint;
  lastCheckId: bigint;
}
type CheckView = readonly [positionId: bigint, kind: number, round: bigint, requestedAt: bigint, finalized: boolean, answer: Hex];

/** Decrypted answers by check id, so each is decrypted once (the proof is also what executeClose needs). */
const answers = new Map<bigint, { yes: boolean; proof: Hex }>();
/** Positions with a step in flight. */
const busy = new Set<bigint>();
/**
 * Positions left alone for a moment after our own transaction landed. The RPC is load-balanced, so the next tick
 * may read from a node a block behind: it would see the old check and request another, throwing away the answer
 * of the one that just landed (only the latest check counts), or resend a finalize or close that is already done.
 */
const HOLD_MS = env('PERPS_HOLD_MS', 8_000);
const holdUntil = new Map<bigint, number>();
const hold = (id: bigint) => holdUntil.set(id, Date.now() + HOLD_MS);

export async function runPerps() {
  if (!perps) return;
  const count = await publicClient.readContract({ ...perps, functionName: 'activePositionCount' });
  if (count === 0n) return;
  const ids: bigint[] = [];
  for (let offset = 0n; offset < count; offset += PAGE) {
    ids.push(...(await publicClient.readContract({ ...perps, functionName: 'activePositions', args: [offset, PAGE] })));
  }
  const nowMs = Date.now();
  for (const [id, until] of holdUntil) if (until <= nowMs) holdUntil.delete(id);
  const free = ids.filter((id) => !busy.has(id) && !holdUntil.has(id));
  if (free.length === 0) return;

  const positions = (await publicClient.multicall({
    contracts: free.map((id) => ({ ...perps, functionName: 'getPosition', args: [id] }) as const),
    allowFailure: false,
  })) as unknown as PositionView[];
  const checks = (await publicClient.multicall({
    contracts: positions.map((p) => ({ ...perps, functionName: 'checks', args: [p.lastCheckId] }) as const),
    allowFailure: false,
  })) as unknown as CheckView[];
  const marketIds = [...new Set(positions.map((p) => p.marketId))];
  const latest = new Map<number, { round: bigint; at: bigint }>();
  await Promise.all(
    marketIds.map(async (m) => {
      // A market whose price can't be read skips this tick; the others go ahead.
      const read = await publicClient.readContract({ ...feed, functionName: 'latest', args: [BigInt(m)] }).catch((error: unknown) => {
        log(`perps: no price for market ${m}: ${reason(error)}`);
        return null;
      });
      if (read) latest.set(m, { round: read[0], at: read[1].timestamp });
    }),
  );
  // Chain time, not the server clock: expiry and staleness are judged by block timestamps on-chain.
  const now = (await publicClient.getBlock({ blockTag: 'latest' })).timestamp;

  // New checks are routine and capped; answers and settlements always go ahead.
  const candidates: { id: bigint; since: bigint }[] = [];
  free.forEach((id, i) => {
    const p = positions[i]!;
    const c = checks[i]!;
    const open = p.lastCheckId !== 0n && !c[4] && now <= c[3] + MAX_CHECK_AGE;
    const price = latest.get(p.marketId);

    if (open) {
      const known = answers.get(p.lastCheckId);
      if (known?.yes) return launch(id, () => finalize(id, p, known.proof));
      if (!known) return launch(id, () => decide(id, p, c));
      // A known no: fall through, the position may need a close or a new check.
    }
    if (!price) return;
    if (p.status === Status.Closing) {
      if (price.round >= p.closeRound) launch(id, () => executeClose(id, open ? answers.get(p.lastCheckId)!.proof : '0x'));
      return;
    }
    if (p.status !== Status.Resting && p.status !== Status.Open) return;
    if (now > price.at + MAX_PRICE_AGE) return; // requestCheck would refuse a stale price
    if (p.status === Status.Resting && price.round <= p.submitRound) return; // an order fills only at a later price
    if (p.lastCheckId !== 0n && (price.round <= c[2] || now < c[3] + CHECK_SPACING)) return; // once per round, spaced
    candidates.push({ id, since: p.lastCheckId === 0n ? 0n : c[3] });
  });

  // Fill the free room, oldest-checked first, so a long list of positions takes turns.
  let room = MAX_QUEUED - queuedTagged(CHECK_TAG);
  candidates.sort((a, b) => (a.since < b.since ? -1 : a.since > b.since ? 1 : 0));
  for (const { id } of candidates) {
    if (room-- <= 0) break;
    launch(id, () => requestCheck(id));
  }
}

function launch(id: bigint, step: () => Promise<void>) {
  busy.add(id);
  void step()
    .catch((error: unknown) => log(`perps #${id}: ${reason(error)}`))
    .finally(() => busy.delete(id));
}

async function requestCheck(id: bigint) {
  // The answer is decrypted on a later tick, once the coprocessor has computed it.
  await send({ ...perps!, functionName: 'requestCheck', args: [id] }, 'routine', CHECK_TAG);
  hold(id);
}

/** Decrypts the answer of an open check and finalizes a yes. A no is only remembered. */
async function decide(id: bigint, p: PositionView, c: CheckView) {
  const checkId = p.lastCheckId;
  let result: { clearValues: readonly { value: unknown }[]; checkSignaturesArgs: { decryptionProof: unknown } };
  try {
    result = await fhevm.decryptPublicValuesWithSignatures({ encryptedValues: [c[5]] });
  } catch {
    return; // not computed yet: the next tick tries again, until the check expires
  }
  const value = result.clearValues[0]!.value;
  const known = { yes: value === true || value === 1n || value === 1, proof: result.checkSignaturesArgs.decryptionProof as Hex };
  answers.set(checkId, known);
  while (answers.size > 1_000) answers.delete(answers.keys().next().value!);
  if (known.yes) await finalize(id, p, known.proof);
}

/** Submits a yes: the order fills, or the position closes, at the price the check used. */
async function finalize(id: bigint, p: PositionView, proof: Hex) {
  try {
    await send({ ...perps!, functionName: 'finalizeCheck', args: [p.lastCheckId, true, proof] }, 'urgent');
    hold(id);
  } finally {
    // Finalized, superseded or expired: either way this answer can't be used again.
    answers.delete(p.lastCheckId);
  }
  log(`perps #${id}: ${p.status === Status.Resting ? 'order filled' : 'closed by its check'} (check ${p.lastCheckId})`);
}

async function executeClose(id: bigint, answerProof: Hex) {
  await send({ ...perps!, functionName: 'executeClose', args: [id, answerProof] }, 'urgent');
  hold(id);
  log(`perps #${id}: requested close settled`);
}
