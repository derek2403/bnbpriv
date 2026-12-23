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
    title: "Private accounts",
    description:
      "See how separate accounts keep your main wallet apart from the apps you use.",
    action: "Explore accounts",
    target: "Private accounts",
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
    description: "Nym where it protects you: anything that names one of your accounts goes through the Nym mixnet.",
    action: "Explore network privacy",
    target: "Network privacy",
  },
  {
    title: "One portfolio",
    description: "See allocation and market prices across all your accounts.",
    action: "View portfolio",
    target: "Portfolio",
  },
];

export const explanations: Record<string, string> = {
  Buy: "Buying with a card or bank transfer comes with mainnet. On BNB testnet, Get test tokens sends you a little tBNB for gas and puts test USDC, NVDA and TSLA straight into your private balance.",
  "Shield and unshield":
    "Shielding moves tokens into your private balance, where Zama's encryption keeps the amounts readable only by you. The amount you shield or unshield is public as it crosses; everything you do inside is not.",
  "Payment requests":
    "A request has an amount and a link to pay it. The payer sees your address, and only you can see whether it was paid in full.",
  "Account visibility":
    "The public view shows addresses and times with every amount hidden. An accountant can be given read access to your real amounts until a date you choose, and you can end it at any time.",
  "Network privacy":
    "Balanced, the default, puts Nym where it protects you: anything that names one of your accounts goes through the Nym mixnet, so no server can tie an account to your IP address, while prices, public chain data and your main account go direct and Home loads in seconds. Maximum sends everything through Nym; Fast uses no Nym. The page is locked to the hosts the mode allows, so nothing goes around it. Profile shows the rule, how many requests went each way, the exit address servers see, and a self-test.",
  "Private receive":
    "A payer pays a fresh one-time address that has no link to you. The payment then moves through a shared relay into your private balance, so the payer never learns your main address.",
  "Secret rules":
    "Stop-losses, take-profits and liquidation protection are stored encrypted. The keeper only learns when to act, never your numbers, so no one can hunt your stops.",
  "Private accounts":
    "You create accounts on the Accounts page and add funds to them through a shared relay, so an app sees the account's position but nothing on-chain links it to you. An app can only reach what you moved into the account you picked for it, and using one account in several apps links that activity together.",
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
