// The sponsor's rules, apart from the chain: what a sponsored batch request looks like, its EIP-712 types and
// signature check, the fee math, and the per-address and global rate limits. Nothing here touches the chain or the
// keeper's key, so scripts/sponsor-dry-run.ts can run it with a fake clock. sponsor.ts does the chain work.
//
// A sponsored batch (SnapSubAccount.executeSigned, contracts/contracts/SnapSubAccount.sol): a sub-wallet (or any
// address delegated to SnapSubAccount with EIP-7702) signs a batch of calls; the backend sends it and pays the gas,
// so the address never needs BNB. The backend is paid either on-chain, from the address's own tokens (feeToken, at
// most maxFee, taken after the calls ran), or off-chain from the main account's gas account (feeToken zero, and a
// GasSponsor signature by the main key: gasBook.ts).
import { getAddress, hashTypedData, isAddress, isHex, recoverAddress, zeroAddress, type Address, type Hex } from 'viem';

import { RequestError } from './errors.ts';
import { parseUint } from './guards.ts';

const HOUR = 3_600_000;
export const CHAIN_ID = 97;

/** EIP-712 types of a signed batch. The domain is per address: see batchDomain. */
export const BATCH_TYPES = {
  Batch: [
    { name: 'calls', type: 'Call[]' },
    { name: 'submitter', type: 'address' },
    { name: 'feeToken', type: 'address' },
    { name: 'maxFee', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
  Call: [
    { name: 'target', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'data', type: 'bytes' },
  ],
} as const;

/** The domain a batch is signed under: the address itself is the verifying contract (it runs SnapSubAccount). */
export const batchDomain = (address: Address) => ({ name: 'SnapSubAccount', version: '1', chainId: CHAIN_ID, verifyingContract: address }) as const;

/** Most calls in one batch. */
export const MAX_CALLS = 16;
/** Most calldata in one call, in bytes (the API refuses bodies over 64 KiB anyway). */
export const MAX_CALL_DATA = 24 * 1024;
/** Least time a batch must still be valid when it arrives, in seconds: sending and mining take a few. */
export const MIN_DEADLINE_S = 30;

export interface BatchCall {
  target: Address;
  value: bigint;
  data: Hex;
}

export interface Batch {
  calls: BatchCall[];
  submitter: Address;
  feeToken: Address;
  maxFee: bigint;
  nonce: bigint;
  deadline: bigint;
}

/** What the app posts to /sponsor/execute (numbers as decimal strings). */
export interface SponsorRequest {
  /** The address that signed the batch (a sub-wallet). */
  address: Address;
  batch: Batch;
  signature: Hex;
  /** EIP-7702 authorization to the current SnapSubAccount, when the address doesn't run it yet (unchecked here). */
  authorization?: unknown;
  /** The gas account payment, when feeToken is zero (unchecked here: gasBook.parseSponsorPayment). */
  gasAccount?: unknown;
}

const addr = (v: unknown, what: string): Address => {
  if (typeof v !== 'string' || !isAddress(v, { strict: false })) throw new RequestError(`Malformed ${what}`);
  return getAddress(v);
};

/** Reads the calls of a batch (also for /sponsor/quote). */
export function parseCalls(v: unknown): BatchCall[] {
  if (!Array.isArray(v) || v.length === 0) throw new RequestError('A batch needs at least one call');
  if (v.length > MAX_CALLS) throw new RequestError(`A batch has at most ${MAX_CALLS} calls`);
  return v.map((c: unknown, i) => {
    const o = c as Record<string, unknown> | null;
    if (!o || typeof o !== 'object') throw new RequestError(`Malformed call ${i}`);
    const data = o.data ?? '0x';
    if (typeof data !== 'string' || !isHex(data) || data.length % 2 !== 0) throw new RequestError(`Malformed data in call ${i}`);
    if ((data.length - 2) / 2 > MAX_CALL_DATA) throw new RequestError(`Call ${i} carries too much data`);
    return { target: addr(o.target, `target in call ${i}`), value: parseUint(o.value ?? '0', `value in call ${i}`), data: data.toLowerCase() as Hex };
  });
}

/**
 * Reads a /sponsor/execute body and checks what needs no signature or chain: the shapes, the submitter (the keeper)
 * and the deadline (at least 30 s left).
 */
export function parseSponsorRequest(body: unknown, keeper: Address, nowMs: number): SponsorRequest {
  const b = body as Record<string, unknown> | null;
  if (!b || typeof b !== 'object') throw new RequestError('Send { address, batch, signature [, authorization] [, gasAccount] }');
  const address = addr(b.address, 'address');
  const o = b.batch as Record<string, unknown> | null;
  if (!o || typeof o !== 'object') throw new RequestError('Malformed batch');
  const batch: Batch = {
    calls: parseCalls(o.calls),
    submitter: addr(o.submitter ?? zeroAddress, 'submitter'),
    feeToken: addr(o.feeToken ?? zeroAddress, 'fee token'),
    maxFee: parseUint(o.maxFee ?? '0', 'maxFee'),
    nonce: parseUint(o.nonce, 'nonce'),
    deadline: parseUint(o.deadline, 'deadline'),
  };
  // The keeper only, never zero (anyone): a batch open to anyone could be copied from the mempool and sent first by
  // someone else, who would take its fee, while the keeper's own transaction reverts (NonceUsed) and costs it gas.
  if (batch.submitter !== getAddress(keeper)) {
    throw new RequestError(`The batch must name the sponsor (${getAddress(keeper)}) as its submitter`);
  }
  if (batch.deadline < BigInt(Math.floor(nowMs / 1000) + MIN_DEADLINE_S)) throw new RequestError('Deadline too soon (or passed): sign again', 401);
  const signature = b.signature;
  if (typeof signature !== 'string' || !isHex(signature) || (signature.length !== 132 && signature.length !== 130)) {
    throw new RequestError('Malformed signature');
  }
  return { address, batch, signature, authorization: b.authorization, gasAccount: b.gasAccount };
}

/** The batch's EIP-712 digest, as SnapSubAccount.batchDigest computes it at `address`. */
export const batchDigest = (address: Address, batch: Batch): Hex =>
  hashTypedData({ domain: batchDomain(address), types: BATCH_TYPES, primaryType: 'Batch', message: batch });

/** Checks the batch was signed by the address's own key; returns its digest. */
export async function verifyBatch(req: SponsorRequest): Promise<Hex> {
  const digest = batchDigest(req.address, req.batch);
  const signer = await recoverAddress({ hash: digest, signature: req.signature }).catch(() => zeroAddress);
  if (getAddress(signer) !== req.address) throw new RequestError('The batch is not signed by this address', 401);
  return digest;
}

// ---------------------------------------------------------------- fees

/** Rounds a positive quotient up. */
export const ceilDiv = (a: bigint, b: bigint) => (a === 0n ? 0n : (a + b - 1n) / b);

/** Token units worth `microUsd` for a token of `decimals` priced `priceUsd8` (USD per whole token, 8 decimals), rounded up. */
export function microUsdToUnits(microUsd: bigint, decimals: number, priceUsd8: bigint): bigint {
  if (priceUsd8 <= 0n || microUsd < 0n) throw new Error('microUsdToUnits: bad input');
  return ceilDiv(microUsd * 100n * 10n ** BigInt(decimals), priceUsd8);
}

/** The gas a sponsored batch is charged for, from an estimate: 15% over it, plus an authorization's own gas. */
export const chargedGas = (estimate: bigint, withAuthorization: boolean) => (estimate * 115n) / 100n + (withAuthorization ? AUTH_GAS : 0n);
/** The gas limit it is sent with: 30% over the estimate (capped by the caller), plus the authorization. */
export const gasLimitFor = (estimate: bigint, withAuthorization: boolean) => (estimate * 13n) / 10n + (withAuthorization ? AUTH_GAS : 0n);
/** Intrinsic gas of one EIP-7702 authorization, which estimates under a state override leave out. */
export const AUTH_GAS = 25_000n;
/**
 * What executeSigned adds around the calls themselves (signature, EIP-712 hashing, the nonce, the fee transfer),
 * for quotes made by simulating execute(calls); plus a little per call. A quote is a guide for the cap: the backend
 * charges from the real batch's own estimate.
 */
export const SIGNED_OVERHEAD = 75_000n;
export const PER_CALL_OVERHEAD = 4_000n;

// ---------------------------------------------------------------- limits

export interface SponsorLimits {
  /** Sponsored batches per address per rolling hour. */
  perAddressPerHour: number;
  /** Sponsored batches per rolling hour, all addresses together. */
  perHour: number;
}

/**
 * The rate limits: one batch in flight per address, per-address and global hourly counts, and addresses no longer
 * served (a batch of theirs reverted on-chain after its simulation passed, so the keeper paid gas for nothing).
 * Every reservation is synchronous, so requests arriving together can't all pass before one is recorded.
 */
export class SponsorBook {
  private readonly recent: { address: Address; at: number }[] = [];
  private readonly flying = new Set<Address>();
  private readonly refused = new Set<Address>();
  private readonly limits: SponsorLimits;
  private readonly now: () => number;

  constructor(limits: SponsorLimits, now: () => number = Date.now) {
    this.limits = limits;
    this.now = now;
  }

  /** Reserves a slot for `address`; the release it returns gives the hourly slot back when `giveBack` is true. */
  admit(address: Address): (giveBack: boolean) => void {
    if (this.refused.has(address)) throw new RequestError('This address is no longer sponsored: an earlier batch of it reverted on-chain', 403);
    const now = this.now();
    while (this.recent.length && now - this.recent[0]!.at >= HOUR) this.recent.shift();
    if (this.flying.has(address)) throw new RequestError('A sponsored batch for this address is already in flight', 429);
    const mine = this.recent.filter((r) => r.address === address).length;
    if (mine >= this.limits.perAddressPerHour) {
      throw new RequestError('Too many sponsored transactions for this address this hour; try again later', 429, { retryAt: this.recent.find((r) => r.address === address)!.at + HOUR });
    }
    if (this.recent.length >= this.limits.perHour) {
      throw new RequestError('The sponsor is busy this hour; try again later', 429, { retryAt: this.recent[0]!.at + HOUR });
    }
    const entry = { address, at: now };
    this.recent.push(entry);
    this.flying.add(address);
    let done = false;
    return (giveBack: boolean) => {
      if (done) return;
      done = true;
      this.flying.delete(address);
      if (giveBack) {
        const i = this.recent.indexOf(entry);
        if (i >= 0) this.recent.splice(i, 1);
      }
    };
  }

  refuse(address: Address) {
    this.refused.add(address);
  }

  isRefused(address: Address) {
    return this.refused.has(address);
  }
}

/**
 * What the keeper may lose to sponsored batches paid on-chain (feeToken) that pass their simulation and then revert
 * or don't run: such a batch pays no fee, and the keeper's gas is gone. Refusing the address afterwards (SponsorBook)
 * does not bound it: fresh addresses cost nothing, the test USDC is free to mint, and a call can behave differently
 * on-chain than in a simulation (tx.gasprice, block number or time, a front-run by the address's own key). So each
 * such batch holds its worst-case gas cost here until it is mined, and what it actually lost stays counted for the
 * window; a batch that would go over is refused (503) and the gas account, which pays even for a revert, still works.
 */
export class LossBudget {
  private readonly lost: { at: number; wei: bigint }[] = [];
  private held = 0n;
  private readonly limits: { windowMs: number; wei: bigint }[];
  private readonly now: () => number;

  /** `limits`: the most wei lost per rolling window, e.g. [{ windowMs: hour, wei }, { windowMs: day, wei }]. */
  constructor(limits: { windowMs: number; wei: bigint }[], now: () => number = Date.now) {
    this.limits = limits;
    this.now = now;
  }

  /** What may still be held now, under every window. */
  room(): bigint {
    const now = this.now();
    const longest = Math.max(0, ...this.limits.map((l) => l.windowMs));
    while (this.lost.length && now - this.lost[0]!.at >= longest) this.lost.shift();
    let room: bigint | undefined;
    for (const l of this.limits) {
      const used = this.lost.reduce((sum, x) => (now - x.at < l.windowMs ? sum + x.wei : sum), 0n) + this.held;
      const left = l.wei > used ? l.wei - used : 0n;
      if (room === undefined || left < room) room = left;
    }
    return room ?? 0n;
  }

  /** Holds `worstWei` until the batch is settled; the release records what it actually lost (0n when it ran). */
  hold(worstWei: bigint): (lostWei: bigint) => void {
    if (worstWei > this.room()) {
      throw new RequestError(
        'Sponsored transactions paid in tokens are paused for a while: recent sponsored batches reverted on-chain. Try again later, or pay from the gas account',
        503,
      );
    }
    this.held += worstWei;
    let done = false;
    return (lostWei: bigint) => {
      if (done) return;
      done = true;
      this.held -= worstWei;
      if (lostWei > 0n) this.lost.push({ at: this.now(), wei: lostWei });
    };
  }
}
