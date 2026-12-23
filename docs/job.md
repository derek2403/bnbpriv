# SNAP!: who does what

Two people until submission on **15 January 2027, 23:59 UTC**. Section numbers refer to [ARCHITECTURE.md](ARCHITECTURE.md) (A§) and [SPEC.md](SPEC.md) (S§).

The original split:

| | Person 1 (Hansen) | Person 2 |
|---|---|---|
| Owns | Nym routing and every screen | Contracts, backend, and the shared wallet core |
| Folders | `apps/web`, `apps/mobile`, `apps/ext`, `wallet-ui/` (Nym in `wallet-ui/nym`) | `contracts/`, `backend/`, `utils/src` |
| Architecture | A§8 Apps, A§9 Nym routing, UI side of A§1 | A§2–A§7, A§10 contract and backend tests |
| Tracks | Nym (all of it) | Zama (the core of it) |

In practice, Person 2 has since also built the Nym routing, onboarding, live mode and most of the UI work, including the Receive (address with QR, private receive, payment requests), Pay and Shield pages, the confirmation sheet, the address book, the reconnect bar and the extension's website connections. Person 1 built the shared wallet UI it started from (`wallet-ui/`, from the `hansen` branch): the design system, home, holdings, portfolio with the allocation chart, accounts and apps, with live quotes. The checklists below say who did what where it differs from the split.

## Progress (22 December 2026)

| Area | State |
|---|---|
| Contracts | All built: relay, swaps, payment requests, perps, prediction markets, rules, sub-account. 96 tests pass. Independent reviews done; their fixes are in |
| Testnet | Everything deployed (addresses in `contracts/deployments/snap-97.json` and `utils/src/generated/deployment-97.json`). EIP-7702 confirmed working with sponsored gas |
| Backend | Live at `https://api.snapwallet.xyz` on the home server: prices, swap batches, relay withdrawals, cover deposits, unwraps, activity index, perps keeper, rule checks, prediction market settlement, sponsored private-receive sweeps, the test-token faucet and the pool keeper. Security pass done: faucet and sweep abuse limits, a keeper reserve for price posts, request timeouts, pool keeper guards (minimum output, daily BNB cap), activity index cap |
| Wallet core, live | Keys, balances, shield, unshield, send, swaps, sub-wallets and relay, payment requests, private-receive links, activity, perps, prediction markets, sub-wallet rules, portfolio: tested end to end on testnet. Accountant read access (grant with an end date, revoke, read as), sub-wallet approvals and revoke, the public view, and signing for websites through a site's sub-wallet. Clear signing (`utils/src/confirm.ts`: a confirm hook before every signature, one ask per planned action). The main account's reads batched (JSON-RPC batches and Multicall3); sub-wallet, one-time address and website reads unbatched; 60 s routed RPC timeout with one retry. Payment links checked against their on-chain request before paying |
| Web app | Live at `https://snapwallet.xyz` (Next.js standalone in Docker, Traefik, Cloudflare Tunnel). Live mode by default, demo mode in Profile. Screens for Receive (address with QR, private receive, payment requests as links and QR codes), Pay and Shield; the confirmation sheet, the address book, read access, approvals and the public view; the reconnect bar. Refuses framing, no referrer |
| Mobile app | Live at `https://m.snapwallet.xyz`: the same wallet UI as an installable PWA, its own Docker service behind the same Traefik and Cloudflare Tunnel, with its own Zama key mirror and an offline page from the service worker |
| Nym routing | Live in web, mobile and the extension: no clearnet fallback, meta CSP, Zama key mirror (web, mobile and inside the extension), warm-up, the Balanced (default), Maximum and Fast network modes, reconnect by reload, stall detection with a reconnect bar (tested by cutting the network: bar after 94 s, requests failed in 1 ms, working again 38 s after reconnecting), Network panel, self-test and routing report. Measured on the public site ([ROUTING-REPORT.md](ROUTING-REPORT.md)) |
| Extension | Chrome MV3 side panel with the same UI and routing, Zama's key inside it. Website connections through one sub-wallet per site (EIP-1193 and EIP-6963 provider, background relay, request sheet, connected sites in Profile, per-site request limits, approve arms after a delay); test page `apps/ext/test-dapp.html` |
| Final security review | Done for the backend and the wallet core, then a backend security pass and a second round of fixes (payment links checked on-chain, unbatched per-address reads, fast mode main account only, every tab locked together, unlock key in the tab only, framing refused, extension request limits) |
| Not live yet | Manual swap claim (the backend claims for users): hidden in live mode. Protocol adapters beyond PancakeSwap (mainnet-only protocols) |
| Known limits | Private receive is USDC only and keeps 0.3 USDC per move (two moves if both public and private USDC arrived); a moving payment advances only while a wallet is open; all requests leave through one Nym exit, so timing could still link a wallet's addresses; the session's Zama decryption permit is signed without a sheet (it moves nothing); spending-limit records on the device are keyed by address; every website can detect the extension; Zama's confidential tokens are not on BNB mainnet yet; demo-mode requests live in memory only |

## What's left

In rough order:

1. Re-capture the routing report so its latency table shows the numbers after batching (Cloudflare's analytics beacon is off since 22 December 2026, so the hosts list will be clean).
2. Record the 3-minute video and post the X thread (script and draft in [SUBMISSION.md](SUBMISSION.md)); fill in the submission form for both tracks.
3. Try read access, approvals and the public view on the live site with a fresh wallet, and a website connection in a rebuilt extension (`apps/ext/test-dapp.html`).
4. Playwright journeys for the main flows, including the Nym self-test.
5. If time: protocol adapters that read sub-wallet positions; automatic protection for sub-wallet positions on public protocols; manual swap claim in the live core.

Done since the last update (22 December 2026): the confirmation sheet, the address book, accountant access, approvals and revoke, and the public view in the live core; the extension's website connections and its Zama key mirror; the mobile offline page; mixnet stall detection with a reconnect bar; the backend security pass and a second round of security fixes.

## How the two halves meet

Everything the UI shows comes from functions in `utils/`. The agreed approach, which worked:

1. Agree on the `utils` API: one TypeScript file of function signatures and types (see the list below).
2. Person 2 ships it first as **stubs that return mock data**, so screens can be built right away. (The mock core still powers demo mode.)
3. Person 2 swaps the stubs for real code, one function at a time, without changing the signatures.
4. Every network call goes through `wallet-ui/nym`, so the core takes a `fetch` function (passed to viem as `fetchFn`) and never calls the network directly.

| Area | Functions | Live now |
|---|---|---|
| Keys | create wallet, unlock with passcode, restore from phrase, derive sub-wallet, derive receive address | Yes |
| Balances | private balance per asset, sub-wallet balances, decrypt with one session permit | Yes |
| Payments | shield, unshield, send, create payment request, check paid, private receive address | Yes, including the sweep |
| Swaps | quote, join batch, batch status, claim | Yes (the backend claims; no manual claim in the UI) |
| Relay and sub-wallets | fund sub-wallet, return funds, list sub-wallets, approvals and revoke | Yes |
| Portfolio | all assets and positions with profit and loss, margin and liquidation price, alerts | Yes (native positions and sub-wallet balances) |
| Perps | open, close, set stop-loss and take-profit, list positions | Yes |
| Prediction markets | list markets, stake, claim | Yes |
| Activity | history for an address (from the backend index) | Yes |
| Access | accountant read access: grant, revoke, read as | Yes |

## Nym and UI (originally Person 1)

### Nym routing (A§9, Nym track) — built by Person 2
- [x] `wallet-ui/nym`: start the mix-fetch tunnel (browser only, dynamic import), probe it after setup, reconnect (by reloading the page) if the probe fails.
- [x] Routed `window.fetch` for the Zama SDK and a viem transport (`fetchFn`) for BNB testnet RPC; no fallback to clearnet.
- [x] Route Zama's relayer, Ethereum Sepolia RPC (Zama key check) and the backend API through the mixnet. Web prices come from the app's own `/api/quotes`; the extension fetches that route through the mixnet.
- [x] Serve Zama's public key and CRS from our own origin (mirrored at build time), checked against the on-chain digests. Web and mobile apps, each with its own mirror; the extension ships them inside it.
- [x] Content Security Policy that blocks direct connections (meta `connect-src 'self' data: blob: https://validator.nymtech.net wss:`), plus COOP `same-origin` and COEP `credentialless` for Zama's encryption.
- [x] "Fast mode" setting: only the main account's encryption proof uploads go direct, and only when the user turns it on; sub-wallet and one-time address proofs stay on the mixnet. (Replaced on 23 December 2026 by the network modes: Balanced, the default, sends what names an account through Nym and the rest direct; Maximum sends everything through Nym; Fast nothing.)
- [x] Stall detection: a tunnel that stops answering while Nym reports ready is marked failed, requests fail at once, and a reconnect bar on every screen reconnects by itself when safe (at most 3 automatic reloads per 15 minutes).
- [x] Reads never bundle two of a wallet's addresses (an unbatched client for sub-wallets, one-time addresses and websites).
- [x] Network panel (S§4.8): IP seen by an echo service with and without the mixnet, tunnel state, latency per kind of request, route log.
- [x] Routing self-test that proves a direct request is blocked.
- [x] Warm-up of the hosts the wallet uses, and Zama key prewarm at unlock.
- [x] Self-hosted token logos (no third-party image hosts).
- [x] **Routing report** for the Nym track: [ROUTING-REPORT.md](ROUTING-REPORT.md).
- [x] Cloudflare's analytics beacon turned off (22 December 2026).
- [ ] Re-capture the report now that the beacon is off.

### Web app (`apps/web`, A§8)
- [x] Design system: colours, type, components; one look shared with mobile and the extension (`wallet-ui/`). (Person 1)
- [x] Home, holdings, portfolio with allocation chart, accounts, apps. (Person 1; connected to the live core by Person 2)
- [x] Onboarding: create wallet (passcode, 12 words, 3-word check), restore (S§4.1, S§4.2).
- [x] Lock screen, passcode, auto-lock setting, show phrase, reveal one account's private key, remove wallet.
- [x] Live mode on BNB testnet by default; demo mode in Profile.
- [x] Buy, then Get test tokens (backend faucet).
- [x] Send, and Receive: the address with a QR code, Copy, and Share where the system share sheet exists.
- [x] Private receive (S§4.5): one-time addresses with QR, status and "Move to private balance" through the relay (USDC only, 0.3 USDC per move), with relay progress and a warned "Move anyway". Moving payments are followed every minute while the wallet is open (every 20 s on the Receive page).
- [x] Payment requests (S§4.1): create (private by default for USDC), link as a web address and QR code, "Your requests" with Check payment; a Pay page for links opened in the address bar or pasted into Send.
- [x] Shield and unshield page, and a Home row for public tokens worth shielding.
- [x] Swap screen with batch progress (S§4.3).
- [x] Perps screen: open, close, hidden stop-loss and take-profit (S§4.3, S§4.7).
- [x] Prediction markets screen (S§4.3).
- [x] Sub-wallets: create, fund, return funds, rules (S§4.4).
- [x] Sub-wallet approvals with revoke.
- [x] Portfolio and alerts: alerts card on Home, opt-in browser notifications (S§4.6).
- [x] Liquidation protection: hidden stop-loss at the chosen health level on SNAP! perps; "Top up margin" shown as not supported.
- [x] Spending limits per account, checked before signing.
- [x] Activity history.
- [x] Public view (amounts blacked out) and accountant view (read access with an end date, revoke, and reading an account shared with you).
- [x] Confirmation sheet that explains every transaction in plain words, one per action; Confirm arms after 800 ms.
- [x] Address book: contacts in Send and Profile, kept on this device, removed with the wallet; checksum typos refused.
- [x] Locking or removing the wallet locks every tab; the unlock key stays in this tab's session storage; framing refused, no referrer.
- [x] Progress UI for slow steps (encryption through the mixnet takes about 30 s).
- [x] Deployment: Next.js standalone in Docker on the home server, behind Traefik and a Cloudflare Tunnel.

### Mobile app (`apps/mobile`, A§8)
- [x] The same screens in a mobile layout, installable as a PWA.
- [x] Offline page, served by the service worker.
- [x] Hosting at `https://m.snapwallet.xyz` (its own Docker service) with its own Zama key mirror.

### Extension (`apps/ext`, A§8)
- [x] Chrome MV3 side panel running the wallet UI, with mixnet routing ('wasm-unsafe-eval', meta CSP, quotes through the mixnet).
- [x] Keys stored encrypted (in the side panel's local storage).
- [x] Injected EIP-1193 provider (also announced through EIP-6963); each website is connected to its own sub-wallet; connected sites in Profile.
- [x] Request sheet in the side panel to confirm connections and signatures (approve arms after a delay; per-site request limits).
- [x] Zama's key and CRS shipped inside the extension.
- [x] Test page `apps/ext/test-dapp.html`.

### Tests (A§10)
- [x] Headless Chromium runs of the main flows through Nym on the public site (the measurements in ROUTING-REPORT.md).
- [x] Browser run of request, link, pay, one-time address and shield in demo mode, at desktop and phone widths, light and dark.
- [ ] Playwright journeys for every screen, including the Nym routing self-test.
- [x] **End-to-end tests:** `npm run test:e2e` builds the web and mobile apps and runs 78 browser tests in demo mode, at a phone and a desktop size, plus the mobile offline page: onboarding, Send with the confirmation sheet, Receive and Pay, Shield, the apps, Profile and Security, and the reconnect bar (about 1 min 15 s). `npm run test:e2e:live` runs one wallet on BNB testnet through Nym (opt-in; it spends faucet funds). See [e2e/README.md](../e2e/README.md).

### Submission
- [x] Live web demo deployment.
- [ ] 3-minute demo video (script in SUBMISSION.md).
- [ ] X thread (draft in SUBMISSION.md).

## Person 2: contracts, backend and wallet core

### Contracts (A§3)
- [x] Move the tested prototypes from the old layout into `contracts/`, renamed from Quiet to Snap: `ConfidentialAsset`, `ConfidentialBatcher`, `PancakeSwapBatcher`, `SnapOracle`, `PaymentRequests`. Drop `QuietVault` and `QuietHub`.
- [x] `SnapRelay` (A§4): deposits with encrypted vouchers, withdrawals over a window, payouts with a gas allowance, signed withdrawal requests submitted by the backend. Measure compute per deposit and set the window size.
- [x] `SnapSubAccount` (A§5): EIP-7702 delegate code; EIP-7702 checked and working on BNB testnet.
- [x] Private receive sweep (A§5.1) in the contract (`SnapSubAccount.sweepToRelay`); the gas-drip fallback isn't needed.
- [x] `SnapPerps` (A§6.2): adapted from the Blindspot exchange to confidential tokens, review fixes kept and new ones added.
- [x] `SnapMarkets` (A§6.3): parimutuel markets with encrypted stakes and hidden sides.
- [x] `SnapRules` (A§5): encrypted triggers for positions on public protocols.
- [x] Deploy everything to BNB testnet and publish the addresses in `utils`.

### Backend (A§7)
- [x] Price posting (Hyperliquid API).
- [x] One-bit checks for perps and rules.
- [x] Swap batches: dispatch, noise, decryption, PancakeSwap trade, claims.
- [x] Relay withdrawals, with rate limits, and cover deposits for stalled buckets.
- [x] Private receive sweeps, sponsored with EIP-7702.
- [x] Prediction markets: resolve demo markets from oracle prices, settle, pay winners.
- [x] Unwrap finalization.
- [x] Event index and its API for activity history.
- [x] Test-token faucet (`POST /faucet`): 0.01 tBNB plus 100 USDC, 1 NVDA and 1 TSLA wrapped into the private balance; one claim per address per 24 h, 30 per hour, stops below 0.31 tBNB.
- [x] Pool keeper: re-pegs the PancakeSwap testnet pools to the oracle every 10 minutes when more than 1% off; USDC/WBNB pool deepened to about 1,051 USDC and 2.40 BNB.
- [x] Deployment on the home server (Docker Compose, Traefik, Cloudflare Tunnel). API live at `https://api.snapwallet.xyz`.

### Wallet core in `utils/` (A§2, A§5, A§8)
- [x] The API above: stubs first, then real code.
- [x] Keys: BIP-39 phrase, sub-wallets at `m/44'/60'/1'/0/i`, receive addresses at `m/44'/60'/2'/0/i`, scrypt and AES-GCM storage.
- [x] Zama SDK wrapper: encryption, decryption, one session permit, key prewarm.
- [x] Contract addresses and ABIs.
- [x] Batched reads (JSON-RPC batches and Multicall3) for the main account only; 60 s timeout and one retry for routed RPC.
- [ ] Protocol adapters that read sub-wallet balances and positions (PancakeSwap first). Sub-wallet USDC and gas balances are read already.
- [x] Portfolio maths: profit and loss, margin, liquidation price.
- [x] Public BNB includes WBNB (unshielded BNB comes back as WBNB, and shielding BNB uses WBNB first); relay tickets record which one-time address a sweep came from.
- [x] Accountant read access, approvals list and revoke, public view in the live core.
- [x] Clear signing: a confirm hook before every signature (`SnapConfig.confirm`), decoded calls, one ask per planned action (`ActionOptions.intent`).
- [x] Payment links checked against their on-chain request (payee and token) before paying.

### Tests and security (A§10)
- [x] Hardhat tests for every contract, including relay matching, double-spend and window behaviour (96 tests).
- [x] Scripted end-to-end runs on testnet.
- [x] Security review of contracts and backend before submission, with fixes: independent reviews of every contract, and a final review of the backend and the wallet core, all with fixes.
- [x] A last pass now that the apps are connected: backend security pass (faucet and sweep abuse limits, keeper reserve, request timeouts, pool keeper guards, activity index cap) and a second round of fixes in the core, UI and extension.

### Submission
- [x] README and docs kept in step with what is built; anything not live is labelled.
- [x] Privacy model and known limits for the Zama write-up ([SUBMISSION.md](SUBMISSION.md)).
- [ ] Submission form and repository check.

## Timeline (from A§11, updated)

| Dates | Plan | State |
|---|---|---|
| 22–27 Dec | Design system, onboarding, home, send and receive; Nym tunnel; prototypes moved; `SnapRelay` | Done, ahead of plan |
| 28 Dec–1 Jan | Swap, shield, activity, payment requests; RPC and Zama relayer through Nym; backend core jobs; testnet deploy | Done |
| 2–6 Jan | Sub-wallets, private receive, portfolio, perps | Done |
| 7–10 Jan | Network panel, routing report, mobile layout; `SnapRules`, `SnapSubAccount` | Done |
| 10–12 Jan | Prediction markets; extension (if time) | Done: markets, the extension side panel and its website connections |
| 12–14 Jan | Playwright tests, polish; security review and fixes; docs | Security review and fixes done; Playwright tests open |
| 15 Jan | Video, X thread, submission form, repository check | Open |

If late, cut in this order: protocol adapters (the extension provider, accountant access and approvals list are done). Never cut: private balance with send and receive, private swaps, relay with sub-wallets, the portfolio, Nym routing.
