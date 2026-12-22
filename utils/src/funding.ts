import type { AssetSymbol, FundAndWaitOptions, FundAndWaitResult, RelayStatus, SubWalletsApi } from './api.ts';
import { RelayHeldError } from './api.ts';
import { assetOf } from './chain.ts';

/**
 * On-demand funding, shared by the live and demo cores: fund a sub-wallet through the relay and follow the transfer
 * until the funds arrive (SubWalletsApi.fundAndWait), and size a top-up for an action that needs more than the
 * sub-wallet holds (ProtocolsApi.planFunding / ensureFunds).
 */

/** A relay status in plain words, for progress cards. */
export function relayDetail(s: RelayStatus): string {
  switch (s.state) {
    case 'depositing':
      return s.detail ?? 'Depositing into the relay';
    case 'waiting-bucket':
      if (s.crowd && s.crowd.have < s.crowd.need) return s.detail ?? `The relay batch holds only ${s.crowd.have} of the ${s.crowd.need} people needed`;
      return s.bucketFill ? `Waiting for the relay batch to fill: ${s.bucketFill.have} of ${s.bucketFill.need} deposits` : 'Waiting for the relay batch to fill';
    case 'waiting-delay': {
      const secs = s.readyAt ? Math.max(0, Math.round((s.readyAt - Date.now()) / 1000)) : undefined;
      return `Waiting a random delay so the timing doesn't link you${secs !== undefined ? ` (about ${secs} s)` : ''}`;
    }
    case 'withdrawing':
      return s.detail ?? 'The sub-wallet is withdrawing from the relay';
    case 'unwrapping':
      return 'Releasing the funds to the sub-wallet';
    case 'done':
      return 'Arrived';
    case 'failed':
      return s.detail ?? 'The transfer failed';
  }
}

/** Consecutive failed status reads (a mixnet hiccup) tolerated before giving up. */
const MAX_READ_ERRORS = 10;

export async function fundAndWaitWith(
  api: Pick<SubWalletsApi, 'fund' | 'relayStatus' | 'acceptSmallCrowd'>,
  wait: (ms: number, signal?: AbortSignal) => Promise<void>,
  defaultPollMs: number,
  index: number,
  asset: AssetSymbol,
  amount: bigint,
  opts?: FundAndWaitOptions,
): Promise<FundAndWaitResult> {
  const { onStatus, onSmallCrowd, pollMs, ...action } = opts ?? {};
  const ticket = await api.fund(index, asset, amount, action);
  const poll = pollMs ?? defaultPollMs;
  let asked = false;
  let errors = 0;
  for (;;) {
    opts?.signal?.throwIfAborted();
    let status: RelayStatus;
    try {
      status = await api.relayStatus(ticket);
      errors = 0;
    } catch (error) {
      if (++errors >= MAX_READ_ERRORS) throw error;
      await wait(poll, opts?.signal);
      continue;
    }
    onStatus?.(status, ticket);
    opts?.onProgress?.({ step: status.state === 'unwrapping' ? 'unwrapping' : 'waiting-relay', detail: relayDetail(status) });
    if (status.state === 'done') return { ticket, status };
    if (status.state === 'failed') throw new Error(status.detail ?? 'The transfer through the relay failed');
    if (status.crowd && status.crowd.have < status.crowd.need) {
      // A full bucket never changes: without the user's yes it would wait forever.
      if (!asked && onSmallCrowd && api.acceptSmallCrowd) {
        asked = true;
        if (await onSmallCrowd(status, ticket)) {
          await api.acceptSmallCrowd(ticket);
          continue;
        }
      }
      throw new RelayHeldError(ticket, status);
    }
    // During the random delay, look again when it ends rather than a whole poll later.
    const untilReady = status.state === 'waiting-delay' && status.readyAt ? status.readyAt - Date.now() + 500 : poll;
    await wait(Math.max(Math.min(poll, untilReady), Math.min(poll, 1_000)), opts?.signal);
  }
}

/** What topping a sub-wallet up for an action would take (ProtocolsApi.planFunding). Amounts in the asset's units. */
export interface FundingPlan {
  asset: AssetSymbol;
  /** What the sub-wallet holds now. */
  have: bigint;
  /** What the action needs. */
  need: bigint;
  /** need - have, or 0. */
  shortfall: bigint;
  /** What to move from the private balance (0 when nothing is short): the shortfall, a buffer and the relay fee, rounded up to a whole unit. */
  deposit: bigint;
  /** The relay's fee, taken from the deposit. */
  fee: bigint;
}

/** A small buffer on top of the shortfall: 2%, at least 0.5 of the asset. */
export function fundingDeposit(asset: AssetSymbol, shortfall: bigint, fee: bigint, least: bigint): bigint {
  if (shortfall <= 0n) return 0n;
  const one = 10n ** BigInt(assetOf(asset).decimals);
  const halfUnit = one / 2n;
  const buffer = shortfall / 50n > halfUnit ? shortfall / 50n : halfUnit;
  const raw = shortfall + buffer + fee;
  // Whole units: round amounts are common, so the deposit (and the public payout) stands out less.
  const rounded = ((raw + one - 1n) / one) * one;
  return rounded > least ? rounded : least;
}
