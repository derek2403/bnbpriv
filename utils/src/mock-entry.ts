/**
 * The wallet core in mock mode only: sample data with realistic delays, and real keys. It never imports the
 * live code (Zama's SDK and its WebAssembly), so a UI preview stays small.
 *   import { createMockSnap } from '@snap/utils/mock';
 */
import type { Snap, SnapConfig } from './api.ts';
import { createKeys, memoryStore } from './keys.ts';
import { createMock } from './mock.ts';
import { createMockDapps } from './mock-dapp.ts';
import { createMockProtocols } from './protocols/mock-index.ts';
import { createProtocolPositionsReader, withProtocolPositions } from './protocols/positions.ts';

export * from './api.ts';
export {
  MAIN_ACCOUNT,
  NotBuiltYetError,
  PROTOCOL_KEYS,
  ProtocolHttpError,
  type ActionResult as ProtocolActionResult,
  type EnsureFundsResult,
  type KnownContract,
  type ProtocolAdapter,
  type ProtocolAdapters,
  type ProtocolCategory,
  type ProtocolKey,
  type ProtocolMeta,
  type ProtocolPosition,
  type ProtocolState,
  type ProtocolsApi,
  type TokenAmount,
} from './protocols/types.ts';
export { formatAmount, parseAmount } from './amounts.ts';
export { ASSETS, RELAY_ASSETS, RELAY_LIST, STOCKS, STOCK_LIST, isAssetSymbol, relayAt, relayOf, type RelayDeployment, type StockDeployment } from './chain.ts';
export { contractName } from './confirm.ts';
export { fundingAmountText, relayDetail, type FundingPlan } from './funding.ts';
export { DRIP_STEP } from './gas.ts';

export function createMockSnap(config: Omit<SnapConfig, 'mode'> = {}): Snap {
  const keys = createKeys(config.storage ?? memoryStore());
  const { gate, ledger, funding, areas } = createMock({ session: () => keys.session(), speed: config.mockSpeed ?? 1, confirm: config.confirm });
  const { session: _session, storedAddress: _stored, ...publicKeys } = keys;
  const dapps = createMockDapps({ session: () => keys.session(), subWallets: areas.subWallets, speed: config.mockSpeed ?? 1, gate });
  const autoGas = () => (typeof config.autoGas === 'function' ? config.autoGas() : !!config.autoGas);
  const protocols = createMockProtocols({ session: () => keys.session(), speed: config.mockSpeed ?? 1, gate, ledger, funding, gas: areas.gas, autoGas });
  // Platform positions (Aster, Venus, Predict.fun, PancakeSwap, Flap) join the sample ones, as in live mode; test money is
  // listed, never counted (protocols/positions.ts). Kept 5 s: the demo reads are local.
  const platformPositions = createProtocolPositionsReader({ subWallets: () => areas.subWallets.list(), protocols }, { ttlMs: 5_000 });
  return {
    config: Object.freeze({ ...config, mode: 'mock' as const }),
    keys: publicKeys,
    ...areas,
    portfolio: withProtocolPositions(areas.portfolio, platformPositions),
    dapps,
    protocols,
  };
}
