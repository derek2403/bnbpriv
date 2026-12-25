// The hosts the wallet talks to, and the kind of request each one carries (for the route log and latency stats).
import { PUBLIC_RPC_URLS } from "@snap/utils/mock";

import { API_HOST, isSiteHost, WEB_HOST } from "../site.ts";

/** The wallet's first public BNB testnet RPC (utils/src/rpc.ts PUBLIC_RPC_URLS): it also serves the event logs. */
export const RPC_URL = "https://bsc-prebsc-dataseed.bnbchain.org";
/** The public node tried last: it refuses (HTTP 403) event logs naming more than 10 addresses. */
export const PUBLICNODE_RPC_URL = "https://bsc-testnet-rpc.publicnode.com";
export const SEPOLIA_RPC_URL = "https://ethereum-sepolia-rpc.publicnode.com";
export const ZAMA_RELAYER_URL = "https://relayer.testnet.zama.org";
/** Zama's public key and CRS bucket (~4.6 MB): too slow over the mixnet, so the apps serve a same-origin mirror. */
export const ZAMA_KEY_HOST = "zama-mpc-testnet-public-efd88e2b.s3.eu-west-1.amazonaws.com";
/** The echo service used for the tunnel probe and the IP comparison. */
export const IP_ECHO_URL = "https://api.ipify.org?format=json";
/** The Nym directory: the one external host the page itself talks to (clearnet by design, to find a gateway). */
export const NYM_VALIDATOR_URL = "https://validator.nymtech.net";

export const ZAMA_RELAYER_HOST = new URL(ZAMA_RELAYER_URL).host;
/** The SNAP! backend (wallet-ui/snap.ts BACKEND_URL) and the web app, whose /api/quotes the extension reads (site.ts). */
export const BACKEND_HOST = API_HOST;
export { WEB_HOST };

/**
 * The hosts a Balanced page may reach directly (its connection policy lists them, and nothing else but this origin
 * and Nym): the public BNB testnet nodes, the Sepolia RPC (Zama's key check), Zama's relayer and key bucket, and the
 * SNAP! backend and web app, and the app servers that serve public market data (APP_PUBLIC_HOSTS). They carry public
 * and main-account requests only: what names one of the user's accounts goes through Nym, whatever its host (the
 * adapters name each app request's route, utils/src/protocols/types.ts AppRoute). snap.ts adds the user's own RPC host
 * when one is set at load.
 */
/**
 * App servers whose market data (markets, books, prices, boards, token pages) names nobody: listed so that data loads
 * direct in Balanced. Their account requests (logins, positions, signed calls) still go through Nym. Hosts that only
 * ever carry account requests (Aster's faucet and chain API, Flap's upload, the IP echo) stay off the list, so nothing
 * reaches them direct. Pinned by utils/test/protocol-routes.test.ts.
 */
export const APP_PUBLIC_HOSTS: readonly string[] = [
  "api-testnet.predict.fun",
  "fapi.asterdex-testnet.com",
  "sapi.asterdex-testnet.com",
  "j38mmv936j.execute-api.eu-west-3.amazonaws.com",
  "flap.mypinata.cloud",
  "testnetapi.venus.io",
];
export const DIRECT_HOSTS: readonly string[] = [
  ...PUBLIC_RPC_URLS.map((u) => new URL(u).host),
  new URL(SEPOLIA_RPC_URL).host,
  ZAMA_RELAYER_HOST,
  ZAMA_KEY_HOST,
  BACKEND_HOST,
  WEB_HOST,
  ...APP_PUBLIC_HOSTS,
];

export type RouteKind = "rpc" | "keycheck" | "proof" | "decrypt" | "relayer" | "zamakeys" | "prices" | "backend" | "ipecho" | "app" | "other";

export const KIND_LABEL: Record<RouteKind, string> = {
  rpc: "Blockchain",
  keycheck: "Zama key check",
  proof: "Encryption proof",
  decrypt: "Decryption",
  relayer: "Zama relayer",
  zamakeys: "Zama keys",
  prices: "Prices",
  backend: "SNAP! backend",
  ipecho: "IP echo",
  app: "This app",
  other: "Other",
};

const registered = new Map<string, RouteKind>();
/** Name the kind of a host the table below doesn't know, e.g. registerHost(new URL(backendUrl).host, "backend"). */
export function registerHost(host: string, kind: RouteKind) {
  registered.set(host.toLowerCase(), kind);
}

const PRICE_HOSTS = /(^|\.)(binance\.vision|binance\.com|finance\.yahoo\.com|hyperliquid\.xyz|coingecko\.com)$/;

export const isZamaRelayer = (host: string) => host === ZAMA_RELAYER_HOST || /^relayer\.[a-z.]*zama\.(org|ai)$/.test(host);

/** The kind of request a URL carries. `local` means data:, blob: or this app's own origin. */
export function classify(url: URL, local: boolean): RouteKind {
  if (local) return "app";
  const host = url.host.toLowerCase();
  const known = registered.get(host);
  if (known) return known;
  if (isZamaRelayer(host)) {
    if (/\/input-proof/.test(url.pathname)) return "proof";
    if (/\/(public|user|delegated-user)-decrypt/.test(url.pathname)) return "decrypt";
    return "relayer";
  }
  if (host === ZAMA_KEY_HOST || (host.includes("zama") && host.endsWith(".amazonaws.com"))) return "zamakeys";
  if (host === new URL(SEPOLIA_RPC_URL).host || /sepolia/.test(host)) return "keycheck";
  if (host === new URL(RPC_URL).host || host === new URL(PUBLICNODE_RPC_URL).host || /(^|\.)bnbchain\.org(:\d+)?$/.test(host) || /bsc-testnet|prebsc/.test(host)) return "rpc";
  if (PRICE_HOSTS.test(url.hostname)) return "prices";
  if (isSiteHost(url.hostname)) return url.pathname === "/api/quotes" ? "prices" : "backend";
  if (host === new URL(IP_ECHO_URL).host) return "ipecho";
  return "other";
}

/**
 * The path to keep in the route log. A blockchain RPC's path is shown as "/••••" unless it is just "/": the user's own
 * RPC (Alchemy, NodeReal...) carries its API key there, and the log is on screen and in the copied routing report.
 */
export function loggedPath(url: URL, kind: RouteKind): string {
  return kind === "rpc" && url.pathname !== "/" && url.pathname !== "" ? "/••••" : url.pathname;
}

/** `text` (an error message) without `url`'s path, for a blockchain RPC whose path may carry an API key. */
export function withoutPath(text: string, url: URL, kind: RouteKind): string {
  const bare = url.pathname === "/" || url.pathname === "";
  if (kind !== "rpc" || (bare && !url.search)) return text;
  // The key may also be in the query (?apikey=…): the whole path and query go.
  const secret = `${url.pathname}${url.search}`;
  let out = text.split(url.href).join(`${url.origin}/••••`).split(secret).join("/••••");
  if (url.search) out = out.split(url.search).join("?••••");
  return bare ? out : out.split(url.pathname).join("/••••");
}

/** The JSON-RPC method(s) in a request body, for the log ("eth_call"); undefined if it isn't JSON-RPC. */
export function rpcMethod(body: unknown): string | undefined {
  if (typeof body !== "string" || body.length > 100_000 || !/^\s*[[{]/.test(body)) return undefined;
  try {
    const parsed: unknown = JSON.parse(body);
    const calls = (Array.isArray(parsed) ? parsed : [parsed]) as { method?: unknown }[];
    const methods = calls.map((c) => (typeof c?.method === "string" ? c.method : "")).filter(Boolean);
    return methods.length ? [...new Set(methods)].join(", ") : undefined;
  } catch {
    return undefined;
  }
}
