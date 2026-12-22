// Website connections in the browser extension: the messages between a web page, the extension's background
// service worker and the side panel (where the keys and the Nym tunnel live).
//
//   page (window.ethereum, apps/ext/entrypoints/inpage.content.ts)
//     ⇅ window.postMessage, same frame only
//   content script (apps/ext/entrypoints/content.ts)
//     ⇅ runtime port PAGE_PORT, one per tab
//   background (apps/ext/entrypoints/background.ts): answers the chain id itself, relays the rest
//     ⇅ runtime port PANEL_PORT, open while the wallet is unlocked in the side panel
//   side panel (wallet-ui/connect/bridge.ts and ConnectRequests.tsx)
//
// The background takes a site's origin from the browser (the port's sender), never from the message.

import { WALLET_NAME } from "./identity";

/** BNB Smart Chain testnet, the only chain the wallet signs for. */
export const CHAIN_ID_HEX = "0x61";
export const NET_VERSION = "97";
export const CHAIN_NAME = "BNB Smart Chain Testnet";

export const PAGE_PORT = "snap-page";
export const PANEL_PORT = "snap-panel";
/**
 * Background → content scripts (tabs.sendMessage): the connected sites changed. A tab whose port dropped, because Chrome
 * stopped the idle background, connects again and hears its accounts.
 */
export const CONNECTIONS_CHANGED = "snap-connections-changed";
/** window.postMessage channels between the page's provider and the content script. */
export const TO_WALLET = "snap-wallet:to-wallet";
export const TO_PAGE = "snap-wallet:to-page";

/** EIP-1193 and JSON-RPC error codes. */
export const ERR = {
  rejected: 4001,
  unauthorized: 4100,
  unsupported: 4200,
  disconnected: 4900,
  unknownChain: 4902,
  /** A request like it is already waiting for the user (MetaMask's code for the same). */
  pending: -32002,
  /** Too many requests at once (EIP-1474 "limit exceeded"). */
  limit: -32005,
  invalidParams: -32602,
  internal: -32603,
} as const;

export interface RpcError {
  code: number;
  message: string;
  /** e.g. the revert data of a failed eth_call. */
  data?: unknown;
}

export const WALLET_CLOSED = `${WALLET_NAME} is closed or locked. Click the ${WALLET_NAME} icon in the toolbar and unlock it, then try again.`;
export const WRONG_CHAIN = `${WALLET_NAME} works only on BNB Smart Chain testnet (chain 0x61). Switch this site to BNB testnet.`;

/** Requests the user answers in the side panel: they wait for it to open (the rest fail at once while it's closed). */
export const INTERACTIVE = new Set(["eth_requestAccounts", "wallet_requestPermissions", "personal_sign", "eth_signTypedData_v4", "eth_sendTransaction"]);

export interface PageRequest {
  id: string;
  method: string;
  params: unknown[];
}
export type PageReply = { id: string; result?: unknown; error?: RpcError } | { event: "accountsChanged" | "chainChanged"; data: unknown };

export type PanelInbound = { type: "request"; id: string; origin: string; method: string; params: unknown[] } | { type: "cancel"; id: string };
export type PanelOutbound =
  | { type: "response"; id: string; result?: unknown; error?: RpcError }
  /** Every connected website and its sub-wallet address: the background answers eth_accounts from it. */
  | { type: "connections"; list: { origin: string; address: string }[] }
  /** Keeps the service worker awake while the panel is open. */
  | { type: "ping" };

/** An EIP-1193 error as it crosses the ports (the page's provider turns it into an Error with this code). */
export function rpcError(code: number, message: string): RpcError {
  return { code, message };
}
