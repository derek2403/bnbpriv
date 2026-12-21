import type { HDAccount, PublicClient, Transport } from 'viem';

import type { ActionOptions, Address, Hex, TxResult } from '../api.ts';
import type { Session } from '../keys.ts';
import type { Records } from './records.ts';
import type { Zama } from './zama.ts';

/**
 * Sends one transaction from `account` (simulate, 2x gas price, wait, progress), as in live/index.ts. `onSent`
 * runs as soon as the hash is known, before confirmation, so a caller can record it in case the wait is cut off.
 */
export type Write = (
  account: HDAccount,
  call: { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly unknown[]; value?: bigint },
  opts?: ActionOptions,
  onSent?: (hash: Hex) => Promise<unknown> | void,
) => Promise<TxResult>;

/** What every live module gets from createLive (see live/index.ts). */
export interface LiveModuleDeps {
  publicClient: PublicClient;
  /** The viem transport (routed through config.fetch, i.e. Nym in the apps). */
  transport: Transport;
  zama: Zama;
  /** Local records, encrypted at rest (live/records.ts). The encrypted keys live elsewhere. */
  records: Records;
  session: () => Session;
  /** The SNAP! backend, e.g. https://api.snapwallet.xyz. */
  backendUrl: string;
  fetch: typeof fetch;
  write: Write;
  /**
   * Resolves once a restored wallet's addresses and voucher counter have been found again (live/recover.ts).
   * Call it before handing out a new voucher, sub-wallet or receive address, so none is ever reused.
   */
  ready: () => Promise<void>;
}
