// Every request the wallet makes, with the route it took: the Network panel's recent list, the latency stats, the
// route counts and the routing report all read this. Only the host, path and timing are kept, never bodies or query
// strings.
import type { RouteClass } from "@snap/utils/mock";

import type { RouteKind } from "./hosts";
import { createStore } from "./store";

/**
 * mixnet: through Nym. local: this app's origin, data: or blob:. direct: straight from this device (the network mode
 * allows it for the request's route class). blocked: refused here, or kept off a direct path the page's policy blocks.
 */
export type Via = "mixnet" | "local" | "direct" | "blocked";
/** Requests made by the wallet's own plumbing rather than by a feature; left out of the latency stats and counts. */
export type RouteTag = "probe" | "warm-up" | "keepalive" | "self-test";

export interface RouteEntry {
  id: number;
  /** When the request finished (epoch ms). */
  at: number;
  host: string;
  path: string;
  method: string;
  kind: RouteKind;
  via: Via;
  /** The request's route class (utils/src/routing.ts): public, main account, or one of the user's accounts. */
  route?: RouteClass;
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

// ---- Session counters (not capped like the log) -------------------------------------------------------------------

export type CountedVia = "direct" | "mixnet" | "blocked";
/** Requests this session by route taken and route class. "local" here: a request with no class (the leak guard's). */
export type RouteCounts = Record<CountedVia, Record<RouteClass | "local", number>>;

const zero = (): Record<RouteClass | "local", number> => ({ public: 0, main: 0, account: 0, local: 0 });
const EMPTY_COUNTS: RouteCounts = { direct: zero(), mixnet: zero(), blocked: zero() };
const counts = createStore<RouteCounts>(EMPTY_COUNTS);

export const getRouteCounts = counts.get;
export const subscribeRouteCounts = counts.subscribe;
/** The snapshot to render on the server. */
export const SERVER_ROUTE_COUNTS = EMPTY_COUNTS;

function count(entry: Omit<RouteEntry, "id" | "at">) {
  if (entry.via === "local" || entry.tag) return;
  const via = entry.via;
  const route = entry.route ?? "local";
  counts.update((c) => ({ ...c, [via]: { ...c[via], [route]: c[via][route] + 1 } }));
}

/** Starts the counts again (a switch of network mode at runtime: what the panel checks depends on the mode). */
export function resetRouteCounts() {
  counts.set(EMPTY_COUNTS);
}

export function recordRoute(entry: Omit<RouteEntry, "id" | "at">): RouteEntry {
  const full: RouteEntry = { ...entry, id: nextId++, at: Date.now() };
  store.update((log) => (log.length >= MAX_ENTRIES ? [...log.slice(log.length - MAX_ENTRIES + 1), full] : [...log, full]));
  count(entry);
  return full;
}

export function clearRouteLog() {
  store.set([]);
}

export const errorText = (e: unknown) => {
  const text = e instanceof Error ? `${e.name === "Error" ? "" : `${e.name}: `}${e.message}` : String(e);
  return text.length > 240 ? `${text.slice(0, 239)}…` : text;
};
