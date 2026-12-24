/**
 * The wallet core in mock mode only: sample data with realistic delays, and real keys. It never imports the
 * live code (Zama's SDK and its WebAssembly), so a UI preview stays small.
 *   import { createMockSnap } from '@snap/utils/mock';
 */
import type { Snap, SnapConfig, SubWallet } from './api.ts';
import type { ProtocolKey } from './protocols/types.ts';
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
export {
  ASSETS,
  CHAIN_ID,
  EXPLORER_URL,
  RELAY_ASSETS,
  RELAY_LIST,
  STOCKS,
  STOCK_LIST,
  explorerAddressUrl,
  explorerTxUrl,
  isAssetSymbol,
  isTxHash,
  relayAt,
  relayOf,
  type RelayDeployment,
  type StockDeployment,
} from './chain.ts';
export { contractName } from './confirm.ts';
export { fundManySteps, fundingAmountText, relayDetail, returnManySteps, type FundingPlan } from './funding.ts';
export { DRIP_STEP, SPONSOR_STEP } from './gas.ts';
export { feeText, planText } from './sponsor.ts';

export function createMockSnap(config: Omit<SnapConfig, 'mode'> = {}): Snap {
  // e2e (account-picker.spec.ts) slows the demo down with 'snap-demo-speed', so a list read is visibly in flight.
  config = { ...config, mockSpeed: config.mockSpeed ?? (Number((globalThis as { localStorage?: { getItem(k: string): string | null } }).localStorage?.getItem('snap-demo-speed')) || 1) };
  const keys = createKeys(config.storage ?? memoryStore());
  const autoGas = () => (typeof config.autoGas === 'function' ? config.autoGas() : !!config.autoGas);
  const { gate, ledger, funding, areas, markWebsite, recordUse, labelOf, sponsor, records } = createMock({ session: () => keys.session(), speed: config.mockSpeed ?? 1, confirm: config.confirm, autoGas });
  const { session: _session, storedAddress: _stored, ...publicKeys } = keys;
  const dapps = createMockDapps({ session: () => keys.session(), subWallets: areas.subWallets, speed: config.mockSpeed ?? 1, gate, labelOf, markWebsite });
  // The platforms each wallet's main account was used with (main-account mode), so Home lists those positions too.
  const usedByMain = new Map<string, Set<ProtocolKey>>();
  const mainOf = () => {
    try {
      return keys.session().main.address;
    } catch {
      return undefined;
    }
  };
  const onMainUse = (key: ProtocolKey) => {
    const main = mainOf();
    if (!main) return;
    if (!usedByMain.has(main)) usedByMain.set(main, new Set());
    usedByMain.get(main)!.add(key);
  };
  const protocols = createMockProtocols(
    { session: () => keys.session(), speed: config.mockSpeed ?? 1, gate, ledger, funding, gas: areas.gas, autoGas, sponsor, onUse: (key, i) => recordUse(i, key) },
    onMainUse,
  );
  // Platform positions (Aster, Venus, Predict.fun, PancakeSwap, Flap) join the sample ones, as in live mode; test money is
  // listed, never counted (protocols/positions.ts). Kept 5 s: the demo reads are local.
  const platformPositions = createProtocolPositionsReader(
    { subWallets: () => areas.subWallets.list(), mainPlatforms: async () => [...(usedByMain.get(mainOf() ?? '') ?? [])], protocols },
    { ttlMs: 5_000 },
  );
  const snap: Snap & { quick: { all(): Promise<(SubWallet & { balancesAt: number })[]> } } = {
    config: Object.freeze({ ...config, mode: 'mock' as const }),
    keys: publicKeys,
    ...areas,
    // The records-only list (the live core's snap.quick.all): the account picker lists known accounts at once.
    quick: { all: async () => records().map((w) => ({ ...w, balancesAt: Date.now() })) },
    portfolio: withProtocolPositions(areas.portfolio, platformPositions),
    dapps,
    protocols,
  };
  return snap;
}
