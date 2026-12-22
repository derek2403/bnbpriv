// Runs the keeper's side of secret sub-wallet rules (docs/ARCHITECTURE.md, section 5). For every active rule:
// when its market has a new, fresh price round and the least gap between checks has passed, ask SnapRules for a
// check (it computes an encrypted one-bit "fire" and makes only that bit public); publicly decrypt the bit; if it
// fired, submit the KMS-signed answer, which ends the rule and runs the sub-wallet's registered action once. A
// "not fired" answer is not submitted: the contract doesn't need it (the next check replaces it), so it would
// only cost gas. The keeper never learns a threshold or a direction, only each check's one bit.
import { priceFeedAbi, snapRulesAbi, snapSubAccountAbi } from '@snap/utils/generated/abis';
import { getAddress, isAddressEqual, zeroAddress, type Address, type Hex } from 'viem';

import { account, fhevm, publicClient, snapDeployment } from '../config.ts';
import { delegationOf, runsSnapSubAccount } from '../delegation.ts';
import { log, queuedTagged, reason, Reverted, send } from '../tx.ts';

/** Most rules the keeper checks: each check costs it gas, and anyone can create a rule. */
const MAX_RULES = Number(process.env.MAX_RULES || 200);
/** Most rules watched per sub-wallet and per market, so one creator can't take every slot. */
const MAX_PER_SUB_ACCOUNT = Number(process.env.RULES_PER_SUB_ACCOUNT || 2);
const MAX_PER_MARKET = Number(process.env.RULES_PER_MARKET || 50);
/** Rule transactions allowed in the queue before new checks wait for the next tick. */
const MAX_QUEUED = Number(process.env.RULES_MAX_QUEUED || 4);
const TAG = 'rules';
/**
 * Gas limit of a finalize. A fired rule runs the sub-wallet's action, which is whatever its owner registered:
 * the limit (simulated under too) keeps a hostile action from making the keeper burn a whole block of gas.
 * Sized from the contract tests: finalize itself ~0.3M, and the documented action (close on a public protocol,
 * then wrap ~0.7M and deposit into the relay ~1.2M) needs ~2.3M, so 1.5M would refuse every real rule.
 */
const FINALIZE_GAS = BigInt(process.env.RULES_FINALIZE_GAS || 3_000_000);
/** Failed finalize simulations before a rule is dropped: its action keeps reverting, or needs too much gas. */
const MAX_FAILURES = 3;
/** After a failed finalize (an action that reverts, say), wait this long before trying the rule again. */
const RETRY_MS = 60_000;
/** Rules turned away only because a cap was full, looked at again once there is room. */
const MAX_DEFERRED = 1_000;
/** Rules read per tick, so a long list (thousands created at once) can't hold up the main loop. */
const SCAN_PER_TICK = 100;
/** Slack for the node's clock being a little behind ours. */
const CLOCK_SLACK = 3n;

interface Watched {
  ruleId: bigint;
  subAccount: Address;
  marketId: bigint;
  /** The latest check whose answer was "not fired": no need to decrypt it again. */
  quiet: bigint;
  retryAt: number;
  /** Finalizes refused in simulation so far. */
  failures: number;
}

const rulesAddress = snapDeployment?.rules ? getAddress(snapDeployment.rules) : undefined;
const delegate = snapDeployment?.subAccount ? getAddress(snapDeployment.subAccount) : undefined;
const watched = new Map<bigint, Watched>();
/** The highest rule id looked at (served, skipped or deferred), so new ones are read once. */
let seen = 0n;
let limits: { maxPriceAge: bigint; minCheckGap: bigint; feed: Address } | undefined;
let notKeeper = false;
const busy = new Set<bigint>();
const deferred = new Map<bigint, { subAccount: Address; marketId: bigint }>();

/** Why a rule can't be watched right now (a cap is full), or undefined if it can. */
function full(subAccount: Address, marketId: bigint) {
  let sameSub = 0;
  let sameMarket = 0;
  for (const w of watched.values()) {
    if (isAddressEqual(w.subAccount, subAccount)) sameSub++;
    if (w.marketId === marketId) sameMarket++;
  }
  if (watched.size >= MAX_RULES) return `already watching ${MAX_RULES} rules`;
  if (sameSub >= MAX_PER_SUB_ACCOUNT) return `its sub-wallet already has ${MAX_PER_SUB_ACCOUNT} rules watched`;
  if (sameMarket >= MAX_PER_MARKET) return `market ${marketId} already has ${MAX_PER_MARKET} rules watched`;
  return undefined;
}

/** Stops watching a rule for good. */
function drop(w: Watched, why: string) {
  watched.delete(w.ruleId);
  log(`rules: rule ${w.ruleId} dropped (${why})`);
}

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
  // Rules turned away by a full cap go first, once there is room for them.
  const count = await publicClient.readContract({ ...rules, functionName: 'ruleCount' });
  const candidates: { ruleId: bigint; subAccount?: Address; marketId?: bigint }[] = [];
  for (const [ruleId, d] of deferred) if (!full(d.subAccount, d.marketId)) candidates.push({ ruleId, ...d });
  for (let id = seen + 1n; id <= count && candidates.length < SCAN_PER_TICK; id++) candidates.push({ ruleId: id });
  for (const c of candidates.slice(0, SCAN_PER_TICK)) {
    // Progress is kept per rule: if a read fails, the next tick resumes from it.
    const r = await publicClient.readContract({ ...rules, functionName: 'rule', args: [c.ruleId] });
    deferred.delete(c.ruleId);
    if (c.ruleId > seen) seen = c.ruleId;
    if (!r.active) continue;
    const subAccount = getAddress(r.subAccount);
    const why = full(subAccount, r.marketId);
    if (why) {
      if (deferred.size < MAX_DEFERRED) deferred.set(c.ruleId, { subAccount, marketId: r.marketId });
      if (c.subAccount === undefined) log(`rules: rule ${c.ruleId} not checked for now (${why})`);
      continue;
    }
    // Serve only sub-wallets running our code with an action registered: a rule that can't do anything when
    // it fires would only cost the keeper gas.
    if (!(await servable(c.ruleId, subAccount))) {
      log(`rules: rule ${c.ruleId} skipped (its sub-wallet is not delegated to SnapSubAccount or has no action)`);
      continue;
    }
    watched.set(c.ruleId, { ruleId: c.ruleId, subAccount, marketId: r.marketId, quiet: 0n, retryAt: 0, failures: 0 });
    log(`rules: watching rule ${c.ruleId} on market ${r.marketId}`);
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
  // The current SnapSubAccount or an earlier one: both keep rule actions in the same storage and run them the same way.
  if (!runsSnapSubAccount(await delegationOf(subAccount))) return false;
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
      try {
        await send({ ...rules, functionName: 'finalize', args: [w.ruleId, r.checkId, true, answer.checkSignaturesArgs.decryptionProof as Hex], gas: FINALIZE_GAS }, 'urgent', TAG);
      } catch (error) {
        // A revert on-chain cost gas: never again. A refused simulation costs nothing, but one that keeps
        // failing means the action reverts or needs more than the limit.
        if (error instanceof Reverted) drop(w, `its finalize reverted on-chain: ${error.hash}`);
        else if (++w.failures >= MAX_FAILURES) drop(w, `its finalize failed ${MAX_FAILURES} times: ${reason(error)}`);
        throw error;
      }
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
  // A budget of queued rule transactions, so a long list of rules can't crowd out other routine work.
  if (queuedTagged(TAG) >= MAX_QUEUED) return;
  // The answer is read on the next tick.
  await send({ ...rules, functionName: 'requestCheck', args: [w.ruleId] }, 'routine', TAG);
}
