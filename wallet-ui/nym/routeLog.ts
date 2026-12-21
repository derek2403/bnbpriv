// Every request the wallet makes, with the route it took: the Network panel's recent list, the latency stats and
// the routing report all read this. Only the host, path and timing are kept, never bodies or query strings.
import type { RouteKind } from "./hosts";
import { createStore } from "./store";

/** mixnet: through Nym. local: this app's origin, data: or blob:. direct: fast mode only. blocked: refused here. */
export type Via = "mixnet" | "local" | "direct" | "blocked";
/** Requests made by the wallet's own plumbing rather than by a feature; left out of the latency stats. */
export type RouteTag = "probe" | "warm-up" | "self-test";

export interface RouteEntry {
  id: number;
  /** When the request finished (epoch ms). */
  at: number;
  host: string;
  path: string;
  method: string;
  kind: RouteKind;
  via: Via;
  ms: number;
  ok: boolean;
  status?: number;
  error?: string;
  /** JSON-RPC method(s), for blockchain requests. */
  rpc?: string;
  tag?: RouteTag;
}

const MAX_ENTRIES = 300;
let nextId = 1;
const store = createStore<readonly RouteEntry[]>([]);

export const getRouteLog = store.get;
export const subscribeRouteLog = store.subscribe;

export function recordRoute(entry: Omit<RouteEntry, "id" | "at">): RouteEntry {
  const full: RouteEntry = { ...entry, id: nextId++, at: Date.now() };
  store.update((log) => (log.length >= MAX_ENTRIES ? [...log.slice(log.length - MAX_ENTRIES + 1), full] : [...log, full]));
  return full;
}

export function clearRouteLog() {
  store.set([]);
}

export const errorText = (e: unknown) => {
  const text = e instanceof Error ? `${e.name === "Error" ? "" : `${e.name}: `}${e.message}` : String(e);
  return text.length > 240 ? `${text.slice(0, 239)}…` : text;
};
