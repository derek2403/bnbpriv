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
import type { FeePlan } from "@snap/utils/mock";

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
  if (!autoGasEnabled()) return "Paid by your main account, in BNB";
  return "Paid by your main account in BNB, or by your gas account if that runs low (topped up from your private USDC when it is short)";
}
