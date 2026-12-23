import { reloadAccounts } from "../accountStore";
import { subscribeNetworkMode } from "../nym/mode";
import { coreMode, getSnap, routeVia } from "../snap";
import { checkOutgoing, recordSpend } from "../limits";
import { isCancel } from "../ConfirmSheet";
import { validateProposal, validateRequest, validateUri } from "./policy";
import type { Proposal, RequestData, Sdk, Session, State, WalletEvent } from "./types";

/**
 * Whether the WalletConnect relay may be used now. Its traffic names the connected account (the session's address, the
 * requests), so it is on the account route (utils/src/routing.ts), which goes through Nym in Balanced and Maximum. The
 * relay is a WebSocket the mixnet can't carry, so live WalletConnect runs only where an account's requests go direct:
 * Fast. The offline demo has no relay.
 */
export const relayAllowed = () => coreMode() === "demo" || routeVia("account") === "direct";
export const RELAY_BLOCKED =
  "WalletConnect's relay sees the address of the account you connect, and it can't go through Nym yet. It works only in the Fast network mode (Profile > Network privacy).";

/** What the app sees: a new account made for it, or one of the user's accounts (its index and address, as listed). */
export type AccountChoice = "new" | { index: number; address: string };

const initial: State = { status: "off", busy: false, sessions: [], error: "", notice: "" };
let state = initial;
const listeners = new Set<() => void>();
export const getState = () => state;
export function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function update(change: Partial<State>) {
  state = { ...state, ...change };
  listeners.forEach(fn => fn());
}
export const clearError = () => update({ error: "" });
const now = () => Date.now() / 1000;
let generation = 0;
let client: Sdk | undefined;
let pairingDeadline = 0;
const seen = new Set<string>();
// Only one remote prompt at a time. Never queue requests behind a user decision.
type Review = { signal: AbortController; deadline: number } & (
  | { kind: "proposal"; data: Proposal }
  | { kind: "request"; data: RequestData; session: Session }
);
let review: Review | undefined;
function dismiss() {
  review?.signal.abort();
  review = undefined;
  update({ pending: undefined, busy: false });
}
function forget(topic: string) {
  if (review?.kind === "request" && review.data.topic === topic) dismiss();
  update({ sessions: state.sessions.filter(s => s.topic !== topic) });
}
function expire() {
  if (state.status === "pairing" && now() >= pairingDeadline) {
    update({ status: "ready", error: "No proposal arrived. Copy a new link and try again." });
  }
  if (review && review.deadline <= now()) {
    dismiss();
    update({ error: "This request expired." });
  }
  for (const s of state.sessions) if (s.expiry <= now()) forget(s.topic);
}

export function mount() {
  const timer = setInterval(expire, 1000);
  const leave = () => { void stop(); };
  window.addEventListener("pagehide", leave);
  // Switched to Balanced or Maximum while connected: the relay would keep naming the account outside Nym.
  const unwatch = subscribeNetworkMode(() => {
    if (state.status !== "off" && !relayAllowed()) void stop().then(() => update({ error: RELAY_BLOCKED }));
  });
  return () => {
    clearInterval(timer);
    unwatch();
    window.removeEventListener("pagehide", leave);
    leave();
  };
}

export async function stop() {
  generation++;
  const old = client;
  client = undefined;
  seen.clear();
  dismiss();
  update(initial);
  await old?.close().catch(() => undefined);
}

function receive(event: WalletEvent) {
  const sdk = client;
  if (!sdk) return;
  if (event.type === "delete") return forget(event.topic);
  if (event.type === "error") return update({ error: event.message });
  if (event.type === "expired") {
    if (review?.data.id === event.id && (!event.topic || (review.kind === "request" && review.data.topic === event.topic))) dismiss();
    return;
  }
  const key = event.type === "proposal" ? "p:" + event.proposal.id : event.request.topic + ":" + event.request.id;
  if (seen.has(key)) return;
  if (seen.size >= 1000) { void stop(); return; }
  seen.add(key);
  const signal = new AbortController();
  try {
    if (review || state.busy) throw new Error("Finish the current request first.");
    if (event.type === "proposal") {
      const data = event.proposal;
      if (state.status !== "pairing") throw new Error("Start pairing from SNAP! first.");
      const { origin, verified, methods } = validateProposal(data);
      review = { kind: "proposal", signal, data, deadline: data.expiry ?? now() + 300 };
      update({ status: "ready", pending: { kind: "proposal", origin, verified, methods }, error: "", notice: "" });
    } else {
      const data = event.request;
      const session = state.sessions.find(s => s.topic === data.topic);
      if (!session) throw new Error("Unknown session.");
      const action = validateRequest(data, session);
      review = { kind: "request", signal, data, session, deadline: Math.min(session.expiry, data.expiry ?? now() + 300) };
      const verified = session.verified && data.verify.validation === "VALID";
      update({ pending: { kind: "request", origin: session.origin, address: session.address, verified, action }, error: "", notice: "" });
    }
  } catch (e) {
    if (event.type === "proposal") {
      void sdk.reject(event.proposal.id).catch(() => undefined);
      update({ status: "ready", error: e instanceof Error ? e.message : "Proposal rejected." });
    } else {
      void sdk.respond(event.request.topic, event.request.id, { error: { code: 4100, message: "Request unavailable or unauthorized." } }).catch(() => undefined);
      if (!review) update({ error: "WalletConnect blocked an unauthorized request." });
    }
  }
}

async function open(id?: string) {
  if (state.status !== "off") return;
  const demo = id === undefined;
  if (demo !== (coreMode() === "demo")) return update({ error: "WalletConnect is unavailable in this mode." });
  if (!relayAllowed()) return update({ error: RELAY_BLOCKED });
  const version = ++generation;
  const emit = (event: WalletEvent) => { if (version === generation) receive(event); };
  update({ status: "starting", error: "" });
  try {
    const snap = await getSnap();
    if (!snap.keys.isUnlocked() || !snap.dapps || version !== generation) throw new Error();
    const sdk = demo ? (await import("./demo")).demoSdk(emit) : await (await import("./sdk")).createSdk(id, emit);
    if (version !== generation) return void sdk.close().catch(() => undefined);
    client = sdk;
    update({ status: "ready" });
    if (demo) {
      pairingDeadline = now() + 60;
      update({ status: "pairing" });
      await sdk.pair("");
    }
  } catch {
    if (version === generation) update({ status: "off", error: "Could not start WalletConnect. Check your connection and project ID." });
  }
}
export const start = (id: string) => open(id);
export const startDemo = () => open();

export async function pair(input: string) {
  const sdk = client;
  if (!sdk || state.status !== "ready" || review || coreMode() === "demo") return;
  try {
    const uri = validateUri(input);
    pairingDeadline = now() + 120;
    update({ status: "pairing", error: "", notice: "" });
    await sdk.pair(uri);
  } catch {
    if (client === sdk && !review) update({ status: "ready", error: "Pairing failed. Copy a fresh WalletConnect link and try again." });
  }
}

export async function disconnect(topic: string) {
  const sdk = client;
  forget(topic);
  update({ notice: "Disconnected." });
  try { await sdk?.disconnect(topic); } catch {
    if (sdk === client) update({ error: "Local access removed. The app could not be notified." });
  }
}

async function deny(sdk: Sdk, item: Review) {
  if (item.kind === "proposal") return sdk.reject(item.data.id);
  return sdk.respond(item.data.topic, item.data.id, { error: { code: 4001, message: "Request declined." } });
}
export async function reject() {
  if (!client || !review || state.busy) return;
  const sdk = client;
  const item = review;
  dismiss();
  update({ notice: "Request declined." });
  await deny(sdk, item).catch(() => {
    if (client === sdk) update({ error: "Could not notify the app." });
  });
}

/** `account`: for a proposal, which account the app sees ("new" when omitted); ignored for a request. */
export async function approve(account: AccountChoice = "new") {
  const sdk = client;
  const item = review;
  if (!sdk || !item || state.busy) return;
  update({ busy: true });
  const active = () => sdk === client && review === item && item.deadline > now();
  let executed = false;
  try {
    const snap = await getSnap();
    if (!active() || !snap.dapps || !snap.keys.isUnlocked()) throw new Error();
    if (item.kind === "proposal") {
      const grant = validateProposal(item.data);
      let wallet: { index: number; address: string };
      if (account === "new") {
        // Always a new one, kept as the app's own: never one of the user's accounts unless picked.
        wallet = await snap.subWallets.create("WC · " + new URL(grant.origin).host.slice(0, 40), "other");
        void reloadAccounts();
      } else {
        // The account picked, as the list showed it: its signer must be that very address.
        if (!Number.isSafeInteger(account.index) || account.index < 0) throw new Error();
        const address = snap.dapps.signer(account.index).address;
        if (address.toLowerCase() !== account.address.toLowerCase()) throw new Error();
        wallet = { index: account.index, address };
      }
      if (!active()) return;
      const session = await sdk.approve(item.data.id, wallet.address, grant.methods, grant.events);
      if (!active()) { await sdk.disconnect(session.topic); return; }
      update({
        sessions: [...state.sessions, { ...grant, ...session, subWallet: wallet.index, address: wallet.address }],
        notice: account === "new" ? "Connected with a new account." : "Connected with your account.",
      });
    } else {
      const { session, data } = item;
      const action = validateRequest(data, session);
      const signer = snap.dapps.signer(session.subWallet);
      if (signer.address !== session.address) throw new Error();
      const opts = { signal: item.signal.signal, intent: { title: "WalletConnect request", rows: [{ label: "App", value: session.origin }] } };
      let result: string;
      if (action.kind === "message") result = await signer.signMessage(action.message, opts);
      else if (action.kind === "typed") result = await signer.signTypedData(action.json, opts);
      else {
        const amount = BigInt(action.tx.value ?? "0x0");
        const price = amount ? (await snap.balances.prices()).BNB : 0;
        // Arbitrary calldata can spend assets other than BNB. An unknown value fails closed with a spend limit.
        const contractCall = action.tx.data && action.tx.data !== "0x";
        const usd = contractCall || (amount && !(price > 0)) ? NaN : Number(amount) / 1e18 * price;
        checkOutgoing(session.address, usd);
        if (!active()) return;
        result = (await signer.sendTransaction(action.tx, opts)).hash;
        recordSpend(session.address, usd);
      }
      executed = true;
      if (!active()) return;
      await sdk.respond(data.topic, data.id, { result });
      if (active()) update({ notice: coreMode() === "demo" ? "Sample signature verified locally." : "Response sent to the app." });
    }
  } catch (e) {
    if (item === review) {
      if (!executed) void deny(sdk, item).catch(() => undefined);
      update({ error: executed ? "The wallet completed this action but could not deliver the result. Check activity before retrying."
        : isCancel(e) ? "Cancelled. Nothing was sent." : "Could not approve this request. Check the network, funds and spending limits." });
    }
  } finally {
    if (item === review) dismiss();
  }
}
