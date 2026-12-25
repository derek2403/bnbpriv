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
| `tunnel.ts` | The page's side of the tunnel: `startTunnel()` (connect early), `ensureTunnel()` (resolves once an answer has come back through it), `whenConnected()` (as soon as it connects: the wallet's own reads go out then), `sendThroughTunnel()` (one request: a read may go once more on a new connection, a write never twice), `reconnectTunnel()` (the user's Try again; `reloadToReconnect` is its older name and never reloads), `switchExit()` (the panel's New exit), `whenTunnelSettled()`, `tunnelReconnecting()`, `warmOnConnect()`, `warmLater()`, `warmHosts()`, and the tunnel state store, fed by the keeper. Keeps the keeper's memory (identities, good exits) in `localStorage["snap-nym-memory"]`. |
| `hostCore.ts` | The tunnel's keeper, pure and unit-tested with fake clients (utils/test/nym-host.test.ts): connecting and proving a connection, the keepalive, make-before-break switching, reads sent once more and writes never, two reused identities and remembered exits, the final failure and its own retries. |
| `relay.ts` | The messages between pages and the keeper over a port (`createRelay` on the keeper's side, `createPortClient` on the page's), and `canShare()`. Pure. |
| `hub.worker.ts` | The SharedWorker that runs one keeper for every tab of the site, with its Nym clients in its own thread. |
| `hubOpener.ts` | Starts or joins that SharedWorker (`extendedLifetime`, so it outlives a reload). The extension's build swaps in `hubOpener.none.ts`. |
| `hostClient.ts` | Joins the site's shared keeper, or runs one in the page (no SharedWorker, a hub that doesn't answer within 10 s, the extension, or `localStorage["snap-nym-host"] = "page"`). |
| `smolmix.ts` | Runs Nym clients without mix-tunnel's single worker: turns mix-tunnel's worker script into a factory of smolmix instances, in this thread (`inThreadClient`, the hub) or one dedicated worker each (`workerClient`, a page's own keeper); reads the gateway and exit from the client's log; identity locks and storage cleanup. |
| `reconnect.ts` | The texts and errors of reconnecting (`TunnelError`, `TunnelResetError`) and `networkBar()` (what the bar shows). Pure. |
| `routedFetch.ts` | `fetchFor(route)` (the core's `SnapConfig.fetchFor`: direct or Nym per request, from the current mode), `routedFetch` (= the account route, for old imports), `installGlobalFetch()` (the global fetch classifies its own requests: `globalRoute`), `setMainAddress()`, the quiet window (`noteMainAction()`), the leak guard, same-origin mirrors, and `mixnetWritesInFlight()`. A Nym request waits while the tunnel reconnects, and fails at once once every attempt failed. |
| `routeLog.ts` | Records each request's host, kind, route class, route taken, time and status, plus uncapped session counts by route taken and class (`getRouteCounts()`). Bodies and query strings are never stored. |
| `selfTest.ts` | Compares IPs, checks that direct requests to a host outside the policy are blocked, gives latency per kind, and builds the Markdown routing report (mode, flows by class, counts). |
| `hosts.ts` | The hosts the wallet uses, the kind of request each one carries, and `DIRECT_HOSTS` (what a Balanced page may reach directly). |
| `hooks.ts` | React hooks over the stores (`useTunnel`, `useRouteLog`, `useSelfTest`, `useRouteCounts`, `useNetworkMode`, `useModeNotice`, `useNymNeeded`). |
| `../NetworkPanel.tsx` | `NetworkModeSetting` (the Privacy card's Balanced / Maximum / Fast choice) and the Profile panel: the rule, the counts, the tunnel (connected since, shared by how many tabs, gateway and exit as Nym node keys, the last health check, background switches, New exit), the self-test, latency and the route log. Its CSS is at the end of `wallet.css`. |
| `../NetworkBanner.tsx` | The network bar: nothing while the keeper replaces an exit in the background; "Couldn't reach the mixnet." with Try again once every attempt failed (it stays while the keeper retries by itself), "Reconnecting to the mixnet…" while the user's Try again runs, and the one-time "now Balanced" notice. Its CSS is in `receive.css`. |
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
  if (mode === "maximum") nym.startTunnel(); // the main account needs it at once; the keeper retries by itself
  else afterPaint(() => nym.startTunnel()); // Balanced: early, in the background, once the page has painted
}
// snap.ts calls loadNym as the page loads (live, outside Fast), so the tunnel connects before the wallet is unlocked.

const snap = createSnap({
  mode: "live",
  fetchFor: nym.fetchFor, // each request's route class picks direct or Nym, per request
  networkMode: nym.networkMode, // read per request: a switch applies at once
  networkReady: async (route) => { if (viaFor(nym.networkMode(), route) === "nym") await nym.whenConnected(); },
  backendUrl /* , storage, … */,
});
nym.setMainAddress(() => (snap.keys.isUnlocked() ? snap.keys.address() : undefined)); // relayer requests for the main account are "main"
```

- Nothing has to wait for the tunnel before the core exists. A Nym request waits for it by itself (a read until a connection is up, a write until its exit has answered) and fails with a `TunnelError` once every attempt failed. In Balanced the first account request opens it if the background start hasn't yet.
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
- **Balanced:** the same plus `https://` each of `DIRECT_HOSTS` (the four public BNB testnet nodes, the Sepolia RPC, `relayer.testnet.zama.org`, Zama's key bucket, the backend `api.DOMAIN` and the web app `DOMAIN` (`wallet-ui/site.ts`; `snapwallet.xyz` by default), and `APP_PUBLIC_HOSTS`: the app servers that serve public market data) and the user's own RPC host when it is set at load. They carry public and main-account requests, and an app's market data, only; app hosts that only carry account requests (Aster's faucet and chain API, Flap's upload, the IP echo) are never listed. A host the policy doesn't list (an RPC URL saved later) is sent through Nym instead until the page reloads.
- **Fast:** none.
- `worker-src 'self' blob:`: mix-fetch and the Zama SDK start their workers from `blob:` URLs.
- `script-src 'wasm-unsafe-eval'`: mix-fetch and Zama compile WebAssembly. Next.js needs `'unsafe-inline'` for its inline bootstrap scripts, and `next dev` also needs `'unsafe-eval'` (dev only).
- Switching mode: Balanced → Maximum and Fast → Balanced or Maximum apply at once (the tighter policy is added); Maximum → anything and Balanced → Fast reload the page (the wallet stays unlocked: the session token is in `sessionStorage`). Refused while a transaction is still being sent.
- The browser extension's side panel routes the same way. See the next section.

## In the browser extension

The side panel (`apps/ext`, Chrome MV3) runs the same code: `nymAvailable()` is true there, and live mode locks the page and routes through the mixnet by default. Checked in Chrome for Testing 1223 with the unpacked build, on 22 December 2026:

- **The worker starts as it is.** mix-tunnel 0.3.7 (under mix-fetch 3.1.2) builds its worker with rollup-plugin-web-worker-loader: the worker script is inlined as base64 and started with `new Worker(URL.createObjectURL(blob))`. The ~10 MB smolmix WebAssembly is inlined as base64 in that script and compiled with `WebAssembly.instantiate`, so it needs `'wasm-unsafe-eval'` and makes no network request. The manifest's `script-src 'self' 'wasm-unsafe-eval'` doesn't stop the `blob:` worker: Chrome exempts `blob:chrome-extension://…` URLs from the extension's `script-src` and `worker-src`, even from a `worker-src 'none'`. A `data:` worker is blocked. Zama's SDK (`@fhevm/sdk` and its TFHE threads) starts `blob:` workers too. No patch or packaged worker file is needed.
- **Its own keeper.** The side panel runs its own tunnel keeper (`hostClient.ts`; the build swaps `hubOpener.ts` for `hubOpener.none.ts`, so no SharedWorker hub is built in): each Nym client runs in a `blob:` worker made from mix-tunnel's script (`smolmix.ts workerClient`), allowed the same way. Not yet checked in Chrome with the unpacked build.
- **The CSP is the meta tag, not the manifest.** `installPolicy()` (snap.ts) adds the same `connect-src` meta tag as on the web, and Chrome enforces it on the side panel and on the `blob:` workers it starts afterwards: a direct `fetch` from the page or from a `blob:` worker is blocked, and `https://validator.nymtech.net` is allowed. The manifest has no `connect-src`, because a policy there would apply in every mode, including demo mode and Fast. See the comment in `apps/ext/wxt.config.ts`.
- **Prices.** In Fast and demo mode the extension asks Binance and Yahoo Finance itself (about 20 requests per poll). Otherwise it asks the web app's `/api/quotes` (`https://snapwallet.xyz/api/quotes` with the default domain) on the public route: one request, direct in Balanced, through Nym in Maximum (where each of the 20 hit the 7 s timeout).
- **Zama's key.** Since 22 December 2026 the key and CRS are mirrored into the build and read from `chrome-extension://<id>/zama-keys/`, which the lock's `connect-src 'self'` allows, so they no longer come through the mixnet (see `apps/ext/README.md`).
- **Websites.** A connected website's reads are sent by the side panel through the mixnet on the core's separate unbatched client, never from the page.
- **Measured.** The tunnel was ready in 18 to 38 s. A routed `eth_blockNumber` took 7 to 8 s on a cold host. Creating a wallet, reloading and unlocking, and both self-test checks passed. The only direct connections were `validator.nymtech.net` and one `wss:` gateway, and nothing logged a worker CSP error.
- Firefox wasn't tested. The extension relies on Chrome's side panel anyway.

## Network modes

Stored on the device in `localStorage["snap-network-mode"]` (`mode.ts`), chosen in Profile > Privacy > Network privacy. The first read migrates the old switches once: `snap-nym = "off"` (the only explicit opt-out) becomes Fast; everything else, including the old `snap-fast-mode`, becomes Balanced. Nobody lands in Maximum without choosing it. An existing wallet that moved to Balanced sees a one-time notice (NetworkBanner).

- **Balanced** (default): Home's balance, the main account's transactions, the gas station, the faucet, prices and public chain data go direct, so Home loads in seconds and never waits for Nym. Anything naming one of the user's accounts goes through Nym: its balances, nonce, code, allowances, positions, sends, the sponsor, relay withdrawals and sweeps, its Zama proofs and decryption, and every app server request that names it, carries its login or signature, or is made because of it. An app's market data (markets, books, prices, boards) names nobody and goes direct, so it loads even when the Nym exit is down (`utils/src/protocols/types.ts` AppRoute). The tunnel connects in the background as the page loads (after its first paint), so it is usually ready before an account is read, and never reloads the page by itself.
- **Maximum**: everything through Nym, as before Balanced existed. The tunnel opens at load.
- **Fast**: no Nym. The settings say plainly: "Your RPC provider can link your accounts to you."

The old fast mode (the main account's encryption proofs direct) is part of Balanced.

## Staying connected

One keeper (`hostCore.ts`) holds the tunnel. Where the browser has SharedWorker (Chrome, Edge, Firefox, Safari 16 and later) it runs in a SharedWorker (`hub.worker.ts`) that every tab of the site joins, so the site has one Nym connection however many tabs are open; elsewhere, and in the extension's side panel, the page runs its own keeper (`hostClient.ts`). The rules are the same in both:

- **Connect early.** snap.ts loads the Nym module with the page (live, outside Fast) and starts the tunnel 300 ms after the first paint, when the browser is idle (at most 2 s later): Home's own requests leave first (direct, in Balanced), and the tunnel is usually ready before the wallet is even unlocked.
- **One tunnel for all tabs.** A second tab, or a reload while another tab is open, joins the running keeper and finds the tunnel connected. The hub is started with `extendedLifetime: true`: Chrome 148 keeps it running for a while after the last tab has gone (still there after 70 s, measured), so even the only tab's reload, or reopening the site within a minute, finds it connected. Once every tab has left (each says so on `pagehide`), the hub stops its keeper after 2 minutes, so no keepalive or retry goes out while the site is closed. Its requests come from the pages, already routed and classified there; the hub itself only talks to the Nym directory and the entry gateway. Each answer goes back only to the port of the tab that asked (requests are keyed per tab). A dead SharedWorker says nothing, so each tab pings it every 10 s: unanswered for 40 s (while the tab's own timers ran on time), the tab opens the tunnel again (a fresh hub, or its own) and sends its cut-off reads once more there; a write the hub had received fails saying it may have gone through.
- **One wallet, one session.** A browser holds one wallet, and all of its tabs share the tunnel, so all its accounts' requests ride one Nym client, as they did in one tab before; each request still names one address. Removing the wallet (Profile > Security) calls `resetTunnel()`: the Nym identities and their IndexedDB storage are deleted, every open connection is closed with what it carried (no read is sent again on the new one), and a fresh identity connects, so the next wallet never shares a Nym client, gateway registration or exit session with the removed one. Locking the wallet leaves the tunnel up: it names nobody, and an unlock then needs no reconnect.
- **Proving a connection.** A connection counts as connected once its Nym client is set up, and as ready once an answer has come back through its exit: the first read waiting for it, or the keeper's own `eth_chainId` to the first BNB RPC (names nobody, and opens the connection the account reads use). Reads go out on a connected link; writes only on a ready one.
- **Keepalive.** While nothing has answered for about 50 s, the keeper sends one small request through the tunnel, in turn `eth_chainId` and the backend's `/health` (neither names anybody), 20 s each. No answer: it asks the other one. Neither answers, and nothing else did meanwhile: the exit is dead. The same check runs at once after 3 slow failures in a row, and the client reporting itself stopped counts as dead too. Two checks in a row slower than 12 s count as a slow exit.
- **Requests that go unanswered.** A tunnel can stay up and answer its keepalive while the wallet's own requests through it time out (seen live after a reload rejoined the shared tunnel: six account reads failed at 25 s each while the panel said Connected). Every request goes through the keeper, so it sees each answer and each transport error itself; the page tells it when it gave up waiting (its timeout: the port's `cancel` with `gaveUp`, counted once the request had been on its way 20 s; a tab leaving, or a page that stopped waiting sooner, never counts), and a read still unanswered after 30 s counts too (writes, such as a backend call waiting for a receipt, may take long). An HTTP error status from the remote server is an answer, not a failure, and a failure counts only while the connection shows no sign of life: if anything answered through it quickly (under 12 s, the keeper's own requests included) since the failed request went out, that host is the problem, not the exit (an app's API that is down, the backend being redeployed). 3 such failures in a row from two hosts or more, or from one host and then a keepalive to another host that gets no quick answer either, or a keepalive that got no answer while nothing answered quickly, mark the exit bad (skipped for 30 min) and start a switch at once, beside it. A quick answer resets the count. No second switch starts while one is under way, and after one the next waits 2, then 5, then 10 min (the panel keeps showing Slow; a dead connection is still replaced at once). Once the new connection has connected, reads go out on both it and the old one (the first answer wins); writes stay on the old one until the new one is proven. Meanwhile the state says `slow` and Profile's Network panel shows "Slow: requests through this exit went unanswered" (from the second failure), or "Slow, finding a better route…" while it switches, instead of Connected.
- **Make before break.** A dead or slow exit is replaced by a new connection set up beside the old one. A slow one keeps serving until the new one answers; then what is on it finishes there and nothing new goes to it. With a dead one, new requests wait for the new connection, and reads that were waiting on the dead one go once more on the new one as soon as it connects (the first answer wins). Writes are never sent twice: a write on a dead connection gets 30 s to answer, then fails saying it may have gone through; a connection replaced while it still answers keeps its requests for up to 120 s (the page's own limit), so a slow write there finishes instead of being cut off. Nothing shows on screen while this works.
- **Fast reconnects.** The keeper keeps two Nym identities; their keys and gateway registration stay in IndexedDB under the id (`wasm-client-storage-<id>`), so a client with a known id skips registering. A new connection beside a live one uses the other identity, so they alternate. Exits that answered are remembered (up to 8, in `localStorage["snap-nym-memory"]`) and the last good one is asked for first (`preferredIpr`); an exit that failed is skipped for 30 min. An identity is replaced (and its storage deleted) only when its client never got past the gateway. Each identity is claimed with a Web Lock while a client uses it, so two keepers (a shared one and a tab that can't share) never connect with the same one. A dead exit's handshake is given up after 8 s instead of smolmix's 12 s.
- **When every attempt fails.** Up to 3 attempts in a row (waiting about 2 s and 6 s between them). Then the state is `failed`, requests fail at once (nothing is sent), and the bar shows "Couldn't reach the mixnet." with Try again and Not now. The keeper also tries again by itself after 30 s, 1, 2 and then every 5 minutes; the bar stays until a connection works. In Balanced, where the main account never waits for Nym, the bar shows only once an account's request couldn't get through. Screens' loading lines say the same, with their own Try again, and Profile's Network panel keeps a Reconnect button.
- **Accounts.** `accountStore.ts` waits for a reconnect before reading an account, doesn't count a read that failed while the tunnel was being replaced (`accountReads.ts failedByReconnect`), and reads it again once the tunnel is back.
- **The core's RPC calls** give each provider 25 s, counted from when the tunnel has connected (`SnapConfig.networkReady`), then move to the next one (utils/src/live/transport.ts).
- **No wait for ever.** `whenConnected()` (the core's `networkReady`) and `ensureTunnel()` give up after 90 s with nothing happening (a new phase or attempt restarts the limit, so a slow attempt that is about to work isn't cut off), with a `TunnelError` ("The mixnet took too long to connect. Try again."), so a stuck connect shows the screen's error and retry instead of a spinner; `whenTunnelSettled()` resolves after 90 s at most. The keeper keeps trying meanwhile.

**What mix-fetch 3.1.2 allows** (read from its `.d.ts` and dist code, and mix-tunnel 0.3.7's): one dedicated Web Worker per page, created from a `blob:` URL (the worker script, with the ~10 MB smolmix wasm inlined as base64) and kept in a module-level singleton; `setupMixTunnel()` is idempotent and after `disconnectMixTunnel()` the wasm is unusable; nothing exported opens a second client or hands the tunnel to a SharedWorker, and Chrome doesn't offer `Worker` inside a SharedWorker. Its options: `clientId` (keys and gateway registration in IndexedDB under it), `preferredGateway` (refused when the id is already registered with another gateway), `preferredIpr`, `forceTls`, `connectTimeoutMs`, `iprAttemptTimeoutMs`, `iprMaxAttempts`, `dohEndpoints`, `tcpKeepaliveMs`, reply SURB counts, `storagePassphrase`, `disableCoverTraffic` / `disablePoissonTraffic` (left at their defaults) and `debug`; the only way to learn the gateway and exit is the client's debug log. So `smolmix.ts` takes mix-tunnel's worker script once (the `blob:` URL it builds, captured during one `getMixTunnel()` call), checks the patterns it relies on, and turns it into a factory: each call is a fresh smolmix instance with its own wasm memory, sharing one compiled module, with its own timers, sockets and console (so it can be torn down completely and its log read). A version change that breaks a pattern makes every attempt fail with a clear message; the versions are pinned and a unit test runs the transformation on the installed script.

## Hosts to warm

The first request to a host through the mixnet takes 7 to 23 s, because the exit resolves the host and opens a TLS connection. Later requests take about 0.5 to 0.8 s. The tunnel carries requests roughly one after another (20 sent together come back about 1.2 s apart), so nothing is sent beside the wallet's first reads: a warm-up to the same host would only open a second connection. What is warmed, and when:

In Balanced the wallet's first requests through the tunnel are an account's (the main account goes direct), so the same rules apply to them.

- `https://bsc-prebsc-dataseed.bnbchain.org`: `eth_chainId` (`WARM_TARGETS`, the first public BNB testnet RPC, utils/src/rpc.ts), as each new connection's own check when no read is waiting for it; the IP echo only if that fails or nothing has answered after 15 s. The keepalive asks it again while idle, which keeps that connection open.
- `https://relayer.testnet.zama.org/v2/keyurl` (Zama relayer), once a connection is ready: the decryption asks it right after the balance read
- the IP echo, 30 s after the first private balance read (`warmLater()`, snap.ts), and 30 s after every later connection is ready (it never opens the tunnel itself)

Zama's Sepolia key check is made by the encryption setup itself, after the first decryption, and kept on the device for a day (utils/src/live/zama.ts, zamaPublic.ts). The SNAP! backend is opened by Home's own reads.

`warmOnConnect(target)` replaces `WARM_TARGETS` (snap.ts passes the user's own RPC when one is set, in Maximum; its path, where the API key is, shows as `/••••` in the route log). `warmHosts(targets)` sends each URL once per connection: a host already warmed at connect is not asked again. On the web and mobile apps, quotes come from the app's own `/api/quotes` route, which is same origin.

## Self-test and routing report

`runSelfTest()` (the panel's Run button) runs these checks:

1. **IP comparison.** It asks `https://api.ipify.org` for the caller's IP through the mixnet, which returns a Nym exit's address. It then sends the same request with the browser's own fetch. With the CSP in place that request is blocked, and the test listens for the `securitypolicyviolation` event to confirm the block came from the CSP.
2. **Bypass check.** It sends a request straight to a host outside the page's policy with both fetch and XHR. Both must be blocked. It then sends the same request through the mixnet, which should answer. In Maximum that is `eth_blockNumber` to the RPC host; in Balanced, which lets the RPC host through for public and main-account reads, the IP echo.

Latency per kind of request comes from the route log. Probe and warm-up requests are left out. `routingReport()` returns Markdown with the mode, every flow with its class and route, the session's counts by class (direct vs Nym), the tunnel timings, the self-test results, latency per kind and the hosts seen. The panel's "Copy routing report" button copies it.

Measured in headless Chrome with the CSP above, on 22 December 2026:

- Tunnel ready in 11.7 to 24.2 s: 6 to 17 s to set up, plus 5 to 8 s for the probe.
- One attempt in three got an exit that forwarded nothing. The probe caught it, and a new attempt fixed it (then by a reload; now in the page).
- RPC median 0.5 to 0.7 s.
- The page connected directly only to `validator.nymtech.net`, plus one `wss:` gateway.

## Limits

- Running clients outside mix-tunnel's own worker relies on the shape of mix-tunnel 0.3.7's worker script (see Staying connected). Pinned by the exact versions in package.json; run utils/test/nym-host.test.ts when upgrading.
- An idle dead exit is noticed within about 50 to 90 s (the keepalive); one that dies under load after a few slow failures. Requests already on it wait until then (reads then go once more on the new one).
- All Nym requests leave through the same exit while a connection lasts, now for every tab of the site at once, and the shared tunnel can outlive the last tab for a while in Chrome (keepalive requests included; they name nobody). The core keeps two of a wallet's addresses out of one request (unbatched reads for sub-wallets, one-time addresses and websites), and the quiet window and the core's spacing make timing correlation harder, but the exit's IP could still link the accounts to one another (never to the user's IP).
- In Balanced the RPC and SNAP!'s server see the user's IP address with the main account. That is the trade: the main account is public on-chain already and Zama encrypts its amounts.
- An aborted or timed-out mixnet request rejects at once, but the request inside the tunnel still runs to completion. mix-fetch always sends `Accept-Encoding: identity`.
- `routedFetch` sets `Accept: application/json` when the caller sets no Accept header. Otherwise mix-fetch sends a browser's HTML Accept header.
- The log shows JSON-RPC method names only when the body is passed in `init`, not inside a `Request`.
- To see the Nym clients' own logs, set `localStorage["snap-nym-debug"] = "1"` (in the hub, they go to the SharedWorker's console: chrome://inspect/#workers). Any value adds `window.__snapNym` (`state()`, `switchExit(hard?)`, `reconnect()`) for the console.
- Playwright's network routing doesn't reach a SharedWorker, so the e2e reconnect test runs a tab's own keeper (`snap-nym-host` = `page`).
