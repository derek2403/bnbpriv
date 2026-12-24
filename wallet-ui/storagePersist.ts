// Keeping the wallet on this device. The encrypted wallet lives in this browser's local storage (snap.ts
// browserStore), and some browsers drop it: Safari with Block All Cookies or an old private window refuses to store
// anything, a private window forgets everything when it closes, and Safari clears a site's data after 7 days without a
// visit unless the site is on the Home Screen. Then the next visit asks for the recovery phrase again.
//
// - After a wallet is created or restored, and once per session on later starts while a wallet exists, this asks the
//   browser to keep the site's storage (navigator.storage.persist), when it isn't kept already.
// - It tells the UI when this browser won't keep the wallet: storage refuses a write, or the keep request was refused
//   in what looks like a private window. A refusal alone says nothing: Chrome refuses sites you haven't used much.
// - On an iPhone or iPad in the browser (not opened from the Home Screen), with the storage not kept, it suggests
//   adding SNAP! to the Home Screen.
//
// The decision (storageAdvice) is pure and unit-tested (utils/test/storage-persist.test.ts). The browser checks never
// throw and never hold up the screen: they run after the wallet is shown.

/** What this browser says about keeping the wallet. */
export type StorageFacts = {
  /** Local storage took a write and gave it back. */
  storageWorks: boolean;
  /** The site's storage is kept (true), may be cleared (false), or the browser can't say (null). */
  persisted: boolean | null;
  /** Best effort: this looks like a private window (its storage goes when it closes). */
  ephemeral: boolean;
  /** An iPhone or iPad (every browser there is Safari's engine, with Safari's storage rules). */
  ios: boolean;
  /** Opened from the Home Screen (display-mode standalone), not in a browser tab. */
  standalone: boolean;
};

/**
 * "wont-keep": this browser won't remember the wallet (the calm notice after create or restore). "home-screen": an
 * iPhone or iPad tab whose storage may be cleared (the softer Home Screen tip). "ok": nothing to say.
 */
export type StorageAdvice = "wont-keep" | "home-screen" | "ok";

export function storageAdvice(f: StorageFacts): StorageAdvice {
  if (!f.storageWorks) return "wont-keep";
  // A refused (or unsupported) keep request only counts in what looks like a private window: Chrome refuses
  // persistence to sites with little engagement, and those keep their data fine.
  if (f.persisted !== true && f.ephemeral) return "wont-keep";
  if (f.persisted !== true && f.ios && !f.standalone) return "home-screen";
  return "ok";
}

/** The notice's words (shown right after create or restore, and on the welcome screen when storage refuses writes). */
export const WONT_KEEP_TEXT =
  "This browser won't remember your wallet. You'll need your recovery phrase next time. Turn off Private Browsing, or add SNAP! to your Home Screen.";
/** The softer tip for an iPhone or iPad tab. */
export const HOME_SCREEN_TEXT =
  "This browser can clear this site's data, wallet included, after 7 days without a visit. Add SNAP! to your Home Screen (Share, then Add to Home Screen) to keep it.";

/**
 * The error a private window gives when asked for its file storage: Safari's ("unknown transient reason") and
 * Firefox's ("Security error when calling GetDirectory"). Anything else (or no error) says nothing.
 */
export function privateWindowError(message: string): boolean {
  return /unknown transient reason|security error when calling getdirectory/i.test(message);
}

// ---- Browser checks (never throw) ------------------------------------------------------------------------------------

const TEST_KEY = "snap-storage-test";
/** When the browser last refused to keep the storage: a later start asks again only a day after (Firefox asks the user). */
const DENIED_KEY = "snap-persist-denied-at";
/** Set in this tab once a later start has asked, so a reload doesn't ask again. */
const ASKED_KEY = "snap-persist-asked";
const ASK_AGAIN_MS = 24 * 60 * 60_000;
const CHECK_TIMEOUT_MS = 3_000;

/** Writes, reads back and removes a test value. False when local storage throws or loses it. */
export function localStorageWorks(): boolean {
  try {
    const value = String(Math.random());
    localStorage.setItem(TEST_KEY, value);
    const back = localStorage.getItem(TEST_KEY);
    localStorage.removeItem(TEST_KEY);
    return back === value;
  } catch {
    return false;
  }
}

function within<T>(work: Promise<T>, fallback: T): Promise<T> {
  return Promise.race([work.catch(() => fallback), new Promise<T>((done) => setTimeout(() => done(fallback), CHECK_TIMEOUT_MS))]);
}

function storageManager(): StorageManager | undefined {
  try {
    return typeof navigator !== "undefined" ? navigator.storage : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a later start may ask: not yet in this tab, and not refused in the last day. */
function mayAskAgain(): boolean {
  try {
    if (sessionStorage.getItem(ASKED_KEY)) return false;
    sessionStorage.setItem(ASKED_KEY, "1");
  } catch {}
  try {
    const denied = Number(localStorage.getItem(DENIED_KEY) ?? 0);
    return !(denied > 0 && Date.now() - denied < ASK_AGAIN_MS);
  } catch {
    return true;
  }
}

/** Asks to keep the site's storage when it isn't kept yet. `force`: right after create or restore. */
async function requestPersist(force: boolean): Promise<boolean | null> {
  const storage = storageManager();
  if (typeof storage?.persisted !== "function") return null;
  const kept = await within(storage.persisted(), null);
  if (kept !== false) return kept;
  if (typeof storage.persist !== "function" || !(force || mayAskAgain())) return false;
  const granted = await within(storage.persist(), null);
  try {
    if (granted === false) localStorage.setItem(DENIED_KEY, String(Date.now()));
    else if (granted) localStorage.removeItem(DENIED_KEY);
  } catch {}
  return granted ?? false;
}

/** Best effort: a private window refuses its file storage with a telltale error (see privateWindowError). */
async function looksEphemeral(): Promise<boolean> {
  const storage = storageManager();
  if (typeof storage?.getDirectory !== "function") return false;
  const probe = storage.getDirectory().then(
    () => false,
    (e: unknown) => privateWindowError(e instanceof Error ? e.message : String(e)),
  );
  return within(probe, false);
}

function isIos(): boolean {
  try {
    const ua = navigator.userAgent;
    // iPadOS Safari presents itself as a Mac; a Mac has no touch screen.
    return /iPad|iPhone|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  } catch {
    return false;
  }
}

function isStandalone(): boolean {
  try {
    if ((navigator as Navigator & { standalone?: boolean }).standalone === true) return true;
    return typeof matchMedia === "function" && matchMedia("(display-mode: standalone)").matches;
  } catch {
    return false;
  }
}

async function check(force: boolean): Promise<StorageFacts> {
  const storageWorks = localStorageWorks();
  const persisted = await requestPersist(force);
  const ephemeral = persisted === true ? false : await looksEphemeral();
  return { storageWorks, persisted, ephemeral, ios: isIos(), standalone: isStandalone() };
}

let current: Promise<StorageFacts> | undefined;

/**
 * Asks the browser to keep the wallet, and says what it found. Once per page; `fresh` (a wallet was just created or
 * restored) asks again regardless. Never rejects.
 */
export function keepOnDevice(fresh = false): Promise<StorageFacts> {
  if (current && !fresh) return current;
  current = check(fresh).catch(() => ({ storageWorks: true, persisted: null, ephemeral: false, ios: false, standalone: false }));
  return current;
}

/** The advice from the last check (running one if none ran yet). Never rejects. */
export async function currentAdvice(): Promise<StorageAdvice> {
  return storageAdvice(await keepOnDevice());
}

const TIP_SEEN_KEY = "snap-home-screen-tip";
/** The Home Screen tip shows once after a create or restore; Profile > Security keeps it. */
export function homeScreenTipSeen(): boolean {
  try {
    return localStorage.getItem(TIP_SEEN_KEY) === "1";
  } catch {
    return false;
  }
}
export function markHomeScreenTipSeen() {
  try {
    localStorage.setItem(TIP_SEEN_KEY, "1");
  } catch {}
}
