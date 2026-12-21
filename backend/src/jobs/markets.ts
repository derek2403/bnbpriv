// Runs the private prediction markets (SnapMarkets, docs/ARCHITECTURE.md 6.3) after they close:
// - resolves the markets the keeper is the resolver of, from the PriceFeed, by the table in ../marketRules.ts
//   (a market not in the table is left for a human, and logged once);
// - settles every resolved market: publicly decrypts the per-outcome totals (public by design once resolved)
//   and posts them with the decryption proof;
// - claims for every staker of a settled or cancelled market, so whether an address claims shows nothing about
//   how it did. The funds always go to the staker; anyone may call claimFor.
// Fees (`withdrawFees`) are the owner's (the deployer), not the keeper's, so they are left alone here.
// Stakers come from Staked events, scanned from the markets' deploy block a bounded number of chunks per tick
// (so prices never wait on the scan). The keeper never learns who staked on what or how much.
import { priceFeedAbi, snapMarketsAbi } from '@snap/utils/generated/abis';
import { getAddress, type AbiEvent, type Address, type Hex, type Log } from 'viem';

import { account, contracts, fhevm, publicClient, settings, snapDeployment } from '../config.ts';
import { describeRule, marketRules, MAX_GAP_SECONDS, momentsOf, winnerOf, type MarketRule } from '../marketRules.ts';
import { log, reason, send } from '../tx.ts';

const Status = { Open: 0, Resolved: 1, Settled: 2, Cancelled: 3 } as const;
/** The block SnapMarkets was deployed in on BNB testnet (its first MarketCreated is in 149772608). */
const DEPLOY_BLOCK = BigInt(process.env.MARKETS_FROM_BLOCK || 149_772_600);
/** Log chunks scanned per tick at most, so a long catch-up never holds up the other jobs. */
const CHUNKS_PER_TICK = 40;

const address = snapDeployment?.markets ? getAddress(snapDeployment.markets) : null;
const marketsContract = address ? ({ address, abi: snapMarketsAbi } as const) : null;
const keeper = getAddress(account.address);

/** Per market: who staked, and who has been paid (by us, by themselves, or found already claimed). */
const stakers = new Map<number, Set<Address>>();
const paid = new Set<string>();
const busy = new Set<number>();
/** Markets with nothing left to do: settled or cancelled, the scan caught up, every staker paid. */
const finished = new Set<number>();
/** After an error (a decryption not ready yet, a failed send), a market waits this long before the next try. */
const RETRY_MS = 30_000;
const retryAt = new Map<number, number>();
/**
 * How far past closing the scan must have reached the head before a market counts as finished. Stakes stop at
 * `closesAt`; the margin covers an RPC whose head lags a little behind the clock.
 */
const SCAN_MARGIN_SECONDS = 120;
let cursor: bigint | null = null;
/** When the last scan that reached the head started (ms): every stake before then has been seen. */
let scannedAt = 0;

const said = new Set<string>();
/** Logs a message once per key, so a market waiting on a human (or a recurring error) doesn't flood the log. */
const once = (key: string, message: string) => {
  if (said.has(key)) return;
  said.add(key);
  log(message);
};

const events = ['Staked', 'Claimed'].map((name) => snapMarketsAbi.find((x) => x.type === 'event' && x.name === name) as AbiEvent);

/** Reads Staked and Claimed logs from the deploy block on, a few chunks per call, resuming where it stopped. */
async function scan() {
  const started = Date.now();
  const head = await publicClient.getBlockNumber();
  cursor ??= DEPLOY_BLOCK;
  for (let i = 0; i < CHUNKS_PER_TICK && cursor <= head; i++) {
    const to: bigint = cursor + settings.logChunk - 1n < head ? cursor + settings.logChunk - 1n : head;
    let logs: Log[];
    try {
      logs = await publicClient.getLogs({ address: address!, events, fromBlock: cursor, toBlock: to, strict: true });
    } catch (error) {
      // A node that pruned old blocks can't give them back: skip the range (users can still claim themselves).
      if (/pruned/i.test(String((error as { details?: string }).details ?? error))) {
        once(`pruned:${cursor}`, `markets: blocks ${cursor}-${to} are pruned on this RPC; stakers there must claim themselves`);
        cursor = to + 1n;
        continue;
      }
      throw error; // resume from this chunk next tick
    }
    for (const l of logs) {
      const { eventName, args } = l as unknown as { eventName: string; args: { marketId: bigint; account: Address } };
      const id = Number(args.marketId);
      const who = getAddress(args.account);
      if (eventName === 'Staked') {
        const set = stakers.get(id) ?? new Set<Address>();
        set.add(who);
        stakers.set(id, set);
        finished.delete(id);
      } else {
        paid.add(`${id}:${who}`);
      }
    }
    cursor = to + 1n;
  }
  // Only a scan that reached the head moves this on; a failed or partial one keeps the older time.
  if (cursor > head) scannedAt = started;
}

export async function runMarkets() {
  if (!marketsContract) return;
  // A failed scan only delays claims; resolving and settling go ahead.
  await scan().catch((error: unknown) => once(`scan:${reason(error)}`, `markets: event scan failed (${reason(error)}); retrying`));
  const count = Number(await publicClient.readContract({ ...marketsContract, functionName: 'marketCount' }));
  for (let id = 0; id < count; id++) {
    if (finished.has(id) || busy.has(id) || Date.now() < (retryAt.get(id) ?? 0)) continue;
    busy.add(id);
    void advance(id)
      .catch((error: unknown) => {
        retryAt.set(id, Date.now() + RETRY_MS);
        once(`error:${id}:${reason(error)}`, `market #${id}: ${reason(error)}`);
      })
      .finally(() => busy.delete(id));
  }
}

async function advance(id: number) {
  const c = marketsContract!;
  const read = async () => {
    const [question, outcomes, closesAt, resolver, , status, winner, , , , totals] = await publicClient.readContract({
      ...c, functionName: 'market', args: [BigInt(id)],
    });
    return { question, outcomes, closesAt: Number(closesAt), resolver: getAddress(resolver), status, winner, totals: totals as readonly Hex[] };
  };
  let m = await read();

  if (m.status === Status.Open) {
    if (Date.now() / 1000 < m.closesAt) return;
    if (m.resolver !== keeper) return once(`resolver:${id}`, `market #${id} closed; its resolver ${m.resolver} is not this keeper`);
    const rule = marketRules[id];
    if (!rule || rule.question !== m.question) {
      return once(`unknown:${id}`, `market #${id} "${m.question}" closed with no resolution rule here: leaving it for a human`);
    }
    const winner = await decide(id, rule);
    if (winner === null) return;
    await send({ ...c, functionName: 'resolve', args: [BigInt(id), winner] }, 'routine');
    log(`market #${id} resolved: outcome ${winner} (${winner === 0 ? 'yes' : 'no'}) by ${describeRule(rule)}`);
    m = await read();
  }

  if (m.status === Status.Resolved) {
    // The totals were made publicly decryptable by resolve; their proof lets anyone settle. Right after
    // resolving, the relayer may not know that yet: wait and try again rather than report an error.
    let decrypted;
    try {
      decrypted = await fhevm.decryptPublicValuesWithSignatures({ encryptedValues: [...m.totals] });
    } catch (error) {
      retryAt.set(id, Date.now() + RETRY_MS);
      return once(`decrypt:${id}:${reason(error)}`, `market #${id}: totals not decryptable yet (${reason(error)}); retrying`);
    }
    const { clearValues, checkSignaturesArgs } = decrypted;
    if (clearValues.length !== m.totals.length) throw new Error(`got ${clearValues.length} totals for ${m.totals.length} outcomes`);
    const totals = clearValues.map((v) => BigInt(v.value as bigint | number));
    await send({ ...c, functionName: 'settle', args: [BigInt(id), totals, checkSignaturesArgs.decryptionProof as Hex] }, 'routine');
    log(`market #${id} settled: totals ${totals.join(' / ')} (winner ${m.winner})`);
    m = await read();
  }

  if (m.status === Status.Settled || m.status === Status.Cancelled) {
    let count = 0;
    let left = 0;
    for (const who of stakers.get(id) ?? []) {
      const k = `${id}:${who}`;
      if (paid.has(k)) continue;
      try {
        // Checked first so a claim the user made a moment ago isn't sent again.
        if (await publicClient.readContract({ ...c, functionName: 'claimed', args: [BigInt(id), who] })) {
          paid.add(k);
          continue;
        }
        await send({ ...c, functionName: 'claimFor', args: [BigInt(id), who] }, 'routine');
        paid.add(k);
        count++;
      } catch (error) {
        // One staker failing never stops the others; it is tried again next tick.
        left++;
        once(`claim:${k}:${reason(error)}`, `market #${id}: claim for ${short(who)} failed (${reason(error)})`);
      }
    }
    if (count > 0) log(`market #${id}: claimed for ${count} staker${count === 1 ? '' : 's'}`);
    // A finished market is skipped from then on; only once a scan that started well after closing (so after
    // every possible stake) has reached the head.
    if (left === 0 && scannedAt / 1000 > m.closesAt + SCAN_MARGIN_SECONDS) finished.add(id);
  }
}

// ---------------------------------------------------------------- prices from the feed

/** The winning outcome, or null to wait (a price not posted yet) or to leave it to a human (logged once). */
async function decide(id: number, rule: MarketRule): Promise<number | null> {
  const moments = momentsOf(rule);
  const prices: { at?: bigint; from?: bigint; to?: bigint } = {};
  for (const name of ['at', 'from', 'to'] as const) {
    const t = moments[name];
    if (t === undefined) continue;
    const p = await priceAt(rule.feedMarket, t);
    if (p === 'wait') return null;
    if (p === 'gap') {
      once(`gap:${id}:${t}`, `market #${id}: no price within ${MAX_GAP_SECONDS / 60} min of ${new Date(t * 1000).toISOString()} in the feed: leaving it for a human`);
      return null;
    }
    prices[name] = p;
  }
  return winnerOf(rule, prices);
}

type Round = { price: bigint; timestamp: bigint };
const found = new Map<string, bigint | 'gap'>();

/**
 * The price of the PriceFeed round nearest to `t` (unix seconds). 'wait' until a round at or after `t` exists
 * (so the answer can't change later); 'gap' when the nearest round is more than MAX_GAP_SECONDS away.
 */
async function priceAt(feedMarket: number, t: number): Promise<bigint | 'wait' | 'gap'> {
  const key = `${feedMarket}:${t}`;
  const known = found.get(key);
  if (known !== undefined) return known;
  const feed = { address: contracts.priceFeed, abi: priceFeedAbi } as const;
  const round = (r: bigint) => publicClient.readContract({ ...feed, functionName: 'getRound', args: [BigInt(feedMarket), r] }) as Promise<Round>;
  const latest = await publicClient.readContract({ ...feed, functionName: 'latestRound', args: [BigInt(feedMarket)] });
  if (latest === 0n || (await round(latest)).timestamp < BigInt(t)) return 'wait';
  // Rounds are posted in time order: binary search for the first one at or after t.
  let lo = 1n;
  let hi = latest;
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    if ((await round(mid)).timestamp < BigInt(t)) lo = mid + 1n;
    else hi = mid;
  }
  const after = await round(lo);
  const before = lo > 1n ? await round(lo - 1n) : null;
  const gap = (r: Round) => (r.timestamp > BigInt(t) ? r.timestamp - BigInt(t) : BigInt(t) - r.timestamp);
  const nearest = before && gap(before) <= gap(after) ? before : after;
  const result = gap(nearest) <= BigInt(MAX_GAP_SECONDS) ? nearest.price : 'gap';
  found.set(key, result);
  return result;
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
