// Nym mixnet routing for the wallet UI. See README.md for how the apps wire it in.
export { autoReconnect, canAutoReconnect, ensureTunnel, getTunnelSnapshot, noteMixnetResult, reconnectIfFailed, reloadToReconnect, subscribeTunnel, TunnelError, WARM_TARGETS, warmHosts, warmLater, warmOnConnect, whenConnected } from "./tunnel";
export type { TunnelPhase, TunnelState, WarmResult, WarmTarget } from "./tunnel";
export { installGlobalFetch, installLeakGuard, isFastMode, mirrorHost, mixnetWritesInFlight, nativeFetch, RouteRefusedError, routedFetch, setFastMode, setFastModeAccount } from "./routedFetch";
export { clearRouteLog, getRouteLog, subscribeRouteLog } from "./routeLog";
export type { RouteEntry, Via } from "./routeLog";
export { compareIps, latencyByKind, routingReport, runSelfTest, testBypass } from "./selfTest";
export type { BypassTest, IpComparison, KindStats, SelfTestResult } from "./selfTest";
export { classify, IP_ECHO_URL, KIND_LABEL, registerHost, RPC_URL, ZAMA_KEY_HOST } from "./hosts";
export type { RouteKind } from "./hosts";
