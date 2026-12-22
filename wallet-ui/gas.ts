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

// ------------------------------------------------------------------ on-demand funding

/**
 * On-demand funding is the core's: snap.protocols.planFunding sizes the top-up (the shortfall, a small buffer and the
 * relay's fee, rounded) and snap.subWallets.fundAndWait moves it through the relay and resolves once the money is
 * there (the relay's batch, crowd and random wait included: minutes live). The page must stay open meanwhile: the
 * relay only moves while it is asked.
 */
