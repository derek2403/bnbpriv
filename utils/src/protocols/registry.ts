import { registerContracts } from '../confirm.ts';
import { createFunding } from './funding.ts';
import { PROTOCOL_KEYS, type FundingDeps, type ProtocolAdapters, type ProtocolKey, type ProtocolsApi } from './types.ts';

/** Builds snap.protocols from one adapter per key (live or demo). Each adapter's contracts are named on the sheet. */
export function createProtocolsApi(make: { [K in ProtocolKey]: () => ProtocolAdapters[K] }, funding: FundingDeps): ProtocolsApi {
  const adapters = {} as ProtocolAdapters;
  for (const key of PROTOCOL_KEYS) {
    const adapter = make[key]();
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
