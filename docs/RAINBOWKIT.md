# SNAP! Wallet in RainbowKit

## Decision

Ship the Chrome extension integration first. A person who installed SNAP! should be able to open a compatible dapp, click **Connect Wallet → Installed → SNAP! Wallet**, approve the site in SNAP!, and see their site-specific address in the dapp. Start with BNB Smart Chain Testnet (97, `0x61`).

**Discovery already works.** On 23 December 2026 I loaded the existing unpacked Chrome build in a fresh Chromium profile and opened [RainbowKit's installation page](https://rainbowkit.com/docs/installation). RainbowKit 2.2.11 displayed **Snap Wallet** with a purple S under **Installed**. The test ended before account access. It establishes visibility on that page only. Source review used local commit `e350367`. Rebuild from the release commit for acceptance testing.

| Desired outcome | Who controls it | Requirement |
| --- | --- | --- |
| Installed users see SNAP! | Extension and dapp | Extension enabled with site access, page reloaded after installation, EIP-6963 discovery enabled and displayed |
| Users actually transact | Extension, dapp and user | Shared chain, supported RPC methods, user consent, funded site account and gas |
| Uninstalled users see an install option | Partner dapp | Include a named custom wallet and a verified install URL in its wallet list |
| Listed in Popular or More by default | RainbowKit maintainers and each dapp | Separate upstream adoption or dapp configuration. SNAP! cannot guarantee placement or ordering |
| Mobile or QR connections | Separate wallet transport | Plan pairing, session permissions, wallet routing and privacy independently |

[RainbowKit's migration guide](https://rainbowkit.com/docs/migration-guide) describes the Installed group. [Wagmi](https://wagmi.sh/react/api/createConfig#multiinjectedproviderdiscovery) enables multi-provider discovery by default. A site can disable discovery or render a curated list. No RainbowKit registration, WalletConnect project ID or dedicated npm connector is required for SNAP! to announce its installed browser provider.

**Status, 23 December 2026: the P0 code is built and tested.** RainbowKit 2.2.11 with Wagmi 2.19.5 lists **SNAP! Wallet** with the squid under **Installed**, connects, signs, disconnects and reconnects (`npm run test:e2e:ext`, see [the extension README](../apps/ext/README.md#rainbowkit)). Still open: a Chrome Web Store listing, and the live testnet smoke test. A site's account is funded through the relay on the Accounts page, like every account.

## Existing architecture to preserve

```text
Third-party dapp     RainbowKit modal → Wagmi injected connector
                                      ↕ EIP-6963 discovery / EIP-1193 requests
apps/ext             inpage.content.ts → content.ts → background.ts
                                                     ↕ extension port
wallet-ui/connect    bridge.ts ↔ ConnectRequests.tsx (user approval)
                         ↓
Wallet core          snap.dapps → utils/src/live/dapp.ts or utils/src/mock-dapp.ts
                         ↓
                     The site's account (its own, or one the user picked) → result back to the dapp
```

1. The page provider announces itself at document start and again on discovery requests. It leaves another wallet's existing `window.ethereum` in place. Keep the same provider and UUID for repeat announcements within the page.
2. The background derives the origin from the browser's top-frame sender. It answers chain and cached account queries. A fresh origin receives an empty account list before approval. Never trust an origin supplied by page JavaScript.
3. On first connect, show the site and explain that it gets a dedicated public address. On approval, return only the account the user picked for it: a new account for the site by default, or one of the user's own accounts. A previously authorized origin can reconnect. Revoke access in Profile, then require fresh approval before reusing its address.
4. A connection grants address access. Each signing or sending action still goes through the existing approval flow. Keep key access in the wallet, preserve request limits, the approval delay, and private routing for wallet reads in live mode (a site's account requests go through Nym in Balanced, the default, and Maximum; direct in Fast). The site can still detect the installed provider, see its own traffic and observe the site's public address. Dapp-owned RPC calls are outside SNAP!'s routing.

See [extension internals](../apps/ext/README.md), [EIP-6963](https://eips.ethereum.org/EIPS/eip-6963) and [EIP-1193](https://eips.ethereum.org/EIPS/eip-1193).

## Implementation backlog

### P0 — Identity and distribution

- [x] Public label **SNAP! Wallet**, the squid, and `xyz.snapwallet` as the permanent identifier. The project's production apps and API run on `snapwallet.xyz`. Whoever holds the domain should confirm its registration and renewal before a public release. Reverse DNS is a hint, never proof of identity. Coordinate any change with partner filters and reconnect tests.
- [x] Name and reverse DNS live in `wallet-ui/connect/identity.ts` (beside the messages that use them, only the extension imports it). `inpage.content.ts` embeds the packaged 96 px squid as a PNG data URI at build time. The UUID stays the same per page. No remote icon requests.
- [x] Extension name, action title, side panel title, connection messages, `test-dapp.html` and the README say SNAP! Wallet. The packaged icons already were the squid. `test-dapp.html` and the tests spell out the identifier, so an accidental change fails visibly.
- [ ] Development: done, build from the root with `npm run build -w @snap/ext`, then load `apps/ext/.output/chrome-mv3` at `chrome://extensions` in Developer mode. **Open:** for public rollout, publish a reviewed package, provide a stable install link and explain pinning, site access and refresh. Store publication is unnecessary for local discovery.

### P0 — Make a click reliably reach approval

- [x] A click on a website now opens the side panel. [Chrome requires user interaction](https://developer.chrome.com/docs/extensions/reference/api/sidePanel#method-open), and the page's click counts only while its message is being handled. The background used to read its storage first and lost it, so the panel stayed closed. It now opens the panel before any `await`. Tested open, closed and locked.
- [x] The badge stays, and the icon's tooltip names the waiting site. The request comes up in the sheet after unlocking. The test page explains how to open and pin the extension. A separate approval window isn't needed while the panel opens by itself.
- [x] Checked against Wagmi's sequence: `wallet_requestPermissions`, then `eth_requestAccounts`, shown as one approval. Three gaps fixed. After Chrome stopped the idle background, disconnecting a site in the wallet didn't reach its open tabs until they asked something: the background now wakes them. A request nobody answered ended with 4100, on which Wagmi asked again and waited another two minutes: it now ends with 4001. A request whose tab closed while the wallet was still loading could come up afterwards: it is now dropped.
- [x] The connect sheet shows the network and explains how to fund the site's account (BNB or USDC on the Accounts page, through the relay). Connected sites copies the full address. README corrected: 4902 for an unsupported switch, 4200 for an unsupported add. Chain 97 stays the only one.
- [x] **Found while testing:** the wallet told people to fund a website's account through the relay, but only the built-in apps had a screen for that. Done since: every account, a site's included, is funded through the relay on the Accounts page, and the connect sheet lets the user pick which account a site sees.

### P0 — Prove compatibility with a real consumer

- [x] `e2e/fixtures/rainbowkit/`: its own manifest and lockfile, pinned RainbowKit, Wagmi, Viem and TanStack Query, `bscTestnet`, ordinary discovery, an offline test transport (`VITE_RPC_URL` for a real node). No WalletConnect, so no project ID. BNB mainnet is configured only to test the refusal. None of it ships.
- [x] `serve.mjs` serves it on ports 3210 and 3211. It shows address, chain, a signed and verified challenge, disconnect and the wallet's permission. No SNAP!-specific connector.
- [x] `e2e/extension/rainbowkit.spec.ts` with its own config, `e2e/playwright.extension.config.ts`, so it doesn't build the web and mobile apps. Fresh Chromium profile, unpacked extension, demo wallet. Demo mode now signs messages for real (it returned random bytes), so sites can verify them.
- [x] The report keeps pictures of the Installed row, the approval sheet and the connected site. The manual procedure is in `apps/ext/README.md`.

### Release checks

All but the testnet smoke test are covered by `npm run test:e2e:ext`. The tests drive the wallet page in a tab, because Playwright can't drive Chrome's side panel, so go through the manual procedure once in headed Chrome before a release.

| Scenario | Pass condition |
| --- | --- |
| SNAP! alone and alongside another provider | Exactly one branded row, correct wallet opens, no replacement of another provider |
| First visit and rejection | `eth_accounts` is empty, rejection returns 4001, no permission persists, retry works |
| Approve A, reload A, approve B | A retains its address, B gets a distinct address, neither receives the main account |
| Locked panel, closed panel, expired request | Visible recovery route, no silent approval, stale prompt or indefinite spinner |
| Signing | Approved challenge verifies against the site's address, rejection produces no signature |
| Disconnect vs revoke | Wagmi 2.19.5's Disconnect also revokes in the wallet while it is unlocked. With the wallet closed, only the site forgets. After explicit revocation, all tabs for A see empty accounts, B stays connected |
| Wrong network | Clear unsupported network state, no fabricated chain change or signing for another chain |
| Testnet smoke test (**not run yet**) | Separately authorized test wallet on chain 97 can read balances and confirm a test transfer. Keep broadcasts out of automated demo tests |

### P1 — Optional partner listing

If partners want SNAP! visible before install, give them a [custom wallet definition](https://rainbowkit.com/docs/custom-wallets) and [wallet list example](https://rainbowkit.com/docs/custom-wallet-list). Include a stable ID, name, matching reverse DNS, bundled logo, official download URL and connector targeting the discovered SNAP! provider. Test both installed and absent states, deduplicate the automatic entry, and never fall back to an unrelated injected wallet. Publish a reusable package only if several partners need it.

### Separate projects

- **Mainnet** requires an audit of chain configuration, contract deployments, funding, gas, signing validation, private routing and network-specific account state. Adding a chain to the fixture cannot enable it in the wallet.
- **Mobile** requires a separate wallet-side pairing approach such as WalletConnect, QR or link handling, session approval, expiry, revocation and a review of relay metadata. A PWA does not inject into unrelated browser tabs. Treat remote peer identity separately from a browser-verified origin.

No desktop discovery work requires a new backend, smart contract, protocol adapter, main-account exposure or a RainbowKit modal inside SNAP!.
