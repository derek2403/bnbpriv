# Nym routing for the wallet UI

Every request the wallet sends to another host goes through the Nym mixnet, using `@nymproject/mix-fetch` 3.1.2. Nothing falls back to the clearnet. If the tunnel is down, requests fail. The page's Content Security Policy blocks direct connections, so code that skips the routed fetch fails too. See docs/ARCHITECTURE.md §9.

| File | What it does |
|---|---|
| `tunnel.ts` | `ensureTunnel()`: imports mix-fetch on first use, sets up the tunnel and resolves once a first answer has come back through it. `whenConnected()` resolves as soon as it connects: the wallet's own reads go out then, and the first answer to any of them makes the tunnel ready (the IP echo and the first RPC node are asked only if the wallet sends nothing, one of its requests fails, or nothing answers within 15 s). `unlessTunnelFails()` fails a read sent while connecting along with the tunnel. Also the tunnel state store, stall detection (`noteMixnetResult()`), `reloadToReconnect()` / `reconnectIfFailed()` / `autoReconnect()` / `canAutoReconnect()`, `warmOnConnect()`, `warmLater()` and `warmHosts()`. |
| `routedFetch.ts` | `routedFetch` (a drop-in `fetch`), `installGlobalFetch()`, the leak guard, fast mode (`setFastMode`, `setFastModeAccount`), same-origin mirrors, and `mixnetWritesInFlight()`. Fails at once while the tunnel is marked failed. |
| `routeLog.ts` | Records each request's host, kind, route, time and status. Bodies and query strings are never stored. |
| `selfTest.ts` | Compares IPs, checks that direct requests are blocked, gives latency per kind, and builds the Markdown routing report. |
| `hosts.ts` | The hosts the wallet uses and the kind of request each one carries. |
| `hooks.ts` | React hooks over the stores (`useTunnel`, `useRouteLog`, `useSelfTest`, `useFastMode`). |
| `../NetworkPanel.tsx` | The Profile card that shows all of the above. Its CSS is at the end of `wallet.css`. |
| `../NetworkBanner.tsx` | The reconnect bar on every screen while the tunnel is down (see Stall detection). Its CSS is in `receive.css`. |

`index.ts` re-exports everything except the hooks.

## Wiring it in

In the app's client entry, before creating the live core:

```ts
import { createSnap } from "@snap/utils";
import { ensureTunnel, installGlobalFetch, mirrorHost, reconnectIfFailed, registerHost, routedFetch, setFastModeAccount, warmOnConnect, ZAMA_KEY_HOST } from "../wallet-ui/nym";

installGlobalFetch(); // window.fetch -> routedFetch (the Zama SDK calls the global fetch), plus the XHR/sendBeacon guard
mirrorHost(ZAMA_KEY_HOST, "/zama-keys"); // only if the app serves Zama's key bucket from its own origin, as the web and mobile apps and the extension do (ARCHITECTURE §9)
registerHost(new URL(backendUrl).host, "backend"); // so the panel names it

// Optional: the host to open instead of WARM_TARGETS when the wallet asks nothing as the tunnel connects (snap.ts: the user's own RPC). Call before ensureTunnel().
warmOnConnect({ url: ownRpc, init: { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' } });
ensureTunnel() // the wallet's own first reads (routedFetch waits for whenConnected()) are the first requests through it
  .catch(() => reconnectIfFailed(3)); // a new tunnel needs a page reload; give up after 3 page loads

const snap = createSnap({ mode: "live", fetch: routedFetch, backendUrl /* , storage, … */ });
setFastModeAccount(() => (snap.keys.isUnlocked() ? snap.keys.address() : undefined)); // fast mode: main account only
```

- You don't have to await `ensureTunnel()` before creating the core. Every mixnet request waits for the tunnel by itself, and fails with a `TunnelError` if it couldn't connect.
- Pass `routedFetch` as `config.fetch`. The core hands it to viem's `http` transport as `fetchFn` for BNB testnet RPC. The Zama SDK's Sepolia key check and relayer calls use the global fetch, which `installGlobalFetch()` has already replaced.
- On the server, `installGlobalFetch()` does nothing, and `routedFetch` refuses external requests because there is no tunnel. Run all of this in client code only.
- To show the panel, add `<NetworkPanel />` to Profile in `Desktop.tsx`, next to `<SecurityCard />`. It replaces the static "Network privacy · Nym mixnet" row in the Privacy card.
- `<NetworkBanner />` is rendered once in `Wallet.tsx`, so the reconnect bar shows on every screen.
- The tunnel only starts when something calls `ensureTunnel()` or sends a routed request. The panel's Connect button calls `ensureTunnel()` too.

## Headers

Zama's multithreaded encryption needs cross-origin isolation, and the CSP is what makes "no bypass" true:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: credentialless
Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval' 'unsafe-inline'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' data: blob: https://validator.nymtech.net wss:
```

- `connect-src`: only the app's own origin, `https://validator.nymtech.net` (the Nym directory, used to find a gateway) and `wss:` (the entry gateway). Everything else is blocked, including `fetch`, XHR, `sendBeacon` and `EventSource`. Requests from the Zama SDK's workers are blocked too.
- `worker-src 'self' blob:`: mix-fetch and the Zama SDK start their workers from `blob:` URLs.
- `script-src 'wasm-unsafe-eval'`: mix-fetch and Zama compile WebAssembly. Next.js needs `'unsafe-inline'` for its inline bootstrap scripts, and `next dev` also needs `'unsafe-eval'` (dev only).
- Fast mode needs `https://relayer.testnet.zama.org` added to `connect-src`. Without it, a proof upload that fast mode would send direct is blocked. It then goes through the mixnet, and the panel says so. Adding the relayer means the CSP no longer blocks direct calls to that one host for any code. Keep it out of the default build unless fast mode is wanted.
- The browser extension's side panel routes the same way. See the next section.

## In the browser extension

The side panel (`apps/ext`, Chrome MV3) runs the same code: `nymAvailable()` is true there, and live mode locks the page and routes through the mixnet by default. Checked in Chrome for Testing 1223 with the unpacked build, on 22 December 2026:

- **The worker starts as it is.** mix-tunnel 0.3.7 (under mix-fetch 3.1.2) builds its worker with rollup-plugin-web-worker-loader: the worker script is inlined as base64 and started with `new Worker(URL.createObjectURL(blob))`. The ~10 MB smolmix WebAssembly is inlined as base64 in that script and compiled with `WebAssembly.instantiate`, so it needs `'wasm-unsafe-eval'` and makes no network request. The manifest's `script-src 'self' 'wasm-unsafe-eval'` doesn't stop the `blob:` worker: Chrome exempts `blob:chrome-extension://…` URLs from the extension's `script-src` and `worker-src`, even from a `worker-src 'none'`. A `data:` worker is blocked. Zama's SDK (`@fhevm/sdk` and its TFHE threads) starts `blob:` workers too. No patch or packaged worker file is needed.
- **The CSP is the meta tag, not the manifest.** `lockToMixnet()` adds the same `connect-src` meta tag as on the web, and Chrome enforces it on the side panel and on the `blob:` workers it starts afterwards: a direct `fetch` from the page or from a `blob:` worker is blocked, and `https://validator.nymtech.net` is allowed. The manifest has no `connect-src`, because a policy there would apply in every mode, including demo mode, the mixnet turned off, and fast mode's relayer. See the comment in `apps/ext/wxt.config.ts`.
- **Prices.** With the mixnet off, the extension asks Binance and Yahoo Finance itself (about 20 requests per poll). Through the mixnet, every one of those requests hit the 7 s timeout, so it asks the web app's `https://snapwallet.xyz/api/quotes` instead. That is one request, about 2 s once warm.
- **Zama's key.** Since 22 December 2026 the key and CRS are mirrored into the build and read from `chrome-extension://<id>/zama-keys/`, which the lock's `connect-src 'self'` allows, so they no longer come through the mixnet (see `apps/ext/README.md`).
- **Websites.** A connected website's reads are sent by the side panel through the mixnet on the core's separate unbatched client, never from the page.
- **Measured.** The tunnel was ready in 18 to 38 s. A routed `eth_blockNumber` took 7 to 8 s on a cold host. Creating a wallet, reloading and unlocking, and both self-test checks passed. The only direct connections were `validator.nymtech.net` and one `wss:` gateway, and nothing logged a worker CSP error.
- Firefox wasn't tested. The extension relies on Chrome's side panel anyway.

## Fast mode

Fast mode is off by default and stored on the device in `localStorage["snap-fast-mode"]`. When it's on, the only requests that skip the mixnet are those to `relayer.testnet.zama.org` under `/v2/input-proof`: the encryption proof upload and the polls for that same job, and only for proofs whose `userAddress` is the main account (the app sets it with `setFastModeAccount`). Through the mixnet an encryption with its proof takes about 35 s; direct, about 4 s. The relayer then sees the user's IP address together with the main account's address. Proofs for a sub-wallet or a one-time receive address, and the polls of their jobs, always go through the mixnet: sent direct, the shared IP address would let the relayer link them to the main account. Every other request still goes through the mixnet.

## Stall detection

Nym's client can keep reporting "ready" while its gateway or exit has stopped forwarding anything; every request then just waits for its timeout. `routedFetch` tells `tunnel.ts` how each mixnet request ended (`noteMixnetResult`):

- After 3 failures in a row that each took at least 15 s, with nothing answered for 45 s, two check requests go out together: the IP echo and the BNB RPC's `eth_chainId`, 20 s each.
- If neither answers (and no other request answered meanwhile), the tunnel is marked failed: "The mixnet connection stopped answering." From then on `routedFetch` fails every mixnet request at once with a `TunnelError` instead of letting it wait. Nothing falls back to the clearnet.
- A very slow tunnel can look the same (everything queued behind a long upload), so if a request still in flight answers later, the tunnel counts as ready again.
- `NetworkBanner.tsx` shows a bar on every screen while the tunnel is down, with Reconnect and Not now. It reconnects by itself (a page reload) after a 10 s countdown, unless the user is typing in a field or a request that may change something (a transaction, a proof upload, a relay or faucet call; `mixnetWritesInFlight()`) is still waiting for its answer, for at most 2 minutes. Automatic reloads are capped at 3 per 15 minutes (`canAutoReconnect`, counted in `sessionStorage`), because a working tunnel resets the page-load count and tunnels that connect, stall and reload could otherwise loop. Not now hides the bar; Profile's Network panel keeps a Reconnect button.
- The core's routed RPC calls give each provider 25 s, counted from when the tunnel is ready (`SnapConfig.networkReady`), with no retry on the same provider, then move to the next one (utils/src/live/transport.ts): once connected a read answers in a few seconds, and a stalled tunnel is caught here, not by waiting.

Tested by cutting the network on 22 December 2026: the bar showed after 94 s, requests then failed in 1 ms, and the wallet worked again 38 s after the network came back.

## Hosts to warm

The first request to a host through the mixnet takes 7 to 23 s, because the exit resolves the host and opens a TLS connection. Later requests take about 0.5 to 0.8 s. The tunnel carries requests roughly one after another (20 sent together come back about 1.2 s apart), so nothing is sent beside the wallet's first reads: a warm-up to the same host would only open a second connection. What is warmed, and when:

- `https://bsc-prebsc-dataseed.bnbchain.org`: `eth_chainId` (`WARM_TARGETS`, the first public BNB testnet RPC, utils/src/rpc.ts), only when the wallet sends nothing within 250 ms of connecting (the unlock screen), one of its requests fails, or nothing has answered after 15 s; together with the IP echo
- `https://relayer.testnet.zama.org/v2/keyurl` (Zama relayer), once the tunnel is ready: the decryption asks it right after the balance read
- the IP echo, otherwise 30 s after the first private balance read (`warmLater()`, snap.ts)

Zama's Sepolia key check is made by the encryption setup itself, after the first decryption, and kept on the device for a day (utils/src/live/zama.ts, zamaPublic.ts). The SNAP! backend is opened by Home's own reads.

`warmOnConnect(target)` replaces `WARM_TARGETS` (snap.ts passes the user's own RPC when one is set; its path, where the API key is, shows as `/••••` in the route log). `warmHosts(targets)` sends each URL once per page: a host already warmed at connect is not asked again. On the web and mobile apps, quotes come from the app's own `/api/quotes` route, which is same origin.

## Self-test and routing report

`runSelfTest()` (the panel's Run button) runs these checks:

1. **IP comparison.** It asks `https://api.ipify.org` for the caller's IP through the mixnet, which returns a Nym exit's address. It then sends the same request with the browser's own fetch. With the CSP in place that request is blocked, and the test listens for the `securitypolicyviolation` event to confirm the block came from the CSP.
2. **Bypass check.** It sends `eth_blockNumber` straight to the RPC host with both fetch and XHR. Both must be blocked. It then sends the same request through the mixnet, which should return a block number.

Latency per kind of request comes from the route log. Probe and warm-up requests are left out. `routingReport()` returns Markdown with every flow and its route, the tunnel timings, the self-test results, latency per kind and the hosts seen. The panel's "Copy routing report" button copies it.

Measured in headless Chrome with the CSP above, on 22 December 2026:

- Tunnel ready in 11.7 to 24.2 s: 6 to 17 s to set up, plus 5 to 8 s for the probe.
- One attempt in three got an exit that forwarded nothing. The probe caught it, and a reload fixed it.
- RPC median 0.5 to 0.7 s.
- The page connected directly only to `validator.nymtech.net`, plus one `wss:` gateway.

## Limits

- mix-fetch sets up the tunnel only once per page, and `disconnectMixTunnel()` leaves it unusable until a reload. To reconnect, the page has to reload. `reloadToReconnect()` counts attempts in `sessionStorage`.
- A stall is noticed only after a few slow failures and a quiet period, so the requests made in the first minute or two of a stall still wait for their timeout.
- All requests leave through the same exit during a page's life. The core keeps two of a wallet's addresses out of one request (unbatched reads for sub-wallets, one-time addresses and websites), but timing and the exit's IP could still link them.
- An aborted or timed-out mixnet request rejects at once, but the request inside the tunnel still runs to completion. mix-fetch always sends `Accept-Encoding: identity`.
- `routedFetch` sets `Accept: application/json` when the caller sets no Accept header. Otherwise mix-fetch sends a browser's HTML Accept header.
- The log shows JSON-RPC method names only when the body is passed in `init`, not inside a `Request`.
- To see mix-fetch's own logs, set `localStorage["snap-nym-debug"] = "1"`.
