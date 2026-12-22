"use client";
// The relay's small-crowd step, shared by Private receive, the shielded apps' relay transfers and the in-app
// top-ups. A relay transfer waits until enough people have used its batch, so a withdrawal can't be tied to one
// deposit. On testnet few people use the relay, so that wait would never end: there SNAP! continues on its own
// (the live core's relayMinCrowd is 1 on testnet, so this step rarely shows at all), and says plainly what that costs
// in privacy. Off testnet it stays an opt-in behind a warning.
import { useEffect, useRef, useState } from "react";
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
  // Testnet: continuing on its own, then whether that failed (then a button tries again).
  const [failed, setFailed] = useState(false);
  const started = useRef(false);
  const people = `${have} ${have === 1 ? "person has" : "people have"}`;
  const note = `Only ${people} used this batch of the relay; SNAP! normally waits for ${need}. With so few, someone watching the chain could link ${who} to your main account. The amount you put in stays hidden either way.`;
  async function go() {
    setBusy(true);
    setFailed(false);
    try {
      await onContinue();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
      setAsking(false);
    }
  }

  // Testnet: no one else is coming, so waiting would never end. Continue at once, once per step shown.
  useEffect(() => {
    if (!testnet || started.current) return;
    started.current = true;
    void go();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [testnet]);

  if (testnet)
    return (
      <div className="scStep" role="status" aria-label="Few people on the relay">
        <p className="scTitle">
          <Users size={16} aria-hidden />
          {failed ? "Couldn't continue yet" : "Few people use the relay on testnet: continuing now"}
        </p>
        <p className="scNote">{note}</p>
        {failed && (
          <div className="scActions">
            <button type="button" className="scContinue" disabled={busy} onClick={() => void go()}>
              {busy ? "Continuing…" : "Try again"}
            </button>
            <small>Your money stays in the relay meanwhile.</small>
          </div>
        )}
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
