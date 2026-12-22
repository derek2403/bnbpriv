// What moving money between the main account and a sub-wallet does, for the confirmation sheet (clear signing).
// Shared by the shielded apps (apps/ProtocolApp.tsx), on-demand top-ups (apps/protocols/shared.tsx) and a
// sub-wallet's settings (AccountSettings.tsx).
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
import { ASSETS, formatAmount, parseAmount, relayOf, type AssetSymbol, type SignIntent } from "@snap/utils/mock";

import { ON_TESTNET } from "./SmallCrowd";
import { coreMode } from "./snap";
import { mainFeePayer } from "./gas";

/**
 * How long a relay transfer usually takes, from the deposit to the money arriving: on testnet about 1 to 3 minutes
 * for cover to fill the batch (backend COVER_AFTER_MS, then the fill), a random 30 to 120 s, then the withdrawal and
 * release. The demo's simulated relay takes about a minute.
 */
export const relayEta = () => (coreMode() === "demo" ? "about a minute" : "4 to 8 minutes");

/** "Sub-wallet name · 0x…": the full address, so it can be checked against the app. */
const who = (w: { label: string; address: string }) => `${w.label} · ${w.address}`;

/** What a transfer of `amount` through `asset`'s relay costs and pays out, in the asset's units. */
export interface RelayQuote {
  /** The relay fee taken from the payout (0 in the demo, whose relay takes none). */
  fee: bigint;
  /** What arrives: the amount less the fee (0 if the fee is more). */
  receive: bigint;
  /** The least the relay accepts for this transfer: the fee plus, for a new sub-wallet, the minimum that brings it gas. */
  least: bigint;
  /** The payout also brings a little BNB for gas (a new sub-wallet's first payout, at least the minimum). */
  gas: boolean;
}

/**
 * The relay's terms for `amount` of `asset`, from the deployed relay list (utils/src/generated/relays-97.json, the
 * same numbers the core checks on-chain before sending). `newWallet`: the sub-wallet has never had its gas payout
 * (it holds no BNB), so its first payout must reach the relay's minimum.
 */
export function relayQuote(asset: AssetSymbol, amount: bigint, newWallet = false): RelayQuote {
  const r = relayOf(asset);
  const live = coreMode() === "live";
  const fee = live ? (r?.fee ?? 0n) : 0n;
  const minGas = live ? (r?.minDeposit ?? 0n) : 0n;
  const receive = amount > fee ? amount - fee : 0n;
  const needsGas = newWallet && minGas > 0n;
  return { fee, receive, least: fee + (needsGas ? minGas : 1n), gas: needsGas && receive >= minGas };
}

/** An amount of `asset` as the sheet and the fund card show it: 2 decimals for USDC, up to 6 for the others. */
export function relayAmount(amount: bigint, asset: AssetSymbol): string {
  return formatAmount(amount, ASSETS[asset]?.decimals ?? 6, asset === "USDC" ? 2 : 6);
}

/** "9 USDC, plus a little BNB for gas": what arrives at the sub-wallet. */
export function receiveText(q: RelayQuote, asset: AssetSymbol): string {
  return `${relayAmount(q.receive, asset)} ${asset}${q.gas ? ", plus a little BNB for gas" : ""}`;
}

/** The amount typed, or null when it isn't a number yet. */
function parsed(amount: string, asset: AssetSymbol): bigint | null {
  try {
    return parseAmount(amount, ASSETS[asset]?.decimals ?? 6);
  } catch {
    return null;
  }
}

/** When the money arrives, in plain words. */
const arrives = () =>
  ON_TESTNET
    ? `Usually in ${relayEta()}. Few people use the relay on testnet: SNAP!'s cover deposits fill the batch and you continue right away. Keep SNAP! open until it arrives.`
    : "Once the relay batch fills, after a random wait. Longer when few people use the relay.";

/** What the sheet admits about the crowd on testnet, where the rest of the batch is mostly SNAP!'s own cover. */
const SMALL_CROWD = "Likely, that it's yours: on testnet few others use the relay, so the rest of the batch is mostly SNAP!'s cover deposits";

/**
 * Funding sub-wallet `w` with `amount` of `asset` (as shown, e.g. "25.5") from the private balance, through its relay.
 * Pass `w.gas` (the sub-wallet's BNB, when known) so the sheet can say whether this payout brings it gas.
 */
export function fundIntent(w: { label: string; address: string; gas?: bigint }, amount: string, asset: AssetSymbol = "USDC"): SignIntent {
  const what = `${amount} ${asset}`;
  const token = ASSETS[asset] ?? ASSETS.USDC;
  const value = parsed(amount, asset);
  const q = value === null ? null : relayQuote(asset, value, w.gas === 0n);
  return {
    title: `Fund ${w.label} with ${what}`,
    rows: [
      { label: "To", value: who(w) },
      { label: "Amount", value: what },
      ...(q
        ? [
            { label: "Relay fee", value: q.fee > 0n ? `${relayAmount(q.fee, asset)} ${asset}, taken from the amount` : "None" },
            { label: "You'll receive", value: `${relayAmount(q.receive, asset)} ${asset} in ${w.label}${q.gas ? ", plus a little BNB for gas" : ""}` },
          ]
        : []),
      { label: "From", value: "Your private balance" },
      { label: "Arrives", value: arrives() },
    ],
    private: [
      ...(ON_TESTNET ? [] : ["That this money came from you: the relay pays the sub-wallet out of a batch of other people's deposits"]),
      "The amount, at your main address: the deposit is encrypted",
    ],
    public: [
      "That your main address put money into the relay, and when",
      "The amount the sub-wallet receives (yours less the relay fee), at the sub-wallet's address",
      ...(ON_TESTNET ? [`${SMALL_CROWD}. Someone watching the chain could link the sub-wallet to you`] : []),
      "Everything the sub-wallet does with it afterwards",
    ],
    feePayer: mainFeePayer(),
    steps: [
      // The first time only: lets the relay take the deposit from your private balance of the token.
      { label: "Allow the relay", functionName: "setOperator", contract: token.confidential, optional: true },
      { label: "Deposit into the relay", functionName: "deposit" },
    ],
  };
}

/** Returning all of sub-wallet `w`'s `asset` (`amount` as shown, null if unknown) to the private balance, through its relay. */
export function returnIntent(w: { label: string; address: string }, amount: string | null, asset: AssetSymbol = "USDC"): SignIntent {
  const what = amount ? `${amount} ${asset}` : `All its ${asset}`;
  const token = ASSETS[asset] ?? ASSETS.USDC;
  return {
    title: `Return ${amount ? what : asset} from ${w.label}`,
    rows: [
      { label: "From", value: who(w) },
      { label: "Amount", value: amount ? `${what}, all it holds` : what },
      // The main account takes a return out of the relay itself (SnapRelay.withdraw): no relay fee, the whole amount.
      { label: "Relay fee", value: "None" },
      { label: "You'll receive", value: `${amount ? what : `All its ${asset}`}, in your private balance` },
      { label: "Arrives", value: arrives() },
    ],
    private: [
      ON_TESTNET
        ? "How much comes back to your private balance: your main account takes it out of the relay encrypted"
        : "That the money went to you: your main account takes it out of the relay encrypted, from a batch of other people's deposits",
    ],
    public: [
      `The amount: it is the sub-wallet's public ${asset}, shown when it is shielded`,
      "That the sub-wallet put it into the relay, and when",
      "Later, that your main address took something out of the relay, and when",
      ...(ON_TESTNET ? [`${SMALL_CROWD}. Someone watching the chain could link the two`] : []),
    ],
    feePayer: "Paid by the sub-wallet, in BNB. Your main account pays a small fee for the withdrawal later.",
    steps: [
      { label: "Allow", functionName: "approve", contract: token.underlying, optional: true },
      { label: `Shield its ${asset}`, functionName: "wrap", contract: token.confidential },
      { label: "Allow the relay", functionName: "setOperator", contract: token.confidential, optional: true },
      { label: "Deposit into the relay", functionName: "deposit" },
    ],
  };
}
