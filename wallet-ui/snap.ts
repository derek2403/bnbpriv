// The wallet UI's link to the SNAP! wallet core (@snap/utils). By default it runs live on BNB testnet: real keys
// (a recovery phrase, encrypted with the passcode and kept in this browser), real encrypted balances through Zama,
// and the SNAP! backend at api.snapwallet.xyz. Demo mode, chosen in Profile, keeps the same keys but shows sample
// balances, sub-wallets and positions instead.
import { createMockSnap, parseAmount, type AssetSymbol, type Balance, type KeyValueStore, type Progress, type SignIntent, type Snap } from "@snap/utils/mock";
import { isAddress } from "viem";

import { confirmRequest } from "./ConfirmSheet";
import { tokens, type Account } from "./data";
import { autoGasEnabled, mainFeePayer } from "./gas";
import { checkOutgoing, recordSpend, worthOf } from "./limits";
import { isAsset } from "./stocks";

/** The encrypted wallet lives in this browser's storage, so it survives a reload; it unlocks with the passcode. */
const browserStore: KeyValueStore = {
  async get(key) {
    return localStorage.getItem(`snap-wallet:${key}`);
  },
  async set(key, value) {
    localStorage.setItem(`snap-wallet:${key}`, value);
  },
  async delete(key) {
    localStorage.removeItem(`snap-wallet:${key}`);
  },
};

/** BNB testnet, and the SNAP! backend (activity index, relay withdrawals, sponsored sweeps, test tokens). */
export const BACKEND_URL = "https://api.snapwallet.xyz";
export const RPC_URL = "https://bsc-testnet-rpc.publicnode.com";

export type CoreMode = "live" | "demo";
const MODE_KEY = "snap-core-mode";
/** Live on BNB testnet unless demo mode was chosen on this device. */
export function coreMode(): CoreMode {
  try {
    return localStorage.getItem(MODE_KEY) === "demo" ? "demo" : "live";
  } catch {
    return "live";
  }
}
/** Switching cores reloads the page, so nothing from the other core lingers. */
export function setCoreMode(mode: CoreMode) {
  try {
    localStorage.setItem(MODE_KEY, mode);
  } catch {}
  location.reload();
}

// Network privacy: in live mode every request to another host goes through the Nym mixnet (wallet-ui/nym), and a
// Content-Security-Policy forbids the page any direct connection, so nothing can fall back to the clearnet. This
// works the same in the extension's side panel: Chrome lets an extension page start blob: workers (mix-fetch's
// included) under its MV3 policy, and enforces the meta policy below on the page and on those workers (apps/ext).
const NYM_KEY = "snap-nym";
/** In any browser page, the extension included; never on the server. */
export const nymAvailable = () => typeof document !== "undefined";
export function nymEnabled(): boolean {
  if (coreMode() !== "live" || !nymAvailable()) return false;
  try {
    return localStorage.getItem(NYM_KEY) !== "off";
  } catch {
    return true;
  }
}
/** Turning the mixnet on or off reloads the page: its security policy can only be added, never removed. */
export function setNymEnabled(on: boolean) {
  try {
    localStorage.setItem(NYM_KEY, on ? "on" : "off");
  } catch {}
  location.reload();
}
/** Allow connections only to this origin and Nym (the directory, and the entry gateway over WebSocket). */
function lockToMixnet(fastMode: boolean) {
  const meta = document.createElement("meta");
  meta.httpEquiv = "Content-Security-Policy";
  meta.content = `connect-src 'self' data: blob: https://validator.nymtech.net wss:${fastMode ? " https://relayer.testnet.zama.org" : ""}`;
  document.head.prepend(meta);
}

/** The fetch the live core uses: through the mixnet when network privacy is on. */
async function networkFetch(): Promise<typeof fetch | undefined> {
  if (!nymEnabled()) return undefined;
  const nym = await import("./nym");
  lockToMixnet(nym.isFastMode());
  nym.installGlobalFetch(); // the Zama SDK uses the global fetch
  nym.registerHost(new URL(BACKEND_URL).host, "backend");
  // Zama's 4.6 MB key and CRS, mirrored on this origin when the app was built: far faster than the mixnet. The SDK
  // still checks them against the on-chain digests. Files not in the mirror (after a key rotation) go through Nym.
  try {
    const res = await fetch("/zama-keys/manifest.json");
    if (res.ok) {
      const mirror = (await res.json()) as { host: string; paths: string[] };
      nym.mirrorHost(mirror.host, "/zama-keys", mirror.paths);
    }
  } catch {}
  void nym
    .ensureTunnel()
    .then(() => nym.warmHosts([...nym.WARM_TARGETS, `${BACKEND_URL}/health`]))
    .catch(() => nym.reconnectIfFailed(3));
  return nym.routedFetch;
}

/**
 * SnapConfig.autoGas: this device's "Cover network fees automatically" switch (Profile > Gas account, gas.ts), read by
 * the core before each transaction, so turning it off applies at once. On by default.
 */
const autoGas = autoGasEnabled;

let snap: Promise<Snap> | undefined;
/**
 * The core. Its keys may be locked: the onboarding gate (Onboarding.tsx) only shows the wallet once unlocked. The live
 * core (with Zama's SDK, about 7.5 MB) loads only when used, so demo mode stays light. In both, the confirmation
 * sheet (ConfirmSheet.tsx) is the core's confirm hook: nothing is signed until the user confirms it there.
 */
export function getSnap(): Promise<Snap> {
  snap ??=
    coreMode() === "demo"
      ? Promise.resolve(createMockSnap({ storage: browserStore, confirm: confirmRequest, autoGas }))
      : (async () => {
          const fetch = await networkFetch();
          const { createSnap } = await import("@snap/utils");
          const core = createSnap({
            mode: "live",
            storage: browserStore,
            rpcUrl: RPC_URL,
            backendUrl: BACKEND_URL,
            fetch,
            confirm: confirmRequest,
            autoGas,
            // BNB testnet has very few users, so a relay batch almost never holds 3 different people and a transfer
            // to a sub-wallet waited without end (the UX audit saw 11 minutes and counting). With 1, the relay still
            // pools each transfer with the backend's cover deposits and waits its random delay, but no longer waits
            // for strangers. The screens say the crowd is small (SmallCrowd.tsx). Mainnet must keep the default, 3.
            relayMinCrowd: 1,
          });
          // Fast mode sends only the main account's encryption proofs direct, never a sub-wallet's (nym/routedFetch.ts).
          if (fetch) (await import("./nym")).setFastModeAccount(() => (core.keys.isUnlocked() ? core.keys.address() : undefined));
          return core;
        })();
  return snap;
}

// Auto-lock: how long the wallet stays open without the passcode, across reloads and while idle. 0 means it asks
// every time it's opened. The core keeps the phrase sealed with a random key; that key is kept here, in this tab's
// session storage only: a reload (or the mixnet reconnect) stays unlocked, but a new tab, a reopened browser or a copy
// of the browser profile doesn't get the key, so the sealed phrase in local storage is useless without the passcode.
const AUTOLOCK_KEY = "snap-autolock-minutes";
const TOKEN_KEY = "snap-unlock-token";
export const AUTOLOCK_CHOICES = [0, 5, 15, 60, 240, 1440] as const;
export function autoLockMinutes(): number {
  try {
    const v = Number(localStorage.getItem(AUTOLOCK_KEY) ?? 15);
    return (AUTOLOCK_CHOICES as readonly number[]).includes(v) ? v : 15;
  } catch {
    return 15;
  }
}
/** Remembers the unlocked wallet for the auto-lock time, if one is set. Call after any unlock. */
export async function rememberUnlock() {
  const s = await getSnap();
  const minutes = autoLockMinutes();
  try {
    if (minutes > 0 && s.keys.isUnlocked()) sessionStorage.setItem(TOKEN_KEY, await s.keys.rememberSession(minutes * 60_000));
    else {
      sessionStorage.removeItem(TOKEN_KEY);
      await s.keys.forgetSession();
    }
  } catch {}
}
export async function setAutoLock(minutes: number) {
  try {
    localStorage.setItem(AUTOLOCK_KEY, String(minutes));
  } catch {}
  await rememberUnlock();
}
/** While the wallet is in use, push the remembered session's expiry forward. */
export async function stillActive() {
  const minutes = autoLockMinutes();
  if (minutes > 0) await (await getSnap()).keys.extendSession(minutes * 60_000);
}

export type WalletState = "new" | "locked" | "ready";
/** Whether this browser has no wallet yet, has one that is locked, or has one unlocked (or remembered). */
export async function walletState(): Promise<WalletState> {
  const s = await getSnap();
  if (s.keys.isUnlocked()) return "ready";
  if (!(await s.keys.hasWallet())) return "new";
  const token = (() => {
    try {
      localStorage.removeItem(TOKEN_KEY); // where older versions kept it
      return sessionStorage.getItem(TOKEN_KEY);
    } catch {
      return null;
    }
  })();
  if (token && (await s.keys.resumeSession(token))) return "ready";
  if (token) sessionStorage.removeItem(TOKEN_KEY);
  return "locked";
}

/**
 * Deletes what the UI kept on this device about the wallet, outside the core's encrypted records: contacts, spending
 * limits and what was spent (keyed by the main and sub-wallet addresses, so they would link them), and protection's
 * log. A browser holds one wallet, so all of it goes when the wallet is removed or replaced.
 */
export function forgetLocalData() {
  try {
    for (const key of Object.keys(localStorage)) if (/^snap-(contacts:|account-|protection-)/.test(key)) localStorage.removeItem(key);
  } catch {}
}

const LOCK_EVENT = "snap-wallet-locked";
/** Written when the user locks (or removes) the wallet, so its other open tabs lock too. */
const LOCKED_AT = "snap-locked-at";
/**
 * Locks the wallet (ending any remembered session); the gate hears it and shows the unlock screen. `everywhere`: the
 * user asked for it, so every open tab of the wallet locks as well. Auto-lock leaves that out: each tab counts its
 * own idle time, and an idle tab must not lock the one in use.
 */
export async function lockWallet(everywhere = false) {
  (await getSnap()).keys.lock();
  try {
    sessionStorage.removeItem(TOKEN_KEY);
    if (everywhere) localStorage.setItem(LOCKED_AT, String(Date.now()));
  } catch {}
  window.dispatchEvent(new Event(LOCK_EVENT));
}
export function onLock(handler: () => void) {
  // Another tab locked the wallet: lock this one's keys too, then the gate.
  const other = (e: StorageEvent) => {
    if (e.key === LOCKED_AT) void getSnap().then((s) => (s.keys.lock(), handler()));
  };
  window.addEventListener(LOCK_EVENT, handler);
  window.addEventListener("storage", other);
  return () => {
    window.removeEventListener(LOCK_EVENT, handler);
    window.removeEventListener("storage", other);
  };
}

/** What the core knows about each account the UI shows, by the account's displayed address. */
export interface AccountSource {
  kind: "main" | "sub-wallet";
  address: `0x${string}`;
  subWallet?: number;
  /** The protocol a sub-wallet was made for, e.g. "aster". */
  protocol?: string;
}
const sources = new Map<string, AccountSource>();
export const sourceOf = (account: Account) => sources.get(account.address);

const short = (address: string) => `${address.slice(0, 7)}…${address.slice(-5)}`;

/** The UI keeps a dollar value per token, in the order of `tokens`. */
function toValues(balances: Balance[]): number[] {
  const values = tokens.map(() => 0);
  for (const b of balances) {
    const i = tokens.findIndex((t) => t.symbol === b.asset);
    if (i >= 0 && b.usd) values[i] = (values[i] ?? 0) + b.usd;
  }
  return values;
}

/** The main account (private balances) followed by each sub-wallet, as the UI's accounts. */
/** The main account with nothing loaded yet: its real address at once, while balances decrypt. */
export async function emptyMainAccount(): Promise<Account[]> {
  const main = (await getSnap()).keys.address();
  sources.set(short(main), { kind: "main", address: main });
  return [{ name: "Main account", address: short(main), values: tokens.map(() => 0) }];
}

/** The balances from the last load, so screens like Send can show them at once (live decryption takes a while). */
const lastBalances: { main?: Balance[]; subs: Map<number, Balance[]> } = { subs: new Map() };
export function cachedBalances(source: AccountSource | undefined): Balance[] | undefined {
  if (!source) return undefined;
  return source.kind === "main" ? lastBalances.main : source.subWallet !== undefined ? lastBalances.subs.get(source.subWallet) : undefined;
}

// ---- Where Home's balances come from ------------------------------------------------------------------------------
// Live, the first read after a reload decrypts the private balance through the mixnet: a minute or more. Meanwhile
// Home shows the balances last read on this device (kept by the core, sealed in the wallet's local records) marked
// as updating, rather than "$0.00 · No assets", which reads as lost money.

/** none: nothing to show yet. last-known: the balances last read on this device, being read again. live: read now. */
export interface BalancesFreshness {
  state: "none" | "last-known" | "live";
  /** When the balances shown were read (ms since epoch). */
  savedAt?: number;
}
const NO_BALANCES: BalancesFreshness = { state: "none" };
let freshness: BalancesFreshness = NO_BALANCES;
const freshnessListeners = new Set<() => void>();
function setFreshness(next: BalancesFreshness) {
  freshness = next;
  for (const l of [...freshnessListeners]) l();
}
/** For useSyncExternalStore(subscribeFreshness, getFreshness, getServerFreshness). */
export const getFreshness = () => freshness;
export const getServerFreshness = () => NO_BALANCES;
export function subscribeFreshness(listener: () => void) {
  freshnessListeners.add(listener);
  return () => void freshnessListeners.delete(listener);
}
/** A newly opened wallet starts with nothing read (another wallet may have been open before the lock). */
export function resetFreshness() {
  setFreshness(NO_BALANCES);
}

/** The part of the live core's sealed cache (utils/src/live/stateCache.ts) this file uses; absent in demo mode. */
interface SealedCache {
  get<T>(kind: "panel", key: string): Promise<{ value: T; savedAt: number } | undefined>;
  set(kind: "panel", key: string, value: unknown, owner?: string): Promise<void>;
  owner?(): string | undefined;
}
const sealedCache = (snap: Snap) => (snap as unknown as { cache?: SealedCache }).cache;

/** Home's sub-wallets and prices as last read, kept beside the core's lastKnown() of the main account's balances. */
interface HomeSnapshot {
  subs: { index: number; label: string; address: `0x${string}`; protocol?: string; balances: Balance[] }[];
  prices: Partial<Record<AssetSymbol, number>>;
}
const HOME_KEY = "home-accounts";
let savedHome = "";

function applyPrices(prices: Partial<Record<AssetSymbol, number>>) {
  // The UI turns dollar values back into amounts with each token's price: use the chain's prices, not the samples.
  for (const t of tokens) {
    const price = prices[t.symbol as AssetSymbol];
    if (price) t.price = price;
  }
}

/**
 * Live: the accounts as last read on this device, at once and without the network, or undefined when there is no
 * such read (a new device, demo mode) or the live read already answered. Marks the balances "last-known".
 */
export async function lastKnownAccounts(): Promise<Account[] | undefined> {
  if (coreMode() !== "live") return undefined;
  const snap = await getSnap();
  const balances = snap.balances as typeof snap.balances & { lastKnown?: () => Promise<{ balances: Balance[]; savedAt: number } | null> };
  const known = await balances.lastKnown?.().catch(() => null);
  if (!known?.balances) return undefined;
  const home = await sealedCache(snap)
    ?.get<HomeSnapshot>("panel", HOME_KEY)
    .catch(() => undefined);
  if (freshness.state === "live") return undefined;
  if (home?.value.prices) applyPrices(home.value.prices);
  const main = snap.keys.address();
  const accounts: Account[] = [{ name: "Main account", address: short(main), values: toValues(known.balances) }];
  sources.set(short(main), { kind: "main", address: main });
  for (const w of home?.value.subs ?? []) {
    accounts.push({ name: w.label, address: short(w.address), values: toValues(w.balances) });
    sources.set(short(w.address), { kind: "sub-wallet", address: w.address, subWallet: w.index, protocol: w.protocol });
  }
  setFreshness({ state: "last-known", savedAt: known.savedAt });
  return accounts;
}

export async function loadAccounts(): Promise<Account[]> {
  const snap = await getSnap();
  const owner = sealedCache(snap)?.owner?.();
  const [balances, subWallets, prices] = await Promise.all([snap.balances.private(), snap.subWallets.list(), snap.balances.prices()]);
  applyPrices(prices);
  const main = snap.keys.address();
  lastBalances.main = balances;
  for (const w of subWallets) lastBalances.subs.set(w.index, w.balances);
  const accounts: Account[] = [{ name: "Main account", address: short(main), values: toValues(balances) }];
  sources.set(short(main), { kind: "main", address: main });
  for (const w of subWallets) {
    accounts.push({ name: w.label, address: short(w.address), values: toValues(w.balances) });
    sources.set(short(w.address), { kind: "sub-wallet", address: w.address, subWallet: w.index, protocol: w.protocol });
  }
  setFreshness({ state: "live", savedAt: Date.now() });
  // Kept sealed for the next reload (the core keeps the main account's balances itself), only when it changed.
  const home: HomeSnapshot = {
    subs: subWallets.map((w) => ({ index: w.index, label: w.label, address: w.address, protocol: w.protocol, balances: w.balances })),
    prices,
  };
  const text = JSON.stringify(home, (_, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
  if (text !== savedHome) {
    savedHome = text;
    void sealedCache(snap)
      ?.set("panel", HOME_KEY, home, owner)
      .catch(() => undefined);
  }
  return accounts;
}

/** Assets the core can send privately from the main account. */
export const sendable = (symbol: string): symbol is AssetSymbol => isAsset(symbol);

/** What a private send does, for the confirmation sheet. `toName`: the contact's name, if the address is saved. */
export function sendIntent(symbol: AssetSymbol, to: string, amount: string, toName?: string): SignIntent {
  return {
    title: `Send ${amount} ${symbol}`,
    rows: [
      { label: "To", value: toName ? `${toName} · ${to}` : to },
      { label: "Amount", value: `${amount} ${symbol}` },
      { label: "From", value: "Your main account" },
    ],
    private: ["The amount: only you and the recipient can read it"],
    public: ["Your main address, as the sender", "The recipient's address", "That a transfer happened, and when"],
    // When the core knows in time that the gas account pays, the sheet says so itself (ConfirmSheet's feeText).
    feePayer: mainFeePayer(),
    steps: [{ label: "Send", functionName: "confidentialTransfer" }],
  };
}

/**
 * A private send from the main account through the core. Progress: encrypting, signing, sending, confirming. The
 * confirmation sheet shows `intent` (a plain one when none is given); cancelling it throws UserRejectedError.
 */
export async function sendPrivately(symbol: AssetSymbol, to: string, amount: string, onProgress: (p: Progress) => void, intent?: SignIntent) {
  const address = to.trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error("Enter a full 0x address");
  // Mixed capitals are a checksum: a typo in them is refused, never quietly "fixed".
  if (!isAddress(address, { strict: true })) throw new Error("This address has a typo: its capital letters don't match. Check it and paste it again.");
  const snap = await getSnap();
  const main = snap.keys.address();
  const value = parseAmount(amount);
  const dollars = worthOf(value, (await snap.balances.prices())[symbol]);
  checkOutgoing(main, dollars);
  const result = await snap.payments.send(symbol, address as `0x${string}`, value, { onProgress, intent: intent ?? sendIntent(symbol, address, amount) });
  recordSpend(main, dollars);
  return result;
}
