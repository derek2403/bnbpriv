// What moving money between the main account and a sub-wallet does, for the confirmation sheet (clear signing).
// Shared by the shielded apps (apps/ProtocolApp.tsx) and a sub-wallet's settings (AccountSettings.tsx).
//
// Facts behind the words (utils/src/live/relay.ts, contracts SnapRelay): funding deposits an encrypted amount from
// the main account into the relay, locked to the sub-wallet; once the batch is full, holds enough people and a
// random wait has passed, the sub-wallet's withdrawal pays it out as the public token (less the relay fee, plus a
// little BNB for gas the first time). Returning shields the sub-wallet's public tokens, deposits them into the relay
// locked to the main account, and the main account later withdraws them, still encrypted. Every token has its own
// relay (utils chain.ts RELAY_LIST); USDC is the default.
import { ASSETS, type AssetSymbol, type SignIntent } from "@snap/utils/mock";

/** "Sub-wallet name · 0x…": the full address, so it can be checked against the app. */
const who = (w: { label: string; address: string }) => `${w.label} · ${w.address}`;

/** Funding sub-wallet `w` with `amount` of `asset` (as shown, e.g. "25.5") from the private balance, through its relay. */
export function fundIntent(w: { label: string; address: string }, amount: string, asset: AssetSymbol = "USDC"): SignIntent {
  const what = `${amount} ${asset}`;
  const token = ASSETS[asset] ?? ASSETS.USDC;
  return {
    title: `Fund ${w.label} with ${what}`,
    rows: [
      { label: "To", value: who(w) },
      { label: "Amount", value: what },
      { label: "From", value: "Your private balance" },
      { label: "Arrives", value: "Once the relay batch fills, after a random wait. Longer when few people use the relay." },
    ],
    private: [
      "That this money came from you: the relay pays the sub-wallet out of a batch of other people's deposits",
      "The amount, at your main address: the deposit is encrypted",
    ],
    public: [
      "That your main address put money into the relay, and when",
      "The amount the sub-wallet receives (yours less the relay fee), at the sub-wallet's address",
      "Everything the sub-wallet does with it afterwards",
    ],
    feePayer: "Paid by your main account, in BNB",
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
      { label: "To", value: "Your private balance" },
      { label: "Arrives", value: "Once the relay batch fills, after a random wait. Longer when few people use the relay." },
    ],
    private: ["That the money went to you: your main account takes it out of the relay encrypted, from a batch of other people's deposits"],
    public: [
      `The amount: it is the sub-wallet's public ${asset}, shown when it is shielded`,
      "That the sub-wallet put it into the relay, and when",
      "Later, that your main address took something out of the relay, and when",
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
