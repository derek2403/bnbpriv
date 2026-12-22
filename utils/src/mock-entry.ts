/**
 * The wallet core in mock mode only: sample data with realistic delays, and real keys. It never imports the
 * live code (Zama's SDK and its WebAssembly), so a UI preview stays small.
 *   import { createMockSnap } from '@snap/utils/mock';
 */
import type { Snap, SnapConfig } from './api.ts';
import { createKeys, memoryStore } from './keys.ts';
import { createMock } from './mock.ts';
import { createMockDapps } from './mock-dapp.ts';

export * from './api.ts';
export { formatAmount, parseAmount } from './amounts.ts';
export { ASSETS } from './chain.ts';

export function createMockSnap(config: Omit<SnapConfig, 'mode'> = {}): Snap {
  const keys = createKeys(config.storage ?? memoryStore());
  const mock = createMock({ session: () => keys.session(), speed: config.mockSpeed ?? 1 });
  const { session: _session, storedAddress: _stored, ...publicKeys } = keys;
  const dapps = createMockDapps({ session: () => keys.session(), subWallets: mock.subWallets, speed: config.mockSpeed ?? 1 });
  return { config: Object.freeze({ ...config, mode: 'mock' as const }), keys: publicKeys, ...mock, dapps };
}
