// The gas station (Rabby-style prepaid gas): a wallet tops up a gas account with private USDC, and the station
// pays network fees on any of its addresses by sending them test BNB on demand. The book (balances, nonces,
// limits, price math) is in gasBook.ts; this file does the chain work.
//   GET  /gas/info     { station, feeBps, minTopUp, maxDripWei, bnbUsd, ... }
//   POST /gas/topup    { main, hash [, ts, signature] }: credits a confidential cUSDC transfer from main to the station
//   POST /gas/account  { main, ts, signature }: the balance and history (GasAccount, EIP-712, by main)
//   POST /gas/drip     { main, to, wantWei, nonce, deadline, signature }: brings `to` up to wantWei tBNB (GasDrip)
//   POST /gas/advance  { main, wantWei, nonce, deadline, signature }: sends main wantWei tBNB as debt (GasAdvance),
//                      for a wallet with no BNB and an empty gas account (it can't pay for its first top-up)
// The station is the keeper's address. A top-up's amount is encrypted on-chain; the keeper, as its recipient, may
// decrypt it (ERC-7984 allows the transferred amount to both sides). The logs never name a main account next to
// a drip's recipient: that pair is exactly what a sub-wallet hides.
import { ASSETS, createZama } from '@snap/utils';
import { confidentialAssetAbi, priceFeedAbi } from '@snap/utils/generated/abis';
import {
  formatEther,
  getAddress,
  isAddressEqual,
  parseEther,
  parseEventLogs,
  parseUnits,
  type Address,
  type HDAccount,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
} from 'viem';

import { account, contracts, markets, publicClient } from './config.ts';
import { RequestError } from './errors.ts';
import {
  checkAdvanceNeeded,
  dripCost,
  GAS_DOMAIN,
  GAS_TYPES,
  GasBook,
  parseAccountRequest,
  parseAdvanceRequest,
  parseDripRequest,
  parseTopUpRequest,
  readBookFile,
  reserveAllows,
  shortfall,
  verifyAccountRequest,
  verifyAdvanceRequest,
  verifyDripRequest,
  writeBookFile,
  type GasAccountView,
} from './gasBook.ts';
import { Gate, RollingBudget } from './guards.ts';
import { keeperBalance, log, MAX_TRANSFER_GAS, MIN_TIP, neverSent, queued, reason, RESERVE, Reverted, sendValue } from './tx.ts';

const enabled = process.env.GAS_STATION !== 'off';
const DB = process.env.GAS_DB || '/data/gas.json';
/** The station's fee on what it sends and pays, in basis points (sponsored batches take the same). */
export const FEE_BPS = Number(process.env.GAS_FEE_BPS || 200);
/** Smallest top-up the apps offer, in micro-USD (cUSDC units). A smaller one that arrives is still credited. */
const MIN_TOP_UP = parseUnits(process.env.GAS_MIN_TOPUP_USDC || '1', 6);
/** Most tBNB one drip sends. */
const MAX_DRIP_WEI = parseEther(process.env.GAS_MAX_DRIP_BNB || '0.01');
/** Most tBNB one advance sends (enough for a top-up and a relay deposit from the main account). */
const ADVANCE_MAX_WEI = process.env.GAS_ADVANCE_MAX_WEI ? BigInt(process.env.GAS_ADVANCE_MAX_WEI) : parseEther('0.003');
/** The BNB price must be at most this old (the prices job posts every minute). */
const PRICE_MAX_AGE_S = Number(process.env.GAS_PRICE_MAX_AGE_S || 900);
/** Most drips waiting in the gas lane: past that, new ones are turned away rather than queued. */
const MAX_QUEUED = 5;
/** Tag of the station's transactions in the queue. */
export const GAS_TAG = 'gas';

const USDC = getAddress(ASSETS.USDC.confidential);
const BNB_MARKET = BigInt(markets.find((m) => m.symbol === 'BNB')?.id ?? 2);
const HOUR = 3_600_000;

/** The book, or why it couldn't be read (then the station answers 503 and never overwrites the file). */
let book: GasBook | undefined;
let broken: string | undefined;
let saveFailed = false;
if (enabled) {
  try {
    book = new GasBook({
      limits: {
        perMainPerHour: Number(process.env.GAS_DRIPS_PER_MAIN_PER_HOUR || 30),
        perHour: Number(process.env.GAS_DRIPS_PER_HOUR || 300),
        weiPerDay: parseEther(process.env.GAS_MAX_BNB_PER_DAY || '0.5'),
        advancesPerHour: Number(process.env.GAS_ADVANCE_PER_HOUR || 30),
        advanceWeiPerDay: parseEther(process.env.GAS_ADVANCE_MAX_BNB_PER_DAY || '0.15'),
      },
      data: readBookFile(DB),
      save: (json) => {
        try {
          writeBookFile(DB, json);
          if (saveFailed) log('gas station: book saved again');
          saveFailed = false;
        } catch (error) {
          // Kept in memory; written again with the next change. Logged once per outage.
          if (!saveFailed) log(`gas station: could not save the book: ${reason(error)}`);
          saveFailed = true;
        }
      },
    });
  } catch (error) {
    broken = reason(error);
    log(`gas station off: the book at ${DB} could not be read (${broken}); it is left as it is`);
  }
}

/** The gas book, or a 503 when the station is off or its book couldn't be read (sponsor.ts charges it too). */
export function open(): GasBook {
  if (!enabled) throw new RequestError('The gas station is off', 503);
  if (!book) throw new RequestError('The gas station is unavailable', 503);
  return book;
}

// ---------------------------------------------------------------- price

let price: { value: bigint; at: number } | undefined;
let priceRead: Promise<bigint> | undefined;

/** The oracle's BNB price (8 decimals), read at most every 30 s; refused (503) when the feed is stale. */
export function bnbUsd8(): Promise<bigint> {
  if (price && Date.now() - price.at < 30_000) return Promise.resolve(price.value);
  priceRead ??= (async () => {
    try {
      const [, round] = await publicClient.readContract({ address: contracts.priceFeed, abi: priceFeedAbi, functionName: 'latest', args: [BNB_MARKET] });
      if (round.price <= 0n || BigInt(Math.floor(Date.now() / 1000)) - BigInt(round.timestamp) > BigInt(PRICE_MAX_AGE_S)) {
        throw new RequestError('The BNB price is stale; the gas station waits for a fresh one', 503);
      }
      price = { value: BigInt(round.price), at: Date.now() };
      return price.value;
    } finally {
      priceRead = undefined;
    }
  })();
  return priceRead;
}

// ---------------------------------------------------------------- info and account

export async function gasInfo() {
  const p = await bnbUsd8().catch(() => undefined);
  return {
    enabled: enabled && !!book,
    station: account.address,
    token: USDC,
    asset: 'USDC',
    feeBps: FEE_BPS,
    minTopUp: MIN_TOP_UP.toString(),
    maxDripWei: MAX_DRIP_WEI.toString(),
    maxAdvanceWei: ADVANCE_MAX_WEI.toString(),
    bnbUsd: p === undefined ? null : Number(p) / 1e8,
    /** For the apps: the EIP-712 domain and types they sign. */
    eip712: { domain: GAS_DOMAIN, types: GAS_TYPES },
  };
}

export async function gasAccount(body: unknown): Promise<GasAccountView> {
  const b = open();
  const main = await verifyAccountRequest(parseAccountRequest(body), Date.now());
  return b.view(main);
}

// ---------------------------------------------------------------- top-ups

let zama: ReturnType<typeof createZama> | undefined;
/** Top-ups being checked at once (each costs RPC reads and a decryption), and checks per hour. */
const checkingTopUps = new Gate(3);
const topUpChecks = new RollingBudget(HOUR, Number(process.env.GAS_TOPUP_CHECKS_PER_HOUR || 300));

/** Decrypts handles the keeper may read (it was the recipient). Zama's ACL may lag a block or two: retried. */
async function decryptAsKeeper(handles: Hex[]): Promise<bigint[]> {
  zama ??= createZama(publicClient as PublicClient, () => [USDC]);
  let last: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await zama.decrypt(account as unknown as HDAccount, USDC, handles);
    } catch (error) {
      last = error;
      await new Promise((r) => setTimeout(r, 3_000));
    }
  }
  throw last;
}

async function receiptOf(hash: Hex): Promise<TransactionReceipt> {
  try {
    return await publicClient.getTransactionReceipt({ hash });
  } catch {
    // Short: a made-up hash must not hold one of the few checking slots for long (the apps ask again later).
    try {
      return await publicClient.waitForTransactionReceipt({ hash, timeout: 6_000 });
    } catch {
      throw new RequestError('That transaction is not mined yet; try again in a minute', 409);
    }
  }
}

/**
 * POST /gas/topup: credits a confidential cUSDC transfer from `main` to the station, once per transaction. The
 * amount is private, so the reply names it (and the balance) only with a GasAccount signature by main.
 */
export async function gasTopUp(body: unknown): Promise<{ credited: boolean; amount?: string; balance?: string; debt?: string; repaid?: string }> {
  const b = open();
  const req = parseTopUpRequest(body);
  const authed = req.auth ? (await verifyAccountRequest(req.auth, Date.now()), true) : false;
  const answer = (credited: boolean, amount: bigint, repaid = 0n) =>
    authed
      ? { credited, amount: amount.toString(), balance: b.balance(req.main).toString(), debt: b.debt(req.main).toString(), ...(repaid > 0n ? { repaid: repaid.toString() } : {}) }
      : { credited };

  const before = b.creditOf(req.hash);
  if (before) {
    if (!isAddressEqual(before.main, req.main)) throw new RequestError('That transaction was credited to another account', 409);
    return answer(false, before.amount);
  }
  if (topUpChecks.room() < 1) throw new RequestError('The gas station is busy, try again in a minute', 429);
  const leave = checkingTopUps.enter();
  const release = (() => {
    try {
      return b.beginTopUp(req.hash);
    } catch (error) {
      leave();
      throw error;
    }
  })();
  try {
    const receipt = await receiptOf(req.hash);
    if (receipt.status !== 'success') throw new RequestError('That transaction failed on-chain');
    // Only a transfer main itself sent, straight to the cUSDC contract, is a top-up. Contracts also pay the keeper
    // in cUSDC (a sweep's fee comes from the one-time address, which is a key of the same wallet): those were paid
    // for a service, and must not come back as gas credit.
    const direct = isAddressEqual(receipt.from, req.main) && !!receipt.to && isAddressEqual(receipt.to, USDC);
    const transfers = direct
      ? parseEventLogs({ abi: confidentialAssetAbi, eventName: 'ConfidentialTransfer', logs: receipt.logs }).filter(
          (l) => isAddressEqual(l.address, USDC) && isAddressEqual(l.args.from, req.main) && isAddressEqual(l.args.to, account.address),
        )
      : [];
    if (transfers.length === 0) throw new RequestError('That transaction is not a cUSDC transfer from this account to the gas station');
    // The hourly budget counts decryptions (the costly part), not lookups of hashes that turn out to be nothing.
    topUpChecks.spend(1);
    const amounts = await decryptAsKeeper(transfers.map((l) => l.args.amount as Hex));
    // A confidential transfer larger than the sender's balance moves 0: that is credited as 0, once.
    const amount = amounts.reduce((s, a) => s + a, 0n);
    const { credited, repaid } = b.credit(req.main, req.hash, amount);
    if (credited) log(`gas station: top-up credited (${amount === 0n ? 'nothing arrived' : 'private amount'}${repaid > 0n ? ', paid an advance' : ''})`);
    return answer(credited, amount, repaid);
  } finally {
    release();
    leave();
  }
}

// ---------------------------------------------------------------- drips

/** Drips being checked at once (RPC reads before anything is sent). */
const checkingDrips = new Gate(4);
/**
 * tBNB that admitted drips may still take from the keeper (value and most gas), not yet seen in a fresh balance read:
 * drips checked together all read the same cached balance, so each counts the others' before the reserve check.
 */
let committed = 0n;

/** The most the keeper may pay per gas unit for a drip: twice the quote (tx.ts), bumped 1.5x if it stalls. */
export const maxGasPrice = (quoted: bigint) => {
  const offered = quoted * 2n > MIN_TIP ? quoted * 2n : MIN_TIP;
  return (offered * 3n) / 2n;
};

export interface DripResult {
  /** null when `to` already held wantWei: nothing was sent and nothing charged. */
  hash: Hex | null;
  sentWei: string;
  /** micro-USD debited. */
  cost: string;
  /** micro-USD left. */
  balance: string;
}

/** POST /gas/drip */
export async function gasDrip(body: unknown): Promise<DripResult> {
  const b = open();
  const req = parseDripRequest(body, account.address, MAX_DRIP_WEI, Date.now());
  await verifyDripRequest(req);
  if (queued('gas') >= MAX_QUEUED) throw new RequestError('The gas station is busy, try again in a minute', 429);
  const ticket = b.admitDrip(req.main, req.nonce, req.deadline);
  let sent = false;
  try {
    const leave = checkingDrips.enter();
    let target: bigint, quoted: bigint, bnb: bigint, keeper: bigint;
    try {
      [target, quoted, bnb, keeper] = await Promise.all([
        publicClient.getBalance({ address: req.to }),
        publicClient.getGasPrice(),
        bnbUsd8(),
        keeperBalance(),
      ]);
    } finally {
      leave();
    }
    const need = shortfall(req.wantWei, target);
    if (need === 0n) {
      b.cancel(ticket, false);
      return { hash: null, sentWei: '0', cost: '0', balance: b.balance(req.main).toString() };
    }
    const maxGasWei = MAX_TRANSFER_GAS * maxGasPrice(quoted);
    b.hold(ticket, dripCost(need, maxGasWei, bnb, FEE_BPS));
    b.checkBudget(need, ticket);
    if (!reserveAllows(keeper - committed, RESERVE, need, maxGasWei)) {
      throw new RequestError(`The gas station is low on test BNB (it keeps ${formatEther(RESERVE)} tBNB for price updates); try again later`, 503);
    }
    let receipt: TransactionReceipt;
    const commit = need + maxGasWei;
    committed += commit;
    try {
      sent = true;
      receipt = await sendValue(req.to, need, 'gas', GAS_TAG);
    } catch (error) {
      if (neverSent(error)) sent = false;
      if (error instanceof RequestError) throw error;
      // The short reason only, without the request: it would name the recipient next to nothing else, but keep it lean.
      log(`gas station: a drip failed (${error instanceof Reverted ? 'reverted' : neverSent(error) ? 'refused before sending' : 'not mined in time'})`);
      if (error instanceof Reverted) {
        // Mined but reverted (a recipient whose code refused the BNB after the estimate passed): nothing arrived, but
        // the keeper paid the gas. That gas is charged, or anyone could make the station burn gas for free.
        const r = await publicClient.getTransactionReceipt({ hash: error.hash }).catch(() => undefined);
        const gasWei = r ? r.gasUsed * r.effectiveGasPrice : maxGasWei;
        b.settle(ticket, { cost: dripCost(0n, gasWei, bnb, FEE_BPS), sentWei: 0n, to: req.to, hash: error.hash });
        throw new RequestError('That address refused the BNB (its code reverted); the gas it used was charged to your gas account', 400);
      }
      throw new RequestError(
        neverSent(error) ? 'The gas station could not send to that address' : 'The network fee top-up did not confirm in time; try again',
        neverSent(error) ? 400 : 504,
      );
    } finally {
      committed -= commit;
    }
    const gasWei = receipt.gasUsed * receipt.effectiveGasPrice;
    const cost = b.settle(ticket, { cost: dripCost(need, gasWei, bnb, FEE_BPS), sentWei: need, to: req.to, hash: receipt.transactionHash });
    log(`gas station: drip of ${formatEther(need)} tBNB sent`);
    return { hash: receipt.transactionHash, sentWei: need.toString(), cost: cost.toString(), balance: b.balance(req.main).toString() };
  } catch (error) {
    // Nothing sent: the hourly slot comes back. Sent but unconfirmed: not charged. The signature is spent either way.
    b.cancel(ticket, sent);
    throw error;
  }
}


// ---------------------------------------------------------------- advances

export interface AdvanceResult {
  hash: Hex;
  /** wei sent to main. */
  amount: string;
  /** micro-USD this advance cost (the BNB and its gas at the oracle price, plus the fee). */
  cost: string;
  /** micro-USD main's gas account now owes: paid first from its next top-up. */
  debt: string;
}

/** A 503 of the station (off, low on tBNB, stale price, the day's share sent) as the advance's `{code: 'off'}`. */
const asOff = (error: unknown) =>
  error instanceof RequestError && error.status === 503 && !error.details?.code ? new RequestError(error.message, 503, { ...error.details, code: 'off' }) : error;

/**
 * POST /gas/advance: the way in for a wallet with no BNB anywhere. Sends main `wantWei` tBNB (at most
 * GAS_ADVANCE_MAX_WEI) when main holds less than that and its gas account can't pay a drip of it, and books the cost
 * as debt that the next credited top-up pays first. 402 {code: 'not-eligible', reason}, 409 {code: 'advance-outstanding'},
 * 429 {code: 'rate-limited', retryAt}, 503 {code: 'off'}. The same reserve, budget and loss rules as drips.
 */
export async function gasAdvance(body: unknown): Promise<AdvanceResult> {
  try {
    return await advance(body);
  } catch (error) {
    throw asOff(error);
  }
}

async function advance(body: unknown): Promise<AdvanceResult> {
  const b = open();
  const req = parseAdvanceRequest(body, account.address, ADVANCE_MAX_WEI, Date.now());
  await verifyAdvanceRequest(req);
  if (queued('gas') >= MAX_QUEUED) throw new RequestError('The gas station is busy, try again in a minute', 429, { code: 'rate-limited', retryAt: Date.now() + 60_000 });
  const ticket = b.admitAdvance(req.main, req.nonce, req.deadline);
  let sent = false;
  try {
    const leave = checkingDrips.enter();
    let mainWei: bigint, quoted: bigint, bnb: bigint, keeper: bigint;
    try {
      [mainWei, quoted, bnb, keeper] = await Promise.all([
        publicClient.getBalance({ address: req.main }),
        publicClient.getGasPrice(),
        bnbUsd8(),
        keeperBalance(),
      ]);
    } finally {
      leave();
    }
    const maxGasWei = MAX_TRANSFER_GAS * maxGasPrice(quoted);
    checkAdvanceNeeded({ wantWei: req.wantWei, mainWei, available: b.available(req.main), dripCost: dripCost(req.wantWei, maxGasWei, bnb, FEE_BPS) });
    b.checkBudget(req.wantWei, ticket);
    if (!reserveAllows(keeper - committed, RESERVE, req.wantWei, maxGasWei)) {
      throw new RequestError(`The gas station is low on test BNB (it keeps ${formatEther(RESERVE)} tBNB for price updates); try again later`, 503);
    }
    let receipt: TransactionReceipt;
    const commit = req.wantWei + maxGasWei;
    committed += commit;
    try {
      sent = true;
      receipt = await sendValue(req.main, req.wantWei, 'gas', GAS_TAG);
    } catch (error) {
      if (neverSent(error)) sent = false;
      if (error instanceof RequestError) throw error;
      log(`gas station: an advance failed (${error instanceof Reverted ? 'reverted' : neverSent(error) ? 'refused before sending' : 'not mined in time'})`);
      if (error instanceof Reverted) {
        // A main account whose code refused the BNB: nothing arrived, but the keeper paid the gas, booked as debt.
        const r = await publicClient.getTransactionReceipt({ hash: error.hash }).catch(() => undefined);
        const gasWei = r ? r.gasUsed * r.effectiveGasPrice : maxGasWei;
        b.settleAdvance(ticket, { cost: dripCost(0n, gasWei, bnb, FEE_BPS), sentWei: 0n, hash: error.hash });
        throw new RequestError('Your main account refused the BNB (its code reverted); the gas it used was booked to your gas account', 400);
      }
      throw new RequestError(
        neverSent(error) ? 'The gas station could not send to that account' : 'The advance did not confirm in time; try again later',
        neverSent(error) ? 400 : 504,
      );
    } finally {
      committed -= commit;
    }
    const gasWei = receipt.gasUsed * receipt.effectiveGasPrice;
    const cost = dripCost(req.wantWei, gasWei, bnb, FEE_BPS);
    const debt = b.settleAdvance(ticket, { cost, sentWei: req.wantWei, hash: receipt.transactionHash });
    log(`gas station: advance of ${formatEther(req.wantWei)} tBNB sent`);
    return { hash: receipt.transactionHash, amount: req.wantWei.toString(), cost: cost.toString(), debt: debt.toString() };
  } catch (error) {
    // Nothing sent: the day's slot comes back. Sent but unconfirmed: not booked, the slot kept. The nonce is spent.
    b.cancel(ticket, sent);
    throw error;
  }
}
