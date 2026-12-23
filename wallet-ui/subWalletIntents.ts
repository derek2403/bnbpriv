// What moving money between the main account and an account (a sub-wallet in the core) does, for the confirmation
// sheet (clear signing). Used by the Accounts page (AccountsPage.tsx): several tokens under one sheet, fundManyIntent
// and returnManyIntent.
//
// Facts behind the words (utils/src/live/relay.ts, contracts SnapRelay): funding deposits an encrypted amount from
// the main account into the relay, locked to the sub-wallet; once the batch is full, holds enough people and a
// random wait has passed, the sub-wallet's withdrawal pays it out as the public token, less the relay fee. Returning
// shields the sub-wallet's public tokens and deposits them into the relay locked to the main account, all in ONE
// sponsored transaction (utils/src/live/sponsor.ts), and the main account later withdraws them, still encrypted. The
// sheet's fee row (SignRequest.networkFee) says who pays that transaction's fee. Every token has its own relay (utils
// chain.ts RELAY_LIST); USDC is the default.
//
// On testnet few people use the relay: the SNAP! server fills a quiet batch with cover deposits (backend
// jobs/cover.ts) and the app continues with a small crowd, so a transfer takes minutes, not forever. The cover
// deposits come from SNAP!'s own address, so they hide little: the sheet says so.
import { ASSETS, formatAmount, fundManySteps, returnManySteps, type AssetSymbol, type FundQuote, type SignIntent } from "@snap/utils/mock";

import { ON_TESTNET } from "./SmallCrowd";
import { coreMode } from "./snap";
import { mainFeePayer } from "./gas";

/**
 * How long a relay transfer usually takes from the moment the sheet is confirmed, as the user waits for it: on testnet
 * the backend's cover fills the batch at once, then a random 5 to 20 s (snap.ts relayDelayMs), then the withdrawal.
 * Into an account about 2.5 min (measured 152 s and 170 s); back to the private balance longer, since the main account
 * then withdraws for itself after the account's sponsored deposit (measured 220 s and 267 s). The backend's own
 * fund-to-done time (90 to 100 s) leaves out the deposit's confirmations and the polling. The demo's simulated relay
 * takes about 10 seconds.
 */
export const relayEta = (direction: "to-sub-wallet" | "to-main") =>
  coreMode() === "demo" ? "about 10 seconds" : direction === "to-main" ? "about 3 to 5 minutes" : "about 2 to 3 minutes";

/** "Account name · 0x…": the full address, so it can be checked against the app. */
const who = (w: { label: string; address: string }) => `${w.label} · ${w.address}`;

/** An amount of `asset` as the sheet and the fund card show it: 2 decimals for USDC, up to 6 for the others. */
export function relayAmount(amount: bigint, asset: AssetSymbol): string {
  return formatAmount(amount, ASSETS[asset]?.decimals ?? 6, asset === "USDC" ? 2 : 6);
}

/** When the money arrives, in plain words. */
const arrives = (direction: "to-sub-wallet" | "to-main") =>
  ON_TESTNET
    ? `Usually in ${relayEta(direction)}. Few people use the relay on testnet: SNAP!'s cover deposits fill the batch and you continue right away. Keep SNAP! open until it arrives.`
    : "Once the relay batch fills, after a random wait. Longer when few people use the relay.";

/** What the sheet admits about the crowd on testnet, where the rest of the batch is mostly SNAP!'s own cover. */
const SMALL_CROWD = "Likely, that it's yours: on testnet few others use the relay, so the rest of the batch is mostly SNAP!'s cover deposits";

// ------------------------------------------------------------------ several tokens under one sheet (Accounts page)

/** "50 USDC", "50 USDC and 0.1 BNB", "50 USDC, 0.1 BNB and 2 NVDA". */
export function itemList(items: { asset: AssetSymbol; amount: string }[]): string {
  const parts = items.map((x) => `${x.amount} ${x.asset}`);
  if (parts.length <= 1) return parts[0] ?? "";
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/** What one row of a funding sheet says arrives. */
function fundRow(x: { asset: AssetSymbol; amount: string; quote: FundQuote }): string {
  const fee = x.quote.fee > 0n ? `${relayAmount(x.quote.fee, x.asset)} ${x.asset}` : "none";
  return `${x.amount} ${x.asset} · relay fee ${fee} · ${relayAmount(x.quote.receive, x.asset)} ${x.asset} arrives`;
}

/**
 * Adding several tokens to an account from the private balance, one relay deposit each, under ONE sheet: pass the same
 * object to snap.subWallets.fundMany (its steps cover every deposit). `amount` as shown, e.g. "50".
 */
export function fundManyIntent(
  account: { label: string; address: string },
  items: { asset: AssetSymbol; amount: string; quote: FundQuote }[],
): SignIntent {
  const label = account.label;
  const n = items.length;
  return {
    title: `Add ${itemList(items)} to ${label}`,
    rows: [
      { label: "To", value: who(account) },
      ...items.map((x) => ({ label: x.asset, value: fundRow(x) })),
      { label: "From", value: "Your private balance" },
      { label: "Arrives", value: arrives("to-sub-wallet") },
    ],
    private: [
      `The amounts, at your main address: ${n === 1 ? "the deposit is" : "each deposit is"} encrypted`,
      ...(ON_TESTNET ? [] : [`That this money came from you: the relay pays ${label} out of a batch of other people's deposits`]),
    ],
    public: [
      `That your main address put money into ${n === 1 ? "the relay" : `${n} relays`}, and when`,
      `What ${label} receives of each token, at its address`,
      ...(ON_TESTNET ? [`${SMALL_CROWD}. Someone watching the chain could link ${label} to you`] : []),
      `Everything ${label} does with it afterwards`,
    ],
    feePayer: mainFeePayer(),
    steps: fundManySteps(items),
  };
}

/**
 * Moving several tokens from an account back to the private balance, under ONE sheet and in one transaction: pass the
 * same object to snap.subWallets.returnMany. `amount` as shown: for a Max, what the core will really move (its
 * quoteReturn), with `note` saying what stays behind for the fee. The sheet's fee row comes from the core (networkFee);
 * the main account's later withdrawal fee is in its "Then, on its own" list.
 */
export function returnManyIntent(account: { label: string; address: string }, items: { asset: AssetSymbol; amount: string; note?: string }[]): SignIntent {
  const label = account.label;
  return {
    title: `Move ${itemList(items)} from ${label} to your private balance`,
    rows: [
      { label: "From", value: who(account) },
      ...items.map((x) => ({ label: x.asset, value: `${x.amount} ${x.asset} · no relay fee${x.note ? ` ${x.note}` : ""}` })),
      { label: "To", value: "Your private balance" },
      { label: "Arrives", value: arrives("to-main") },
    ],
    private: [
      ON_TESTNET
        ? "How much comes back to your private balance: your main account takes it out of the relay encrypted"
        : "That the money went to you: your main account takes it out of the relay encrypted, from a batch of other people's deposits",
    ],
    public: [
      `The amounts: they are ${label}'s public tokens`,
      `That ${label} put them into the relay, and when`,
      "Later, that your main address took something out of the relay, and when",
      ...(ON_TESTNET ? [`${SMALL_CROWD}. Someone watching the chain could link the two`] : []),
    ],
    steps: returnManySteps(items),
  };
}
