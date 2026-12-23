// The gas station's bookkeeping: request parsing and signature checks, prepaid balances in micro-USD, drip nonces,
// rate limits, idempotent top-ups and the price math. Nothing here touches the chain or the keeper's key, so
// scripts/gas-dry-run.ts can run it with a fake clock. Requests may arrive through the Nym mixnet, so the limits
// never look at IP addresses: they are per main account and global.
//
// A wallet's gas account is keyed by its MAIN address. Its owner tops it up with a confidential cUSDC transfer to
// the station (the keeper address) and spends it on "drips": the station sends test BNB to any address the main
// key names (a sub-wallet, a receive address, the main account itself) and debits what that BNB and the transfer's
// gas cost at the oracle BNB price, plus a fee. Requests to read or spend are EIP-712 signed by the main key.
//
// An "advance" is the one way in for a wallet with no BNB anywhere: its main account can't pay the gas of the very
// top-up that would fund its gas account. The station sends the main account a little BNB (GasAdvance, signed by
// main) and books what it cost as DEBT on that gas account; the next credited top-up pays the debt first. One per
// main per 24 hours, none while one is unpaid, and a global hourly count and daily tBNB share.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { getAddress, isAddress, isAddressEqual, isHex, recoverTypedDataAddress, type Address, type Hex } from 'viem';

import { RequestError } from './errors.ts';
import { parseUint } from './guards.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ZERO = '0x0000000000000000000000000000000000000000';

/** EIP-712 domain of every gas station signature (no verifying contract: the station is an account, not code). */
export const GAS_DOMAIN = { name: 'SNAP Gas Station', version: '1', chainId: 97 } as const;
export const GAS_TYPES = {
  /** Reading one's own gas account. `ts` is a unix time in seconds, accepted within ACCOUNT_SIGNATURE_WINDOW_S. */
  GasAccount: [
    { name: 'main', type: 'address' },
    { name: 'ts', type: 'uint256' },
  ],
  /** One drip: bring `to` up to `wantWei` test BNB, paid from main's gas account. `deadline` in unix seconds. */
  GasDrip: [
    { name: 'main', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'wantWei', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
  /**
   * One advance: send main `wantWei` test BNB now, booked as debt on main's gas account (POST /gas/advance).
   * `nonce` shares the GasDrip nonce space; `deadline` in unix seconds.
   */
  GasAdvance: [
    { name: 'main', type: 'address' },
    { name: 'wantWei', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;

/**
 * The gas account's signature for a sponsored batch (sponsor.ts), kept apart from GAS_TYPES while the wallet core's
 * copy of GAS_TYPES (utils/src/gas.ts) doesn't have it yet; same domain.
 */
export const GAS_SPONSOR_TYPES = {
  /**
   * Paying, from main's gas account, the network fee of one sponsored batch (POST /sponsor/execute) that `account`
   * signed: `batch` is that batch's EIP-712 digest (SnapSubAccount.batchDigest), so this covers that batch alone.
   * `maxCost` in micro-USD; `nonce` shares the GasDrip nonce space; `deadline` in unix seconds.
   */
  GasSponsor: [
    { name: 'main', type: 'address' },
    { name: 'account', type: 'address' },
    { name: 'batch', type: 'bytes32' },
    { name: 'maxCost', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;

/** How far a GasAccount signature's `ts` may be from now, either way. */
export const ACCOUNT_SIGNATURE_WINDOW_S = 300;
/** Latest deadline a drip may carry (from now): used nonces are kept until their deadline, so this bounds them. */
export const MAX_DRIP_DEADLINE_S = 1_800;

export interface GasLimits {
  /** Drips per main account per rolling hour. */
  perMainPerHour: number;
  /** Drips per rolling hour, all accounts together. */
  perHour: number;
  /** Test BNB (wei) sent per rolling day, all accounts together: the keeper's tBNB is finite. */
  weiPerDay: bigint;
  /** History entries kept per account (newest first). */
  historyMax: number;
  /** Advances per rolling hour, all accounts together (each main may have one per rolling day). */
  advancesPerHour: number;
  /** Test BNB (wei) advances may send per rolling day, all together (also counted in weiPerDay). */
  advanceWeiPerDay: bigint;
}

export const DEFAULT_GAS_LIMITS: GasLimits = {
  perMainPerHour: 30,
  perHour: 300,
  weiPerDay: 5n * 10n ** 17n,
  historyMax: 200,
  advancesPerHour: 30,
  advanceWeiPerDay: 15n * 10n ** 16n,
};

export interface GasEntry {
  /** ms since epoch. */
  at: number;
  /**
   * 'sponsor': the network fee of a sponsored batch (the address never got BNB; `sentWei` is 0). 'advance': BNB sent
   * to the main account itself, `amount` taken from the balance and, past it, booked as debt.
   */
  kind: 'topup' | 'drip' | 'sponsor' | 'advance';
  /** micro-USD credited (top-up) or debited (drip, sponsor, advance), decimal string. */
  amount: string;
  /** Top-ups: the part of `amount` that paid debt first (absent when there was none), decimal string. */
  repaid?: string;
  /** Drips: the address that got the BNB. Sponsored batches: the address whose batch was paid for. */
  to?: Address;
  /** Drips: wei sent, decimal string. */
  sentWei?: string;
  hash: Hex;
}

export interface GasAccountView {
  /** micro-USD, decimal string. */
  balance: string;
  /** micro-USD owed for an advance, paid first from the next top-up; decimal string ('0' when none). */
  debt: string;
  history: GasEntry[];
}

interface AccountRecord {
  balance: bigint;
  /** Never above 0 while balance is: an advance takes the balance first, a top-up pays the debt first. */
  debt: bigint;
  history: GasEntry[];
}

/** What gets written to disk. Numbers that may exceed 2^53 are decimal strings. */
interface GasFile {
  version: 1;
  accounts: Record<string, { balance: string; debt?: string; history: GasEntry[] }>;
  /** Top-up transactions already credited: hash -> main, amount (micro-USD), when. */
  credited: Record<string, { main: Address; amount: string; at: number }>;
  /** Drip nonces used, per main: nonce -> its deadline (unix seconds), so they can be forgotten once expired. */
  nonces: Record<string, Record<string, number>>;
  /** tBNB sent in the last day (ms, wei), so the daily budget survives a restart. Absent in older books. */
  sent?: { at: number; wei: string }[];
  /** Advances admitted in the last day (main, ms, wei sent), for their limits. Absent in older books. */
  advances?: { main: Address; at: number; wei: string }[];
}

/** A drip admitted by `admitDrip`: holds its rate-limit slots, its nonce, and (after `hold`) part of the balance. */
export interface DripTicket {
  main: Address;
  nonce: string;
  deadline: number;
  admittedAt: number;
  held: bigint;
  /** tBNB (wei) this drip holds of the daily budget (checkBudget), until it settles or is cancelled. */
  wei: bigint;
  done: boolean;
  /** Absent for drips and sponsored batches. */
  kind?: 'advance';
}

// ---------------------------------------------------------------- price math

/** Rounds a positive quotient up. */
const ceilDiv = (a: bigint, b: bigint) => (a === 0n ? 0n : (a + b - 1n) / b);

/** micro-USD worth of `wei` at `bnbUsd8` (USD per BNB, 8 decimals), rounded up. */
export const weiToMicroUsd = (wei: bigint, bnbUsd8: bigint) => ceilDiv(wei * bnbUsd8, 10n ** 20n);

/**
 * What a drip costs the gas account, in micro-USD: the BNB sent plus the transfer's gas, at the oracle BNB price,
 * plus `feeBps` of that (rounded up, so the station never charges less than it pays).
 */
export function dripCost(sentWei: bigint, gasWei: bigint, bnbUsd8: bigint, feeBps: number): bigint {
  if (sentWei < 0n || gasWei < 0n || bnbUsd8 <= 0n) throw new Error('dripCost: bad input');
  const base = weiToMicroUsd(sentWei + gasWei, bnbUsd8);
  return base + ceilDiv(base * BigInt(feeBps), 10_000n);
}

/** What a drip must send for `target` to hold `wantWei`: nothing when it already does. */
export const shortfall = (wantWei: bigint, targetBalance: bigint) => (wantWei > targetBalance ? wantWei - targetBalance : 0n);

/** Whether the keeper can send `sendWei` plus at most `gasWei` of gas and still keep `reserve` for price posts. */
export const reserveAllows = (keeperBalance: bigint, reserve: bigint, sendWei: bigint, gasWei: bigint) => keeperBalance >= reserve + sendWei + gasWei;

// ---------------------------------------------------------------- requests

const addressField = (v: unknown, what: string): Address => {
  if (typeof v !== 'string' || !isAddress(v, { strict: false })) throw new RequestError(`Malformed ${what}`);
  return getAddress(v);
};
const signatureField = (v: unknown): Hex => {
  if (typeof v !== 'string' || !isHex(v) || (v.length !== 132 && v.length !== 130)) throw new RequestError('Malformed signature');
  return v;
};
const hashField = (v: unknown): Hex => {
  if (typeof v !== 'string' || !isHex(v) || v.length !== 66) throw new RequestError('Malformed transaction hash');
  return v.toLowerCase() as Hex;
};

export interface AccountRequest {
  main: Address;
  ts: bigint;
  signature: Hex;
}

export function parseAccountRequest(body: unknown): AccountRequest {
  const b = body as Record<string, unknown> | null;
  if (!b || typeof b !== 'object') throw new RequestError('Send { main, ts, signature }');
  return { main: addressField(b.main, 'main address'), ts: parseUint(b.ts, 'ts'), signature: signatureField(b.signature) };
}

/** Checks a GasAccount signature: by `main`, with `ts` within 5 minutes of `nowMs`. Returns main. */
export async function verifyAccountRequest(req: AccountRequest, nowMs: number): Promise<Address> {
  const now = BigInt(Math.floor(nowMs / 1000));
  const window = BigInt(ACCOUNT_SIGNATURE_WINDOW_S);
  if (req.ts > now + window || req.ts + window < now) throw new RequestError('Signature expired: sign again (ts must be within 5 minutes)', 401);
  await expectSigner(req.main, req.signature, { primaryType: 'GasAccount', message: { main: req.main, ts: req.ts } });
  return req.main;
}

export interface TopUpRequest {
  main: Address;
  hash: Hex;
  /** Optional GasAccount signature: with it, the reply carries the balance and what was credited. */
  auth?: AccountRequest;
}

export function parseTopUpRequest(body: unknown): TopUpRequest {
  const b = body as Record<string, unknown> | null;
  if (!b || typeof b !== 'object') throw new RequestError('Send { main, hash }');
  const main = addressField(b.main, 'main address');
  const hash = hashField(b.hash);
  const auth = b.signature !== undefined ? { main, ts: parseUint(b.ts, 'ts'), signature: signatureField(b.signature) } : undefined;
  return { main, hash, ...(auth ? { auth } : {}) };
}

export interface DripRequest {
  main: Address;
  to: Address;
  wantWei: bigint;
  nonce: bigint;
  deadline: bigint;
  signature: Hex;
}

/**
 * Reads a drip request and checks what needs no signature or chain: addresses (not zero, not the station), the
 * amount (1 wei to `maxDripWei`) and the deadline (not past, at most 30 minutes ahead).
 */
export function parseDripRequest(body: unknown, station: Address, maxDripWei: bigint, nowMs: number): DripRequest {
  const b = body as Record<string, unknown> | null;
  if (!b || typeof b !== 'object') throw new RequestError('Send { main, to, wantWei, nonce, deadline, signature }');
  const main = addressField(b.main, 'main address');
  const to = addressField(b.to, 'recipient');
  if (to === ZERO || isAddressEqual(to, station)) throw new RequestError('Not that recipient');
  const wantWei = parseUint(b.wantWei, 'wantWei');
  if (wantWei === 0n) throw new RequestError('wantWei must be above 0');
  if (wantWei > maxDripWei) throw new RequestError(`The gas station sends at most ${maxDripWei} wei per drip`, 400, { maxDripWei });
  const nonce = parseUint(b.nonce, 'nonce');
  const deadline = parseUint(b.deadline, 'deadline');
  const now = BigInt(Math.floor(nowMs / 1000));
  if (deadline < now) throw new RequestError('Drip expired: sign again', 401);
  if (deadline > now + BigInt(MAX_DRIP_DEADLINE_S)) throw new RequestError('Deadline too far ahead (30 minutes at most)');
  return { main, to, wantWei, nonce, deadline, signature: signatureField(b.signature) };
}

export async function verifyDripRequest(req: DripRequest): Promise<void> {
  await expectSigner(req.main, req.signature, {
    primaryType: 'GasDrip',
    message: { main: req.main, to: req.to, wantWei: req.wantWei, nonce: req.nonce, deadline: req.deadline },
  });
}

export interface AdvanceRequest {
  main: Address;
  wantWei: bigint;
  nonce: bigint;
  deadline: bigint;
  signature: Hex;
}

/** Why an advance is refused (402, code 'not-eligible'): the `reason` field of the reply. */
export type AdvanceRefusal = 'over-max' | 'has-bnb' | 'gas-account-covers';

const notEligible = (reason: AdvanceRefusal, message: string, details: Record<string, unknown> = {}) =>
  new RequestError(message, 402, { code: 'not-eligible', reason, ...details });

/**
 * Reads an advance request and checks what needs no signature or chain: the main address (not zero, not the
 * station), the amount (above 0, at most `maxWei`: 402 'over-max') and the deadline (not past, at most 30 minutes).
 */
export function parseAdvanceRequest(body: unknown, station: Address, maxWei: bigint, nowMs: number): AdvanceRequest {
  const b = body as Record<string, unknown> | null;
  if (!b || typeof b !== 'object') throw new RequestError('Send { main, wantWei, nonce, deadline, signature }');
  const main = addressField(b.main, 'main address');
  if (main === ZERO || isAddressEqual(main, station)) throw new RequestError('Not that account');
  const wantWei = parseUint(b.wantWei, 'wantWei');
  if (wantWei === 0n) throw new RequestError('wantWei must be above 0');
  if (wantWei > maxWei) throw notEligible('over-max', `The gas station advances at most ${maxWei} wei`, { maxWei: maxWei.toString() });
  const nonce = parseUint(b.nonce, 'nonce');
  const deadline = parseUint(b.deadline, 'deadline');
  const now = BigInt(Math.floor(nowMs / 1000));
  if (deadline < now) throw new RequestError('Advance expired: sign again', 401);
  if (deadline > now + BigInt(MAX_DRIP_DEADLINE_S)) throw new RequestError('Deadline too far ahead (30 minutes at most)');
  return { main, wantWei, nonce, deadline, signature: signatureField(b.signature) };
}

export async function verifyAdvanceRequest(req: AdvanceRequest): Promise<void> {
  await expectSigner(req.main, req.signature, {
    primaryType: 'GasAdvance',
    message: { main: req.main, wantWei: req.wantWei, nonce: req.nonce, deadline: req.deadline },
  });
}

/**
 * Refuses (402 'not-eligible') an advance the wallet doesn't need: main already holds `wantWei`, or its gas account
 * (`available`, micro-USD) covers `dripCost` (what a drip of the same BNB would cost): then a drip is the way.
 */
export function checkAdvanceNeeded(a: { wantWei: bigint; mainWei: bigint; available: bigint; dripCost: bigint }) {
  if (a.mainWei >= a.wantWei) throw notEligible('has-bnb', 'Your main account already has enough BNB for this', { balanceWei: a.mainWei.toString() });
  if (a.available >= a.dripCost) {
    throw notEligible('gas-account-covers', 'Your gas account covers this: ask for a network fee top-up (drip) instead', { balance: a.available.toString(), cost: a.dripCost.toString() });
  }
}

export interface SponsorPayment {
  main: Address;
  /** The address whose batch it pays for. */
  account: Address;
  /** The batch's EIP-712 digest. */
  batch: Hex;
  /** micro-USD. */
  maxCost: bigint;
  nonce: bigint;
  deadline: bigint;
  signature: Hex;
}

/**
 * Reads the gas-account part of a sponsored batch ({ main, maxCost, nonce, deadline, signature }) for `account`'s
 * batch `batch` (digest), checking what needs no signature: the deadline (not past, at most 30 minutes ahead).
 */
export function parseSponsorPayment(v: unknown, account: Address, batch: Hex, nowMs: number): SponsorPayment {
  const b = v as Record<string, unknown> | null;
  if (!b || typeof b !== 'object') throw new RequestError('Send gasAccount: { main, maxCost, nonce, deadline, signature }');
  const main = addressField(b.main, 'main address');
  const maxCost = parseUint(b.maxCost, 'maxCost');
  const nonce = parseUint(b.nonce, 'nonce');
  const deadline = parseUint(b.deadline, 'deadline');
  const now = BigInt(Math.floor(nowMs / 1000));
  if (deadline < now) throw new RequestError('Gas account payment expired: sign again', 401);
  if (deadline > now + BigInt(MAX_DRIP_DEADLINE_S)) throw new RequestError('Deadline too far ahead (30 minutes at most)');
  return { main, account, batch, maxCost, nonce, deadline, signature: signatureField(b.signature) };
}

export async function verifySponsorPayment(p: SponsorPayment): Promise<void> {
  await expectSigner(p.main, p.signature, {
    primaryType: 'GasSponsor',
    message: { main: p.main, account: p.account, batch: p.batch, maxCost: p.maxCost, nonce: p.nonce, deadline: p.deadline },
  });
}

type Typed =
  | { primaryType: 'GasAccount'; message: { main: Address; ts: bigint } }
  | { primaryType: 'GasDrip'; message: { main: Address; to: Address; wantWei: bigint; nonce: bigint; deadline: bigint } }
  | { primaryType: 'GasAdvance'; message: { main: Address; wantWei: bigint; nonce: bigint; deadline: bigint } }
  | { primaryType: 'GasSponsor'; message: { main: Address; account: Address; batch: Hex; maxCost: bigint; nonce: bigint; deadline: bigint } };

async function expectSigner(main: Address, signature: Hex, typed: Typed) {
  let signer: Address;
  try {
    signer = await recoverTypedDataAddress({ domain: GAS_DOMAIN, types: { ...GAS_TYPES, ...GAS_SPONSOR_TYPES }, signature, ...typed } as never);
  } catch {
    throw new RequestError('Bad signature', 401);
  }
  if (!isAddressEqual(signer, main)) throw new RequestError('Bad signature: not signed by this main account', 401);
}

// ---------------------------------------------------------------- the book

/**
 * Balances, credited top-ups, used nonces and the rate-limit windows. Every check and reservation is synchronous,
 * so requests arriving together can't all pass before one of them is recorded. `save` gets the whole book as
 * JSON after every change that must survive a restart (a credit, a debit).
 */
export class GasBook {
  private readonly accounts = new Map<Address, AccountRecord>();
  private readonly credited = new Map<Hex, { main: Address; amount: bigint; at: number }>();
  private readonly nonces = new Map<Address, Map<string, number>>();
  /** Top-up hashes being verified now. */
  private readonly verifying = new Set<Hex>();
  /** Drip admissions in the last hour (main, when), and wei sent in the last day. */
  private readonly recent: { main: Address; at: number }[] = [];
  private readonly sentWei: { at: number; wei: bigint }[] = [];
  /** Advances admitted in the last day (main, when, wei sent once settled). */
  private readonly advances: { main: Address; at: number; wei: bigint }[] = [];
  /** Mains with a drip in flight, and what their in-flight drips hold. */
  private readonly flying = new Map<Address, DripTicket>();
  private readonly limits: GasLimits;
  private readonly now: () => number;
  private readonly save?: (json: string) => void;

  constructor(opts: { limits?: Partial<GasLimits>; now?: () => number; save?: (json: string) => void; data?: string } = {}) {
    this.limits = { ...DEFAULT_GAS_LIMITS, ...opts.limits };
    this.now = opts.now ?? Date.now;
    this.save = opts.save;
    if (opts.data !== undefined) this.load(opts.data);
  }

  // ---- balances

  balance(main: Address): bigint {
    return this.accounts.get(main)?.balance ?? 0n;
  }

  /** Balance minus what an in-flight drip holds. */
  available(main: Address): bigint {
    return this.balance(main) - (this.flying.get(main)?.held ?? 0n);
  }

  /** micro-USD owed for an advance. */
  debt(main: Address): bigint {
    return this.accounts.get(main)?.debt ?? 0n;
  }

  view(main: Address): GasAccountView {
    const a = this.accounts.get(main);
    return { balance: (a?.balance ?? 0n).toString(), debt: (a?.debt ?? 0n).toString(), history: a ? a.history.map((e) => ({ ...e })) : [] };
  }

  private account(main: Address): AccountRecord {
    let a = this.accounts.get(main);
    if (!a) this.accounts.set(main, (a = { balance: 0n, debt: 0n, history: [] }));
    return a;
  }

  private record(a: AccountRecord, entry: GasEntry) {
    a.history.unshift(entry);
    if (a.history.length > this.limits.historyMax) a.history.length = this.limits.historyMax;
  }

  // ---- top-ups

  /** The credit already made for this transaction, if any. */
  creditOf(hash: Hex): { main: Address; amount: bigint; at: number } | undefined {
    return this.credited.get(hash.toLowerCase() as Hex);
  }

  /**
   * Reserves a top-up hash for verification: throws 409 while another request verifies it. The returned release
   * may be called twice. (A hash already credited is the caller's to check first, with `creditOf`.)
   */
  beginTopUp(hash: Hex): () => void {
    const h = hash.toLowerCase() as Hex;
    if (this.verifying.has(h)) throw new RequestError('This top-up is being checked already; try again in a moment', 409);
    this.verifying.add(h);
    let left = false;
    return () => {
      if (left) return;
      left = true;
      this.verifying.delete(h);
    };
  }

  /**
   * Credits a verified top-up once: a hash already credited (to anyone) credits nothing. It pays any debt (an
   * advance) first; only the rest reaches the balance. `repaid` is what went to the debt.
   */
  credit(main: Address, hash: Hex, amount: bigint): { credited: boolean; amount: bigint; repaid: bigint } {
    const h = hash.toLowerCase() as Hex;
    const before = this.credited.get(h);
    if (before) return { credited: false, amount: before.amount, repaid: 0n };
    if (amount < 0n) throw new Error('credit: negative amount');
    const at = this.now();
    this.credited.set(h, { main, amount, at });
    const a = this.account(main);
    const repaid = a.debt < amount ? a.debt : amount;
    a.debt -= repaid;
    a.balance += amount - repaid;
    this.record(a, { at, kind: 'topup', amount: amount.toString(), ...(repaid > 0n ? { repaid: repaid.toString() } : {}), hash: h });
    this.persist();
    return { credited: true, amount, repaid };
  }

  // ---- drips

  /**
   * Admits a drip whose signature was checked: refuses a used nonce, a second drip in flight for the same main,
   * and anything past the hourly limits. Reserves the nonce and the slots at once. The nonce is spent for good (and
   * saved at once, so a restart can't bring it back): a signed drip is used once, whatever happens to it, so nobody
   * who saw it can fire it again later. `cancel` gives back the hourly slot when nothing was sent.
   */
  admitDrip(main: Address, nonce: bigint, deadline: bigint): DripTicket {
    const now = this.now();
    this.prune();
    const key = nonce.toString();
    if (this.nonces.get(main)?.has(key)) throw new RequestError('This drip was already used (nonce): sign a new one', 409);
    if (this.flying.has(main)) throw new RequestError('A drip for this account is already in flight', 429);
    const mine = this.recent.filter((r) => r.main === main).length;
    if (mine >= this.limits.perMainPerHour) {
      throw new RequestError('Too many network fee top-ups for this account this hour; try again later', 429, { retryAt: this.recent.find((r) => r.main === main)!.at + HOUR });
    }
    if (this.recent.length >= this.limits.perHour) {
      throw new RequestError('The gas station is busy this hour; try again later', 429, { retryAt: this.recent[0]!.at + HOUR });
    }
    const ticket: DripTicket = { main, nonce: key, deadline: Number(deadline), admittedAt: now, held: 0n, wei: 0n, done: false };
    let used = this.nonces.get(main);
    if (!used) this.nonces.set(main, (used = new Map()));
    used.set(key, ticket.deadline);
    this.recent.push({ main, at: now });
    this.flying.set(main, ticket);
    this.persist();
    return ticket;
  }

  // ---- advances

  /**
   * Admits an advance whose signature was checked, like admitDrip (the same nonce space, and one drip or advance per
   * main in flight), refusing: a used nonce (409), an unpaid advance (409 'advance-outstanding'), a second advance for
   * the same main within a day or more than `advancesPerHour` overall (429 'rate-limited', with `retryAt` in ms).
   * Whether the wallet needs it (checkAdvanceNeeded) is the caller's to check, with the chain's numbers.
   */
  admitAdvance(main: Address, nonce: bigint, deadline: bigint): DripTicket {
    const now = this.now();
    this.prune();
    const key = nonce.toString();
    if (this.nonces.get(main)?.has(key)) throw new RequestError('This request was already used (nonce): sign a new one', 409, { code: 'nonce-used' });
    const flying = this.flying.get(main);
    if (this.debt(main) > 0n || flying?.kind === 'advance') {
      throw new RequestError('An advance for this account is still unpaid: top up your gas account first', 409, { code: 'advance-outstanding', debt: this.debt(main).toString() });
    }
    if (flying) throw new RequestError('A network fee top-up for this account is in flight; try again in a moment', 429, { code: 'rate-limited', retryAt: now + 30_000 });
    const mine = this.advances.find((x) => x.main === main);
    if (mine) throw new RequestError('This account had an advance in the last 24 hours; try again later', 429, { code: 'rate-limited', retryAt: mine.at + DAY });
    const lastHour = this.advances.filter((x) => now - x.at < HOUR);
    if (lastHour.length >= this.limits.advancesPerHour) {
      throw new RequestError('The gas station has made its advances for this hour; try again later', 429, { code: 'rate-limited', retryAt: lastHour[0]!.at + HOUR });
    }
    const ticket: DripTicket = { main, nonce: key, deadline: Number(deadline), admittedAt: now, held: 0n, wei: 0n, done: false, kind: 'advance' };
    let used = this.nonces.get(main);
    if (!used) this.nonces.set(main, (used = new Map()));
    used.set(key, ticket.deadline);
    this.advances.push({ main, at: now, wei: 0n });
    this.flying.set(main, ticket);
    this.persist();
    return ticket;
  }

  /**
   * Room left in the daily tBNB share of advances, in wei. An advance in flight counts through its slot, which holds
   * what it may send from checkBudget on (saved, so a restart mid-send can't hand that share out again).
   */
  advanceRoom(): bigint {
    this.prune();
    const used = this.advances.reduce((s, x) => s + x.wei, 0n);
    return used >= this.limits.advanceWeiPerDay ? 0n : this.limits.advanceWeiPerDay - used;
  }

  /**
   * An advance went out (or reverted, `sentWei` 0, its gas still paid): its cost comes from the balance first, and
   * the rest is booked as debt. Returns the debt after it.
   */
  settleAdvance(ticket: DripTicket, r: { cost: bigint; sentWei: bigint; hash: Hex }): bigint {
    this.live(ticket);
    if (ticket.kind !== 'advance') throw new Error('Not an advance');
    if (r.cost < 0n || r.sentWei < 0n) throw new Error('settleAdvance: negative amount');
    const a = this.account(ticket.main);
    const fromBalance = a.balance > 0n ? (a.balance < r.cost ? a.balance : r.cost) : 0n;
    a.balance -= fromBalance;
    a.debt += r.cost - fromBalance;
    const at = this.now();
    this.record(a, { at, kind: 'advance', amount: r.cost.toString(), to: ticket.main, sentWei: r.sentWei.toString(), hash: r.hash.toLowerCase() as Hex });
    if (r.sentWei > 0n) this.sentWei.push({ at, wei: r.sentWei });
    const slot = this.advances.find((x) => x.main === ticket.main && x.at === ticket.admittedAt);
    if (slot) slot.wei = r.sentWei;
    this.finish(ticket);
    this.persist();
    return a.debt;
  }

  /** Holds the most a drip can cost from the account (402 when the account can't cover it). */
  hold(ticket: DripTicket, amount: bigint) {
    this.live(ticket);
    const available = this.balance(ticket.main) - ticket.held;
    if (available < amount) {
      throw new RequestError('Your gas account is too low for this network fee: top up your gas account or add BNB', 402, {
        code: 'gas-account-low',
        balance: this.balance(ticket.main).toString(),
        cost: amount.toString(),
      });
    }
    ticket.held += amount;
  }

  /** Room left in the global daily tBNB budget, in wei: what was sent in the last day and what drips in flight hold. */
  budgetRoom(): bigint {
    this.prune();
    let used = this.sentWei.reduce((s, x) => s + x.wei, 0n);
    for (const t of this.flying.values()) used += t.wei;
    return used >= this.limits.weiPerDay ? 0n : this.limits.weiPerDay - used;
  }

  /**
   * Refuses (503) a drip of `wei` past the daily budget. With its ticket, the drip holds that much of the budget
   * until it ends, so drips checked at the same time can't together send more than the budget allows.
   */
  checkBudget(wei: bigint, ticket?: DripTicket) {
    if (ticket) this.live(ticket);
    if (wei > this.budgetRoom()) throw new RequestError('The gas station has sent its share of test BNB for today; try again later', 503);
    if (ticket?.kind === 'advance' && wei > this.advanceRoom()) {
      throw new RequestError('The gas station has made its share of advances for today; try again later', 503, { code: 'off' });
    }
    if (ticket) ticket.wei += wei;
    if (ticket?.kind === 'advance') {
      const slot = this.advances.find((x) => x.main === ticket.main && x.at === ticket.admittedAt);
      if (slot) slot.wei = ticket.wei;
      this.persist();
    }
  }

  /**
   * A drip (or a sponsored batch, `kind` 'sponsor') went out: debits its cost (never more than it held, when it
   * held), records it, frees the account.
   */
  settle(ticket: DripTicket, r: { cost: bigint; sentWei: bigint; to: Address; hash: Hex }, kind: 'drip' | 'sponsor' = 'drip'): bigint {
    this.live(ticket);
    if (ticket.kind === 'advance') throw new Error('An advance settles with settleAdvance');
    const cost = ticket.held > 0n && r.cost > ticket.held ? ticket.held : r.cost;
    const a = this.account(ticket.main);
    a.balance -= cost;
    const at = this.now();
    this.record(a, { at, kind, amount: cost.toString(), to: r.to, sentWei: r.sentWei.toString(), hash: r.hash.toLowerCase() as Hex });
    if (r.sentWei > 0n) this.sentWei.push({ at, wei: r.sentWei });
    this.finish(ticket);
    this.persist();
    return cost;
  }

  /**
   * A drip (or advance) ended without a debit. `sent: false` (nothing reached the network, or nothing was needed)
   * gives back its hourly slot (an advance's daily one); `sent: true` (it may yet land) keeps it. The nonce stays
   * spent either way (admitDrip).
   */
  cancel(ticket: DripTicket, sent: boolean) {
    if (ticket.done) return;
    if (!sent) {
      const list = ticket.kind === 'advance' ? this.advances : this.recent;
      const i = list.findIndex((r) => r.main === ticket.main && r.at === ticket.admittedAt);
      if (i >= 0) list.splice(i, 1);
      if (ticket.kind === 'advance') this.persist();
    } else if (ticket.kind === 'advance') {
      // It may land unbooked: its daily slot keeps the most it could have sent, against the advances' share.
      const slot = this.advances.find((x) => x.main === ticket.main && x.at === ticket.admittedAt);
      if (slot) slot.wei = ticket.wei;
      this.persist();
    }
    this.finish(ticket);
  }

  private live(ticket: DripTicket) {
    if (ticket.done || this.flying.get(ticket.main) !== ticket) throw new Error('This drip already ended');
  }

  private finish(ticket: DripTicket) {
    ticket.done = true;
    ticket.held = 0n;
    ticket.wei = 0n;
    if (this.flying.get(ticket.main) === ticket) this.flying.delete(ticket.main);
  }

  /** Forgets hour-old admissions, day-old sends, and nonces whose deadline passed (they can't be replayed anyway). */
  prune() {
    const now = this.now();
    while (this.recent.length && now - this.recent[0]!.at >= HOUR) this.recent.shift();
    while (this.sentWei.length && now - this.sentWei[0]!.at >= DAY) this.sentWei.shift();
    while (this.advances.length && now - this.advances[0]!.at >= DAY) this.advances.shift();
    const nowS = Math.floor(now / 1000);
    for (const [main, used] of this.nonces) {
      for (const [nonce, deadline] of used) if (deadline < nowS) used.delete(nonce);
      if (used.size === 0) this.nonces.delete(main);
    }
  }

  // ---- persistence

  toJSON(): string {
    this.prune();
    const file: GasFile = {
      version: 1,
      accounts: {},
      credited: {},
      nonces: {},
      sent: this.sentWei.map((x) => ({ at: x.at, wei: x.wei.toString() })),
      advances: this.advances.map((x) => ({ main: x.main, at: x.at, wei: x.wei.toString() })),
    };
    for (const [main, a] of this.accounts) {
      file.accounts[main] = { balance: a.balance.toString(), ...(a.debt > 0n ? { debt: a.debt.toString() } : {}), history: a.history };
    }
    for (const [hash, c] of this.credited) file.credited[hash] = { main: c.main, amount: c.amount.toString(), at: c.at };
    for (const [main, used] of this.nonces) file.nonces[main] = Object.fromEntries(used);
    return JSON.stringify(file);
  }

  /** Reads a saved book. Throws on anything malformed: a book that can't be read must not be overwritten. */
  private load(data: string) {
    const file = JSON.parse(data) as GasFile;
    if (!file || file.version !== 1 || typeof file.accounts !== 'object' || typeof file.credited !== 'object' || typeof file.nonces !== 'object') {
      throw new Error('Not a gas station book (version 1)');
    }
    const big = (v: unknown, what: string) => {
      if (typeof v !== 'string' || !/^-?(0|[1-9][0-9]*)$/.test(v)) throw new Error(`Malformed ${what} in the gas book`);
      return BigInt(v);
    };
    for (const [main, a] of Object.entries(file.accounts)) {
      if (!Array.isArray(a.history)) throw new Error('Malformed history in the gas book');
      const debt = a.debt === undefined ? 0n : big(a.debt, 'debt');
      if (debt < 0n) throw new Error('Malformed debt in the gas book');
      this.accounts.set(getAddress(main), { balance: big(a.balance, 'balance'), debt, history: a.history });
    }
    for (const [hash, c] of Object.entries(file.credited)) {
      this.credited.set(hash.toLowerCase() as Hex, { main: getAddress(c.main), amount: big(c.amount, 'credit'), at: Number(c.at) });
    }
    for (const [main, used] of Object.entries(file.nonces)) {
      this.nonces.set(getAddress(main), new Map(Object.entries(used).map(([n, d]) => [n, Number(d)])));
    }
    if (file.sent !== undefined && !Array.isArray(file.sent)) throw new Error('Malformed sends in the gas book');
    for (const x of file.sent ?? []) this.sentWei.push({ at: Number(x.at), wei: big(x.wei, 'send') });
    if (file.advances !== undefined && !Array.isArray(file.advances)) throw new Error('Malformed advances in the gas book');
    for (const x of file.advances ?? []) this.advances.push({ main: getAddress(x.main), at: Number(x.at), wei: big(x.wei, 'advance') });
  }

  private persist() {
    this.save?.(this.toJSON());
  }
}

// ---------------------------------------------------------------- the file

/** The saved book, or undefined when there is none yet. */
export function readBookFile(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
}

/**
 * Writes the book atomically: to a temporary file beside it, flushed, then renamed over the old one, so a crash
 * mid-write leaves the previous book whole.
 */
export function writeBookFile(path: string, json: string) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, json, { mode: 0o600, flush: true });
  renameSync(tmp, path);
}
