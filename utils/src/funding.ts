import type {
  ActionOptions,
  AssetSymbol,
  Balance,
  FundAndWaitOptions,
  FundAndWaitResult,
  FundQuote,
  MultiOptions,
  MultiResult,
  PlannedSignature,
  Protocol,
  RelayStatus,
  RelayTicket,
  SignIntent,
  SubWallet,
  SubWalletsApi,
} from './api.ts';
import { ACCOUNT_NAME_MAX, RelayHeldError, UserRejectedError } from './api.ts';
import { formatAmount } from './amounts.ts';
import { ASSETS, assetOf, relayOf } from './chain.ts';
import { DRIP_STEP } from './gas.ts';

// ------------------------------------------------------------------ accounts (shared by the live and demo cores)

/** An account name as stored: trimmed, at most ACCOUNT_NAME_MAX characters. Throws for an empty one. */
export function accountName(label: string): string {
  const name = String(label ?? '').trim().slice(0, ACCOUNT_NAME_MAX).trim();
  if (!name) throw new Error('Name the account');
  return name;
}

/** SubWallet.apps from a record: the legacy protocol first, then each app it acted in, once; never 'other'. */
export function appsOf(r: { protocol?: Protocol; apps?: readonly Protocol[] }): Protocol[] {
  const out: Protocol[] = [];
  for (const p of [r.protocol, ...(r.apps ?? [])]) if (p && p !== 'other' && !out.includes(p)) out.push(p);
  return out;
}

/** The entry with totalUsd: the sum of its balances' usd (null counts 0). BNB already includes the native BNB. */
export function withTotal<T extends Pick<SubWallet, 'balances'>>(w: T): T & { totalUsd: number } {
  return { ...w, totalUsd: w.balances.reduce((t, b) => t + (b.usd ?? 0), 0) };
}

/** Values every balance without a usd at `prices` (USDC at 1); unknown prices stay null. */
export function priced(balances: readonly Balance[], prices: Partial<Record<AssetSymbol, number>> | null | undefined): Balance[] {
  return balances.map((b) => {
    if (b.usd !== null && b.usd !== undefined) return b;
    const a = ASSETS[b.asset];
    const p = b.asset === 'USDC' ? 1 : prices?.[b.asset];
    if (!a || p === undefined) return b;
    return { ...b, usd: (Number(b.amount) / 10 ** a.decimals) * p };
  });
}

/** An amount for a plain message: "6 USDC", "4.20 USDC", "0.0133 BNB" (USDC: whole, else 2 decimals; others trimmed). */
export function plainAmount(asset: AssetSymbol, amount: bigint): string {
  const { decimals } = assetOf(asset);
  if (asset !== 'USDC') return formatAmount(amount, decimals);
  const one = 10n ** BigInt(decimals);
  if (amount % one === 0n) return formatAmount(amount, decimals, 0);
  const cents = (amount * 100n) / one;
  return `${(cents / 100n).toLocaleString('en-US')}.${(cents % 100n).toString().padStart(2, '0')}`;
}

/** A fresh id for the tickets of one fundMany / returnMany call. */
export const newBatch = () => `batch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

/**
 * Every signature fundMany may make, for SignIntent.steps. Per item: setOperator on its confidential token (optional,
 * once per relay), deposit on its relay; plus the gas station's drips (optional, up to 2 per item).
 */
export function fundManySteps(items: readonly { asset: AssetSymbol }[]): PlannedSignature[] {
  const steps: PlannedSignature[] = [];
  for (const { asset } of items) {
    const relay = relayOf(asset)?.address;
    steps.push(
      { label: `Allow the ${asset} relay`, functionName: 'setOperator', contract: assetOf(asset).confidential, optional: true },
      { label: `Deposit ${asset} into the relay`, functionName: 'deposit', ...(relay ? { contract: relay } : {}) },
    );
  }
  steps.push({ ...DRIP_STEP, optional: true, repeat: 2 * Math.max(1, items.length) });
  return steps;
}

/**
 * Every signature returnMany may make from the account. Per item: approve on the public token (optional), BNB only:
 * deposit on WBNB (native BNB into WBNB, optional), wrap, setOperator (optional), deposit on its relay; plus the gas
 * station's drips (optional, up to 4 per item).
 */
export function returnManySteps(items: readonly { asset: AssetSymbol }[]): PlannedSignature[] {
  const steps: PlannedSignature[] = [];
  for (const { asset } of items) {
    const a = assetOf(asset);
    const relay = relayOf(asset)?.address;
    steps.push({ label: `Allow wrapping ${asset}`, functionName: 'approve', contract: a.underlying, optional: true });
    if (asset === 'BNB') steps.push({ label: 'Turn BNB into WBNB', functionName: 'deposit', contract: a.underlying, optional: true });
    steps.push(
      { label: `Make ${asset} private`, functionName: 'wrap', contract: a.confidential },
      { label: `Allow the ${asset} relay`, functionName: 'setOperator', contract: a.confidential, optional: true },
      { label: `Deposit ${asset} into the relay`, functionName: 'deposit', ...(relay ? { contract: relay } : {}) },
    );
  }
  steps.push({ ...DRIP_STEP, optional: true, repeat: 4 * Math.max(1, items.length) });
  return steps;
}

/** "50 USDC and 0.1 BNB" (amounts as given, plain). */
function listText(items: readonly { asset: AssetSymbol; amount?: bigint }[]): string {
  const parts = items.map((x) => (x.amount === undefined ? x.asset : `${formatAmount(x.amount, assetOf(x.asset).decimals)} ${x.asset}`));
  return parts.length <= 1 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
}

/** The sheet fundMany shows when the screen gives no intent (the UI passes its own, with the same steps). */
export function defaultFundIntent(label: string, items: readonly { asset: AssetSymbol; amount: bigint }[]): SignIntent {
  return { title: `Add ${listText(items)} to ${label}`, rows: [{ label: 'From', value: 'Your private balance' }], steps: fundManySteps(items) };
}

/** The sheet returnMany shows when the screen gives no intent. */
export function defaultReturnIntent(label: string, items: readonly { asset: AssetSymbol; amount?: bigint }[]): SignIntent {
  return { title: `Move ${listText(items)} from ${label} to your private balance`, rows: [{ label: 'To', value: 'Your private balance' }], steps: returnManySteps(items) };
}

/**
 * An error from a relay deposit that was already sent (its answer was lost, or reading it failed): the transfer is
 * stored and relayStatus finishes it or says it failed, so callers must follow `sentTicket` rather than call it unsent.
 */
export function withSentTicket(error: unknown, ticket: RelayTicket): Error & { sentTicket: RelayTicket } {
  const e = (error instanceof Error ? error : new Error(String(error))) as Error & { sentTicket: RelayTicket };
  e.sentTicket = ticket;
  return e;
}
const sentTicketOf = (error: unknown): RelayTicket | undefined =>
  error && typeof error === 'object' && 'sentTicket' in error ? ((error as { sentTicket?: RelayTicket }).sentTicket ?? undefined) : undefined;

/**
 * Runs one relay transfer per item, in order (fundMany / returnMany, both cores). A deposit sent whose answer was lost
 * (withSentTicket) counts as sent. The first item's failure (or a cancelled sheet) rejects, nothing sent; a later
 * item's goes to `failed` and the rest continue; a later cancelled sheet (an unplanned step) or an aborted signal
 * stops the rest.
 */
export async function runMany<T extends { asset: AssetSymbol }>(
  items: readonly T[],
  batch: string,
  opts: MultiOptions | undefined,
  one: (item: T, i: number, o: ActionOptions) => Promise<RelayTicket>,
): Promise<MultiResult> {
  const { onItemProgress, ...base } = opts ?? {};
  const tickets: RelayTicket[] = [];
  const failed: MultiResult['failed'] = [];
  for (const [i, item] of items.entries()) {
    const o: ActionOptions = {
      ...base,
      onProgress: (p) => {
        base.onProgress?.(p);
        onItemProgress?.(i, p);
      },
    };
    try {
      if (base.signal?.aborted) throw new UserRejectedError();
      tickets.push(await one(item, i, o));
    } catch (error) {
      // Sent, but its answer was lost: it is under way (relayStatus follows it), never "not sent".
      const sent = sentTicketOf(error);
      if (sent) {
        tickets.push(sent);
        continue;
      }
      if (tickets.length === 0) throw error;
      if (error instanceof UserRejectedError || base.signal?.aborted) {
        for (let j = i; j < items.length; j++) failed.push({ i: j, asset: items[j]!.asset, error: 'Not sent: cancelled' });
        break;
      }
      failed.push({ i, asset: item.asset, error: error instanceof Error ? error.message.split('\n')[0]! : String(error) });
    }
  }
  return { batch, tickets, failed };
}

/** The first problem among quotes (fundMany refuses before any sheet). */
export function firstProblem(quotes: readonly FundQuote[]): string | undefined {
  return quotes.find((q) => q.problem)?.problem;
}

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
      return s.detail ?? 'The account is withdrawing from the relay';
    case 'unwrapping':
      return s.detail ?? 'Releasing the funds to the account';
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
