// The wallet UI's link to the SNAP! wallet core (@snap/utils). By default it runs live on BNB testnet: real keys
// (a recovery phrase, encrypted with the passcode and kept in this browser), real encrypted balances through Zama,
// and the SNAP! backend at api.snapwallet.xyz. Demo mode, chosen in Profile, keeps the same keys but shows sample
// balances, sub-wallets and positions instead.
import { createMockSnap, normalizeRpcUrl, parseAmount, PREBSC_RPC_URL, rpcUrlProblem, type AssetSymbol, type Balance, type KeyValueStore, type Progress, type SignIntent, type Snap } from "@snap/utils/mock";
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
/** The first public BNB testnet node the core uses (utils/src/rpc.ts), for the UI's own few RPC reads. */
export const RPC_URL = PREBSC_RPC_URL;

// ---- Your own RPC (Profile > Advanced) ------------------------------------------------------------------------------
// An https endpoint from Alchemy, NodeReal or another provider, tried first for every call but event logs, with the
// public nodes after it (utils/src/rpc.ts). Kept in this browser only: it holds the user's API key, so it is only ever
// sent to its own host (through the mixnet when network privacy is on), never logged (the route log shows the path as
// "/••••", nym/hosts.ts), and shown masked once saved. The core reads it on every request: saving applies at once.
const OWN_RPC_KEY = "snap-own-rpc";
const OWN_RPC_EVENT = "snap-own-rpc";
export function ownRpcUrl(): string | undefined {
  try {
    const url = localStorage.getItem(OWN_RPC_KEY);
    return url && !rpcUrlProblem(url) ? url : undefined;
  } catch {
    return undefined;
  }
}
/** Saves (or with null removes) the user's own RPC URL. Throws with a plain reason when the URL can't be used. */
export function setOwnRpcUrl(url: string | null) {
  if (url !== null) {
    const problem = rpcUrlProblem(url);
    if (problem) throw new Error(problem);
    markRpcHost(url);
  }
  try {
    if (url === null) localStorage.removeItem(OWN_RPC_KEY);
    else localStorage.setItem(OWN_RPC_KEY, normalizeRpcUrl(url));
  } catch {}
  window.dispatchEvent(new Event(OWN_RPC_EVENT));
}
export function subscribeOwnRpc(update: () => void) {
  const onStorage = (e: StorageEvent) => e.key === OWN_RPC_KEY && update();
  window.addEventListener("storage", onStorage);
  window.addEventListener(OWN_RPC_EVENT, update);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(OWN_RPC_EVENT, update);
  };
}

/** The Nym module once network privacy loaded it, so the own RPC's host is marked before any request goes to it. */
let nymModule: typeof import("./nym") | undefined;
/** Marks the host as a blockchain RPC for the route log (which then hides its path, where the API key is). */
function markRpcHost(url: string) {
  try {
    nymModule?.registerHost(new URL(url.trim()).host, "rpc");
  } catch {}
}

export type RpcTest = { ok: true; ms: number } | { ok: false; error: string };
/**
 * Asks `url` for its chain id the way the wallet will use it (through the mixnet when network privacy is on) and
 * checks it is BNB testnet (97). Nothing but eth_chainId is sent, and only to that host.
 */
export async function testRpcUrl(url: string): Promise<RpcTest> {
  const problem = rpcUrlProblem(url);
  if (problem) return { ok: false, error: problem };
  const target = normalizeRpcUrl(url);
  let send: typeof fetch = (input, init) => fetch(input, init);
  if (coreMode() === "live" && nymEnabled()) {
    const nym = (nymModule ??= await import("./nym"));
    markRpcHost(target);
    try {
      await nym.ensureTunnel(); // the time below is the provider's, not the mixnet connecting
    } catch (e) {
      return { ok: false, error: `The mixnet isn't connected, so it couldn't be asked: ${e instanceof Error ? e.message : String(e)}` };
    }
    send = nym.routedFetch;
  }
  const t0 = performance.now();
  try {
    const res = await send(target, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      signal: AbortSignal.timeout(45_000),
    });
    const ms = Math.round(performance.now() - t0);
    if (res.status === 401 || res.status === 403) return { ok: false, error: `It refused the request (HTTP ${res.status}). Check the API key in the URL, and that BNB testnet is enabled for it.` };
    if (!res.ok) return { ok: false, error: `It answered HTTP ${res.status}. Check the URL.` };
    const body = (await res.json().catch(() => null)) as { result?: unknown; error?: { message?: unknown } } | null;
    if (!body) return { ok: false, error: "It didn't answer like a blockchain RPC. Check the URL." };
    if (body.error) return { ok: false, error: `It answered with an error: ${String(body.error.message ?? "unknown").slice(0, 160)}` };
    const id = typeof body.result === "string" ? Number.parseInt(body.result, 16) : NaN;
    if (id !== 97) return { ok: false, error: Number.isNaN(id) ? "It didn't say which chain it serves. Check the URL." : `It serves chain ${id}, not BNB Smart Chain testnet (97). Use the BNB testnet endpoint.` };
    return { ok: true, ms };
  } catch (e) {
    const name = e instanceof Error ? e.name : "";
    if (name === "TimeoutError" || name === "AbortError") return { ok: false, error: "It didn't answer within 45 seconds." };
    // Not the error's own text: it may repeat the URL, and with it the API key.
    return { ok: false, error: "It couldn't be reached. Check the URL, and that the provider allows requests from a browser." };
  }
}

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
  const nym = (nymModule = await import("./nym"));
  lockToMixnet(nym.isFastMode());
  nym.installGlobalFetch(); // the Zama SDK uses the global fetch
  nym.registerHost(new URL(BACKEND_URL).host, "backend");
  const own = ownRpcUrl();
  if (own) {
    markRpcHost(own);
    // The core asks it first: opened as soon as the tunnel connects, with the hosts below (eth_chainId names no address).
    nym.warmOnConnect({ url: own, init: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) } });
  }
  // Connecting also opens connections to the hosts the wallet asks first (nym/tunnel.ts WARM_TARGETS: the first public
  // RPC node, Zama's, the backend). Started before the mirror's manifest is read below, which only Zama's key reads need.
  void nym.ensureTunnel().catch(() => nym.reconnectIfFailed(3));
  // Zama's 4.6 MB key and CRS, mirrored on this origin when the app was built: far faster than the mixnet. The SDK
  // still checks them against the on-chain digests. Files not in the mirror (after a key rotation) go through Nym.
  try {
    const res = await fetch("/zama-keys/manifest.json");
    if (res.ok) {
      const mirror = (await res.json()) as { host: string; paths: string[] };
      nym.mirrorHost(mirror.host, "/zama-keys", mirror.paths);
    }
  } catch {}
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
            // The user's own RPC when set (read on every request), else the public BNB testnet nodes.
            rpcUrl: ownRpcUrl,
            // RPC timeouts count from when the tunnel is up, not while it connects.
            networkReady: fetch ? async () => void (await (nymModule ??= await import("./nym")).ensureTunnel()) : undefined,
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
  subs: { index: number; label: string; address: `0x${string}`; protocol?: string; balances: Balance[]; unread?: boolean }[];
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
  if (home?.value && !lastHome) lastHome = home.value;
  for (const w of home?.value.subs ?? []) {
    const account: Account = { name: w.label, address: short(w.address), values: toValues(w.balances) };
    accounts.push(w.unread ? ({ ...account, unread: true } as Account) : account);
    sources.set(short(w.address), { kind: "sub-wallet", address: w.address, subWallet: w.index, protocol: w.protocol });
  }
  setFreshness({ state: "last-known", savedAt: known.savedAt });
  return accounts;
}

/** A sub-wallet as the live core lists it: `balancesError` when its balances couldn't be read this time. */
type ListedSub = Awaited<ReturnType<Snap["subWallets"]["list"]>>[number] & { balancesError?: string; balancesAt?: number };
/** The Home snapshot last read or written on this device: a sub-wallet that can't be read keeps its saved balances. */
let lastHome: HomeSnapshot | undefined;

/**
 * A sub-wallet as an account. One whose balances couldn't be read (and that has none from earlier in this session)
 * shows its balances last saved on this device if there are any, else is marked `unread` ("Unavailable"), never $0.
 */
function subAccount(w: ListedSub): { account: Account; balances: Balance[] | undefined } {
  const unread = !!w.balancesError && w.balances.length === 0 && w.balancesAt === undefined;
  const saved = unread ? lastHome?.subs.find((s) => s.index === w.index && s.address === w.address)?.balances : undefined;
  const balances = unread ? saved : w.balances;
  sources.set(short(w.address), { kind: "sub-wallet", address: w.address, subWallet: w.index, protocol: w.protocol });
  const account: Account = { name: w.label, address: short(w.address), values: toValues(balances ?? []) };
  return { account: balances ? account : ({ ...account, unread: true } as Account), balances };
}

/**
 * The main account (private balances) followed by each sub-wallet. Live, `onSubWallets` gets the sub-wallets as soon
 * as their list answers: their reads are plain balance reads, while the main account's private balance decrypts through
 * the mixnet for much longer, and the sub-wallets must not wait for it.
 */
export async function loadAccounts(onSubWallets?: (subs: Account[]) => void): Promise<Account[]> {
  const snap = await getSnap();
  const owner = sealedCache(snap)?.owner?.();
  const listed = snap.subWallets.list() as Promise<ListedSub[]>;
  if (onSubWallets && coreMode() === "live")
    void listed.then(
      (subs) => onSubWallets(subs.map((w) => subAccount(w).account)),
      () => undefined,
    );
  const [balances, subWallets, prices] = await Promise.all([snap.balances.private(), listed, snap.balances.prices()]);
  applyPrices(prices);
  const main = snap.keys.address();
  lastBalances.main = balances;
  const accounts: Account[] = [{ name: "Main account", address: short(main), values: toValues(balances) }];
  sources.set(short(main), { kind: "main", address: main });
  const subs: HomeSnapshot["subs"] = [];
  for (const w of subWallets) {
    const { account, balances: shown } = subAccount(w);
    accounts.push(account);
    if (shown) lastBalances.subs.set(w.index, shown);
    // An unread sub-wallet with nothing saved is kept in the snapshot with no balances, so a reload still lists it.
    subs.push({ index: w.index, label: w.label, address: w.address, protocol: w.protocol, balances: shown ?? [], ...(shown ? {} : { unread: true }) });
  }
  setFreshness({ state: "live", savedAt: Date.now() });
  // Kept sealed for the next reload (the core keeps the main account's balances itself), only when it changed.
  const home: HomeSnapshot = { subs, prices };
  lastHome = home;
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
