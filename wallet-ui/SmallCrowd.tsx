"use client";
// The relay's small-crowd step, shared by Private receive and the in-app top-ups. A relay transfer waits until enough
// people have used its batch, so a withdrawal can't be tied to one deposit. On testnet few people use the relay, so
// that wait would rarely end: there, continuing now is the normal path, shown as the next step rather than a warning,
// with the plain privacy cost beside it. Off testnet it stays an opt-in behind a warning.
import { useState } from "react";
import { TriangleAlert, Users } from "lucide-react";

/** SNAP! runs on BNB Smart Chain testnet only (the header's "Testnet" badge). */
export const ON_TESTNET = true;

export default function SmallCrowdStep({
  have,
  need,
  onContinue,
  who = "this transfer",
  testnet = ON_TESTNET,
}: {
  have: number;
  need: number;
  /** Withdraws now, from the small crowd. */
  onContinue: () => Promise<void> | void;
  /** What could be linked, e.g. "this payment" or "the Venus sub-wallet". */
  who?: string;
  testnet?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const people = `${have} ${have === 1 ? "person has" : "people have"}`;
  const note = `Only ${people} used this batch of the relay; SNAP! normally waits for ${need}. With so few, someone watching the chain could link ${who} to your main account. The amount stays hidden either way.`;
  async function go() {
    setBusy(true);
    try {
      await onContinue();
    } finally {
      setBusy(false);
      setAsking(false);
    }
  }

  if (testnet)
    return (
      <div className="scStep" role="group" aria-label="Few people on the relay">
        <p className="scTitle">
          <Users size={16} aria-hidden />
          Few people are using the relay on testnet: continue now
        </p>
        <p className="scNote">{note}</p>
        <div className="scActions">
          <button type="button" className="scContinue" disabled={busy} onClick={() => void go()}>
            {busy ? "Continuing…" : "Continue now"}
          </button>
          <small>Or leave it: it moves on its own once {need} people have used the batch.</small>
        </div>
      </div>
    );

  // Off testnet the caller's status line already says "Waiting for more people…": only the opt-in is added.
  return (
    <div className="scStep quiet">
      {!asking ? (
        <button type="button" className="scLink" onClick={() => setAsking(true)}>
          Move it anyway…
        </button>
      ) : (
        <div className="scWarn" role="alert">
          <p>
            <TriangleAlert size={16} aria-hidden />
            {note}
          </p>
          <div className="scActions">
            <button type="button" className="scGhost" disabled={busy} onClick={() => setAsking(false)}>
              Keep waiting
            </button>
            <button type="button" className="scDanger" disabled={busy} onClick={() => void go()}>
              {busy ? "Moving…" : "Move anyway"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
