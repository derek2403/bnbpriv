# SNAP!: who does what

Two people until submission on **15 January 2027**. Section numbers refer to [ARCHITECTURE.md](ARCHITECTURE.md) (A§) and [SPEC.md](SPEC.md) (S§).

| | Person 1 | Person 2 |
|---|---|---|
| Owns | Nym routing and every screen | Contracts, backend, and the shared wallet core |
| Folders | `apps/web`, `apps/mobile`, `apps/ext`, `utils/src/nym` | `contracts/`, `backend/`, `utils/src` (everything except `nym`) |
| Architecture | A§8 Apps, A§9 Nym routing, UI side of A§1 | A§2–A§7, A§10 contract and backend tests |
| Tracks | Nym (all of it) | Zama (the core of it) |

## Progress (21 December 2026, evening)

**Person 2** is ahead of the timeline: every contract is built, tested, reviewed and live on BNB testnet, and the backend runs on the home server.

| Area | State |
|---|---|
| Contracts | All built: relay, swaps, payment requests, perps, prediction markets, rules, sub-account. 96 tests pass. Independent reviews done; their fixes are in |
| Testnet | Everything deployed (addresses in `contracts/deployments/snap-97.json` and `utils/src/generated/`). EIP-7702 confirmed working with sponsored gas |
| Backend | Live on the home server (`/srv/projects/snap`): prices, swap batches, relay withdrawals, cover deposits, unwraps, activity index, perps keeper, rule checks, prediction market settlement, sponsored private-receive sweeps. Old Blindspot containers stopped. `api.snapwallet.xyz` is set up in the Cloudflare tunnel and on the server; it goes live once the registry picks up the Cloudflare nameservers (still showing GoDaddy's) |
| Wallet core, live | Keys, balances, shield, unshield, send, swaps, sub-wallets and relay, payment requests, private-receive links, activity: tested end to end on testnet |
| Just connected | Perps, prediction markets, the private-receive sweep, sub-wallet rules and a live portfolio, in the backend (deployed) and the live wallet core. Perps, prediction markets and private receive tested end to end on testnet |
| Final security review | Done for the backend and the wallet core, and every confirmed finding fixed: rate limits that held under concurrency, gas caps on anything that reaches user code, a separate lane for price posts, cover deposits that can't be abused, a minimum crowd before a relay withdrawal, tickets recorded before sending, restore recovery, encrypted local records, and nonce handling that replaces a stalled transaction. Swap, private receive and the sub-wallet round trip re-tested on testnet after the fixes |
| Not started | Protocol adapters beyond PancakeSwap (mainnet-only protocols), sub-wallet approvals list, accountant access |

**Person 1**: the shared wallet UI is in (`wallet-ui/`, from the `hansen` branch): home, holdings, portfolio with the allocation chart, accounts and apps, used by web, mobile and the extension, with live quotes. It's partly connected to the wallet core in mock mode: accounts are the core's main account and sub-wallets, and Send does a real private send through the core (`wallet-ui/snap.ts`, `@snap/utils/mock`). Next: onboarding (create, restore, passcode), live mode with the Nym-routed fetch and Zama's cross-origin headers, and the remaining screens.

## How the two halves meet

Everything Person 1 shows comes from functions in `utils/`. To keep both people unblocked:

1. **By 23 Dec**, agree on the `utils` API: one TypeScript file of function signatures and types (see the list below).
2. Person 2 ships it first as **stubs that return mock data**, so Person 1 can build every screen right away.
3. Person 2 swaps the stubs for real code, one function at a time, without changing the signatures.
4. Person 1 routes every network call through `utils/src/nym`, so Person 2's code must take a `fetch` function (or a viem transport) as a parameter and never call the network directly.

The `utils` API, as a starting point:

| Area | Functions | Real code by | Live now |
|---|---|---|---|
| Keys | create wallet, unlock with passcode, restore from phrase, derive sub-wallet, derive receive address | 28 Dec | Yes |
| Balances | private balance per asset, sub-wallet balances, decrypt with one session permit | 30 Dec | Yes |
| Payments | shield, unshield, send, create payment request, check paid, private receive address | 1 Jan | Yes, including the sweep |
| Swaps | quote, join batch, batch status, claim | 1 Jan | Yes |
| Relay and sub-wallets | fund sub-wallet, return funds, list sub-wallets | 6 Jan | Yes (approvals not yet) |
| Portfolio | all assets and positions with profit and loss, margin and liquidation price | 6 Jan | Yes (native positions and sub-wallet balances) |
| Perps | open, close, set stop-loss and take-profit, list positions | 6 Jan | Yes |
| Prediction markets | list markets, stake, claim | 12 Jan | Yes |
| Activity | history for an address (from the backend index) | 1 Jan | Yes |

## Person 1: Nym and UI

### Nym routing (A§9, Nym track)
- [ ] `utils/src/nym`: start the mix-fetch tunnel (browser only, dynamic import), probe it after setup, reconnect if the probe fails.
- [ ] Routed `window.fetch` for the Zama SDK and a viem transport (`fetchFn`) for BNB testnet RPC; no fallback to clearnet.
- [ ] Route Zama's relayer, Ethereum Sepolia RPC (Zama key check), price data and the backend API through the mixnet.
- [ ] Serve Zama's public key and parameters from our own origin, checked against the on-chain digests.
- [ ] Content Security Policy that blocks direct connections (`connect-src 'self' data: blob: https://validator.nymtech.net wss:`), plus the COOP/COEP headers Zama's encryption needs.
- [ ] "Fast mode" setting: only the encryption proof upload goes direct, and only when the user turns it on.
- [ ] Network panel (S§4.8): IP seen by an echo service with and without the mixnet, tunnel state, latency per kind of request.
- [ ] Routing self-test that proves a direct request is blocked.
- [ ] **Routing report** for the Nym track: every outbound flow listed as mixnet or clearnet, with a reason for each clearnet exception; IP comparison; bypass check; latency for at least three real flows.

### Web app (`apps/web`, A§8)
- [x] Design system: colours, type, components; one look shared with mobile and the extension (`wallet-ui/`).
- [ ] Onboarding: create wallet, back up the recovery phrase, set passcode, restore (S§4.1, S§4.2).
- [ ] Lock screen and passcode.
- [ ] Home: private balance, assets, reveal or hide amounts. (Home, holdings and portfolio built on mock data.)
- [ ] Send, Receive, Private receive (one-time address and QR), payment requests (S§4.1, S§4.5).
- [ ] Shield and unshield.
- [ ] Swap screen with batch progress (S§4.3).
- [ ] Perps screen: open, close, hidden stop-loss and take-profit (S§4.3, S§4.7).
- [ ] Prediction markets screen (S§4.3).
- [ ] Sub-wallets: create, fund, return funds, approvals with revoke (S§4.4, S§4.2).
- [ ] Portfolio: everything in one view, sorted by risk of liquidation, alerts (S§4.6).
- [ ] Activity history, public view (amounts blacked out), accountant view.
- [ ] Confirmation sheet that explains every transaction in plain words.
- [ ] Progress UI for slow steps (encryption through the mixnet takes about 35 s).

### Mobile app (`apps/mobile`, A§8)
- [ ] The same screens in a mobile layout, installable as a PWA.
- [ ] Offline page and app icons.

### Extension (`apps/ext`, A§8; first to cut if late)
- [ ] Injected EIP-1193 provider; each website is connected to its own sub-wallet.
- [ ] Popup to confirm requests and signatures.
- [ ] Keys stored encrypted in `chrome.storage.local`.

### Tests (A§10)
- [ ] Playwright journeys for every screen, including the Nym routing self-test.

### Submission
- [ ] Live web demo deployment.
- [ ] 3-minute demo video (S§7) and the X thread.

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
- [x] Deployment on the home server (Docker Compose, Traefik; old Blindspot stack stopped). API hostname `api.snapwallet.xyz` added to the tunnel.

### Wallet core in `utils/` (A§2, A§5, A§8)
- [x] The API above: stubs first, then real code.
- [x] Keys: BIP-39 phrase, sub-wallets at `m/44'/60'/1'/0/i`, receive addresses at `m/44'/60'/2'/0/i`, scrypt and AES-GCM storage.
- [x] Zama SDK wrapper: encryption, decryption, one session permit.
- [x] Contract addresses and ABIs.
- [ ] Protocol adapters that read sub-wallet balances and positions (PancakeSwap first). Sub-wallet USDC and gas balances are read already.
- [x] Portfolio maths: profit and loss, margin, liquidation price.

### Tests and security (A§10)
- [x] Hardhat tests for every contract, including relay matching, double-spend and window behaviour (96 tests).
- [x] Scripted end-to-end runs on testnet.
- [x] Security review of contracts and backend before submission, with fixes: independent reviews of every contract, and a final review of the backend and the wallet core, all with fixes. (A last pass after the apps are connected is still worth doing.)

### Submission
- [ ] README and docs kept in step with what is built; label anything simulated (kept up to date so far).
- [ ] Privacy model and known limits for the Zama write-up (limits are listed in ARCHITECTURE sections 4.3, 5, 6.2 and 6.3).

## Timeline (from A§11)

| Dates | Person 1 | Person 2 |
|---|---|---|
| 22–27 Dec | Design system, onboarding, home, send and receive on mock data; Nym tunnel in `utils/src/nym` | Prototypes moved and passing; `utils` API stubs; `SnapRelay` with tests |
| 28 Dec–1 Jan | Swap, shield, activity, payment requests; RPC and Zama relayer routed through Nym | Keys and Zama wrapper; backend: prices, batches, relay, unwraps, index; testnet deploy |
| 2–6 Jan | Sub-wallets, private receive, portfolio, perps screens | Sub-wallet flow, private receive sweep, PancakeSwap adapter, `SnapPerps` |
| 7–10 Jan | Network panel, routing report, mobile layout | `SnapRules` and `SnapSubAccount` (if EIP-7702 works); bug fixes from the UI |
| 10–12 Jan | Prediction markets screen; extension (if time) | `SnapMarkets` |
| 12–14 Jan | Playwright tests, polish, live demo deployment | Security review and fixes; docs |
| 15 Jan | Video and X thread | Submission form, repository check |

If late, cut in this order: extension, prediction markets, secret rules on public protocols, perps. Never cut: private balance with send and receive, private swaps, relay with sub-wallets, the portfolio, Nym routing.
