"use client";
// React hooks over the Nym stores. On the server everything reads as idle, empty and the default mode.
import { useSyncExternalStore } from "react";
import { DEFAULT_NETWORK_MODE, type NetworkMode } from "@snap/utils/mock";

import { modeNoticePending, networkMode, subscribeModeNotice, subscribeNetworkMode } from "./mode";
import { getNymNeeded, subscribeNymNeeded } from "./routedFetch";
import { getRouteCounts, getRouteLog, SERVER_ROUTE_COUNTS, subscribeRouteCounts, subscribeRouteLog, type RouteEntry } from "./routeLog";
import { getSelfTest, subscribeSelfTest } from "./selfTest";
import { getTunnelSnapshot, SERVER_TUNNEL_STATE, subscribeTunnel } from "./tunnel";

const NO_ENTRIES: readonly RouteEntry[] = [];

export const useTunnel = () => useSyncExternalStore(subscribeTunnel, getTunnelSnapshot, () => SERVER_TUNNEL_STATE);
export const useRouteLog = () => useSyncExternalStore(subscribeRouteLog, getRouteLog, () => NO_ENTRIES);
export const useSelfTest = () => useSyncExternalStore(subscribeSelfTest, getSelfTest, () => null);
/** Requests this session by route taken (direct, Nym, blocked) and route class (public, main, account). */
export const useRouteCounts = () => useSyncExternalStore(subscribeRouteCounts, getRouteCounts, () => SERVER_ROUTE_COUNTS);
/** Balanced, Maximum or Fast (nym/mode.ts); follows a switch made at runtime. */
export const useNetworkMode = (): NetworkMode => useSyncExternalStore(subscribeNetworkMode, networkMode, () => DEFAULT_NETWORK_MODE);
/** The one-time "Network privacy is now Balanced" notice is waiting. */
export const useModeNotice = () => useSyncExternalStore(subscribeModeNotice, modeNoticePending, () => false);
/** A Nym request failed because the tunnel is down. */
export const useNymNeeded = () => useSyncExternalStore(subscribeNymNeeded, getNymNeeded, () => false);
