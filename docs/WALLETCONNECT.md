# SNAP! Wallet on WalletConnect

**Implementation plan · 23 December 2026 · baseline `7325c82`**

## Current implementation

The foreground pilot is implemented under `wallet-ui/walletconnect/`. Web, PWA and the Chrome side panel share the same controls in **Profile → WalletConnect**. The checklist below describes the broader rollout, including unverified and unshipped work.

- **Offline demo** — In a disposable demo wallet choose **Try demo**, then **Connect**, **Continue** and **Confirm**. A local sample peer requests a fixed message. SNAP! uses the account picked in the review (a new one by default) to sign it and verifies the signature locally. Neither WalletKit nor its public relay runs in this mode. Disconnect to remove access.
- **Live pilot** — Configure a public Wallet project ID with `NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID` for web and mobile, or `WXT_WALLETCONNECT_PROJECT_ID` for the extension, and rebuild. If absent, the card accepts an ID for the current page. Verify the metadata in `sdk.ts` before release. No IDs or pairing links belong in source control.
- **Privacy** — The relay's traffic names the connected account (the session's address, every request), so it is on the account route (`utils/src/routing.ts`): through Nym in Balanced (the default) and Maximum, direct only in Fast. WalletKit (Core 2.26) opens its relay WebSocket itself with the page's global `WebSocket` and accepts only a relay URL, not a transport, and SNAP!'s Nym layer (`wallet-ui/nym`, mix-fetch) carries HTTP only. So the relay can't go through Nym yet: in Balanced and Maximum the card says so and offers no start ("switch to Fast in Profile to use it, which lets the relay see your IP address and the account you connect"), live WalletConnect runs only in Fast, and a running session stops if the mode is switched to Balanced or Maximum (`relayAllowed` in `wallet-ui/walletconnect/policy.ts`). The page's policy allows `wss:` in every mode (Nym's gateway is a WebSocket), so this check in code is what keeps the relay off. Routing it through Nym later needs a Nym WebSocket (mix-tunnel's `mixWebSocket`, published as `@nymproject/mix-websocket`) handed to WalletKit's transport, which today means replacing the global `WebSocket` while the SDK loads. Only use a disposable test wallet in Fast if you accept direct network exposure. Changing Network privacy affects the entire wallet. SNAP! never toggles this automatically. After explicit consent, paste a fresh v2 pairing link from a dapp that supports chain 97. The SDK starts on demand. Session authority lives in memory and requires an unlocked wallet. Explicitly disconnect before closing the page because a browser shutdown can interrupt peer notification.
- **Scope** — One pending review at a time. The review asks which account the app sees: a new account made for it (the default, never one of the user's accounts), or one of the user's own accounts, as on the extension's connect sheet. A request must match the granted method, chain, active topic and address. Transactions with arbitrary calldata cannot be valued for dollar limits, so the wallet declines them when an account spending limit applies. QR scanning, automatic app links, background delivery, durable sessions, WalletGuide approval and mainnet remain outside this pilot.
- **Verification** — `node --test utils/test/confirm.test.ts utils/test/walletconnect-policy.test.ts`, `npm run test:e2e -- walletconnect.spec.ts` and `npm run test:e2e:ext` cover policy, signing consent, the offline flow and regression checks for the separate injected connector. An additional local interoperability check exercised WalletKit and Sign Client with a simulated loopback relay, including pairing, a verified personal signature and disconnect. Public relay, live transactions and directory visibility require separate validation.

Start with a private chain-97 pilot using a copied WalletConnect link. Prove pairing, approval, signing and disconnect on two devices before investing in directory placement. Confirm testnet eligibility with WalletGuide in parallel. A copy-and-paste pilot alone does not meet the public discovery goal.

## What users should see

Someone opens a compatible dapp, chooses Connect Wallet, and searches for **SNAP! Wallet**. With the extension installed they can use [browser discovery](RAINBOWKIT.md). Over WalletConnect they can copy a pairing link or scan a QR code, open SNAP!, review the requesting app and permissions, pick the account it sees (a new one by default) and approve. The dapp receives that account on BNB Smart Chain Testnet. Signing and sending each require another confirmation.

The MetaMask screenshot shows a [WalletGuide profile](https://docs.walletconnect.com/wallets/walletguide/wallet-list). Three independent pieces are involved.

| Outcome | How SNAP! gets there | Acceptance |
| --- | --- | --- |
| Installed browser wallet | Keep the EIP-6963 provider and existing [RainbowKit integration](https://rainbowkit.com/docs/installation) | Correct name and squid beside other installed providers |
| Works with a WalletConnect connector | Integrate the [wallet-side SDK](https://docs.walletconnect.com/wallets) and approve a session | A real dapp displays the approved address, requests a signature and disconnects |
| Discoverable before install | Submit a WalletGuide profile and pass review | Check the published Wallet ID, device links, network filters and search in a compatible dapp |

Apps control their wallet picker and network filters. A listing does not guarantee every modal shows a named row, a particular rank, RainbowKit Popular placement or a Gold badge. A generic WalletConnect QR can work before listing. [Gold membership](https://docs.walletconnect.com/wallets/walletguide/membership) is a separate program.

## Prerequisites and decisions

- [ ] Create a **Wallet** project in the [WalletConnect Dashboard](https://dashboard.walletconnect.com/). Use its project ID for SDK initialization and restrict allowed origins as supported. The public Wallet ID used by directories is different. Keep dashboard credentials out of the client.
- [ ] Confirm the official website, brand, logo URL and real distribution URLs. Reuse `wallet-ui/connect/identity.ts` for the name and reverse DNS `xyz.snapwallet`. Confirm domain control and ownership of release accounts.
- [ ] Confirm with WalletGuide that a chain-97-only web wallet or extension is eligible and that its QA environment offers that network. This is an open question. Never select BNB mainnet (56) to pass a filter. A mainnet-only dapp cannot use this version.
- [x] Privacy policy for the relay: it runs only after opt-in, in the unlocked foreground, without durable session keys, and only in Fast, where an account's requests go direct. In Balanced and Maximum it fails closed with that explanation (see Privacy above). SNAP! never changes the network mode by itself.

## Repository design

| Area | Current state | Proposed change |
| --- | --- | --- |
| Root `package.json` and lockfile | No wallet-side SDK dependency | Pin compatible versions of `@reown/walletkit`, `@walletconnect/core` and `@walletconnect/utils`. Check bundle size on all three builds |
| `wallet-ui/Wallet.tsx` | Mounts the extension request UI and shared confirmation sheet when unlocked | Mount one session controller and request dialog with cleanup on lock, wallet reset and account change |
| `wallet-ui/Desktop.tsx` | Shared Profile includes an extension-only connected-sites card | Add a separate WalletConnect card for pairing, pending requests, session details and revocation |
| New `wallet-ui/walletconnect/` | No remote pairing runtime | Separate SDK adapter, policy checks, session controller and screens. Inject a fake adapter for offline tests |
| `wallet-ui/snap.ts` and `wallet-ui/ConfirmSheet.tsx` | Existing privacy and confirmation boundaries | Preserve routing restrictions and present the requesting peer, actual account and payload at approval |
| `utils/src/api.ts`, `utils/src/live/dapp.ts`, `utils/src/mock-dapp.ts` | Existing account signer (with sponsored sends) and browser origin records | Reuse the signer without writing remote permissions into browser origin records. Add a separate encrypted session store only in the persistence phase |
| `apps/web`, `apps/mobile`, `apps/ext` | Web app, PWA and Chrome extension | Configure the public SDK project ID per build. Test web and PWA first, then extension side-panel lifetime and permissions. Keep injection available independently |
| `e2e/` and `utils/test/` | Existing RainbowKit tests exercise injection | Add a WalletConnect-only dapp fixture and policy tests. Disable injected discovery in this fixture so extension detection cannot produce a false pass |

```text
Dapp with a WalletConnect connector
   ↕ WalletConnect relay
WalletKit client in the unlocked wallet
   → proposal, permissions, Verify and session policy
   → user review → a new account for the app, or one the user picks
   → validated request → existing SNAP! approval and signer
   → JSON-RPC result or error on the same topic and ID

Browser extension injection → existing origin-checked bridge (independent)
```

### 1. Foreground MVP

- [ ] Add [WalletKit, Core and utils](https://docs.walletconnect.com/wallets/web/installation) to the shared UI dependency tree. Lazy-load only after a deliberate action. One active runtime per unlocked instance. Use the [build guide](https://walletconnect.com/blog/how-to-build-a-wallet-with-walletconnect-complete-guide) for the session flow and [current Web SDK reference](https://docs.walletconnect.com/wallets/web/usage) for API details.
- [ ] Add `wallet-ui/walletconnect/` for SDK lifecycle, policy and UI. Mount in the unlocked wallet with a Profile entry. Keep listening while navigating. First support manual paste of a v2 pairing URI copied from a dapp. Validate before pairing and clear immediately. Never log the URI, session key or full topic. Provide connected apps, account, network, expiry and disconnect controls.
- [ ] Handle proposal, rejection, approval, request, expiration, deletion, relay failure, wallet lock and account changes. Correlate by topic and request ID. Guard against duplicate actions, stale approval, unbounded queues and cross-session replies. On lock, release listeners and local authority, disconnect peers where possible and prevent unattended reconnect.
- [ ] Use [Verify](https://docs.walletconnect.com/wallets/web/verify) on proposals and requests. Show the origin, actual verification state, requested methods and chain. Block scam flags and domain mismatches. Mark unknown peers clearly and require explicit review. Do not load arbitrary peer assets or follow peer redirects automatically.
- [x] For the MVP, a new account per approved session through `snap.subWallets.create` by default, or one of the user's own accounts picked in the review (its index and address as listed, checked against the signer). Keep its index and address bound to that session. Remote metadata is not a browser-authenticated origin. Never give it an existing injected site's permissions through `dapps.connect(metadata.url)`. Disconnect removes authority, leaving funds in the account. Accounts are funded through the relay on the Accounts page.
- [ ] Support only `eip155:97` and account `eip155:97:<address>`. Reject unsatisfied required namespaces and limit optional permissions to supported methods and events. Start with `personal_sign`, `eth_signTypedData_v4` and `eth_sendTransaction`. Check the session, method, address, request chain, transaction chain and typed-data domain before signing. Reject unsupported methods. Never silently switch networks.
- [ ] Reuse `snap.dapps.signer(index)`, the confirmation gate, limits and wallet routing. A transaction goes through the same signer as the extension's website transactions: an account with too little BNB sends it as a sponsored call (`sendCalls`, EIP-7702, fee from its USDC or the gas account), and the app gets that transaction's hash. No raw keys in WalletKit, page scripts or the backend. No automatic signatures. Keep `apps/ext/entrypoints/background.ts` and `wallet-ui/connect/bridge.ts` independent. No contract deployments are needed.

### 2. Production readiness

- [ ] Audit actual SDK network traffic including relay WebSockets, Verify, telemetry and metadata. `wallet-ui/snap.ts` limits HTTP in Balanced and Maximum but allows `wss:` (Nym's gateway), so only `relayAllowed` keeps the relay off there. A working socket does not prove anonymity. Direct connections may reveal IP and timing. Never widen the global policy silently. Document the routing before rollout.
- [ ] Add QR scanning with explicit camera permission and paste fallback. `wallet-ui/Qr.tsx` renders QR images. Decoding is separate. For a public web wallet, implement the SDK's `/wc` pairing and request handoff, scrub sensitive parameters from logs and browser history, and test deep links on target browsers. A PWA does not confer native App Store or Google Play availability.
- [ ] Design encrypted session storage scoped by wallet and environment before enabling persistence. Restore only authorized unexpired sessions after unlock, reconcile pending requests, coordinate multiple tabs and clear on reset. Do not assume the SDK's default storage inherits SNAP!'s wallet encryption.
- [ ] Test app backgrounding and disconnected relays. Decide on background delivery separately. Keep signing in the unlocked wallet. Test multiple concurrent requests, interrupted approvals, expiry, retry and a remote disconnect during review.

## Verification and submission

**Test boundaries.** Keep automated adapter tests offline with synthetic proposals and no relay. For a real relay test, use a disposable wallet and explicit network consent. At this baseline demo mode can sign real messages, while transaction hashes are simulated and website RPC reads are unavailable. Never pair a personal wallet for QA. Do not share a pairing URI in support tickets, recordings or test logs.

1. Run deterministic tests for parsing, unsupported requirements, verification states, chain/account mismatches, request replay and session cleanup. Check web, PWA and extension builds and existing RainbowKit tests. Use an isolated disposable wallet for integration testing.
2. Pair from a test dapp configured for chain 97 and [AppKit Lab](https://appkit-lab.reown.com/) where available. Test decline, retry, approval, correct account, valid message and typed-data signatures, transaction preview and rejection, and disconnect from either side. Test two peers with the same claimed URL. Confirm that permissions and addresses stay separate.
3. Test real reads and an explicitly authorized testnet send with disposable test funds before claiming live transaction support. Verify private routing independently. A demo hash is insufficient. Follow the [official QA checklist](https://docs.walletconnect.com/wallets/walletguide/submit-wallet) for Verify warnings, device handoff, switching where applicable and EVM requests.
4. In Dashboard open the wallet project, then WalletGuide and Start listing. Enter name, official website, short description, logo, working device links, reverse DNS for the extension and supported chains. Mark custom networks unsupported today. List only tested surfaces. Mobile requires a universal link plus at least one supported app-store link. Supply review instructions and submit after release approval.
5. The submission guide estimates 7–10 business days for initial review and about 24 hours for publication after approval. Confirm the Wallet ID in WalletGuide and the [Explorer API](https://docs.walletconnect.com/wallets/walletguide/explorer-api). Supply that ID to partners who want to feature SNAP!. Recheck real dapp modal behavior and search.

**Release gate:** code completion, a successful real pairing and a published listing are distinct milestones. Record evidence separately. No public listing or membership is assumed.

## What to prepare for the screenshot-style profile

| Field | Proposed submission |
| --- | --- |
| Name and icon | SNAP! Wallet and the official squid asset from `apps/shared/public/snap-logo.png` |
| Description | SNAP! Wallet gives each WalletConnect session a separate account on BNB Smart Chain Testnet. Review requests and approve signatures from your wallet. |
| Networks | BNB Smart Chain Testnet only, subject to directory support |
| Device and download buttons | Verified web entry point and published extension link when ready. Add native store buttons only after native distribution exists |
| Wallet ID | Record the directory-assigned identifier after approval. Never substitute the SDK project ID |
| Gold Member | Show only the status granted by WalletConnect |

**Open decisions for the team** — Who owns the dashboard project and release URLs? Will the first public release be web-only or include the extension? Should the relay go through Nym (a Nym WebSocket in WalletKit's transport) so WalletConnect works in Balanced, the default? If testnet-only listings are unavailable, keep the pilot private and evaluate mainnet support as a separate project.
