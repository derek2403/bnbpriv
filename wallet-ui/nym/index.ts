// Nym mixnet routing for the wallet UI. See README.md for how the apps wire it in.
export { ensureTunnel, getTunnelSnapshot, MAX_ATTEMPTS, reconnectTunnel, RECONNECTING_TEXT, reloadToReconnect, subscribeTunnel, TunnelError, TunnelResetError, tunnelReconnecting, UNREACHABLE_TEXT, WARM_TARGETS, warmHosts, warmLater, warmOnConnect, whenConnected, whenTunnelSettled, startTunnel, switchExit, resetTunnel } from "./tunnel";
export type { TunnelPhase, TunnelState, WarmResult, WarmTarget } from "./tunnel";
export { fetchFor, getNymNeeded, installGlobalFetch, installLeakGuard, mirrorHost, mixnetWritesInFlight, nativeFetch, noteMainAction, RouteRefusedError, routedFetch, setMainAddress, subscribeNymNeeded } from "./routedFetch";
export { canSwitchNow, directAllowed, dismissModeNotice, loadedPolicy, modeNoticePending, networkMode, notePolicy, onModeApplied, setNetworkMode, subscribeNetworkMode, switchReloads } from "./mode";
export { clearRouteLog, getRouteCounts, getRouteLog, subscribeRouteCounts, subscribeRouteLog } from "./routeLog";
export type { RouteCounts, RouteEntry, Via } from "./routeLog";
export { compareIps, latencyByKind, routingReport, runSelfTest, testBypass } from "./selfTest";
export type { BypassTest, IpComparison, KindStats, SelfTestResult } from "./selfTest";
export { classify, DIRECT_HOSTS, IP_ECHO_URL, KIND_LABEL, registerHost, RPC_URL, ZAMA_KEY_HOST } from "./hosts";
export type { RouteKind } from "./hosts";
