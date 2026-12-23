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

/** How the write path sizes a drip: it tops an account up to the BNB sent plus this many times the estimated fee. */
export const AUTO_GAS_TARGET = 3n;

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

/** The sheet for a top-up. */
export function topUpIntent(amount: bigint, station: Address): SignIntent {
  return {
    title: `Top up your gas account with ${usdc(amount)}`,
    rows: [
      { label: 'To', value: `SNAP! gas station · ${getAddress(station)}` },
      { label: 'Amount', value: usdc(amount) },
      { label: 'From', value: 'Your private balance' },
    ],
    private: ['The amount: only the gas station can read it'],
    public: ['That your main account paid the SNAP! gas station'],
    feePayer: 'Your main account, in BNB',
    steps: [{ label: 'Top up', functionName: 'confidentialTransfer', contract: ASSETS.USDC.confidential }],
  };
}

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
  };
}

export function parseGasAccount(body: unknown, accountOf: (to: Address) => GasHistoryItem['account']): { balance: bigint; history: GasHistoryItem[] } {
  const b = (body ?? {}) as Record<string, unknown>;
  const history = (Array.isArray(b.history) ? b.history : []).map((x): GasHistoryItem => {
    const h = x as Record<string, unknown>;
    const amount = big(h.amount, 'amount');
    const to = typeof h.to === 'string' ? getAddress(h.to) : undefined;
    return {
      at: ms(h.at),
      kind: h.kind === 'drip' ? 'drip' : 'topup',
      amount,
      usd: Number(amount) / 1e6,
      ...(to ? { to, account: accountOf(to) } : {}),
      ...(h.sentWei !== undefined ? { sentWei: big(h.sentWei, 'amount') } : {}),
      hash: String(h.hash) as Hex,
    };
  });
  return { balance: big(b.balance ?? 0, 'balance'), history: history.sort((a, c) => c.at - a.at) };
}

/** JSON with bigints as decimal strings. */
export const gasJson = (v: unknown) => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x));
