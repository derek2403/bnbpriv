// The faucet's bookkeeping: request validation, rate limits and claim state. Nothing here touches the chain or
// the keeper's key, so scripts/faucet-dry-run.ts can run it with a fake clock. Requests may arrive through the Nym
// mixnet, so the limits never look at IP addresses: one claim per address per day, and a global hourly cap.
import { ASSETS, type AssetSymbol } from '@snap/utils';
import { erc20Abi, getAddress, isAddress, parseAbi, type Address, type Hex } from 'viem';

import { RequestError } from './errors.ts';

const HOUR = 3_600_000;

export interface FaucetLimits {
  /** Time between two claims of one address. */
  perAddressMs: number;
  /** Claims accepted per rolling hour, all addresses together. */
  perHour: number;
  /** Wait before an address may try again after a claim that failed part way (nothing sent: no wait). */
  retryAfterFailureMs: number;
}

export const DEFAULT_LIMITS: FaucetLimits = { perAddressMs: 24 * HOUR, perHour: 30, retryAfterFailureMs: 10 * 60_000 };

/** What a claim gives: test BNB for gas, then each asset wrapped straight into the address's private balance. */
export type GrantId = 'tBNB' | Exclude<AssetSymbol, 'BNB'>;
export interface TokenGrant {
  id: Exclude<AssetSymbol, 'BNB'>;
  /** Amount in underlying units (minted to the keeper, then wrapped for the user). */
  amount: bigint;
}

/** Underlying test tokens: USDC is Zama's mock (6 decimals), NVDA and TSLA our TestAsset (18 decimals). */
export const TOKEN_GRANTS: TokenGrant[] = [
  { id: 'USDC', amount: 100n * 10n ** 6n },
  { id: 'NVDA', amount: 1n * 10n ** 18n },
  { id: 'TSLA', amount: 1n * 10n ** 18n },
];

export type ClaimState = 'queued' | 'sending' | 'done' | 'failed';
export type StepState = 'pending' | 'sending' | 'done' | 'failed';

export interface Step {
  id: GrantId;
  /** What the user gets, e.g. "100 cUSDC (private)". */
  label: string;
  state: StepState;
}

export interface FaucetTx {
  step: GrantId;
  /** mint, approve, wrap or transfer. */
  action: string;
  hash: Hex;
  ok: boolean;
}

export interface Claim {
  address: Address;
  state: ClaimState;
  requestedAt: number;
  updatedAt: number;
  steps: Step[];
  txs: FaucetTx[];
  error?: string;
  /** Whether any transaction of this claim reached the chain (so a failure still cost gas or gave something). */
  sent: boolean;
}

export interface FaucetStatus {
  state: 'none' | ClaimState;
  steps: Step[];
  txs: FaucetTx[];
  error?: string;
  /** When this address may claim again (ms since epoch); null when it may claim now. */
  nextAllowedAt: number | null;
}

const formatUnits = (amount: bigint, decimals: number) => {
  const whole = amount / 10n ** BigInt(decimals);
  const frac = (amount % 10n ** BigInt(decimals)).toString().padStart(decimals, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
};

export function stepsFor(bnbWei: bigint): Step[] {
  return [
    { id: 'tBNB', label: `${formatUnits(bnbWei, 18)} tBNB`, state: 'pending' },
    ...TOKEN_GRANTS.map((g): Step => {
      const a = ASSETS[g.id];
      return { id: g.id, label: `${formatUnits(g.amount, a.underlyingDecimals)} c${g.id} (private)`, state: 'pending' };
    }),
  ];
}

const ZERO = '0x0000000000000000000000000000000000000000';

/** Reads `{ address }` from a request body: a 0x address that isn't the zero address or the keeper itself. */
export function parseFaucetRequest(body: unknown, keeper: Address): Address {
  const raw = (body as { address?: unknown } | null)?.address;
  if (typeof raw !== 'string' || !isAddress(raw, { strict: false })) throw new RequestError('Send { "address": "0x…" } with a valid address');
  const address = getAddress(raw);
  if (address === ZERO) throw new RequestError('Not the zero address');
  if (address === getAddress(keeper)) throw new RequestError('Not the faucet itself');
  return address;
}

/** The calls of one token grant, in order. `mint` and `approve` are skipped when the keeper already has enough. */
export const mintAbi = parseAbi(['function mint(address to, uint256 amount)']);
export const wrapAbi = parseAbi(['function wrap(address to, uint256 amount) returns (bytes32)']);
export function grantCalls(grant: TokenGrant, keeper: Address, user: Address, held = 0n, allowance = 0n) {
  const a = ASSETS[grant.id];
  const calls = [];
  if (held < grant.amount) {
    calls.push({ action: 'mint', address: a.underlying, abi: mintAbi, functionName: 'mint', args: [keeper, grant.amount - held] } as const);
  }
  if (allowance < grant.amount) {
    // Once, for good: the wrapper only ever pulls from whoever calls wrap, which is the keeper itself.
    calls.push({ action: 'approve', address: a.underlying, abi: erc20Abi, functionName: 'approve', args: [a.confidential, 2n ** 256n - 1n] } as const);
  }
  // wrap takes underlying units and credits amount / rate() confidential units (rate 1 for USDC, 10^12 for 18 decimals).
  calls.push({ action: 'wrap', address: a.confidential, abi: wrapAbi, functionName: 'wrap', args: [user, grant.amount] } as const);
  return calls;
}

/**
 * Claims by address, and the hourly window. Every check and reservation is synchronous, so requests arriving
 * together can't all pass the limits before one of them is recorded.
 */
export class FaucetBook {
  private readonly claims = new Map<Address, Claim>();
  private readonly recent: number[] = [];
  private readonly limits: FaucetLimits;
  private readonly now: () => number;

  constructor(limits: Partial<FaucetLimits> = {}, now: () => number = Date.now) {
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.now = now;
  }

  get(address: Address): Claim | undefined {
    return this.claims.get(address);
  }

  /** When an address may claim again; null when it may now. */
  nextAllowedAt(address: Address): number | null {
    const c = this.claims.get(address);
    if (!c) return null;
    if (c.state === 'queued' || c.state === 'sending') return c.requestedAt + this.limits.perAddressMs;
    const at = c.state === 'failed' ? (c.sent ? c.updatedAt + this.limits.retryAfterFailureMs : 0) : c.requestedAt + this.limits.perAddressMs;
    return at > this.now() ? at : null;
  }

  status(address: Address): FaucetStatus {
    const c = this.claims.get(address);
    const nextAllowedAt = this.nextAllowedAt(address);
    if (!c) return { state: 'none', steps: [], txs: [], nextAllowedAt };
    return { state: c.state, steps: c.steps, txs: c.txs, ...(c.error ? { error: c.error } : {}), nextAllowedAt };
  }

  /** The claim in flight for this address, if any: a repeated request gets its status instead of a new claim. */
  inFlight(address: Address): Claim | undefined {
    const c = this.claims.get(address);
    return c && (c.state === 'queued' || c.state === 'sending') ? c : undefined;
  }

  /** Throws the refusal a new claim for this address would get now (in-flight claims are the caller's to check). */
  check(address: Address) {
    const next = this.nextAllowedAt(address);
    if (next !== null) {
      const c = this.claims.get(address)!;
      const why = c.state === 'failed' ? 'The last claim for this address failed' : 'This address already claimed test tokens';
      throw new RequestError(`${why}; try again after ${new Date(next).toISOString()}`, 429, { ...this.status(address) });
    }
    this.prune();
    if (this.recent.length >= this.limits.perHour) {
      const at = this.recent[0]! + HOUR;
      throw new RequestError(`The faucet has given out its share for this hour; try again after ${new Date(at).toISOString()}`, 429, {
        retryAt: at,
      });
    }
  }

  /**
   * Records a new claim (or returns the one in flight). Steps a failed earlier claim already finished are carried
   * over as done, so a retry only sends what is missing.
   */
  admit(address: Address, steps: Step[]): { claim: Claim; created: boolean } {
    const flying = this.inFlight(address);
    if (flying) return { claim: flying, created: false };
    this.check(address);
    const before = this.claims.get(address);
    const carried = before?.state === 'failed' ? new Set(before.steps.filter((s) => s.state === 'done').map((s) => s.id)) : new Set();
    const now = this.now();
    const claim: Claim = {
      address,
      state: 'queued',
      requestedAt: now,
      updatedAt: now,
      steps: steps.map((s) => ({ ...s, state: carried.has(s.id) ? 'done' : s.state })),
      txs: before?.state === 'failed' ? [...before.txs] : [],
      sent: false,
    };
    this.claims.set(address, claim);
    this.recent.push(now);
    return { claim, created: true };
  }

  /** Marks a claim failed. One that sent nothing gives back its slot in the hourly window and may retry at once. */
  fail(claim: Claim, error: string) {
    claim.state = 'failed';
    claim.error = error;
    claim.updatedAt = this.now();
    for (const s of claim.steps) if (s.state === 'sending') s.state = 'failed';
    if (!claim.sent) {
      const i = this.recent.lastIndexOf(claim.requestedAt);
      if (i >= 0) this.recent.splice(i, 1);
    }
  }

  finish(claim: Claim) {
    claim.state = 'done';
    claim.updatedAt = this.now();
  }

  /**
   * Forgets the hour-old part of the window, and claims whose address may claim again anyway (a failed one is
   * kept a day longer, for the steps a retry carries over). A failed one with nothing to carry over is kept only
   * while its error is worth showing: such claims give their slot back, so without this anyone could fill the
   * book with them (a claim to a contract that refuses tBNB fails before sending anything).
   */
  prune() {
    const now = this.now();
    while (this.recent.length && now - this.recent[0]! >= HOUR) this.recent.shift();
    for (const [address, c] of this.claims) {
      if (this.inFlight(address) || this.nextAllowedAt(address) !== null) continue;
      const idle = now - c.updatedAt;
      const nothingDone = c.state === 'failed' && !c.sent && !c.steps.some((s) => s.state === 'done');
      if (c.state === 'done' || idle >= this.limits.perAddressMs || (nothingDone && idle >= this.limits.retryAfterFailureMs)) {
        this.claims.delete(address);
      }
    }
  }
}
