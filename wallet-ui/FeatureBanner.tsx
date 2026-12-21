import { useState } from "react";
import {
  ArrowLeftRight,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ChevronDown,
  X,
  ShieldCheck,
  Wallet,
  ChartPie,
  LockKeyhole,
  ScanLine,
} from "lucide-react";
import { categories } from "./data";

const features = [
  ...categories.map((app) => ({
    title: app.name === "Swaps" ? "Private swaps" : app.name,
    description:
      app.name === "Swaps"
        ? "Preview batched swaps and hidden limit orders on PancakeSwap."
        : app.description,
    action: "Preview " + app.name.toLowerCase(),
    target: app.name,
  })),
  {
    title: "Private receive",
    description:
      "Explore how a one-time address could keep your main address hidden from a payer.",
    action: "See how it works",
    target: "Private receive",
  },
  {
    title: "Secret rules",
    description:
      "Preview private stop-losses, take-profits and liquidation protection.",
    action: "Explore rules",
    target: "Secret rules",
  },
  {
    title: "Shielded sub-wallets",
    description:
      "See how Snap could separate your main wallet from each connected app.",
    action: "Explore sub-wallets",
    target: "Shielded sub-wallets",
  },
  {
    title: "Shield and unshield",
    description: "Convert public tokens into private balances and back.",
    action: "How shielding works",
    target: "Shield and unshield",
  },
  {
    title: "Payment requests",
    description:
      "Request a specific amount and check whether it was paid in full.",
    action: "Explore requests",
    target: "Payment requests",
  },
  {
    title: "Account visibility",
    description:
      "Compare the public view with time-limited access for an accountant.",
    action: "Compare views",
    target: "Account visibility",
  },
  {
    title: "Network privacy",
    description: "Learn how Snap plans to route wallet requests through Nym.",
    action: "Explore network privacy",
    target: "Network privacy",
  },
  {
    title: "One portfolio",
    description: "See allocation and market prices across your demo accounts.",
    action: "View portfolio",
    target: "Portfolio",
  },
];

export const explanations: Record<string, string> = {
  Buy: "Buying with a card or bank transfer comes with mainnet. On BNB testnet, get free test USDC instead: it lands in your public balance, and you shield it to make it private.",
  "Shield and unshield":
    "Snap is designed to keep balances inside the vault private. The amounts you put in or take out would remain public. This preview cannot move funds.",
  "Payment requests":
    "A request would specify an amount and display a QR code for the payer. Your wallet would track progress privately. The preview does not create payment links.",
  "Account visibility":
    "Public view would show addresses and times with private amounts hidden. Accountant view would share read access for a period you choose. Sharing is disabled in this preview.",
  "Network privacy":
    "Snap plans to route requests through the Nym mixnet and stop them if that route fails. This preview uses ordinary network connections.",
  "Private receive":
    "A payer would send funds to a fresh address. Snap would then move the payment through a shared relay to your private balance. One-time addresses are planned and cannot receive funds in this demo.",
  "Secret rules":
    "Set a price threshold to close a trade or add margin. The proposed keeper would see when a rule triggers without seeing the threshold. This demo does not execute rules.",
  "Shielded sub-wallets":
    "Each app would connect to its own address and have access only to funds you allocate. Public protocols could still see the position. The shared relay and sub-wallets are planned.",
};

function Mark({ target }: { target: string }) {
  const app = categories.find((c) => c.name === target);
  if (target === "Swaps")
    return (
      <span className="pair" aria-hidden>
        <i>$</i>
        <ArrowLeftRight size={17} />
        <i>₮</i>
      </span>
    );
  if (app)
    return (
      <svg
        className="promoMark"
        aria-hidden
        viewBox="0 0 80 80"
        style={{ background: app.background }}
      >
        <path fill={app.ink} fillRule="evenodd" d={app.mark} />
      </svg>
    );
  const Icon =
    target === "Portfolio"
      ? ChartPie
      : target === "Secret rules"
        ? LockKeyhole
        : target === "Private receive"
          ? ScanLine
          : Wallet;
  return <Icon size={23} aria-hidden />;
}

export default function FeatureBanner({
  dismiss,
  visit,
}: {
  dismiss: () => void;
  visit: (target: string) => void;
}) {
  const [index, setIndex] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const feature = features[index]!;
  const step = (n: number) =>
    setIndex((i) => (i + n + features.length) % features.length);
  return (
    <aside className="featureBanner" aria-label="Snap features">
      <div className="featureTop">
        <button
          className="featureToggle"
          aria-expanded={expanded}
          aria-controls="featureDetails"
          onClick={() => setExpanded(!expanded)}
        >
          <span aria-live="polite">{feature.title}</span>
          <Mark target={feature.target} />
          {expanded ? <ChevronDown size={18} /> : <ChevronUp size={18} />}
        </button>
        <button
          className="dismiss"
          aria-label="Dismiss features"
          onClick={dismiss}
        >
          <X size={20} />
        </button>
      </div>
      <div id="featureDetails" hidden={!expanded}>
        <div className="featureSlides">
          <button aria-label="Previous feature" onClick={() => step(-1)}>
            <ChevronLeft />
          </button>
          <div>
            <small>
              <ShieldCheck size={14} /> Snap preview · {index + 1} /{" "}
              {features.length}
            </small>
            <p>{feature.description}</p>
          </div>
          <button aria-label="Next feature" onClick={() => step(1)}>
            <ChevronRight />
          </button>
        </div>
        <button
          className="featureAction"
          onClick={() => {
            setExpanded(false);
            visit(feature.target);
          }}
        >
          {feature.action}
          <ChevronRight size={17} />
        </button>
      </div>
    </aside>
  );
}
