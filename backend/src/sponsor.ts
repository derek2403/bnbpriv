// Sponsored execution (EIP-7702): a sub-wallet signs a batch of calls and the backend sends it, paying the gas, so
// the sub-wallet never needs BNB. The address runs SnapSubAccount (contracts/contracts/SnapSubAccount.sol); a first
// batch carries the address's EIP-7702 authorization and goes out as one type-4 transaction. The rules (request
// shape, EIP-712 types, fee math, rate limits) are in sponsorRules.ts.
//   GET  /sponsor/info     the code address, the sponsor, accepted fee tokens and their price per gas, EIP-712 types
//   POST /sponsor/quote    { address, calls, feeToken? }: the gas a batch of these calls takes and its fee
//   POST /sponsor/execute  { address, batch, signature [, authorization] [, gasAccount] }: send it
// Paid either way:
//   - On-chain (the default for the apps): `feeToken` is an accepted ERC-20 (USDC, WBNB); the contract moves the fee,
//     at most the signed maxFee, from the address's own balance to the keeper after the calls. The backend never
//     learns whose sub-wallet it is.
//   - Off-chain: `feeToken` is zero and `gasAccount` is a GasSponsor signature by the main key (gasBook.ts): the cost
//     is debited from that main account's gas account. The backend then knows which main owns the address (as with
//     a drip): the logs never name the pair.
import { ASSETS } from '@snap/utils';
import { snapSubAccountAbi } from '@snap/utils/generated/abis';
import {
  getAddress,
  parseEther,
  parseEventLogs,
  zeroAddress,
  type Address,
  type Hex,
  type SignedAuthorization,
  type TransactionReceipt,
} from 'viem';

import { account, publicClient } from './config.ts';
import { checkAuthorization, currentDelegate, delegationOf, previousDelegates } from './delegation.ts';
import { RequestError } from './errors.ts';
import { bnbUsd8, FEE_BPS, maxGasPrice, open as gasBook } from './gas.ts';
import { dripCost, GAS_DOMAIN, GAS_SPONSOR_TYPES, parseSponsorPayment, reserveAllows, verifySponsorPayment, type DripTicket, type SponsorPayment } from './gasBook.ts';
import { Gate, RollingBudget } from './guards.ts';
import {
  BATCH_TYPES,
  batchDomain,
  CHAIN_ID,
  chargedGas,
  checkGas,
  failureOf,
  firstFailing,
  gasLimitFor,
  LossBudget,
  MAX_CALLS,
  maxGasFrom,
  microUsdToUnits,
  parseCalls,
  parseSponsorRequest,
  PER_CALL_OVERHEAD,
  SIGNED_OVERHEAD,
  SponsorBook,
  verifyBatch,
  wouldFail,
  type BatchCall,
} from './sponsorRules.ts';
import { keeperBalance, log, MIN_TIP, neverSent, queued, reason, RESERVE, Reverted, send } from './tx.ts';

const enabled = process.env.SPONSOR !== 'off';
/**
 * Most gas one sponsored batch may be charged for (its authorization included): SPONSOR_MAX_GAS, else 6M
 * (sponsorRules.ts DEFAULT_MAX_GAS: a 4-token move back fits). There is no list of allowed targets or selectors: any
 * call passes if the batch passes its simulations; the limits below bound what a bad one can cost.
 */
const MAX_GAS = maxGasFrom(process.env.SPONSOR_MAX_GAS);
/** Most sponsored batches waiting in the gas lane: past that, new ones are turned away rather than queued. */
const MAX_QUEUED = 5;
const TAG = 'sponsor';
/** Gas of the fee's ERC-20 transfer to the keeper, added to an estimate made without it. */
const FEE_TRANSFER_GAS = 40_000n;
/** What a value transfer to an account that doesn't exist yet adds (CALL's new-account cost). */
const NEW_ACCOUNT_GAS = 25_000n;
const HOUR = 3_600_000;

const book = new SponsorBook({
  perAddressPerHour: Number(process.env.SPONSOR_PER_ADDRESS_PER_HOUR || 30),
  perHour: Number(process.env.SPONSOR_PER_HOUR || 300),
});
/**
 * The most tBNB the keeper may lose per hour and per day to batches paid on-chain that reverted or didn't run
 * (sponsorRules.ts LossBudget). A worst-case batch (6M gas at 0.3 gwei) holds about 0.0018 tBNB, so about five can
 * be in flight within the hourly budget (and MAX_QUEUED allows five waiting).
 */
const losses = new LossBudget([
  { windowMs: HOUR, wei: parseEther(process.env.SPONSOR_MAX_LOSS_BNB_PER_HOUR || '0.01') },
  { windowMs: 24 * HOUR, wei: parseEther(process.env.SPONSOR_MAX_LOSS_BNB_PER_DAY || '0.05') },
]);
/** Requests being checked at once (RPC reads and simulations), and quotes per hour (each is a simulation). */
const checking = new Gate(4);
const quotes = new RollingBudget(HOUR, Number(process.env.SPONSOR_QUOTES_PER_HOUR || 600));

// ---------------------------------------------------------------- fee tokens and prices

interface FeeToken {
  symbol: string;
  address: Address;
  decimals: number;
  /** USD per whole token, 8 decimals. */
  price: () => Promise<bigint>;
}

/** The ERC-20s a batch may pay its fee in: the public USDC (1 USD) and WBNB (the oracle BNB price). */
const FEE_TOKENS: FeeToken[] = [
  { symbol: 'USDC', address: getAddress(ASSETS.USDC.underlying!), decimals: ASSETS.USDC.underlyingDecimals ?? 6, price: async () => 100_000_000n },
  { symbol: 'WBNB', address: getAddress(ASSETS.BNB.underlying!), decimals: ASSETS.BNB.underlyingDecimals ?? 18, price: bnbUsd8 },
];
const feeTokenOf = (address: Address) => FEE_TOKENS.find((t) => t.address === getAddress(address));

/** The gas price the keeper offers (tx.ts: twice the quote, at least the minimum tip), read at most every 10 s. */
let gasPriceRead: { quoted: bigint; at: number } | undefined;
async function quotedGasPrice(): Promise<bigint> {
  if (gasPriceRead && Date.now() - gasPriceRead.at < 10_000) return gasPriceRead.quoted;
  const quoted = await publicClient.getGasPrice();
  gasPriceRead = { quoted, at: Date.now() };
  return quoted;
}
const offeredPrice = (quoted: bigint) => (quoted * 2n > MIN_TIP ? quoted * 2n : MIN_TIP);

/** What `gas` costs in `token` (with the station's fee), at the offered gas price and the oracle BNB price. */
async function feeIn(token: FeeToken, gasWei: bigint, bnb: bigint): Promise<bigint> {
  return microUsdToUnits(dripCost(0n, gasWei, bnb, FEE_BPS), token.decimals, await token.price());
}

// ---------------------------------------------------------------- errors

export { failureOf };

/** A readable reason a simulation failed: SnapSubAccount's own error, and for CallFailed, the call's. */
export const explain = (error: unknown): string => failureOf(error).text;

/** The node could not simulate (it failed or timed out): nothing is known about the batch, so it may be asked again. */
const unsimulated = (text: string) =>
  new RequestError(`The sponsor could not simulate this batch right now (${text}); try again`, 503, { code: 'unavailable' });

// ---------------------------------------------------------------- info

export async function sponsorInfo() {
  const [quoted, bnb] = await Promise.all([quotedGasPrice().catch(() => undefined), bnbUsd8().catch(() => undefined)]);
  const price = quoted === undefined ? undefined : offeredPrice(quoted);
  const million = 1_000_000n;
  return {
    enabled: enabled && !!currentDelegate,
    chainId: CHAIN_ID,
    /** The SnapSubAccount code an authorization must name, and earlier ones (still fine for sweeps and rules). */
    code: currentDelegate ?? null,
    previousCodes: previousDelegates,
    /** Who sends the batches: the batch's `submitter` must be this (zero, anyone, is refused: see parseSponsorRequest). */
    sponsor: account.address,
    feeBps: FEE_BPS,
    maxGas: MAX_GAS.toString(),
    maxCalls: MAX_CALLS,
    /** Wei per gas the sponsor offers now, and the oracle BNB price. */
    gasPriceWei: price?.toString() ?? null,
    bnbUsd: bnb === undefined ? null : Number(bnb) / 1e8,
    /** Per accepted fee token: the fee for one million gas, in its units (the fee is linear in gas). */
    feeTokens: await Promise.all(
      FEE_TOKENS.map(async (t) => ({
        symbol: t.symbol,
        address: t.address,
        decimals: t.decimals,
        usd: await t.price().then((p) => Number(p) / 1e8, () => null),
        perMillionGas: price !== undefined && bnb !== undefined ? (await feeIn(t, million * price, bnb).catch(() => null))?.toString() ?? null : null,
      })),
    ),
    /** The gas account's cost for one million gas, in micro-USD. */
    gasAccountPerMillionGas: price !== undefined && bnb !== undefined ? dripCost(0n, million * price, bnb, FEE_BPS).toString() : null,
    eip712: {
      /** verifyingContract is the signing address itself. */
      batch: { domain: { ...batchDomain(zeroAddress), verifyingContract: '<the signing address>' }, types: BATCH_TYPES, primaryType: 'Batch' },
      gasAccount: { domain: GAS_DOMAIN, types: GAS_SPONSOR_TYPES, primaryType: 'GasSponsor' },
    },
  };
}

// ---------------------------------------------------------------- simulation

/** The current delegate's runtime code, read once: to simulate an address that doesn't run it yet. */
let delegateCode: Hex | undefined;

/**
 * The state override that makes `address` run the current SnapSubAccount in a simulation, when it doesn't yet, and
 * a check the node honours it (some public nodes ignore overrides: a call would then reach no code, or old code,
 * and "succeed"). BATCH_TYPEHASH exists only in the current code.
 */
async function overrideFor(address: Address, needed: boolean) {
  if (!needed) return undefined;
  delegateCode ??= await publicClient.getCode({ address: currentDelegate! });
  if (!delegateCode) throw new RequestError('SnapSubAccount has no code', 503);
  const stateOverride = [{ address, code: delegateCode }];
  const works = await publicClient
    .readContract({ address, abi: snapSubAccountAbi, functionName: 'BATCH_TYPEHASH', stateOverride })
    .then(() => true, () => false);
  if (!works) throw new RequestError('The backend cannot simulate a first batch on its node (no state overrides); try again later', 503);
  return stateOverride;
}

// ---------------------------------------------------------------- quote

/**
 * POST /sponsor/quote { address, calls, feeToken? }: simulates the calls as the address itself (execute, which
 * runs the same calls) and answers the gas and the fee in each accepted token, and for the gas account. For
 * setting maxFee before signing: `suggestedMaxFee` leaves room for the gas price to double meanwhile.
 */
export async function sponsorQuote(body: unknown) {
  if (!enabled || !currentDelegate) throw new RequestError('Sponsored transactions are off', 503, { code: 'off' });
  const b = body as Record<string, unknown> | null;
  if (!b || typeof b !== 'object') throw new RequestError('Send { address, calls }');
  const address = parseSponsorAddress(b.address);
  const calls = parseCalls(b.calls);
  if (quotes.room() < 1) throw new RequestError('The sponsor is busy, try again in a minute', 429, { code: 'busy' });
  quotes.spend(1);
  const leave = checking.enter();
  try {
    const delegation = await delegationOf(address);
    if (delegation === 'other') throw new RequestError('The address is delegated to other code than SnapSubAccount');
    if (delegation === 'contract') throw new RequestError('The address is a contract');
    const needsAuthorization = delegation !== 'current';
    // execute() calls through OpenZeppelin's Address, which refuses a call that reaches no code even when it carries
    // no data; executeSigned allows exactly that (a plain BNB transfer to any address). So in this simulation a
    // plain-transfer target without code gets a one-byte STOP code, and the quote adds what a transfer to an account
    // that doesn't exist yet costs (25k), which the override hides.
    const plain = [...new Set(calls.filter((c) => c.data === '0x' && c.target !== address).map((c) => c.target))];
    const codeless = (await Promise.all(plain.map(async (t) => (((await publicClient.getCode({ address: t })) ?? '0x') === '0x' ? t : undefined)))).filter(
      (t): t is Address => t !== undefined,
    );
    const overrides = [...((await overrideFor(address, needsAuthorization)) ?? []), ...codeless.map((t) => ({ address: t, code: '0x00' as Hex }))];
    const stateOverride = overrides.length ? overrides : undefined;
    const run = (some: BatchCall[]) =>
      publicClient.estimateContractGas({ address, abi: snapSubAccountAbi, functionName: 'execute', args: [some], account: address, stateOverride });
    const estimate = await run(calls).catch(async (error: unknown) => {
      const f = failureOf(error);
      if (!f.revert) throw unsimulated(f.text);
      // execute() passes a call's error on without its index: find the call (only on this failing path, at most
      // four more simulations for 16 calls), so the app can say which step would fail.
      const call = f.call ?? (calls.length === 1 ? 0 : await firstFailing(calls.length, (m) => run(calls.slice(0, m)).then(() => false, () => true)).catch(() => null));
      throw wouldFail(call !== null && f.call === null ? `call ${call} reverted: ${f.text}` : f.text, call);
    });
    const gas = chargedGas(estimate + SIGNED_OVERHEAD + PER_CALL_OVERHEAD * BigInt(calls.length) + NEW_ACCOUNT_GAS * BigInt(codeless.length), needsAuthorization);
    checkGas(gas, MAX_GAS);
    const [quoted, bnb] = await Promise.all([quotedGasPrice(), bnbUsd8()]);
    const gasWei = gas * offeredPrice(quoted);
    return {
      gas: gas.toString(),
      gasPriceWei: offeredPrice(quoted).toString(),
      needsAuthorization,
      authorizationNonce: needsAuthorization ? await publicClient.getTransactionCount({ address }) : null,
      fees: await Promise.all(
        FEE_TOKENS.map(async (t) => {
          const fee = await feeIn(t, gasWei, bnb);
          return { symbol: t.symbol, token: t.address, decimals: t.decimals, fee: fee.toString(), suggestedMaxFee: (fee * 2n).toString() };
        }),
      ),
      gasAccountCost: dripCost(0n, gasWei, bnb, FEE_BPS).toString(),
      suggestedMaxCost: (dripCost(0n, gasWei, bnb, FEE_BPS) * 2n).toString(),
    };
  } finally {
    leave();
  }
}

function parseSponsorAddress(v: unknown): Address {
  if (typeof v !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(v)) throw new RequestError('Malformed address');
  return getAddress(v);
}

// ---------------------------------------------------------------- execute

export interface SponsorResult {
  hash: Hex;
  gasUsed: string;
  /** The gas the fee was computed from (the estimate, 15% over it, plus an authorization's): at most maxGas. */
  gasCharged: string;
  /** Whether this transaction delegated the address (carried its authorization). */
  delegated: boolean;
  /** Paid on-chain: the token and the fee taken (token units). Zero address and "0" when the gas account paid. */
  feeToken: Address;
  fee: string;
  /** Paid by the gas account: micro-USD debited and left. */
  cost?: string;
  balance?: string;
}

/** POST /sponsor/execute */
export async function sponsorExecute(body: unknown): Promise<SponsorResult> {
  if (!enabled || !currentDelegate) throw new RequestError('Sponsored transactions are off', 503, { code: 'off' });
  const req = parseSponsorRequest(body, account.address, Date.now());
  const { address, batch } = req;
  const token = batch.feeToken === zeroAddress ? undefined : feeTokenOf(batch.feeToken);
  if (batch.feeToken !== zeroAddress && !token) {
    throw new RequestError(`The sponsor takes fees in ${FEE_TOKENS.map((t) => `${t.symbol} (${t.address})`).join(' or ')}, or from a gas account (feeToken zero)`);
  }
  const digest = await verifyBatch(req);
  let payment: SponsorPayment | undefined;
  if (!token) {
    payment = parseSponsorPayment(req.gasAccount, address, digest, Date.now());
    await verifySponsorPayment(payment);
    gasBook(); // 503 now when the station is off
  }
  if (queued('gas') >= MAX_QUEUED) throw new RequestError('The sponsor is busy, try again in a minute', 429, { code: 'busy', retryAt: Date.now() + 30_000 });

  const release = book.admit(address);
  let leave: (() => void) | undefined;
  let ticket: DripTicket | undefined;
  /** An on-chain-fee batch's hold on the loss budget: released with what it lost (0n when it ran). */
  let settleLoss: ((lostWei: bigint) => void) | undefined;
  let worstWei = 0n;
  let sent = false;
  let bnb = 0n;
  try {
    leave = checking.enter();
    const keeper = await keeperBalance();

    // Delegation: the current SnapSubAccount, or an authorization to it (a fresh address, or one on earlier code).
    const delegation = await delegationOf(address);
    if (delegation === 'other') throw new RequestError('The address is delegated to other code than SnapSubAccount');
    if (delegation === 'contract') throw new RequestError('The address is a contract');
    let authorization: SignedAuthorization | undefined;
    if (delegation !== 'current') authorization = await checkAuthorization(req.authorization, address);
    const stateOverride = await overrideFor(address, !!authorization);

    // Simulate first, so a bad batch costs nothing: without a fee here (the fee transfer's gas is added), then
    // again below with the fee it will carry.
    const call = { address, abi: snapSubAccountAbi, functionName: 'executeSigned' } as const;
    // The keeper's address, not its local account: with a local account viem first estimates the gas itself, without
    // the state override, and answers that (the gas of a call to an empty account) for a first batch.
    const from = account.address;
    let quoted: bigint;
    let bare: bigint;
    [quoted, bnb, bare] = await Promise.all([
      quotedGasPrice(),
      bnbUsd8(),
      publicClient.estimateContractGas({ ...call, args: [batch, 0n, req.signature], account: from, stateOverride }).catch((error: unknown) => {
        const f = failureOf(error);
        if (!f.revert) throw unsimulated(f.text);
        // A batch already run (or its nonce cancelled): the app looks for its transaction instead of asking again.
        if (f.errorName === 'NonceUsed') throw wouldFail(f.text, null, { code: 'nonce-used' });
        throw wouldFail(f.text, f.call);
      }),
    ]);
    const estimate = token ? bare + FEE_TRANSFER_GAS : bare;
    const charged = chargedGas(estimate, !!authorization);
    checkGas(charged, MAX_GAS);
    const limit = gasLimitFor(estimate, !!authorization);
    const gas = limit > MAX_GAS ? MAX_GAS : limit;
    const offered = offeredPrice(quoted);
    worstWei = gas * maxGasPrice(quoted);

    let fee = 0n;
    if (token) {
      // The keeper must not lose: the fee covers the charged gas at the price it offers, plus the station's fee.
      fee = await feeIn(token, charged * offered, bnb);
      if (fee > batch.maxFee) {
        throw new RequestError(`The fee cap is too low: this batch costs ${fee} (${token.symbol} units); sign it again with a higher maxFee`, 402, {
          code: 'fee-cap',
          fee: fee.toString(),
          feeToken: token.address,
        });
      }
      // Again with the real fee: the address must still hold it after the calls.
      await publicClient.simulateContract({ ...call, args: [batch, fee, req.signature], account: from, stateOverride, gas }).catch((error: unknown) => {
        const f = failureOf(error);
        if (!f.revert) throw unsimulated(f.text);
        // It ran without the fee, so what fails now is most likely the fee itself: the address holds too little of
        // the fee token once the calls ran (`fee: true`; the app may pay another way).
        throw f.call !== null ? wouldFail(f.text, f.call) : wouldFail(`it can't pay its fee of ${fee} ${token.symbol} units after the calls: ${f.text}`, null, { fee: true });
      });
    } else {
      // The gas account pays: at most what the main key signed for, held until the transaction is mined.
      const p = payment!;
      const expected = dripCost(0n, charged * offered, bnb, FEE_BPS);
      if (expected > p.maxCost) {
        throw new RequestError(`The gas account payment cap is too low: this batch costs about ${expected} micro-USD`, 402, { code: 'cost-cap', cost: expected.toString() });
      }
      const worst = dripCost(0n, worstWei, bnb, FEE_BPS);
      ticket = gasBook().admitDrip(p.main, p.nonce, p.deadline);
      gasBook().hold(ticket, worst < p.maxCost ? worst : p.maxCost);
    }
    if (!reserveAllows(keeper, RESERVE, 0n, worstWei)) {
      throw new RequestError('The sponsor is low on test BNB; try again later', 503, { code: 'low-reserve' });
    }
    // Paid on-chain: nothing is paid if it reverts, so it must fit in what the keeper may still lose (last check).
    if (token) settleLoss = losses.hold(worstWei);

    leave();
    sent = true;
    let receipt: TransactionReceipt;
    try {
      receipt = await send({ ...call, args: [batch, fee, req.signature], authorizationList: authorization ? [authorization] : undefined, gas }, 'gas', TAG);
    } catch (error) {
      if (neverSent(error)) sent = false;
      if (error instanceof Reverted) {
        // Mined but reverted (the state moved after the simulation): the keeper paid gas for nothing. With a gas
        // account, that gas is charged; with an on-chain fee nothing was paid, so the address is not served again.
        if (ticket && payment) {
          const r = await publicClient.getTransactionReceipt({ hash: error.hash }).catch(() => undefined);
          const gasWei = r ? r.gasUsed * r.effectiveGasPrice : worstWei;
          gasBook().settle(ticket, { cost: dripCost(0n, gasWei, bnb, FEE_BPS), sentWei: 0n, to: address, hash: error.hash }, 'sponsor');
          throw new RequestError(`The batch reverted on-chain (${error.hash}); its gas was charged to your gas account`, 409, { code: 'reverted', hash: error.hash });
        }
        const r = await publicClient.getTransactionReceipt({ hash: error.hash }).catch(() => undefined);
        settleLoss?.(r ? r.gasUsed * r.effectiveGasPrice : worstWei);
        book.refuse(address);
        throw new RequestError(`The batch reverted on-chain (${error.hash}); this address is no longer sponsored`, 409, { code: 'reverted', hash: error.hash });
      }
      throw error;
    }

    // A call to an address whose authorization did not apply (its nonce moved meanwhile) may reach no code and
    // "succeed" doing nothing: only an ExecutedSigned event from the address, for this nonce, means it ran.
    const ran = parseEventLogs({ abi: snapSubAccountAbi, eventName: 'ExecutedSigned', logs: receipt.logs }).find(
      (l) => getAddress(l.address) === address && l.args.nonce === batch.nonce,
    );
    const gasWei = receipt.gasUsed * receipt.effectiveGasPrice;
    let cost: bigint | undefined;
    if (ticket) cost = gasBook().settle(ticket, { cost: dripCost(0n, gasWei, bnb, FEE_BPS), sentWei: 0n, to: address, hash: receipt.transactionHash }, 'sponsor');
    settleLoss?.(ran ? 0n : gasWei);
    if (!ran) {
      if (!ticket) book.refuse(address);
      throw new RequestError(`The batch did not run (no ExecutedSigned event in ${receipt.transactionHash})`, 409, { code: 'did-not-run', hash: receipt.transactionHash });
    }
    // Only how it was paid, never the main account next to the address.
    log(`sponsor: batch of ${batch.calls.length} call(s) sent${authorization ? ' with delegation' : ''}, gas ${receipt.gasUsed}, ${token ? `fee ${fee} ${token.symbol}` : 'gas account'}`);
    return {
      hash: receipt.transactionHash,
      gasUsed: receipt.gasUsed.toString(),
      gasCharged: charged.toString(),
      delegated: !!authorization,
      feeToken: token?.address ?? zeroAddress,
      fee: fee.toString(),
      ...(ticket && payment ? { cost: cost!.toString(), balance: gasBook().balance(payment.main).toString() } : {}),
    };
  } catch (error) {
    // Nothing reached the network: the hourly slot comes back, and so does the gas account's (its nonce stays spent).
    if (ticket && !ticket.done) gasBook().cancel(ticket, sent);
    // Not settled above: nothing sent loses nothing; sent with no answer (a lost receipt) counts the worst case.
    settleLoss?.(sent ? worstWei : 0n);
    release(!sent);
    throw error;
  } finally {
    leave?.();
    release(false);
  }
}
