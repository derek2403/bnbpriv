"use client";
// React hooks over the Nym stores. On the server everything reads as idle, empty and off.
import { useSyncExternalStore } from "react";

import { isFastMode, setFastMode, subscribeFastMode } from "./routedFetch";
import { getRouteLog, subscribeRouteLog, type RouteEntry } from "./routeLog";
import { getSelfTest, subscribeSelfTest } from "./selfTest";
import { getTunnelSnapshot, SERVER_TUNNEL_STATE, subscribeTunnel } from "./tunnel";

const NO_ENTRIES: readonly RouteEntry[] = [];

export const useTunnel = () => useSyncExternalStore(subscribeTunnel, getTunnelSnapshot, () => SERVER_TUNNEL_STATE);
export const useRouteLog = () => useSyncExternalStore(subscribeRouteLog, getRouteLog, () => NO_ENTRIES);
export const useSelfTest = () => useSyncExternalStore(subscribeSelfTest, getSelfTest, () => null);

export function useFastMode() {
  const on = useSyncExternalStore(subscribeFastMode, isFastMode, () => false);
  return { on, set: setFastMode };
}
