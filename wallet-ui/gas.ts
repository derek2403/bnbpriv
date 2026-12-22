// The gas account (a prepaid "gas station", like Rabby's) and on-demand funding, as the screens use them.
//
// Gas account (snap.gas, utils/src/api.ts): the user tops it up once with private USDC (a confidential transfer to the
// SNAP! station), and the station then pays network fees in tBNB for any of the user's accounts: the main account,
// any sub-wallet, any one-time address. The backend keeps the account, keyed by the main address. With "Cover network
// fees automatically" on (this device's switch, passed to the core as SnapConfig.autoGas in snap.ts), the core asks the
// station for BNB before a transaction whose account holds too little.
//
// On-demand funding: when a platform action needs more USDC than its sub-wallet holds, the screen tops the sub-wallet
// up through the relay (privately) and runs the action once the money arrives (apps/protocols/shared.tsx, useTopUp).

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

// ------------------------------------------------------------------ BNB at the main address
//
// Two different things pay network fees, and the screens keep them apart:
// - BNB at your address: public tBNB in the main account (the test-token faucet sends 0.01). The main account pays its
//   own fees with it, like any wallet.
// - Gas account credit: prepaid USDC at the SNAP! gas station. When an account (the main one, a sub-wallet, a one-time
//   address) holds too little BNB for a fee, the station sends it what the fee needs and charges the credit.

/** Below this much BNB the core asks the gas account first (1.5x its estimate for an encrypted call at ~1 gwei). */
export const LOW_GAS_WEI = 3_000_000_000_000_000n; // 0.003 BNB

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
  return "Paid by your main account in BNB, or by your gas account if that runs low";
}

// ------------------------------------------------------------------ on-demand funding

/**
 * On-demand funding is the core's: snap.protocols.planFunding sizes the top-up (the shortfall, a small buffer and the
 * relay's fee, rounded) and snap.subWallets.fundAndWait moves it through the relay and resolves once the money is
 * there (the relay's batch, crowd and random wait included: minutes live). The page must stay open meanwhile: the
 * relay only moves while it is asked.
 */
