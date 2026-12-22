// The registry of in-app protocol integrations, demo mode: sample behaviour with the same confirmation sheets.
import { createAsterMock } from './aster.mock.ts';
import { createFlapMock } from './flap.mock.ts';
import { createMockProtocolContext, type MockContextDeps } from './mock-context.ts';
import { createPancakeSwapMock } from './pancakeswap.mock.ts';
import { createPredictFunMock } from './predictfun.mock.ts';
import { createProtocolsApi } from './registry.ts';
import type { ProtocolKey, ProtocolsApi } from './types.ts';
import { createVenusMock } from './venus.mock.ts';

/**
 * `onMainUse(key)`: an adapter was used for the main account (registry.ts watchMainUse). `d.onUse(key, i)`: an adapter
 * signed something as account `i` (recorded in its apps, as live).
 */
export function createMockProtocols(d: MockContextDeps, onMainUse?: (key: ProtocolKey) => void): ProtocolsApi {
  const ctx = (key: ProtocolKey, used: (i: number) => void) => createMockProtocolContext({ ...d, onUse: (_k, i) => used(i) }, key);
  return createProtocolsApi({
    pancakeswap: (used) => createPancakeSwapMock(ctx('pancakeswap', used)),
    aster: (used) => createAsterMock(ctx('aster', used)),
    venus: (used) => createVenusMock(ctx('venus', used)),
    predictfun: (used) => createPredictFunMock(ctx('predictfun', used)),
    flap: (used) => createFlapMock(ctx('flap', used)),
  }, d.funding, onMainUse, d.onUse);
}
