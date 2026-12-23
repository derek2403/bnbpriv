import {
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  isAddress,
  maxUint256,
  toFunctionSelector,
  type Abi,
  type AbiFunction,
  type AbiParameter,
  type TypedDataDefinition,
} from 'viem';

import type { ActionOptions, Address, Hex, PlannedSignature, SignIntent, SignRequest, SigningAccount } from './api.ts';
import { UserRejectedError } from './api.ts';
import { ASSETS, BATCHERS, CONTRACTS, RELAY_LIST, ZAMA_ACL } from './chain.ts';
import deployment from './generated/deployment-97.json' with { type: 'json' };
import {
  confidentialAssetAbi,
  pancakeSwapBatcherAbi,
  paymentRequestsAbi,
  snapMarketsAbi,
  snapPerpsAbi,
  snapRelayAbi,
  snapRulesAbi,
  snapSubAccountAbi,
} from './generated/abis.ts';
import { pancakeRouterAbi, wethAbi } from './protocols/abis.ts';

/**
 * Clear signing (SnapConfig.confirm): what every transaction and signature the core makes is shown as, and the gate
 * that asks before each one. Shared by the live core and the mock core, so demo mode shows the same sheets.
 *
 * One sheet per user action: the screen passes a SignIntent (ActionOptions.intent) with the planned signatures. The
 * first signature of the action asks, with the whole plan; later ones that match an unused planned step go ahead
 * without another sheet; anything else asks again.
 */

// ------------------------------------------------------------------ known contracts

const WBNB = getAddress(ASSETS.BNB.underlying);

/** Every contract SNAP! talks to, by checksummed address, with its contract name (for the sheet's Details). */
const knownNames: Map<Address, string> = (() => {
  const m = new Map<Address, string>();
  for (const a of Object.values(ASSETS)) {
    m.set(getAddress(a.confidential), a.symbol === 'BNB' ? 'cWBNB' : `c${a.symbol}`);
    const u = getAddress(a.underlying);
    m.set(u, u === WBNB ? 'WBNB' : a.testOnly ? `${a.symbol} (test token)` : a.symbol);
  }
  for (const r of RELAY_LIST) m.set(getAddress(r.address), `SnapRelay (${r.symbol})`);
  for (const b of BATCHERS) m.set(getAddress(b.batcher), `PancakeSwapBatcher (${b.from} to ${b.to})`);
  m.set(getAddress(deployment.paymentRequests), 'PaymentRequests');
  m.set(getAddress(deployment.perps), 'SnapPerps');
  m.set(getAddress(deployment.markets), 'SnapMarkets');
  m.set(getAddress(deployment.rules), 'SnapRules');
  m.set(getAddress(deployment.subAccount), 'SnapSubAccount');
  m.set(getAddress(CONTRACTS.pancakeRouter), 'PancakeSwap router');
  m.set(getAddress(CONTRACTS.priceFeed), 'PriceFeed');
  m.set(getAddress(CONTRACTS.oracle), 'SnapOracle');
  m.set(getAddress(ZAMA_ACL), 'Zama ACL');
  return m;
})();
export const KNOWN_CONTRACTS: ReadonlyMap<Address, string> = knownNames;

/** The contract name of a known address; undefined when unknown. */
export const contractName = (address: string): string | undefined =>
  isAddress(address, { strict: false }) ? KNOWN_CONTRACTS.get(getAddress(address)) : undefined;

/** ABIs to read a website's call to a known contract with. */
const ABI_OF: Map<Address, Abi> = (() => {
  const m = new Map<Address, Abi>();
  for (const a of Object.values(ASSETS)) {
    m.set(getAddress(a.confidential), confidentialAssetAbi as Abi);
    m.set(getAddress(a.underlying), (getAddress(a.underlying) === WBNB ? wethAbi : erc20Abi) as Abi);
  }
  m.set(getAddress(CONTRACTS.pancakeRouter), pancakeRouterAbi as Abi);
  for (const r of RELAY_LIST) m.set(getAddress(r.address), snapRelayAbi as Abi);
  for (const b of BATCHERS) m.set(getAddress(b.batcher), pancakeSwapBatcherAbi as Abi);
  m.set(getAddress(deployment.paymentRequests), paymentRequestsAbi as Abi);
  m.set(getAddress(deployment.perps), snapPerpsAbi as Abi);
  m.set(getAddress(deployment.markets), snapMarketsAbi as Abi);
  m.set(getAddress(deployment.rules), snapRulesAbi as Abi);
  return m;
})();

/**
 * Adds contracts to the sheet's names and decoders (protocol integrations register theirs, utils/src/protocols).
 * A contract SNAP! already names keeps its name; its ABI is replaced only when it had none.
 */
export function registerContracts(list: readonly { address: string; name: string; abi?: Abi | readonly unknown[] }[]): void {
  for (const c of list) {
    if (!isAddress(c.address, { strict: false })) continue;
    const a = getAddress(c.address);
    if (!knownNames.has(a)) knownNames.set(a, c.name);
    if (c.abi && !ABI_OF.has(a)) ABI_OF.set(a, c.abi as Abi);
  }
}

// ------------------------------------------------------------------ reading calls

const hex = (v: unknown) => (typeof v === 'string' && v.startsWith('0x') ? v : String(v));
const bytesOf = (v: unknown) => (typeof v === 'string' && v.startsWith('0x') ? (v.length - 2) / 2 : 0);

/** An address in full, with its contract name when known. */
function addressText(v: unknown, self?: Address): string {
  if (typeof v !== 'string' || !isAddress(v, { strict: false })) return String(v);
  const a = getAddress(v);
  if (self && a === getAddress(self)) return `${a} (this account itself)`;
  const name = KNOWN_CONTRACTS.get(a);
  return name ? `${a} (${name})` : a;
}

/** A unix time in seconds as text with its date. */
function timeText(v: bigint): string {
  const ms = Number(v) * 1000;
  return Number.isFinite(ms) && ms > 0 && ms < 8.64e15 ? `${v} (${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC)` : String(v);
}

const HIDDEN_PRICE = /threshold|price|trigger/i;

/** An encrypted input in plain words, by its name. */
function hiddenText(name: string, type: string): string {
  if (/ebool/i.test(type) || /^(isLong|below)$/.test(name)) return 'hidden (yes or no)';
  if (/secret|lock/i.test(name)) return 'hidden (the relay\'s claim code)';
  if (HIDDEN_PRICE.test(name)) return 'hidden price';
  return 'hidden amount';
}

/** Whether a parameter is an encrypted input: Zama's external types, or a bytes32 the core names as encrypted. */
const isEncrypted = (p: AbiParameter) =>
  ('internalType' in p && typeof p.internalType === 'string' && /^externalE/.test(p.internalType)) ||
  (p.type === 'bytes32' && /^(encrypted|secret$|lock$|threshold$|below$)/i.test(p.name ?? ''));

/** One argument as text. */
export function argText(p: AbiParameter, v: unknown, abi?: Abi, self?: Address): string {
  const name = p.name ?? '';
  if (isEncrypted(p)) {
    if (Array.isArray(v)) return `${v.length} hidden amounts`;
    return hiddenText(name, ('internalType' in p && p.internalType) || p.type);
  }
  // Asked ahead of the encryption (Gate.ahead), the proof doesn't exist yet: it is made right after the confirmation.
  if (p.type === 'bytes' && /inputProof/i.test(name)) return bytesOf(v) ? `proof for the hidden values (${bytesOf(v)} bytes)` : 'proof for the hidden values (made after you confirm)';
  if (p.type === 'bytes' && /proof/i.test(name)) return bytesOf(v) ? `decryption proof (${bytesOf(v)} bytes)` : 'none';
  if (p.type === 'bytes' && /signature/i.test(name)) return `signature (${bytesOf(v)} bytes)`;
  if (p.type === 'bytes[]' && Array.isArray(v) && abi) return v.map((x) => callText(abi, x as Hex, self)).join('; ') || 'none';
  if (p.type === 'bytes' && (v === '0x' || v === '')) return 'none';
  if (p.type === 'address') return addressText(v, self);
  if (p.type === 'bool') return v ? 'yes' : 'no';
  if (typeof v === 'bigint') {
    if (v === maxUint256) return 'unlimited';
    if (/^(until|deadline|expirationDate|closesAt)$/.test(name)) return timeText(v);
    return v.toString();
  }
  if (typeof v === 'number' && /^(until|deadline)$/.test(name)) return timeText(BigInt(v));
  if (p.type.startsWith('tuple') && v && typeof v === 'object' && 'components' in p) {
    const comps = (p as { components: readonly AbiParameter[] }).components;
    if (Array.isArray(v)) return v.map((x) => argText({ ...p, type: p.type.slice(0, -2) } as AbiParameter, x, abi, self)).join('; ');
    return comps.map((c) => `${c.name}: ${argText(c, (v as Record<string, unknown>)[c.name ?? ''], abi, self)}`).join(', ');
  }
  if (Array.isArray(v)) return v.map((x) => argText({ ...p, type: p.type.replace(/\[\d*\]$/, '') } as AbiParameter, x, abi, self)).join(', ');
  return hex(v);
}

/** The function item of `abi` that `data` calls (overloads resolved by selector). */
function functionOf(abi: Abi, data: Hex): AbiFunction | undefined {
  const selector = data.slice(0, 10).toLowerCase();
  return abi.find((x): x is AbiFunction => x.type === 'function' && toFunctionSelector(x).toLowerCase() === selector);
}

/** "name(arg, arg)": an inner call (e.g. one call of the ACL's multicall), read with the same ABI. */
function callText(abi: Abi, data: Hex, self?: Address): string {
  try {
    const fn = functionOf(abi, data);
    if (!fn) return `${data.slice(0, 10)} (unknown function)`;
    const { args } = decodeFunctionData({ abi: [fn], data });
    return `${fn.name}(${fn.inputs.map((p, i) => argText(p, (args as readonly unknown[] | undefined)?.[i], abi, self)).join(', ')})`;
  } catch {
    return `${data.slice(0, 10)} (unreadable)`;
  }
}

export interface ContractCall {
  address: Address;
  abi: readonly unknown[];
  functionName: string;
  args?: readonly unknown[];
  value?: bigint;
}

/** A call with raw calldata (a website's transaction), in a batch. */
export interface RawCall {
  address: Address;
  data: Hex;
  value?: bigint;
}

/** One call of a batch as the sheet lists it (SignRequest.calls). */
export function describeBatchCall(call: ContractCall | RawCall, self?: Address): NonNullable<SignRequest['calls']>[number] {
  const address = getAddress(call.address);
  const name = self && address === getAddress(self) ? 'this account itself (SnapSubAccount code)' : contractName(address);
  const d = 'abi' in call ? describeCall(call, self) : describeRaw(address, call.data, self);
  return { contract: { address, name }, ...d, ...(call.value ? { value: call.value } : {}) };
}

/** A call as the sheet shows it: encoded the way it will be sent, then decoded with the same ABI. */
export function describeCall(call: ContractCall, self?: Address): Pick<SignRequest, 'functionName' | 'args' | 'data'> {
  const abi = call.abi as Abi;
  let data: Hex;
  try {
    data = encodeFunctionData({ abi, functionName: call.functionName, args: call.args } as never);
  } catch {
    return { functionName: call.functionName, args: (call.args ?? []).map((v, i) => ({ name: `#${i + 1}`, value: hex(v) })) };
  }
  return describeData(abi, data, self) ?? { functionName: call.functionName, data };
}

/** Decodes call data with `abi`; undefined when it doesn't fit. */
export function describeData(abi: Abi, data: Hex, self?: Address): Pick<SignRequest, 'functionName' | 'args'> | undefined {
  try {
    const fn = functionOf(abi, data);
    if (!fn) return undefined;
    const { args } = decodeFunctionData({ abi: [fn], data });
    const list = (args as readonly unknown[] | undefined) ?? [];
    return { functionName: fn.name, args: fn.inputs.map((p, i) => ({ name: p.name || `#${i + 1}`, value: argText(p, list[i], abi, self) })) };
  } catch {
    return undefined;
  }
}

/** A website's (or any) raw transaction: decoded when it calls a known contract, else the raw data. */
export function describeRaw(to: Address | undefined, data: Hex | undefined, self?: Address): Pick<SignRequest, 'functionName' | 'args' | 'data'> {
  if (!data || data === '0x') return { functionName: to ? 'transfer BNB' : undefined };
  const abi = to ? ABI_OF.get(getAddress(to)) : undefined;
  const known = abi ? describeData(abi, data, self) : undefined;
  return known ?? { functionName: data.length >= 10 ? `${data.slice(0, 10)} (unknown function)` : undefined, data };
}

/** Typed data as the sheet shows it: each field of the message, encrypted ones as "hidden". */
export function describeTypedData(def: TypedDataDefinition, self?: Address): Pick<SignRequest, 'functionName' | 'args' | 'contract'> {
  const types = (def.types ?? {}) as Record<string, readonly { name: string; type: string }[]>;
  const primary = def.primaryType as string;
  const fields = types[primary] ?? [];
  const message = (def.message ?? {}) as Record<string, unknown>;
  const field = (f: { name: string; type: string }, v: unknown): string => {
    const nested = types[f.type.replace(/\[\d*\]$/, '')];
    if (nested && v && typeof v === 'object') {
      const items = Array.isArray(v) ? v : [v];
      return items.map((x) => nested.map((n) => `${n.name}: ${field(n, (x as Record<string, unknown>)[n.name])}`).join(', ')).join('; ');
    }
    return argText({ name: f.name, type: f.type } as AbiParameter, v, undefined, self);
  };
  const domain = (def.domain ?? {}) as { name?: string; verifyingContract?: string };
  const args = [
    ...(domain.name ? [{ name: 'for', value: String(domain.name) }] : []),
    ...fields.map((f) => ({ name: f.name, value: field(f, message[f.name]) })),
  ];
  const vc = domain.verifyingContract;
  const contract = vc && isAddress(vc, { strict: false })
    ? { address: getAddress(vc), name: self && getAddress(vc) === getAddress(self) ? 'this account itself (SnapSubAccount code)' : contractName(vc) }
    : undefined;
  return { functionName: primary, args, contract };
}

// ------------------------------------------------------------------ the gate

/** The request without what the gate fills in (intent, step, planned). */
export type Draft = Omit<SignRequest, 'intent' | 'step' | 'planned' | 'account'>;

interface ActionState {
  step: number;
  /** The user confirmed the plan (or the screen said it is pre-confirmed). */
  confirmed: boolean;
  /** How many times each planned step was used. */
  used: number[];
}

/** Whether request `r` fits planned step `p`. */
function fits(p: PlannedSignature, r: Draft): boolean {
  if ((p.kind ?? 'transaction') !== r.kind) return false;
  if (p.functionName && p.functionName !== r.functionName) return false;
  if (p.contract && (!r.contract || getAddress(p.contract) !== getAddress(r.contract.address))) return false;
  return true;
}

export interface Gate {
  /** Whether a hook is set (else every check passes at once). */
  readonly active: boolean;
  /** Asks before `account` signs what `draft` describes; throws UserRejectedError on a no. */
  check(account: { address: Address }, draft: Draft, opts?: ActionOptions): Promise<void>;
  /** Asks before a contract call (decoded with its ABI). `fee` in wei when known. */
  transaction(account: { address: Address }, call: ContractCall, opts?: ActionOptions, fee?: bigint, extra?: Partial<Draft>): Promise<void>;
  typedData(account: { address: Address }, def: TypedDataDefinition, opts?: ActionOptions, extra?: Partial<Draft>): Promise<void>;
  message(account: { address: Address }, message: string, opts?: ActionOptions): Promise<void>;
  /** An EIP-7702 authorization: `delegate` is the code the account will run. */
  authorization(account: { address: Address }, delegate: Address, opts?: ActionOptions, extra?: Partial<Draft>): Promise<void>;
  /**
   * Asks about a call before its encrypted inputs exist (encryption takes about 30 s through the mixnet, so the user
   * confirms first, not after the wait). Pass placeholder handles: encrypted inputs show as "hidden" either way.
   * Returns options to send the real call with: the next write of the same function by the same account won't ask.
   */
  ahead(account: { address: Address }, call: ContractCall, opts?: ActionOptions, extra?: Partial<Draft>): Promise<ActionOptions | undefined>;
  /** Whether `opts` came from ahead() for this account and call (write() then skips asking). */
  isAhead(opts: ActionOptions | undefined, account: { address: Address }, call: ContractCall): boolean;
  /**
   * ONE sheet for several calls sent as one transaction (an account's sponsored batch). Each call takes an unused
   * planned step of the intent that fits it; when every call found one and the plan is already confirmed, there is no
   * sheet. Otherwise one sheet (SignRequest.calls lists every call; contract/functionName/args are the main call's,
   * the last that isn't an approval) whose yes confirms the plan and uses up every matched step.
   */
  batch(account: { address: Address }, calls: readonly (ContractCall | RawCall)[], opts?: ActionOptions, extra?: Partial<Draft>): Promise<boolean>;
}

const AHEAD = Symbol('snap-confirmed-ahead');
const IN_PUBLIC = Symbol('snap-main-in-public');

/**
 * Options for a platform's call made from the main account (main-account mode, protocols/types.ts MAIN_ACCOUNT): the
 * sheet marks the signer public (SigningAccount.public). The intent object is kept, so one action still asks once.
 */
export function inPublic(opts?: ActionOptions): ActionOptions {
  return { ...opts, [IN_PUBLIC]: true } as ActionOptions;
}
const isInPublic = (opts?: ActionOptions) => !!opts && (opts as Record<symbol, unknown>)[IN_PUBLIC] === true;
const aheadKey = (account: { address: Address }, call: ContractCall) =>
  `${getAddress(account.address)}:${getAddress(call.address)}:${call.functionName}`;

export interface GateDeps {
  confirm?: (request: SignRequest) => Promise<boolean>;
  /** Who an account is (main, sub-wallet n and its label, receive address n, a website's sub-wallet). */
  accountOf: (account: { address: Address }) => Promise<SigningAccount>;
  /**
   * For a sheet asked ahead (Gate.ahead), before the fee can be estimated: the main account's gas-account note
   * (SnapConfig.autoGas and low on BNB), or an account's sponsored network fee (SignRequest.networkFee), or undefined.
   */
  gasExtra?: (account: { address: Address }, call?: ContractCall) => Promise<Partial<Draft> | undefined>;
}

export function createGate({ confirm, accountOf, gasExtra }: GateDeps): Gate {
  /** Per action: keyed by the intent object the screen passes for every call of that action. */
  const actions = new WeakMap<SignIntent, ActionState>();

  async function check(account: { address: Address }, draft: Draft, opts?: ActionOptions) {
    opts?.signal?.throwIfAborted();
    if (!confirm) return;
    const intent = opts?.intent;
    let state: ActionState | undefined;
    if (intent) {
      state = actions.get(intent);
      if (!state) actions.set(intent, (state = { step: 0, confirmed: !!intent.preConfirmed, used: (intent.steps ?? []).map(() => 0) }));
    }
    const step = state ? ++state.step : 1;
    // Without a plan, an intent covers its first signature only.
    const slot = intent?.steps
      ? intent.steps.findIndex((p, i) => state!.used[i]! < (p.repeat ?? 1) && fits(p, draft))
      : step === 1 ? 0 : -1;
    const planned = !!intent && slot >= 0;
    if (planned && state!.confirmed) {
      if (intent!.steps) state!.used[slot]!++;
      return;
    }
    const who = await accountOf(account);
    const signer = who.kind === 'main' && isInPublic(opts) ? { ...who, public: true } : who;
    const ok = await confirm({ ...draft, intent, account: signer, step, planned: planned || !intent });
    // A remote session may have expired or been revoked while its sheet was open.
    opts?.signal?.throwIfAborted();
    if (!ok) throw new UserRejectedError();
    if (planned) {
      state!.confirmed = true;
      if (intent!.steps) state!.used[slot]!++;
    }
  }

  /** True when a sheet was shown (and confirmed); false when none was needed (no hook, or a plan already confirmed). */
  const batch: Gate['batch'] = async (account, calls, opts, extra) => {
    opts?.signal?.throwIfAborted();
    if (!confirm || calls.length === 0) return false;
    const listed = calls.map((c) => describeBatchCall(c, account.address));
    const drafts: Draft[] = listed.map((c) => ({ kind: 'transaction', contract: c.contract, functionName: c.functionName }));
    const intent = opts?.intent;
    let state: ActionState | undefined;
    if (intent) {
      state = actions.get(intent);
      if (!state) actions.set(intent, (state = { step: 0, confirmed: !!intent.preConfirmed, used: (intent.steps ?? []).map(() => 0) }));
    }
    // Each call takes one unused planned step that fits it (counted on a copy until the sheet is settled). Without
    // steps, an intent covers its first signature only: the whole batch is one.
    const used = state ? [...state.used] : [];
    let all = !!intent;
    if (intent?.steps) {
      for (const d of drafts) {
        const slot = intent.steps.findIndex((p, i) => used[i]! < (p.repeat ?? 1) && fits(p, d));
        if (slot < 0) all = false;
        else used[slot]!++;
      }
    } else if (state) {
      all = state.step === 0;
    }
    const step = state ? ++state.step : 1;
    if (state && all && state.confirmed) {
      state.used = used;
      return false;
    }
    const main = listed.filter((c) => c.functionName !== 'approve').at(-1) ?? listed.at(-1)!;
    const value = calls.reduce((t, c) => t + (c.value ?? 0n), 0n);
    const who = await accountOf(account);
    const signer = who.kind === 'main' && isInPublic(opts) ? { ...who, public: true } : who;
    const ok = await confirm({
      kind: 'transaction',
      contract: main.contract,
      functionName: main.functionName,
      args: main.args,
      ...(main.data ? { data: main.data } : {}),
      value: value > 0n ? value : undefined,
      calls: listed,
      ...extra,
      intent,
      account: signer,
      step,
      planned: all || !intent,
    });
    // A remote session may have expired or been revoked while its sheet was open.
    opts?.signal?.throwIfAborted();
    if (!ok) throw new UserRejectedError();
    if (state) {
      state.confirmed = true;
      state.used = used;
    }
    return true;
  };

  const transaction: Gate['transaction'] = async (account, call, opts, fee, extra) => {
    if (!confirm) return;
    const address = getAddress(call.address);
    const name = address === getAddress(account.address) ? 'this account itself (SnapSubAccount code)' : contractName(address);
    await check(account, { kind: 'transaction', contract: { address, name }, ...describeCall(call, account.address), value: call.value, fee, ...extra }, opts);
  };

  return {
    get active() {
      return !!confirm;
    },
    check,
    transaction,
    batch,
    async typedData(account, def, opts, extra) {
      if (!confirm) return;
      await check(account, { kind: 'typed-data', ...describeTypedData(def, account.address), ...extra }, opts);
    },
    async message(account, message, opts) {
      if (!confirm) return;
      await check(account, { kind: 'message', message, functionName: 'personal_sign' }, opts);
    },
    async authorization(account, delegate, opts, extra) {
      if (!confirm) return;
      const address = getAddress(delegate);
      await check(account, {
        kind: 'authorization',
        contract: { address, name: contractName(address) },
        functionName: 'EIP-7702 authorization',
        ...extra,
        notes: [`This account will run the code at ${address}${contractName(address) ? ` (${contractName(address)})` : ''} until it signs another authorization.`, ...(extra?.notes ?? [])],
      }, opts);
    },
    async ahead(account, call, opts, extra) {
      if (!confirm) return opts;
      const gas = await gasExtra?.(account, call).catch(() => undefined);
      const merged = gas ? { ...gas, ...extra, notes: [...(gas.notes ?? []), ...(extra?.notes ?? [])] } : extra;
      await transaction(account, call, opts, undefined, merged);
      return { ...opts, [AHEAD]: aheadKey(account, call) } as ActionOptions;
    },
    isAhead(opts, account, call) {
      return !!opts && (opts as Record<symbol, unknown>)[AHEAD] === aheadKey(account, call);
    },
  };
}

/** A zero handle and an empty proof: the stand-ins for encrypted inputs when asking ahead (shown as "hidden"). */
export const PLACEHOLDER_HANDLE = `0x${'0'.repeat(64)}` as Hex;

/**
 * Options for a signature that finishes something the user already confirmed (a relay withdrawal): its intent is
 * pre-confirmed for exactly that one step, so it goes ahead without a sheet. Anything else still asks.
 */
export function followUp(title: string, step: PlannedSignature): ActionOptions {
  return { intent: { title, preConfirmed: true, steps: [step] } };
}
