// The registry of in-app protocol integrations, live mode (on the Snap object as snap.protocols). Demo mode:
// mock-index.ts, kept apart so the demo bundle never loads the live adapters.
import type { LiveModuleDeps } from '../live/deps.ts';
import { createAster } from './aster.ts';
import { createProtocolContext } from './context.ts';
import { createFlap } from './flap.ts';
import { createPancakeSwap } from './pancakeswap.ts';
import { createPredictFun } from './predictfun.ts';
import { createProtocolsApi, MAIN_USE } from './registry.ts';
import type { FundingDeps, ProtocolKey, ProtocolsApi } from './types.ts';
import { createVenus } from './venus.ts';

export { createMockProtocols } from './mock-index.ts';
export * from './types.ts';

export function createProtocols(d: LiveModuleDeps, funding: FundingDeps): ProtocolsApi {
  // Which platforms the main account was used with, kept in the sealed 'protocols' record (per wallet), so Home reads
  // their positions for the main account too. Written once per wallet and platform.
  const marked = new Set<string>();
  const onMainUse = (key: ProtocolKey) => {
    let id: string;
    try {
      id = `${d.session().main.address}:${key}`;
    } catch {
      return; // locked
    }
    if (marked.has(id)) return;
    marked.add(id);
    void d.records
      .update<Record<string, Record<string, unknown> | undefined>>('protocols', {}, (all) => (all[key]?.[MAIN_USE] === true ? all : { ...all, [key]: { ...all[key], [MAIN_USE]: true } }))
      .catch(() => marked.delete(id));
  };
  return createProtocolsApi({
    pancakeswap: () => createPancakeSwap(createProtocolContext(d, 'pancakeswap', funding)),
    aster: () => createAster(createProtocolContext(d, 'aster', funding)),
    venus: () => createVenus(createProtocolContext(d, 'venus', funding)),
    predictfun: () => createPredictFun(createProtocolContext(d, 'predictfun', funding)),
    flap: () => createFlap(createProtocolContext(d, 'flap', funding)),
  }, funding, onMainUse);
}
