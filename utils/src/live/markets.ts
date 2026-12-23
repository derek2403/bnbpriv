import { getAddress, type HDAccount } from 'viem';

import type { ActionOptions, Hex, MarketsApi, Position, PredictionMarket, TxResult } from '../api.ts';
import { ASSETS } from '../chain.ts';
import { PLACEHOLDER_HANDLE } from '../confirm.ts';
import deployment from '../generated/deployment-97.json' with { type: 'json' };
import { confidentialAssetAbi, snapMarketsAbi } from '../generated/abis.ts';
import type { LiveModuleDeps } from './deps.ts';

/**
 * Private prediction markets, live (SnapMarkets, docs/ARCHITECTURE.md 6.3).
 *
 * A stake carries one encrypted amount per outcome under one input proof: the real amount on the chosen outcome
 * and an encrypted zero on the others, so neither the amount nor the side is visible. Only the per-outcome totals
 * become public, once the market is resolved. The SNAP! backend resolves the demo markets, settles them and
 * claims for every staker; `claim` is there for anyone it missed.
 * Every market here is binary or has up to 4 outcomes; for two outcomes, outcome 0 is "yes" and 1 is "no".
 */

export const MARKETS = getAddress(deployment.markets);
const ZERO_HANDLE = `0x${'0'.repeat(64)}` as Hex;
const ZERO_HASH = `0x${'0'.repeat(64)}` as Hex;
const OPERATOR_SECONDS = 365 * 86_400;
const Status = { Open: 0, Resolved: 1, Settled: 2, Cancelled: 3 } as const;
const STATUS_NAMES = ['open', 'resolved', 'settled', 'cancelled'] as const;
/** How far back `claim` looks for the backend's claim when it already happened (public RPCs limit log ranges). */
const CLAIM_LOOKBACK_CHUNKS = 10;
const LOG_CHUNK = 3_000n;

interface MarketInfo {
  id: number;
  question: string;
  outcomes: number;
  closesAt: number;
  status: number;
  winner: number;
  pool: bigint;
  winnerTotal: bigint;
  fee: bigint;
  totals: readonly Hex[];
}

const outcomeNames = (n: number) => (n === 2 ? ['Yes', 'No'] : Array.from({ length: n }, (_, i) => `Outcome ${i + 1}`));

export function createMarkets(d: LiveModuleDeps): MarketsApi {
  const main = () => d.session().main;
  const contract = { address: MARKETS, abi: snapMarketsAbi } as const;
  const cUsdc = ASSETS.USDC.confidential;

  const readMarket = (id: number) => d.publicClient.readContract({ ...contract, functionName: 'market', args: [BigInt(id)] });
  type RawMarket = Awaited<ReturnType<typeof readMarket>>;
  const toInfo = (id: number, m: RawMarket): MarketInfo => {
    const [question, outcomes, closesAt, , , status, winner, pool, winnerTotal, fee, totals] = m;
    return { id, question, outcomes, closesAt: Number(closesAt), status, winner, pool, winnerTotal, fee, totals: totals as readonly Hex[] };
  };
  const info = async (id: number) => toInfo(id, await readMarket(id));
  const marketCount = async () => Number(await d.publicClient.readContract({ ...contract, functionName: 'marketCount' }));

  /** Every market, in one eth_call (multicall) after the count. */
  async function all(): Promise<MarketInfo[]> {
    const count = await marketCount();
    if (!count) return [];
    const got = await d.publicClient.multicall({
      allowFailure: false,
      batchSize: 32_768,
      contracts: Array.from({ length: count }, (_, id) => ({ ...contract, functionName: 'market', args: [BigInt(id)] }) as const),
    });
    return got.map((m, id) => toInfo(id, m as RawMarket));
  }

  /** Public per-outcome totals: only once settled (the contract keeps the pool and the winner's total). */
  async function totalsOf(m: MarketInfo): Promise<(bigint | null)[]> {
    const hidden = Array.from({ length: m.outcomes }, () => null);
    if (m.status !== Status.Settled) return hidden;
    if (m.outcomes === 2) return m.winner === 0 ? [m.winnerTotal, m.pool - m.winnerTotal] : [m.pool - m.winnerTotal, m.winnerTotal];
    // More outcomes: each total was made publicly decryptable at resolution.
    try {
      return await Promise.all(m.totals.map(async (h) => (await d.zama.decryptPublic(h)).value));
    } catch {
      return hidden;
    }
  }

  async function ensureOperator(account: HDAccount, opts?: ActionOptions) {
    const ok = await d.publicClient.readContract({ address: cUsdc, abi: confidentialAssetAbi, functionName: 'isOperator', args: [account.address, MARKETS] });
    if (!ok) {
      const until = Math.floor(Date.now() / 1000) + OPERATOR_SECONDS;
      await d.write(account, { address: cUsdc, abi: confidentialAssetAbi, functionName: 'setOperator', args: [MARKETS, until] }, opts);
    }
  }

  /** The transaction that claimed for `account`, if it is recent enough to find; the zero hash otherwise. */
  async function findClaim(id: number, account: Hex): Promise<Hex> {
    const head = await d.publicClient.getBlockNumber();
    for (let i = 0n; i < BigInt(CLAIM_LOOKBACK_CHUNKS); i++) {
      const toBlock = head - i * LOG_CHUNK;
      if (toBlock < 0n) break;
      const fromBlock = toBlock >= LOG_CHUNK - 1n ? toBlock - LOG_CHUNK + 1n : 0n;
      try {
        const [ev] = await d.publicClient.getContractEvents({
          ...contract, eventName: 'Claimed', args: { marketId: BigInt(id), account }, fromBlock, toBlock,
        });
        if (ev?.transactionHash) return ev.transactionHash;
      } catch {
        break; // the RPC refused the range: give up looking, the claim itself is done
      }
    }
    return ZERO_HASH;
  }

  return {
    async list() {
      const markets = await all();
      return Promise.all(
        markets.map(async (m): Promise<PredictionMarket> => ({
          id: m.id,
          question: m.question,
          outcomes: outcomeNames(m.outcomes),
          closesAt: m.closesAt * 1000,
          status: STATUS_NAMES[m.status] ?? 'open',
          winner: m.status === Status.Resolved || m.status === Status.Settled ? m.winner : undefined,
          totals: await totalsOf(m),
        })),
      );
    },

    async stake(marketId, outcome, amount, opts): Promise<TxResult> {
      const m = await info(marketId);
      if (m.status !== Status.Open || Date.now() / 1000 >= m.closesAt) throw new Error('This market is closed to new stakes');
      if (!Number.isInteger(outcome) || outcome < 0 || outcome >= m.outcomes) throw new Error(`This market has outcomes 0 to ${m.outcomes - 1}`);
      if (amount <= 0n) throw new Error('Stake an amount above zero');
      const me = main();
      // The contract credits nothing (silently) when the balance is short, so check first.
      const handle = (await d.publicClient.readContract({ address: cUsdc, abi: confidentialAssetAbi, functionName: 'confidentialBalanceOf', args: [me.address] })) as Hex;
      const balance = handle === ZERO_HANDLE ? 0n : (await d.zama.decrypt(me, cUsdc, [handle]))[0]!;
      if (balance < amount) throw new Error('Not enough private USDC for this stake');
      const stake = (handles: readonly Hex[], inputProof: Hex) => ({ ...contract, functionName: 'stake', args: [BigInt(marketId), handles, inputProof] });
      // Asked before the slow encryption (Gate.ahead); the operator approval, if needed, is a step of the same action.
      opts = await d.gate.ahead(me, stake(Array(m.outcomes).fill(PLACEHOLDER_HANDLE), '0x'), opts);
      await ensureOperator(me, opts);
      opts?.onProgress?.({ step: 'encrypting', detail: 'Hiding the stake (every outcome, so your side stays hidden)' });
      const values = Array.from({ length: m.outcomes }, (_, i) => (i === outcome ? amount : 0n));
      const { handles, inputProof } = await d.zama.encrypt(MARKETS, me.address, values);
      return d.write(me, stake(handles, inputProof), opts);
    },

    /** Claims the payout (or refund). If the backend already claimed for this wallet, sends nothing and returns that claim's hash (the zero hash if it is too old to find). */
    async claim(marketId, opts): Promise<TxResult> {
      const me = main();
      const m = await info(marketId);
      const [staked, claimed] = await Promise.all([
        d.publicClient.readContract({ ...contract, functionName: 'hasStaked', args: [BigInt(marketId), me.address] }),
        d.publicClient.readContract({ ...contract, functionName: 'claimed', args: [BigInt(marketId), me.address] }),
      ]);
      if (!staked) throw new Error('This wallet has no stake in this market');
      if (claimed) return { hash: await findClaim(marketId, me.address) };
      if (m.status === Status.Open) throw new Error('This market has not been resolved yet');
      if (m.status === Status.Resolved) throw new Error('The result is in; payouts open once the totals are posted (usually within a minute)');
      return d.write(me, { ...contract, functionName: 'claim', args: [BigInt(marketId)] }, opts);
    },

    /** This wallet's stakes in markets it has not been paid out from yet, one position per outcome it backed. */
    async positions() {
      const me = main();
      // A fixed number of round trips however many markets there are: the count, then one eth_call (multicall) with
      // every market and this wallet's hasStaked and claimed in each, then one with the stakes of the markets it is
      // still in, then one decryption for all of them. Each call names only the main account and the SnapMarkets
      // contract (publicClient, like the main account's other reads), never a sub-wallet.
      const count = await marketCount();
      if (!count) return [];
      const ids = Array.from({ length: count }, (_, id) => BigInt(id));
      const rows = (await d.publicClient.multicall({
        allowFailure: false,
        batchSize: 32_768,
        contracts: ids.flatMap((id) => [
          { ...contract, functionName: 'market', args: [id] } as const,
          { ...contract, functionName: 'hasStaked', args: [id, me.address] } as const,
          { ...contract, functionName: 'claimed', args: [id, me.address] } as const,
        ]),
      })) as unknown[];
      const open = ids
        .map((id, i) => ({ m: toInfo(Number(id), rows[3 * i] as RawMarket), staked: rows[3 * i + 1] === true, claimed: rows[3 * i + 2] === true }))
        .filter((r) => r.staked && !r.claimed)
        .map((r) => r.m);
      if (!open.length) return [];
      const handleLists = (await d.publicClient.multicall({
        allowFailure: false,
        batchSize: 32_768,
        contracts: open.map((m) => ({ ...contract, functionName: 'stakesOf', args: [BigInt(m.id), me.address] }) as const),
      })) as (readonly Hex[])[];
      const values = await d.zama.decrypt(me, MARKETS, handleLists.flat());
      const out: Position[] = [];
      let at = 0;
      open.forEach((m, k) => {
        const stakes = values.slice(at, (at += handleLists[k]!.length));
        stakes.forEach((stake, outcome) => {
          if (stake === 0n) return;
          out.push({
            id: `snap-markets:${m.id}:${outcome}`,
            venue: 'snap-markets',
            holder: 'main',
            kind: 'prediction',
            market: m.question,
            side: m.outcomes === 2 ? (outcome === 0 ? 'yes' : 'no') : undefined,
            sizeUsd: usd(stake),
            pnlUsd: usd(pnlOf(m, outcome, stake)),
            risk: 0,
          });
        });
      });
      return out;
    },
  };
}

const usd = (amount: bigint) => Number(amount) / 1e6; // USDC units, 6 decimals

/** Profit or loss of the stake on one outcome, once it is known; 0 while the market is open or cancelled. */
function pnlOf(m: MarketInfo, outcome: number, stake: bigint): bigint {
  if (m.status === Status.Cancelled) return 0n;
  if (m.status === Status.Resolved) return outcome === m.winner ? 0n : -stake; // the winners' share isn't public yet
  if (m.status !== Status.Settled) return 0n;
  if (m.winnerTotal === 0n) return 0n; // nobody backed the winner: everyone is refunded
  if (outcome !== m.winner) return -stake;
  return (stake * (m.pool - m.fee)) / m.winnerTotal - stake;
}
