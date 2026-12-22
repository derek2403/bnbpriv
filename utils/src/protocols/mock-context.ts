import { keccak256, toHex, type Hex } from 'viem';

import type { AssetSymbol, Step } from '../api.ts';
import type { Gate } from '../confirm.ts';
import type { Session } from '../keys.ts';
import type { MockProtocolContext, ProtocolKey } from './types.ts';

/** The demo sub-wallets' balances, kept by mock.ts (the same ones subWallets.list() shows). Amounts in 6-decimal units. */
export interface MockLedger {
  balance(subWallet: number, asset: AssetSymbol): bigint;
  adjust(subWallet: number, asset: AssetSymbol, delta: bigint): void;
  gas(subWallet: number): bigint;
  spendGas(subWallet: number, wei: bigint): void;
}

export interface MockContextDeps {
  session: () => Session;
  speed: number;
  gate: Gate;
  ledger: MockLedger;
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
    if (!Number.isInteger(i) || i < 0) throw new Error('No such sub-wallet');
    return d.session().subWallet(i);
  };
  const memories = new Map<number, unknown>();

  return {
    key,
    address: (i) => account(i).address,
    sleep,
    async send(i, calls, opts) {
      const a = account(i);
      const out = [];
      for (const call of calls) {
        await d.gate.transaction(a, call, opts, MOCK_FEE);
        for (const [step, ms] of STEPS) {
          opts?.onProgress?.({ step });
          await sleep(ms, opts?.signal);
        }
        d.ledger.spendGas(i, MOCK_FEE / 4n);
        out.push({ hash: fakeHash() });
      }
      return out;
    },
    async signTypedData(i, def, opts, extra) {
      const a = account(i);
      await d.gate.typedData(a, def, opts, extra);
      opts?.onProgress?.({ step: 'signing' });
      await sleep(200, opts?.signal);
      return a.signTypedData(def);
    },
    async signMessage(i, message, opts) {
      const a = account(i);
      await d.gate.message(a, message, opts);
      await sleep(200, opts?.signal);
      return a.signMessage({ message });
    },
    confirm: (i, draft, opts) => d.gate.check(account(i), draft, opts),
    wallet: d.ledger,
    memory<T>(i: number, init: () => T): T {
      if (!memories.has(i)) memories.set(i, init());
      return memories.get(i) as T;
    },
  };
}
