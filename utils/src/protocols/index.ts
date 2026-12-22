// The registry of in-app protocol integrations, live mode (on the Snap object as snap.protocols). Demo mode:
// mock-index.ts, kept apart so the demo bundle never loads the live adapters.
import type { LiveModuleDeps } from '../live/deps.ts';
import { createAster } from './aster.ts';
import { createProtocolContext } from './context.ts';
import { createFlap } from './flap.ts';
import { createPancakeSwap } from './pancakeswap.ts';
import { createPredictFun } from './predictfun.ts';
import { createProtocolsApi } from './registry.ts';
import type { ProtocolsApi } from './types.ts';
import { createVenus } from './venus.ts';

export { createMockProtocols } from './mock-index.ts';
export * from './types.ts';

export function createProtocols(d: LiveModuleDeps): ProtocolsApi {
  return createProtocolsApi({
    pancakeswap: () => createPancakeSwap(createProtocolContext(d, 'pancakeswap')),
    aster: () => createAster(createProtocolContext(d, 'aster')),
    venus: () => createVenus(createProtocolContext(d, 'venus')),
    predictfun: () => createPredictFun(createProtocolContext(d, 'predictfun')),
    flap: () => createFlap(createProtocolContext(d, 'flap')),
  });
}
