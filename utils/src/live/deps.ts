import type { HDAccount, PublicClient, Transport } from 'viem';

import type { ActionOptions, Address, KeyValueStore, TxResult } from '../api.ts';
import type { Session } from '../keys.ts';
import type { Zama } from './zama.ts';

/** What every live module gets from createLive (see live/index.ts). */
export interface LiveModuleDeps {
  publicClient: PublicClient;
  /** The viem transport (routed through config.fetch, i.e. Nym in the apps). */
  transport: Transport;
  zama: Zama;
  /** Local records (encrypted keys live elsewhere); key them by the main address. */
  store: KeyValueStore;
  session: () => Session;
  /** The SNAP! backend, e.g. https://api.snapwallet.xyz. */
  backendUrl: string;
  fetch: typeof fetch;
  /** Sends one transaction from `account` (simulate, 2x gas price, wait, progress), as in live/index.ts. */
  write: (
    account: HDAccount,
    call: { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly unknown[]; value?: bigint },
    opts?: ActionOptions,
  ) => Promise<TxResult>;
}
