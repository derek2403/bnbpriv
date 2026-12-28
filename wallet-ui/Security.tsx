"use client";
// Profile > Security: lock the wallet, show the recovery phrase (passcode first), or remove the wallet from this
// device. Locking and removing hand back to the gate in Onboarding.tsx.
import { useEffect, useState } from "react";
import { WrongPasscodeError } from "@snap/utils/mock";

import Dialog from "./Dialog";
import { AUTOLOCK_CHOICES, autoLockMinutes, forgetLocalData, getSnap, lockWallet, setAutoLock } from "./snap";
import { errorText } from "./errors";
import { AUTOLOCK_DEFER_CAP_MS } from "./Onboarding";
import { currentAdvice, HOME_SCREEN_TEXT, WONT_KEEP_TEXT, type StorageAdvice } from "./storagePersist";

const autoLockLabel = (m: number) =>
  m === 0 ? "Every time" : m < 60 ? `After ${m} minutes` : m === 60 ? "After 1 hour" : m < 1440 ? `After ${m / 60} hours` : "After 1 day";

const plain = (e: unknown) =>
  e instanceof WrongPasscodeError ? "That passcode isn't right." : errorText(e);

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
          className="secReveal"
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
          <button className="key primary lg wide secShow" disabled={!passcode}>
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
        className="key danger lg wide secDanger"
        disabled={!sure}
        onClick={async () => {
          const snap = await getSnap();
          // Contacts, limits and the like are kept on this device by address: they go with the wallet.
          forgetLocalData();
          await snap.keys.forget();
          await lockWallet(true);
        }}
      >
        Remove from this device
      </button>
    </Dialog>
  );
}

/** Whether this browser keeps the wallet (storagePersist.ts): a quiet line only when it may not. */
function KeptOnDevice() {
  const [advice, setAdvice] = useState<StorageAdvice>("ok");
  useEffect(() => {
    let live = true;
    void currentAdvice().then((a) => live && setAdvice(a));
    return () => {
      live = false;
    };
  }, []);
  if (advice === "ok") return null;
  return (
    <div className="secStore">
      <span>
        {advice === "wont-keep" ? "Not kept on this device" : "Add SNAP! to your Home Screen"}
        <small>{advice === "wont-keep" ? WONT_KEEP_TEXT : HOME_SCREEN_TEXT}</small>
      </span>
    </div>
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
          <small>
            {minutes === 0
              ? "Every time you open the wallet"
              : `Until then, this tab stays open to anyone using it. A new tab always asks. While a transfer is moving it waits, at most ${AUTOLOCK_DEFER_CAP_MS / 60_000} minutes more.`}
          </small>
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
      <button onClick={() => lockWallet(true)}>
        Lock wallet now
        <span className="dkMuted">Your passcode opens it again</span>
      </button>
      <button onClick={() => setOpen("phrase")}>
        Recovery phrase
        <span className="dkMuted">Show · restores your main account and every account you used (names stay on this device)</span>
      </button>
      <KeptOnDevice />
      <button className="secDangerRow" onClick={() => setOpen("remove")}>
        Remove wallet from this device
      </button>
      {open === "phrase" && <RevealPhrase close={() => setOpen("")} />}
      {open === "remove" && <RemoveWallet close={() => setOpen("")} />}
    </section>
  );
}
