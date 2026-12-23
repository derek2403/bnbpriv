# SNAP! routing report (Nym track)

SNAP! is a private wallet for BNB Chain. Zama's encryption hides what you hold and do on-chain; the Nym mixnet hides who is asking. This report lists every network flow the wallet makes, how each one is routed, and the evidence that nothing goes around the mixnet.

Short version: **Nym where it protects you.** Since 23 December 2026 the default network mode is **Balanced**: every request that names one of your accounts (sub-wallets, one-time receive addresses, a website's account in the extension) goes through the Nym mixnet using `@nymproject/mix-fetch` 3.1.2, with no clearnet fallback. Prices, public chain data and your main account go direct, so Home no longer waits for Nym. The main account is treated as your public identity: it is public on-chain already, and Zama keeps its amounts encrypted. **Maximum** (everything through Nym, the only behaviour measured in sections 3 to 5) and **Fast** (no Nym) are in Profile. In every mode a Content Security Policy lets the page reach only its own origin, Nym and, in Balanced, a fixed list of direct hosts, so a bug or a third-party SDK can't open a direct connection to anything else.

Code: [`utils/src/routing.ts`](../utils/src/routing.ts) (the rule), [`wallet-ui/nym/`](../wallet-ui/nym/) ([README](../wallet-ui/nym/README.md)). Design: [ARCHITECTURE.md section 9](ARCHITECTURE.md#9-nym-routing).

## 0. The routing rule (Balanced, since 23 December 2026)

Every request has a **route class**, fixed where the code makes it (which client or fetch it uses is its route):

- **public**: names none of the user's addresses. Prices, pool reserves, block number, gas price, Zama's public key data, relay events not filtered to one of the user's deposits, token metadata, `/sponsor/info`, `/gas/info`, and an app server's market data (Predict.fun's markets and books, Aster's prices, Flap's boards, Venus's proposal titles: section 2a).
- **main**: names the main account. Its balances, encrypted handles, nonce, transactions, Zama proofs and decryption for it, the gas station (`/gas/*` for the main account), the faucet, `/activity/<main>`.
- **account**: names one of the user's accounts, or one of their transactions, tickets or flows. Reads (balances, nonce, code, allowances, positions) and writes (`/sponsor/quote`, `/sponsor/execute`, `/relay/withdraw`, `/receive/sweep`, a gas drip to an account, any transaction an account sends), Zama proofs and decryption for an account, and every app server request that names an account, carries its login or signature, or is made because of one (section 2a).

| Network mode | public | main account | accounts | the user's own RPC URL may carry |
|---|---|---|---|---|
| **Balanced** (default) | direct | direct | **Nym** | public + main only |
| **Maximum** | Nym | Nym | Nym | public + main only (through Nym) |
| **Fast** | direct | direct | direct | everything ("Your RPC provider can link your accounts to you") |

Rules that hold in every mode:

1. **No single request names two of the user's addresses.** The batched JSON-RPC client carries only public and main-account reads; anything naming an account goes alone on an unbatched client. The one exception, a fee the gas account pays for an account, is asked in the confirmation sheet ("The SNAP! server learns that X is yours") and goes on the account route.
2. **Outside Fast, the user's own RPC URL never carries an account's request.** It holds their API key, which would link every request sent with it. The account route uses the public BNB testnet nodes, through Nym, even when every one of them fails.
3. **Fail-closed.** The Zama SDK owns its fetch, so its relayer requests are classified from the address in the body (`relayerRoute`): the main account's are main, anything else, or anything it can't read, is account. Any other request without a class goes through Nym.

Timing, so the direct and Nym halves aren't easy to pair: account requests start a random 250 to 900 ms apart; an account's reads wait 2 to 6 s after a main-account transaction; account balances refresh when an account is opened or used, plus on their own jittered timer (45 to 90 s), never in step with the main account's refresh. Account screens show last-known values at once.

What Balanced gives up, and keeps:
- RPC nodes, Zama's relayer and SNAP!'s server see the user's IP with the **main account**'s requests. Those name an address that is public on-chain already, and Zama encrypts its amounts.
- No RPC node, relayer, app server or SNAP!'s server sees the user's IP with **any account**, so none of them can tie an account to the main account by IP. That is what the accounts exist for.
- App servers (Predict.fun, Aster, Flap, Venus) see the user's IP with the **market data** the panel reads: which markets, books and token pages are open. That names no account, and it is what lets an app's markets load in a second even when the Nym exit is down. It is the same view any visitor of the app's own site gives. A market opened and then bet on from an account within the minute is a timing hint on a quiet testnet; Maximum sends market data through Nym too.
- The tunnel opens in the background a few seconds after Home has loaded, or as soon as an account's request needs it; Home's balance never waits for it. If its exit stops forwarding, a new Nym client starts in the page (no reload, in any mode), up to 3 attempts, while an account's requests wait for it.

How it is checked:
- `utils/test/routing-balanced.test.ts` drives the real wallet core in each mode over a recording fetch per route class and a fake chain and backend (main and private balances, account lists and balances, the sponsor's fee plan and quote, activity, public views, receive addresses, a funding quote, the quick list, a website's signer and a PancakeSwap quote), and asserts that every request naming an account went on the account route, that none reached the user's own RPC, that no request named two of the user's addresses, and that a mode switch applies on the next request without a reload.
- `utils/test/protocol-routes.test.ts` does the same for the app servers (section 2a): each Predict.fun, Aster, Flap and Venus endpoint on its route, no account address or login in a public request.
- The Network panel counts this session's requests by class and route (Public, Main account, Accounts × Direct, Nym). Outside Fast an Accounts × Direct count above zero shows red ("This shouldn't happen: copy the routing report"). The copied routing report includes the mode, the counts and each request's class.
- A smoke run on the live site with a new wallet in Balanced: Home and its balance were up in 0.6 s (a new wallet has nothing to decrypt); 12 requests went direct (4 public, 8 main account) and none for an account, while the tunnel connected in the background. A full measurement of Balanced (sections 3 to 5 again, per mode) hasn't been done yet.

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

Every outbound flow the wallet makes, and its route in each mode (B = Balanced, M = Maximum, F = Fast; D = direct, N = Nym mixnet).

| Flow | Class | B / M / F | Notes |
|---|---|---|---|
| BNB testnet RPC: prices, pool reserves, block number, gas price, unfiltered relay events | public | D / N / D | Batched with the main account's reads |
| BNB testnet RPC: the main account's balances, handles, transactions | main | D / N / D | The user's own RPC first when set |
| BNB testnet RPC: an account's balances, nonce, code, allowances, positions, transactions, relay tickets; a website's reads in the extension | account | N / N / D | Unbatched, one address per request; never the user's own RPC outside Fast |
| Zama relayer: the main account's proofs and decryption | main | D / N / D | Classified from the `userAddress` in the body |
| Zama relayer: an account's proofs and decryption, anything unreadable | account | N / N / D | Fail-closed; each job's polls follow its POST |
| Zama relayer: public decryption, key URL | public | D / N / D | – |
| Ethereum Sepolia RPC (the Zama SDK's key check) | public | D / N / D | – |
| SNAP! backend: `/sponsor/info`, `/gas/info` | public | D / N / D | – |
| SNAP! backend: the main account's `/gas/*`, faucet, `/activity/<main>` | main | D / N / D | – |
| SNAP! backend: `/sponsor/quote`, `/sponsor/execute`, `/relay/withdraw`, `/receive/sweep`, a drip to an account, `/activity/<account>` | account | N / N / D | – |
| App servers (Predict.fun, Aster, Flap, Venus): market data that names nobody | public | D / N / D | Markets, books, prices, boards, token pages; section 2a lists each endpoint |
| App servers: anything naming an account, its login, JWT or signature, the faucets, and reads made because of an account | account | N / N / D | Section 2a; the live context sends a "public" request that names an address of the user's, carries an auth header or an unreadable body on the account route instead |
| IP echo (`api.ipify.org`): tunnel probe and IP comparison | – | N / N / – | Tunnel plumbing; in Balanced it waits until the tunnel is opened |
| Zama public key and CRS (~4.6 MB), web and mobile apps | local | same origin | Mirrored on snapwallet.xyz and m.snapwallet.xyz (the mobile app since 22 December 2026, after the measurement) at build time, because it takes minutes through the mixnet. The Zama SDK still checks it against the on-chain digests. A file not in the mirror (after a key rotation) is fetched from Zama's bucket (public: D / N / D) |
| Zama public key and CRS, extension | local | same origin (the extension's own) | Shipped inside the extension since 22 December 2026, after the measurement (before that it came through the mixnet). Still checked against the on-chain digests; a file not in the mirror is fetched from Zama's bucket (public) |
| Price quotes, web and mobile | local | same origin | The app's own `/api/quotes` route fetches Binance and Yahoo on the server, for everyone, so no user IP reaches them |
| Price quotes, extension | public | D / N / D | The extension asks `https://snapwallet.xyz/api/quotes` |
| App pages, scripts, token logos | local | same origin | Our own server, which serves the app; it learns nothing it doesn't already know. Logos are self-hosted PNGs, with no third-party image hosts |
| Nym directory (`validator.nymtech.net`) and entry gateway (`wss:`) | – | clearnet (not loaded in Fast) | Needed to join the mixnet; they see that you use Nym, not what for |
| Cloudflare analytics beacon (`static.cloudflareinsights.com`) | – | clearnet | Not ours: injected by Cloudflare in front of the site. Seen in the capture. Turned off on 22 December 2026 (a Cloudflare configuration rule, "Disable Real User Monitoring", for all requests); a later check saw only the app's origin and Nym hosts (section 7) |

(The same-origin and clearnet rows above are the same in every mode; Fast doesn't load Nym at all.)

### 2a. Third-party app servers (since 23 December 2026)

Each adapter names the route of every request it makes to an app server (`ctx.json(route, …)` / `ctx.fetch(route, …)`, [`utils/src/protocols/types.ts`](../utils/src/protocols/types.ts) `AppRoute`); nothing is guessed from the URL at run time. **public** (direct in Balanced and Fast, Nym in Maximum) only when the request names no address of the user's, no login, signature, API key or session. **account** (Nym in Balanced and Maximum) for everything else, including reads of public data the wallet makes because of an account (the names of the markets an account holds orders or fills in) or inside an account's action (the market and book an order is checked against, Aster's clock read to sign), so those can't be paired with the account by IP and timing. Each panel reads the two apart: its markets show as soon as the direct read answers, and an account read that fails (one dead Nym exit) shows only in the account's own card, with a Retry.

| Host | Endpoint | Class |
|---|---|---|
| `api-testnet.predict.fun` | `GET /v1/markets`, `/v1/search`, `/v1/markets/<id>`, `/v1/markets/<id>/orderbook`, `/stats`, `/last-sale`, `/bulletin-board-updates`, `/timeseries`, `/v1/markets/status-logs`, `/v1/categories`, `/v1/categories/<slug>`, `/v1/tags` (the panel browsing; the order ticket's preview) | public |
| `api-testnet.predict.fun` | the same market, category and book reads inside an order, split, merge, convert or set, and for the markets of an account's orders, fills, activity and positions | account |
| `api-testnet.predict.fun` | `GET /v1/auth/message`, `POST /v1/auth` (login), every request with the account's JWT (`/v1/orders`, `/v2/orders`, `/v1/orders/remove`, `/v2/orders/fee-estimate`, `/v1/orders/<hash>`, `/v1/account/activity`, `/v2/account/activity`, `/v1/gateway/*`) | account |
| `api-testnet.predict.fun` | `GET /v1/positions/<account>`, `/v1/orders/matches?signerAddress=<account>`, `/v2/orders/matches?signerAddress=<account>`, `/v1/account/<account>`, `/v1/account/<account>/activity`, `/v1/account/<account>/pnl` | account |
| `fapi.asterdex-testnet.com` | `GET /fapi/v3/exchangeInfo`, `/fapi/v3/premiumIndex` (the panel's markets) | public |
| `sapi.asterdex-testnet.com` | `GET /api/v3/exchangeInfo`, `/api/v3/ticker/24hr` (the panel's spot prices) | public |
| `fapi.asterdex-testnet.com`, `sapi.asterdex-testnet.com` | the same market reads and `/depth` inside an order; `GET /fapi/v3/time` (read only to sign); every request signed by the trading key or the account (orders, balances, positions, settings, history, keys, withdrawals) | account |
| `chainapi.asterdex-testnet.com` | account privacy status and change (signed) | account |
| `www.asterdex-testnet.com` | faucet `GET /…/faucet/info?address=<account>`, `POST /…/faucet/claim` | account |
| `api.ipify.org` | the IP a withdrawal key is locked to (the exit Aster sees) | account |
| `j38mmv936j.execute-api.eu-west-3.amazonaws.com` (Flap's API) | `GET /v3/board`, `/v3/board/poollauncher`, `/v3/coin/<token>`, `/v2/coin/<token>/orders` | public |
| `flap.mypinata.cloud` | `GET /ipfs/<cid>` (a token's picture) | public |
| `funcs.flap.sh` | `POST /api/upload` (a launch's image and metadata) | account |
| `testnetapi.venus.io` | `GET /governance/proposals?limit=5` (titles) | public |
| PancakeSwap | none: chain reads only (pool reserves and the quoter on the public client, the account's balance and allowances on the account client) | – |

`utils/test/protocol-routes.test.ts` runs each adapter on the real live context with a recording fetch per route: it asserts that each endpoint above takes its route, that no public request carries one of the user's addresses (any case), an auth header, a cookie or an unreadable body, that the context's own check moves a mislabelled request to the account route, that every `ctx.json`/`ctx.fetch` call in the adapters names its route, and that the Balanced page policy lists exactly the public app hosts.

How the routing is enforced:

- **The class is fixed at the call site.** The wallet core gets one fetch per route class (`SnapConfig.fetchFor`) and builds one RPC transport per class: the batched client is public + main, the unbatched clients are account. `window.fetch` is replaced with the routed fetch too, because the Zama SDK calls the global `fetch`; those requests are classified fail-closed. The mode is read on every request, so a switch applies at once.
- **No fallback.** A request on a Nym route never goes direct: if the tunnel is down, it fails. A direct request to a host the page's policy doesn't list goes through Nym instead.
- **Content Security Policy.** In Maximum the page adds a meta policy, `connect-src 'self' data: blob: https://validator.nymtech.net wss:`. In Balanced the same plus the direct hosts: the four public BNB testnet nodes, the Sepolia RPC, Zama's relayer and key host, `api.snapwallet.xyz`, `snapwallet.xyz`, the app hosts that serve public market data (`api-testnet.predict.fun`, `fapi.asterdex-testnet.com`, `sapi.asterdex-testnet.com`, Flap's API on `j38mmv936j.execute-api.eu-west-3.amazonaws.com`, `flap.mypinata.cloud`, `testnetapi.venus.io`; their account requests still go through Nym), and the user's own RPC host when it is set at load. App hosts that only ever carry account requests (Aster's faucet and chain API, Flap's upload, the IP echo) are never listed. The browser then blocks any `fetch`, XHR, `sendBeacon` or `EventSource` to another host, including from the Zama SDK's workers. `wss:` has to stay open to any host, because mix-fetch picks its entry gateway at run time (section 7). Fast installs no policy. A meta policy can only be tightened, so Balanced → Maximum and Fast → anything apply at once, while Maximum → Balanced and anything → Fast reload the page (the wallet stays unlocked).
- **The tunnel only counts as ready after a real request comes back through it.** Some of Nym's exits report ready but forward nothing; the probe (one request to the IP echo service) catches them, and a new Nym client (a new gateway and exit) starts in the page, up to 3 attempts with a growing wait (0, about 2 s, about 6 s), without reloading the page.
- **A tunnel that stops answering later is noticed too** (since 22 December 2026): see the stall detection note in section 1. It then reconnects in the page: requests wait for the new tunnel, a read cut off by the switch is sent once more on it, and a write is never sent twice. Only after 3 failed attempts do requests fail at once, until the user's Try again; nothing falls back to the clearnet.

## 3. Captured report (everything through Nym)

As copied from the wallet's Network panel, cleaned up for reading. Generated 2026-12-21 20:40 UTC, when every request went through Nym: what Maximum does now. Since Balanced, the report also has the mode, the counts per class and route, and each request's class.

### Tunnel

- State: ready, page load 1 (no reconnect needed).
- Setup: module 0.6 s, gateway and exit 17.6 s, probe 8.7 s, **total 26.9 s**.
- Exit IP seen by the echo service: 128.127.180.150.

### Self-test: PASS

- **IP comparison: PASS.** The echo service saw 128.127.180.150, a Nym exit. Without the mixnet the request was blocked by the content security policy, so the user's own IP address never reached it.
- **Bypass check: PASS.** Direct requests to `bsc-testnet-rpc.publicnode.com` (with both `fetch` and XHR) were blocked by the content security policy. Through the mixnet the same request worked (block 149833983) in 2.9 s. (In Balanced the RPC host is allowed direct, so the bypass check now targets the IP echo, which no mode lists.)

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

### Real flows, end to end (22 December 2026, cold tunnel each run, everything through Nym)

These are Maximum's costs. In Balanced, the main-account flows (claim, private send, private swap, perps, payment requests) go direct; account flows (funding an account, moving tokens back, an app used from an account) still go through Nym. Funding an account takes about 2.5 minutes either way: Nym is 10 to 20 s of it, and the rest is the relay's random wait, its batch filling and Zama's decryption.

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

For comparison, from the earlier spike (21 December, mixnet vs direct): a blockchain read 0.7 s vs 0.18 s; public decryption 4.1 s vs 3.1 s; encryption with proof upload 35 s vs 3.8 s. The proof upload is the largest single cost; in Balanced the main account's proofs go direct (this was the old opt-in "fast mode"), while an account's stay on the mixnet.

## 6. User controls

| Control | Where | Effect |
|---|---|---|
| Network privacy: Balanced / Maximum / Fast | Profile, Privacy | Balanced by default (accounts through Nym, public data and the main account direct). Maximum sends everything through Nym; Fast sends nothing through it, with the warning "Your RPC provider can link your accounts to you." A switch that loosens the page's policy reloads it (the wallet stays unlocked); none while a transaction or a transfer's deposit is being sent. Existing wallets: whoever had turned Nym off got Fast; everyone else got Balanced, with a one-time notice |
| Your own RPC | Profile, Advanced | Carries public and main-account requests only, outside Fast. In Balanced a host saved after the page loaded is used through Nym until a reload ("Reload now") |
| "via Nym" marker | Account cards, the app account picker, Activity rows for your accounts, "Arrived" | Shown when an account's requests go through Nym (not in Fast) |
| Connect | Profile, Network privacy | Starts the tunnel if it isn't running |
| Network bar | Every screen, while the tunnel is being replaced or down | "Reconnecting to the mixnet…" while a new Nym client starts in the page (up to 3 attempts, no reload); "Couldn't reach the mixnet." with Try again (3 more attempts in the page) once they all failed. In Balanced it shows only once an account's request needed the tunnel and couldn't get through; the main account and app market data keep working |
| Run (self-test) | Profile, Network privacy | The IP comparison and bypass check above |
| Copy routing report | Profile, Network privacy | Copies the Markdown report in section 3, with the mode and the counts per class |

## 7. Limits and known leaks

- **The main account goes direct in Balanced.** RPC nodes, Zama's relayer and SNAP!'s server see the user's IP with the main account's address and requests (its amounts stay encrypted). That is the deal Balanced makes: the main account is the public identity, the accounts are what stay unlinkable. Maximum hides the IP for the main account too.
- **Loading the app.** Pages and scripts come from snapwallet.xyz (or m.snapwallet.xyz for the mobile app) over the clearnet, so our server (and Cloudflare in front of it) sees the user's IP when the app loads. The same-origin requests after that (price quotes, Zama's public key) are the same for every user and carry no address. Everything that names an account goes through the mixnet, including requests to our own backend (in Maximum, the main account's too), so those requests don't carry the IP. The same operator runs the site and the backend, so it could still try to match page-load times with backend requests; the mixnet's delays make that harder, not impossible.
- **Joining the mixnet.** The Nym directory (`validator.nymtech.net`) and the entry gateway see the user's IP and that they use Nym. They don't see the destinations or contents.
- **Cloudflare's analytics beacon.** Cloudflare injected a beacon (`static.cloudflareinsights.com`) into the page, and it was seen in the capture. The CSP's `connect-src` doesn't govern script loads. Fixed on 22 December 2026, after the capture: a Cloudflare configuration rule disables Real User Monitoring for every request, the page no longer carries the script, and a fresh wallet session afterwards contacted only the app's own origin, `validator.nymtech.net` and a Nym gateway.
- **Zama's key in the extension.** At the time of the measurement the extension downloaded the ~4.6 MB key and CRS through the mixnet (slow, not a leak). Since 22 December 2026 they ship inside the extension, as the web and mobile apps mirror them on their own sites.
- **The backend sees which address's activity is asked for.** The activity index, faucet, relay withdrawals and sweeps are served by our backend. Requests about accounts reach it through the mixnet, so it doesn't learn the IP with them, but it does learn which address is being asked about or acted for.
- **Timing between the direct and Nym halves.** In Balanced an observer who sees both the direct main-account requests and the Nym exit's account requests could try to pair them by time. The wallet keeps account reads 2 to 6 s clear of a main-account transaction, spaces account requests 250 to 900 ms apart and refreshes accounts on their own jittered timer, which makes pairing harder, not impossible.
- **One exit for every account.** All of a wallet's account requests leave through the same Nym exit during a page's life. They never share an HTTP request, but their timing and the shared exit IP could still let the RPC provider link the accounts to each other (not to the user's IP).
- **Public reads around an account's action go direct.** Opening an app from an account reads that app's public pool or market data direct in Balanced, then the account's own data through Nym. The public reads name no address, but they show from the user's IP that someone looked at that market.
- **Websites can tell the extension is installed.** It injects a provider into every page, like any wallet extension. A connected site sees only the address of the account it is connected to, and sees the user's IP because the site itself loads outside the mixnet; the wallet's requests for it go through the mixnet.
- **Fast mode** sends everything direct, by the user's choice; the setting says "Your RPC provider can link your accounts to you", and the Privacy row says "Fast · no Nym".
- **Secure WebSockets aren't blocked.** The policy allows `wss:` to any host, because the entry gateway is chosen at run time. Neither the wallet's code nor the Zama SDK opens a WebSocket, and the capture saw only one `wss:` connection, to a Nym gateway, but the policy alone doesn't rule one out.
- **The policy is added at run time.** It is a meta tag added when the live core starts, so it doesn't cover anything the page requested before that point.
- **One tunnel per page, worked around.** mix-fetch can't set up a second tunnel on the same page through its API, so the wallet replaces the library's Web Worker underneath it (`wallet-ui/nym/workerSwap.ts`). That depends on mix-tunnel 0.3.7's internals (pinned); if it ever stops working, Try again falls back to a page reload, never while a transaction is being sent. Not yet tried against the live Nym network. A stalled tunnel is noticed only after a few slow failures and a quiet period (94 s in the network-cut test), so the first requests after a stall still wait for their timeout.
- **Timing.** A mixnet hides the IP, not when a transaction lands on-chain. On-chain timing correlation is out of scope for this track; the relay's batching and delays (ARCHITECTURE section 4) address it for sub-wallets.
- **Slowness.** What goes through the mixnet is slower: about 10 to 35 s to connect, about 1.2 s per request once connected, 2 to 5 s for the first request to a new host. In Balanced that is only an account's requests; in Maximum it is everything (about 39 s for a private send). The app shows progress for slow steps.
