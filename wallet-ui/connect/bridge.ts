"use client";
// The side panel's end of website connections (see protocol.ts). While the wallet is unlocked it holds a port to
// the extension's background, answers reads through the wallet core (so through the Nym mixnet), and queues what
// the user must answer (connect, sign, send) for the request sheet (ConnectRequests.tsx). Only in the extension.
import { DAPP_READ_METHODS, type ActionOptions, type DappConnection, type DappTransaction, type Hex, type Progress } from "@snap/utils/mock";

import { reloadAccounts } from "../accountStore";
import { accountVia, getSnap } from "../snap";
import { WALLET_NAME } from "./identity";
import { CHAIN_ID_HEX, ERR, PANEL_PORT, WRONG_CHAIN, type PanelInbound, type PanelOutbound, type RpcError } from "./protocol";

interface ChromePort {
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage: { addListener(fn: (message: unknown) => void): void };
  onDisconnect: { addListener(fn: () => void): void };
}
const runtime = () => (globalThis as { chrome?: { runtime?: { id?: string; lastError?: unknown; connect?(info: { name: string }): ChromePort } } }).chrome?.runtime;

/** In the browser extension's side panel (not the web or mobile app). */
export const inExtension = () => typeof document !== "undefined" && document.documentElement.dataset.surface === "extension" && !!runtime()?.connect;

export type AskKind = "connect" | "sign" | "typed" | "send";
/** A request the user answers in the sheet. */
export interface Ask {
  id: string;
  origin: string;
  method: string;
  kind: AskKind;
  /** The site's account (a sub-wallet): for connect, the one it had before (if any). */
  connection?: DappConnection;
  /** sign: the message as the site sent it (hex or text). typed: the JSON. */
  message?: string;
  tx?: DappTransaction;
  status: "waiting" | "working" | "failed";
  progress?: string;
  /** send: the transaction once sent (live), for its BscScan link while it confirms or if it then fails. */
  hash?: string;
  error?: string;
}

interface State {
  asks: Ask[];
  connections: DappConnection[];
}
let state: State = { asks: [], connections: [] };
const listeners = new Set<() => void>();
function set(next: Partial<State>) {
  state = { ...state, ...next };
  for (const l of listeners) l();
}
const patchAsk = (id: string, patch: Partial<Ask>) => set({ asks: state.asks.map((a) => (a.id === id ? { ...a, ...patch } : a)) });
const dropAsk = (id: string) => set({ asks: state.asks.filter((a) => a.id !== id) });

export const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};
export const getState = () => state;
const EMPTY: State = { asks: [], connections: [] };
export const getServerState = () => EMPTY;

let port: ChromePort | undefined;
const send = (message: PanelOutbound) => {
  try {
    port?.postMessage(message);
  } catch {}
};
const respond = (id: string, result: unknown) => send({ type: "response", id, result });
const fail = (id: string, error: RpcError) => send({ type: "response", id, error });

/** A thrown error as the site should see it: the node's own code and data where there is one (a reverted call). */
function toRpcError(e: unknown): RpcError {
  const err = e as { code?: unknown; shortMessage?: string; message?: string; data?: unknown; cause?: unknown };
  let inner: { code?: unknown; data?: unknown } | undefined = err;
  for (let c: unknown = err; c && typeof c === "object"; c = (c as { cause?: unknown }).cause) {
    if (typeof (c as { code?: unknown }).code === "number") inner = c as { code?: unknown; data?: unknown };
  }
  const code = typeof inner?.code === "number" ? inner.code : ERR.internal;
  return { code, message: err?.shortMessage ?? err?.message ?? String(e), ...(inner?.data !== undefined ? { data: inner.data } : {}) };
}

const permissions = (origin: string) => [{ parentCapability: "eth_accounts", invoker: origin, caveats: [] }];
const same = (a: unknown, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();

/** Requests one site may have waiting in the sheet at once: a site can't bury the wallet under prompts. */
const MAX_ASKS_PER_SITE = 5;
const isQuantity = (v: unknown) => v === undefined || (typeof v === "string" && /^0x[0-9a-fA-F]+$/.test(v));
/**
 * The site's transaction in the shape the sheet shows and the core signs, or undefined when a field isn't what it
 * should be (the sheet would otherwise render whatever the site sent, and a non-text field would break the screen).
 */
function siteTransaction(tx: Record<string, unknown>): DappTransaction | undefined {
  const data = tx.data ?? tx.input;
  if (tx.to !== undefined && tx.to !== null && !(typeof tx.to === "string" && /^0x[0-9a-fA-F]{40}$/.test(tx.to))) return undefined;
  if (!isQuantity(tx.value) || !isQuantity(tx.gas)) return undefined;
  if (data !== undefined && !(typeof data === "string" && /^0x([0-9a-fA-F]{2})*$/.test(data))) return undefined;
  return { to: (tx.to ?? undefined) as Hex | undefined, value: tx.value as Hex | undefined, data: data as Hex | undefined, gas: tx.gas as Hex | undefined };
}

async function refreshConnections() {
  const dapps = (await getSnap()).dapps;
  const connections = dapps ? await dapps.connections() : [];
  set({ connections });
  send({ type: "connections", list: connections.map((c) => ({ origin: c.origin, address: c.address })) });
  return connections;
}

/** The first load of the connections after the port opens: requests that waited for the panel come in at once. */
let loaded: Promise<unknown> = Promise.resolve();
/**
 * Requests being looked at that haven't been answered, queued or cancelled yet. A tab can close in between (the core is
 * still loading, say): its request must not come up in the sheet afterwards.
 */
const arriving = new Set<string>();

async function onRequest(id: string, origin: string, method: string, params: unknown[]) {
  await loaded;
  const dapps = (await getSnap()).dapps;
  if (!dapps) return fail(id, { code: ERR.unsupported, message: "This wallet can't connect to websites." });
  if (DAPP_READ_METHODS.includes(method)) return respond(id, await dapps.rpc(method, params));
  const connection = state.connections.find((c) => c.origin === origin);
  const ask = (kind: AskKind, extra: Partial<Ask> = {}) => {
    if (!arriving.has(id)) return; // its tab closed meanwhile
    const mine = state.asks.filter((a) => a.origin === origin);
    if (kind === "connect" && mine.some((a) => a.kind === "connect")) {
      return fail(id, { code: ERR.pending, message: `A request to connect this site is already waiting in ${WALLET_NAME}.` });
    }
    if (mine.length >= MAX_ASKS_PER_SITE) {
      return fail(id, { code: ERR.pending, message: `This site already has requests waiting in ${WALLET_NAME}. Answer those first.` });
    }
    set({ asks: [...state.asks, { id, origin, method, kind, connection, status: "waiting", ...extra }] });
  };
  const notConnected = () => fail(id, { code: ERR.unauthorized, message: `Connect this site to ${WALLET_NAME} first.` });
  const wrongAccount = () => fail(id, { code: ERR.unauthorized, message: "That account isn't connected to this site." });
  switch (method) {
    case "eth_chainId":
      return respond(id, CHAIN_ID_HEX);
    case "eth_accounts":
      return respond(id, connection ? [connection.address] : []);
    case "eth_requestAccounts":
    case "wallet_requestPermissions":
      if (connection) return respond(id, method === "eth_requestAccounts" ? [connection.address] : permissions(origin));
      // A site connected before gets its account back unless the user picks another: say which.
      return ask("connect", { connection: await dapps.lookup(origin) });
    case "wallet_getPermissions":
      return respond(id, connection ? permissions(origin) : []);
    case "wallet_revokePermissions":
      await (await getSnap()).dapps?.disconnect(origin);
      await refreshConnections();
      return respond(id, null);
    case "personal_sign": {
      if (!connection) return notConnected();
      // personal_sign is [message, address]; a few sites send them the other way round.
      let [message, address] = params;
      if (same(message, connection.address) && !same(address, connection.address)) [message, address] = [address, message];
      if (typeof message !== "string") return fail(id, { code: ERR.invalidParams, message: "There is no message to sign." });
      if (address !== undefined && !same(address, connection.address)) return wrongAccount();
      return ask("sign", { message });
    }
    case "eth_signTypedData_v4": {
      if (!connection) return notConnected();
      const [address, data] = params;
      if (!same(address, connection.address)) return wrongAccount();
      const json = typeof data === "string" ? data : data && typeof data === "object" ? JSON.stringify(data) : undefined;
      if (!json) return fail(id, { code: ERR.invalidParams, message: "There is no data to sign." });
      return ask("typed", { message: json });
    }
    case "eth_sendTransaction": {
      if (!connection) return notConnected();
      const tx = params[0] as Record<string, unknown> | undefined;
      if (!tx || typeof tx !== "object" || Array.isArray(tx)) return fail(id, { code: ERR.invalidParams, message: "There is no transaction." });
      if (tx.from !== undefined && !same(tx.from, connection.address)) return wrongAccount();
      if (tx.chainId !== undefined && Number(tx.chainId) !== Number(CHAIN_ID_HEX)) return fail(id, { code: ERR.unknownChain, message: WRONG_CHAIN });
      const checked = siteTransaction(tx);
      if (!checked) return fail(id, { code: ERR.invalidParams, message: "The transaction's to, value, data or gas isn't a valid hex value." });
      return ask("send", { tx: checked });
    }
    case "eth_sign":
      return fail(id, { code: ERR.unsupported, message: `${WALLET_NAME} doesn't sign raw hashes (eth_sign): they can approve anything. Ask the site to use personal_sign.` });
    default:
      return fail(id, { code: ERR.unsupported, message: `${WALLET_NAME} doesn't support ${method}.` });
  }
}

/** The send's progress words: "through the private network" only while an account's requests go through Nym. */
const stepText = (step: Progress["step"]): string | undefined =>
  step === "signing" ? "Signing" : step === "sending" ? (accountVia() === "nym" ? "Sending through the private network" : "Sending") : undefined;

/**
 * The request sheet (ConnectRequests.tsx) is this request's confirmation: the core's confirmation sheet would only
 * ask the same thing again. So its intent is marked pre-confirmed for exactly the one signature the site asked for;
 * anything else the core would sign still opens the confirmation sheet.
 */
function siteIntent(a: Ask): ActionOptions {
  const site = (() => {
    try {
      return new URL(a.origin).host;
    } catch {
      return a.origin;
    }
  })();
  const kind = a.kind === "sign" ? "message" : a.kind === "typed" ? "typed-data" : "transaction";
  const what = a.kind === "send" ? "send a transaction" : a.kind === "typed" ? "sign data" : "sign a message";
  return { intent: { title: `${site} asks you to ${what}`, preConfirmed: true, steps: [{ label: what, kind }] } };
}

/**
 * The user approved request `id` in the sheet. `account`: for a connect, the account (SubWallet.index) the user picked
 * for the site, or "new" for a new account made for it even when it had one; omitted, the one it had before, else a
 * new account labelled with the site.
 */
export async function approve(id: string, account?: number | "new") {
  const a = state.asks.find((x) => x.id === id);
  if (!a || a.status === "working") return;
  patchAsk(id, { status: "working", error: undefined, progress: undefined, hash: undefined });
  try {
    const dapps = (await getSnap()).dapps!;
    let result: unknown;
    if (a.kind === "connect") {
      const c = await dapps.connect(a.origin, account);
      await refreshConnections();
      // A new account may have been made for the site: list it (under "Site accounts").
      void reloadAccounts();
      result = a.method === "eth_requestAccounts" ? [c.address] : permissions(a.origin);
    } else {
      // The site's account as it is now: it may have been disconnected meanwhile.
      const c = state.connections.find((x) => x.origin === a.origin);
      if (!c || c.address !== a.connection?.address) throw new Error("This site is no longer connected.");
      const signer = dapps.signer(c.subWallet);
      const opts = siteIntent(a);
      if (a.kind === "sign") result = await signer.signMessage(a.message!, opts);
      else if (a.kind === "typed") result = await signer.signTypedData(a.message!, opts);
      else result = (await signer.sendTransaction(a.tx!, { ...opts, onProgress: (p) => patchAsk(id, { progress: stepText(p.step) ?? p.detail, ...(p.hash ? { hash: p.hash } : {}) }) })).hash;
    }
    respond(id, result);
    dropAsk(id);
  } catch (e) {
    const error = toRpcError(e);
    fail(id, error);
    patchAsk(id, { status: "failed", error: error.message });
  }
}

/** The user said no (or closed the sheet). */
export function reject(id: string) {
  const a = state.asks.find((x) => x.id === id);
  if (!a) return;
  if (a.status !== "failed") fail(id, { code: ERR.rejected, message: `You rejected the request in ${WALLET_NAME}.` });
  dropAsk(id);
}

export async function disconnect(origin: string) {
  await (await getSnap()).dapps?.disconnect(origin);
  await refreshConnections();
}

/**
 * Connects to the background while the wallet is unlocked (call from a component mounted inside the unlocked
 * wallet); returns the function that disconnects. Requests that were waiting are failed by the background.
 */
export function startBridge(): () => void {
  if (!inExtension()) return () => {};
  let stopped = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  /** Wait before reconnecting: 1 s, doubling to 15 s while the background keeps refusing, back to 1 s once it answers. */
  let wait = 1000;
  const open = () => {
    try {
      port = runtime()!.connect!({ name: PANEL_PORT });
    } catch {
      port = undefined;
      return;
    }
    const mine = port;
    mine.onMessage.addListener((m) => {
      wait = 1000;
      const message = m as PanelInbound;
      if (message?.type === "cancel") {
        arriving.delete(message.id);
        return dropAsk(message.id);
      }
      if (message?.type !== "request") return;
      const { id, origin, method, params } = message;
      arriving.add(id);
      onRequest(id, origin, method, Array.isArray(params) ? params : [])
        .catch((e) => fail(id, toRpcError(e)))
        .finally(() => arriving.delete(id));
    });
    mine.onDisconnect.addListener(() => {
      // Reading lastError marks it handled: a refused connection ("Receiving end does not exist", the background
      // was still starting or restarting) is expected here and retried, not an error for Chrome to report.
      void runtime()?.lastError;
      if (port === mine) port = undefined;
      // The background restarted: what it asked is gone with it. Connect again, backing off while it refuses.
      arriving.clear();
      set({ asks: [] });
      if (!stopped) {
        retry = setTimeout(open, wait);
        wait = Math.min(wait * 2, 15_000);
      }
    });
    loaded = refreshConnections().catch(() => {});
  };
  open();
  // Keeps the service worker awake while the panel is open (it stops after 30 s without events).
  const ping = setInterval(() => send({ type: "ping" }), 20_000);
  return () => {
    stopped = true;
    clearTimeout(retry);
    clearInterval(ping);
    // Anything still on screen goes unanswered: the background tells those sites the wallet closed.
    arriving.clear();
    set({ asks: [] });
    port?.disconnect();
    port = undefined;
  };
}

/** For the connected-sites list outside the extension (none there). */
export const loadConnections = () => refreshConnections().catch(() => state.connections);
