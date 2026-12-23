import { getAddress, type PublicClient } from 'viem';

import type { AccountRef, ActionOptions, Address, EnsureGasResult, GasApi, GasInfo, Hex, PaymentsApi } from '../api.ts';
import { GasAccountEmptyError } from '../api.ts';
import { ASSETS } from '../chain.ts';
import { registerContracts } from '../confirm.ts';
import { confidentialAssetAbi } from '../generated/abis.ts';
import { dripNonce, dripOptions, gasAccountTyped, gasDripTyped, gasJson, parseGasAccount, parseGasInfo, topUpIntent } from '../gas.ts';
import type { LiveModuleDeps } from './deps.ts';

/**
 * The prepaid gas account, live (api.ts GasApi; wire format in ../gas.ts). Top-ups are confidential USDC transfers
 * to the station; drips are BNB the station sends one of this wallet's accounts, signed for by the main account.
 */

/** GET /gas/info is cached this long (the BNB price in it moves slowly). */
const INFO_TTL_MS = 60_000;
/** How long a drip request may stay valid. */
const DRIP_DEADLINE_S = 600;
/** Tries to get a top-up credited right after it is mined (the station decrypts the amount first). */
const TOPUP_TRIES = 3;
const TOPUP_RETRY_MS = 5_000;
const ZERO_HANDLE = `0x${'0'.repeat(64)}` as Hex;

export interface GasDeps extends Pick<LiveModuleDeps, 'publicClient' | 'soloClient' | 'session' | 'records' | 'backendUrl' | 'fetch' | 'gate' | 'zama'> {
  /** payments.send: the top-up is a confidential transfer like any other. */
  send: PaymentsApi['send'];
  /** Waits between top-up credit tries (tests pass a fast one). */
  sleep?: (ms: number) => Promise<void>;
}

interface GasRecord {
  /** Top-ups sent but not credited yet. */
  pending: Hex[];
}

export interface LiveGas extends GasApi {
  /**
   * For the write path: a drip for an account whose balance was just read, under options that pre-confirm it.
   * Skips the balance read ensureGas makes.
   */
  drip(ref: AccountRef, wantWei: bigint, balance: bigint, opts?: ActionOptions): Promise<EnsureGasResult>;
  /** The gas account's balance as last read or charged in this session (micro-USD), or undefined. No network. */
  lastBalance(): bigint | undefined;
  /** A balance the station answered elsewhere (a sponsored batch it charged). */
  noteBalance(balance: bigint): void;
  /** Whether the station is on, as GET /gas/info last said; undefined before the first answer. No network. */
  stationOn(): boolean | undefined;
}

export function createGas(d: GasDeps): LiveGas {
  /** The last balance seen, per main account. */
  let known: { main: Address; balance: bigint } | undefined;
  const mainNow = () => {
    try {
      return d.session().main.address;
    } catch {
      return undefined;
    }
  };
  const remember = (balance: bigint | undefined) => {
    const m = mainNow();
    if (m && balance !== undefined) known = { main: m, balance };
  };
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const main = () => d.session().main;
  const addressOf = (ref: AccountRef): Address => {
    const s = d.session();
    if (ref.kind === 'main') return s.main.address;
    if (!Number.isInteger(ref.index) || ref.index < 0) throw new Error('No such account');
    return ref.kind === 'subWallet' ? s.subWallet(ref.index).address : s.receive(ref.index).address;
  };
  /** Batched reads for the main account only: anything naming another address goes alone (deps.ts). */
  const clientOf = (ref: AccountRef): PublicClient => (ref.kind === 'main' ? d.publicClient : d.soloClient);

  async function call(path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await d.fetch(`${d.backendUrl}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
      body: body === undefined ? undefined : gasJson(body),
    });
    const parsed = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: res.status, body: parsed ?? {} };
  }
  const failure = (r: { status: number; body: Record<string, unknown> }) =>
    typeof r.body.error === 'string' ? r.body.error : `The gas station answered ${r.status}`;

  let cached: { at: number; info: Promise<GasInfo> } | undefined;
  /** The station's on/off as last answered (sponsored batches don't offer the gas account while it is off). */
  let lastEnabled: boolean | undefined;
  function info(): Promise<GasInfo> {
    if (cached && Date.now() - cached.at < INFO_TTL_MS) return cached.info;
    const p = call('/gas/info').then((r) => {
      if (r.status !== 200) throw new Error(failure(r));
      const i = parseGasInfo(r.body);
      lastEnabled = i.enabled;
      registerContracts([{ address: i.station, name: 'SNAP! gas station' }]);
      return i;
    });
    cached = { at: Date.now(), info: p };
    p.catch(() => (cached = undefined));
    return p;
  }

  /** A GasAccount signature by the main account (moves nothing, so no sheet): proves the wallet asks for its own account. */
  async function accountAuth() {
    const m = main();
    const ts = BigInt(Math.floor(Date.now() / 1000));
    return { main: m.address, ts: Number(ts), signature: await m.signTypedData(gasAccountTyped(m.address, ts)) };
  }
  const uint = (v: unknown) => (typeof v === 'string' && /^\d+$/.test(v)) || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) ? BigInt(v) : undefined;

  /**
   * POST /gas/topup for one sent transfer. The station credits each hash once (`credited` is false when it already
   * had), so asking again is safe; signed, the answer names the amount and the balance.
   */
  async function credit(hash: Hex): Promise<{ ok: boolean; amount?: bigint; balance?: bigint }> {
    const r = await call('/gas/topup', { ...(await accountAuth()), hash });
    if (r.status !== 200) return { ok: false };
    return { ok: true, amount: uint(r.body.amount), balance: uint(r.body.balance) };
  }

  const pendingList = () => d.records.load<GasRecord>('gas', { pending: [] }).then((r) => r.pending);
  const setPending = (change: (list: Hex[]) => Hex[]) => d.records.update<GasRecord>('gas', { pending: [] }, (r) => ({ ...r, pending: change(r.pending) }));

  /** Which of this wallet's accounts an address is, from the local records. */
  async function accountsByAddress() {
    const s = d.session();
    const [subs, receives] = await Promise.all([
      d.records.load<{ index: number; label?: string }[]>('subwallets', []).catch(() => []),
      d.records.load<{ index: number; label?: string }[]>('receive', []).catch(() => []),
    ]);
    const m = new Map<Address, AccountRef & { label?: string }>([[s.main.address, { kind: 'main' }]]);
    for (const r of subs) m.set(s.subWallet(r.index).address, { kind: 'subWallet', index: r.index, label: r.label });
    for (const r of receives) m.set(s.receive(r.index).address, { kind: 'receive', index: r.index, label: r.label });
    return m;
  }

  /** One drip per account at a time: two transactions from the same account at once share it. */
  const dripping = new Map<Address, Promise<EnsureGasResult>>();
  function drip(ref: AccountRef, wantWei: bigint, balance: bigint, opts?: ActionOptions): Promise<EnsureGasResult> {
    if (balance >= wantWei) return Promise.resolve({ toppedUp: false });
    const to = addressOf(ref);
    const running = dripping.get(to);
    if (running) return running;
    const p = dripOnce(ref, to, wantWei, balance, opts).finally(() => dripping.delete(to));
    dripping.set(to, p);
    return p;
  }

  async function dripOnce(ref: AccountRef, to: Address, wantWei: bigint, balance: bigint, opts?: ActionOptions): Promise<EnsureGasResult> {
    const i = await info();
    const want = wantWei > i.maxDripWei ? i.maxDripWei : wantWei;
    if (balance >= want) return { toppedUp: false };
    const m = main();
    const message = { main: m.address, to, wantWei: want, nonce: dripNonce(), deadline: BigInt(Math.floor(Date.now() / 1000) + DRIP_DEADLINE_S) };
    const typed = gasDripTyped(message);
    // A drip asked on its own gets its own sheet; inside an action, a planned GasDrip step (or a follow-up) covers it.
    await d.gate.typedData(m, typed, dripOptions(opts, ref, to, want));
    opts?.onProgress?.({ step: 'sending', detail: 'Getting the network fee from your gas account' });
    const signature = await m.signTypedData(typed);
    const r = await call('/gas/drip', { ...message, deadline: Number(message.deadline), signature });
    // 200 with no hash: the account already held enough, so nothing was sent or charged.
    if (r.status === 200 && r.body.hash === null) return { toppedUp: false, balanceUsd: uint(r.body.balance) === undefined ? undefined : Number(r.body.balance) / 1e6 };
    if (r.status !== 200 || typeof r.body.hash !== 'string') {
      const text = failure(r);
      // The station answers 402 when the gas account can't pay (its message says the same as the error's).
      if (r.status === 402) throw new GasAccountEmptyError();
      throw new Error(`The gas station couldn't send the network fee: ${text}`);
    }
    const hash = r.body.hash as Hex;
    // The station waited for its receipt; this wallet's RPC may lag behind it, and the transaction that follows is
    // simulated against it.
    await clientOf(ref).waitForTransactionReceipt({ hash });
    const cost = r.body.cost;
    const left = r.body.balance;
    return {
      toppedUp: true,
      hash,
      sentWei: typeof r.body.sentWei === 'string' || typeof r.body.sentWei === 'number' ? BigInt(r.body.sentWei) : undefined,
      costUsd: typeof cost === 'string' || typeof cost === 'number' ? Number(cost) / 1e6 : undefined,
      balanceUsd: typeof left === 'string' || typeof left === 'number' ? Number(left) / 1e6 : undefined,
    };
  }

  return {
    info,
    drip,
    lastBalance: () => (known && known.main === mainNow() ? known.balance : undefined),
    stationOn: () => lastEnabled,
    noteBalance: remember,
    async account() {
      // Top-ups whose credit was missed (closed tab, network) are asked for again first.
      for (const hash of await pendingList()) {
        if ((await credit(hash).catch(() => ({ ok: false }))).ok) await setPending((l) => l.filter((h) => h !== hash));
      }
      const r = await call('/gas/account', await accountAuth());
      if (r.status !== 200) throw new Error(failure(r));
      const accounts = await accountsByAddress();
      const { balance, history } = parseGasAccount(r.body, (to) => accounts.get(getAddress(to)));
      remember(balance);
      return { balance, balanceUsd: Number(balance) / 1e6, history, pending: (await pendingList()).length };
    },
    async topUp(amount, opts) {
      const i = await info();
      if (amount < i.minTopUp) throw new Error(`Top up at least ${Number(i.minTopUp) / 1e6} USDC`);
      const m = main();
      const token = ASSETS.USDC.confidential;
      // Checked first: a confidential transfer above the balance moves zero, and the station would credit nothing.
      opts?.onProgress?.({ step: 'decrypting', detail: 'Checking your private balance' });
      const handle = (await d.publicClient.readContract({ address: token, abi: confidentialAssetAbi, functionName: 'confidentialBalanceOf', args: [m.address] })) as Hex;
      const have = handle === ZERO_HANDLE ? 0n : (await d.zama.decrypt(m, token, [handle]))[0]!;
      if (amount > have) throw new Error(`Not enough private USDC: you have ${Number(have) / 1e6}`);
      const { hash } = await d.send('USDC', i.station, amount, { ...opts, intent: opts?.intent ?? topUpIntent(amount, i.station) });
      await setPending((l) => [...l, hash]);
      opts?.onProgress?.({ step: 'decrypting', detail: 'The gas station is reading the amount' });
      for (let n = 0; n < TOPUP_TRIES; n++) {
        const c = await credit(hash).catch(() => ({ ok: false as const, balance: undefined }));
        if (c.ok) {
          remember(c.balance);
          await setPending((l) => l.filter((h) => h !== hash));
          return { hash, credited: true, amount: c.amount, balanceUsd: c.balance === undefined ? undefined : Number(c.balance) / 1e6 };
        }
        if (n < TOPUP_TRIES - 1) await sleep(TOPUP_RETRY_MS);
      }
      return { hash, credited: false };
    },
    async ensureGas(ref, wantWei, opts) {
      const balance = await clientOf(ref).getBalance({ address: addressOf(ref) });
      return drip(ref, wantWei, balance, opts);
    },
  };
}
