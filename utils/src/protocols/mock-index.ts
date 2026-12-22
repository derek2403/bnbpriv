// The registry of in-app protocol integrations, demo mode: sample behaviour with the same confirmation sheets.
import { createAsterMock } from './aster.mock.ts';
import { createFlapMock } from './flap.mock.ts';
import { createMockProtocolContext, type MockContextDeps } from './mock-context.ts';
import { createPancakeSwapMock } from './pancakeswap.mock.ts';
import { createPredictFunMock } from './predictfun.mock.ts';
import { createProtocolsApi } from './registry.ts';
import type { ProtocolKey, ProtocolsApi } from './types.ts';
import { createVenusMock } from './venus.mock.ts';

/** `onMainUse(key)`: an adapter was used for the main account (registry.ts watchMainUse). */
export function createMockProtocols(d: MockContextDeps, onMainUse?: (key: ProtocolKey) => void): ProtocolsApi {
  return createProtocolsApi({
    pancakeswap: () => createPancakeSwapMock(createMockProtocolContext(d, 'pancakeswap')),
    aster: () => createAsterMock(createMockProtocolContext(d, 'aster')),
    venus: () => createVenusMock(createMockProtocolContext(d, 'venus')),
    predictfun: () => createPredictFunMock(createMockProtocolContext(d, 'predictfun')),
    flap: () => createFlapMock(createMockProtocolContext(d, 'flap')),
  }, d.funding, onMainUse);
}
