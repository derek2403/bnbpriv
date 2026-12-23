import { formatEther, formatUnits, getAddress, type TypedDataDefinition } from 'viem';

import type { AccountRef, ActionOptions, Address, GasHistoryItem, GasInfo, Hex, PlannedSignature, SignIntent } from './api.ts';
import { ASSETS, CHAIN_ID } from './chain.ts';
import type { Draft } from './confirm.ts';
import { roleOf } from './keys.ts';

/**
 * The gas station, shared by the live and demo cores (api.ts GasApi). The wire format agreed with the backend
 * (backend/src, routes under /gas):
 *
 *   EIP-712 domain  { name: 'SNAP Gas Station', version: '1', chainId: 97 }   (no verifyingContract)
 *   GasAccount      { main: address, ts: uint256 }                             ts: unix seconds, within 5 minutes
 *   GasDrip         { main: address, to: address, wantWei: uint256, nonce: uint256, deadline: uint256 }
 *                                                                               deadline: unix seconds
 *   POST /gas/account {main, ts, signature}                        ts a JSON number
 *   POST /gas/drip    {main, to, wantWei, nonce, deadline, signature}   wantWei and nonce decimal strings, deadline a number
 *   POST /gas/topup   {main, hash}
 *   GET  /gas/info -> {enabled, station, feeBps, minTopUp, maxDripWei, bnbUsd}  amounts as numbers or decimal strings
 */

export const GAS_DOMAIN = { name: 'SNAP Gas Station', version: '1', chainId: CHAIN_ID } as const;

export const GAS_TYPES = {
  GasAccount: [
    { name: 'main', type: 'address' },
    { name: 'ts', type: 'uint256' },
  ],
  GasDrip: [
    { name: 'main', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'wantWei', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
  GasAdvance: [
    { name: 'main', type: 'address' },
    { name: 'wantWei', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;

export type GasDripMessage = {
  main: Address;
  to: Address;
  wantWei: bigint;
  nonce: bigint;
  deadline: bigint;
};

export const gasAccountTyped = (main: Address, ts: bigint): TypedDataDefinition =>
  ({ domain: GAS_DOMAIN, types: { GasAccount: GAS_TYPES.GasAccount }, primaryType: 'GasAccount', message: { main, ts } }) as TypedDataDefinition;

export const gasDripTyped = (message: GasDripMessage): TypedDataDefinition =>
  ({ domain: GAS_DOMAIN, types: { GasDrip: GAS_TYPES.GasDrip }, primaryType: 'GasDrip', message: { ...message } }) as TypedDataDefinition;

export type GasAdvanceMessage = {
  main: Address;
  wantWei: bigint;
  nonce: bigint;
  deadline: bigint;
};

/**
 * An advance: BNB the station sends to a main account that has none (and an empty gas account), booked as debt on that
 * main's gas account and repaid first from its next top-up. POST /gas/advance {main, wantWei, nonce, deadline, signature}
 * (wantWei and nonce decimal strings, deadline unix seconds as a number).
 */
export const gasAdvanceTyped = (message: GasAdvanceMessage): TypedDataDefinition =>
  ({ domain: GAS_DOMAIN, types: { GasAdvance: GAS_TYPES.GasAdvance }, primaryType: 'GasAdvance', message: { ...message } }) as TypedDataDefinition;

/** A random 64-bit drip nonce (the station refuses one it has seen). */
export function dripNonce(): bigint {
  const b = new Uint32Array(2);
  globalThis.crypto.getRandomValues(b);
  return (BigInt(b[0]!) << 32n) | BigInt(b[1]!);
}

/** The planned step a drip matches: put it in an action's intent to pre-confirm it. */
export const DRIP_STEP: PlannedSignature = { label: 'Network fee from your gas account', kind: 'typed-data', functionName: 'GasDrip' };

/**
 * The gas account paying an account's sponsored batch (GasSponsor typed data, signed by the main key as a follow-up of
 * the batch's own sheet). Listed only so a plan's text can name it; the batch sheet already says who pays.
 */
export const SPONSOR_STEP: PlannedSignature = { label: 'Network fee from your gas account', kind: 'typed-data', functionName: 'GasSponsor', optional: true };

/**
 * How the write path sizes a drip: it tops an account up to the BNB sent plus this many times the estimated fee (a
 * real estimateContractGas at the price offered, gasPrice.ts). Was 3 at twice the quoted price, which drained the gas
 * account: $3.89 of $5 went on two drips in the live run.
 */
export const AUTO_GAS_TARGET = 2n;

const bnb = (wei: bigint) => `${Number(formatEther(wei)).toLocaleString('en-US', { maximumFractionDigits: 6 })} BNB`;
const usdc = (amount: bigint) => `${Number(formatUnits(amount, ASSETS.USDC.decimals)).toLocaleString('en-US', { maximumFractionDigits: 2 })} USDC`;

export function refText(ref: AccountRef): string {
  return ref.kind === 'main' ? 'your main account' : ref.kind === 'subWallet' ? `account ${ref.index + 1}` : 'a one-time receive address';
}

const linkNote = (ref: AccountRef) =>
  ref.kind === 'main'
    ? []
    : [
        "The SNAP! server learns that your gas account pays for this account. On-chain, the BNB arrives as a plain transfer from the gas station's address, so anyone can see this account uses the SNAP! gas station, though not which wallet pays for it. With few people using the station, the timing can narrow that down.",
      ];

/** The sheet for a drip asked on its own (not part of an action). */
export function dripIntent(ref: AccountRef, to: Address, wantWei: bigint): SignIntent {
  return {
    title: 'Network fee from your gas account',
    rows: [
      { label: 'For', value: `${refText(ref)} · ${to}` },
      { label: 'Up to', value: bnb(wantWei) },
    ],
    private: ['Your main account: nothing is sent from it'],
    public: ['A small BNB transfer from the SNAP! gas station to this account'],
    feePayer: 'Your gas account, in USDC',
    steps: [DRIP_STEP],
  };
}

/**
 * The options a drip is signed under: the action's own when its plan has a GasDrip step (then a confirmed action
 * covers it), else a sheet of its own, "Network fee from your gas account".
 */
export function dripOptions(opts: ActionOptions | undefined, ref: AccountRef, to: Address, wantWei: bigint): ActionOptions {
  const planned = opts?.intent?.steps?.some((p) => p.kind === 'typed-data' && p.functionName === DRIP_STEP.functionName);
  return planned ? opts! : { ...opts, intent: dripIntent(ref, to, wantWei) };
}

/** The sheet for an advance asked on its own (not a planned step of a top-up). */
export function advanceIntent(wantWei: bigint): SignIntent {
  return {
    title: 'The gas station advances BNB to your main account',
    rows: [{ label: 'Up to', value: bnb(wantWei) }],
    private: [],
    public: ['A small BNB transfer from the SNAP! gas station to your main account'],
    feePayer: 'Booked on your gas account, repaid first from your next top-up',
    steps: [ADVANCE_STEP],
  };
}

/** The options an advance is signed under: the action's own when its plan has the GasAdvance step, else its own sheet. */
export function advanceOptions(opts: ActionOptions | undefined, wantWei: bigint): ActionOptions {
  const planned = opts?.intent?.steps?.some((p) => p.kind === 'typed-data' && p.functionName === 'GasAdvance');
  return planned ? opts! : { ...opts, intent: advanceIntent(wantWei) };
}

/** What the transaction's sheet adds when its fee comes from the gas account (SignRequest.gasAccount). */
export function gasNote(ref: AccountRef, wei: bigint): Partial<Draft> {
  return {
    gasAccount: { wei },
    notes: [
      `The network fee comes from your gas account: the SNAP! gas station first sends this account up to ${bnb(wei)}, paid from your gas account.`,
      ...linkNote(ref),
    ],
  };
}

/** The sheet for a top-up. With `advance`, the main account holds no BNB for it: the station advances that first. */
export function topUpIntent(amount: bigint, station: Address, o: { advance?: boolean; drip?: boolean } = {}): SignIntent {
  return {
    title: `Top up your gas account with ${usdc(amount)}`,
    rows: [
      { label: 'To', value: `SNAP! gas station · ${getAddress(station)}` },
      { label: 'Amount', value: usdc(amount) },
      { label: 'From', value: 'Your private balance' },
    ],
    private: ['The amount: only the gas station can read it'],
    public: [
      'That your main account paid the SNAP! gas station',
      ...(o.advance ? ['A small BNB transfer from the SNAP! gas station to your main account, for this top-up'] : []),
    ],
    feePayer: o.advance ? 'BNB the gas station advances, repaid from this top-up' : o.drip ? 'Your gas account' : 'Your main account, in BNB',
    steps: [
      ...(o.advance ? [ADVANCE_STEP] : o.drip ? [{ ...DRIP_STEP, optional: true }] : []),
      { label: 'Top up', functionName: 'confidentialTransfer', contract: ASSETS.USDC.confidential },
    ],
  };
}

// ------------------------------------------------------------------ the main account's gas (the gas station, no EIP-7702)
//
// The main account never uses EIP-7702: it pays its own network fees in BNB, and when it holds too little the gas
// station sends it BNB first (a drip, paid from the gas account). Every main-account action plans that BEFORE its
// sheet (planMainGas), so the one sheet already says how the fee is paid:
//   own          the main account holds enough BNB;
//   drip         the gas account pays: the station sends the BNB first;
//   topup-first  the gas account is short, the private USDC balance can pay: a top-up goes first (with an advance of
//                BNB for the top-up itself when the main account has none), then the gas account pays;
//   none         nothing can pay: the screen says so and nothing is signed or sent.

/**
 * Gas a main-account call uses, from BNB testnet receipts (relay deposit 694k, confidentialTransfer 565k to 590k, unwrap
 * 599k, wrap 350k to 383k, setOperator 51k), with about 15% headroom. Plans multiply by the gas price offered
 * (offerGasPrice: the network's recent price × 1.1, at least 0.2 gwei) and a margin; the transaction itself is
 * estimated for real once its encrypted inputs exist, and the drip or advance before it is sized from that estimate
 * (a ~700k-gas call at ~0.22 gwei: a drip of about 0.0003 BNB).
 */
export const MAIN_GAS_UNITS = {
  relayDeposit: 800_000n,
  setOperator: 60_000n,
  confidentialTransfer: 680_000n,
  transferAndCall: 750_000n,
  unwrap: 690_000n,
  wrap: 440_000n,
  approve: 60_000n,
  wbnbDeposit: 60_000n,
} as const;
export type MainGasCall = keyof typeof MAIN_GAS_UNITS;

/** A plan's BNB is at least this many times the estimated fee (and the drip brings it to AUTO_GAS_TARGET times). */
export const MAIN_GAS_MARGIN = { num: 3n, den: 2n } as const;
/** The station's own transfer for a drip, which the gas account pays too (backend MAX_TRANSFER_GAS). */
export const DRIP_TRANSFER_GAS = 100_000n;
/** The most one advance sends, unless GET /gas/info says otherwise (backend GAS_ADVANCE_MAX_WEI). */
export const DEFAULT_MAX_ADVANCE_WEI = 3_000_000_000_000_000n; // 0.003 tBNB

/** The step an advance matches (typed data GasAdvance, signed by the main account). */
export const ADVANCE_STEP: PlannedSignature = {
  label: 'The gas station advances the BNB for this top-up, repaid from it',
  kind: 'typed-data',
  functionName: 'GasAdvance',
};
/** The top-up that goes first when the gas account is short (a confidential USDC transfer to the station). */
export const gasTopUpStep = (amount: bigint): PlannedSignature => ({
  label: `Top up your gas account with ${usdc(amount)} from your private balance`,
  functionName: 'confidentialTransfer',
  contract: ASSETS.USDC.confidential,
});

/** What the planner chose. */
export type MainGasPlan =
  | { kind: 'own'; /** The estimated fee, in wei. */ feeWei: bigint }
  | { kind: 'drip'; costUsd: number; /** The BNB the action needs at the main address (with margin). */ wantWei: bigint; feeWei: bigint }
  | {
      kind: 'topup-first';
      /** The top-up, in USDC units. */
      usdc: bigint;
      /** The main account has no BNB for the top-up itself: the station advances it (POST /gas/advance). */
      advance: boolean;
      wantWei: bigint;
      feeWei: bigint;
      costUsd: number;
    }
  | { kind: 'none'; reason: string };

/** Nothing can pay a main-account action's network fee (plan 'none'): thrown before any sheet, nothing was signed or sent. */
export class NoMainGasError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'NoMainGasError';
  }
}

/** The network fee couldn't be paid after the sheet (the top-up, advance or drip failed): says what was and wasn't sent. */
export class MainGasError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MainGasError';
  }
}

export const NOTHING_PAYS = 'Nothing can pay the network fee: add private USDC or BNB';

export interface MainGasInputs {
  /** BNB the action needs at the main address: what it sends plus its fees with MAIN_GAS_MARGIN. */
  wantWei: bigint;
  /** The least it could go with (what it sends plus the fees, no margin). */
  minWei: bigint;
  /** The fees alone, for the sheet (wei). */
  feeWei: bigint;
  /** The main account's BNB. */
  balance: bigint;
  /** The gas price transactions offer (wei). */
  gasPriceWei: bigint;
  autoGas: boolean;
  /** GET /gas/info; undefined when the station couldn't be reached. */
  info?: Pick<GasInfo, 'enabled' | 'feeBps' | 'minTopUp' | 'bnbUsd'> & { maxAdvanceWei?: bigint };
  /** The gas account (micro-USD), and what it owes for an advance; undefined when it couldn't be read. */
  gasAccount?: { balance: bigint; debt: bigint };
  /** The private USDC balance; undefined when it couldn't be read. */
  privateUsdc?: bigint;
  /** Private USDC the action itself spends (a top-up must leave it). */
  spendUsdc?: bigint;
  /** Planning the gas top-up itself: no top-up can go first, only a drip or an advance. */
  forTopUp?: boolean;
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
/** wei at the station's price in micro-USD, rounded up. */
export function weiToMicroUsd(wei: bigint, bnbUsd: number): bigint {
  const price8 = BigInt(Math.round(bnbUsd * 1e8));
  return ceilDiv(wei * price8, 10n ** 20n);
}
/** What the gas account pays for a drip of `sendWei` (the BNB, the station's transfer, its fee), in micro-USD. */
export function dripCostMicro(sendWei: bigint, gasPriceWei: bigint, info: { bnbUsd: number; feeBps: number }): bigint {
  const base = weiToMicroUsd(sendWei + DRIP_TRANSFER_GAS * gasPriceWei, info.bnbUsd);
  return base + ceilDiv(base * BigInt(info.feeBps), 10_000n);
}
const ONE_USDC = 10n ** BigInt(ASSETS.USDC.decimals);

/**
 * The plan for a main-account action's network fee (see above), from what was read. Pure: the live and demo cores
 * read the inputs their own way.
 */
export function planMainGasFrom(x: MainGasInputs): MainGasPlan {
  const { wantWei, minWei, feeWei, balance, gasPriceWei } = x;
  if (balance >= wantWei) return { kind: 'own', feeWei };
  const fallback = (reason: string): MainGasPlan => (balance >= minWei ? { kind: 'own', feeWei } : { kind: 'none', reason });
  if (!x.autoGas) return fallback('Not enough BNB for the network fee: add BNB to your main account, or turn on "Cover network fees automatically"');
  const info = x.info;
  if (!info) return fallback(`${NOTHING_PAYS} (the SNAP! gas station can't be reached right now)`);
  if (!info.enabled) return fallback(`${NOTHING_PAYS} to your main account (the SNAP! gas station is off right now)`);
  if (!info.bnbUsd) return fallback(`${NOTHING_PAYS} to your main account (the SNAP! gas station has no BNB price right now: try again in a minute)`);
  const priced = { bnbUsd: info.bnbUsd, feeBps: info.feeBps };
  const ga = x.gasAccount ?? { balance: 0n, debt: 0n };
  const free = ga.balance > ga.debt ? ga.balance - ga.debt : 0n;
  // A drip brings the main account to AUTO_GAS_TARGET times the fee (as the write path asks), so that is the cost.
  const dripTo = wantWei + (feeWei * (AUTO_GAS_TARGET * MAIN_GAS_MARGIN.den - MAIN_GAS_MARGIN.num)) / MAIN_GAS_MARGIN.den;
  const dripWei = dripTo > balance ? dripTo - balance : 0n;
  const cost = dripCostMicro(dripWei, gasPriceWei, priced);
  if (x.gasAccount && free >= cost) return { kind: 'drip', costUsd: Number(cost) / 1e6, wantWei, feeWei };
  if (x.forTopUp) {
    // The top-up itself: only an advance can pay for it (the gas account is what it fills).
    const max = info.maxAdvanceWei ?? DEFAULT_MAX_ADVANCE_WEI;
    if (ga.debt > 0n) return fallback(`${NOTHING_PAYS} to your main account: the gas station's last advance isn't repaid yet`);
    if (minWei > max) return fallback(`${NOTHING_PAYS} to your main account: network fees are too high right now for the gas station to advance them`);
    return { kind: 'topup-first', usdc: 0n, advance: true, wantWei, feeWei, costUsd: Number(weiToMicroUsd(wantWei, info.bnbUsd)) / 1e6 };
  }
  // The top-up's own fee: the main account pays it if it can, else the station advances it (repaid from the top-up).
  const topUpFee = MAIN_GAS_UNITS.confidentialTransfer * gasPriceWei;
  const topUpWant = (topUpFee * MAIN_GAS_MARGIN.num) / MAIN_GAS_MARGIN.den;
  const advance = balance < topUpWant;
  const max = info.maxAdvanceWei ?? DEFAULT_MAX_ADVANCE_WEI;
  // The write path asks for the top-up's fee times AUTO_GAS_TARGET, capped at the station's limit (gas.advance).
  const advanceWei = advance ? (topUpFee * AUTO_GAS_TARGET > max ? max : topUpFee * AUTO_GAS_TARGET) : 0n;
  if (advance && ga.debt > 0n) return fallback(`${NOTHING_PAYS} to your main account: the gas station's last advance isn't repaid yet`);
  if (advance && topUpFee > max) return fallback(`${NOTHING_PAYS} to your main account: network fees are too high right now for the gas station to advance them`);
  // After the top-up the main account holds what it had plus the advance, less the top-up's fee; the drip tops that up.
  const after = balance + advanceWei > topUpFee ? balance + advanceWei - topUpFee : 0n;
  const dripAfter = dripTo > after ? dripTo - after : 0n;
  const owed = (advance ? dripCostMicro(advanceWei, 0n, priced) : 0n) + dripCostMicro(dripAfter, gasPriceWei, priced) + ga.debt;
  const short = owed > ga.balance ? owed - ga.balance : 0n;
  // Half again for the next transactions, in whole USDC, at least the station's smallest top-up.
  let usdcAmount = ceilDiv((short * 3n) / 2n, ONE_USDC) * ONE_USDC;
  if (usdcAmount < info.minTopUp) usdcAmount = info.minTopUp;
  const can = x.privateUsdc === undefined ? undefined : x.privateUsdc > (x.spendUsdc ?? 0n) ? x.privateUsdc - (x.spendUsdc ?? 0n) : 0n;
  const least = short > info.minTopUp ? short : info.minTopUp;
  if (can === undefined || can < least) return fallback(NOTHING_PAYS);
  if (usdcAmount > can) usdcAmount = can;
  return { kind: 'topup-first', usdc: usdcAmount, advance, wantWei, feeWei, costUsd: Number(cost) / 1e6 };
}

/**
 * The action's intent with its gas steps first (plan 'drip' or 'topup-first'), and the sheet's fee lines. `own` are the
 * action's signatures, used when the screen's intent lists none (an intent without steps covers one signature, so
 * the gas steps would leave the action unplanned). 'own' plans leave the intent as it is.
 */
export function withMainGas(intent: SignIntent | undefined, plan: MainGasPlan, o: { title: string; own: PlannedSignature[] }): { intent?: SignIntent; extra?: Partial<Draft> } {
  if (plan.kind === 'none') return { intent };
  if (plan.kind === 'own') return { intent, extra: plan.feeWei > 0n ? { fee: plan.feeWei } : undefined };
  const base = intent ?? { title: o.title };
  const steps = base.steps ?? o.own;
  const has = (p: PlannedSignature) => steps.some((s) => s.kind === p.kind && s.functionName === p.functionName);
  const gasSteps: PlannedSignature[] = [];
  const rows = [...(base.rows ?? [])];
  const pub = [...(base.public ?? [])];
  const notes: string[] = [];
  if (plan.kind === 'topup-first') {
    // In the order they happen: the advance (BNB for the top-up's own fee), then the top-up.
    if (plan.advance) gasSteps.push(ADVANCE_STEP);
    gasSteps.push(gasTopUpStep(plan.usdc));
    rows.push({ label: 'Gas account top-up', value: `${usdc(plan.usdc)} from your private balance, first` });
    pub.push('That your main account paid the SNAP! gas station (the top-up amount stays hidden)');
    notes.push(
      `Your gas account is short for this network fee: ${usdc(plan.usdc)} from your private balance goes to it first, then it pays the fee.` +
        (plan.advance ? ' Your main account has no BNB for that top-up, so the SNAP! gas station advances it and takes it back from the top-up.' : ''),
    );
  }
  if (!has(DRIP_STEP)) gasSteps.push({ ...DRIP_STEP, optional: true, repeat: Math.max(1, o.own.length) });
  pub.push('A small BNB transfer from the SNAP! gas station to your main account');
  return {
    intent: { ...base, rows, public: pub, feePayer: 'Your gas account', steps: [...gasSteps, ...steps] },
    extra: { gasAccount: { wei: plan.wantWei }, fee: plan.feeWei, notes },
  };
}

/** Options marked so: the main account's write gets its BNB from an advance (the top-up planned it), not a drip. */
const VIA_ADVANCE = Symbol('snap-gas-advance');
/** Options marked so: the action's gas was planned already (a nested payments.send doesn't plan again). */
const GAS_PLANNED = Symbol('snap-gas-planned');
export const withAdvance = (opts: ActionOptions | undefined): ActionOptions => ({ ...opts, [VIA_ADVANCE]: true }) as ActionOptions;
export const viaAdvance = (opts: ActionOptions | undefined) => !!opts && (opts as Record<symbol, unknown>)[VIA_ADVANCE] === true;
export const markPlanned = (opts: ActionOptions | undefined): ActionOptions => ({ ...opts, [GAS_PLANNED]: true }) as ActionOptions;
export const gasPlanned = (opts: ActionOptions | undefined) => !!opts && (opts as Record<symbol, unknown>)[GAS_PLANNED] === true;

/** Whether a plan needs something done before the action (a top-up). */
export const planNeedsTopUp = (plan: MainGasPlan): plan is Extract<MainGasPlan, { kind: 'topup-first' }> => plan.kind === 'topup-first';

/** The account a signer is, from its derivation; undefined for an account that isn't this wallet's. */
export function refOfAccount(main: Address, account: { address: Address }): AccountRef | undefined {
  if (getAddress(account.address) === getAddress(main)) return { kind: 'main' };
  const role = roleOf(account);
  if (role?.branch === 'subWallet') return { kind: 'subWallet', index: role.index };
  if (role?.branch === 'receive') return { kind: 'receive', index: role.index };
  return undefined;
}

// ------------------------------------------------------------------ reading the backend's answers

const big = (v: unknown, what: string): bigint => {
  if (typeof v === 'bigint') return v;
  if ((typeof v === 'number' && Number.isSafeInteger(v)) || (typeof v === 'string' && /^\d+$/.test(v))) return BigInt(v);
  throw new Error(`The gas station sent an unreadable ${what}`);
};
const num = (v: unknown, what: string): number => {
  const n = typeof v === 'string' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n)) throw new Error(`The gas station sent an unreadable ${what}`);
  return n;
};
/** ms since epoch from seconds or ms. */
const ms = (v: unknown) => {
  const n = num(v, 'time');
  return n < 1e12 ? n * 1000 : n;
};

export function parseGasInfo(body: unknown): GasInfo {
  const b = (body ?? {}) as Record<string, unknown>;
  if (typeof b.station !== 'string') throw new Error('The gas station sent no address');
  return {
    enabled: b.enabled !== false,
    station: getAddress(b.station),
    feeBps: num(b.feeBps, 'fee'),
    minTopUp: big(b.minTopUp, 'minimum top-up'),
    maxDripWei: big(b.maxDripWei, 'drip limit'),
    bnbUsd: b.bnbUsd === null || b.bnbUsd === undefined ? null : num(b.bnbUsd, 'BNB price'),
    ...(b.maxAdvanceWei !== undefined && b.maxAdvanceWei !== null ? { maxAdvanceWei: big(b.maxAdvanceWei, 'advance limit') } : {}),
  };
}

/**
 * The gas account's balance, debt (an advance not repaid yet) and history. Everything but a top-up is a debit: a
 * drip, a sponsored batch the gas account paid, an advance (its cost, from the balance and past it as debt).
 */
export function parseGasAccount(body: unknown, accountOf: (to: Address) => GasHistoryItem['account']): { balance: bigint; debt: bigint; history: GasHistoryItem[] } {
  const b = (body ?? {}) as Record<string, unknown>;
  const history = (Array.isArray(b.history) ? b.history : []).map((x): GasHistoryItem => {
    const h = x as Record<string, unknown>;
    const amount = big(h.amount, 'amount');
    const to = typeof h.to === 'string' ? getAddress(h.to) : undefined;
    return {
      at: ms(h.at),
      kind: h.kind === 'topup' ? 'topup' : 'drip',
      amount,
      usd: Number(amount) / 1e6,
      ...(to ? { to, account: accountOf(to) } : {}),
      ...(h.sentWei !== undefined ? { sentWei: big(h.sentWei, 'amount') } : {}),
      hash: String(h.hash) as Hex,
    };
  });
  return { balance: big(b.balance ?? 0, 'balance'), debt: big(b.debt ?? 0, 'debt'), history: history.sort((a, c) => c.at - a.at) };
}

/** JSON with bigints as decimal strings. */
export const gasJson = (v: unknown) => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x));
