// What moving money between the main account and an account (a sub-wallet in the core) does, for the confirmation
// sheet (clear signing). Used by the Accounts page (AccountsPage.tsx): several tokens under one sheet, fundManyIntent
// and returnManyIntent.
//
// Facts behind the words (utils/src/live/relay.ts, contracts SnapRelay): funding deposits an encrypted amount from
// the main account into the relay, locked to the sub-wallet; once the batch is full, holds enough people and a
// random wait has passed, the sub-wallet's withdrawal pays it out as the public token, less the relay fee, plus a
// little BNB for gas the first time (only when that first payout reaches the relay's minimum). Returning shields
// the sub-wallet's public tokens, deposits them into the relay locked to the main account, and the main account
// later withdraws them, still encrypted. Every token has its own relay (utils chain.ts RELAY_LIST); USDC is the
// default.
//
// On testnet few people use the relay: the SNAP! server fills a quiet batch with cover deposits (backend
// jobs/cover.ts) and the app continues with a small crowd, so a transfer takes minutes, not forever. The cover
// deposits come from SNAP!'s own address, so they hide little: the sheet says so.
import { ASSETS, formatAmount, fundManySteps, returnManySteps, type AssetSymbol, type FundQuote, type SignIntent } from "@snap/utils/mock";

import { ON_TESTNET } from "./SmallCrowd";
import { coreMode } from "./snap";
import { gasCoveredFor, mainFeePayer } from "./gas";

/**
 * How long a relay transfer usually takes, from the deposit to the money arriving: on testnet about 1 to 3 minutes
 * for cover to fill the batch (backend COVER_AFTER_MS, then the fill), a random 30 to 120 s, then the withdrawal and
 * release. The demo's simulated relay takes about 10 seconds.
 */
export const relayEta = () => (coreMode() === "demo" ? "about 10 seconds" : "4 to 8 minutes");

/** "Account name · 0x…": the full address, so it can be checked against the app. */
const who = (w: { label: string; address: string }) => `${w.label} · ${w.address}`;

/** An amount of `asset` as the sheet and the fund card show it: 2 decimals for USDC, up to 6 for the others. */
export function relayAmount(amount: bigint, asset: AssetSymbol): string {
  return formatAmount(amount, ASSETS[asset]?.decimals ?? 6, asset === "USDC" ? 2 : 6);
}

/** When the money arrives, in plain words. */
const arrives = () =>
  ON_TESTNET
    ? `Usually in ${relayEta()}. Few people use the relay on testnet: SNAP!'s cover deposits fill the batch and you continue right away. Keep SNAP! open until it arrives.`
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
  return `${x.amount} ${x.asset} · relay fee ${fee} · ${relayAmount(x.quote.receive, x.asset)} ${x.asset} arrives${x.quote.bringsGas ? ", plus a little BNB for gas" : ""}`;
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
      { label: "Arrives", value: arrives() },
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
 * Moving several tokens from an account back to the private balance, under ONE sheet: pass the same object to
 * snap.subWallets.returnMany. `amount` as shown.
 */
export function returnManyIntent(
  account: { label: string; address: string; index?: number; gas?: bigint },
  items: { asset: AssetSymbol; amount: string }[],
): SignIntent {
  const label = account.label;
  const covered = gasCoveredFor(account.index !== undefined ? { index: account.index, gas: account.gas ?? 0n } : undefined);
  return {
    title: `Move ${itemList(items)} from ${label} to your private balance`,
    rows: [
      { label: "From", value: who(account) },
      ...items.map((x) => ({ label: x.asset, value: `${x.amount} ${x.asset} · no relay fee` })),
      { label: "To", value: "Your private balance" },
      { label: "Arrives", value: arrives() },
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
    feePayer: covered
      ? `Your gas account pays ${label}'s network fees. Your main account pays a small fee for each withdrawal later.`
      : `Paid by ${label}, in BNB. Your main account pays a small fee for each withdrawal later.`,
    steps: returnManySteps(items),
  };
}
