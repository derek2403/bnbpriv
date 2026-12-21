// Runs the keeper's side of secret sub-wallet rules (docs/ARCHITECTURE.md, section 5). For every active rule:
// when its market has a new, fresh price round and the least gap between checks has passed, ask SnapRules for a
// check (it computes an encrypted one-bit "fire" and makes only that bit public); publicly decrypt the bit; if it
// fired, submit the KMS-signed answer, which ends the rule and runs the sub-wallet's registered action once. A
// "not fired" answer is not submitted: the contract doesn't need it (the next check replaces it), so it would
// only cost gas. The keeper never learns a threshold or a direction, only each check's one bit.
import { priceFeedAbi, snapRulesAbi, snapSubAccountAbi } from '@snap/utils/generated/abis';
import { concat, getAddress, isAddressEqual, zeroAddress, type Address, type Hex } from 'viem';

import { account, fhevm, publicClient, snapDeployment } from '../config.ts';
import { log, reason, send } from '../tx.ts';

/** Most rules the keeper checks: each check costs it gas, and anyone can create a rule. */
const MAX_RULES = Number(process.env.MAX_RULES || 200);
/** After a failed finalize (an action that reverts, say), wait this long before trying the rule again. */
const RETRY_MS = 60_000;
/** Slack for the node's clock being a little behind ours. */
const CLOCK_SLACK = 3n;

interface Watched {
  ruleId: bigint;
  subAccount: Address;
  marketId: bigint;
  /** The latest check whose answer was "not fired": no need to decrypt it again. */
  quiet: bigint;
  retryAt: number;
}

const rulesAddress = snapDeployment?.rules ? getAddress(snapDeployment.rules) : undefined;
const delegate = snapDeployment?.subAccount ? getAddress(snapDeployment.subAccount) : undefined;
const watched = new Map<bigint, Watched>();
/** Rules already looked at (served or skipped), so new ones are read once. */
let seen = 0n;
let limits: { maxPriceAge: bigint; minCheckGap: bigint; feed: Address } | undefined;
let notKeeper = false;
const busy = new Set<bigint>();

export async function runRules() {
  if (!rulesAddress || !delegate || notKeeper) return;
  const rules = { address: rulesAddress, abi: snapRulesAbi } as const;
  if (!limits) {
    const [maxPriceAge, minCheckGap, feed, keeper] = await Promise.all([
      publicClient.readContract({ ...rules, functionName: 'maxPriceAge' }),
      publicClient.readContract({ ...rules, functionName: 'minCheckGap' }),
      publicClient.readContract({ ...rules, functionName: 'feed' }),
      publicClient.readContract({ ...rules, functionName: 'keeper' }),
    ]);
    if (!isAddressEqual(keeper, account.address)) {
      notKeeper = true;
      log(`rules: this backend is not the SnapRules keeper (${keeper}); rule checks are off`);
      return;
    }
    limits = { maxPriceAge, minCheckGap, feed: getAddress(feed) };
  }

  // New rules, read straight from the contract (no event lookback, so a restart never misses an old rule).
  const count = await publicClient.readContract({ ...rules, functionName: 'ruleCount' });
  for (; seen < count; seen++) {
    const ruleId = seen + 1n;
    const r = await publicClient.readContract({ ...rules, functionName: 'rule', args: [ruleId] });
    if (!r.active) continue;
    if (watched.size >= MAX_RULES) {
      log(`rules: already watching ${MAX_RULES}; rule ${ruleId} is not checked`);
      continue;
    }
    // Serve only sub-wallets running our code with an action registered: a rule that can't do anything when
    // it fires would only cost the keeper gas.
    if (!(await servable(ruleId, getAddress(r.subAccount)))) {
      log(`rules: rule ${ruleId} skipped (its sub-wallet is not delegated to SnapSubAccount or has no action)`);
      continue;
    }
    watched.set(ruleId, { ruleId, subAccount: getAddress(r.subAccount), marketId: r.marketId, quiet: 0n, retryAt: 0 });
    log(`rules: watching rule ${ruleId} on market ${r.marketId}`);
  }

  for (const w of watched.values()) {
    if (busy.has(w.ruleId) || Date.now() < w.retryAt) continue;
    busy.add(w.ruleId);
    void advance(w, limits)
      .catch((error: unknown) => {
        w.retryAt = Date.now() + RETRY_MS;
        log(`rule ${w.ruleId}: ${reason(error)}`);
      })
      .finally(() => busy.delete(w.ruleId));
  }
}

async function servable(ruleId: bigint, subAccount: Address) {
  const code = (await publicClient.getCode({ address: subAccount })) ?? '0x';
  if (code.toLowerCase() !== concat(['0xef0100', delegate!]).toLowerCase()) return false;
  const action = await publicClient.readContract({ address: subAccount, abi: snapSubAccountAbi, functionName: 'ruleAction', args: [ruleId] });
  return action.target !== zeroAddress;
}

async function advance(w: Watched, l: { maxPriceAge: bigint; minCheckGap: bigint; feed: Address }) {
  const rules = { address: rulesAddress!, abi: snapRulesAbi } as const;
  const r = await publicClient.readContract({ ...rules, functionName: 'rule', args: [w.ruleId] });
  if (!r.active) {
    watched.delete(w.ruleId);
    log(`rules: rule ${w.ruleId} ended`);
    return;
  }

  const now = BigInt(Math.floor(Date.now() / 1000));
  // An answer is accepted only while its round is at most maxPriceAge old. Past that, finalize reverts
  // (AnswerExpired) every time, so an expired check is treated as done and a new one is asked for below;
  // otherwise a fired answer whose action kept failing would block the rule for good.
  if (r.checkId !== 0n && w.quiet !== r.checkId) {
    const checked = await publicClient.readContract({ address: l.feed, abi: priceFeedAbi, functionName: 'getRound', args: [r.marketId, r.checkRound] });
    if (now > checked.timestamp + l.maxPriceAge) w.quiet = r.checkId;
  }

  // An open check: read its one public bit. If it fired, submit it before anything can replace the check.
  if (r.checkId !== 0n && w.quiet !== r.checkId) {
    // Right after a check the decryption service may not know the handle yet: try again next tick.
    const answer = await fhevm.decryptPublicValuesWithSignatures({ encryptedValues: [r.fire as Hex] }).catch(() => undefined);
    if (!answer) return;
    const v = answer.clearValues[0]!.value as unknown;
    const fired = v === true || v === 1n || v === 1;
    if (!fired) {
      w.quiet = r.checkId;
    } else {
      await send({ ...rules, functionName: 'finalize', args: [w.ruleId, r.checkId, true, answer.checkSignaturesArgs.decryptionProof as Hex] });
      watched.delete(w.ruleId);
      log(`rules: rule ${w.ruleId} fired at round ${r.checkRound}; its action ran`);
      return;
    }
  }

  // A new check: only on a new, fresh round, and once the least gap between checks has passed.
  const [round, p] = await publicClient.readContract({ address: l.feed, abi: priceFeedAbi, functionName: 'latest', args: [r.marketId] });
  if (round === r.checkRound) return;
  if (now > p.timestamp + l.maxPriceAge) return; // stale: the price job will post a new round
  if (r.checkedAt !== 0n && now < r.checkedAt + l.minCheckGap + CLOCK_SLACK) return;
  // The answer is read on the next tick.
  await send({ ...rules, functionName: 'requestCheck', args: [w.ruleId] }, 'routine');
}
