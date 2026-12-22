import type { AssetSymbol, FundAndWaitOptions, FundAndWaitResult, RelayStatus, SubWalletsApi } from './api.ts';
import { RelayHeldError } from './api.ts';
import { formatAmount } from './amounts.ts';
import { assetOf, relayOf } from './chain.ts';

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

/** The largest power of ten at most `x` (x > 0). */
function pow10Floor(x: bigint): bigint {
  let p = 1n;
  while (p * 10n <= x) p *= 10n;
  return p;
}

/**
 * The step top-ups are rounded to, in the asset's units: the order of magnitude of its relay fee (each relay's fee
 * is set near 1 USD, so this is a round amount worth about 1 USD or less whatever the token's price). For USDC
 * that is 1 USDC; for BNB (fee 0.0023) 0.001 BNB. `fee` is the relay's fee as read on-chain; without one (the demo,
 * a fee-less relay) the deployed fee of the asset's relay, else one whole unit.
 */
export function fundingStep(asset: AssetSymbol, fee: bigint): bigint {
  const basis = fee > 0n ? fee : (relayOf(asset)?.fee ?? 0n);
  return basis > 0n ? pow10Floor(basis) : 10n ** BigInt(assetOf(asset).decimals);
}

/**
 * What to deposit for a top-up of `shortfall`: a small buffer on top (2%, at least half a step), plus the relay
 * fee, rounded up to a whole step (fundingStep), and never less than `least` (what the relay accepts: the fee plus,
 * for a sub-wallet's first payout, the minimum that brings it gas).
 */
export function fundingDeposit(asset: AssetSymbol, shortfall: bigint, fee: bigint, least: bigint): bigint {
  if (shortfall <= 0n) return 0n;
  const step = fundingStep(asset, fee);
  const half = step / 2n;
  const buffer = shortfall / 50n > half ? shortfall / 50n : half;
  const raw = shortfall + buffer + fee;
  // Round amounts are common, so the deposit (and the public payout) stands out less.
  const rounded = ((raw + step - 1n) / step) * step;
  return rounded > least ? rounded : least;
}

/** An amount of `asset` for a sheet or a progress line: 2 decimals for USDC, enough for a step of any other asset. */
export function fundingAmountText(asset: AssetSymbol, amount: bigint, fee = 0n): string {
  const { decimals } = assetOf(asset);
  if (asset === 'USDC') return formatAmount(amount, decimals, 2);
  const step = fundingStep(asset, fee);
  const digits = Math.max(2, decimals - (step.toString().length - 1));
  return formatAmount(amount, decimals, Math.min(decimals, digits + 1));
}
