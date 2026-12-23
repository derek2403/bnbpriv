/**
 * Which BNB testnet RPC serves which call (live/transport.ts sends them), and the checks for the user's own RPC URL
 * (SnapConfig.rpcUrl). No network here, so the UI can check a URL without loading the live core.
 *
 * What the public nodes do (measured 2026-12-23):
 * - bsc-prebsc-dataseed.bnbchain.org: every method, JSON-RPC batches (eth_getLogs included), event logs over up to
 *   5,000 blocks and any number of addresses.
 * - bsc-testnet-dataseed.bnbchain.org and bsc-testnet.bnbchain.org: reads and batches, but refuse every eth_getLogs
 *   ("limit exceeded", and in a batch "method eth_getLogs in batch triggered rate limit").
 * - bsc-testnet-rpc.publicnode.com: event logs over up to 10,000 blocks, but HTTP 403 for an eth_getLogs naming more
 *   than 10 addresses, which fails the whole batch it travels in (the 403s seen through Nym exits).
 *
 * Providers people bring (eth_getLogs, free plans): Alchemy serves 10 blocks a request on BNB testnet; NodeReal up to
 * 50,000. So event logs stay on bsc-prebsc-dataseed first whatever the user set, and their own RPC is tried after it.
 * Their own RPC knows their API key, so it carries public and main-account requests only, never one naming one of
 * their accounts (except in Fast mode, routing.ts).
 */

export const PREBSC_RPC_URL = 'https://bsc-prebsc-dataseed.bnbchain.org';
export const PUBLICNODE_RPC_URL = 'https://bsc-testnet-rpc.publicnode.com';

/** The public BNB testnet nodes, in the order tried for every call but event logs. */
export const PUBLIC_RPC_URLS: readonly string[] = [PREBSC_RPC_URL, 'https://bsc-testnet-dataseed.bnbchain.org', 'https://bsc-testnet.bnbchain.org', PUBLICNODE_RPC_URL];
/** The public nodes that serve eth_getLogs, in order (the other two refuse it). */
export const LOGS_RPC_URLS: readonly string[] = [PREBSC_RPC_URL, PUBLICNODE_RPC_URL];
/** Most blocks one eth_getLogs may span on every node in LOGS_RPC_URLS (bsc-prebsc-dataseed's cap). */
export const LOGS_MAX_BLOCKS = 5_000n;
/** Most addresses one eth_getLogs may name on every node in LOGS_RPC_URLS (publicnode's cap). */
export const LOGS_MAX_ADDRESSES = 10;

/**
 * The RPCs to try for `method`, in order. `own`: the user's own RPC (SnapConfig.rpcUrl), first for every call but
 * eth_getLogs, which goes to bsc-prebsc-dataseed first (wide ranges, and free plans cap them, Alchemy's to 10 blocks).
 * The transport passes `own` only when the request's route may use it (routing.ts ownRpcAllowed: never a request
 * naming one of the user's accounts, outside Fast).
 */
export function rpcOrder(method: string, own?: string): string[] {
  const base = method === 'eth_getLogs' ? LOGS_RPC_URLS : PUBLIC_RPC_URLS;
  if (!own) return [...base];
  const rest = base.filter((u) => u !== own);
  return method === 'eth_getLogs' ? [rest[0]!, own, ...rest.slice(1)] : [own, ...rest];
}

/**
 * Why `url` can't be used as the user's own RPC, in plain words, or undefined when it can. It must be an https URL
 * (the wallet sends https only, direct or through the Nym mixnet), without a user name, password or #fragment.
 */
export function rpcUrlProblem(url: string): string | undefined {
  const text = url.trim();
  if (!text) return 'Enter the URL your provider gave you.';
  if (text.length > 2_048) return 'That URL is too long.';
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return "That isn't a web address. It should start with https://";
  }
  if (u.protocol !== 'https:') return 'Use the https:// address: the wallet only sends requests over https.';
  if (!u.hostname || !u.hostname.includes('.')) return "That address has no host name, like bnb-testnet.g.alchemy.com.";
  if (u.username || u.password) return 'Use the URL with the API key in its path, not a user name and password.';
  if (u.hash) return 'Leave out the # part of the URL.';
  return undefined;
}

/** The URL as it will be used: trimmed, without a trailing slash on a bare host. Call after rpcUrlProblem passes. */
export function normalizeRpcUrl(url: string): string {
  const u = new URL(url.trim());
  return u.pathname === '/' && !u.search ? u.origin : u.href;
}

/**
 * The URL with its API key hidden, to show once saved and in error messages: the host, and the path and query only
 * as dots ending in their last 4 characters ("https://bnb-testnet.g.alchemy.com/•••• Ab12").
 */
export function maskRpcUrl(url: string): string {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return '••••';
  }
  const secret = `${u.pathname === '/' ? '' : u.pathname}${u.search}`;
  if (!secret) return u.origin;
  return `${u.origin}/••••${secret.length > 8 ? secret.slice(-4) : ''}`;
}

/**
 * Removes `url` (its path and query carry the API key) from an error and the errors it wraps: viem puts the request's
 * URL in its messages, and they reach the screen and the console.
 */
export function scrubRpcUrl<T>(error: T, url: string): T {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return error;
  }
  const masked = maskRpcUrl(url);
  const secret = `${u.pathname}${u.search}`;
  const needles = [...new Set([url, u.href, `${u.host}${secret}`, secret.length > 1 ? secret : ''].filter((s) => s.length > 1))].sort((a, b) => b.length - a.length);
  const clean = (s: string) => needles.reduce((t, n) => t.split(n).join(n === secret ? '/••••' : masked), s);
  const seen = new Set<unknown>();
  for (let e: unknown = error; e && typeof e === 'object' && !seen.has(e); e = (e as { cause?: unknown }).cause) {
    seen.add(e);
    const o = e as Record<string, unknown>;
    for (const key of ['message', 'shortMessage', 'details', 'url', 'stack']) {
      if (typeof o[key] === 'string') {
        try {
          o[key] = clean(o[key]);
        } catch {}
      }
    }
    if (Array.isArray(o.metaMessages)) o.metaMessages = o.metaMessages.map((m) => (typeof m === 'string' ? clean(m) : m));
  }
  return error;
}
