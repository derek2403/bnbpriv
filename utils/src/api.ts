/**
 * The SNAP! wallet API: everything the apps (web, mobile, extension) need from the wallet core.
 *
 * This file is the agreement between the UI (Person 1) and the core (Person 2). Signatures only change by
 * agreement. `createSnap({ mode: 'mock' })` returns sample data with realistic delays, so every screen can be
 * built before the real code lands; `mode: 'live'` switches to BNB testnet one function at a time.
 *
 * Conventions:
 * - Amounts are `bigint` in the asset's confidential-token units (`Asset.decimals`, 6 for every asset today).
 *   Use `formatAmount` and `parseAmount` to convert.
 * - Prices and USD values are plain numbers, for display only.
 * - Every action that sends a transaction takes `ActionOptions`, reports progress through `onProgress`
 *   (encryption through the Nym mixnet takes about 35 seconds, so the UI should show each step), and resolves
 *   once the transaction is confirmed.
 * - The core never calls the network directly: it uses `SnapConfig.fetchFor(route)` (or `SnapConfig.fetch`), which the
 *   apps set to the routed fetch: each request goes direct or through the Nym mixnet by its route class and the network
 *   mode (routing.ts). Balanced, the default: anything that names one of the user's accounts goes through Nym; public
 *   data and the main account go direct.
 */

import type { ProtocolsApi } from './protocols/types.ts';
import type { NetworkMode, RouteClass } from './routing.ts';

export type Address = `0x${string}`;
export type Hex = `0x${string}`;

// ------------------------------------------------------------------ configuration

export interface KeyValueStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface SnapConfig {
  /** 'mock' returns sample data; 'live' talks to BNB testnet. */
  mode: 'mock' | 'live';
  /**
   * One fetch for every route (tests, scripts). `fetchFor` wins when both are set. Defaults to globalThis.fetch. Alone,
   * it is treated as the mixnet for RPC timeouts, as before.
   */
  fetch?: typeof fetch;
  /**
   * Live mode: the fetch for each route class (routing.ts; the apps pass wallet-ui/nym `fetchFor`). It decides direct or
   * Nym on every request from the current network mode, so a switch applies at once. The core picks the route where
   * each request is made: `public` names nobody, `main` names the main account, `account` names one of the user's
   * accounts (and every third-party app server).
   */
  fetchFor?: (route: RouteClass) => typeof fetch;
  /**
   * Live mode: Balanced (default), Maximum or Fast (routing.ts). A function is read on every request, so a switch
   * applies at once: which RPCs an account's request may use (never the user's own outside Fast), timeouts, readiness.
   */
  networkMode?: NetworkMode | (() => NetworkMode);
  /** Where the encrypted keys and the wallet's local records are kept (IndexedDB, chrome.storage.local…). */
  storage?: KeyValueStore;
  /**
   * Live mode: the user's own BNB testnet RPC (an Alchemy or NodeReal endpoint, say), tried first for every call but
   * event logs, with the public BNB testnet nodes after it (rpc.ts). A function is read on every request, so a change
   * applies at once. Unset: the public nodes only, the default. Outside Fast it only ever carries public and main-account
   * requests, never one naming an account: a provider that knows your API key could link all your addresses together.
   */
  rpcUrl?: string | (() => string | undefined);
  /**
   * Live mode: resolves once requests on `route` can leave (the apps: at once for a direct route, once the Nym tunnel
   * is up for a Nym one). RPC timeouts count from then, so a slow connect doesn't use up every provider's timeout. A
   * rejection fails the request with that error. A function taking no argument still fits (every route waits).
   */
  networkReady?: (route: RouteClass) => Promise<unknown>;
  /**
   * Live mode: the least and most ms between two account-route RPC requests starting (a random gap each time), so
   * several accounts aren't read in the same second through the same Nym exit. Default { min: 250, max: 900 }; none in
   * Fast.
   */
  accountSpacingMs?: { min: number; max: number };
  /**
   * Live mode: a restore's recovery scan sends its first request once this resolves or rejects (at most 90 s), e.g. the
   * app's first private balance read, so the scan doesn't share the mixnet tunnel with it (live/recover.ts). Also
   * waited for when a reload resumes an unfinished scan. Unset: the scan starts at once.
   */
  recoveryStartAfter?: () => Promise<unknown>;
  /** SNAP! backend URL (event index, relay submissions). */
  backendUrl?: string;
  /** Mock mode only: multiply every simulated delay (0 for instant, e.g. in tests). Default 1. */
  mockSpeed?: number;
  /** Live mode: the random wait between a relay bucket filling and the withdrawal (default 30 to 120 s). Shorten only for tests. */
  relayDelayMs?: { min: number; max: number };
  /**
   * Live mode: the fewest people a relay bucket must hold before a transfer is withdrawn from it (default 3).
   * The backend's cover deposits don't count, and this wallet's own addresses count once. A withdrawal from a
   * bucket with fewer would link the transfer to you, so it waits. Set 1 only for tests on a quiet testnet.
   */
  relayMinCrowd?: number;
  /**
   * Clear signing: called before every transaction or signature the core makes (both modes), with what it is about
   * to sign. Resolve `true` to go ahead; `false` stops the action with `UserRejectedError`, and nothing is signed or
   * sent. Not called for steps of an action the user already confirmed as a whole (see `SignIntent.steps`), nor for
   * the relay withdrawals that finish a transfer the user confirmed (see `SignRequest.later`), nor for the decryption
   * permit (it lets this device read the account's own encrypted values and moves nothing).
   * Without a hook, everything is signed as before (tests, scripts).
   */
  confirm?: (request: SignRequest) => Promise<boolean>;
  /**
   * "Cover network fees automatically". Accounts (sub-wallets) never need BNB: SNAP! sends their transactions as
   * sponsored EIP-7702 batches (`Snap.sponsor`), paid in the account's own USDC or WBNB when it holds enough. When it
   * doesn't and this is on, the gas account (`Snap.gas`) pays instead (the SNAP! server then learns the account is
   * yours). For the main account: before a transaction from it while it holds less BNB than 1.5 times the estimated
   * fee, the gas station sends it BNB first, paid from the gas account. A function is read before every transaction,
   * so a switch in the UI takes effect at once. Off when unset (tests, scripts); the apps turn it on.
   */
  autoGas?: boolean | (() => boolean);
}

// ------------------------------------------------------------------ clear signing

export type SignKind = 'transaction' | 'typed-data' | 'message' | 'authorization';

/** One signature an action plans to make. Later signatures of the same action that match an unused step go ahead without another sheet. */
export interface PlannedSignature {
  /** Plain words, e.g. "Allow", "Shield". */
  label: string;
  /** Default 'transaction'. */
  kind?: SignKind;
  /** The function a transaction calls, or the typed data's primary type (e.g. 'Sweep'). Any when omitted. */
  functionName?: string;
  /** The contract it must call (or the typed data's verifying contract). Any when omitted. */
  contract?: Address;
  /** Only needed sometimes, e.g. an approval already given is skipped. */
  optional?: boolean;
  /** Up to this many signatures of this step (default 1), e.g. one sweep for public and one for private USDC. */
  repeat?: number;
}

/** What the screen says an action does, in plain words, for the confirmation sheet. Pass the same object for every call of one action. */
export interface SignIntent {
  /** e.g. "Send 5 USDC". */
  title: string;
  /** e.g. To, Amount, From. */
  rows?: { label: string; value: string }[];
  /** What stays private. */
  private?: string[];
  /** What becomes public. */
  public?: string[];
  /** Who pays the network fee, e.g. "Your main account, in BNB". */
  feePayer?: string;
  /** The signatures this action makes, in order. Without steps, the sheet covers the first signature only. */
  steps?: PlannedSignature[];
  /**
   * The screen already showed this request and the user approved it there (a website's request sheet): its planned
   * signatures go ahead without the confirmation sheet. Anything unplanned still asks.
   */
  preConfirmed?: boolean;
}

/** The account that signs. */
export type SigningAccount =
  | {
      kind: 'main';
      address: Address;
      /**
       * The main account acting for an in-app platform in main-account mode (protocols/types.ts MAIN_ACCOUNT): what it
       * signs is public and tied to the user, so the sheet names it "Main account (public)".
       */
      public?: boolean;
    }
  | { kind: 'sub-wallet'; address: Address; index: number; label?: string; /** The website it was made for. */ website?: string }
  | { kind: 'receive'; address: Address; index: number; label?: string }
  | { kind: 'other'; address: Address };

/** What the core is about to sign, for the confirmation sheet (SnapConfig.confirm). */
export interface SignRequest {
  kind: SignKind;
  /** The screen's description of the action, if it gave one. */
  intent?: SignIntent;
  account: SigningAccount;
  /** The contract called (transaction), the verifying contract (typed data) or the delegate (authorization). `name` is undefined when unknown. */
  contract?: { address: Address; name?: string };
  /** The function called, or the typed data's primary type. */
  functionName?: string;
  /** Decoded arguments (or typed-data fields) as text. Encrypted inputs read "hidden amount" and the like; addresses are in full. */
  args?: { name: string; value: string }[];
  /** BNB sent with the transaction, in wei. */
  value?: bigint;
  /** Estimated network fee in wei, when it was cheap to get (an upper estimate: gas × the price offered). */
  fee?: bigint;
  /** Raw call data when it couldn't be decoded (a website's call to an unknown contract). */
  data?: Hex;
  /** kind 'message': the text (or hex) to sign. */
  message?: string;
  /** Which signature of the action this is, from 1. */
  step: number;
  /** False when an intent was given but this signature wasn't in its plan (so the sheet asks again). */
  planned: boolean;
  /** What happens automatically afterwards because of this action, without another sheet (e.g. the relay withdrawal). */
  later?: string[];
  /** Extra plain-language notes from the core, e.g. what an EIP-7702 authorization allows. */
  notes?: string[];
  /**
   * Set when the network fee comes from the gas account (SnapConfig.autoGas): the gas station first sends the signer
   * up to `wei` BNB, paid from the gas account, so the sheet should say the fee is paid from there. Main account only:
   * accounts use `networkFee`. `costUsd`: about what the gas account is charged for it (the BNB sent, the station's
   * transfer and its fee), when the plan knows it.
   */
  gasAccount?: { wei: bigint; costUsd?: number };
  /**
   * Every call of a batch, in order, when the request is one transaction made of several calls (an account's
   * sponsored batch, Gate.batch). `contract`/`functionName`/`args` above are then the main call's (the last one that
   * isn't an approval).
   */
  calls?: { contract: { address: Address; name?: string }; functionName?: string; args?: { name: string; value: string }[]; value?: bigint; data?: Hex }[];
  /** Who pays the network fee and about how much (accounts; feeText in utils/src/sponsor.ts makes the words). */
  networkFee?: NetworkFee;
  /** The fee once the sponsor has quoted it: replaces `networkFee` while the sheet is open. Never rejects (undefined on error). */
  networkFeeLater?: Promise<NetworkFee | undefined>;
}

// ------------------------------------------------------------------ sponsored network fees (EIP-7702)

/**
 * Who pays an account's network fee. 'account': its own USDC or WBNB (SNAP! sends the transaction and is paid back
 * on-chain; nothing links the account to you). 'gas-account': your prepaid gas account (the SNAP! server learns the
 * account is yours). 'account-bnb': the account sends the transaction itself, paying in its own BNB. 'main': the main
 * account pays in BNB as usual.
 */
export type FeePayerKind = 'account' | 'gas-account' | 'account-bnb' | 'main';

export interface NetworkFee {
  payer: FeePayerKind;
  /** payer 'account': the token it pays in. */
  token?: 'USDC' | 'WBNB';
  /** Expected fee: token units (USDC 6 decimals, WBNB 18) | micro-USD (gas-account) | wei (account-bnb, main). */
  amount: bigint;
  /** The most it can cost (the cap signed), in the same units. */
  max: bigint;
  usd: number | null;
  /** "About 0.03 USDC from Trading". */
  text: string;
  /** Second line: who sends it and what it reveals. */
  detail: string;
  /** True until the sponsor quoted it (the sheet then replaces it, see SignRequest.networkFeeLater). */
  estimate: boolean;
  /** Gas the fee is for. */
  gas: bigint;
  /** On-chain transactions it takes: 1 unless the batch had to be split. */
  transactions: number;
}

/** What a sent batch actually paid. */
export interface PaidFee {
  payer: FeePayerKind;
  token?: 'USDC' | 'WBNB';
  amount: bigint;
}

/** An account's calls sent as one transaction (or a few, when split). `hash` is the last one's. */
export interface BatchResult {
  hash: Hex;
  hashes: Hex[];
  fee?: PaidFee;
}

/** How an account would pay its network fees now (Snap.sponsor.plan), for its card. */
export interface FeePlan {
  payer: FeePayerKind | 'none';
  token?: 'USDC' | 'WBNB';
  /** "Network fees: paid in USDC by Trading. SNAP! sends its transactions." */
  text: string;
  /** payer 'gas-account': the gas account's credit in USD, as read for this plan. */
  creditUsd?: number;
  /** payer 'gas-account': the credit couldn't be read just now, so whether it covers the fee isn't known. */
  uncertain?: boolean;
}

/** GET /sponsor/info, read. */
export interface SponsorInfo {
  enabled: boolean;
  /** Who sends the batches (the batch's submitter). */
  sponsor: Address;
  /** The SnapSubAccount code an authorization names. */
  code: Address;
  maxGas: bigint;
  maxCalls: number;
  feeBps: number;
  gasPriceWei: bigint | null;
  feeTokens: { symbol: 'USDC' | 'WBNB'; address: Address; decimals: number; perMillionGas: bigint | null }[];
  /** The gas account's cost for one million gas, in micro-USD. */
  gasAccountPerMillionGas: bigint | null;
}

/** Sponsored sending for accounts (both modes). */
export interface SponsorApi {
  /** The sponsor's terms, cached; null when sponsorship is off, unreachable, or names other code than the app bundles. */
  info(): Promise<SponsorInfo | null>;
  /** How account `index` would pay network fees now (from cached balances; no sheet). */
  plan(index: number): Promise<FeePlan>;
}

/** No one can pay an account's network fee: nothing was sent. The message says what to do. */
/**
 * NoFeePayerError's words for `label`, by what can help: with "Cover network fees automatically" off the gas account
 * never pays (turn it on); with the gas station off only the account's own USDC or BNB can.
 */
export function noFeePayerText(label: string, o: { autoGas?: boolean; station?: boolean } = {}): string {
  if (o.autoGas === false) return `${label} can't pay the network fee: add USDC or BNB to ${label}, or turn on "Cover network fees automatically".`;
  if (o.station === false) return `${label} can't pay the network fee: add USDC or BNB to ${label}.`;
  return `${label} can't pay the network fee: add USDC to ${label}, or top up your gas account.`;
}

export class NoFeePayerError extends Error {
  readonly label: string;
  constructor(label: string, message?: string) {
    super(message ?? noFeePayerText(label));
    this.name = 'NoFeePayerError';
    this.label = label;
  }
}

/** The user cancelled a confirmation sheet: nothing was signed or sent. */
export class UserRejectedError extends Error {
  constructor() {
    super('Cancelled. Nothing was sent.');
    this.name = 'UserRejectedError';
  }
}

// ------------------------------------------------------------------ shared types

/**
 * An asset's ticker. USDC, BNB, NVDA and TSLA are always there; the other tokenized stocks come from
 * utils/src/generated/stocks-97.json (chain.ts), so adding one is a change to that file, not to this type. Check a
 * string from outside with `isAssetSymbol` (chain.ts) before using it as one.
 */
export type AssetSymbol = 'USDC' | 'BNB' | 'NVDA' | 'TSLA' | (string & {});

export interface Asset {
  symbol: AssetSymbol;
  name: string;
  /** PriceFeed market id of its USD price (none for USDC, priced at 1). */
  market?: number;
  /** Decimals of the confidential token: the unit of every amount in this API. */
  decimals: number;
  /** The ERC-7984 confidential token. */
  confidential: Address;
  /** The public ERC-20 behind it. */
  underlying: Address;
  underlyingDecimals: number;
  /** Zama's official token (cUSDC) rather than our own wrapper. */
  official: boolean;
  /** A worthless test token standing in for a real asset (tokenized stocks on testnet). */
  testOnly: boolean;
}

export interface Balance {
  asset: AssetSymbol;
  amount: bigint;
  usd: number | null;
}

export type Step =
  | 'encrypting' // building the encrypted input and its proof (slow through the mixnet)
  | 'signing'
  | 'sending'
  | 'confirming'
  | 'decrypting'
  | 'waiting-batch' // a swap waiting for its batch to be traded
  | 'waiting-relay' // funds waiting in the relay for their bucket to fill or for the random delay
  | 'unwrapping'; // public tokens being released after decryption

export interface Progress {
  step: Step;
  /** Short plain-language detail, e.g. "Bucket 3: 27 of 32 deposits". */
  detail?: string;
  /** Live, while confirming: the transaction just sent (for the UI's explorer link before it is confirmed). */
  hash?: Hex;
}

export interface ActionOptions {
  onProgress?: (progress: Progress) => void;
  signal?: AbortSignal;
  /** What the screen says this action does, for the confirmation sheet (SnapConfig.confirm). */
  intent?: SignIntent;
}

export interface TxResult {
  hash: Hex;
}

// ------------------------------------------------------------------ keys

export interface KeysApi {
  /** Whether a wallet is stored on this device. */
  hasWallet(): Promise<boolean>;
  /**
   * Creates a wallet, stores it encrypted with the passcode, and unlocks it. Show the phrase for backup.
   * The passcode needs at least 8 characters. Rejects if a wallet is already stored: `forget()` it first.
   */
  create(passcode: string): Promise<{ phrase: string; address: Address }>;
  /**
   * Restores from a recovery phrase. In live mode, sub-wallets, receive addresses and the relay voucher counter
   * are found again by scanning the chain (relay transfers in flight can't be resumed: finish them first).
   * Same passcode and existing-wallet rules as `create`.
   */
  restore(phrase: string, passcode: string): Promise<{ address: Address }>;
  /** Unlocks with the passcode. Rejects with `WrongPasscodeError`. */
  unlock(passcode: string): Promise<{ address: Address }>;
  lock(): void;
  isUnlocked(): boolean;
  /** The main account. Throws `LockedError` when locked. */
  address(): Address;
  /** The recovery phrase, after checking the passcode again. */
  revealPhrase(passcode: string): Promise<string>;
  /**
   * One account's private key, after checking the passcode again: the main account, a sub-wallet or a receive
   * address. It lets that single account be used in another wallet; restoring still needs the phrase, which is the
   * only thing that derives every sub-wallet and receive address.
   */
  revealPrivateKey(passcode: string, account: { kind: 'main' } | { kind: 'subWallet' | 'receive'; index: number }): Promise<Hex>;
  /**
   * Keeps the wallet openable without the passcode for `ms`, e.g. across reloads: the phrase is sealed with a fresh
   * random key, stored with an expiry, and the key is returned for the app to keep. Anyone with both, on this
   * device, can open the wallet until it expires; `lock()` and `forget()` remove it.
   */
  rememberSession(ms: number): Promise<string>;
  /** Unlocks with a key from `rememberSession`, if it hasn't expired. Returns null (and clears it) otherwise. */
  resumeSession(key: string): Promise<{ address: Address } | null>;
  /** Pushes a remembered session's expiry to `ms` from now, e.g. while the wallet is in use. */
  extendSession(ms: number): Promise<void>;
  /** Ends a remembered session without locking the wallet now. */
  forgetSession(): Promise<void>;
  /** The new passcode needs at least 8 characters. */
  changePasscode(oldPasscode: string, newPasscode: string): Promise<void>;
  /** Removes the wallet, and in live mode its local records (transfers, requests, sub-wallet names), from this device. */
  forget(): Promise<void>;
}

// ------------------------------------------------------------------ balances

export interface BalancesApi {
  /** Every supported asset. */
  assets(): Asset[];
  /** The main account's private (confidential) balances, decrypted. Each successful read is kept for lastKnown(). */
  private(): Promise<Balance[]>;
  /**
   * The last private balances private() read successfully for this wallet, with when, or null when none was read on
   * this device yet. No network: show it at once (e.g. after a reload) and replace it when private() answers.
   * Live: kept in the wallet's sealed local records (encrypted, per wallet, deleted by keys.forget). Demo: the demo
   * balances.
   */
  lastKnown(): Promise<LastKnownBalances | null>;
  /** Public balances of an address (ERC-20s; BNB is native tBNB plus WBNB); the main account by default. */
  public(address?: Address): Promise<Balance[]>;
  /** USD prices per asset. */
  prices(): Promise<Record<AssetSymbol, number>>;
  /** What anyone can see about an address: which tokens it holds, never the amounts. */
  publicView(address?: Address): Promise<PublicView>;
}

/** balances.lastKnown(): the main account's private balances as last read. */
export interface LastKnownBalances {
  balances: Balance[];
  /** When they were read (ms since epoch). */
  savedAt: number;
  /** How long ago, in ms. */
  ageMs: number;
}

export interface PublicView {
  address: Address;
  /** Confidential tokens the address holds a balance handle for (amounts hidden). */
  confidentialTokens: AssetSymbol[];
  publicBalances: Balance[];
  /** Visible transactions: counterparties and times, amounts hidden where encrypted. */
  transactions: ActivityItem[];
}

// ------------------------------------------------------------------ payments and receiving

export interface PaymentRequest {
  id: Hex;
  asset: AssetSymbol;
  amount: bigint;
  memo?: string;
  /** Where the money goes: the main account, or a one-time private receive address. */
  payee: Address;
  privateReceive: boolean;
  /** A link or QR payload for the payer. */
  link: string;
  createdAt: number;
  /** Live, a normal request: the transaction that created it (none for a private one: it is off-chain). */
  hash?: Hex;
}

export interface RequestStatus {
  paid: bigint;
  paidInFull: boolean;
}

export interface ReceiveAddress {
  index: number;
  address: Address;
  label?: string;
  createdAt: number;
  /** waiting: nothing yet. paid: money arrived. moving: on its way through the relay. arrived: in the private balance. */
  status: 'waiting' | 'paid' | 'moving' | 'arrived';
  received?: Balance[];
}

export interface PaymentsApi {
  /** Public tokens to private ones. The amount is public. */
  shield(asset: AssetSymbol, amount: bigint, opts?: ActionOptions): Promise<TxResult>;
  /** Private tokens back to public ones. The amount becomes public. */
  unshield(asset: AssetSymbol, amount: bigint, opts?: ActionOptions): Promise<TxResult>;
  /** An encrypted transfer from the main account. The addresses are public, the amount is not. */
  send(asset: AssetSymbol, to: Address, amount: bigint, opts?: ActionOptions): Promise<TxResult>;
  /** Creates a payment request; with `privateReceive`, it pays a fresh one-time address (live: USDC only, the one relay). */
  createRequest(
    request: { asset: AssetSymbol; amount: bigint; memo?: string; privateReceive?: boolean },
    opts?: ActionOptions,
  ): Promise<PaymentRequest>;
  /** Requests this wallet created. */
  requests(): Promise<PaymentRequest[]>;
  /** Only the payee can read this. */
  requestStatus(id: Hex): Promise<RequestStatus>;
  /** Reads a request from its link. */
  parseRequestLink(link: string): Promise<PaymentRequest>;
  /** Pays a request from the main account. Live: open the link with `parseRequestLink` first (it carries the asset). */
  payRequest(id: Hex, amount: bigint, opts?: ActionOptions): Promise<TxResult>;
  /** A fresh one-time address for private receive. */
  newReceiveAddress(label?: string): Promise<ReceiveAddress>;
  receiveAddresses(): Promise<ReceiveAddress[]>;
  /**
   * Live only: moves what one-time receive address `index` holds into the private balance through the relay.
   * The backend pays the gas (EIP-7702) and takes a 0.3 USDC fee.
   */
  sweepReceive?(index: number, opts?: ActionOptions): Promise<TxResult>;
}

// ------------------------------------------------------------------ swaps

export interface SwapPair {
  from: AssetSymbol;
  to: AssetSymbol;
  /** The batcher contract for this direction. */
  batcher: Address;
}

export interface SwapQuote {
  amountOut: bigint;
  price: number;
  /** False when the oracle price is stale: the batch would be cancelled. */
  fresh: boolean;
}

export interface SwapTicket {
  id: string;
  from: AssetSymbol;
  to: AssetSymbol;
  amountIn: bigint;
  batchId: bigint;
  createdAt: number;
}

export interface SwapStatus {
  state: 'pending' | 'dispatched' | 'settled' | 'cancelled' | 'claimed';
  /** Once settled: what this swap received (decrypted). */
  amountOut?: bigint;
  /** The public batch total, noise included. */
  batchTotal?: bigint;
  /** Live, once paid out: the transaction that delivered the tokens (the claim, or the refund after a cancel). */
  claimHash?: Hex;
}

export interface SwapsApi {
  pairs(): SwapPair[];
  quote(from: AssetSymbol, to: AssetSymbol, amountIn: bigint): Promise<SwapQuote>;
  /** Joins the current batch. Resolves when the deposit is confirmed, not when the batch trades. */
  swap(from: AssetSymbol, to: AssetSymbol, amountIn: bigint, opts?: ActionOptions): Promise<SwapTicket>;
  status(ticket: SwapTicket): Promise<SwapStatus>;
  /** Claims the output (settled) or the refund (cancelled). The backend usually does this already. */
  claim(ticket: SwapTicket, opts?: ActionOptions): Promise<TxResult>;
  history(): Promise<SwapTicket[]>;
}

// ------------------------------------------------------------------ sub-wallets and the relay

export type Protocol = 'pancakeswap' | 'aster' | 'venus' | 'predictfun' | 'flap' | 'fourmeme' | 'other';

/**
 * An account (the UI's word; the core keeps the name sub-wallet): a separate HD address the user names, funds from the
 * private balance through the relays, and picks in any app. Nothing on-chain links it to the main account; using one
 * account in several apps links that activity together.
 */
export interface SubWallet {
  index: number;
  address: Address;
  /** The account's name ("Trading"). Old per-app sub-wallets keep theirs ("Aster perps"); restored ones read "Sub-wallet N". */
  label: string;
  /** @deprecated Legacy: the one app an old sub-wallet was made for. Still read and returned; new accounts have none. Also listed in `apps`. */
  protocol?: Protocol;
  /**
   * The in-app platforms this account has acted in, oldest first (the legacy `protocol` first when set). The core
   * records an app the first time that app signs anything as this account (a transaction, a signature, an API
   * action), not on state reads. Local only. 'other' (a website's account) is never listed.
   * Always set by list(), balancesOf() and create() (optional only so hand-made SubWallets still type-check).
   */
  apps?: Protocol[];
  createdAt: number;
  /**
   * Every public token it holds, valued: USDC always (even 0), every other asset when > 0. BNB = native BNB + WBNB,
   * in BNB's 6-decimal units (so funded BNB shows as BNB, not WBNB). usd: amount x oracle price, null only when no price.
   */
  balances: Balance[];
  /** Native BNB in wei (what pays fees). Already inside the BNB balance above: never add it to totals again. */
  gas: bigint;
  /** Sum of balances[].usd (null counts 0). Always set by list(), balancesOf() and create(). */
  totalUsd?: number;
  /**
   * Found again by the scan after a restore (live): its name was only on the old device, so it is listed as
   * "Sub-wallet N". Let the user rename it.
   */
  recovered?: boolean;
  /** This read failed: balances/gas are the last good read in this session (balancesAt) or []/0n. UI: "Unavailable", never $0. */
  balancesError?: string;
  /** When the balances shown were read (ms since epoch); set when they are an earlier read (balancesError). */
  balancesAt?: number;
}

/** One token to move into an account (subWallets.fundMany). */
export interface FundItem {
  asset: AssetSymbol;
  /** In the asset's units (6 decimals). */
  amount: bigint;
}

/** One token to move from an account back to the private balance (subWallets.returnMany). */
export interface ReturnItem {
  asset: AssetSymbol;
  /**
   * Omitted: all it holds (BNB: native BNB too), less what the network fee needs: a fee paid in a token moved at Max
   * leaves only the real batch's quote of it + 2% behind (live: quoted again once encrypted; 1.2× the live quote when
   * that can't be had), and an account paying its own fee in BNB keeps 1.2× that fee.
   */
  amount?: bigint;
  /**
   * Move the account's private (confidential) balance of `asset` instead of its public tokens: funds left at the
   * account in private form (subWallets.privateHeld), e.g. after a move back that wrapped but didn't deposit.
   */
  private?: true;
}

/** subWallets.quoteReturn: one item, with Max resolved. */
export interface ReturnQuote {
  asset: AssetSymbol;
  /** What would move (Max resolved; whole wrap units). */
  amount: bigint;
  /** Plain words when it can't go as is. */
  problem?: string;
}

/** subWallets.quoteFund: what funding one item would take and bring, read now. Sends nothing. */
export interface FundQuote {
  asset: AssetSymbol;
  amount: bigint;
  /** Relay fee, taken from the amount (demo: 0). */
  fee: bigint;
  /** What arrives: amount - fee, or 0. */
  receive: bigint;
  /** Least this relay accepts: fee + 1 (a relay with a gas allowance: fee + minGasPayout on its first payout to an account). */
  least: bigint;
  /**
   * False on every current relay: gasAllowance is 0 since 2026-12-23 (accounts' gas is sponsored). Kept for older
   * relays.
   */
  bringsGas: boolean;
  /** Private balance of the asset as read for the check; null when it couldn't be read. */
  available: bigint | null;
  /**
   * Plain words when the item can't go as is ("More than 1 USDC: the relay takes a 1 USDC fee", "More than your private
   * USDC (4.20)", "NVDA can't move privately yet"). fundMany refuses (before any sheet) while any item has one.
   */
  problem?: string;
  /** When it was read (ms since epoch): fundMany reuses quotes read in the last 60 s (MultiOptions.quotes). */
  at: number;
}

export interface MultiOptions extends ActionOptions {
  /** Progress of item i (order given). onProgress still gets every event. */
  onItemProgress?: (i: number, progress: Progress) => void;
  /**
   * fundMany: the quotes the form already read (quoteFund) for these exact items. Used instead of reading again when
   * they match the items and are at most 60 s old.
   */
  quotes?: FundQuote[];
}

/** What fundMany and returnMany sent. */
export interface MultiResult {
  /** Shared by every ticket of this call (RelayTicket.batch). */
  batch: string;
  /** One per item sent, in the order given. */
  tickets: RelayTicket[];
  /** Items not sent and why (only after an earlier item was sent; nothing retries by itself). */
  failed: { i: number; asset: AssetSymbol; error: string }[];
}

/**
 * Unused since 23 December 2026 (kept for older importers): an account paying its own fees in BNB used to keep this
 * much (0.002 BNB in BNB's 6-decimal units) when everything was moved back. It now keeps 1.2× the fee (live/relay.ts).
 */
export const BNB_GAS_KEEP = 2_000n;

/** The longest account name; longer ones are cut (subWallets.create and rename). */
export const ACCOUNT_NAME_MAX = 32;

export interface RelayTicket {
  id: string;
  /** Set on the tickets of one fundMany or returnMany call (MultiResult.batch), so the UI can group them. */
  batch?: string;
  direction: 'to-sub-wallet' | 'to-main';
  subWallet?: number;
  /** Live: the one-time receive address a sweep came from (direction 'to-main'). */
  receive?: number;
  asset: AssetSymbol;
  amount: bigint;
  createdAt: number;
  /** Live: the deposit (or sweep) transaction, once sent. */
  hash?: Hex;
}

export interface RelayStatus {
  state: 'depositing' | 'waiting-bucket' | 'waiting-delay' | 'withdrawing' | 'unwrapping' | 'done' | 'failed';
  /** How many deposits the bucket holds so far, and how many it needs. */
  bucketFill?: { have: number; need: number };
  /**
   * Live: how many people the full bucket holds (cover deposits from the backend don't count, this wallet counts
   * once) and how many `SnapConfig.relayMinCrowd` asks for. While `have < need` the transfer is not withdrawn.
   */
  crowd?: { have: number; need: number };
  /** When the random delay ends (ms since epoch). */
  readyAt?: number;
  /** Plain-language detail for the UI, e.g. why a transfer is waiting or failed. */
  detail?: string;
  /**
   * The withdrawal can't go ahead on its own (state 'withdrawing'): `reason` in plain words (never just "slower than
   * usual"), and what the user can do: 'top-up' (the network fee couldn't be paid: top up the gas account, with its own
   * sheet, then retry) or 'retry'. The funds stay in the relay, locked to this wallet: nothing is lost.
   * Retry with subWallets.retryWithdrawals.
   */
  blocked?: { reason: string; action: 'top-up' | 'retry' };
  /**
   * The deposit's answer was lost (state 'depositing') and it hasn't been found on-chain yet. 'checking': SNAP! is
   * still looking (say "Checking whether it went through", never "Sending" or "slower than usual"). 'unknown': past its
   * deadline, and neither the relay's public data nor the account route could answer: the funds are either still where
   * they came from or safe in the relay, locked to this wallet, and nothing is lost. It keeps looking on its own; Retry
   * (subWallets.retryWithdrawals or relayStatus) looks again now.
   */
  unsure?: 'checking' | 'unknown';
  /** Live: the deposit (or sweep) transaction, once known (it may be found after the ticket was made). */
  hash?: Hex;
  /** Live: the relay withdrawal (payout) transaction, once sent. */
  withdrawHash?: Hex;
  /** Live, BNB moved to an account: the transaction that turned the WBNB payout into BNB there, once sent. */
  nativeHash?: Hex;
}

/** subWallets.fundAndWait: fund through the relay, then follow the transfer until the funds have arrived. */
export interface FundAndWaitOptions extends ActionOptions {
  /** Every status read while waiting (bucket fill, crowd, delay), with the ticket. */
  onStatus?: (status: RelayStatus, ticket: RelayTicket) => void;
  /**
   * Asked once when the full bucket holds fewer people than `SnapConfig.relayMinCrowd` (RelayStatus.crowd). Resolve
   * true to withdraw anyway (it may link the transfer to you: say so, as the Receive page does). Without it, or on
   * false, fundAndWait rejects with `RelayHeldError` and the transfer stays held in the relay.
   */
  onSmallCrowd?: (status: RelayStatus, ticket: RelayTicket) => boolean | Promise<boolean>;
  /** How often to check the relay, in ms. Default 15 s live; demo mode about 1 s (scaled by mockSpeed). */
  pollMs?: number;
}

export interface FundAndWaitResult {
  ticket: RelayTicket;
  /** The last status: always `done`. */
  status: RelayStatus;
}

/** fundAndWait stopped because the full bucket holds too few people and the user didn't accept it (see onSmallCrowd). */
export class RelayHeldError extends Error {
  readonly ticket: RelayTicket;
  readonly status: RelayStatus;
  constructor(ticket: RelayTicket, status: RelayStatus) {
    super(
      'The relay batch holds too few people to withdraw without linking this transfer to you, so SNAP! holds it. ' +
        'The money stays in the relay; you can move it on from the Accounts page.',
    );
    this.name = 'RelayHeldError';
    this.ticket = ticket;
    this.status = status;
  }
}

export interface Approval {
  token: Address;
  tokenSymbol: string;
  spender: Address;
  spenderName?: string;
  /** Allowance in the token's own units; `null` means unlimited. */
  allowance: bigint | null;
}

export interface SubWalletsApi {
  /** Every account with its balances; one that can't be read carries `balancesError` (the others still come back). */
  list(): Promise<SubWallet[]>;
  /**
   * Account `index` alone, read now in ONE request naming only it (live: Multicall3 getEthBalance + every asset's
   * balanceOf on the unbatched client). Same shape as a list() entry; a failed read comes back with `balancesError`
   * (and the last good read of this session, if any) rather than rejecting. Rejects for an unknown index.
   */
  balancesOf(index: number): Promise<SubWallet>;
  /**
   * Derives the next account, named `label` (trimmed, at most ACCOUNT_NAME_MAX characters; an empty name is refused;
   * duplicates are allowed). Nothing goes on-chain. `protocol` is legacy (the per-app sub-wallets); accounts have none.
   */
  create(label: string, protocol?: Protocol): Promise<SubWallet>;
  /** Same rules for the name as create. */
  rename(index: number, label: string): Promise<void>;
  /**
   * @deprecated Accounts aren't given to apps any more (an app records itself in SubWallet.apps when it acts).
   * Sets or clears the legacy SubWallet.protocol. Local only. Clears SubWallet.recovered.
   */
  setApp(index: number, protocol: Protocol | null): Promise<void>;
  /**
   * Fees, minimums and what arrives, per item, for funding account `index`. Sends nothing, no sheet. One private
   * balance read (live: from the decryption cache when fresh).
   */
  quoteFund(index: number, items: FundItem[]): Promise<FundQuote[]>;
  /**
   * Funds account `index` with several tokens from the private balance, one relay deposit per item, in order, under ONE
   * confirmation sheet (opts.intent, whose steps must include fundManySteps(items); without an intent the core makes a
   * plain one). Checks every item first (quoteFund): any `problem` throws before any sheet. Rejects (nothing sent) if
   * the first item fails or the sheet is cancelled (UserRejectedError). A later item's failure goes to `failed` and
   * the others continue; a cancelled unplanned sheet stops the rest ("Not sent: cancelled"). Resolves once every
   * deposit is confirmed, not when funds arrive: follow each ticket with relayStatus(). Payouts arrive as public tokens
   * (BNB: as WBNB, which relayStatus turns into BNB).
   */
  fundMany(index: number, items: FundItem[], opts?: MultiOptions): Promise<MultiResult>;
  /**
   * The reverse: for each item the account shields its public tokens (BNB: native BNB is wrapped into WBNB first)
   * and deposits them into the relay locked to the main account, under ONE sheet, as ONE sponsored transaction for all
   * items (atomic: if it fails nothing moved). No relay fee; the main account withdraws each later, still encrypted
   * (relayStatus). Throws NoFeePayerError (nothing sent) when no one can pay the network fee.
   */
  returnMany(index: number, items: ReturnItem[], opts?: MultiOptions): Promise<MultiResult>;
  /**
   * What returnMany(index, items) would move (Max resolved) and each item's problem, plus the network fee of the one
   * batch (null when it can't be estimated). Sends nothing, no sheet.
   */
  quoteReturn(index: number, items: ReturnItem[]): Promise<{ items: ReturnQuote[]; networkFee: NetworkFee | null }>;
  /**
   * What account `index` holds in private (confidential) form, decrypted with its own key; only amounts above 0.
   * Move it on with returnMany(index, [{ asset, private: true }]).
   */
  privateHeld(index: number): Promise<Balance[]>;
  /** @deprecated Use fundMany. Moves `amount` from the private balance to the sub-wallet through the relay. */
  fund(index: number, asset: AssetSymbol, amount: bigint, opts?: ActionOptions): Promise<RelayTicket>;
  /** @deprecated Use returnMany. Moves the sub-wallet's public `asset` (BNB: its WBNB only) back into the private balance through the relay. */
  returnFunds(index: number, asset: AssetSymbol, opts?: ActionOptions): Promise<RelayTicket>;
  relayStatus(ticket: RelayTicket): Promise<RelayStatus>;
  /**
   * Withdraws held transfers now, after RelayStatus.blocked: the user asked (a button), so a network fee the gas account
   * can't pay gets its own sheet (a top-up from the private balance first, as any main-account action plans it). One
   * sheet for all of `tickets`. Resolves with each one's status after the try; rejects (nothing sent) when nothing can
   * pay or the sheet is cancelled. Tickets not due yet are only checked.
   */
  retryWithdrawals?(tickets: RelayTicket[], opts?: ActionOptions): Promise<RelayStatus[]>;
  /**
   * @deprecated Apps no longer top accounts up per action (fund them on the Accounts page with fundMany).
   * On-demand funding: `fund`, then follows `relayStatus` until the funds are at the sub-wallet, reporting each status
   * (opts.onStatus, and onProgress with plain detail). Resolves when done; rejects when the transfer fails, on
   * opts.signal, or with RelayHeldError when the bucket's crowd is too small and opts.onSmallCrowd doesn't accept it.
   * The relay only moves while something asks for its status, so the page must stay open while this runs.
   */
  fundAndWait(index: number, asset: AssetSymbol, amount: bigint, opts?: FundAndWaitOptions): Promise<FundAndWaitResult>;
  /**
   * Withdraw a transfer the relay is holding because its bucket has fewer people than `relayMinCrowd` (see
   * RelayStatus.crowd). Only on the user's explicit choice: it may link the transfer to them. (Demo mode: no-op.)
   */
  acceptSmallCrowd?(ticket: RelayTicket): Promise<void>;
  transfers(): Promise<RelayTicket[]>;
  approvals(index: number): Promise<Approval[]>;
  revokeApproval(index: number, token: Address, spender: Address, opts?: ActionOptions): Promise<TxResult>;
  /**
   * Live only: a secret stop on a sub-wallet. When PriceFeed market `marketId` reaches `price` (at or below it if
   * `below`), the keeper makes one call as the sub-wallet (`action`, e.g. close a position). The price and the
   * direction stay encrypted; only "fired" becomes public.
   */
  setStopLoss?(index: number, marketId: number, price: number, below: boolean, action: { target: Address; data: Hex }, opts?: ActionOptions): Promise<{ ruleId: bigint } & TxResult>;
  rules?(index: number): Promise<SubWalletRule[]>;
  cancelRule?(index: number, ruleId: bigint, opts?: ActionOptions): Promise<TxResult>;
}

export interface SubWalletRule {
  ruleId: bigint;
  subWallet: number;
  marketId: number;
  price: number;
  below: boolean;
  target: Address;
  /** fired: the action ran. cancelled: ended by the sub-wallet. */
  state: 'active' | 'fired' | 'cancelled';
  createdAt: number;
  hash: Hex;
}

// ------------------------------------------------------------------ portfolio

export type Venue = 'snap-perps' | 'snap-markets' | 'pancakeswap' | 'aster' | 'venus' | 'predictfun' | 'flap';

/**
 * A position. The platforms used from sub-wallets (protocols/positions.ts) add `label`, `valueUsd`, `subWallet` and,
 * for the platforms' own faucet money, `testOnly`: shown, but kept out of every total.
 */
export interface Position {
  id: string;
  venue: Venue;
  /**
   * 'main' for native modules (encrypted) and for a platform used from the main account (mainAccount: public, linked
   * to you), or the sub-wallet that holds it (public, not linked to you).
   */
  holder: 'main' | { subWallet: number };
  kind: 'perp' | 'prediction' | 'lending' | 'liquidity';
  market: string;
  side?: 'long' | 'short' | 'yes' | 'no';
  /** Position size in USD. */
  sizeUsd: number;
  entryPrice?: number;
  markPrice?: number;
  pnlUsd: number;
  marginUsd?: number;
  liquidationPrice?: number;
  /** 0 to 1: how close to liquidation (1 = liquidated). */
  risk: number;
  stopLoss?: number;
  takeProfit?: number;
  /** The platform's own words for it ("BTCUSDT long", "USDC supplied"); platform positions only. */
  label?: string;
  /** What it is worth now in USD ((marginUsd ?? sizeUsd) + pnlUsd); null when the platform gives no price. */
  valueUsd?: number | null;
  /** The sub-wallet that holds it (platform positions; the same as holder.subWallet), or -1 (MAIN_ACCOUNT) for the main account. */
  subWallet?: number;
  /**
   * A platform position held by the main account (main-account mode): holder is 'main', but unlike SNAP!'s own
   * encrypted positions it is public and linked to you. List it with the platform positions, named "Main account".
   */
  mainAccount?: boolean;
  /** The platform's own faucet money (testnet): show it, but leave it out of every total. */
  testOnly?: boolean;
  /** A debt (a Venus borrow): sizeUsd and valueUsd are negative. */
  debt?: boolean;
}

/** A platform whose positions couldn't be read this time (the others still came back). */
export interface PlatformReadError {
  venue: Venue;
  subWallet: number;
  /** Plain words for the UI. */
  message: string;
}

export interface PortfolioSummary {
  totalUsd: number;
  privateUsd: number;
  subWalletsUsd: number;
  positionsUsd: number;
  pnlUsd: number;
  exposure: { asset: string; usd: number }[];
}

export interface Alert {
  id: string;
  level: 'info' | 'warning' | 'danger';
  message: string;
  positionId?: string;
  at: number;
}

export interface PortfolioApi {
  summary(): Promise<PortfolioSummary>;
  /**
   * Every position, native and in sub-wallets (the integrated platforms' too), riskiest first. Totals here and in
   * summary() leave out positions marked testOnly.
   */
  positions(): Promise<Position[]>;
  alerts(): Promise<Alert[]>;
  /** The platforms that couldn't be read on the last positions() (each sub-wallet's own error). */
  platformErrors?(): Promise<PlatformReadError[]>;
  /** Drops the kept platform read, so the next positions() reads the platforms again (after an action in an app). */
  refreshPlatforms?(): void;
}

// ------------------------------------------------------------------ perps

export interface PerpMarket {
  id: number;
  symbol: string; // "BTC", "NVDA"…
  markPrice: number;
  change24h: number;
  maxLeverage: number;
  testOnly: boolean;
  /** What SnapPerps keeps as maintenance margin, as a fraction of the size (0.01 is 1%). */
  maintenanceRate?: number;
  /** The trading fee per side (opening, closing), as a fraction of the size (0.0005 is 0.05%). */
  tradingFeeRate?: number;
  /** BNB sent with each order for the keepers (2 × SnapPerps.keeperFee: the fill and the close), back if cancelled before it fills. */
  keeperFeeWei?: bigint;
}

export interface OpenPerp {
  market: number;
  side: 'long' | 'short';
  /** Margin in USDC units (6 decimals). */
  margin: bigint;
  leverage: number;
  /** Omit for a market order. */
  limitPrice?: number;
  stopLoss?: number;
  takeProfit?: number;
}

export interface PerpsApi {
  markets(): Promise<PerpMarket[]>;
  open(order: OpenPerp, opts?: ActionOptions): Promise<{ positionId: string } & TxResult>;
  close(positionId: string, opts?: ActionOptions): Promise<TxResult>;
  /** Hidden stop-loss and take-profit; pass `null` to remove one. */
  setRules(positionId: string, rules: { stopLoss?: number | null; takeProfit?: number | null }, opts?: ActionOptions): Promise<TxResult>;
  positions(): Promise<Position[]>;
}

// ------------------------------------------------------------------ prediction markets

export interface PredictionMarket {
  id: number;
  question: string;
  outcomes: string[];
  closesAt: number;
  /**
   * SnapMarkets' state: 'open' (staking until closesAt), 'resolved' (the result is in, payouts not yet), 'settled'
   * (payouts done or open) or 'cancelled' (every stake refunded).
   */
  status?: 'open' | 'resolved' | 'settled' | 'cancelled';
  /** Set once resolved. */
  winner?: number;
  /** Pool totals per outcome: hidden (null) until resolution. */
  totals: (bigint | null)[];
}

export interface MarketsApi {
  list(): Promise<PredictionMarket[]>;
  stake(marketId: number, outcome: number, amount: bigint, opts?: ActionOptions): Promise<TxResult>;
  claim(marketId: number, opts?: ActionOptions): Promise<TxResult>;
  positions(): Promise<Position[]>;
}

// ------------------------------------------------------------------ activity and access

export interface ActivityItem {
  id: string;
  /** 'gas': a top-up of the gas account (a confidential USDC transfer to the SNAP! gas station). */
  kind: 'send' | 'receive' | 'shield' | 'unshield' | 'swap' | 'relay' | 'perp' | 'prediction' | 'request' | 'gas';
  at: number;
  hash: Hex;
  counterparty?: Address;
  /** Whether the transfer left the address (a request or relay leg goes either way); unset when it isn't known. */
  outgoing?: boolean;
  asset?: AssetSymbol;
  /** Decrypted for the owner; `null` where the viewer can't see it (public view). */
  amount: bigint | null;
  description: string;
}

export interface ActivityApi {
  list(options?: { address?: Address; limit?: number }): Promise<ActivityItem[]>;
}

export interface AccessGrant {
  viewer: Address;
  label?: string;
  until: number;
  /** Live: the transaction that gave the access (when this device sent it). */
  hash?: Hex;
}

export interface AccessApi {
  /**
   * Lets an accountant read balances and activity until `until` (whole days from now). Live: one transaction from
   * the main account giving `viewer` read access in Zama's ACL for every confidential token (private balances and
   * transfer amounts; not perps or market positions). The grant itself is public on-chain.
   */
  grant(viewer: Address, days: number, label?: string, opts?: ActionOptions): Promise<TxResult>;
  /** Live: one transaction ending every token's access for `viewer`. */
  revoke(viewer: Address, opts?: ActionOptions): Promise<TxResult>;
  /** Grants still active. Live: those this device gave, as the chain reports them now. */
  list(): Promise<AccessGrant[]>;
  /** Reads an account whose owner gave this wallet's main account read access, with this wallet's own key. */
  readAs(owner: Address, opts?: ActionOptions): Promise<SharedAccount>;
}

/** What an accountant sees of an account shared with them. */
export interface SharedAccount {
  owner: Address;
  /** When the access ends (ms since epoch): the earliest end among the tokens shared. */
  until: number;
  /** Private balances of the tokens shared. */
  balances: Balance[];
  /** Transfers, with amounts where the access covers them (`null` where it doesn't). */
  transactions: ActivityItem[];
}

// ------------------------------------------------------------------ the gas station

/** One of this wallet's accounts. */
export type AccountRef = { kind: 'main' } | { kind: 'subWallet'; index: number } | { kind: 'receive'; index: number };

/** The SNAP! gas station (GET /gas/info). */
export interface GasInfo {
  /** False while the station is switched off or can't read its book (top-ups and drips are refused then). */
  enabled: boolean;
  /** Where top-ups go: the station's (the backend keeper's) address. */
  station: Address;
  /** The station's fee on each drip, in basis points of its cost. */
  feeBps: number;
  /** The smallest top-up, in USDC units (6 decimals, i.e. micro-USD). */
  minTopUp: bigint;
  /** The most BNB one drip brings an account up to, in wei. */
  maxDripWei: bigint;
  /** The BNB price the station charges at; null while it has no fresh price (drips wait for one). */
  bnbUsd: number | null;
  /** The most one advance sends a main account with no BNB, in wei (POST /gas/advance); absent: 0.003 tBNB. */
  maxAdvanceWei?: bigint;
  /**
   * The gas price a main-account transaction offers now (wei), read by the app (not the station): for "about N
   * transactions". Absent when it couldn't be read.
   */
  gasPriceWei?: bigint;
}

/**
 * A gas account entry. 'topup': private USDC credited (`repaid`: the part that paid back an advance first). 'drip':
 * BNB the station sent one of your accounts for its fee. 'sponsor': an account's sponsored transaction the gas account
 * paid. 'advance': BNB the station advanced to the main account for a top-up's own fee (it had none), repaid from it.
 */
export interface GasHistoryItem {
  /** ms since epoch. */
  at: number;
  kind: 'topup' | 'drip' | 'sponsor' | 'advance';
  /** Credited (top-up) or debited (the rest), in USDC units (micro-USD). */
  amount: bigint;
  usd: number;
  /** A top-up: the part of it that repaid an advance (micro-USD). */
  repaid?: bigint;
  /** A drip's recipient, and the BNB it got (wei). */
  to?: Address;
  sentWei?: bigint;
  /** Which of this wallet's accounts `to` is, from this device's records (labels are the UI's own). */
  account?: AccountRef & { label?: string };
  hash: Hex;
}

export interface GasAccountView {
  /** In USDC units (micro-USD). */
  balance: bigint;
  balanceUsd: number;
  /** Newest first. */
  history: GasHistoryItem[];
  /** Top-ups sent but not credited yet (each read tries to credit them again). */
  pending: number;
  /**
   * BNB the station advanced to the main account (it had none for a top-up's fee), in micro-USD, not repaid yet: the
   * next credited top-up pays it first. 0 or absent when nothing is owed.
   */
  debt?: bigint;
}

export interface GasTopUpResult extends TxResult {
  /** False when the transfer went out but the station hasn't credited it yet: the next account() read retries. */
  credited: boolean;
  /** What the station credited, in USDC units (0 if the transfer moved nothing). */
  amount?: bigint;
  /** The part of `amount` that repaid the gas station's advance first (USDC units); the rest is credit. */
  repaid?: bigint;
  balanceUsd?: number;
}

export interface EnsureGasResult {
  /** False when the account already held enough BNB (nothing signed or sent). */
  toppedUp: boolean;
  /** The station's BNB transfer. */
  hash?: Hex;
  sentWei?: bigint;
  /** What the gas account paid, in USD. */
  costUsd?: number;
  balanceUsd?: number;
}

/**
 * A prepaid gas account, like Rabby's gas top-up: the user pays the SNAP! gas station in private USDC once. It pays
 * network fees for the main account when it runs low on BNB (the station sends it BNB before a transaction,
 * SnapConfig.autoGas), and for an account's sponsored batch when the account holds no USDC, WBNB or BNB to pay with (a
 * GasSponsor signature by the main key; then the SNAP! server learns the account is yours, nothing on-chain shows it).
 * The gas account is keyed by the main address.
 */
export interface GasApi {
  info(): Promise<GasInfo>;
  /** The balance and history, read with a signature by the main account (it moves nothing, so no sheet). */
  account(): Promise<GasAccountView>;
  /** A confidential USDC transfer from the main account to the station, then credited. Through the confirmation sheet. */
  topUp(amount: bigint, opts?: ActionOptions): Promise<GasTopUpResult>;
  /**
   * Brings `account`'s BNB up to `wantWei` (at most GasInfo.maxDripWei) from the gas account; nothing when it already
   * holds that much. The main account signs the request: through the confirmation sheet as "Network fee from your gas
   * account", unless it is a planned step of a confirmed action (kind 'typed-data', functionName 'GasDrip').
   * Rejects with GasAccountEmptyError when the gas account can't cover it.
   */
  ensureGas(account: AccountRef, wantWei: bigint, opts?: ActionOptions): Promise<EnsureGasResult>;
}

/** The gas account can't pay for the BNB a transaction needs. */
export class GasAccountEmptyError extends Error {
  constructor(detail?: string) {
    super(`Top up your gas account or add BNB${detail ? ` (${detail})` : ''}`);
    this.name = 'GasAccountEmptyError';
  }
}

// ------------------------------------------------------------------ the whole wallet

export interface Snap {
  config: Readonly<SnapConfig>;
  keys: KeysApi;
  balances: BalancesApi;
  payments: PaymentsApi;
  swaps: SwapsApi;
  subWallets: SubWalletsApi;
  portfolio: PortfolioApi;
  perps: PerpsApi;
  markets: MarketsApi;
  activity: ActivityApi;
  access: AccessApi;
  /** The prepaid gas account (both modes; demo mode keeps it in memory). */
  gas: GasApi;
  /** Live only: start fetching Zama's encryption key and parameters now, so the first private action doesn't wait. */
  prewarm?(): void;
  /** Websites connected through the browser extension, each to its own sub-wallet (see DappsApi below). */
  dapps?: DappsApi;
  /** Sponsored network fees for accounts (EIP-7702 batches): terms, and how an account pays. */
  sponsor: SponsorApi;
  /** Public protocols used inside the app from a sub-wallet (PancakeSwap, Aster, Venus, Predict.fun, Flap). */
  protocols: ProtocolsApi;
}

export class LockedError extends Error {
  constructor() {
    super('The wallet is locked');
    this.name = 'LockedError';
  }
}

export class WrongPasscodeError extends Error {
  constructor() {
    super('Wrong passcode');
    this.name = 'WrongPasscodeError';
  }
}

export class NoWalletError extends Error {
  constructor() {
    super('No wallet on this device');
    this.name = 'NoWalletError';
  }
}

// ------------------------------------------------------------------ websites (the browser extension)

/**
 * A website connected through the browser extension. Each website (origin) gets its own sub-wallet, made for it the
 * first time it connects and reused on later visits, so the site never sees the main account. Like every
 * sub-wallet it is funded through the relay.
 */
export interface DappConnection {
  /** e.g. "https://app.example.com". */
  origin: string;
  subWallet: number;
  /** The account's name (SubWallet.label): the host for one made for the site, else the user's own name for it. */
  label: string;
  address: Address;
  connectedAt: number;
}

/** A transaction a website asks to send (eth_sendTransaction): hex quantities, as the site sent them. */
export interface DappTransaction {
  to?: Address;
  value?: Hex;
  data?: Hex;
  gas?: Hex;
}

export interface DappFeeEstimate {
  gas: bigint;
  /** In wei: what the wallet will offer (the network's recent price × 1.1, live/gasPrice.ts, as for every transaction). */
  gasPrice: bigint;
  /** gas × gasPrice, in wei. */
  fee: bigint;
  /** The sub-wallet's BNB, in wei. */
  balance: bigint;
  /** Set when the network says the transaction would fail. */
  error?: string;
  /**
   * Set when the account holds too little BNB to send it itself: SNAP! sends it as a sponsored transaction instead,
   * paid as this says (the account's USDC, or the gas account). Show this as the fee rather than `fee`.
   */
  networkFee?: NetworkFee;
}

/** Signs as one sub-wallet, for a website. Throws `LockedError` while the wallet is locked. */
export interface DappSigner {
  address: Address;
  estimate(tx: DappTransaction): Promise<DappFeeEstimate>;
  /** Signs and sends from the sub-wallet. Resolves with the hash once the network accepted it, before it is confirmed. */
  sendTransaction(tx: DappTransaction, opts?: ActionOptions): Promise<TxResult>;
  /** personal_sign: `message` is hex bytes (0x…) or text. */
  signMessage(message: string, opts?: ActionOptions): Promise<Hex>;
  /** eth_signTypedData_v4: the JSON the site sent. Refuses data for another chain. */
  signTypedData(json: string, opts?: ActionOptions): Promise<Hex>;
}

export interface DappsApi {
  /** Websites connected now. Live: kept with the wallet's other local records, encrypted at rest. */
  connections(): Promise<DappConnection[]>;
  /**
   * Connects `origin` to an account. With `account` (an existing SubWallet.index), that one, remembered for the origin
   * (rejects for an unknown index). 'new': always a new account named after its host, kept as the site's own. Without:
   * the site's own account (one made for it earlier), else a new one. An account of the user's picked for the site
   * before is never reused without `account`.
   */
  connect(origin: string, account?: number | 'new'): Promise<DappConnection>;
  /** The site no longer sees the sub-wallet. The sub-wallet and its funds stay in the wallet. */
  disconnect(origin: string): Promise<void>;
  /** The sub-wallet `origin` has, connected or not (it gets the same one back when it connects again). */
  lookup(origin: string): Promise<DappConnection | undefined>;
  signer(subWallet: number): DappSigner;
  /**
   * A read-only JSON-RPC call (DAPP_READ_METHODS) for a website, through the wallet's routed RPC on a client of its own:
   * never batched with the wallet's own reads, so the RPC provider can't link them by request.
   */
  rpc(method: string, params: unknown[]): Promise<unknown>;
}

/** JSON-RPC reads a website may make through the wallet (they go on the account route: through the Nym mixnet unless the network mode is Fast). */
export const DAPP_READ_METHODS: readonly string[] = [
  'eth_blockNumber',
  'eth_call',
  'eth_estimateGas',
  'eth_feeHistory',
  'eth_gasPrice',
  'eth_getBalance',
  'eth_getBlockByHash',
  'eth_getBlockByNumber',
  'eth_getCode',
  'eth_getLogs',
  'eth_getStorageAt',
  'eth_getTransactionByHash',
  'eth_getTransactionCount',
  'eth_getTransactionReceipt',
  'eth_maxPriorityFeePerGas',
];

/** The RPC routing and the checks for the user's own RPC URL (SnapConfig.rpcUrl); no network, safe for any UI. */
export { LOGS_MAX_ADDRESSES, LOGS_MAX_BLOCKS, LOGS_RPC_URLS, PREBSC_RPC_URL, PUBLIC_RPC_URLS, maskRpcUrl, normalizeRpcUrl, rpcOrder, rpcUrlProblem, scrubRpcUrl } from './rpc.ts';
/** Network privacy: route classes, network modes and what goes direct or through Nym (routing.ts); no network. */
export {
  DEFAULT_NETWORK_MODE,
  NETWORK_MODES,
  ROUTE_CLASSES,
  isNetworkMode,
  migrateNetworkMode,
  noteRelayerJob,
  ownRpcAllowed,
  relayerRoute,
  switchNeedsReload,
  viaFor,
  type NetworkMode,
  type RouteClass,
  type Via,
} from './routing.ts';
