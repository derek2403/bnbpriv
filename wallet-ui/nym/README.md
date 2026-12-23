# Nym routing for the wallet UI

Nym where it protects you. Every request the wallet sends to another host has a **route class** (`utils/src/routing.ts`): `public` (names none of the user's addresses), `main` (names the main account) or `account` (names one of the user's accounts, or is a third-party app server). The **network mode** decides which classes go direct and which through the Nym mixnet (`@nymproject/mix-fetch` 3.1.2):

| mode | public | main account | accounts | the user's own RPC may carry |
|---|---|---|---|---|
| **Balanced** (default) | direct | direct | Nym | public + main only |
| **Maximum** | Nym | Nym | Nym | public + main only (through Nym) |
| **Fast** | direct | direct | direct | everything |

In every mode no single request names two of the user's addresses, and anything that can't be classified goes through Nym (fail-closed). A Nym request never falls back to the clearnet: if the tunnel is down, it fails. The page's Content Security Policy lets it reach only this origin, Nym and, in Balanced, the fixed list of direct hosts (`DIRECT_HOSTS`), so code that skips the routed fetch fails too. See docs/ARCHITECTURE.md §9.

| File | What it does |
|---|---|
| `mode.ts` | The network mode: `networkMode()` (migrates the old `snap-nym` / `snap-fast-mode` keys once), `setNetworkMode()` (applies at once, or reloads when the page's policy can't take it), `canSwitchNow()`, `loadedPolicy()` / `notePolicy()` / `directAllowed()` (the policy this page installed), `onModeApplied()`, and the one-time "now Balanced" notice. No network, no heavy imports. |
| `tunnel.ts` | `ensureTunnel()`: imports mix-fetch on first use, sets up the tunnel and resolves once a first answer has come back through it. `whenConnected()` resolves as soon as it connects: the wallet's own reads go out then, and the first answer to any of them makes the tunnel ready (the IP echo and the first RPC node are asked only if the wallet sends nothing, one of its requests fails, or nothing answers within 15 s). `unlessTunnelFails()` fails a read sent while connecting along with the tunnel. Also the tunnel state store, stall detection (`noteMixnetResult()`), `reloadToReconnect()` / `reconnectIfFailed()` / `autoReconnect()` / `canAutoReconnect()` / `autoReconnectAllowed()` (Maximum only), `warmOnConnect()`, `warmLater()` and `warmHosts()`. |
| `routedFetch.ts` | `fetchFor(route)` (the core's `SnapConfig.fetchFor`: direct or Nym per request, from the current mode), `routedFetch` (= the account route, for old imports), `installGlobalFetch()` (the global fetch classifies its own requests: `globalRoute`), `setMainAddress()`, the quiet window (`noteMainAction()`), the leak guard, same-origin mirrors, and `mixnetWritesInFlight()`. A Nym request fails at once while the tunnel is marked failed. |
| `routeLog.ts` | Records each request's host, kind, route class, route taken, time and status, plus uncapped session counts by route taken and class (`getRouteCounts()`). Bodies and query strings are never stored. |
| `selfTest.ts` | Compares IPs, checks that direct requests to a host outside the policy are blocked, gives latency per kind, and builds the Markdown routing report (mode, flows by class, counts). |
| `hosts.ts` | The hosts the wallet uses, the kind of request each one carries, and `DIRECT_HOSTS` (what a Balanced page may reach directly). |
| `hooks.ts` | React hooks over the stores (`useTunnel`, `useRouteLog`, `useSelfTest`, `useRouteCounts`, `useNetworkMode`, `useModeNotice`, `useNymNeeded`). |
| `../NetworkPanel.tsx` | `NetworkModeSetting` (the Privacy card's Balanced / Maximum / Fast choice) and the Profile panel: the rule, the counts, the tunnel, the self-test, latency and the route log. Its CSS is at the end of `wallet.css`. |
| `../NetworkBanner.tsx` | The reconnect bar on every screen while the tunnel is down (see Stall detection), and the one-time "now Balanced" notice. Its CSS is in `receive.css`. |
| `../ViaNym.tsx` | The "via Nym" marker for anything that names an account (nothing in Fast or demo mode). |
| `../LoadingNote.tsx` | Says "connecting to Nym" only when the screen's own read is on a Nym route (`route` prop). |

`index.ts` re-exports everything except the hooks.

## Wiring it in

`wallet-ui/snap.ts` does all of this (`loadNym`, `routeFetch`, `getSnap`); in short, in client code only:

```ts
import { createSnap, viaFor } from "@snap/utils";
import * as nym from "../wallet-ui/nym";

const mode = nym.networkMode(); // Balanced unless the user chose otherwise
if (mode !== "fast") {
  installPolicy(mode); // a meta CSP: this origin, Nym, and in Balanced nym.DIRECT_HOSTS (+ the own RPC host); then nym.notePolicy(mode, hosts)
  nym.installGlobalFetch(); // the Zama SDK's global fetch, classified per request (relayer: by the address in its body)
  nym.mirrorHost(nym.ZAMA_KEY_HOST, "/zama-keys"); // the key bucket from this origin (ARCHITECTURE §9)
  if (mode === "maximum") nym.ensureTunnel().catch(() => nym.reconnectIfFailed(3)); // the main account needs it at once
  else afterFirstBalance(() => setTimeout(() => nym.ensureTunnel().catch(() => {}), 1_000 + Math.random() * 3_000)); // Balanced: lazily
}

const snap = createSnap({
  mode: "live",
  fetchFor: nym.fetchFor, // each request's route class picks direct or Nym, per request
  networkMode: nym.networkMode, // read per request: a switch applies at once
  networkReady: async (route) => { if (viaFor(nym.networkMode(), route) === "nym") await nym.whenConnected(); },
  backendUrl /* , storage, … */,
});
nym.setMainAddress(() => (snap.keys.isUnlocked() ? snap.keys.address() : undefined)); // relayer requests for the main account are "main"
```

- Nothing has to wait for the tunnel before the core exists. A Nym request waits for it by itself (`whenConnected` for reads, `ensureTunnel` for writes) and fails with a `TunnelError` if it couldn't connect. In Balanced the first account request opens it if the background open hasn't yet.
- The core picks each request's class where it is made: `publicClient` carries public and main-account reads (one batch, one route), `soloClient` and `siteClient` are the account route, and `deps.publicFetch` / `deps.fetch` / `deps.accountFetch` the HTTP routes (utils/src/live/deps.ts). viem's `http` transport gets the route's fetch as `fetchFn`; the user's own RPC is never tried for an account request outside Fast.
- The global fetch (the Zama SDK, anything else) has no class from its caller: Zama's relayer is classified from the `userAddress` (or `delegateAddress`) in its body, and a job's polls follow its POST; Zama's key bucket and the Sepolia RPC are public; anything else is `account` (fail-closed).
- An account's reads through Nym wait out a quiet window of 2 to 6 s (random) after any main-account action (a transaction, an encryption proof, a backend call that does something), so the two can't be paired by timing. The core also spaces account-route RPC requests 250 to 900 ms apart.
- On the server, `installGlobalFetch()` does nothing, and a Nym request fails because there is no tunnel.
- `<NetworkModeSetting />` and `<NetworkPanel />` are in Profile (`Desktop.tsx`); `<NetworkBanner />` is rendered once in `Wallet.tsx`.

## Headers

Zama's multithreaded encryption needs cross-origin isolation, and the CSP is what makes "no bypass" true:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: credentialless
Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval' 'unsafe-inline'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:
```

plus the `connect-src` that `snap.ts` adds as a meta tag for the mode (a meta CSP can only tighten the page's policy, never loosen it):

- **Maximum:** `connect-src 'self' data: blob: https://validator.nymtech.net wss:`. Only the app's own origin, the Nym directory (used to find a gateway) and `wss:` (the entry gateway). Everything else is blocked, including `fetch`, XHR, `sendBeacon` and `EventSource`, from the page and from the Zama SDK's workers.
- **Balanced:** the same plus `https://` each of `DIRECT_HOSTS` (the four public BNB testnet nodes, the Sepolia RPC, `relayer.testnet.zama.org`, Zama's key bucket, `api.snapwallet.xyz`, `snapwallet.xyz`) and the user's own RPC host when it is set at load. They carry public and main-account requests only; the third-party app servers are never listed. A host the policy doesn't list (an RPC URL saved later) is sent through Nym instead until the page reloads.
- **Fast:** none.
- `worker-src 'self' blob:`: mix-fetch and the Zama SDK start their workers from `blob:` URLs.
- `script-src 'wasm-unsafe-eval'`: mix-fetch and Zama compile WebAssembly. Next.js needs `'unsafe-inline'` for its inline bootstrap scripts, and `next dev` also needs `'unsafe-eval'` (dev only).
- Switching mode: Balanced → Maximum and Fast → Balanced or Maximum apply at once (the tighter policy is added); Maximum → anything and Balanced → Fast reload the page (the wallet stays unlocked: the session token is in `sessionStorage`). Refused while a transaction is still being sent.
- The browser extension's side panel routes the same way. See the next section.

## In the browser extension

The side panel (`apps/ext`, Chrome MV3) runs the same code: `nymAvailable()` is true there, and live mode locks the page and routes through the mixnet by default. Checked in Chrome for Testing 1223 with the unpacked build, on 22 December 2026:

- **The worker starts as it is.** mix-tunnel 0.3.7 (under mix-fetch 3.1.2) builds its worker with rollup-plugin-web-worker-loader: the worker script is inlined as base64 and started with `new Worker(URL.createObjectURL(blob))`. The ~10 MB smolmix WebAssembly is inlined as base64 in that script and compiled with `WebAssembly.instantiate`, so it needs `'wasm-unsafe-eval'` and makes no network request. The manifest's `script-src 'self' 'wasm-unsafe-eval'` doesn't stop the `blob:` worker: Chrome exempts `blob:chrome-extension://…` URLs from the extension's `script-src` and `worker-src`, even from a `worker-src 'none'`. A `data:` worker is blocked. Zama's SDK (`@fhevm/sdk` and its TFHE threads) starts `blob:` workers too. No patch or packaged worker file is needed.
- **The CSP is the meta tag, not the manifest.** `installPolicy()` (snap.ts) adds the same `connect-src` meta tag as on the web, and Chrome enforces it on the side panel and on the `blob:` workers it starts afterwards: a direct `fetch` from the page or from a `blob:` worker is blocked, and `https://validator.nymtech.net` is allowed. The manifest has no `connect-src`, because a policy there would apply in every mode, including demo mode and Fast. See the comment in `apps/ext/wxt.config.ts`.
- **Prices.** In Fast and demo mode the extension asks Binance and Yahoo Finance itself (about 20 requests per poll). Otherwise it asks the web app's `https://snapwallet.xyz/api/quotes` on the public route: one request, direct in Balanced, through Nym in Maximum (where each of the 20 hit the 7 s timeout).
- **Zama's key.** Since 22 December 2026 the key and CRS are mirrored into the build and read from `chrome-extension://<id>/zama-keys/`, which the lock's `connect-src 'self'` allows, so they no longer come through the mixnet (see `apps/ext/README.md`).
- **Websites.** A connected website's reads are sent by the side panel through the mixnet on the core's separate unbatched client, never from the page.
- **Measured.** The tunnel was ready in 18 to 38 s. A routed `eth_blockNumber` took 7 to 8 s on a cold host. Creating a wallet, reloading and unlocking, and both self-test checks passed. The only direct connections were `validator.nymtech.net` and one `wss:` gateway, and nothing logged a worker CSP error.
- Firefox wasn't tested. The extension relies on Chrome's side panel anyway.

## Network modes

Stored on the device in `localStorage["snap-network-mode"]` (`mode.ts`), chosen in Profile > Privacy > Network privacy. The first read migrates the old switches once: `snap-nym = "off"` (the only explicit opt-out) becomes Fast; everything else, including the old `snap-fast-mode`, becomes Balanced. Nobody lands in Maximum without choosing it. An existing wallet that moved to Balanced sees a one-time notice (NetworkBanner).

- **Balanced** (default): Home's balance, the main account's transactions, the gas station, the faucet, prices and public chain data go direct, so Home loads in seconds and never waits for Nym. Anything naming one of the user's accounts goes through Nym: its balances, nonce, code, allowances, positions, sends, the sponsor, relay withdrawals and sweeps, its Zama proofs and decryption, and every app server. The tunnel opens in the background 1 to 4 s after the first balance, or as soon as an account needs it, and never reloads the page by itself.
- **Maximum**: everything through Nym, as before Balanced existed. The tunnel opens at load.
- **Fast**: no Nym. The settings say plainly: "Your RPC provider can link your accounts to you."

The old fast mode (the main account's encryption proofs direct) is part of Balanced.

## Stall detection

Nym's client can keep reporting "ready" while its gateway or exit has stopped forwarding anything; every request then just waits for its timeout. `routedFetch` tells `tunnel.ts` how each mixnet request ended (`noteMixnetResult`):

- After 3 failures in a row that each took at least 15 s, with nothing answered for 45 s, two check requests go out together: the IP echo and the BNB RPC's `eth_chainId`, 20 s each.
- If neither answers (and no other request answered meanwhile), the tunnel is marked failed: "The mixnet connection stopped answering." From then on `routedFetch` fails every mixnet request at once with a `TunnelError` instead of letting it wait. Nothing falls back to the clearnet.
- A very slow tunnel can look the same (everything queued behind a long upload), so if a request still in flight answers later, the tunnel counts as ready again.
- `NetworkBanner.tsx` shows a bar on every screen while the tunnel is down, with Reconnect and Not now. In Balanced it shows only once an account's request needed the tunnel and failed ("Your accounts can't be refreshed privately right now. Your main account works as usual."), and never reloads by itself. In Maximum it reconnects by itself (a page reload) after a 10 s countdown, unless the user is typing in a field or a request that may change something (a transaction, a proof upload, a relay or faucet call; `mixnetWritesInFlight()`) is still waiting for its answer, for at most 2 minutes. Automatic reloads are capped at 3 per 15 minutes (`canAutoReconnect`, counted in `sessionStorage`), because a working tunnel resets the page-load count and tunnels that connect, stall and reload could otherwise loop. Not now hides the bar; Profile's Network panel keeps a Reconnect button.
- The core's routed RPC calls give each provider 25 s, counted from when the tunnel is ready (`SnapConfig.networkReady`), with no retry on the same provider, then move to the next one (utils/src/live/transport.ts): once connected a read answers in a few seconds, and a stalled tunnel is caught here, not by waiting.

Tested by cutting the network on 22 December 2026: the bar showed after 94 s, requests then failed in 1 ms, and the wallet worked again 38 s after the network came back.

## Hosts to warm

The first request to a host through the mixnet takes 7 to 23 s, because the exit resolves the host and opens a TLS connection. Later requests take about 0.5 to 0.8 s. The tunnel carries requests roughly one after another (20 sent together come back about 1.2 s apart), so nothing is sent beside the wallet's first reads: a warm-up to the same host would only open a second connection. What is warmed, and when:

In Balanced the wallet's first requests through the tunnel are an account's (the main account goes direct), so the same rules apply to them.

- `https://bsc-prebsc-dataseed.bnbchain.org`: `eth_chainId` (`WARM_TARGETS`, the first public BNB testnet RPC, utils/src/rpc.ts), only when the wallet sends nothing within 250 ms of connecting (the unlock screen), one of its requests fails, or nothing has answered after 15 s; together with the IP echo
- `https://relayer.testnet.zama.org/v2/keyurl` (Zama relayer), once the tunnel is ready: the decryption asks it right after the balance read
- the IP echo, otherwise 30 s after the first private balance read (`warmLater()`, snap.ts), once the tunnel is up (it never opens the tunnel itself)

Zama's Sepolia key check is made by the encryption setup itself, after the first decryption, and kept on the device for a day (utils/src/live/zama.ts, zamaPublic.ts). The SNAP! backend is opened by Home's own reads.

`warmOnConnect(target)` replaces `WARM_TARGETS` (snap.ts passes the user's own RPC when one is set, in Maximum; its path, where the API key is, shows as `/••••` in the route log). `warmHosts(targets)` sends each URL once per page: a host already warmed at connect is not asked again. On the web and mobile apps, quotes come from the app's own `/api/quotes` route, which is same origin.

## Self-test and routing report

`runSelfTest()` (the panel's Run button) runs these checks:

1. **IP comparison.** It asks `https://api.ipify.org` for the caller's IP through the mixnet, which returns a Nym exit's address. It then sends the same request with the browser's own fetch. With the CSP in place that request is blocked, and the test listens for the `securitypolicyviolation` event to confirm the block came from the CSP.
2. **Bypass check.** It sends a request straight to a host outside the page's policy with both fetch and XHR. Both must be blocked. It then sends the same request through the mixnet, which should answer. In Maximum that is `eth_blockNumber` to the RPC host; in Balanced, which lets the RPC host through for public and main-account reads, the IP echo.

Latency per kind of request comes from the route log. Probe and warm-up requests are left out. `routingReport()` returns Markdown with the mode, every flow with its class and route, the session's counts by class (direct vs Nym), the tunnel timings, the self-test results, latency per kind and the hosts seen. The panel's "Copy routing report" button copies it.

Measured in headless Chrome with the CSP above, on 22 December 2026:

- Tunnel ready in 11.7 to 24.2 s: 6 to 17 s to set up, plus 5 to 8 s for the probe.
- One attempt in three got an exit that forwarded nothing. The probe caught it, and a reload fixed it.
- RPC median 0.5 to 0.7 s.
- The page connected directly only to `validator.nymtech.net`, plus one `wss:` gateway.

## Limits

- mix-fetch sets up the tunnel only once per page, and `disconnectMixTunnel()` leaves it unusable until a reload. To reconnect, the page has to reload. `reloadToReconnect()` counts attempts in `sessionStorage`.
- A stall is noticed only after a few slow failures and a quiet period, so the requests made in the first minute or two of a stall still wait for their timeout.
- All Nym requests leave through the same exit during a page's life. The core keeps two of a wallet's addresses out of one request (unbatched reads for sub-wallets, one-time addresses and websites), and the quiet window and the core's spacing make timing correlation harder, but the exit's IP could still link the accounts to one another (never to the user's IP).
- In Balanced the RPC and SNAP!'s server see the user's IP address with the main account. That is the trade: the main account is public on-chain already and Zama encrypts its amounts.
- An aborted or timed-out mixnet request rejects at once, but the request inside the tunnel still runs to completion. mix-fetch always sends `Accept-Encoding: identity`.
- `routedFetch` sets `Accept: application/json` when the caller sets no Accept header. Otherwise mix-fetch sends a browser's HTML Accept header.
- The log shows JSON-RPC method names only when the body is passed in `init`, not inside a `Request`.
- To see mix-fetch's own logs, set `localStorage["snap-nym-debug"] = "1"`.
