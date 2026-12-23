import type { HDAccount, PublicClient, Transport } from 'viem';

import type { ActionOptions, Address, BatchResult, Hex, NetworkFee, SponsorApi, TxResult } from '../api.ts';
import type { Draft, Gate } from '../confirm.ts';
import type { BatchCall } from '../sponsor.ts';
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

export type { BatchCall };

/** What one token of an action spends (the ERC-20, or 'native' BNB), so the fee is paid from what is left. */
export interface TokenSpend {
  token: Address | 'native';
  amount: bigint;
}

export interface SendCallsOptions extends ActionOptions {
  spends?: TokenSpend[];
  /** Sizes of indivisible runs of calls, in order: a batch over the sponsor's limits is split only between them. */
  groups?: number[];
  /** The sheet was asked ahead with this fee: no sheet unless the quote is above its max or the payer changes privacy. */
  confirmedFee?: NetworkFee;
  /** The sheet was asked ahead without a fee (Gate.ahead): no sheet unless the payer changes privacy. */
  asked?: boolean;
  /**
   * Never the gas account: for follow-ups confirmed earlier with no sheet now (a payout's unwrap), where nothing would
   * tell the user that the SNAP! server learns whose account this is.
   */
  noGasAccount?: boolean;
  /** "All of it" actions: the calls rebuilt to leave `fee.max` of the fee's token behind. */
  leaveFee?: (fee: NetworkFee) => BatchCall[];
  /**
   * Native BNB that earlier calls of the batch deliver to the account before later ones send it (a USDC to BNB swap
   * ahead of a buy paying BNB): that much of the calls' value needs none of the account's own BNB or WBNB.
   */
  nativeIn?: bigint;
  /**
   * Before each transaction goes out: the indexes of the groups (`groups`, in order) it carries. A batch split in
   * several transactions tells this way which groups were never tried when a later one fails or its answer is lost.
   */
  onChunk?: (groups: number[]) => Promise<unknown> | void;
  /** As soon as a transaction's hash is known, before its receipt. */
  onSent?: (hash: Hex) => Promise<unknown> | void;
  /** Each transaction's receipt (one per chunk), e.g. to read events from it. */
  onReceipt?: (receipt: import('viem').TransactionReceipt) => Promise<unknown> | void;
  /** What the sheet adds (later, notes). */
  sheet?: Partial<Draft>;
}

/**
 * Sends an account's calls as one sponsored transaction (live/sponsor.ts): one sheet, all or nothing. Throws
 * NoFeePayerError (nothing sent) when no one can pay, UserRejectedError on cancel.
 */
export type SendCalls = (account: HDAccount, calls: BatchCall[], opts?: SendCallsOptions) => Promise<BatchResult>;

/** What every live module gets from createLive (see live/index.ts). */
export interface LiveModuleDeps {
  /** SnapConfig.autoGas right now ("Cover network fees automatically"). */
  autoGas?: () => boolean;
  /**
   * Every transaction an account (not the main account) sends: one sponsored batch, one sheet (live/sponsor.ts).
   * Optional only so hand-made deps in tests still type-check; createLive always sets it.
   */
  sendCalls?: SendCalls;
  /** An account's network fee for these calls, estimated (no network when cached). */
  feeFor?: (account: HDAccount, calls: BatchCall[], opts?: { spends?: TokenSpend[]; canLeave?: boolean }) => Promise<NetworkFee>;
  sponsor?: SponsorApi & { gasless(): boolean; feeReserve(account: HDAccount, token: Address | 'native'): Promise<bigint> };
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
   * `until: 'subindex'` resolves once the next sub-wallet index is known unused (subWallets.create), 'subwallets' once
   * the sub-wallets the scan finds are recorded (lists only); without it, once the whole scan is done.
   */
  ready: (o?: { until?: 'subwallets' | 'subindex' }) => Promise<void>;
}
