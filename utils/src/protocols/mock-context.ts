import { getAddress, keccak256, toHex, type Hex } from 'viem';

import type { AccountRef, ActionOptions, Address, AssetSymbol, BatchResult, GasApi, NetworkFee, Step } from '../api.ts';
import { ASSETS } from '../chain.ts';
import { followUp, inPublic, type Gate } from '../confirm.ts';
import { DRIP_STEP, dripTarget, gasNote, shortOf } from '../gas.ts';
import type { Session } from '../keys.ts';
import { createFunding } from './funding.ts';
import { MAIN_ACCOUNT, type FundingDeps, type MockProtocolContext, type ProtocolKey, type SendCallsOpts } from './types.ts';

/**
 * The demo sub-wallets' balances, kept by mock.ts (the same ones subWallets.list() shows). Amounts in 6-decimal units.
 * MAIN_ACCOUNT stands for the demo main account's public balances.
 */
export interface MockLedger {
  balance(subWallet: number, asset: AssetSymbol): bigint;
  adjust(subWallet: number, asset: AssetSymbol, delta: bigint): void;
  gas(subWallet: number): bigint;
  spendGas(subWallet: number, wei: bigint): void;
  addGas(subWallet: number, wei: bigint): void;
}

/**
 * The demo sponsor (mock.ts): who pays an account's batch and how much, as live's sendCalls decides it. Fees: 0.02 USDC
 * from the account when it keeps at least 0.04 USDC after the action; else $0.02 from the gas account (autoGas on and
 * enough in it); else 0.0001 BNB from the account; else NoFeePayerError.
 */
export interface MockSponsor {
  /** The fee for account `i`'s next batch, after what it spends; throws NoFeePayerError (nothing sent) when no one can pay. */
  fee(i: number, spends: readonly { asset: AssetSymbol; amount: bigint }[], estimate: boolean, opts?: { canLeave?: boolean }): NetworkFee;
  /** Takes the fee from whoever pays it. */
  charge(i: number, fee: NetworkFee): void;
}

export interface MockContextDeps {
  session: () => Session;
  speed: number;
  gate: Gate;
  ledger: MockLedger;
  /** The demo relay's sizing and fundAndWait (mock.ts). */
  funding: FundingDeps;
  /** The demo gas station, for automatic gas (SnapConfig.autoGas). */
  gas?: Pick<GasApi, 'ensureGas'>;
  autoGas?: () => boolean;
  /** An app signed something as account `i` (as live's context `used`): the core records it in SubWallet.apps. */
  onUse?: (key: ProtocolKey, i: number) => void;
  /** The demo sponsor (mock.ts). Without it, accounts' batches are free (tests). */
  sponsor?: MockSponsor;
}

/** The asset a token address (an underlying ERC-20, or 'native' BNB) is, for the demo ledger. */
export function assetOfToken(token: Address | 'native'): AssetSymbol | undefined {
  if (token === 'native') return 'BNB';
  const t = getAddress(token);
  return Object.values(ASSETS).find((a) => getAddress(a.underlying) === t)?.symbol;
}

/** The demo's stand-in network fee, as mock.ts: 100,000 gas at 2 gwei. */
export const MOCK_FEE = 100_000n * 2_000_000_000n;
const STEPS: [Step, number][] = [['signing', 300], ['sending', 600], ['confirming', 1500]];

let seq = 0;
const fakeHash = (): Hex => keccak256(toHex(`snap-mock-protocol-${Date.now()}-${seq++}`));

export function createMockProtocolContext(d: MockContextDeps, key: ProtocolKey): MockProtocolContext {
  const sleep = (ms: number, signal?: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const t = setTimeout(resolve, ms * d.speed);
      signal?.addEventListener('abort', () => {
        clearTimeout(t);
        reject(signal.reason);
      });
    });
  const account = (i: number) => {
    if (i === MAIN_ACCOUNT) return d.session().main;
    if (!Number.isInteger(i) || i < 0) throw new Error('No such account');
    return d.session().subWallet(i);
  };
  const memories = new Map<number, unknown>();
  const mark = async <T>(i: number, p: Promise<T>): Promise<T> => {
    const v = await p;
    if (i >= 0) d.onUse?.(key, i);
    return v;
  };
  /** Main-account mode: the sheet marks the main account public (SigningAccount.public). */
  const as = (i: number, opts?: ActionOptions) => (i === MAIN_ACCOUNT ? inPublic(opts) : opts);
  const refOf = (i: number): AccountRef => (i === MAIN_ACCOUNT ? { kind: 'main' } : { kind: 'subWallet', index: i });
  /** As live write(): with automatic gas, an account short of 1.1x the fee gets BNB from the gas account first (up to 1.25x). */
  async function askAndFuel(i: number, call: Parameters<Gate['transaction']>[1], opts?: ActionOptions) {
    const have = d.ledger.gas(i);
    const short = !!d.gas && !!d.autoGas?.() && shortOf(have, MOCK_FEE);
    const target = dripTarget(MOCK_FEE);
    await d.gate.transaction(account(i), call, as(i, opts), MOCK_FEE, short ? gasNote(refOf(i), target - have) : undefined);
    if (short) {
      try {
        await d.gas!.ensureGas(refOf(i), target, { ...followUp('Network fee from your gas account', DRIP_STEP), onProgress: opts?.onProgress });
      } catch (error) {
        // As live: an account that holds the fee itself goes ahead when the station can't help.
        if (have < MOCK_FEE) throw error;
      }
    }
  }

  /** One batch from an account: one sheet with the demo fee, the progress once, one hash. */
  async function sendCalls(i: number, calls: Parameters<Gate['transaction']>[1][], opts?: SendCallsOpts): Promise<BatchResult> {
    const a = account(i);
    if (calls.length === 0) throw new Error('Nothing to send');
    if (i === MAIN_ACCOUNT) {
      const hashes: Hex[] = [];
      for (const call of calls) {
        await askAndFuel(i, call, opts);
        for (const [step, ms] of STEPS) {
          opts?.onProgress?.({ step });
          await sleep(ms, opts?.signal);
        }
        d.ledger.spendGas(i, MOCK_FEE / 4n);
        hashes.push(fakeHash());
      }
      await mark(i, Promise.resolve());
      return { hash: hashes.at(-1)!, hashes };
    }
    const spends = (opts?.spends ?? []).flatMap((x) => {
      const asset = assetOfToken(x.token);
      return asset ? [{ asset, amount: x.amount }] : [];
    });
    // The BNB the calls send, less what earlier calls deliver (nativeIn: a USDC to BNB swap ahead of a buy).
    const value = calls.reduce((t, c) => t + (c.value ?? 0n), 0n);
    const own = value > (opts?.nativeIn ?? 0n) ? value - (opts?.nativeIn ?? 0n) : 0n;
    if (own > 0n) spends.push({ asset: 'BNB', amount: own / 10n ** 12n });
    // Who pays is known before the sheet: with no payer, nothing is asked or sent.
    const estimate = d.sponsor?.fee(i, spends, true);
    const final = estimate ? d.sponsor!.fee(i, spends, false) : undefined;
    const later = final ? sleep(300).then(() => final, () => undefined) : undefined;
    const shown = await d.gate.batch(a, calls, as(i, opts), estimate ? { networkFee: estimate, ...(later ? { networkFeeLater: later } : {}) } : undefined);
    // A plan confirmed earlier showed no fee: the gas account (the server learns whose account this is) asks first.
    if (!shown && estimate?.payer === 'gas-account') {
      const title = 'The network fee comes from your gas account';
      await d.gate.batch(a, calls, { ...as(i, opts), intent: { ...(opts?.intent ?? { title }), title, steps: undefined, preConfirmed: false } }, { networkFee: estimate });
    }
    let charged = false;
    for (const [step, ms] of STEPS) {
      // The fee is taken as the transaction goes out (as live: the sponsor's batch pays it on-chain), so the balances
      // already show it while the progress runs; once sent, a cancel no longer stops it.
      if (step === 'sending' && final && !charged) {
        d.sponsor!.charge(i, final);
        charged = true;
      }
      opts?.onProgress?.({ step, ...(step === 'sending' && final ? { detail: 'SNAP! is sending it and paying the BNB' } : {}) });
      await sleep(ms, charged ? undefined : opts?.signal);
    }
    if (final && !charged) d.sponsor!.charge(i, final);
    const hash = fakeHash();
    await mark(i, Promise.resolve());
    return { hash, hashes: [hash], ...(final ? { fee: { payer: final.payer, ...(final.token ? { token: final.token } : {}), amount: final.amount } } : {}) };
  }

  return {
    key,
    address: (i) => account(i).address,
    sleep,
    sendCalls,
    gasless: (i) => (i === MAIN_ACCOUNT ? !!d.autoGas?.() : true),
    async feeReserve(i, token) {
      if (i === MAIN_ACCOUNT || !d.sponsor) return 0n;
      const asset = assetOfToken(token);
      if (asset !== 'USDC') return 0n;
      // USDC is kept back only when it is the only way to pay: the demo's cap is 0.04 USDC.
      try {
        d.sponsor.fee(i, [{ asset: 'USDC', amount: d.ledger.balance(i, 'USDC') }], true);
        return 0n;
      } catch {
        return 40_000n;
      }
    },
    async send(i, calls, opts) {
      account(i);
      if (calls.length === 0) return [];
      const r = await sendCalls(i, calls, opts);
      return i === MAIN_ACCOUNT ? r.hashes.map((hash) => ({ hash })) : calls.map(() => ({ hash: r.hash }));
    },
    async signTypedData(i, def, opts, extra) {
      const a = account(i);
      await d.gate.typedData(a, def, as(i, opts), extra);
      opts?.onProgress?.({ step: 'signing' });
      await sleep(200, opts?.signal);
      return mark(i, a.signTypedData(def));
    },
    async signMessage(i, message, opts) {
      const a = account(i);
      await d.gate.message(a, message, as(i, opts));
      await sleep(200, opts?.signal);
      return mark(i, a.signMessage({ message }));
    },
    confirm: (i, draft, opts) => mark(i, d.gate.check(account(i), draft, as(i, opts))),
    wallet: d.ledger,
    ...createFunding(d.funding),
    memory<T>(i: number, init: () => T): T {
      if (!memories.has(i)) memories.set(i, init());
      return memories.get(i) as T;
    },
  };
}
