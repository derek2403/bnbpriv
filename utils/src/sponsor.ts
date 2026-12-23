import { encodeFunctionData, formatEther, getAddress, toFunctionSelector, type Abi } from 'viem';

import type { Address, FeePayerKind, FeePlan, Hex, NetworkFee } from './api.ts';
import { ASSETS, CHAIN_ID, relayAt } from './chain.ts';
import type { ContractCall, RawCall } from './confirm.ts';
import deployment from './generated/deployment-97.json' with { type: 'json' };

/**
 * Sponsored sending for accounts (EIP-7702), the parts with no network: shared by the live core (live/sponsor.ts) and
 * the demo core. An account runs SnapSubAccount (contracts/contracts/SnapSubAccount.sol) and signs a batch of calls;
 * the SNAP! backend sends it and pays the BNB (backend/src/sponsor.ts), and is paid back in the account's own USDC or
 * WBNB (on-chain, at most the signed maxFee) or from the main account's gas account (a GasSponsor signature).
 */

/** A call an account sends: a contract call (encoded with its ABI) or raw calldata (a website's transaction). */
export type BatchCall = ContractCall | RawCall;

/** EIP-712 types of a signed batch (backend/src/sponsorRules.ts BATCH_TYPES). */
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

/** The domain a batch is signed under: the account itself is the verifying contract (it runs SnapSubAccount). */
export const batchDomain = (address: Address) => ({ name: 'SnapSubAccount', version: '1', chainId: CHAIN_ID, verifyingContract: address }) as const;

/** The gas account paying one batch's fee (backend/src/gasBook.ts GAS_SPONSOR_TYPES); domain: gas.ts GAS_DOMAIN. */
export const GAS_SPONSOR_TYPES = {
  GasSponsor: [
    { name: 'main', type: 'address' },
    { name: 'account', type: 'address' },
    { name: 'batch', type: 'bytes32' },
    { name: 'maxCost', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;

/** The SnapSubAccount code this app authorizes (and nothing else). */
export const BUNDLED_SUB_ACCOUNT: Address = getAddress(deployment.subAccount);
/** Earlier SnapSubAccount code an account may still run (its execute and rules are the same). */
export const PREVIOUS_SUB_ACCOUNTS: Address[] = ((deployment as { subAccountPrevious?: string[] }).subAccountPrevious ?? []).map((a) => getAddress(a));

/** A batch call as the contract takes it. */
export interface EncodedCall {
  target: Address;
  value: bigint;
  data: Hex;
}

export const isRawCall = (c: BatchCall): c is RawCall => 'data' in c && !('abi' in c);

/** The call encoded as SnapSubAccount takes it. */
export function encodeCall(c: BatchCall): EncodedCall {
  if (isRawCall(c)) return { target: getAddress(c.address), value: c.value ?? 0n, data: c.data ?? '0x' };
  const data = encodeFunctionData({ abi: c.abi as Abi, functionName: c.functionName, args: c.args } as never);
  return { target: getAddress(c.address), value: c.value ?? 0n, data };
}

/** BNB the calls send, in wei. */
export const valueOf = (calls: readonly BatchCall[]) => calls.reduce((t, c) => t + (c.value ?? 0n), 0n);

const WBNB = getAddress(ASSETS.BNB!.underlying);
const sel = (signature: string) => toFunctionSelector(signature).toLowerCase();
/** Selectors of raw calls the gas table knows. */
const RAW_KIND: Record<string, string> = {
  [sel('function approve(address,uint256)')]: 'approve',
  [sel('function wrap(address,uint256)')]: 'wrap',
  [sel('function setOperator(address,uint48)')]: 'setOperator',
  [sel('function deposit(bytes32,bytes32,bytes)')]: 'relayDeposit',
  [sel('function deposit()')]: 'deposit',
  [sel('function withdraw(uint256)')]: 'withdraw',
};

/** What kind of call `c` is, for the gas table. */
function kindOf(c: BatchCall): string {
  let name: string;
  if (isRawCall(c)) {
    name = RAW_KIND[(c.data ?? '0x').slice(0, 10).toLowerCase()] ?? 'raw';
  } else {
    name = c.functionName;
  }
  const to = getAddress(c.address);
  if ((name === 'deposit' || name === 'relayDeposit') && relayAt(to)) return 'relayDeposit';
  if ((name === 'deposit' || name === 'withdraw') && to === WBNB) return 'wbnb';
  if (name === 'relayDeposit') return 'relayDeposit';
  if (/^(swap|exactInput|exactOutput)/.test(name)) return 'swap';
  return name;
}

/**
 * Gas per call, from the live run's receipts (approve 46-47k, wrap 370-377k, setOperator 46-51k, relay deposit
 * 694-701k, swap 114k), rounded up; each counts a transaction's 21k base.
 */
export function callGas(c: BatchCall): bigint {
  switch (kindOf(c)) {
    case 'relayDeposit':
      return 720_000n;
    case 'wrap':
      return 380_000n;
    case 'setOperator':
      return 55_000n;
    case 'approve':
      return 50_000n;
    case 'wbnb':
      return 40_000n;
    case 'swap':
      return 160_000n;
    case 'createRule':
      return 600_000n;
    default:
      return 250_000n;
  }
}

/** executeSigned around the calls (signature, hashing, nonce), per call, the fee transfer, an authorization. */
const SIGNED_OVERHEAD = 75_000n;
const PER_CALL_OVERHEAD = 4_000n;
const FEE_TRANSFER_GAS = 40_000n;
const AUTH_GAS = 25_000n;
const BASE_TX_GAS = 21_000n;

/**
 * The gas the sponsor charges for, estimated (as backend/src/sponsor.ts charges it): the calls inside one transaction
 * (one 21k base), executeSigned's overhead, the fee transfer, 15% over that, and an authorization's own gas.
 */
export function batchGas(calls: readonly BatchCall[], withAuthorization: boolean): bigint {
  const n = BigInt(calls.length);
  const inner = calls.reduce((t, c) => t + callGas(c) - BASE_TX_GAS, 0n);
  const raw = inner + BASE_TX_GAS + SIGNED_OVERHEAD + PER_CALL_OVERHEAD * n + FEE_TRANSFER_GAS;
  return (raw * 115n) / 100n + (withAuthorization ? AUTH_GAS : 0n);
}

/** Rounds a positive quotient up. */
export const ceilDiv = (a: bigint, b: bigint) => (a <= 0n ? 0n : (a + b - 1n) / b);

/** The fee for `gas` at a price per million gas, rounded up. */
export const feeFor = (perMillionGas: bigint, gas: bigint) => ceilDiv(perMillionGas * gas, 1_000_000n);

/**
 * Splits calls into the fewest consecutive chunks of whole groups that each fit the sponsor's limits. `groups` are
 * the sizes of indivisible runs of calls, in order (one token's calls); `gasOf(from, to)` is the gas of calls
 * [from, to). Returns each chunk's call indices. A group over the limits alone still gets a chunk of its own.
 */
export function splitGroups(groups: readonly number[], gasOf: (from: number, to: number) => bigint, maxGas: bigint, maxCalls: number): number[][] {
  const chunks: number[][] = [];
  let start = 0;
  let end = 0;
  for (const size of groups) {
    const next = end + size;
    if (end > start && (next - start > maxCalls || gasOf(start, next) > maxGas)) {
      chunks.push(range(start, end));
      start = end;
    }
    end = next;
  }
  if (end > start) chunks.push(range(start, end));
  return chunks;
}
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);

// ------------------------------------------------------------------ words

/** "0.03 USDC": 2 decimals, at least 0.01 (rounded up to a cent). */
export function usdcText(units: bigint): string {
  const cents = ceilDiv(units, 10_000n);
  const c = cents < 1n ? 1n : cents;
  return `${c / 100n}.${(c % 100n).toString().padStart(2, '0')}`;
}
/** "0.000061 BNB" from wei: 6 significant digits. */
export function bnbText(wei: bigint): string {
  const n = Number(formatEther(wei));
  if (n === 0) return '0';
  return Number(n.toPrecision(6)).toLocaleString('en-US', { maximumFractionDigits: 18, useGrouping: false });
}
/** "$0.03" from micro-USD: 2 decimals, at least $0.01. */
export const usdText = (micro: bigint) => `$${usdcText(micro)}`;

/** The fee's amount in words, without who pays. */
function amountText(payer: FeePayerKind, token: 'USDC' | 'WBNB' | undefined, amount: bigint): string {
  if (payer === 'gas-account') return usdText(amount);
  if (payer === 'account' && token === 'USDC') return `${usdcText(amount)} USDC`;
  // Sponsored and paid in WBNB: an ERC-20 fee taken from the account's WBNB, not its BNB.
  if (payer === 'account' && token === 'WBNB') return `${bnbText(amount)} WBNB`;
  return `${bnbText(amount)} BNB`;
}

/**
 * The confirmation sheet's fee row: the value ("About 0.03 USDC from Trading") and its second line. An estimate adds
 * "(estimate)" and the most it can cost; a split batch says how many transactions.
 */
export function feeText(fee: Pick<NetworkFee, 'payer' | 'token' | 'amount' | 'max' | 'estimate' | 'transactions'>, accountLabel: string): { value: string; detail: string } {
  const name = accountLabel;
  const amount = amountText(fee.payer, fee.token, fee.amount);
  let value: string;
  let detail: string;
  switch (fee.payer) {
    case 'account':
      value = `About ${amount} from ${name}`;
      detail = `SNAP! sends this and pays the BNB; ${name} pays it back in ${fee.token ?? 'USDC'}. Nothing links ${name} to you.`;
      break;
    case 'gas-account':
      value = `About ${amount} from your gas account`;
      detail = `The SNAP! server learns that ${name} is yours. Nothing on-chain shows it.`;
      break;
    case 'account-bnb':
      value = `About ${amount} from ${name}'s BNB`;
      detail = `${name} sends this itself.`;
      break;
    default:
      value = `About ${amount} from your main account`;
      detail = 'Your main account sends this and pays the network fee in BNB.';
  }
  if (fee.estimate) value += ` (estimate) · at most ${amountText(fee.payer, fee.token, fee.max)}`;
  if (fee.transactions > 1) value = `${fee.transactions} transactions · ${value}`;
  return { value, detail };
}

/** A NetworkFee with its words filled in. */
export function networkFee(f: Omit<NetworkFee, 'text' | 'detail'>, accountLabel: string): NetworkFee {
  const { value, detail } = feeText(f, accountLabel);
  return { ...f, text: value, detail };
}

/** An account card's fee line (Snap.sponsor.plan). */
/**
 * An account card's fee line. 'gas-account' is only ever answered with credit known to cover the fee (live/sponsor.ts
 * plan): it names the credit, or says it couldn't be checked (`uncertain`). 'none' states it only: the screens say what
 * would fix it (the gas account helps only with "Cover network fees automatically" and the station on).
 */
export function planText(payer: FeePlan['payer'], token: FeePlan['token'], name: string, o: { creditUsd?: number; uncertain?: boolean } = {}): string {
  switch (payer) {
    case 'account':
      return token === 'WBNB' ? `Network fees: paid in WBNB by ${name}. SNAP! sends its transactions.` : `Network fees: paid in USDC by ${name}. SNAP! sends its transactions.`;
    case 'gas-account':
      if (o.uncertain) return "Network fees: your gas account, if it has credit (couldn't check it just now)";
      return o.creditUsd === undefined ? 'Network fees: paid by your gas account' : `Network fees: paid by your gas account (${dollarText(o.creditUsd)} credit)`;
    case 'account-bnb':
      return `Network fees: paid in BNB by ${name}, which sends its own transactions`;
    case 'main':
      return 'Network fees: paid in BNB by your main account';
    default:
      // What would fix it depends on the switch and the station: the screens add it (wallet-ui GasActions.tsx).
      return `${name} can't pay network fees yet`;
  }
}

/** "$4.12" from dollars (two decimals; "<$0.01" for dust above zero). */
const dollarText = (usd: number) => (usd > 0 && usd < 0.01 ? '<$0.01' : `$${usd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);

/**
 * The note a sheet gets while it isn't known yet whether the account runs its code (its first batch in this session:
 * the sheet opens before the quote that says so).
 */
export const authorizationNote = (name: string) =>
  `If this is ${name}'s first transaction, it also turns on SNAP!'s account code (EIP-7702) so SNAP! can pay its network fees. This stays on.`;
/**
 * The note a self-paid sheet gets (payer 'account-bnb') when the account sends several calls as one transaction and
 * may not run its code yet: selfExecute signs an EIP-7702 authorization to SnapSubAccount then.
 */
export const selfAuthorizationNote = (name: string) =>
  `If ${name} doesn't run SNAP!'s account code yet, it also turns it on (EIP-7702) so it can send these calls as one transaction. This stays on.`;
/** The note a sheet gets when the gas account pays an account's fee. */
export const gasAccountNote = (name: string) => `The SNAP! server learns that ${name} is yours (nothing on-chain shows it).`;
