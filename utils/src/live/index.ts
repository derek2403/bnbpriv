import {
  createPublicClient,
  createWalletClient,
  erc20Abi,
  formatEther,
  getAddress,
  parseAbi,
  type HDAccount,
  type PublicClient,
} from 'viem';
import { bscTestnet } from 'viem/chains';

import type {
  ActionOptions,
  Address,
  AssetSymbol,
  Balance,
  BalancesApi,
  FundAndWaitOptions,
  Hex,
  KeyValueStore,
  PaymentsApi,
  PlannedSignature,
  Progress,
  SigningAccount,
  SnapConfig,
  SubWallet,
  SwapsApi,
  SwapStatus,
  SwapTicket,
} from '../api.ts';
import { ASSETS, BATCHERS, CONTRACTS, assetOf } from '../chain.ts';
import { createGate, followUp, PLACEHOLDER_HANDLE, type ContractCall, type Draft, type Gate } from '../confirm.ts';
import { fundAndWaitWith, priced, withTotal } from '../funding.ts';
import { UserRejectedError } from '../api.ts';
import {
  ADVANCE_STEP,
  advanceWant,
  LaterGasError,
  DEFAULT_MAX_ADVANCE_WEI,
  DRIP_STEP,
  dripTarget,
  gasNote,
  gasPlanned,
  gasTopUpStep,
  laterGasLines,
  laterGasOf,
  laterStep,
  MainGasError,
  markPlanned,
  NoMainGasError,
  refOfAccount,
  shortOf,
  TOPUP_USED,
  viaAdvance,
  withAdvance,
  withMainGas,
  type MainGasCall,
  type MainGasPlan,
} from '../gas.ts';
import { confidentialAssetAbi, pancakeSwapBatcherAbi, priceFeedAbi, snapOracleAbi } from '../generated/abis.ts';
import { memoryStore, roleOf } from '../keys.ts';
import type { Session } from '../keys.ts';
import { LOGS_MAX_BLOCKS } from '../rpc.ts';
import { DEFAULT_NETWORK_MODE, viaFor, type NetworkMode, type RouteClass, type Via } from '../routing.ts';
import { createAccess } from './access.ts';
import { createApprovals } from './approvals.ts';
import { createDecryptCache } from './decryptCache.ts';
import { createGas, type LiveGas, type MainGas } from './gas.ts';
import { offerGasPrice, withUnderpricedRetry } from './gasPrice.ts';
import type { LiveModuleDeps, Write } from './deps.ts';
import { createPublicView } from './publicView.ts';
import { createMarkets, MARKETS } from './markets.ts';
import { createPerps, PERPS } from './perps.ts';
import { createPortfolio } from './portfolio.ts';
import { createProtocols } from '../protocols/index.ts';
import { createReceive, createSubWalletRules } from './receive.ts';
import { createRecords } from './records.ts';
import { createRecovery } from './recover.ts';
import { createRelay } from './relay.ts';
import { createSponsor, type LiveSponsor } from './sponsor.ts';
import { createRequests, PAYMENT_REQUESTS } from './requests.ts';
import { createSpacer, rpcTransport } from './transport.ts';
import { createZama, type Zama } from './zama.ts';

/**
 * Live mode on BNB testnet. Every request has a route class (routing.ts), fixed by the client or fetch it is made with:
 * - `publicClient` / `transport` and `fetch`: route main (+ public reads, which share its batch). Direct in Balanced.
 * - `soloClient` / `soloTransport` / `siteClient` and `accountFetch`: route account. Nym in Balanced and Maximum, never
 *   the user's own RPC outside Fast, starts spaced a random 250 to 900 ms apart.
 * - `publicFetch`: route public (names nobody).
 * `config.fetchFor(route)` (the routed fetch in the apps) decides direct or Nym per request from the network mode, so a
 * switch applies at once. Local records (tickets, requests, sub-wallet names) are encrypted at rest (live/records.ts).
 */

const wbnbAbi = parseAbi(['function deposit() payable']);
/** The OpenZeppelin wrapper's unwrap with an encrypted input (Zama's official wrapper has the same). */
const unwrapAbi = parseAbi(['function unwrap(address from, address to, bytes32 encryptedAmount, bytes inputProof) returns (bytes32)']);
const confidentialTransferAbi = parseAbi(['function confidentialTransfer(address to, bytes32 encryptedAmount, bytes inputProof) returns (bytes32)']);
const transferAndCallAbi = parseAbi(['function confidentialTransferAndCall(address to, bytes32 encryptedAmount, bytes inputProof, bytes data) returns (bytes32)']);


export interface LiveDeps {
  config: SnapConfig;
  session: () => Session;
  /** The store the keys use too (createSnap passes it); defaults to config.storage, else memory. */
  store?: KeyValueStore;
}

/** Gas assumed for a sheet asked ahead of an encrypted call (about what a confidential transfer or relay deposit uses). */
const AHEAD_GAS_UNITS = 1_000_000n;
/** How long that sheet waits for the balance read before showing without the gas-account note. */
const AHEAD_GAS_READ_MS = 4_000;
/** A move back's sheet waits at most this long for the plan of the main account's later withdrawals (MainGas.later). */
const LATER_PLAN_MS = 4_000;

/** Per RPC provider, once the network is ready: through the mixnet a first request to a new host takes 7 to 23 s. */
const RPC_TIMEOUT_MS = { mixnet: 25_000, direct: 10_000 };
/** Least and most ms between two account-route RPC requests starting (SnapConfig.accountSpacingMs). */
const ACCOUNT_SPACING_MS = { min: 250, max: 900 };

export function createLive({ config, session, store: baseStore }: LiveDeps) {
  // Every call goes to the RPCs for its method in turn (live/transport.ts, utils/src/rpc.ts): event logs to
  // bsc-prebsc-dataseed first, everything else to the user's own RPC first when set, then the public BNB testnet nodes.
  // No retry on the same provider and a short timeout each, counted from when the network is ready (the Nym tunnel),
  // so one provider refusing or stalling costs one round trip or one timeout, not minutes.
  const own = () => {
    const url = typeof config.rpcUrl === 'function' ? config.rpcUrl() : config.rpcUrl;
    return url?.trim() || undefined;
  };
  /** The network mode, read on every request (routing.ts): a switch applies at once. */
  const mode = (): NetworkMode => (typeof config.networkMode === 'function' ? config.networkMode() : config.networkMode) ?? DEFAULT_NETWORK_MODE;
  /** The fetch for a route class: the apps' routed fetch decides direct or Nym per request. */
  const fetchOf = (route: RouteClass): typeof fetch => config.fetchFor?.(route) ?? config.fetch ?? globalThis.fetch.bind(globalThis);
  /** How a route goes now. A legacy single fetch (tests, scripts) counts as the mixnet for timeouts, as before. */
  const viaOf = (route: RouteClass): Via => (config.fetchFor ? viaFor(mode(), route) : config.fetch ? 'nym' : 'direct');
  // Account requests start a random 250 to 900 ms apart (none in Fast), so several accounts aren't read in the same
  // second through the same Nym exit.
  const accountSpacer = createSpacer(() => (mode() === 'fast' ? undefined : (config.accountSpacingMs ?? ACCOUNT_SPACING_MS)));
  const rpc = (route: RouteClass, batch?: { batchSize: number; wait: number }) =>
    rpcTransport({
      route,
      own,
      mode,
      batch,
      fetchFn: fetchOf(route),
      timeout: () => (viaOf(route) === 'nym' ? RPC_TIMEOUT_MS.mixnet : RPC_TIMEOUT_MS.direct),
      ready: config.networkReady ? () => config.networkReady!(route) : undefined,
      spacer: route === 'account' ? accountSpacer : undefined,
    });
  // Route main (public reads ride it too: both go direct in Balanced, through Nym in Maximum). Reads made together go
  // out as one JSON-RPC batch: through the mixnet every round trip costs seconds.
  const transport = rpc('main', { batchSize: 40, wait: 25 });
  // Plain contract reads (no sender, no gas) made together are folded into one Multicall3 call as well.
  const publicClient = createPublicClient({ chain: bscTestnet, transport, batch: { multicall: { wait: 25 } } }) as PublicClient;
  // Route account from here on. Websites' reads and sends get their own client with no JSON-RPC batching and no
  // multicall: a site's eth_call must never travel in the same HTTP request as the main account's reads, or the RPC
  // provider could link them.
  const siteClient = createPublicClient({ chain: bscTestnet, transport: rpc('account') }) as PublicClient;
  // The same for the wallet's own sub-wallets and one-time receive addresses: batched, their reads would share an HTTP
  // request (one eth_call, with multicall) with each other's and the main account's, linking them for the RPC provider.
  const soloTransport = rpc('account');
  const soloClient = createPublicClient({ chain: bscTestnet, transport: soloTransport }) as PublicClient;
  const mainFetch = fetchOf('main');
  const publicFetch = fetchOf('public');
  const accountFetch = fetchOf('account');
  const isMain = (address: Address) => {
    try {
      return getAddress(address) === session().main.address;
    } catch {
      return false; // locked, or not an address: either way not batched with the main account
    }
  };
  /** The batched client for the main account, the unbatched one for any other address. */
  const clientFor = (address: Address) => (isMain(address) ? publicClient : soloClient);
  // Contracts the session's decryption permits cover: the tokens, payment requests, perps and markets. A permit names
  // at most 10, so they are signed in groups of 10 in this order: USDC and the modules that hold USDC first, so most
  // actions need only the first permit; balances need one request per group.
  const permitContracts = () => {
    const tokens = Object.values(ASSETS).map((a) => getAddress(a.confidential));
    return [tokens[0]!, PERPS, MARKETS, PAYMENT_REQUESTS, ...tokens.slice(1)];
  };
  // Decrypted values and permits, sealed in the local records (live/decryptCache.ts). `records` is read through a getter:
  // it is made a few lines below, and only read once a decryption runs.
  const decryptCache = createDecryptCache({ records: () => records, session });
  const zama: Zama = createZama(publicClient, permitContracts, undefined, { client: soloClient, isMain }, { cache: decryptCache, store: baseStore ?? config.storage, publicFetch });
  const wallet = (account: HDAccount) => createWalletClient({ chain: bscTestnet, transport: isMain(account.address) ? transport : soloTransport, account });
  const rate = (asset: AssetSymbol) => 10n ** BigInt(assetOf(asset).underlyingDecimals - assetOf(asset).decimals);

  // Local records, encrypted at rest under a key from the unlocked phrase (live/records.ts).
  const records = createRecords(baseStore ?? config.storage ?? memoryStore(), session);

  /** Who signs, for the confirmation sheet: from the account's derivation and the local records (labels, websites). */
  async function accountOf(account: { address: Address }): Promise<SigningAccount> {
    const address = getAddress(account.address);
    const s = session();
    if (address === s.main.address) return { kind: 'main', address };
    const role = roleOf(account);
    const load = <T>(name: string) => records.load<T[]>(name, []).catch(() => [] as T[]);
    if (role?.branch === 'subWallet') {
      const [subs, sites] = await Promise.all([
        load<{ index: number; label: string }>('subwallets'),
        load<{ origin: string; subWallet: number; existing?: boolean }>('dapps'),
      ]);
      // "Account for <site>" only for an account made for a website, not one of the user's own picked for it.
      const website = sites.find((d) => d.subWallet === role.index && !d.existing)?.origin;
      return { kind: 'sub-wallet', address, index: role.index, label: subs.find((r) => r.index === role.index)?.label, website };
    }
    if (role?.branch === 'receive') {
      const list = await load<{ index: number; label?: string }>('receive');
      return { kind: 'receive', address, index: role.index, label: list.find((r) => r.index === role.index)?.label };
    }
    return { kind: 'other', address };
  }
  /** An account's name for sheets and errors ("Trading"). */
  async function labelOf(account: { address: Address }): Promise<string> {
    const who = await accountOf(account);
    if (who.kind === 'sub-wallet') return who.label ?? (who.website ? new URL(who.website).host : `Account ${who.index + 1}`);
    if (who.kind === 'receive') return who.label ?? 'This receive address';
    if (who.kind === 'main') return 'Your main account';
    return 'This account';
  }
  /**
   * A sheet asked ahead of the encryption (Gate.ahead) can't quote the fee yet. An account's: its sponsored network
   * fee, estimated from cached terms and balances. The main account's: with automatic gas, holding less than 1.5x a
   * typical encrypted call's fee gets the gas-account note already. Bounded so a slow read never holds the sheet back.
   */
  async function gasExtra(account: { address: Address }, call?: Parameters<Gate['ahead']>[1]) {
    const timeout = new Promise<undefined>((resolve) => setTimeout(resolve, AHEAD_GAS_READ_MS, undefined));
    if (!isMain(account.address)) {
      const role = roleOf(account);
      if (role?.branch !== 'subWallet' || !call) return undefined;
      const fee = sponsor.feeFor(session().subWallet(role.index), [call]).catch(() => undefined);
      const got = await Promise.race([fee, timeout]);
      return got ? { networkFee: got } : undefined;
    }
    if (!autoGas()) return undefined;
    // A planned action's sheet gets its gas lines from the plan (MainGas.ahead), not this estimate.
    if (call && plannedAhead.has(plannedKey(call))) return undefined;
    const ref = refOfAccount(session().main.address, account);
    if (!ref) return undefined;
    const client = clientFor(account.address);
    const read = Promise.all([offerGasPrice(client), client.getBalance({ address: account.address })]);
    const got = await Promise.race([read, timeout]);
    if (!got) return undefined;
    const [offer, balance] = got;
    const fee = AHEAD_GAS_UNITS * offer;
    if (!shortOf(balance, fee)) return undefined;
    return gasNote(ref, dripTarget(fee) - balance);
  }
  /** Calls whose sheet is being asked with a gas plan (gasExtra leaves those alone). */
  const plannedAhead = new Set<string>();
  const plannedKey = (call: ContractCall) => `${getAddress(call.address)}:${call.functionName}`;
  const gate: Gate = createGate({ confirm: config.confirm, accountOf, gasExtra });

  /** SnapConfig.autoGas, read before every transaction. */
  const autoGas = () => (typeof config.autoGas === 'function' ? config.autoGas() : !!config.autoGas);
  /** Set below, once the payments it tops up with exist (write is needed first). */
  let gas: LiveGas;
  /** Sponsored sending for accounts (live/sponsor.ts): every transaction an account sends. */
  const sponsor: LiveSponsor = createSponsor({
    publicClient,
    soloClient,
    soloTransport,
    session,
    backendUrl: config.backendUrl ?? 'http://localhost:8787',
    fetch: mainFetch,
    publicFetch,
    accountFetch,
    gate,
    autoGas: () => autoGas(),
    gasBalanceRead: () => (gas ? gas.balanceNow() : Promise.resolve(undefined)),
    gasBalance: () => gas?.lastBalance(),
    onGasBalance: (b) => gas?.noteBalance(b),
    gasStationNow: () => gas?.stationOn(),
    gasStation: async () => (gas ? gas.info().then((i) => i.enabled, () => undefined) : undefined),
    labelOf,
  });

  /**
   * Sends one transaction from the main account, reporting progress. Offers the network's price (gasPrice.ts
   * offerGasPrice: recent blocks' median x 1.1, at least 0.2 gwei, at most eth_gasPrice), once more at eth_gasPrice if
   * a node refuses it as underpriced. With a confirmation hook, asks it after the simulation passes and before signing
   * (unless the call was confirmed ahead, see Gate.ahead). `onSent` gets the hash before the wait for confirmation.
   *
   * With SnapConfig.autoGas, a main account holding less BNB than 1.5x the estimated fee (plus the BNB it sends) first
   * gets BNB from the gas account (one drip, after the sheet, which says so), then the transaction goes ahead.
   *
   * Any other account's call goes to sendCalls instead (one sponsored batch): an account never sends self-paid by
   * accident and never needs BNB.
   */
  const write: Write = async (account, call, opts, onSent) => {
    if (!isMain(account.address)) {
      const asked = gate.isAhead(opts, account, call);
      const r = await sponsor.sendCalls(account, [call], { ...opts, ...(asked ? { asked: true } : {}), ...(onSent ? { onSent } : {}) });
      return { hash: r.hash };
    }
    opts?.onProgress?.({ step: 'signing' });
    const ask = gate.active && !gate.isAhead(opts, account, call);
    const ref = autoGas() ? ({ kind: 'main' } as const) : undefined;
    const client = clientFor(account.address);
    // The fee estimate (and the balance, for automatic gas) ride in the same JSON-RPC batch as the gas price, so
    // asking costs no extra round trip for the main account.
    const [gasPrice, gasUnits, balance] = await Promise.all([
      offerGasPrice(client),
      // By address, not the local account: viem would otherwise fill nonce and fees first, in extra round trips.
      ask || ref ? client.estimateContractGas({ ...call, account: account.address } as never).catch(() => undefined) : undefined,
      ref ? client.getBalance({ address: account.address }) : undefined,
    ]);
    const fee = gasUnits === undefined ? undefined : gasUnits * gasPrice;
    const value = call.value ?? 0n;
    const short = ref !== undefined && fee !== undefined && shortOf(balance!, fee, value);
    if (short && balance! < value) {
      throw new Error(`This sends ${formatEther(value)} BNB and the account holds ${formatEther(balance!)}: the gas account only pays network fees. Add BNB to this account.`);
    }
    // A drip brings the account to 1.25x this transaction's fee, never more (gas.ts DRIP_TARGET).
    const target = fee === undefined ? 0n : dripTarget(fee, value);
    // Without the BNB for the fee yet, the node would refuse a simulation at a gas price: simulated without one.
    const { request } = await client.simulateContract({ ...call, account, ...(short ? {} : { gasPrice }) } as never);
    if (ask) await gate.transaction(account, call, opts, fee, short ? gasNote(ref!, target - balance!) : undefined);
    if (short) {
      // The BNB comes first: a drip from the gas account, or (a top-up from a wallet with no BNB, planned so) an
      // advance the top-up repays. Confirmed with the transaction above (or by the action's plan, or the autoGas
      // setting): no second sheet. Its progress never reads 'sending': nothing of the action's is sent yet (a relay
      // deposit counts its transfer as under way from 'sending' on).
      const onProgress = (p: Progress) => opts?.onProgress?.(p.step === 'sending' ? { ...p, step: 'signing' } : p);
      const advanceIt = viaAdvance(opts);
      try {
        if (advanceIt) {
          const max = (await gas.info()).maxAdvanceWei ?? DEFAULT_MAX_ADVANCE_WEI;
          if (value + fee! > max) throw new Error('network fees are too high right now for the gas station to advance them: add BNB to your main account');
          // The plan's advance covers the action after the top-up too (gas.ts advanceWei), so no drip follows it.
          const planned = advanceWant(opts);
          const want = planned !== undefined && planned > target ? (planned > max ? max : planned) : target;
          try {
            await gas.advance(want, { intent: opts?.intent, onProgress });
          } catch (error) {
            const reason = (error as { reason?: unknown }).reason;
            // The station says the gas account can pay a drip after all (it was credited meanwhile): a drip, then.
            if (reason === 'gas-account-covers') await gas.drip(ref!, target, balance!, { ...followUp('Network fee from your gas account', DRIP_STEP), onProgress });
            // The main account got the BNB meanwhile: nothing to ask for.
            else if (reason !== 'has-bnb') throw error;
          }
        } else {
          await gas.drip(ref!, target, balance!, { ...followUp('Network fee from your gas account', DRIP_STEP), onProgress });
        }
      } catch (error) {
        // The account holds the fee, only not the 1.5x margin: a station that can't help (empty, off, unreachable)
        // shouldn't stop a transaction that can pay for itself.
        if (balance! < value + fee!) {
          if (error instanceof UserRejectedError) throw error;
          const why = error instanceof Error ? error.message.split('\n')[0]! : String(error);
          throw new MainGasError(`${advanceIt ? "The gas station couldn't advance the BNB for the network fee" : "The network fee couldn't be paid from your gas account"}: ${why}. Nothing was sent.`);
        }
      }
    }
    opts?.onProgress?.({ step: 'sending' });
    gas.forgetMainRead();
    const hash = await withUnderpricedRetry(client, gasPrice, (price) => wallet(account).writeContract({ ...(request as object), gasPrice: price } as never));
    await onSent?.(hash);
    opts?.onProgress?.({ step: 'confirming', hash });
    const receipt = await client.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') throw new Error(`The transaction failed: ${hash}`);
    return { hash };
  };

  /**
   * The main account's network fee for an action, planned BEFORE its sheet (gas.ts planMainGasFrom): the plan's steps
   * and fee lines go into the one sheet, and nothing can pay ('none') stops here, before anything is signed. The main
   * account never uses EIP-7702: its BNB, a drip from the gas account, or a top-up first (with an advance when it has
   * no BNB for the top-up itself).
   */
  const mainGas: MainGas = {
    async plan(calls, opts, o) {
      if (gasPlanned(opts)) return { opts, prepare: async () => {} };
      // A plan that can't be read (an RPC hiccup) doesn't stop the action: the write path still drips if it must.
      const plan = await gas.planFor(calls, { value: o.value, spendUsdc: o.spendUsdc }).catch(() => undefined);
      if (!plan) return { opts: markPlanned(opts), prepare: async () => {} };
      if (plan.kind === 'none') throw new NoMainGasError(plan.reason);
      const { intent, extra } = withMainGas(opts?.intent, plan, { title: o.title, own: o.own });
      const planned = markPlanned(intent === opts?.intent ? opts : { ...opts, intent });
      return { opts: planned, extra, plan, prepare: (after) => topUpFirst(plan, after ?? planned, o.nothing ?? 'Nothing was sent.') };
    },
    async ahead(account, call, opts, extra) {
      const key = plannedKey(call);
      plannedAhead.add(key);
      try {
        return await gate.ahead(account, call, opts, extra);
      } finally {
        plannedAhead.delete(key);
      }
    },
    async later(calls) {
      // Bounded: the sheet it joins never waits long for it. The gas account as last read (no main-account request
      // the moment an account acts, when it was read in this session).
      const timeout = (ms: number) => new Promise<undefined>((resolve) => setTimeout(resolve, ms, undefined));
      const plan = await Promise.race([gas.planFor(calls, { knownAccount: true }).catch(() => undefined), timeout(LATER_PLAN_MS)]);
      if (!plan) return undefined;
      const info = await Promise.race([gas.info().catch(() => undefined), timeout(1_000)]);
      return { lines: laterGasLines(plan, calls.length, info?.bnbUsd), confirmed: laterGasOf(plan, calls.length), plan };
    },
    async runLater(confirmed, calls, o) {
      const opts = (gasSteps: PlannedSignature[]): ActionOptions => ({ intent: { title: o.title, preConfirmed: true, steps: [...gasSteps, o.step] } });
      const drips: PlannedSignature = { ...DRIP_STEP, optional: true, repeat: calls.length + 1 };
      // Automatic gas off: the main account pays with its own BNB, as any of its transactions.
      if (!autoGas()) return opts([]);
      // Planned again now (the gas account and the BNB may have moved since the sheet). A plan that can't be read
      // doesn't stop it: the write path still drips if it must (the automatic-gas consent).
      const plan = await gas.planFor(calls).catch(() => undefined);
      if (!plan) return opts([drips]);
      // Within what the sheet confirmed, or LaterGasError (gas.ts laterStep): nothing is sent past it without the user.
      const step = laterStep(plan, confirmed);
      if (step.kind === 'own') return opts([]);
      if (step.kind === 'drip' || plan.kind !== 'topup-first') return opts([drips]);
      // The confirmed top-up first, once per batch (claimed before anything is sent).
      if (!(await o.claim())) throw new LaterGasError(TOPUP_USED);
      const run = opts([...(plan.advance ? [ADVANCE_STEP] : []), gasTopUpStep(plan.usdc), drips]);
      try {
        await topUpFirst(plan, markPlanned(run), o.nothing);
      } catch (error) {
        // Refused before its transfer went out (the private balance read, an advance turned down): the confirmed
        // top-up is still unused, so a later try may run it.
        if ((error as { sent?: boolean }).sent === false) await o.release?.();
        throw error;
      }
      return run;
    },
  };

  /** A 'topup-first' plan's top-up (and advance), after the sheet: a failure says what was and wasn't sent. */
  async function topUpFirst(plan: MainGasPlan, opts: ActionOptions, nothing: string): Promise<void> {
    if (plan.kind !== 'topup-first') return;
    const amount = `${Number(plan.usdc) / 1e6} USDC`;
    let sent = false;
    const o: ActionOptions = {
      ...opts,
      onProgress: (p) => {
        if (p.step === 'confirming') sent = true;
        // The action's own transfer isn't under way yet: never 'sending' for the top-up (see write).
        opts.onProgress?.(p.step === 'sending' ? { step: 'signing', detail: p.detail ?? 'Topping up your gas account' } : { ...p, detail: p.detail ?? 'Topping up your gas account' });
      },
    };
    let r: Awaited<ReturnType<LiveGas['topUp']>>;
    try {
      r = await gas.topUp(plan.usdc, plan.advance ? withAdvance(o, plan.advanceWei) : o);
    } catch (error) {
      // `sent`: whether the top-up's transfer may have gone out (a later withdrawal's claim on it stays used then).
      if (error instanceof UserRejectedError) throw error;
      if (error instanceof MainGasError) throw Object.assign(error, { sent });
      const why = error instanceof Error ? error.message.split('\n')[0]! : String(error);
      throw Object.assign(
        new MainGasError(
          sent
            ? `The ${amount} top-up of your gas account went out, but its answer couldn't be read (${why}). ${nothing} Check your gas account and try again.`
            : `Couldn't top up your gas account for the network fee: ${why}. ${nothing}`,
        ),
        { sent },
      );
    }
    if (!r.credited) {
      throw new MainGasError(`Your gas account top-up of ${amount} went out, but the gas station hasn't credited it yet. ${nothing} Try again in a minute.`);
    }
  }

  async function encryptFor(token: Address, user: Address, amount: bigint, opts?: ActionOptions) {
    opts?.onProgress?.({ step: 'encrypting', detail: 'Hiding the amount' });
    const { handles, inputProof } = await zama.encrypt(token, user, [amount]);
    return { handle: handles[0]!, inputProof };
  }

  /**
   * One read in flight per key, shared by everyone who asks while it runs (Home, the allocation chart and the
   * public-balance row all read balances and prices at once; through the mixnet each duplicate costs seconds).
   * Nothing is kept once it settles, so a read after a transaction is always fresh.
   */
  const inFlight = new Map<string, Promise<unknown>>();
  function once<T>(key: string, read: () => Promise<T>): Promise<T> {
    const running = inFlight.get(key) as Promise<T> | undefined;
    if (running) return running;
    const p = read().finally(() => inFlight.delete(key));
    inFlight.set(key, p);
    return p;
  }

  /** The oracle prices, kept 60 s (they move slowly; every account card and quote values with them). */
  let pricesKept: { at: number; p: Promise<Record<AssetSymbol, number>> } | undefined;
  const prices = () => {
    if (pricesKept && Date.now() - pricesKept.at < 60_000) return pricesKept.p;
    const p = once('prices', readPrices);
    const kept = { at: Date.now(), p };
    pricesKept = kept;
    p.catch(() => {
      if (pricesKept === kept) pricesKept = undefined;
    });
    return p;
  };
  /**
   * Bumped when a move back to the private balance lands (relay.ts onPrivateChanged): a private read started before
   * that is never handed to a caller asking after it.
   */
  let privateGen = 0;
  /** The last private read, to reuse for 30 s where a slightly old one is fine (quoteFund's checks). */
  let lastPrivate: { owner: Address; gen: number; at: number; value: Balance[] } | undefined;
  /** Sponsor terms are fetched once the first private read settles (it doesn't hold Home back). */
  let sponsorWarm = false;
  async function readPrices(): Promise<Record<AssetSymbol, number>> {
    const out = Object.fromEntries(Object.values(ASSETS).map((a) => [a.symbol, a.symbol === 'USDC' ? 1 : 0])) as Record<AssetSymbol, number>;
    // One eth_call (multicall) for every market. A market with no price posted yet (a stock just added) reverts:
    // it stays at 0 rather than failing the others.
    const priced = Object.values(ASSETS).filter((a) => a.market !== undefined);
    const results = await publicClient.multicall({
      allowFailure: true,
      batchSize: 32_768,
      contracts: priced.map((a) => ({ address: CONTRACTS.priceFeed, abi: priceFeedAbi, functionName: 'latest', args: [BigInt(a.market!)] }) as const),
    });
    results.forEach((r, i) => {
      if (r.status === 'success') out[priced[i]!.symbol] = Number(r.result[1].price) / 1e8;
    });
    return out;
  }

  const balances: Pick<BalancesApi, 'private' | 'public' | 'prices'> = {
    private() {
      const owner = session().main.address;
      const gen = privateGen;
      return once(`private:${owner}:${gen}`, async () => {
        try {
          const value = await readPrivate();
          lastPrivate = { owner, gen, at: Date.now(), value };
          return value;
        } finally {
          if (!sponsorWarm) {
            sponsorWarm = true;
            void sponsor.info();
          }
        }
      });
    },
    public(address) {
      const who = address ?? session().main.address;
      return once(`public:${who}`, () => readPublic(who));
    },
    prices,
  };
  async function readPrivate(): Promise<Balance[]> {
      const s = session();
      const assets = Object.values(ASSETS);
      // Every balance handle in one eth_call, then one decryption request per permit group (zero balances skip it).
      const [p, handles] = await Promise.all([
        prices(),
        publicClient.multicall({
          allowFailure: false,
          batchSize: 32_768,
          contracts: assets.map((a) => ({ address: a.confidential, abi: confidentialAssetAbi, functionName: 'confidentialBalanceOf', args: [s.main.address] }) as const),
        }) as Promise<Hex[]>,
      ]);
      const amounts = await zama.decryptMany(s.main, assets.map((a, i) => ({ contract: a.confidential, handle: handles[i]! })));
      return assets.map((a, i): Balance => ({ asset: a.symbol, amount: amounts[i]!, usd: (Number(amounts[i]!) / 10 ** a.decimals) * (p[a.symbol] ?? 0) }));
  }
  async function readPublic(who: Address): Promise<Balance[]> {
      const client = clientFor(who);
      const assets = Object.values(ASSETS);
      // One eth_call for every token balance (a sub-wallet's own, unbatched client still sends just this one), and
      // the native balance beside it.
      const [p, tokens, native] = await Promise.all([
        prices(),
        client.multicall({
          allowFailure: false,
          batchSize: 32_768,
          contracts: assets.map((a) => ({ address: a.underlying, abi: erc20Abi, functionName: 'balanceOf', args: [who] }) as const),
        }),
        client.getBalance({ address: who }),
      ]);
      return assets.map((a, i): Balance => {
        // Public BNB is the native balance (what pays gas) plus WBNB, which is what unshielding BNB returns and what
        // shielding BNB uses first; the others are the ERC-20 behind each asset.
        const raw = tokens[i]! + (a.symbol === 'BNB' ? native : 0n);
        const amount = raw / rate(a.symbol);
        return { asset: a.symbol, amount, usd: (Number(amount) / 10 ** a.decimals) * (p[a.symbol] ?? 0) };
      });
  }

  const payments: Pick<PaymentsApi, 'shield' | 'unshield' | 'send'> = {
    async shield(asset, amount, opts) {
      const s = session();
      const a = assetOf(asset);
      const underlying = amount * rate(asset);
      const [wbnb, allowance] = await Promise.all([
        asset === 'BNB' ? publicClient.readContract({ address: a.underlying, abi: erc20Abi, functionName: 'balanceOf', args: [s.main.address] }) : 0n,
        publicClient.readContract({ address: a.underlying, abi: erc20Abi, functionName: 'allowance', args: [s.main.address, a.confidential] }),
      ]);
      const wrapBnb = asset === 'BNB' && wbnb < underlying ? underlying - wbnb : 0n;
      // The network fee is planned first (shielding BNB sends BNB too); the gas lines join the screen's sheet.
      const calls: MainGasCall[] = [...(wrapBnb > 0n ? (['wbnbDeposit'] as const) : []), ...(allowance < underlying ? (['approve'] as const) : []), 'wrap'];
      const own: PlannedSignature[] = [
        ...(asset === 'BNB' ? [{ label: 'Turn BNB into WBNB', functionName: 'deposit', contract: a.underlying, optional: true }] : []),
        { label: `Allow wrapping ${asset}`, functionName: 'approve', contract: a.underlying, optional: true },
        { label: `Make ${asset} private`, functionName: 'wrap', contract: a.confidential },
      ];
      const g = await mainGas.plan(calls, opts, { title: `Shield ${asset}`, own, value: wrapBnb });
      let o = g.opts;
      if (g.extra && gate.active) {
        // The first transaction's sheet carries the plan (the others are planned steps of it).
        const first = wrapBnb > 0n
          ? { address: a.underlying, abi: wbnbAbi, functionName: 'deposit', value: wrapBnb }
          : allowance < underlying
            ? { address: a.underlying, abi: erc20Abi, functionName: 'approve', args: [a.confidential, underlying] }
            : { address: a.confidential, abi: confidentialAssetAbi, functionName: 'wrap', args: [s.main.address, underlying] };
        o = await mainGas.ahead(s.main, first as ContractCall, o, g.extra);
      }
      await g.prepare(o);
      if (wrapBnb > 0n) await write(s.main, { address: a.underlying, abi: wbnbAbi, functionName: 'deposit', value: wrapBnb }, o);
      if (allowance < underlying) await write(s.main, { address: a.underlying, abi: erc20Abi, functionName: 'approve', args: [a.confidential, underlying] }, o);
      return write(s.main, { address: a.confidential, abi: confidentialAssetAbi, functionName: 'wrap', args: [s.main.address, underlying] }, o);
    },
    async unshield(asset, amount, opts) {
      const s = session();
      const token = assetOf(asset).confidential;
      const call = (handle: Hex, inputProof: Hex) => ({ address: token, abi: unwrapAbi, functionName: 'unwrap', args: [s.main.address, s.main.address, handle, inputProof] });
      // The network fee planned, then asked before the slow encryption, so the user doesn't wait 30 s for the sheet.
      const g = await mainGas.plan(['unwrap'], opts, {
        title: `Unshield ${asset}`,
        own: [{ label: `Unshield ${asset}`, functionName: 'unwrap', contract: token }],
        spendUsdc: asset === 'USDC' ? amount : 0n,
      });
      const o = await mainGas.ahead(s.main, call(PLACEHOLDER_HANDLE, '0x'), g.opts, g.extra);
      await g.prepare(o);
      const { handle, inputProof } = await encryptFor(token, s.main.address, amount, o);
      const result = await write(s.main, call(handle, inputProof), o);
      // The SNAP! backend finalizes the unwrap once the amount is decrypted; the public tokens follow.
      opts?.onProgress?.({ step: 'unwrapping', detail: 'Public tokens arrive once the amount is decrypted' });
      return result;
    },
    async send(asset, to, amount, opts) {
      const s = session();
      const token = assetOf(asset).confidential;
      const call = (handle: Hex, inputProof: Hex) => ({
        address: token,
        abi: confidentialTransferAbi,
        functionName: 'confidentialTransfer',
        args: [getAddress(to), handle, inputProof],
      });
      // A gas top-up comes through here with its gas planned already (gas.ts markPlanned): no second plan.
      const g = await mainGas.plan(['confidentialTransfer'], opts, {
        title: `Send ${asset}`,
        own: [{ label: 'Send', functionName: 'confidentialTransfer', contract: token }],
        spendUsdc: asset === 'USDC' ? amount : 0n,
      });
      const o = await mainGas.ahead(s.main, call(PLACEHOLDER_HANDLE, '0x'), g.opts, g.extra);
      await g.prepare(o);
      const { handle, inputProof } = await encryptFor(token, s.main.address, amount, o);
      return write(s.main, call(handle, inputProof), o);
    },
  };

  // ---------------------------------------------------------------- swaps
  /**
   * The events `read` finds from block `from` on, in the first stretch that has any: the log nodes serve at most
   * LOGS_MAX_BLOCKS blocks a read (rpc.ts), so a ticket older than that is read in ranges, a few at once (one batch),
   * moving forward until one finds something (a swap's events come soon after it).
   */
  async function firstEvents<T>(from: bigint, read: (fromBlock: bigint, toBlock: bigint) => Promise<T[]>): Promise<T[]> {
    const head = await publicClient.getBlockNumber();
    const AT_ONCE = 8n;
    for (let a = from; a <= head; a += LOGS_MAX_BLOCKS * AT_ONCE) {
      const ranges: [bigint, bigint][] = [];
      for (let k = 0n; k < AT_ONCE; k++) {
        const start = a + k * LOGS_MAX_BLOCKS;
        if (start > head) break;
        ranges.push([start, start + LOGS_MAX_BLOCKS - 1n < head ? start + LOGS_MAX_BLOCKS - 1n : head]);
      }
      const found = (await Promise.all(ranges.map(([x, y]) => read(x, y)))).flat();
      if (found.length) return found;
    }
    return [];
  }

  type StoredTicket = Omit<SwapTicket, 'amountIn' | 'batchId'> & { amountIn: string; batchId: string; block: string; batcher: Address };
  const loadTickets = () => records.load<StoredTicket[]>('swaps', []);
  const toTicket = (t: StoredTicket): SwapTicket => ({ id: t.id, from: t.from, to: t.to, amountIn: BigInt(t.amountIn), batchId: BigInt(t.batchId), createdAt: t.createdAt });
  const batcherFor = (from: AssetSymbol, to: AssetSymbol) => {
    const b = BATCHERS.find((x) => x.from === from && x.to === to);
    if (!b) throw new Error(`No private swap from ${from} to ${to}`);
    return getAddress(b.batcher);
  };
  const BATCH_STATE = ['pending', 'dispatched', 'settled', 'cancelled'] as const;

  const swaps: Pick<SwapsApi, 'pairs' | 'quote' | 'swap' | 'status' | 'history'> = {
    pairs: () => BATCHERS.map((b) => ({ ...b })),
    async quote(from, to, amountIn) {
      batcherFor(from, to);
      const [fresh, out] = await publicClient.readContract({
        address: CONTRACTS.oracle, abi: snapOracleAbi, functionName: 'quote',
        args: [assetOf(from).underlying, assetOf(to).underlying, amountIn * rate(from)],
      });
      const amountOut = out / rate(to);
      const price = Number(amountOut) / Math.max(1, Number(amountIn));
      return { amountOut, price, fresh };
    },
    async swap(from, to, amountIn, opts) {
      const s = session();
      const batcher = batcherFor(from, to);
      const token = assetOf(from).confidential;
      const call = (handle: Hex, inputProof: Hex) => ({
        address: token,
        abi: transferAndCallAbi,
        functionName: 'confidentialTransferAndCall',
        args: [batcher, handle, inputProof, '0x'],
      });
      const g = await mainGas.plan(['transferAndCall'], opts, {
        title: `Swap ${from} for ${to}`,
        own: [{ label: 'Swap', functionName: 'confidentialTransferAndCall', contract: token }],
        spendUsdc: from === 'USDC' ? amountIn : 0n,
      });
      const o = await mainGas.ahead(s.main, call(PLACEHOLDER_HANDLE, '0x'), g.opts, g.extra);
      await g.prepare(o);
      const { handle, inputProof } = await encryptFor(token, s.main.address, amountIn, o);
      const batchId = await publicClient.readContract({ address: batcher, abi: pancakeSwapBatcherAbi, functionName: 'currentBatchId' });
      const { hash } = await write(s.main, call(handle, inputProof), o);
      const receipt = await publicClient.getTransactionReceipt({ hash });
      opts?.onProgress?.({ step: 'waiting-batch', detail: 'The batch trades on PancakeSwap in about a minute' });
      const stored: StoredTicket = { id: hash, from, to, amountIn: amountIn.toString(), batchId: batchId.toString(), createdAt: Date.now(), block: receipt.blockNumber.toString(), batcher };
      await records.update<StoredTicket[]>('swaps', [], (list) => [stored, ...list]);
      return toTicket(stored);
    },
    async status(ticket) {
      const s = session();
      const t = (await loadTickets()).find((x) => x.id === ticket.id);
      if (!t) throw new Error('Unknown swap');
      const state = BATCH_STATE[Number(await publicClient.readContract({ address: t.batcher, abi: pancakeSwapBatcherAbi, functionName: 'batchState', args: [BigInt(t.batchId)] }))]!;
      const out: SwapStatus = { state };
      if (state === 'pending') return out;
      const totals = await firstEvents(BigInt(t.block), (fromBlock, toBlock) =>
        publicClient.getContractEvents({ address: t.batcher, abi: pancakeSwapBatcherAbi, eventName: 'BatchDispatched', args: { batchId: BigInt(t.batchId) }, fromBlock, toBlock }),
      );
      if (totals.length === 0) return out;
      // Claimed (or, after a cancel, Quit) by the backend: decrypt what this account received.
      const eventName = state === 'cancelled' ? 'Quit' : 'Claimed';
      const [ev] = await firstEvents(BigInt(t.block), (fromBlock, toBlock) =>
        publicClient.getContractEvents({ address: t.batcher, abi: pancakeSwapBatcherAbi, eventName, args: { batchId: BigInt(t.batchId), account: s.main.address }, fromBlock, toBlock }),
      );
      const claimHash = (ev as { transactionHash?: Hex | null } | undefined)?.transactionHash;
      if (claimHash) out.claimHash = claimHash;
      if (ev && state === 'settled') {
        const amount = (ev as unknown as { args: { amount: Hex } }).args.amount;
        out.state = 'claimed';
        out.amountOut = (await zama.decrypt(s.main, assetOf(t.to).confidential, [amount]))[0];
      }
      return out;
    },
    async history() {
      return (await loadTickets()).map(toTicket);
    },
  };

  const routes = { mode, viaOf };
  const base = {
    publicClient,
    transport,
    soloClient,
    soloTransport,
    zama,
    records,
    session,
    backendUrl: config.backendUrl ?? 'http://localhost:8787',
    fetch: mainFetch,
    publicFetch,
    accountFetch,
    routes,
    networkReady: config.networkReady ? (route: RouteClass) => config.networkReady!(route) : undefined,
    write,
    gate,
    autoGas,
    sendCalls: sponsor.sendCalls,
    feeFor: sponsor.feeFor,
    sponsor: { info: sponsor.info, plan: sponsor.plan, gasless: sponsor.gasless, feeReserve: sponsor.feeReserve, quoteLive: sponsor.quoteLive },
  };
  const recovery = createRecovery(base, { startAfter: config.recoveryStartAfter });
  const deps: LiveModuleDeps = { ...base, ready: recovery.ensure };
  /** The main account's private balances, a read up to 30 s old reused (quoteFund checks amounts against it). */
  const recentPrivate = (): Promise<Balance[]> => {
    const l = lastPrivate;
    if (l && l.gen === privateGen && Date.now() - l.at <= 30_000 && l.owner === session().main.address) return Promise.resolve(l.value);
    return balances.private();
  };

  gas = createGas({
    ...deps,
    send: payments.send,
    autoGas,
    privateUsdc: async () => (await recentPrivate()).find((b) => b.asset === 'USDC')?.amount ?? 0n,
  });
  const relay = createRelay({
    ...deps,
    mainGas,
    warmMainGas: () => void gas.mainRead().catch(() => undefined),
    delayMs: config.relayDelayMs,
    minCrowd: config.relayMinCrowd,
    privateBalances: recentPrivate,
    onPrivateChanged: () => void privateGen++,
    noteBalances: sponsor.noteBalances,
    sponsorBalances: sponsor.balancesOf,
  });
  const waitFor = (ms: number, signal?: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const t = setTimeout(resolve, ms);
      signal?.addEventListener('abort', () => (clearTimeout(t), reject(signal.reason)), { once: true });
    });
  /** An account entry with every token valued at the oracle prices (the relay module values only USDC), and its total. */
  const valued = (w: SubWallet, p: Record<AssetSymbol, number> | null): SubWallet => (p ? withTotal({ ...w, balances: priced(w.balances, p) }) : w);
  const subWallets = {
    ...relay,
    // Every token a relay brought (NVDA, TSLA, BNB...) is valued at the same oracle prices as the private balance, so
    // Home's totals count it. Without prices it stays unvalued (usd null, counted 0).
    async list() {
      const [wallets, p] = await Promise.all([relay.list(), prices().catch(() => null)]);
      return wallets.map((w) => valued(w, p));
    },
    async balancesOf(index: number) {
      const [w, p] = await Promise.all([relay.balancesOf(index), prices().catch(() => null)]);
      return valued(w, p);
    },
    // Every 3 s while a transfer is open: each check is one or two reads, and the testnet relay's wait is 5 to 20 s.
    fundAndWait: (index: number, asset: AssetSymbol, amount: bigint, opts?: FundAndWaitOptions) => fundAndWaitWith(relay, waitFor, 3_000, index, asset, amount, opts),
  };
  const requests = createRequests({ ...deps, send: payments.send, mainGas });
  const perps = createPerps(deps);
  const markets = createMarkets(deps);
  const receive = createReceive(deps);
  const subRules = createSubWalletRules(deps);
  const access = createAccess({ ...deps, prices });
  const approvals = createApprovals({ ...deps, known: async () => (await records.load<{ index: number }[]>('subwallets', [])).map((r) => r.index) });
  const publicView = createPublicView({ ...deps, publicBalances: balances.public });
  const protocols = createProtocols(deps, { planFunding: relay.planFunding, fundAndWait: subWallets.fundAndWait }, (key, index) => void relay.recordUse(index, key));
  const portfolio = createPortfolio({
    privateBalances: balances.private,
    subWalletBalances: async () => (await subWallets.list()).flatMap((w) => w.balances),
    positions: [perps.positions, markets.positions],
    owner: () => session().main.address,
  });

  return {
    zama,
    publicClient,
    /** The network mode now and how each route goes in it (routing.ts), for the UI and tests. */
    routes,
    /** For websites only: no batching or multicall shared with the wallet's own requests. */
    siteClient,
    gate,
    /** Run after keys.restore: finds used addresses and the voucher counter again (live/recover.ts). */
    afterRestore: recovery.afterRestore,
    /** Runs a recovery scan a restore left to do (retried until it succeeds); listings start it in the background. */
    ensureRecovery: recovery.ensure,
    /** Deletes wallet `main`'s local records (keys.forget). */
    forgetRecords: (main: Address) => records.forget(main),
    /** Drops the in-memory copy of decrypted values and permits (on lock; the sealed record stays for the next unlock). */
    clearDecrypts: () => decryptCache.clear(),
    balances: { ...balances, publicView },
    access,
    payments: {
      ...payments,
      ...requests.payments,
      sweepReceive: receive.sweep,
      // The full status (waiting, paid, moving, arrived), including the sweep through the relay.
      async receiveAddresses() {
        const list = await requests.payments.receiveAddresses();
        return Promise.all(list.map(async (r) => ({ ...r, status: await receive.statusOf(r.index) })));
      },
    },
    swaps,
    /** The prepaid gas account (gas.ts). */
    gas: { info: gas.info, account: gas.account, topUp: gas.topUp, ensureGas: gas.ensureGas },
    subWallets: { ...subWallets, ...approvals, setStopLoss: subRules.setStopLoss, rules: subRules.listRules, cancelRule: subRules.cancelRule },
    activity: requests.activity,
    perps,
    markets,
    portfolio,
    /** Public protocols used inside the app from sub-wallets (protocols/index.ts). */
    protocols,
    /** Sponsored network fees for accounts (live/sponsor.ts). */
    sponsor: { info: sponsor.info, plan: sponsor.plan },
    /** For the website signer: sponsored sending when an account has too little BNB. */
    dappSponsor: { sendCalls: sponsor.sendCalls, feeFor: sponsor.feeFor },
  };
}
