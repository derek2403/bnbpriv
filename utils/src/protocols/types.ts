import type { Abi, LocalAccount, PublicClient, TypedDataDefinition } from 'viem';

import type { ActionOptions, Address, AssetSymbol, BatchResult, FundAndWaitOptions, Hex, RelayTicket, SignIntent, TxResult } from '../api.ts';
import type { Draft } from '../confirm.ts';
import type { FundingPlan } from '../funding.ts';
import type { AsterActions } from './aster.ts';
import type { FlapActions } from './flap.ts';
import type { PancakeSwapActions } from './pancakeswap.ts';
import type { PredictFunActions } from './predictfun.ts';
import type { VenusActions } from './venus.ts';

/**
 * In-app protocol integrations: a public protocol (PancakeSwap, Aster, Venus, Predict.fun, Flap) used from SNAP!'s
 * own screen by one of the user's sub-wallets. The sub-wallet is funded through the relay, so the protocol sees a
 * position with no on-chain link to the user. Every signature goes through the confirmation hook (SnapConfig.confirm)
 * and every request that names the sub-wallet on the account route (routing.ts: through Nym outside Fast) and the
 * unbatched client; reads that name nobody (market lists, order books, prices, pool state) go on the public route
 * (direct in Balanced), so one dead Nym exit never hides an app's markets. Each call site names its route (AppRoute).
 *
 * One adapter per protocol, in utils/src/protocols/<key>.ts (live) and <key>.mock.ts (demo mode). Adapters never
 * touch keys, clients or fetch directly: they get a ProtocolContext (live) or MockProtocolContext (demo) that does
 * it the private way.
 */

/**
 * Main-account mode: pass MAIN_ACCOUNT (-1) wherever an adapter or a context takes a sub-wallet index, and the
 * platform is used publicly from the main address (ctx.address(-1) is the main address, ctx.send(-1, ...) sends from
 * the main account, the confirmation sheet shows the main account as the signer). Everything the platform sees is
 * then linked to the main account: the app must say so. On-demand funding (ensureFunds) is for sub-wallets only.
 */
export const MAIN_ACCOUNT = -1;

/** The protocols wrapped inside the app. The key is also the app id in wallet-ui/apps/catalog.ts. */
export type ProtocolKey = 'pancakeswap' | 'aster' | 'venus' | 'predictfun' | 'flap';
export const PROTOCOL_KEYS: readonly ProtocolKey[] = ['pancakeswap', 'aster', 'venus', 'predictfun', 'flap'];

export type ProtocolCategory = 'swap' | 'perps' | 'lending' | 'prediction' | 'meme';

/** A contract the protocol's calls go to: named on the confirmation sheet, its calls decoded with `abi`. */
export interface KnownContract {
  address: Address;
  name: string;
  abi?: Abi | readonly unknown[];
}

export interface ProtocolMeta {
  id: ProtocolKey;
  name: string;
  category: ProtocolCategory;
  /** The in-app tab's label, e.g. "Trade", "Lend", "Stake", "Bet". */
  tab: string;
  /** Where the integration runs today. */
  network: 'BNB testnet';
  /** One line for the panel's header, e.g. "Swap on PancakeSwap v2 from this sub-wallet". */
  summary: string;
  /** Plain-language limits the panel should show (test tokens, odd testnet prices, minimums). */
  notes?: string[];
  /**
   * The notes worded for the main account, in public (MAIN_ACCOUNT): no relay, no sponsored fees, the main address
   * seen as the trader. Panels show `notes` when this is absent.
   */
  mainNotes?: string[];
  /** Contracts this protocol calls, for the confirmation sheet (registered once, in both modes). */
  contracts?: KnownContract[];
}

/** A token amount held or owed by a sub-wallet. `token` undefined means native BNB. */
export interface TokenAmount {
  symbol: string;
  token?: Address;
  decimals: number;
  amount: bigint;
  /** USD value for display; null when unknown (test tokens without a price). */
  usd?: number | null;
  /** A test token from the protocol's own faucet, worthless and not returnable through the relay. */
  testOnly?: boolean;
}

/** One position in the protocol, as the panel's positions list shows it. */
export interface ProtocolPosition {
  id: string;
  /** e.g. "USDC supplied", "BTCUSDT long", "Fed chair: Yes". */
  label: string;
  kind: 'swap' | 'perp' | 'lending' | 'borrow' | 'staking' | 'unstaking' | 'prediction' | 'order' | 'other';
  /** Label/value pairs, e.g. Size, Entry, Health. Values are display text. */
  rows: { label: string; value: string }[];
  valueUsd?: number | null;
  pnlUsd?: number | null;
  /** 0 to 1: how close to liquidation (1 = liquidated). */
  risk?: number;
  /** Plain words, e.g. "Unstake pending: Ankr pays it out when its backend runs". */
  note?: string;
}

/** What one sub-wallet holds in and around the protocol. */
export interface ProtocolState {
  subWallet: number;
  address: Address;
  /** Wallet balances relevant to the protocol (USDC, BNB for gas, the protocol's tokens). */
  balances: TokenAmount[];
  positions: ProtocolPosition[];
  /** Warnings to show now, e.g. "Health 1.12: add collateral or repay". */
  alerts?: string[];
  /** When it was read (ms since epoch). */
  at: number;
}

/** What an action did. Off-chain actions (an order placed through an API) have no hashes. */
export interface ActionResult {
  hashes: Hex[];
  /** Plain words for the panel, e.g. "Supplied 100 USDC". */
  detail?: string;
  /** Protocol-specific ids, e.g. an order id. */
  ids?: string[];
}

/**
 * Every adapter: metadata, a read of one sub-wallet's state, and its own typed actions. Each action takes the
 * sub-wallet index first and `ActionOptions` last; pass `opts.intent` (one SignIntent object for the whole user
 * action, with its planned steps) so the user sees one sheet per action.
 */
export interface ProtocolAdapter<A = Record<string, never>> {
  meta: ProtocolMeta;
  /** Reads one sub-wallet's balances and positions (live: on the unbatched client). */
  state(subWallet: number): Promise<ProtocolState>;
  actions: A;
}

/** Each protocol's adapter type, by key. */
export interface ProtocolAdapters {
  pancakeswap: ProtocolAdapter<PancakeSwapActions>;
  aster: ProtocolAdapter<AsterActions>;
  venus: ProtocolAdapter<VenusActions>;
  predictfun: ProtocolAdapter<PredictFunActions>;
  flap: ProtocolAdapter<FlapActions>;
}

/** What ensureFunds did. */
export interface EnsureFundsResult {
  /** False when the sub-wallet already held enough (nothing moved). */
  funded: boolean;
  plan: FundingPlan;
  /** The relay transfer, when one was made (done by the time this resolves). */
  ticket?: RelayTicket;
}

/**
 * On-demand funding for an action (both modes; USDC first, the one asset with a relay): when sub-wallet `subWallet`
 * holds less than `amount` of `asset` (the asset's 6-decimal units), moves the shortfall plus a small buffer and the
 * relay fee from the private balance through the relay (subWallets.fundAndWait), and resolves once it has arrived,
 * so the action can go on. Resolves at once when it already holds enough. Throws for MAIN_ACCOUNT.
 */
export type EnsureFunds = (subWallet: number, asset: AssetSymbol, amount: bigint, opts?: FundAndWaitOptions) => Promise<EnsureFundsResult>;
/** What ensureFunds would move, without moving anything (for a "Top up privately and ..." button). */
export type PlanFunding = (subWallet: number, asset: AssetSymbol, amount: bigint) => Promise<FundingPlan>;

/** What the funding helpers need from the core: the relay's sizing and subWallets.fundAndWait. */
export interface FundingDeps {
  planFunding(subWallet: number, asset: AssetSymbol, need: bigint): Promise<FundingPlan>;
  fundAndWait(subWallet: number, asset: AssetSymbol, amount: bigint, opts?: FundAndWaitOptions): Promise<{ ticket: RelayTicket }>;
}

/** On the Snap object as `snap.protocols` (both modes). */
export interface ProtocolsApi {
  /** The integrated protocols' metadata. */
  list(): ProtocolMeta[];
  /** Whether an app id has an in-app integration. */
  has(id: string): id is ProtocolKey;
  get<K extends ProtocolKey>(id: K): ProtocolAdapters[K];
  planFunding: PlanFunding;
  ensureFunds: EnsureFunds;
}

// ------------------------------------------------------------------ the live context

/** A contract call to send from a sub-wallet. */
export interface SubWalletCall {
  address: Address;
  abi: Abi | readonly unknown[];
  functionName: string;
  args?: readonly unknown[];
  /** BNB to send with it, in wei. */
  value?: bigint;
}

/** What one token of an action spends, so the fee payer isn't counted on money the action itself uses. */
export interface CallSpend {
  /** The ERC-20 spent, or 'native' for BNB. */
  token: Address | 'native';
  amount: bigint;
}

/** Options for ctx.sendCalls. */
export type SendCallsOpts = ActionOptions & {
  /** What the calls spend of each token (the fee is then paid from what is left). */
  spends?: CallSpend[];
  /** Sizes of indivisible runs of calls, in order: a batch over the sponsor's limits is split only between them. */
  groups?: number[];
  /**
   * BNB that earlier calls deliver to the account before later calls send it as value (a USDC to BNB swap ahead of a
   * buy paid in BNB): that part of the value needs none of the account's own BNB (no WBNB unwrap is added for it).
   */
  nativeIn?: bigint;
};

/**
 * The route of a request to an app's server (routing.ts), named at each call site, never guessed from the URL:
 * - `public`: names nobody. No account address, login, signature, API key or session anywhere in it (market lists and
 *   details, order books, prices, pool and market stats, token lists). Direct in Balanced and Fast, Nym in Maximum.
 * - `account`: anything else: an account's address in the path, query or body, a login or JWT, a signed request, a
 *   faucet claim, and reads the wallet makes only because an account holds something (the names of its positions'
 *   markets) or inside an account's action (the book a market order is checked against). Nym in Balanced and Maximum.
 * The live context checks public requests: one that names an address it handed out, or carries an auth header or a
 * body it can't read, goes on the account route instead (fail-closed).
 */
export type AppRoute = 'public' | 'account';

/** JSON over the fetch of a route (AppRoute). */
export interface JsonRequest {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  /** Sent as JSON unless it is already a string or URLSearchParams. */
  body?: unknown;
  headers?: Record<string, string>;
  /** Default 60 s (the mixnet is slow). */
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** An HTTP error from a protocol's API, with its status and parsed body. */
export class ProtocolHttpError extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(status: number, body: unknown, message: string) {
    super(message);
    this.name = 'ProtocolHttpError';
    this.status = status;
    this.body = body;
  }
}

/** Thrown by the stubs until a builder fills in an action. */
export class NotBuiltYetError extends Error {
  constructor(what: string) {
    super(`${what} is not built yet`);
    this.name = 'NotBuiltYetError';
  }
}

/**
 * What a live adapter gets (protocols/context.ts). Every read and send here is private by construction: `client` is on
 * the account route (routing.ts: through Nym in Balanced and Maximum, never the user's own RPC outside Fast) and never
 * batches; `fetch` and `json` take their route (AppRoute) at each call; signatures pass the confirmation gate.
 */
export interface ProtocolContext {
  /** SnapConfig.autoGas ("Cover network fees automatically"). Prefer gasless(i): accounts' fees are sponsored either way. */
  autoGas?(): boolean;
  key: ProtocolKey;
  /**
   * All of an action's calls as ONE transaction under ONE sheet: for an account, a sponsored EIP-7702 batch (SNAP!
   * sends it and is paid in the account's USDC/WBNB, or by the gas account), atomic (all or nothing). MAIN_ACCOUNT: the
   * calls go one by one from the main key, as send(). Throws NoFeePayerError (nothing sent) when no one can pay the
   * fee, UserRejectedError on cancel. Include an exact approve in `calls` when the allowance is short.
   */
  sendCalls(subWallet: number, calls: SubWalletCall[], opts?: SendCallsOpts): Promise<BatchResult>;
  /**
   * True when this account's network fees need none of its BNB (sponsorship on, or the gas account covers it). Sync,
   * from cached sponsor info. MAIN_ACCOUNT: autoGas.
   */
  gasless(subWallet: number): boolean;
  /** How much of `token` a Max should leave for the network fee: 0n unless that token is the only way this account can pay. */
  feeReserve(subWallet: number, token: Address | 'native'): Promise<bigint>;
  /**
   * The account route: through Nym in Balanced and Maximum, never the user's own RPC outside Fast. Unbatched, no
   * multicall: one HTTP request per read. Use it for everything naming a sub-wallet (balances, allowances, positions,
   * nonces) and anything that picks out one of the user's own positions or orders.
   */
  client: PublicClient;
  /**
   * The public route: direct in Balanced and Fast, Nym in Maximum. Batched (JSON-RPC batches and Multicall3), shared
   * with the main account's reads. Only for reads that name none of the user's addresses (pool reserves, quoter calls,
   * rates, caps, market lists); never put an account's address in its calldata.
   */
  sharedClient: PublicClient;
  /** The sub-wallet's address (throws LockedError while locked). MAIN_ACCOUNT gives the main address. */
  address(subWallet: number): Address;
  /**
   * One contract call: sendCalls(subWallet, [call], opts) (for an account, a sponsored batch of one call). Prefer
   * sendCalls for an action of several calls: one transaction and one sheet instead of several.
   */
  send(subWallet: number, call: SubWalletCall, opts?: ActionOptions): Promise<TxResult>;
  /** EIP-712 typed data signed by the sub-wallet, through the confirmation hook. `extra` overrides what the sheet shows (e.g. readable order rows). */
  signTypedData(subWallet: number, def: TypedDataDefinition, opts?: ActionOptions, extra?: Partial<Draft>): Promise<Hex>;
  /** personal_sign by the sub-wallet (e.g. an API login message), through the confirmation hook. */
  signMessage(subWallet: number, message: string, opts?: ActionOptions): Promise<Hex>;
  /**
   * A local key that acts for the sub-wallet at one protocol (an Aster API agent): derived from the recovery phrase,
   * so it comes back after a restore, and different per protocol and sub-wallet. It holds no funds.
   */
  agent(subWallet: number): LocalAccount;
  /** Typed data signed by the sub-wallet's agent key; the sheet shows it as the sub-wallet's, with a note naming the agent. */
  signTypedDataAsAgent(subWallet: number, def: TypedDataDefinition, opts?: ActionOptions, extra?: Partial<Draft>): Promise<Hex>;
  /** Asks the confirmation hook about something that isn't a plain call or typed data (e.g. an API-only action). */
  confirm(subWallet: number, draft: Draft, opts?: ActionOptions): Promise<void>;
  /**
   * A call to the app's servers on `route` (AppRoute): 'public' (direct in Balanced) only when it names nobody,
   * 'account' (Nym in Balanced and Maximum) for everything else. Never put two of the user's addresses in one request.
   * No cookies, no referrer.
   */
  fetch(route: AppRoute, url: string, init?: RequestInit): Promise<Response>;
  /** fetch + JSON with a timeout, on `route`; throws ProtocolHttpError on a non-2xx answer. */
  json<T = unknown>(route: AppRoute, url: string, request?: JsonRequest): Promise<T>;
  /** On-demand funding before an action that needs more than the sub-wallet holds (see EnsureFunds). */
  ensureFunds: EnsureFunds;
  planFunding: PlanFunding;
  /** This protocol's local records (encrypted at rest, per wallet), e.g. a JWT or signed orders. */
  store: {
    load<T>(name: string, fallback: T): Promise<T>;
    update<T>(name: string, fallback: T, change: (value: T) => T): Promise<T>;
  };
}

// ------------------------------------------------------------------ the demo context

/** What a demo-mode adapter gets (protocols/mock-context.ts): realistic delays and the same confirmation sheets. */
export interface MockProtocolContext {
  key: ProtocolKey;
  address(subWallet: number): Address;
  /** Waits `ms` (scaled by mockSpeed). */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  /**
   * All the calls as one transaction, as live's sendCalls: ONE sheet (with the demo network fee), the progress walked
   * once, and the same fake hash for every entry. Use the same ABIs and addresses as live, so the sheet reads the same.
   */
  send(subWallet: number, calls: SubWalletCall[], opts?: ActionOptions): Promise<TxResult[]>;
  /** As live's sendCalls (the demo sponsor charges 0.02 USDC, or $0.02 from the gas account, or 0.0001 BNB). */
  sendCalls(subWallet: number, calls: SubWalletCall[], opts?: SendCallsOpts): Promise<BatchResult>;
  /** Demo: true (the demo sponsor is always on). MAIN_ACCOUNT: autoGas. */
  gasless(subWallet: number): boolean;
  /** As live's feeReserve. */
  feeReserve(subWallet: number, token: Address | 'native'): Promise<bigint>;
  signTypedData(subWallet: number, def: TypedDataDefinition, opts?: ActionOptions, extra?: Partial<Draft>): Promise<Hex>;
  signMessage(subWallet: number, message: string, opts?: ActionOptions): Promise<Hex>;
  /** Asks the confirmation hook about an API-only action, as live mode's confirm(). */
  confirm(subWallet: number, draft: Draft, opts?: ActionOptions): Promise<void>;
  /**
   * The demo sub-wallet's balances (the same ones subWallets.list() shows). `adjust` adds `delta` (negative to spend)
   * and throws when it would go below zero. Assets beyond SNAP!'s four live in `tokens`. MAIN_ACCOUNT reads and
   * changes the demo main account's public balances.
   */
  wallet: {
    balance(subWallet: number, asset: AssetSymbol): bigint;
    adjust(subWallet: number, asset: AssetSymbol, delta: bigint): void;
    gas(subWallet: number): bigint;
    spendGas(subWallet: number, wei: bigint): void;
    addGas(subWallet: number, wei: bigint): void;
  };
  /** Per-protocol, per-sub-wallet in-memory state for the demo. */
  memory<T>(subWallet: number, init: () => T): T;
  /** As the live context's (simulated quickly). */
  ensureFunds: EnsureFunds;
  planFunding: PlanFunding;
}

/** Re-exported for adapters' intents. */
export type { ActionOptions, SignIntent };
