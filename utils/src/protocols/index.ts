// The registry of in-app protocol integrations, live mode (on the Snap object as snap.protocols). Demo mode:
// mock-index.ts, kept apart so the demo bundle never loads the live adapters.
import type { LiveModuleDeps } from '../live/deps.ts';
import { createAster } from './aster.ts';
import { createProtocolContext } from './context.ts';
import { createFlap } from './flap.ts';
import { createPancakeSwap } from './pancakeswap.ts';
import { createPredictFun } from './predictfun.ts';
import { createProtocolsApi } from './registry.ts';
import type { FundingDeps, ProtocolsApi } from './types.ts';
import { createVenus } from './venus.ts';

export { createMockProtocols } from './mock-index.ts';
export * from './types.ts';

export function createProtocols(d: LiveModuleDeps, funding: FundingDeps): ProtocolsApi {
  return createProtocolsApi({
    pancakeswap: () => createPancakeSwap(createProtocolContext(d, 'pancakeswap', funding)),
    aster: () => createAster(createProtocolContext(d, 'aster', funding)),
    venus: () => createVenus(createProtocolContext(d, 'venus', funding)),
    predictfun: () => createPredictFun(createProtocolContext(d, 'predictfun', funding)),
    flap: () => createFlap(createProtocolContext(d, 'flap', funding)),
  }, funding);
}
