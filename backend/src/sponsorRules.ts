// The sponsor's rules, apart from the chain: what a sponsored batch request looks like, its EIP-712 types and
// signature check, the fee math, and the per-address and global rate limits. Nothing here touches the chain or the
// keeper's key, so scripts/sponsor-dry-run.ts can run it with a fake clock. sponsor.ts does the chain work.
//
// A sponsored batch (SnapSubAccount.executeSigned, contracts/contracts/SnapSubAccount.sol): a sub-wallet (or any
// address delegated to SnapSubAccount with EIP-7702) signs a batch of calls; the backend sends it and pays the gas,
// so the address never needs BNB. The backend is paid either on-chain, from the address's own tokens (feeToken, at
// most maxFee, taken after the calls ran), or off-chain from the main account's gas account (feeToken zero, and a
// GasSponsor signature by the main key: gasBook.ts).
import {
  BaseError,
  ContractFunctionRevertedError,
  decodeErrorResult,
  getAddress,
  hashTypedData,
  isAddress,
  isHex,
  parseAbi,
  recoverAddress,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem';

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
  if (v.length > MAX_CALLS) throw new RequestError(`A batch has at most ${MAX_CALLS} calls`, 400, { code: 'too-many-calls', calls: v.length, maxCalls: MAX_CALLS });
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

/**
 * Most gas one sponsored batch may be charged for (its authorization included), unless SPONSOR_MAX_GAS says
 * otherwise. Sized for what the app sends as one batch: moving tokens back is about 1.1M per token inside a batch
 * (approve, wrap, setOperator, relay deposit), so 4 tokens (about 5.1M charged) fit. The worst case it holds against
 * the loss budget is 6M gas at the highest price the keeper may pay (about 0.0018 tBNB at 0.3 gwei).
 */
export const DEFAULT_MAX_GAS = 6_000_000n;

/** The gas cap from the environment's SPONSOR_MAX_GAS (a whole number), else DEFAULT_MAX_GAS. */
export function maxGasFrom(value: string | undefined): bigint {
  if (value === undefined || value.trim() === '') return DEFAULT_MAX_GAS;
  if (!/^[1-9][0-9]{0,11}$/.test(value.trim())) throw new Error(`SPONSOR_MAX_GAS must be a whole number of gas, not "${value}"`);
  return BigInt(value.trim());
}

/**
 * Refuses a batch charged more gas than the cap, with a machine-readable code so the app can split it between
 * whole groups of calls and ask again: 400 { code: 'too-much-gas', gas, maxGas } (numbers as decimal strings).
 */
export function checkGas(gas: bigint, maxGas: bigint): void {
  if (gas > maxGas) {
    throw new RequestError(`This batch would use about ${gas} gas; the sponsor pays at most ${maxGas}`, 400, {
      code: 'too-much-gas',
      gas: gas.toString(),
      maxGas: maxGas.toString(),
    });
  }
}

/**
 * A batch whose simulation failed: 400 { code: 'would-fail', call, reason }. `call` is the index of the call that
 * reverted (from 0), or null when it isn't one call's fault (the fee transfer, the batch's own checks). The message
 * keeps the form the apps' error mappers match: "The batch would fail: call N reverted: <reason>".
 */
export function wouldFail(text: string, call: number | null, extra: Record<string, unknown> = {}): RequestError {
  return new RequestError(`The batch would fail: ${text}`, 400, { code: 'would-fail', call, reason: text, ...extra });
}

/**
 * The first of `n` calls that makes a batch fail, given `fails(m)`: whether the first m calls alone fail. A batch
 * stops at its first failing call and undoes everything, so `fails` is false up to that call and true from it on;
 * a binary search finds it in at most log2(n) simulations. `fails(n)` is known to be true and isn't asked: when no
 * shorter prefix fails, the answer is the last call.
 */
export async function firstFailing(n: number, fails: (m: number) => Promise<boolean>): Promise<number> {
  let lo = 1;
  let hi = n;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (await fails(mid)) hi = mid;
    else lo = mid + 1;
  }
  return lo - 1;
}

// ---------------------------------------------------------------- simulation errors

/** The short message of an error (a full viem error carries the RPC URL, which may hold a key, and request bodies). */
const shortReason = (error: unknown) => (error as { shortMessage?: string }).shortMessage ?? (error instanceof Error ? error.message : String(error));

const callErrors = parseAbi([
  'error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)',
  'error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)',
  'error ERC20InvalidReceiver(address receiver)',
  'error SafeERC20FailedOperation(address token)',
  'error OnlySelf()',
  'error ReentrancyGuardReentrantCall()',
  // OpenZeppelin Address, which execute() (the quote's simulation) calls through: errors of a call it made.
  'error FailedCall()',
  'error AddressEmptyCode(address target)',
  'error InsufficientBalance(uint256 balance, uint256 needed)',
]);

/**
 * Why a simulation failed. `revert`: the node said the batch reverts (false: the node failed or was unreachable,
 * which says nothing about the batch). `call`: the call at fault when the error names it (SnapSubAccount's CallFailed
 * and NoCode carry the index; execute(), which quotes run, passes a call's error on without it). `text`: readable.
 */
export function failureOf(error: unknown): { text: string; call: number | null; revert: boolean; errorName?: string } {
  const revert = error instanceof BaseError ? (error.walk((e) => e instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null) : null;
  if (!revert) return { text: shortReason(error), call: null, revert: false };
  const d = revert.data;
  const show = (args: readonly unknown[] | undefined) => (args?.length ? `(${args.map((a) => String(a)).join(', ')})` : '');
  const decode = (data: Hex) => {
    try {
      // Error(string) and Panic(uint256) are decoded without being in the ABI.
      const e = decodeErrorResult({ abi: callErrors, data }) as { errorName: string; args?: readonly unknown[] };
      return e.errorName === 'Error' ? String(e.args?.[0]) : `${e.errorName}${show(e.args)}`;
    } catch {
      return undefined;
    }
  };
  if (d?.errorName === 'CallFailed') {
    const [index, inner] = d.args as readonly [bigint, Hex];
    const call = Number(index);
    if (inner === '0x') return { text: `call ${call} reverted without a reason (or ran out of BNB for its value)`, call, revert: true };
    return { text: `call ${call} reverted: ${decode(inner) ?? `(${inner.slice(0, 10)})`}`, call, revert: true };
  }
  if (d?.errorName === 'NoCode') {
    const [index, target] = d.args as readonly [bigint, Address];
    return { text: `call ${index} reverted: no contract at ${target}`, call: Number(index), revert: true };
  }
  if (d && (d.errorName === 'Error' || d.errorName === 'Panic')) return { text: revert.reason ?? `${d.errorName}${show(d.args)}`, call: null, revert: true };
  if (d) return { text: `${d.errorName}${show(d.args)}`, call: null, revert: true, errorName: d.errorName };
  if (revert.reason) return { text: revert.reason, call: null, revert: true };
  // An error from deeper down passed on as it was: a call's under execute(), or a fee transfer the token refused.
  if (revert.raw) return { text: decode(revert.raw) ?? `reverted (${revert.raw.slice(0, 10)})`, call: null, revert: true };
  return { text: 'reverted without a reason', call: null, revert: true };
}


// ---------------------------------------------------------------- limits

/** When a request refused because the address has a batch in flight may try again. */
export const IN_FLIGHT_RETRY_MS = 10_000;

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
    if (this.refused.has(address)) throw new RequestError('This address is no longer sponsored: an earlier batch of it reverted on-chain', 403, { code: 'refused' });
    const now = this.now();
    while (this.recent.length && now - this.recent[0]!.at >= HOUR) this.recent.shift();
    // retryAt here is a guess: a batch is answered once it is mined, a few seconds on BNB testnet.
    if (this.flying.has(address)) throw new RequestError('A sponsored batch for this address is already in flight', 429, { code: 'in-flight', retryAt: now + IN_FLIGHT_RETRY_MS });
    const mine = this.recent.filter((r) => r.address === address).length;
    if (mine >= this.limits.perAddressPerHour) {
      throw new RequestError('Too many sponsored transactions for this address this hour; try again later', 429, {
        code: 'rate-limited',
        retryAt: this.recent.find((r) => r.address === address)!.at + HOUR,
      });
    }
    if (this.recent.length >= this.limits.perHour) {
      throw new RequestError('The sponsor is busy this hour; try again later', 429, { code: 'rate-limited', retryAt: this.recent[0]!.at + HOUR });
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
        { code: 'loss-budget' },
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
