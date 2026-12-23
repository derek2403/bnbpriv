"use client";
// The ways out when a network fee can't be paid, as buttons under the error. Two cases:
// - the main account (NoMainGasError, thrown before any sheet: nothing was signed): get test tokens (tBNB and private
//   USDC from the faucet), top up the gas account, or turn on "Cover network fees automatically" when it is off (with
//   it off the core never uses the gas station for the main account, utils gas.ts planMainGasFrom);
// - an account (NoFeePayerError): add USDC to it, and the gas account only when it can help: it pays an account's
//   batch only with the switch and the station on (utils live/sponsor.ts choosePayer). When SNAP! can't send for the
//   account right now, no button helps: the core's own words say to try again in a minute.
import { Fuel, WalletCards } from "lucide-react";

import { openGasAccount, openTestTokens } from "./accountsNav";
import { autoGasEnabled, gasStationOn, isMainGasFailure, isNoMainGas } from "./gas";
import { coreMode } from "./snap";

/** What a caught error asks of the screen: the main account's way-out buttons, or nothing special. */
export const mainGasHelp = (e: unknown): boolean => isNoMainGas(e) || isMainGasFailure(e);

/** Buttons for a main-account fee nothing could pay. `className`: the screen's button style. */
export function MainGasActions({ className = "asSmallButton" }: { className?: string }) {
  const auto = autoGasEnabled();
  return (
    <span className="gasActions" style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 8 }}>
      {coreMode() === "live" && (
        <button type="button" className={className} onClick={openTestTokens}>
          Get test tokens
        </button>
      )}
      {auto ? (
        gasStationOn() !== false && (
          <button type="button" className={className} onClick={openGasAccount}>
            Top up gas account
          </button>
        )
      ) : (
        <button type="button" className={className} onClick={openGasAccount}>
          Turn on Cover network fees automatically
        </button>
      )}
    </span>
  );
}

/** The core's NoFeePayerError when SNAP!'s sponsor can't be reached: waiting a minute is the only way out. */
export const sponsorUnreachable = (text: string) => /SNAP! can't send for it right now/.test(text);

/** How an account that can't pay a fee can be helped, in words: "Add USDC or BNB to it, or turn on …". */
export function accountFeeHelpText(name = "it"): string {
  if (!autoGasEnabled()) return `Add USDC or BNB to ${name}, or turn on Cover network fees automatically`;
  if (gasStationOn() === false) return `Add USDC or BNB to ${name}`;
  return `Add USDC or BNB to ${name}, or top up your gas account`;
}

/** Buttons for an account that can't pay its network fee. `addUsdc` opens its add-funds form with a USDC row. */
export function AccountFeeActions({
  text,
  addUsdc,
  className = "asSmallButton",
  icons = false,
  wrapClass = "acctNoticeButtons",
}: {
  /** The error's words: none when the sponsor can't be reached right now. */
  text?: string;
  addUsdc: () => void;
  className?: string;
  /** Protocol panels show an icon in each button. */
  icons?: boolean;
  wrapClass?: string;
}) {
  if (text && sponsorUnreachable(text)) return null;
  const auto = autoGasEnabled();
  return (
    <span className={wrapClass}>
      <button type="button" className={className} onClick={addUsdc}>
        {icons && <WalletCards size={14} aria-hidden />} Add USDC
      </button>
      {auto ? (
        gasStationOn() !== false && (
          <button type="button" className={className} onClick={openGasAccount}>
            {icons && <Fuel size={14} aria-hidden />} Top up gas account
          </button>
        )
      ) : (
        <button type="button" className={className} onClick={openGasAccount}>
          {icons && <Fuel size={14} aria-hidden />} Turn on Cover network fees automatically
        </button>
      )}
    </span>
  );
}
