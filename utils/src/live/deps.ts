import type { HDAccount, PublicClient, Transport } from 'viem';

import type { ActionOptions, Address, Hex, TxResult } from '../api.ts';
import type { Gate } from '../confirm.ts';
import type { Session } from '../keys.ts';
import type { Records } from './records.ts';
import type { Zama } from './zama.ts';

/**
 * Sends one transaction from `account` (simulate, ask the confirmation hook, 2x gas price, wait, progress), as in
 * live/index.ts. `onSent` runs as soon as the hash is known, before confirmation, so a caller can record it in case
 * the wait is cut off. Throws UserRejectedError, with nothing sent, when the user cancels the confirmation sheet.
 */
export type Write = (
  account: HDAccount,
  call: { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly unknown[]; value?: bigint },
  opts?: ActionOptions,
  onSent?: (hash: Hex) => Promise<unknown> | void,
) => Promise<TxResult>;

/** What every live module gets from createLive (see live/index.ts). */
export interface LiveModuleDeps {
  /** SnapConfig.autoGas right now: when true, the write path tops an account up from the gas account, so modules must not refuse an action just because the account holds no BNB for the fee. */
  autoGas?: () => boolean;
  /**
   * Batched (JSON-RPC batches and Multicall3): for the main account and for reads that name none of this wallet's
   * addresses. Reads made together share one HTTP request, so anything naming a sub-wallet or a one-time receive
   * address (or one of their transactions) must use soloClient instead, or the RPC provider could link them.
   */
  publicClient: PublicClient;
  /**
   * The viem transport (routed through config.fetch, i.e. Nym in the apps). Batched, like publicClient. Each call goes
   * to the RPCs for its method in turn (live/transport.ts): event logs to a node that serves them (at most
   * LOGS_MAX_BLOCKS blocks and LOGS_MAX_ADDRESSES addresses a read, rpc.ts), everything else to the user's own RPC first.
   */
  transport: Transport;
  /** No batching and no multicall: one HTTP request per read. For sub-wallets and one-time receive addresses. */
  soloClient: PublicClient;
  /** soloClient's transport, for wallet clients of sub-wallets and receive addresses. */
  soloTransport: Transport;
  zama: Zama;
  /** Local records, encrypted at rest (live/records.ts). The encrypted keys live elsewhere. */
  records: Records;
  session: () => Session;
  /** The SNAP! backend, e.g. https://api.snapwallet.xyz. */
  backendUrl: string;
  fetch: typeof fetch;
  write: Write;
  /** Clear signing: asks SnapConfig.confirm before signatures that don't go through `write` (typed data, authorizations). */
  gate: Gate;
  /**
   * Resolves once a restored wallet's addresses and voucher counter have been found again (live/recover.ts).
   * Call it before handing out a new voucher, sub-wallet or receive address, so none is ever reused.
   */
  ready: () => Promise<void>;
}
