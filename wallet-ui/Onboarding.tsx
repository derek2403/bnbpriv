"use client";
// Getting into the wallet: create one (passcode, recovery phrase, a check that it was written down), restore one
// from its phrase, or unlock the one on this device. The wallet itself only renders once the keys are unlocked.
import { useEffect, useMemo, useState } from "react";
import { ArrowLeft, Check, Copy, Eye, HardDrive, KeyRound, Lock, Plus } from "lucide-react";
import { WrongPasscodeError } from "@snap/utils/mock";

import { autoLockMinutes, coreMode, getSnap, lockWallet, onLock, rememberUnlock, stillActive, walletState, type WalletState } from "./snap";
import { errorText } from "./errors";
import { Vault } from "./Objects";
import { subscribeTransfers, transfersUnderWay } from "./relayWatcher";
import {
  HOME_SCREEN_TEXT,
  homeScreenTipSeen,
  keepOnDevice,
  localStorageWorks,
  markHomeScreenTipSeen,
  storageAdvice,
  WONT_KEEP_TEXT,
} from "./storagePersist";

const plain = (e: unknown) => {
  if (e instanceof WrongPasscodeError) return "That passcode isn't right.";
  return errorText(e);
};

function Logo({ small = false }: { small?: boolean }) {
  return (
    <div className={`obBrand${small ? " small" : ""}`}>
      <img src="/snap-logo.png" alt="" width={small ? 48 : 88} height={small ? 48 : 88} />
      <span className="brand">Snap!</span>
    </div>
  );
}

/** The welcome's hero: the vault a private balance lives in, its display still encrypted (decorative). */
function WelcomeVault() {
  return (
    <div className="obVault">
      <Vault amount="" hidden size={0.78} />
    </div>
  );
}

function Back({ onClick }: { onClick: () => void }) {
  return (
    <button className="obBack" onClick={onClick} aria-label="Back">
      <ArrowLeft size={20} />
    </button>
  );
}

/** A passcode chosen twice. Calls `done` with it once both match and it is long enough. */
function ChoosePasscode({ busy, action, done }: { busy: boolean; action: string; done: (passcode: string) => void }) {
  const [first, setFirst] = useState("");
  const [second, setSecond] = useState("");
  const short = first.length > 0 && first.length < 8;
  const mismatch = second.length > 0 && second !== first;
  const ok = first.length >= 8 && second === first;
  return (
    <form
      className="obForm"
      onSubmit={(e) => {
        e.preventDefault();
        if (ok) done(first);
      }}
    >
      <label>
        Passcode
        <input type="password" autoComplete="new-password" autoFocus value={first} onChange={(e) => setFirst(e.target.value)} />
      </label>
      <label>
        Type it again
        <input type="password" autoComplete="new-password" value={second} onChange={(e) => setSecond(e.target.value)} />
      </label>
      <p className={`obHint ${short || mismatch ? "bad" : ""}`}>
        {short ? "At least 8 characters." : mismatch ? "The two don't match yet." : "At least 8 characters. It unlocks the wallet on this device only."}
      </p>
      <button className="obPrimary" disabled={!ok || busy}>
        {busy ? "Working…" : action}
      </button>
    </form>
  );
}

function Phrase({ words, done }: { words: string[]; done: () => void }) {
  const [shown, setShown] = useState(false);
  const [copied, setCopied] = useState(false);
  const [saved, setSaved] = useState(false);
  return (
    <>
      <div className={`obWords ${shown ? "" : "hidden"}`}>
        <ol>
          {words.map((w, i) => (
            <li key={i}>
              <span>{i + 1}</span>
              {w}
            </li>
          ))}
        </ol>
        {!shown && (
          <button className="obReveal" onClick={() => setShown(true)}>
            <Eye size={18} />
            Tap to reveal. Make sure no one can see your screen.
          </button>
        )}
      </div>
      <button
        className="obSecondary"
        disabled={!shown}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(words.join(" "));
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          } catch {}
        }}
      >
        {copied ? <Check size={16} /> : <Copy size={16} />}
        {copied ? "Copied" : "Copy"}
      </button>
      <label className="obCheck">
        <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} disabled={!shown} />
        I wrote these 12 words down, in order, somewhere safe.
      </label>
      <button className="obPrimary" disabled={!saved} onClick={done}>
        Continue
      </button>
    </>
  );
}

/** Asks for three of the words, so a phrase that wasn't really written down is caught now, not after a loss. */
function VerifyPhrase({ words, done }: { words: string[]; done: () => void }) {
  const picks = useMemo(() => {
    const all = words.map((_, i) => i);
    for (let i = all.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [all[i], all[j]] = [all[j]!, all[i]!];
    }
    return all.slice(0, 3).sort((a, b) => a - b);
  }, [words]);
  const [answers, setAnswers] = useState(["", "", ""]);
  const right = picks.map((p, i) => answers[i]!.trim().toLowerCase() === words[p]);
  return (
    <form
      className="obForm"
      onSubmit={(e) => {
        e.preventDefault();
        if (right.every(Boolean)) done();
      }}
    >
      {picks.map((p, i) => (
        <label key={p}>
          Word {p + 1}
          <input
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            autoFocus={i === 0}
            className={answers[i] && !right[i] && answers[i]!.length >= words[p]!.length ? "bad" : right[i] ? "good" : ""}
            value={answers[i]}
            onChange={(e) => setAnswers((a) => a.map((v, k) => (k === i ? e.target.value : v)))}
          />
        </label>
      ))}
      <button className="obPrimary" disabled={!right.every(Boolean)}>
        Finish
      </button>
    </form>
  );
}

type Step = "welcome" | "create-passcode" | "phrase" | "verify" | "restore" | "unlock";

function Flow({ initial, ready }: { initial: "new" | "locked"; ready: (fresh: boolean) => void }) {
  const [step, setStep] = useState<Step>(initial === "new" ? "welcome" : "unlock");
  const [words, setWords] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [phrase, setPhrase] = useState("");
  const [passcode, setPasscode] = useState("");
  const [forgetting, setForgetting] = useState(false);
  // This browser refuses to store anything: say so before a wallet is made (it then lasts only while the page is open).
  const [storageWorks] = useState(localStorageWorks);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (e) {
      setError(plain(e));
    } finally {
      setBusy(false);
    }
  };
  const go = (next: Step) => {
    setError("");
    setStep(next);
  };
  const count = phrase.trim().split(/\s+/).filter(Boolean).length;

  return (
    <div className="ob">
      <div className="obCard">
        {step === "welcome" && (
          <>
            <Logo small />
            <WelcomeVault />
            <h1>A private wallet for BNB Chain</h1>
            <p className="obLead">Your balances, sends, swaps and positions stay hidden from everyone but you.</p>
            <button className="obPrimary" onClick={() => go("create-passcode")}>
              <Plus size={18} />
              Create a new wallet
            </button>
            <button className="obSecondary" onClick={() => go("restore")}>
              <KeyRound size={18} />I already have a wallet
            </button>
            {!storageWorks && (
              <div className="obWarn">
                <p>{WONT_KEEP_TEXT}</p>
              </div>
            )}
            <p className="obFoot">{coreMode() === "live" ? "Runs on BNB testnet. Test tokens only, no real money." : "Demo mode: balances shown are sample data."}</p>
          </>
        )}

        {step === "create-passcode" && (
          <>
            <Back onClick={() => go("welcome")} />
            <h1>Choose a passcode</h1>
            <p className="obLead">It locks the wallet on this device. Your recovery phrase, next, is what restores it anywhere.</p>
            <ChoosePasscode
              busy={busy}
              action="Create wallet"
              done={(code) =>
                run(async () => {
                  const s = await getSnap();
                  const made = await s.keys.create(code);
                  // Ask the browser to keep it (not waited for: WalletGate shows what it found once the wallet opens).
                  void keepOnDevice(true);
                  setWords(made.phrase.split(" "));
                  setStep("phrase");
                })
              }
            />
          </>
        )}

        {step === "phrase" && (
          <>
            <h1>Your recovery phrase</h1>
            <p className="obLead">These 12 words restore your wallet and everything in it. Anyone who has them owns your money, and no one can recover them for you.</p>
            <Phrase words={words} done={() => go("verify")} />
          </>
        )}

        {step === "verify" && (
          <>
            <Back onClick={() => go("phrase")} />
            <h1>Check your phrase</h1>
            <p className="obLead">Type these three words from what you wrote down.</p>
            <VerifyPhrase
              words={words}
              done={() => {
                setWords([]);
                ready(true);
              }}
            />
          </>
        )}

        {step === "restore" && (
          <>
            <Back onClick={() => go(initial === "new" ? "welcome" : "unlock")} />
            <h1>Restore your wallet</h1>
            <p className="obLead">Enter your 12 or 24-word recovery phrase, then choose a passcode for this device.</p>
            <label className="obPhrase">
              Recovery phrase
              <textarea
                rows={4}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                autoFocus
                placeholder="word1 word2 word3 …"
                value={phrase}
                onChange={(e) => setPhrase(e.target.value)}
              />
              <small>{count ? `${count} words` : " "}</small>
            </label>
            <ChoosePasscode
              busy={busy}
              action="Restore wallet"
              done={(code) =>
                run(async () => {
                  if (![12, 24].includes(count)) throw new Error("A recovery phrase has 12 or 24 words.");
                  const s = await getSnap();
                  if (await s.keys.hasWallet()) await s.keys.forget();
                  await s.keys.restore(phrase, code);
                  await s.keys.unlock(code);
                  void keepOnDevice(true);
                  setPhrase("");
                  ready(true);
                })
              }
            />
          </>
        )}

        {step === "unlock" && (
          <>
            <Logo />
            <h1>Welcome back</h1>
            <form
              className="obForm"
              onSubmit={(e) => {
                e.preventDefault();
                run(async () => {
                  const s = await getSnap();
                  await s.keys.unlock(passcode);
                  setPasscode("");
                  ready(false);
                });
              }}
            >
              <label>
                Passcode
                <input type="password" autoComplete="current-password" autoFocus value={passcode} onChange={(e) => setPasscode(e.target.value)} />
              </label>
              <button className="obPrimary" disabled={!passcode || busy}>
                {busy ? "Unlocking…" : "Unlock"}
              </button>
            </form>
            {!forgetting ? (
              <button className="obLink" onClick={() => setForgetting(true)}>
                Forgot your passcode?
              </button>
            ) : (
              <div className="obWarn">
                <p>Without the passcode, the only way back in is your recovery phrase. Restoring replaces the wallet stored in this browser.</p>
                <button className="obSecondary" onClick={() => go("restore")}>
                  Restore from recovery phrase
                </button>
              </div>
            )}
          </>
        )}

        {error && (
          <p className="obError" role="alert">
            {error}
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * How long auto-lock may wait past its time while a relay transfer is under way (the wallet has to stay open to move
 * it forward: relayWatcher.ts). Security.tsx says so under "Ask for passcode".
 */
export const AUTOLOCK_DEFER_CAP_MS = 30 * 60_000;
/** How often the idle time is checked. */
const AUTOLOCK_CHECK_MS = 15_000;

/**
 * Locks the wallet after the auto-lock time without use, and keeps a remembered session alive while in use. While a
 * relay transfer is under way it waits (at most AUTOLOCK_DEFER_CAP_MS more), keeping the remembered session alive so a
 * reload doesn't lock either, then locks as soon as the transfers end or the cap is reached. Returns the minutes it
 * may still wait while it is waiting, else null.
 */
function useAutoLock(active: boolean): number | null {
  const [waiting, setWaiting] = useState<number | null>(null);
  useEffect(() => {
    if (!active) {
      setWaiting(null);
      return;
    }
    let last = Date.now();
    let extended = 0;
    const extend = () => {
      const now = Date.now();
      if (now - extended > 60_000) {
        extended = now;
        void stillActive();
      }
    };
    const touch = () => {
      last = Date.now();
      setWaiting(null);
      extend();
    };
    const check = () => {
      const minutes = autoLockMinutes();
      const idle = Date.now() - last;
      const limit = minutes * 60_000;
      if (minutes <= 0 || idle <= limit) return setWaiting(null);
      if (transfersUnderWay() > 0 && idle < limit + AUTOLOCK_DEFER_CAP_MS) {
        // Waiting for the transfer: the session stays remembered meanwhile (a reload keeps the wallet open).
        extend();
        return setWaiting(Math.max(1, Math.ceil((limit + AUTOLOCK_DEFER_CAP_MS - idle) / 60_000)));
      }
      setWaiting(null);
      void lockWallet();
    };
    const events = ["pointerdown", "keydown", "wheel", "touchstart"] as const;
    events.forEach((e) => window.addEventListener(e, touch, { passive: true }));
    const timer = window.setInterval(check, AUTOLOCK_CHECK_MS);
    // A transfer that ends while auto-lock waits for it locks at once (not at the next check).
    const off = subscribeTransfers(check);
    return () => {
      events.forEach((e) => window.removeEventListener(e, touch));
      window.clearInterval(timer);
      off();
    };
  }, [active]);
  return waiting;
}

/** The line shown while auto-lock waits for a transfer (in the banner area, at the bottom). */
function AutoLockWaiting({ minutes }: { minutes: number }) {
  return (
    <div className="netBanner autoLockWait" role="status" style={{ top: "auto", bottom: "calc(84px + env(safe-area-inset-bottom))" }}>
      <Lock size={16} aria-hidden />
      <span>
        Auto-lock is waiting for your transfer to arrive (at most {minutes} more {minutes === 1 ? "minute" : "minutes"}).
      </span>
    </div>
  );
}

/**
 * Right after a create or restore: the calm notice when this browser won't remember the wallet, or (once) the Home
 * Screen tip on an iPhone or iPad tab. Not in a dialog and not blocking: the wallet is usable underneath.
 */
function StorageNotice({ advice, close }: { advice: "wont-keep" | "home-screen"; close: () => void }) {
  return (
    <div className={`storeNotice ${advice === "home-screen" ? "soft" : ""}`} role="status">
      <HardDrive size={16} aria-hidden />
      <span>{advice === "wont-keep" ? WONT_KEEP_TEXT : HOME_SCREEN_TEXT}</span>
      <button onClick={close}>{advice === "wont-keep" ? "OK" : "Got it"}</button>
    </div>
  );
}

/**
 * Asks the browser to keep the wallet once a wallet exists (once per session; right after a create or restore, again),
 * and after a create or restore returns the notice to show, if any. Never holds up the screen.
 */
function useStorageNotice(state: WalletState | null, fresh: boolean) {
  const [notice, setNotice] = useState<"wont-keep" | "home-screen" | null>(null);
  useEffect(() => {
    if (state === null || state === "new") return;
    let live = true;
    void keepOnDevice().then((facts) => {
      if (!live || state !== "ready" || !fresh) return;
      const advice = storageAdvice(facts);
      if (advice === "wont-keep") setNotice(advice);
      else if (advice === "home-screen" && !homeScreenTipSeen()) {
        markHomeScreenTipSeen();
        setNotice(advice);
      }
    });
    return () => {
      live = false;
    };
  }, [state, fresh]);
  // Locking hides it.
  useEffect(() => {
    if (state !== "ready") setNotice(null);
  }, [state]);
  return [notice, () => setNotice(null)] as const;
}

/** Shows the wallet only when it is unlocked; otherwise the way in. Locking from anywhere returns here. */
export default function WalletGate({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<WalletState | null>(null);
  // The wallet was just created or restored here (not unlocked or resumed).
  const [fresh, setFresh] = useState(false);
  useEffect(() => {
    walletState().then(setState, () => setState("new"));
    return onLock(() => walletState().then(setState, () => setState("new")));
  }, []);
  const lockWaits = useAutoLock(state === "ready");
  const [storageNotice, closeStorageNotice] = useStorageNotice(state, fresh);
  useEffect(() => {
    if (state === "locked") setFresh(false);
  }, [state]);
  // Once unlocked, start loading Zama's encryption key (live only), so the first private action doesn't wait for it.
  useEffect(() => {
    if (state === "ready") void getSnap().then((s) => s.prewarm?.());
  }, [state]);
  if (state === null) return <div className="ob" aria-busy="true" />;
  if (state === "ready")
    return (
      <>
        {children}
        {lockWaits !== null && <AutoLockWaiting minutes={lockWaits} />}
        {storageNotice && lockWaits === null && <StorageNotice advice={storageNotice} close={closeStorageNotice} />}
      </>
    );
  return (
    <Flow
      key={state}
      initial={state}
      ready={async (justMade) => {
        await rememberUnlock();
        setFresh(justMade);
        setState("ready");
      }}
    />
  );
}
