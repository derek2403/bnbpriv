# End-to-end browser tests

Playwright journeys through the wallet UI, in Chromium. Three suites:

- **Demo suite** (`npm run test:e2e`, the default): the web app in demo mode (`localStorage['snap-core-mode'] = 'demo'`, set before the first load), at a phone viewport (390x844, project `demo-phone`) and a desktop one (1400x900, `demo-desktop`), plus the mobile PWA's offline page (`mobile-pwa`). Fast and deterministic: sample data, fixed prices, no network.
- **Extension suite** (`npm run test:e2e:ext`): the unpacked Chrome extension with a real RainbowKit site on two origins, demo wallet, no network. Its own config, so it builds neither the web nor the mobile app.
- **Live suite** (`npm run test:e2e:live`, opt-in): one new wallet on BNB testnet through the Nym mixnet, against `https://snapwallet.xyz` (or `BASE_URL`). It spends faucet funds, so it never runs by default.

## Running

From the repository root, after `npm install`:

```sh
npm run test:e2e                      # demo suite: builds web and mobile, serves them, runs everything
E2E_SKIP_BUILD=1 npm run test:e2e     # reuse the last builds (apps/web/.next, apps/mobile/.next)
npm run test:e2e -- --project=demo-phone e2e/demo/send.spec.ts   # one project, one file
npm run test:e2e -- --ui              # Playwright's UI mode
npx playwright show-report e2e/.report

npm ci --prefix e2e/fixtures/rainbowkit   # once, for the extension suite
npm run test:e2e:ext                  # extension suite: builds the extension and the RainbowKit site (E2E_HEADED=1 to watch)

npm run test:e2e:live                 # live suite, against https://snapwallet.xyz
BASE_URL=https://m.snapwallet.xyz npm run test:e2e:live
```

**Browser.** `@playwright/test` is pinned to 1.60.0, whose Chromium build (`chromium_headless_shell-1223`) is the one already in `~/Library/Caches/ms-playwright`. On another machine, or after upgrading Playwright, install its browser once with `npx playwright install chromium`.

**Servers.** For the demo suite the config builds and starts its own servers with `next build && next start` (production builds are faster and steadier under parallel tests than `next dev`):

| App | Port | Used by |
|---|---|---|
| `apps/web` | 3200 (`E2E_WEB_PORT`) | `setup`, `demo-phone`, `demo-desktop` |
| `apps/mobile` | 3201 (`E2E_MOBILE_PORT`) | `mobile-pwa` |

It never uses 3000 or 3001, where `npm run dev` runs, and never reuses a server already on its ports (it stops with "already used" instead). `next build` writes to each app's `.next/` (the dev server keeps its files in `.next/dev`, so the two don't collide); `next start` warns that `output: "standalone"` builds are meant for `node .next/standalone/...`, which is harmless here. `E2E_SKIP_BUILD=1` skips the builds.

**Extension suite.** Needs the full Chromium (`npx playwright install chromium`), not only the headless shell. It serves the site on ports 3210 and 3211 (`E2E_SITE_A_PORT`, `E2E_SITE_B_PORT`). Each test starts a fresh profile. The wallet runs in a tab, because Playwright can't drive Chrome's side panel; that the panel opens is checked through the extension API. The report is in `e2e/.report-extension/`.

**Live suite.** No local server. Each step may take up to 10 minutes, the whole test up to an hour; one worker, no retries. Each run makes a new wallet, so the faucet's one claim per address per 24 hours never blocks it, but every run spends 0.01 tBNB and test tokens from the keeper: run it when you mean to.

## How long it takes

Measured on the development Mac (Apple silicon, default worker count), 22 December 2026:

| Run | Time |
|---|---|
| `npm run test:e2e` (both builds from Next's cache, then 78 tests) | about 1 min 15 s |
| `E2E_SKIP_BUILD=1 npm run test:e2e` | about 1 min 10 s |
| `npm run test:e2e:live` | 1.8 min in the one measured run (below); each run's step times are annotations in the HTML report |

The measured live run (headless Chromium against snapwallet.xyz, 22 December 2026): create a wallet 1.7 s, tunnel ready 16.1 s, self-test 8.4 s, faucet until the private USDC shows 44.9 s, private send of 1 USDC 35.9 s; 1 min 47 s in all. The mixnet's times vary a lot from run to run (see docs/ROUTING-REPORT.md), so the steps allow 10 minutes each.

The demo journeys are slow only where the demo core imitates real waits (encrypting, decrypting, a batch): a send, swap, perps open and close, or a pay takes 8 to 19 s.

## What the journeys cover

Every test also fails if the page throws an uncaught error, and, in demo mode, if the page tries to reach any host other than the app's own (the demo makes no network requests). The fixture also records the title of every confirmation sheet the page opens (`sheetsShown`), so a journey can check that one action showed exactly one sheet, including one that came and went. `/api/quotes` is answered with fixed prices, so nothing depends on Binance or Yahoo.

A `setup` project restores a known wallet (the Hardhat test phrase, main address `0xf39F…2266`) once and saves local storage (`e2e/.auth/`), so most journeys start at "Welcome back" and unlock with the passcode.

| File | Journeys |
|---|---|
| `demo/onboarding.spec.ts` | Create a wallet (passcode rules, reveal 12 new words, the 3-word check refuses one wrong word among right ones, the new wallet's address isn't the test wallet's); restore from a phrase (a 3-word phrase is refused, the restored address is the phrase's); unlock (and a reload stays unlocked); a wrong passcode is refused and "Forgot your passcode?" offers the phrase |
| `demo/home.spec.ts` | Total balance, actions, assets and sample positions; phone list/chart toggle; Hide balances masks amounts and survives a reload; theme toggle light/dark, remembered; the public-balance row opens Shield; Buy in demo explains test tokens (no faucet); every tab and all 13 apps open without a page error |
| `demo/send.spec.ts` | What's typed into Send right after unlocking survives the core's accounts replacing the sample ones (the page clock is held between the two); recipient list: a checksum typo is refused, a short address is refused, a good address is saved as a contact and picked by name; Cancel in the confirmation sheet sends nothing and says "Cancelled. Nothing was sent." (no send in Activity); Confirm is disabled for a moment, then sends through exactly one sheet, the send shows in Activity and the balance drops by 1; more than the balance is refused |
| `demo/receive-pay.spec.ts` | Address tab: QR code, the full address, Copy (clipboard checked); Private tab: a labelled one-time address with its QR code, not the main address; Request tab: a private request with QR code and link, listed; paying a request link opened in the address bar (the link is removed from the URL; one sheet); paying a normal (on-chain) request link pasted into Send's recipient field (one sheet to create it, one to pay) |
| `demo/shield.spec.ts` | Shield 10 USDC and unshield 5 USDC, each through one sheet, and the public balance moves by that much; Cancel leaves it as it was |
| `demo/apps.spec.ts` | Private swap of 10 USDC to BNB joins a batch, and Cancel joins nothing; SNAP! perps: open a 2x ETH long, then close it (inline "Confirm close", then the sheet); SNAP! markets: stake 25 USDC on Yes; Aster (ProtocolApp): create a sub-wallet, then fund it with 20 USDC through the relay (the transfer is tracked under Relay transfers). Each action counts its sheets |
| `demo/profile.spec.ts` | Account settings: read access given to an accountant, then revoked; a sub-wallet's approval revoked; a per-transaction spending limit of $5 stops a 10 USDC send before any sheet, while a 4 USDC send still reaches it. A new sub-wallet from Profile. Address book: add (a typo refused), rename, survives a reload, delete (with Keep first). Security: auto-lock "Every time" makes a reload ask for the passcode; Lock wallet now; the recovery phrase only after the right passcode (it matches the restored phrase); Remove wallet clears the keys |
| `demo/reconnect.spec.ts` | The reconnect bar. There is no test hook for the tunnel's state, so this test runs the **live** core with the mixnet unreachable (every request to another host aborted, every WebSocket closed): the tunnel fails, the app reloads itself to retry until its third page load, and after unlocking, the bar shows "Private network connection lost", with Reconnect and no countdown (out of automatic retries). Not now hides it; Profile's network panel offers Reconnect. Nothing reaches the network |
| `mobile/offline.spec.ts` | Mobile PWA: once the service worker controls the page, going offline and reloading shows the offline page ("You're offline.", Try again, the cached logo); back online, it reloads itself into the wallet |
| `extension/rainbowkit.spec.ts` | RainbowKit lists exactly one "SNAP! Wallet" under Installed, alone and beside another wallet, with the packaged icon; reject (4001, nothing kept), retry, one address per site, never the main one, kept over a reload; a signed challenge verifies, a rejected one gives nothing; disconnecting from Profile or from the site reaches all its tabs and no other site, also after Chrome stopped the idle background; with the wallet closed the click opens the side panel, the icon names the waiting site, and the request comes up after unlocking; an unanswered request ends without a second wait, a closed tab's request never comes up; other networks are refused |
| `live/live.spec.ts` | One new wallet on BNB testnet: create it; the Nym tunnel reaches "Connected"; the Network panel self-test passes (IP comparison, direct request blocked); Buy, then Get test tokens, until the private USDC balance shows; a private send of 1 USDC to `0x000000000000000000000000000000000000dEaD`, sheet confirmed, until "Sent 1 USDC". Records each step's time as an annotation |

## Layout

```
e2e/
  playwright.config.ts   projects, servers, timeouts
  support/fixtures.ts    demo mode, fixed prices, host guard, page-error check, helpers (unlock, sheet, nav, sheetsShown)
  support/paths.ts       where the setup project saves the demo wallet
  demo/wallet.setup.ts   restores the demo wallet once
  demo/*.spec.ts         demo journeys (both viewports)
  mobile/*.spec.ts       the mobile PWA
  extension/*.spec.ts    extension suite (playwright.extension.config.ts, support/extension.ts)
  fixtures/rainbowkit/   the RainbowKit site it connects to, with its own package.json
  live/*.spec.ts         live suite (LIVE=1 only)
```

Generated and ignored: `e2e/.auth/`, `e2e/.results/` (traces and screenshots of failures), `e2e/.report/` (HTML report). Type-check the suite with `npx tsc -p e2e/tsconfig.json`.

Selectors are roles and visible text wherever the UI offers them; a few class names remain where an element has no role or name (the balance total `.dkTotal`, the public-balance row, the address book card, the Network panel, the reconnect bar, the phrase words, the request link text).
