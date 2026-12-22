import { registerContracts } from '../confirm.ts';
import { createFunding } from './funding.ts';
import { MAIN_ACCOUNT, PROTOCOL_KEYS, type FundingDeps, type ProtocolAdapter, type ProtocolAdapters, type ProtocolKey, type ProtocolsApi } from './types.ts';

/** In a protocol's stored settings (the 'protocols' record, ctx.store): true once the main account used it. */
export const MAIN_USE = 'usedByMain';

/** The platforms the main account was used with, from the 'protocols' record (live) as markMainUse wrote it. */
export async function mainPlatformsIn(records: { load<T>(what: string, fallback: T): Promise<T> }): Promise<ProtocolKey[]> {
  const all = await records.load<Record<string, Record<string, unknown> | undefined>>('protocols', {});
  return PROTOCOL_KEYS.filter((k) => all?.[k]?.[MAIN_USE] === true);
}

/**
 * The adapter, telling `mark` whenever it is used for the main account (main-account mode): state(MAIN_ACCOUNT), or
 * any action whose first argument is MAIN_ACCOUNT. The portfolio then reads that platform's positions for the main
 * account too (protocols/positions.ts).
 */
export function watchMainUse<A>(adapter: ProtocolAdapter<A>, mark: () => void): ProtocolAdapter<A> {
  const actions = adapter.actions as Record<string, unknown>;
  const watched: Record<string, unknown> = {};
  for (const [name, fn] of Object.entries(actions ?? {})) {
    watched[name] =
      typeof fn === 'function'
        ? (...args: unknown[]) => {
            if (args[0] === MAIN_ACCOUNT) mark();
            return (fn as (...a: unknown[]) => unknown).apply(actions, args);
          }
        : fn;
  }
  return {
    ...adapter,
    state(i: number) {
      if (i === MAIN_ACCOUNT) mark();
      return adapter.state(i);
    },
    actions: watched as A,
  };
}

/**
 * Builds snap.protocols from one adapter per key (live or demo). Each adapter's contracts are named on the sheet.
 * `onMainUse(key)` runs each time an adapter is used for the main account (see watchMainUse).
 *
 * `onUse(key, i)`: an adapter signed something as account `i` >= 0. Each `make` gets its key's `used(i)` and hands it
 * to its context (protocols/context.ts, mock-context.ts), which calls it after a send, a signature or a confirmed API
 * action: an account's apps (SubWallet.apps) come from what was signed, not from the arguments, since some actions
 * take numbers that aren't accounts (a market id) and reads don't count.
 */
export function createProtocolsApi(
  make: { [K in ProtocolKey]: (used: (i: number) => void) => ProtocolAdapters[K] },
  funding: FundingDeps,
  onMainUse?: (key: ProtocolKey) => void,
  onUse?: (key: ProtocolKey, i: number) => void,
): ProtocolsApi {
  const adapters = {} as ProtocolAdapters;
  for (const key of PROTOCOL_KEYS) {
    const made = make[key]((i) => {
      if (Number.isInteger(i) && i >= 0) onUse?.(key, i);
    });
    const adapter = onMainUse ? watchMainUse(made as ProtocolAdapter<unknown>, () => onMainUse(key)) : made;
    if (adapter.meta.contracts?.length) registerContracts(adapter.meta.contracts);
    (adapters as unknown as Record<ProtocolKey, unknown>)[key] = adapter;
  }
  const has = (id: string): id is ProtocolKey => (PROTOCOL_KEYS as readonly string[]).includes(id);
  return {
    ...createFunding(funding),
    list: () => PROTOCOL_KEYS.map((k) => adapters[k].meta),
    has,
    get<K extends ProtocolKey>(id: K): ProtocolAdapters[K] {
      if (!has(id)) throw new Error(`No in-app integration for ${String(id)}`);
      return adapters[id];
    },
  };
}
