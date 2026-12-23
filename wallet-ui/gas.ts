// The gas account (a prepaid "gas station", like Rabby's), as the screens use it.
//
// Gas account (snap.gas, utils/src/api.ts): the user tops it up once with private USDC (a confidential transfer to the
// SNAP! station). The backend keeps the account, keyed by the main address. With "Cover network fees automatically" on
// (this device's switch, passed to the core as SnapConfig.autoGas in snap.ts):
// - the main account (never EIP-7702): before each action's sheet the core plans its fee (utils gas.ts planMainGasFrom):
//   its own BNB; a drip (the station sends BNB first, paid from the gas account); or, when the gas account is short, a
//   top-up from the private USDC balance first, in the same sheet, with an advance of BNB for that top-up when the main
//   account holds none (repaid from the top-up). When nothing can pay, the action fails before any sheet with
//   "Nothing can pay the network fee: add private USDC or BNB" (NoMainGasError, isNoMainGas below);
// - an account (sub-wallet): every transaction is one sponsored EIP-7702 batch (utils/src/live/sponsor.ts) that SNAP!'s
//   sponsor sends. The account pays it back in its own USDC or WBNB when it holds some (nothing links it to you), else
//   it sends the batch itself with its own BNB (still unlinked); only when it holds none of them does the gas account
//   pay (then the SNAP! server learns the account is yours). snap.sponsor.plan(index) says which, for its card
//   (accountStore.ts useFeePlan).
//
import { ASSETS, parseAmount, type FeePlan, type GasInfo } from "@snap/utils/mock";

// Apps never top an account up with tokens: that happens on the Accounts page only (apps/protocols/shared.tsx NeedFunds).

// ------------------------------------------------------------------ automatic gas (a device setting)

const AUTO_KEY = "snap-auto-gas";
/** "Cover network fees automatically": on unless turned off on this device (snap.ts passes it to the core). */
export function autoGasEnabled(): boolean {
  try {
    return localStorage.getItem(AUTO_KEY) !== "off";
  } catch {
    return true;
  }
}
/** Saves the switch. The core reads it before each transaction (SnapConfig.autoGas in snap.ts), so it applies at once. */
export function setAutoGas(on: boolean) {
  try {
    localStorage.setItem(AUTO_KEY, on ? "on" : "off");
  } catch {}
}

/** The core refused a main-account action before its sheet because nothing can pay its network fee (nothing was signed). */
export const isNoMainGas = (e: unknown): e is Error => e instanceof Error && e.name === "NoMainGasError";
/** The network fee couldn't be paid after the sheet (a top-up, advance or drip failed); the message says what was sent. */
export const isMainGasFailure = (e: unknown): e is Error => e instanceof Error && e.name === "MainGasError";

/** How each account pays its network fees, as the core last said (snap.sponsor.plan; accountStore.ts loads it). */
const plans = new Map<number, FeePlan>();
/** accountStore.ts: a plan just read for account `index`. */
export function notePlan(index: number, plan: FeePlan) {
  plans.set(index, plan);
}
/** Another wallet was opened: the plans read for the last one go. */
export const clearPlans = () => plans.clear();
/** The plan last read for account `index` (undefined: not read yet). */
export const planOf = (index: number): FeePlan | undefined => plans.get(index);

/**
 * Whether this account's network fees are covered without the screens warning about BNB: the core can pay them some
 * way (snap.sponsor.plan: its USDC or WBNB through SNAP!'s sponsor, the gas account, or its own BNB), or the gas
 * station switch is on (the main account, and an account whose plan isn't known yet). With it true, the screens never
 * warn "Low on BNB" nor keep BNB back for fees. A plan already read that says no one can pay counts as not covered
 * (it took the switch, the station and the gas account's balance into account already).
 */
export function gasCoveredFor(account?: { index: number; gas?: bigint }): boolean {
  const plan = account && account.index >= 0 ? plans.get(account.index) : undefined;
  if (plan) return plan.payer !== "none";
  return autoGasEnabled();
}

/**
 * BNB a Max of BNB keeps back for fees in an app (`reserve`: the app's usual amount). An account keeps none only when
 * its fees are paid some other way (its USDC or WBNB through SNAP!'s sponsor, or the gas account): when its own BNB is
 * the payer (or the plan isn't known yet), a full Max would leave nothing for the fee (live/sponsor.ts feeReserve). The
 * main account keeps none with "Cover network fees automatically" on.
 */
export function bnbReserveFor(index: number, reserve: bigint): bigint {
  if (index < 0) return autoGasEnabled() ? 0n : reserve;
  const payer = plans.get(index)?.payer;
  return payer === "account" || payer === "gas-account" ? 0n : reserve;
}

// ------------------------------------------------------------------ BNB at the main address
//
// Two different things pay network fees, and the screens keep them apart:
// - BNB at your address: public tBNB in the main account (the test-token faucet sends 0.01). The main account pays its
//   own fees with it, like any wallet, at the network's gas price (about 0.2 gwei on testnet).
// - Gas account credit: prepaid USDC at the SNAP! gas station. It tops the main account up with BNB when it runs low,
//   and pays an account's sponsored transactions when the account holds no USDC, WBNB or BNB to pay with.

/**
 * Below this much BNB the main account counts as running low: 1.5× an encrypted call's fee at ~0.2 gwei (what BNB
 * testnet takes; the core offers the network's own price, utils live/gasPrice.ts offerGasPrice), rounded up.
 */
export const LOW_GAS_WEI = 500_000_000_000_000n; // 0.0005 BNB

let mainGas: { wei: bigint; at: number } | undefined;
/** The main account's public BNB as Home or Profile last read it (GasCard.tsx), for wording who pays a fee. */
export function noteMainGas(wei: bigint) {
  mainGas = { wei, at: Date.now() };
}
export const mainGasWei = () => mainGas?.wei;

/**
 * Who pays a transaction's fee from the main account, in the confirmation sheet's words. When the gas station does
 * pay for a transaction, the core marks its sheet (SignRequest.gasAccount) and ConfirmSheet says so instead, with the
 * amount: this line never guesses that it will.
 */
export function mainFeePayer(): string {
  // This line shows only when the core planned the fee as the main account's own BNB, or didn't plan it (requests,
  // perps, markets, access grants): after the sheet the core can then only have the station send BNB first, never top
  // the gas account up from private USDC (a planned top-up gets its own line, ConfirmSheet.tsx).
  if (!autoGasEnabled()) return "Paid by your main account, in BNB";
  return "Paid by your main account, in BNB (your gas account sends BNB first if it runs short)";
}

/**
 * Public BNB the main address keeps back for fees when a screen offers "use it all" (Shield's Max). With "Cover network
 * fees automatically" on, none: the core plans the fee before the sheet (a drip from the gas account, or a top-up
 * first). Off, 0.01 tBNB (what the test-token faucet sends). In the BNB asset's units (ASSETS.BNB.decimals).
 */
export function mainBnbReserve(): bigint {
  return autoGasEnabled() ? 0n : parseAmount("0.01", ASSETS.BNB.decimals);
}

// ------------------------------------------------------------------ the gas station's public info

let info: { value: GasInfo; at: number } | undefined;
let infoFlight: Promise<GasInfo | null> | undefined;
const INFO_FRESH_MS = 5 * 60_000;
/** GasCard.tsx: the station's info it just read (GET /gas/info), for the other screens. */
export function noteGasInfo(i: GasInfo) {
  info = { value: i, at: Date.now() };
}
/** The station's info as last read (undefined: not read yet). */
export const gasInfoNow = (): GasInfo | undefined => info?.value;
/** The station's info, read at most every 5 minutes (public: it names no one). Null when it can't be read. */
export function loadGasInfo(): Promise<GasInfo | null> {
  if (info && Date.now() - info.at < INFO_FRESH_MS) return Promise.resolve(info.value);
  // snap.ts imports this module: loaded when first needed, not at start-up.
  infoFlight ??= import("./snap")
    .then((m) => m.getSnap())
    .then((s) => s.gas.info())
    .then(
      (i) => (noteGasInfo(i), i),
      () => info?.value ?? null,
    )
    .finally(() => {
      infoFlight = undefined;
    });
  return infoFlight;
}
/** Whether the station is on, as last read (undefined: not read yet). Off, "Top up gas account" can't help. */
export const gasStationOn = (): boolean | undefined => info?.value.enabled;
/** Whether `address` is the gas station (where gas-account top-ups go): such a transfer is a top-up, not a send. */
export const isGasStation = (address: string | undefined): boolean =>
  !!address && !!info && info.value.station.toLowerCase() === address.toLowerCase();

let credit: bigint | undefined;
/** GasCard.tsx: the gas account's balance it just read (micro-USD). */
export function noteGasCredit(balance: bigint) {
  credit = balance;
}

/**
 * Private USDC a Max of private USDC (Send, Unshield) leaves behind, in USDC units: with the switch on, a main account
 * short on BNB and an empty gas account, the core pays the fee by topping the gas account up from the private USDC
 * the action doesn't spend (utils gas.ts planMainGasFrom: at least GasInfo.minTopUp), so spending all of it would leave
 * nothing that can pay. 0 otherwise, or while any of it is unknown.
 */
export function usdcMaxKeep(): bigint {
  if (!autoGasEnabled() || gasStationOn() === false) return 0n;
  const wei = mainGasWei();
  if (wei === undefined || wei >= LOW_GAS_WEI || credit === undefined || credit > 0n) return 0n;
  return info?.value.minTopUp ?? 1_000_000n;
}

/** A core error, by its words, that is about paying a network fee (NoMainGas, MainGas, NoFeePayer and the like). */
export const isGasText = (text: string) => /network fee|gas account|Cover network fees automatically/i.test(text);
