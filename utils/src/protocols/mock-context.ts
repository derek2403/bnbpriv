import { keccak256, toHex, type Hex } from 'viem';

import type { AccountRef, ActionOptions, AssetSymbol, GasApi, Step } from '../api.ts';
import { followUp, inPublic, type Gate } from '../confirm.ts';
import { AUTO_GAS_TARGET, DRIP_STEP, gasNote } from '../gas.ts';
import type { Session } from '../keys.ts';
import { createFunding } from './funding.ts';
import { MAIN_ACCOUNT, type FundingDeps, type MockProtocolContext, type ProtocolKey } from './types.ts';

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
    if (!Number.isInteger(i) || i < 0) throw new Error('No such sub-wallet');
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
  /** As live write(): with automatic gas, an account short of 1.5x the fee gets BNB from the gas account first. */
  async function askAndFuel(i: number, call: Parameters<Gate['transaction']>[1], opts?: ActionOptions) {
    const have = d.ledger.gas(i);
    const short = !!d.gas && !!d.autoGas?.() && have < (MOCK_FEE * 3n) / 2n;
    const target = MOCK_FEE * AUTO_GAS_TARGET;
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

  return {
    key,
    address: (i) => account(i).address,
    sleep,
    async send(i, calls, opts) {
      account(i);
      const out = [];
      for (const call of calls) {
        await askAndFuel(i, call, opts);
        for (const [step, ms] of STEPS) {
          opts?.onProgress?.({ step });
          await sleep(ms, opts?.signal);
        }
        d.ledger.spendGas(i, MOCK_FEE / 4n);
        out.push({ hash: fakeHash() });
      }
      if (calls.length) await mark(i, Promise.resolve());
      return out;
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
