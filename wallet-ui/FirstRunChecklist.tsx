"use client";
// A first-run card for Home: three steps that show what the wallet is for. Each ticks itself from what the
// wallet already knows (props); each open step is a button that goes there. Dismissing it is remembered on this
// device (per key, so a restored or second wallet can start fresh). Once all three are done it says so and offers
// to hide itself.
import { useSyncExternalStore } from "react";
import { Check, X } from "lucide-react";

export const FIRST_RUN_KEY = "snap-first-run-dismissed";
const event = "snap-first-run";

function subscribe(update: () => void) {
  window.addEventListener("storage", update);
  window.addEventListener(event, update);
  return () => {
    window.removeEventListener("storage", update);
    window.removeEventListener(event, update);
  };
}
const read = (key: string) => () => {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
};

/** Whether the checklist was dismissed on this device, and a way to dismiss or bring it back. */
export function useFirstRunDismissed(key = FIRST_RUN_KEY) {
  // On the server (and during hydration) it reads as dismissed, so the card never flashes in and out.
  const dismissed = useSyncExternalStore(subscribe, read(key), () => true);
  function set(value: boolean) {
    try {
      if (value) localStorage.setItem(key, "1");
      else localStorage.removeItem(key);
    } catch {}
    window.dispatchEvent(new Event(event));
  }
  return { dismissed, dismiss: () => set(true), restore: () => set(false) };
}

export default function FirstRunChecklist({
  hasTokens,
  hasSent,
  hasUsedApp,
  onGetTokens,
  onSend,
  onOpenApps,
  storageKey = FIRST_RUN_KEY,
}: {
  hasTokens: boolean;
  hasSent: boolean;
  hasUsedApp: boolean;
  /** Opens the test tokens faucet (TestTokens). */
  onGetTokens?: () => void;
  /** Opens Send. */
  onSend?: () => void;
  /** Opens Apps. */
  onOpenApps?: () => void;
  /** localStorage key for the dismissal; pass one per wallet address to scope it. */
  storageKey?: string;
}) {
  const { dismissed, dismiss } = useFirstRunDismissed(storageKey);
  if (dismissed) return null;

  const steps = [
    {
      done: hasTokens,
      title: "Get test tokens",
      hint: "Free test USDC and stocks into your private balance, plus a little BNB for gas.",
      action: onGetTokens,
    },
    {
      done: hasSent,
      title: "Send privately",
      hint: "Send to any address: the amount stays encrypted on-chain.",
      action: onSend,
    },
    {
      done: hasUsedApp,
      title: "Try an app",
      hint: "Swap or trade with SNAP!'s own apps straight from your private balance, or create an account to use PancakeSwap, Venus and others.",
      action: onOpenApps,
    },
  ];
  const count = steps.filter((s) => s.done).length;
  const allDone = count === steps.length;
  // The first open step is the one to do next.
  const next = steps.findIndex((s) => !s.done);

  return (
    <section className="dkCard frCard" aria-label="Get started">
      <div className="frHead">
        <div>
          <span className="dkLabel">{allDone ? "You're all set" : "Get started"}</span>
          <small className="frCount">
            {allDone ? "You've tried everything SNAP! does. Hide this card whenever you like." : `${count} of ${steps.length} done`}
          </small>
        </div>
        <button type="button" className="key icon sm frDismiss" aria-label="Hide this card" title="Hide" onClick={dismiss}>
          <X size={16} />
        </button>
      </div>
      <ol className="frList">
        {steps.map((s, i) => {
          const content = (
            <>
              <span className="frTick" aria-hidden>
                {s.done ? <Check size={14} strokeWidth={3} /> : i + 1}
              </span>
              <span className="frText">
                <strong>{s.title}</strong>
                {!s.done && <small>{s.hint}</small>}
              </span>
              {!s.done && s.action && <span className="frGo">{i === next ? "Start" : "Go"}</span>}
            </>
          );
          return (
            <li key={s.title} className={`frItem${s.done ? " done" : ""}${i === next ? " next" : ""}`}>
              {!s.done && s.action ? (
                <button type="button" className="frRow" onClick={s.action}>
                  {content}
                </button>
              ) : (
                <div className="frRow" aria-label={s.done ? `${s.title}: done` : undefined}>
                  {content}
                </div>
              )}
            </li>
          );
        })}
      </ol>
      {allDone && (
        <button type="button" className="key sm frHide" onClick={dismiss}>
          Hide
        </button>
      )}
    </section>
  );
}
