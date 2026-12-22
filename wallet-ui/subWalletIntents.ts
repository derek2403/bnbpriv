// What moving money between the main account and a sub-wallet does, for the confirmation sheet (clear signing).
// Shared by the shielded apps (apps/ProtocolApp.tsx) and a sub-wallet's settings (AccountSettings.tsx).
//
// Facts behind the words (utils/src/live/relay.ts, contracts SnapRelay): funding deposits an encrypted amount from
// the main account into the relay, locked to the sub-wallet; once the batch is full, holds enough people and a
// random wait has passed, the sub-wallet's withdrawal pays it out as public USDC (less the relay fee, plus a little
// BNB for gas the first time). Returning shields the sub-wallet's public USDC, deposits it into the relay locked to
// the main account, and the main account later withdraws it, still encrypted.
import { ASSETS, type SignIntent } from "@snap/utils/mock";

const USDC = ASSETS.USDC;

/** "Sub-wallet name · 0x…": the full address, so it can be checked against the app. */
const who = (w: { label: string; address: string }) => `${w.label} · ${w.address}`;

/** Funding sub-wallet `w` with `amount` USDC (as shown, e.g. "25.5") from the private balance, through the relay. */
export function fundIntent(w: { label: string; address: string }, amount: string): SignIntent {
  const what = `${amount} USDC`;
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
      // The first time only: lets the relay take the deposit from your private USDC.
      { label: "Allow the relay", functionName: "setOperator", contract: USDC.confidential, optional: true },
      { label: "Deposit into the relay", functionName: "deposit" },
    ],
  };
}

/** Returning all of sub-wallet `w`'s USDC (`amount` as shown, null if unknown) to the private balance, through the relay. */
export function returnIntent(w: { label: string; address: string }, amount: string | null): SignIntent {
  const what = amount ? `${amount} USDC` : "All its USDC";
  return {
    title: `Return ${amount ? what : "USDC"} from ${w.label}`,
    rows: [
      { label: "From", value: who(w) },
      { label: "Amount", value: amount ? `${what}, all it holds` : what },
      { label: "To", value: "Your private balance" },
      { label: "Arrives", value: "Once the relay batch fills, after a random wait. Longer when few people use the relay." },
    ],
    private: ["That the money went to you: your main account takes it out of the relay encrypted, from a batch of other people's deposits"],
    public: [
      "The amount: it is the sub-wallet's public USDC, shown when it is shielded",
      "That the sub-wallet put it into the relay, and when",
      "Later, that your main address took something out of the relay, and when",
    ],
    feePayer: "Paid by the sub-wallet, in BNB. Your main account pays a small fee for the withdrawal later.",
    steps: [
      { label: "Allow", functionName: "approve", contract: USDC.underlying, optional: true },
      { label: "Shield its USDC", functionName: "wrap", contract: USDC.confidential },
      { label: "Allow the relay", functionName: "setOperator", contract: USDC.confidential, optional: true },
      { label: "Deposit into the relay", functionName: "deposit" },
    ],
  };
}
