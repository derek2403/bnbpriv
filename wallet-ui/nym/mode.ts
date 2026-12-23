// The network mode (Profile > Privacy > Network privacy): Balanced (the default), Maximum or Fast. The rule itself is
// utils/src/routing.ts: every request has a route class (public, main, account), and the mode says which classes go
// direct and which through the Nym mixnet:
//
//   Balanced  public direct · main account direct · accounts through Nym  ("Nym where it protects you")
//   Maximum   everything through Nym
//   Fast      no Nym (the user's RPC provider can link their accounts to them)
//
// Kept on this device in localStorage["snap-network-mode"]. The routed fetch (routedFetch.ts) and the core read it on
// every request, so a switch applies at once, unless the page's connection policy (a meta CSP, which can only be
// tightened) has to change: then the page reloads, and the wallet stays unlocked (the session token is in
// sessionStorage). This file has no network and no heavy imports: the UI reads it before the Nym client loads.
import { DEFAULT_NETWORK_MODE, isNetworkMode, migrateNetworkMode, switchNeedsReload, type NetworkMode } from "@snap/utils/mock";

import { resetRouteCounts } from "./routeLog";
import { createStore } from "./store";

export const MODE_KEY = "snap-network-mode";
/** The old switches: "snap-nym" = "off" was the one explicit opt-out; "snap-fast-mode" = "1" is part of Balanced now. */
const OLD_NYM_KEY = "snap-nym";
const OLD_FAST_KEY = "snap-fast-mode";
/** Set when an existing wallet was moved to Balanced from the old Nym switch: the notice (NetworkBanner) shows once. */
const NOTICE_KEY = "snap-network-mode-notice";

const store = createStore<NetworkMode | undefined>(undefined);

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** Whether this browser already holds a wallet (its encrypted records are under "snap-wallet:"). */
function hasWallet(): boolean {
  try {
    for (let i = 0; i < localStorage.length; i++) if (localStorage.key(i)?.startsWith("snap-wallet:")) return true;
  } catch {}
  return false;
}

/**
 * The current mode. The first call on a device migrates the old keys once (migrateNetworkMode): "snap-nym" = "off" →
 * Fast, everything else → Balanced; nobody lands in Maximum without choosing it. On the server: the default.
 */
export function networkMode(): NetworkMode {
  const known = store.get();
  if (known) return known;
  if (typeof window === "undefined") return DEFAULT_NETWORK_MODE;
  const stored = readStorage(MODE_KEY);
  const nym = readStorage(OLD_NYM_KEY);
  const fast = readStorage(OLD_FAST_KEY);
  const mode = migrateNetworkMode({ mode: stored, nym, fast });
  try {
    if (stored !== mode) {
      localStorage.setItem(MODE_KEY, mode);
      // An existing wallet that had Nym on (the old default) now has Balanced: say what changed, once.
      if (!isNetworkMode(stored) && mode === "balanced" && hasWallet()) localStorage.setItem(NOTICE_KEY, "1");
    }
    localStorage.removeItem(OLD_NYM_KEY);
    localStorage.removeItem(OLD_FAST_KEY);
  } catch {}
  store.set(mode);
  return mode;
}

// Migrate as soon as the page loads, before a wallet can be created or restored on it: a wallet made on this page is
// new, not an existing one moved to Balanced, so it gets no notice.
if (typeof window !== "undefined") networkMode();

/** For useSyncExternalStore (nym/hooks.ts useNetworkMode). */
export function subscribeNetworkMode(listener: () => void): () => void {
  ensureCrossTab();
  return store.subscribe(listener);
}

// ---- The connection policy this page installed ---------------------------------------------------------------------

interface Policy {
  mode: NetworkMode;
  /** Hosts the policy lets the page reach directly (Balanced). Empty for Maximum; Fast installs none. */
  hosts: ReadonlySet<string>;
}
let policy: Policy | undefined;

/** Called by wallet-ui/snap.ts each time it installs a policy (and with "fast" when it installs none). */
export function notePolicy(mode: NetworkMode, hosts: Iterable<string> = []) {
  const set = new Set([...hosts].map((h) => h.toLowerCase()));
  // A meta CSP can only be added: the page keeps the tightest one it was given.
  if (policy && policy.mode !== "fast") {
    if (mode === "fast") return;
    policy = { mode, hosts: new Set([...policy.hosts].filter((h) => set.has(h))) };
    return;
  }
  policy = { mode, hosts: set };
}

/** The mode whose connection policy this page installed; undefined before any (demo mode, or still loading). */
export const loadedPolicy = (): NetworkMode | undefined => policy?.mode;

/**
 * Whether the page's policy lets a direct request reach `host`. Fast (or no policy yet): any host. A host the policy
 * doesn't list (an RPC URL saved after the page loaded, say) goes through Nym instead (routedFetch.ts).
 */
export function directAllowed(host: string): boolean {
  if (!policy || policy.mode === "fast") return true;
  return policy.hosts.has(host.toLowerCase());
}

// ---- Switching -------------------------------------------------------------------------------------------------------

/** Requests that may change something still waiting for their answer, by route taken (routedFetch.ts counts them). */
export const writesInFlight = { mixnet: 0, direct: 0 };

/** Whether the mode can change right now: not while a transaction (or another write) is still being sent. */
export function canSwitchNow(): { ok: true } | { ok: false; reason: string } {
  if (writesInFlight.mixnet > 0 || writesInFlight.direct > 0) return { ok: false, reason: "Wait until the transaction being sent has gone out." };
  return { ok: true };
}

/** Whether switching to `next` reloads this page (its connection policy has to change). */
export function switchReloads(next: NetworkMode): boolean {
  const loaded = loadedPolicy();
  return loaded !== undefined && switchNeedsReload(loaded, next);
}

const applied = new Set<(next: NetworkMode, previous: NetworkMode) => void>();
/** Runs after a switch that applies without a reload (snap.ts: installs the tighter policy, opens the tunnel). */
export function onModeApplied(handler: (next: NetworkMode, previous: NetworkMode) => void): () => void {
  applied.add(handler);
  return () => void applied.delete(handler);
}

/**
 * Saves `next`. When this page's policy can't take it, reloads ("reload"); otherwise applies it at once ("applied"):
 * routing reads the mode per request, and snap.ts installs the tighter policy and opens the tunnel when needed.
 */
export function setNetworkMode(next: NetworkMode): "applied" | "reload" {
  const previous = networkMode();
  try {
    localStorage.setItem(MODE_KEY, next);
    localStorage.removeItem(OLD_NYM_KEY);
    localStorage.removeItem(OLD_FAST_KEY);
    localStorage.removeItem(NOTICE_KEY);
  } catch {}
  noticeStore.set(false);
  if (switchReloads(next)) {
    location.reload();
    return "reload";
  }
  store.set(next);
  if (previous !== next) resetRouteCounts();
  if (previous !== next)
    for (const handler of [...applied]) {
      try {
        handler(next, previous);
      } catch {}
    }
  return "applied";
}

// Another tab switched: follow it when this page's policy allows it without a reload; otherwise keep this page's mode
// until it is next loaded (never route more directly than the policy this page was loaded with).
let crossTab = false;
function ensureCrossTab() {
  if (crossTab || typeof window === "undefined") return;
  crossTab = true;
  window.addEventListener("storage", (e) => {
    if (e.key === NOTICE_KEY) noticeStore.set(e.newValue === "1");
    if (e.key !== MODE_KEY || !isNetworkMode(e.newValue)) return;
    const previous = networkMode();
    if (e.newValue === previous || switchReloads(e.newValue)) return;
    store.set(e.newValue);
    resetRouteCounts();
    for (const handler of [...applied]) {
      try {
        handler(e.newValue, previous);
      } catch {}
    }
  });
}

// ---- The one-time notice after the migration -----------------------------------------------------------------------

const noticeStore = createStore<boolean | undefined>(undefined);
/**
 * The "Network privacy is now Balanced" notice is waiting to be seen (NetworkBanner): only while the mode still is
 * Balanced (a user who has since chosen another mode knows).
 */
export function modeNoticePending(): boolean {
  if (typeof window === "undefined") return false;
  if (networkMode() !== "balanced") return false; // migrates first, which may set it
  const known = noticeStore.get();
  if (known !== undefined) return known;
  const pending = readStorage(NOTICE_KEY) === "1";
  noticeStore.set(pending);
  return pending;
}
export function dismissModeNotice() {
  try {
    localStorage.removeItem(NOTICE_KEY);
  } catch {}
  noticeStore.set(false);
}
export function subscribeModeNotice(listener: () => void): () => void {
  ensureCrossTab();
  return noticeStore.subscribe(listener);
}
