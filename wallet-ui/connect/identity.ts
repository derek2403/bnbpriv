// How the browser extension names itself: to Chrome (apps/ext/wxt.config.ts), to websites through EIP-6963
// (apps/ext/entrypoints/inpage.content.ts) and in the messages about website connections. Only the extension uses it.

export const WALLET_NAME = "SNAP! Wallet";
/**
 * The EIP-6963 reverse DNS name, from the team's original domain snapwallet.xyz. Permanent: wagmi stores it as the
 * connector's id to reconnect, and sites filter on it. So it is deliberately not derived from the site's domain
 * (wallet-ui/site.ts): it stays the same when the apps move to another domain, or existing connections would break.
 * It is a hint for sites, never proof of who the wallet is.
 */
export const WALLET_RDNS = "xyz.snapwallet";
