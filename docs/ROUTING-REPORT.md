# SNAP! routing report (Nym track)

SNAP! is a private wallet for BNB Chain. Zama's encryption hides what you hold and do on-chain; the Nym mixnet hides who is asking. This report lists every network flow the wallet makes, how each one is routed, and the evidence that nothing goes around the mixnet.

Short version: in live mode, every request the wallet sends to another host goes through the Nym mixnet using `@nymproject/mix-fetch` 3.1.2. There is no clearnet fallback, and a Content Security Policy blocks direct HTTP connections to other hosts, so a bug or a third-party SDK can't leak around the mixnet that way either. The only clearnet connections are loading the app from its own server and joining the mixnet itself, plus an analytics beacon Cloudflare injected in front of the site, which was turned off on 22 December 2026 (section 7).

Code: [`wallet-ui/nym/`](../wallet-ui/nym/) ([README](../wallet-ui/nym/README.md)). Design: [ARCHITECTURE.md section 9](ARCHITECTURE.md#9-nym-routing).

## 1. Method

- **Where:** the public web app, [https://snapwallet.xyz](https://snapwallet.xyz), live mode on BNB Smart Chain testnet.
- **When:** 22 December 2026. The captured report in section 3 was generated at 2026-12-21 20:40 UTC.
- **How:** headless Chromium, with a cold tunnel on each run (a fresh page load, so mix-fetch picks a new gateway and exit). A script created a wallet and ran the real flows: claim test tokens, private send, private swap, perps. The browser's network log was recorded to see which hosts it connected to directly.
- **The report itself** comes from the wallet: Profile, then the Network privacy card, then **Run** (the self-test), then **Copy routing report**. The wallet builds it from its route log, which records each request's host, kind, route, time and status. Bodies and query strings are never stored.
- **Anyone can reproduce it** the same way on the live site, or in the Chrome extension's side panel.
- **Changed since the measurement (22 December 2026):** the mobile app is now hosted at [https://m.snapwallet.xyz](https://m.snapwallet.xyz), with its own mirror of Zama's key. The mobile app was not part of the measurement; the numbers below are unchanged.
- **Changed later the same day (22 December 2026), also after the measurement; the measured numbers below are unchanged:**
  - **Stall detection.** Nym's client can report "ready" while its tunnel has stopped forwarding. The wallet now notices: after 3 failed mixnet requests in a row that each took at least 15 s, with nothing answered for 45 s, it sends two check requests (20 s each); if neither answers, the tunnel is marked failed and every routed request fails at once instead of waiting for its timeout. A reconnect bar shows on every screen and reconnects by itself (a page reload) when no transaction or upload is waiting for its answer and the user isn't typing, at most 3 automatic reloads per 15 minutes. Routed RPC calls now time out after 60 s (was 90 s). Tested by cutting the network: the bar showed after 94 s, requests then failed in 1 ms, and the wallet worked again 38 s after the network came back.
  - **Fast mode is main account only.** Fast mode now sends only the main account's proof uploads (and the polls of those jobs) direct. Proofs for sub-wallets and one-time receive addresses always go through the mixnet, because sent direct, the shared IP would let Zama's relayer link them to the main account.
  - **Unbatched reads per address.** Only the main account's reads, and reads naming none of the wallet's addresses, are batched. Anything naming a sub-wallet or a one-time receive address goes in a request of its own, so the RPC provider never gets two of the wallet's addresses in one HTTP request. In the extension, websites' reads use a third client, also unbatched. All of them still leave through the same Nym exit (section 7).
  - **Extension key mirror.** Zama's public key and CRS now ship inside the extension (mirrored at build time) and are read from its own origin, so no client downloads the key through the mixnet any more (unless Zama rotates it after a build).

## 2. Flows

Every outbound flow the wallet makes, and its route.

| Flow | Route | Why not the mixnet |
|---|---|---|
| BNB testnet RPC: reads and transactions | Mixnet | – |
| Zama relayer: encryption proof upload, user and public decryption | Mixnet | Fast mode (off by default) sends only the main account's proof uploads direct, when the user turns it on (main account only since 22 December 2026) |
| Ethereum Sepolia RPC (the Zama SDK's key check) | Mixnet | – |
| SNAP! backend (`api.snapwallet.xyz`): activity, faucet, relay withdrawals, sweeps | Mixnet | – |
| IP echo (`api.ipify.org`): tunnel probe and IP comparison | Mixnet | – |
| Zama public key and CRS (~4.6 MB), web and mobile apps | Same origin | Mirrored on snapwallet.xyz and m.snapwallet.xyz (the mobile app since 22 December 2026, after the measurement) at build time, because it takes minutes through the mixnet. The Zama SDK still checks it against the on-chain digests. A file not in the mirror (after a key rotation) goes through the mixnet |
| Zama public key and CRS, extension | Same origin (the extension's own) | Shipped inside the extension since 22 December 2026, after the measurement (before that it came through the mixnet). Still checked against the on-chain digests; a file not in the mirror goes through the mixnet |
| Websites' reads, extension | Mixnet | – (sent by the side panel on an unbatched client, never from the page) |
| Price quotes, web and mobile | Same origin | The app's own `/api/quotes` route fetches Binance and Yahoo on the server, for everyone, so no user IP reaches them |
| Price quotes, extension | Mixnet | The extension asks `https://snapwallet.xyz/api/quotes` through the mixnet |
| App pages, scripts, token logos | Same origin | Our own server, which serves the app; it learns nothing it doesn't already know. Logos are self-hosted PNGs, with no third-party image hosts |
| Nym directory (`validator.nymtech.net`) and entry gateway (`wss:`) | Clearnet | Needed to join the mixnet; they see that you use Nym, not what for |
| Cloudflare analytics beacon (`static.cloudflareinsights.com`) | Clearnet | Not ours: injected by Cloudflare in front of the site. Seen in the capture. Turned off on 22 December 2026 (a Cloudflare configuration rule, "Disable Real User Monitoring", for all requests); a later check saw only the app's origin and Nym hosts (section 7) |

How the routing is enforced:

- **Routed fetch, no fallback.** The wallet core gets `routedFetch` as its fetch (viem's `fetchFn` for BNB RPC), and `window.fetch` is replaced with it, because the Zama SDK calls the global `fetch`. If the tunnel is down, requests fail.
- **Content Security Policy.** In live mode the page adds a meta policy, `connect-src 'self' data: blob: https://validator.nymtech.net wss:`. The browser then blocks any `fetch`, XHR, `sendBeacon` or `EventSource` to another host, including from the Zama SDK's workers. `wss:` has to stay open to any host, because mix-fetch picks its entry gateway at run time (section 7). In fast mode the policy also allows `https://relayer.testnet.zama.org`.
- **The tunnel only counts as ready after a real request comes back through it.** Some of Nym's exits report ready but forward nothing; the probe (one request to the IP echo service) catches them, and the page reloads for a new tunnel (at most 3 page loads).
- **A tunnel that stops answering later is noticed too** (since 22 December 2026): see the stall detection note in section 1. While it is down, requests fail at once; nothing falls back to the clearnet.

## 3. Captured report

As copied from the wallet's Network panel, cleaned up for reading. Generated 2026-12-21 20:40 UTC.

### Tunnel

- State: ready, page load 1 (no reconnect needed).
- Setup: module 0.6 s, gateway and exit 17.6 s, probe 8.7 s, **total 26.9 s**.
- Exit IP seen by the echo service: 128.127.180.150.

### Self-test: PASS

- **IP comparison: PASS.** The echo service saw 128.127.180.150, a Nym exit. Without the mixnet the request was blocked by the content security policy, so the user's own IP address never reached it.
- **Bypass check: PASS.** Direct requests to `bsc-testnet-rpc.publicnode.com` (with both `fetch` and XHR) were blocked by the content security policy. Through the mixnet the same request worked (block 149833983) in 2.9 s.

### Latency per kind of request

Measured before read batching (section 5). Probe and warm-up requests are left out.

| Kind | Route | Requests | Errors | Median | p90 |
|---|---|---|---|---|---|
| Blockchain | mixnet | 108 | 0 | 5.6 s | 38.0 s |
| Zama key check | mixnet | 6 | 0 | 1.0 s | 3.9 s |
| SNAP! backend | mixnet | 4 | 0 | 1.6 s | 2.2 s |
| Zama relayer | mixnet | 1 | 0 | 0.9 s | 0.9 s |
| IP echo | mixnet | 1 | 0 | 2.5 s | 2.5 s |

No request failed.

### Hosts the wallet asked for

| Host | Kind | Routes |
|---|---|---|
| `api.ipify.org` | IP echo | mixnet; blocked when tried direct |
| `bsc-testnet-rpc.publicnode.com` | Blockchain | mixnet; blocked when tried direct |
| `ethereum-sepolia-rpc.publicnode.com` | Zama key check | mixnet |
| `relayer.testnet.zama.org` | Zama relayer | mixnet |
| `api.snapwallet.xyz` | SNAP! backend | mixnet |

## 4. IP comparison and bypass proof

| Check | Result |
|---|---|
| IP seen by an echo service through the mixnet | A Nym exit: 148.113.172.80 or 128.127.180.150 across runs |
| The same request sent direct | Blocked by the CSP (confirmed by the browser's `securitypolicyviolation` event), so the real IP never reached it |
| Direct `eth_blockNumber` to the BNB RPC, with `fetch` and with XHR | Both blocked by the CSP |
| The same request through the mixnet | Returned block 149833983 in 2.9 s |
| Connections the browser actually opened (network log of the capture) | `validator.nymtech.net`, one `wss:` Nym gateway, the app's own origin, and Cloudflare's injected beacon. No RPC, relayer, price or backend host was ever contacted directly |

## 5. Latency

### Per request (before batching)

See the table in section 3. Blockchain requests had a median of 5.6 s but a long tail (p90 38.0 s): the first request to a host through a new exit takes 7 to 23 s while the exit resolves the host and opens TLS, and the wallet was sending 108 separate reads. The wallet now warms each host once when the tunnel is ready, and batches the main account's reads (JSON-RPC batches and Multicall3), with one retry per routed RPC call and a timeout of 60 s (90 s when these numbers were measured).

The per-request table has not been re-captured since batching. The end-to-end times below were.

### Real flows, end to end (22 December 2026, cold tunnel each run)

| Flow | Through Nym | Before batching |
|---|---|---|
| Tunnel ready after page load | 17.7 to 34.7 s (connect about 11.5 s; first request 5.8 to 22.7 s) | – |
| Claim test tokens (4 steps) | 14 to 29 s; private balance shows them 20 to 29 s later | – |
| Private send, 1 USDC | 39 s, about 30 s of it encrypting the amount and uploading the proof | 82 s |
| Private swap, 10 USDC to BNB | 43 s to encrypt and join the batch; BNB received 110 s later (0.02259 BNB, oracle 0.0228). Backend log: dispatched, traded on PancakeSwap, 1 share claimed | – |
| Perps screen ready | 24 s | over 120 s |
| Perps: 10 USDC long opened and filled | about 236 s, including the keeper's fill | – |
| Payment request, normal, 2 USDC (added later on 22 December, after the Receive screens shipped) | Created in 30 s (an on-chain transaction); paid from a second wallet through its link in 32 s; "Check payment" showed paid in full in 14 s | – |
| Payment request, private, 3 USDC (same run) | Created at once (off-chain); paid in 26 s; checked in 11 s | – |
| Private receive: move into the private balance (same run) | The sweep was submitted in about 42 s; the backend's cover deposits filled the bucket in about 2 minutes; with 1 of 3 people, "Move anyway" was chosen; after the random wait (about 2 minutes) 2.7 USDC arrived (3 USDC less the 0.3 USDC fee), 320 s after tapping the button | – |
| Unshield 1 USDC, then shield it back (same day) | Unshield 31 to 38 s; the backend released the public USDC 7 s to 4.5 min later; shield 16 s (approve, then shield) | – |

For comparison, from the earlier spike (21 December, mixnet vs direct): a blockchain read 0.7 s vs 0.18 s; public decryption 4.1 s vs 3.1 s; encryption with proof upload 35 s vs 3.8 s. The proof upload is the largest single cost, which is why fast mode exists.

## 6. User controls

| Control | Where | Effect |
|---|---|---|
| Network privacy on/off | Profile, Privacy | On by default in live mode. Off reloads the page without the CSP and sends requests direct |
| Fast mode | Profile, Network privacy | Off by default. Sends only the main account's Zama relayer `/v2/input-proof` requests direct, saving about 30 s per encrypted transaction. The relayer then sees the user's IP with the main account; sub-wallet and one-time address proofs stay on the mixnet |
| Connect | Profile, Network privacy | Starts the tunnel if it isn't running |
| Reconnect bar | Every screen, while the tunnel is down | Reconnect, or Not now. Otherwise it reconnects by itself (a page reload) after a short countdown, once no transaction or upload is waiting and the user isn't typing; at most 3 automatic reloads per 15 minutes |
| Run (self-test) | Profile, Network privacy | The IP comparison and bypass check above |
| Copy routing report | Profile, Network privacy | Copies the Markdown report in section 3 |

## 7. Limits and known leaks

- **Loading the app.** Pages and scripts come from snapwallet.xyz (or m.snapwallet.xyz for the mobile app) over the clearnet, so our server (and Cloudflare in front of it) sees the user's IP when the app loads. The same-origin requests after that (price quotes, Zama's public key) are the same for every user and carry no address. Everything that names an address or a transaction goes through the mixnet, including requests to our own backend, so those requests don't carry the IP. The same operator runs the site and the backend, so it could still try to match page-load times with backend requests; the mixnet's delays make that harder, not impossible.
- **Joining the mixnet.** The Nym directory (`validator.nymtech.net`) and the entry gateway see the user's IP and that they use Nym. They don't see the destinations or contents.
- **Cloudflare's analytics beacon.** Cloudflare injected a beacon (`static.cloudflareinsights.com`) into the page, and it was seen in the capture. The CSP's `connect-src` doesn't govern script loads. Fixed on 22 December 2026, after the capture: a Cloudflare configuration rule disables Real User Monitoring for every request, the page no longer carries the script, and a fresh wallet session afterwards contacted only the app's own origin, `validator.nymtech.net` and a Nym gateway.
- **Zama's key in the extension.** At the time of the measurement the extension downloaded the ~4.6 MB key and CRS through the mixnet (slow, not a leak). Since 22 December 2026 they ship inside the extension, as the web and mobile apps mirror them on their own sites.
- **The backend sees which address's activity is asked for.** The activity index, faucet, relay withdrawals and sweeps are served by our backend. Requests reach it through the mixnet, so it doesn't learn the IP, but it does learn which address is being asked about or acted for.
- **Fast mode** shows the user's IP to Zama's relayer, with the main account's address, for that account's proof uploads, by the user's choice. Sub-wallet and one-time address proofs stay on the mixnet.
- **One exit for everything.** All of a wallet's requests leave through the same Nym exit during a page's life. Reads naming different addresses of the wallet never share an HTTP request, but their timing and the shared exit IP could still let the RPC provider link them.
- **Websites can tell the extension is installed.** It injects a provider into every page, like any wallet extension. A connected site sees only the address of the account it is connected to, and sees the user's IP because the site itself loads outside the mixnet; the wallet's requests for it go through the mixnet.
- **Network privacy can be turned off** by the user; the Network privacy row in Profile then says "Direct".
- **Secure WebSockets aren't blocked.** The policy allows `wss:` to any host, because the entry gateway is chosen at run time. Neither the wallet's code nor the Zama SDK opens a WebSocket, and the capture saw only one `wss:` connection, to a Nym gateway, but the policy alone doesn't rule one out.
- **The policy is added at run time.** It is a meta tag added when the live core starts, so it doesn't cover anything the page requested before that point.
- **One tunnel per page.** mix-fetch can't set up a second tunnel on the same page, so reconnecting means reloading. A stalled tunnel is noticed only after a few slow failures and a quiet period (94 s in the network-cut test), so the first requests after a stall still wait for their timeout.
- **Timing.** A mixnet hides the IP, not when a transaction lands on-chain. On-chain timing correlation is out of scope for this track; the relay's batching and delays (ARCHITECTURE section 4) address it for sub-wallets.
- **Slowness.** Everything through the mixnet is slower: about 18 to 35 s to connect, about 39 s for a private send. The app shows progress for slow steps.
