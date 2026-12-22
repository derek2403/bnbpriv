"use client";
// Profile > Security: lock the wallet, show the recovery phrase (passcode first), or remove the wallet from this
// device. Locking and removing hand back to the gate in Onboarding.tsx.
import { useState } from "react";
import { WrongPasscodeError } from "@snap/utils/mock";

import Dialog from "./Dialog";
import { AUTOLOCK_CHOICES, autoLockMinutes, getSnap, lockWallet, setAutoLock } from "./snap";

const autoLockLabel = (m: number) =>
  m === 0 ? "Every time" : m < 60 ? `After ${m} minutes` : m === 60 ? "After 1 hour" : m < 1440 ? `After ${m / 60} hours` : "After 1 day";

const plain = (e: unknown) =>
  e instanceof WrongPasscodeError ? "That passcode isn't right." : e instanceof Error && e.message ? e.message : "Something went wrong. Try again.";

function RevealPhrase({ close }: { close: () => void }) {
  const [passcode, setPasscode] = useState("");
  const [words, setWords] = useState<string[] | null>(null);
  const [error, setError] = useState("");
  return (
    <Dialog title="Recovery phrase" close={close}>
      {words ? (
        <>
          <p className="asNote">Anyone with these words owns your wallet. Don't share them or take a screenshot.</p>
          <ol className="secWords">
            {words.map((w, i) => (
              <li key={i}>
                <span>{i + 1}</span>
                {w}
              </li>
            ))}
          </ol>
        </>
      ) : (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setError("");
            try {
              setWords((await (await getSnap()).keys.revealPhrase(passcode)).split(" "));
              setPasscode("");
            } catch (err) {
              setError(plain(err));
            }
          }}
        >
          <p className="asNote">Enter your passcode to show the 12 words.</p>
          <input type="password" autoFocus autoComplete="current-password" aria-label="Passcode" value={passcode} onChange={(e) => setPasscode(e.target.value)} />
          {error && <p className="asError">{error}</p>}
          <button className="primary" disabled={!passcode}>
            Show phrase
          </button>
        </form>
      )}
    </Dialog>
  );
}

function RemoveWallet({ close }: { close: () => void }) {
  const [sure, setSure] = useState(false);
  return (
    <Dialog title="Remove wallet" close={close}>
      <p className="asNote">This deletes the wallet from this browser. You can only get it back with its recovery phrase.</p>
      <label className="secCheck">
        <input type="checkbox" checked={sure} onChange={(e) => setSure(e.target.checked)} />
        My recovery phrase is written down
      </label>
      <button
        className="primary secDanger"
        disabled={!sure}
        onClick={async () => {
          const snap = await getSnap();
          // Contacts are kept per wallet on this device (addressBook.ts): they go with it.
          try {
            localStorage.removeItem(`snap-contacts:${snap.keys.address().toLowerCase()}`);
          } catch {}
          await snap.keys.forget();
          await lockWallet();
        }}
      >
        Remove from this device
      </button>
    </Dialog>
  );
}

export default function SecurityCard() {
  const [open, setOpen] = useState<"" | "phrase" | "remove">("");
  const [minutes, setMinutes] = useState(autoLockMinutes);
  return (
    <section className="dkCard dkSettings">
      <span className="dkLabel">Security</span>
      <div className="secAutoLock">
        <span>
          Ask for passcode
          <small>{minutes === 0 ? "Every time you open the wallet" : "Until then, anyone using this device can open it"}</small>
        </span>
        <select
          aria-label="Ask for passcode"
          value={minutes}
          onChange={(e) => {
            const m = Number(e.target.value);
            setMinutes(m);
            void setAutoLock(m);
          }}
        >
          {AUTOLOCK_CHOICES.map((m) => (
            <option key={m} value={m}>
              {autoLockLabel(m)}
            </option>
          ))}
        </select>
      </div>
      <button onClick={() => lockWallet()}>
        Lock wallet now
        <span className="dkMuted">Your passcode opens it again</span>
      </button>
      <button onClick={() => setOpen("phrase")}>
        Recovery phrase
        <span className="dkMuted">Show · restores every sub-wallet</span>
      </button>
      <button className="secDangerRow" onClick={() => setOpen("remove")}>
        Remove wallet from this device
      </button>
      {open === "phrase" && <RevealPhrase close={() => setOpen("")} />}
      {open === "remove" && <RemoveWallet close={() => setOpen("")} />}
    </section>
  );
}
