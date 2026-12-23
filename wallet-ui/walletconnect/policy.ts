import type { Hex } from "viem";
import type { Proposal, RequestData, Session, ValidatedAction, Verification } from "./types";

const CHAIN = "eip155:97";
const METHODS = ["personal_sign", "eth_signTypedData_v4", "eth_sendTransaction"];
const EVENTS = ["accountsChanged", "chainChanged"];
const now = () => Date.now() / 1000;
const record = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === "object" && !Array.isArray(x);
const strings = (x: unknown): x is string[] => Array.isArray(x) && x.every(s => typeof s === "string");
const address = (x: unknown): x is Hex => typeof x === "string" && /^0x[\da-f]{40}$/i.test(x);
const bytes = (x: unknown): x is Hex => typeof x === "string" && /^0x([\da-fA-F]{2})*$/.test(x);
const quantity = (x: unknown): x is Hex => typeof x === "string" && /^0x[\da-fA-F]{1,64}$/.test(x);
const chain97 = (x: unknown) => x === 97 || x === "97" || x === "0x61";

function fresh(expiry?: number) {
  if (expiry !== undefined && (!Number.isSafeInteger(expiry) || expiry <= now())) throw new Error("This request has expired.");
}

/** The entire link, including its query, is sensitive. Never interpolate it into errors. */
export function validateUri(uri: string): string {
  const link = uri.trim();
  const invalid = new Error("Paste a WalletConnect v2 pairing link.");
  if (link.length > 4096 || !/^wc:[a-fA-F0-9]{64}@2\?[^#\s]+$/.test(link)) throw invalid;
  const params = new URLSearchParams(link.slice(link.indexOf("?") + 1));
  for (const key of params.keys()) {
    if (!["relay-protocol", "symKey", "expiryTimestamp", "methods", "relay-data"].includes(key) || params.getAll(key).length !== 1) throw invalid;
  }
  if (params.get("relay-protocol") !== "irn" || !/^[a-fA-F0-9]{64}$/.test(params.get("symKey") ?? "")) throw invalid;
  const expiry = params.get("expiryTimestamp");
  if (expiry !== null) {
    if (!/^\d+$/.test(expiry)) throw invalid;
    fresh(Number(expiry));
  }
  return link;
}

function site(value: string) {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("Invalid app website."); }
  const local = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || (!local && url.protocol !== "https:")) throw new Error("Use a secure app website.");
  return url.origin;
}

function verified(info: Verification, origin: string) {
  if (info?.isScam) throw new Error("WalletConnect flagged this app as malicious.");
  if (info?.validation === "UNKNOWN") return false;
  if (info?.validation !== "VALID" || !info.origin || site(info.origin) !== origin) throw new Error("The app's verified website does not match.");
  return true;
}

export function validateProposal(p: Proposal) {
  fresh(p.expiry);
  const origin = site(p.url);
  const trusted = verified(p.verify, origin);
  const methods = new Set<string>();
  const events = new Set<string>();
  for (const [required, namespaces] of [[true, p.required], [false, p.optional]] as const) {
    if (!record(namespaces)) throw new Error("Missing requested permissions.");
    for (const [key, ns] of Object.entries(namespaces)) {
      if (!ns || !strings(ns.methods) || !strings(ns.events) || (ns.chains !== undefined && !strings(ns.chains))) throw new Error("Invalid requested permissions.");
      const chains = ns.chains ?? (key === CHAIN ? [CHAIN] : []);
      const compatible = (key === "eip155" || key === CHAIN) && chains.includes(CHAIN);
      if (required && (!compatible || chains.some(c => c !== CHAIN))) throw new Error("This app requires a network other than BNB Smart Chain Testnet.");
      if (!compatible) continue;
      if (required && (ns.methods.some(m => !METHODS.includes(m)) || ns.events.some(e => !EVENTS.includes(e)))) throw new Error("This app requires unsupported permissions.");
      for (const method of ns.methods) if (METHODS.includes(method)) methods.add(method);
      for (const event of ns.events) if (EVENTS.includes(event)) events.add(event);
    }
  }
  if (!methods.size) throw new Error("No supported methods requested on BNB Smart Chain Testnet.");
  return { origin, methods: [...methods], events: [...events], verified: trusted };
}

/**
 * Whether the WalletConnect relay may be used. Its traffic names the connected account (the session's address, every
 * request), so it is on the account route (utils/src/routing.ts): through Nym in Balanced and Maximum, direct in Fast.
 * WalletKit (Core 2.26) opens the relay WebSocket itself, with the page's own WebSocket, and takes no other transport,
 * so it can't go through Nym: live WalletConnect runs only where an account's requests go direct. The demo has no relay.
 * `accountRoute`: how a request naming an account travels now (wallet-ui/snap.ts routeVia("account")).
 */
export const relayAllowed = (mode: "demo" | "live", accountRoute: "direct" | "nym") => mode === "demo" || accountRoute === "direct";
export const RELAY_BLOCKED =
  "WalletConnect's relay can't go through Nym yet: switch to Fast in Profile (Privacy > Network privacy) to use it, which lets the relay see your IP address and the account you connect.";

/** Which account the app sees: a new account made for it, or one of the user's accounts (its index and address, as listed). */
export type AccountChoice = "new" | { index: number; address: string };

/**
 * The account a session is approved with. "new" always makes a new account, kept as the app's own (named after its
 * host): never one of the user's accounts, and never one an app had before. A picked account must still have the
 * address the list showed (the index is checked against its signer).
 */
export async function accountFor(
  choice: AccountChoice,
  origin: string,
  wallet: { create(label: string): Promise<{ index: number; address: string }>; addressOf(index: number): string },
): Promise<{ index: number; address: string; created: boolean }> {
  if (choice === "new") {
    const made = await wallet.create("WC · " + new URL(origin).host.slice(0, 40));
    return { index: made.index, address: made.address, created: true };
  }
  if (!record(choice) || !Number.isSafeInteger(choice.index) || choice.index < 0 || !address(choice.address)) throw new Error("No such account.");
  const actual = wallet.addressOf(choice.index);
  if (actual.toLowerCase() !== choice.address.toLowerCase()) throw new Error("That account changed. Pick it again.");
  return { index: choice.index, address: actual, created: false };
}

export function validateRequest(r: RequestData, session: Session): ValidatedAction {
  if (!session.topic || r.topic !== session.topic || !Number.isSafeInteger(session.expiry)) throw new Error("Unknown wallet session.");
  fresh(session.expiry);
  fresh(r.expiry);
  verified(r.verify, session.origin);
  if (r.chainId !== CHAIN || !session.methods.includes(r.method)) throw new Error("This network or method was not approved.");
  const params = r.params;
  if (!Array.isArray(params) || JSON.stringify(params).length > 1_000_000) throw new Error("Invalid request parameters.");
  const own = (a: unknown) => address(a) && a.toLowerCase() === session.address.toLowerCase();
  const [first, second] = params;
  if (r.method === "personal_sign" && params.length === 2 && own(second) && typeof first === "string") {
    return { kind: "message", message: first };
  }
  if (r.method === "eth_signTypedData_v4" && params.length === 2 && own(first)) {
    let data: unknown;
    try { data = typeof second === "string" ? JSON.parse(second) : second; } catch { throw new Error("Invalid typed data."); }
    if (!record(data) || !record(data.domain) || !record(data.types) || !record(data.message) || typeof data.primaryType !== "string") throw new Error("Incomplete typed data.");
    if (data.domain.chainId !== undefined && !chain97(data.domain.chainId)) throw new Error("Typed data is for another network.");
    return { kind: "typed", json: JSON.stringify(data) };
  }
  if (r.method === "eth_sendTransaction" && params.length === 1 && record(first) && own(first.from)) {
    const { to, value, gas, input, chainId } = first;
    const data = first.data === undefined ? input : first.data;
    if (chainId !== undefined && !chain97(chainId)) throw new Error("Transaction is for another network.");
    if (input !== undefined && input !== data) throw new Error("Conflicting transaction data.");
    if (!address(to) || (value !== undefined && !quantity(value)) || (gas !== undefined && !quantity(gas)) || (data !== undefined && !bytes(data))) throw new Error("Invalid transaction details.");
    return { kind: "send", tx: { to, value, gas, data } };
  }
  throw new Error("Invalid request or wrong account address.");
}
