# SNAP!: hackathon submission

BNB Privacy Hackathon. Submissions close **15 January 2027, 23:59 UTC**. SNAP! enters two tracks:

| Track | What we submit |
|---|---|
| Zama: confidential onchain finance (main) | Live demo on BNB testnet, code, docs, a 3-minute video and an X thread. Write-up: part A below |
| Nym: network privacy for wallets | "Nym where it protects you": the Balanced network mode, where everything that names one of your accounts goes through the mixnet. Write-up: part A2 below; routing report: [ROUTING-REPORT.md](ROUTING-REPORT.md) |

- Live demo: [https://snapwallet.xyz](https://snapwallet.xyz) (BNB Smart Chain testnet, chain 97); the same wallet as a mobile app (installable PWA) at [https://m.snapwallet.xyz](https://m.snapwallet.xyz)
- Backend: [https://api.snapwallet.xyz](https://api.snapwallet.xyz)
- Code and setup: [README.md](../README.md); design: [ARCHITECTURE.md](ARCHITECTURE.md) and [SPEC.md](SPEC.md)
- Contracts: 96 tests, deployed on BNB testnet; addresses in the README and `utils/src/generated/deployment-97.json`

---

## A. Zama track write-up

### What SNAP! is

A wallet for BNB Chain where your balances, payments, swaps and positions are encrypted with Zama's FHE, and every network request that names one of your accounts goes through the Nym mixnet. It runs live on BNB testnet with real keys, and anyone can try it in a minute: create a wallet, tap Buy, then Get test tokens, and send, swap or trade privately.

### What is encrypted, and where

All contracts use `@fhevm/solidity` 0.14.9 with the BNB coprocessor configuration, and OpenZeppelin Confidential Contracts 0.5.3.

| Where | Encrypted on-chain | Made public, and why |
|---|---|---|
| **Confidential tokens** (ERC-7984): Zama's official cUSDC, and our wrappers cWBNB, cNVDA, cTSLA | Every balance and transfer amount | Amounts crossing the boundary: shielding (wrap) and unshielding (unwrap) |
| **Private swaps** (`PancakeSwapBatcher`, one per pair and direction) | Each user's deposit and their share of the output | Only the batch total plus random noise from a reserve nobody can decrypt, so the batch can trade on PancakeSwap. Example on testnet: a 10 USDC swap, public total 10.58 |
| **SNAP! perps** (`SnapPerps`) | Size, side, margin, limit price, stop-loss and take-profit (stored as a lower and an upper trigger, so the side stays hidden), profit and loss | A one-bit answer per check: "fill now" or "close now". Payouts and refunds go back as confidential transfers |
| **SNAP! markets** (`SnapMarkets`) | Each stake: one encrypted amount per outcome (the real amount on the chosen side, zero on the others), so side and size are hidden | Only the per-outcome totals, after the market resolves, to settle it |
| **Secret rules** (`SnapRules`) | Price triggers for positions on public protocols | One bit: fire or don't fire |
| **Relay** (`SnapRelay`) | Each deposit's amount and its lock (voucher secret XOR a hash of the recipient); which deposit a withdrawal matches | That a deposit happened. A payout to a sub-wallet becomes public when unwrapped, because a public protocol needs real tokens |
| **Payment requests** (`PaymentRequests`) | The expected amount and the "paid in full" result | That a payment attempt happened |

Design patterns used throughout:
- **No reverts on encrypted conditions.** A rule broken in secret (not enough balance, a wrong voucher secret) turns the amount into zero instead of reverting, so a failure leaks nothing.
- **One-bit checks.** The contract computes an encrypted yes/no, only that bit is publicly decrypted, and the KMS-signed answer is verified on-chain. Only the latest check of a position counts, and answers expire after 3 minutes.
- **Compute stays within Zama's limits** (20M HCU, 5M depth per transaction): a relay withdrawal over a bucket of 8 costs 3.6M HCU; the largest allowed bucket, 40, costs 16.5M; the most expensive perps path is 2.8M.

### What runs in the browser

- Keys: one BIP-39 phrase, encrypted with the passcode (scrypt, then AES-GCM), never leaving the device. Sub-wallets and one-time receive addresses are derived from it.
- Encryption and decryption with Zama's SDK, multi-threaded (the pages are cross-origin isolated; Safari runs it single-threaded). One signed permit per session covers decryption of the user's tokens and positions.
- Portfolio maths (profit and loss, health, liquidation price) is computed in the browser from data only the user can decrypt.
- Clear signing: before every signature the app shows a sheet in plain words (what it does, what is public and what stays private, the signer, the fee, how many signatures, and the decoded contract call under Details), one sheet per action. Live-tested on testnet through Nym: exactly one sheet per action for a request, a payment, a private receive move, an unshield, and a shield with two signatures.
- Accountant read access with Zama's decryption delegation: the user gives an address the right to decrypt their tokens until an end date, and can revoke it; the accountant reads the balances and transfers in their own wallet.
- Liquidation protection: for each SNAP! perps position on the main account, the app sets an encrypted stop-loss at the price where health would fall to the user's chosen level (1.1, 1.2, 1.5 or 2.0). The keeper closes it there through the one-bit check, without ever learning the level or the price. SnapPerps has no add-margin or partial close, so "Top up margin" is shown as not supported. The app places the stops while the wallet is unlocked; once placed, the keeper enforces them without the app.

### What the backend does

Posts oracle prices, runs the one-bit checks, dispatches swap batches and claims shares, submits relay withdrawals and EIP-7702 sponsored sweeps for private receive, finalizes unwraps, settles markets, indexes activity, runs the test-token faucet (which wraps tokens straight into a user's encrypted balance), and keeps the testnet PancakeSwap pools at the oracle price so batches trade instead of cancelling. It never holds user keys. Abuse limits on the faucet, sweeps and withdrawals, request timeouts, and a tBNB reserve kept for price posts mean nobody can make it spend its gas until the oracle stops; the pool keeper never accepts less than the oracle price minus 0.5% and sells at most 0.2 tBNB a day by default.

### Privacy model: who sees what

| Party | Sees | Doesn't see |
|---|---|---|
| **Anyone on-chain** | Addresses and times; that a transfer, deposit or batch happened; shield and unshield amounts; batch totals plus noise; one-bit fill and close answers; market totals after resolution; sub-wallet positions on public protocols | Balances; send, swap and stake amounts; perps size, side, entry, triggers and liquidation price; which deposit a relay withdrawal came from; which sub-wallets and receive addresses belong to whom |
| **The user** | Everything of theirs, decrypted in the browser | Other users' data |
| **The recipient of a transfer** | What they received | The sender's balance |
| **Anyone with a payment link** | The amount, token and note in the link, and who gets it: the requester's address, or a one-time address for a private request | The requester's balance; for a private request, the requester's main address |
| **SNAP! backend (keeper)** | Which sub-wallets withdraw from the relay and which receive addresses it sweeps; which address's activity is asked for; one-bit answers; batch totals; in Balanced, the user's IP with the main account's gas-station and faucet requests | Amounts, triggers, positions, the link between deposits and withdrawals, the user's IP on any request about an account (those arrive through Nym; the same operator's web server sees the IP when the app loads) |
| **Oracle poster (the keeper, on testnet)** | The prices it posts | Rules' thresholds, except by probing (see limits) |
| **An accountant given read access** | The user's private balances and transfers, decrypted in their own wallet, until the end date the user chose (or until revoked) | Anything after the access ends; the keys |
| **Zama's relayer and KMS** | Decryption and proof requests. In Balanced the main account's arrive direct, with the user's IP; an account's arrive through the mixnet | Plaintexts the ACL doesn't allow; the IP behind sub-wallet and one-time address proofs and decryptions (Fast aside) |
| **Zama's DAO-chosen observers** | Balances and transfers of Zama's official cUSDC (including margin and stakes moved in cUSDC), as a compliance feature | Our own wrapped assets (cWBNB, cNVDA, cTSLA), which have no observer |
| **RPC nodes and APIs** | In Balanced: public reads and the main account's reads direct, with the user's IP (the user's own RPC, if set, carries only these); every account's requests through a Nym exit. App servers (Aster, Predict.fun, Flap, Venus): their market data direct, with the user's IP (it names no account); everything naming an account, its login or signatures through Nym | The user's IP with any account; two of a wallet's addresses in one request (reads naming a sub-wallet, a one-time address or a website's request go one by one) |
| **A website connected to the extension** | The address of the account it is connected to and what that address does on-chain; the user's IP (the site loads in the browser as usual); that the extension is installed (any website can tell) | The main account, other sub-wallets, balances; the wallet's requests for that account, which go through the mixnet |

### Known limits

From [ARCHITECTURE.md](ARCHITECTURE.md) sections 4.3, 5, 6.2, 6.3 and 9, and the README.

- **Addresses are public.** A normal send hides the amount, not who paid whom. Private receive (a one-time address swept into the relay) hides the recipient.
- **Public boundary amounts.** Shielding, unshielding, relay payouts to sub-wallets, and ordinary tokens paid to a one-time address are public. A payment link's amount and note are readable by anyone with the link.
- **Private receive is USDC only** (the only token with a relay), and the SNAP! backend takes 0.3 USDC per move for the gas it pays; a one-time address that received both public and private USDC is moved in two sweeps, 0.3 USDC each. The wallet itself sends the relay withdrawal, so a moving payment only advances while a wallet is open.
- **The relay's anonymity set is its bucket** (8 on testnet, up to 40). With few users it is small. Flooding a bucket with your own deposits (an n-1 attack) can't be prevented on-chain; the app spreads funds across buckets and waits a random time. A payout equal to a recent deposit can be matched; standard amounts and delays help.
- **The keeper and the oracle are trusted for liveness and prices.** Whoever posts prices, together with the keeper, could probe a hidden rule's threshold by posting prices; each probe needs its own price round, which slows it down but doesn't remove the trust. An independent oracle would.
- **Perps leaks.** A limit order that waits before filling reveals its side when it fills. Repeated probing orders can estimate the pool's free room and from it others' open size; mitigated by keeping limits well above expected open size.
- **Prediction market totals** per outcome become public at resolution.
- **The backend** sees which sub-wallets withdraw and which receive addresses it sweeps, and which address's activity is queried, though not whose they are.
- **Protection, alerts and spending limits run in the app.** Protection places its hidden stop-losses only while the wallet is unlocked in an open tab (the keeper then enforces them); limits are checked before signing, not on-chain, and their records are kept on the device keyed by account address. Sub-wallet positions on public protocols aren't protected automatically yet.
- **The main account goes direct in Balanced.** RPC nodes, Zama's relayer and SNAP!'s server see the user's IP with the main account (public on-chain anyway; its amounts stay encrypted). Maximum sends it through Nym too.
- **App market data goes direct in Balanced.** Predict.fun, Aster, Flap and Venus see the user's IP with the markets, books and token pages the panel reads (as any visitor of their own sites would), never with an account: logins, positions, orders and anything signed go through Nym, and so do the market reads made inside an account's action or because an account holds something. Opening a market and betting on it from an account a minute later is still a timing hint on a quiet testnet. Maximum sends market data through Nym too.
- **One Nym exit per session.** All of a wallet's account requests leave through the same exit. Reads never bundle two of its addresses, but timing and the exit's IP could still link the accounts to each other (not to the user's IP). The wallet spaces account requests and keeps them clear of main-account transactions, which makes timing harder to use, not impossible.
- **The Zama decryption permit** (one per session) is signed without a confirmation sheet; it moves nothing. Every other signature gets a sheet.
- **The extension is detectable.** Every website can tell it is installed, as with any wallet extension; a connected site sees the address of the account it is connected to and the user's IP.
- **Not live yet:** manual swap claim (the backend claims for users; hidden in live mode). Demo-mode payment requests live in memory only. Protocols beyond PancakeSwap are mainnet-only and on the roadmap.
- **Testnet only**, unaudited. Zama's confidential tokens are not on BNB mainnet yet; Zama on BNB mainnet is planned for Q1 2027. Stock tokens are test tokens.
- **Slow where Nym is used.** Each request through the mixnet costs about 1.2 s once connected, and the tunnel takes about 10 to 35 s to connect. In Balanced only an account's requests pay that; in Maximum a private send takes about 39 s and a swap about 2.5 minutes end to end. Funding an account takes about 2.5 minutes in any mode, nearly all of it the relay's privacy work. If the tunnel stalls or its exit forwards nothing, the app notices and starts a new Nym client in the page, without a reload, up to 3 attempts, then offers Try again (stall detection took 94 s in a test that cut the network; the in-page reconnect hasn't been tried against the live Nym network yet).

---

## A2. Nym track write-up: Nym where it protects you

### The idea

A wallet that sends everything through a mixnet is private and slow: through Nym, every request costs about a second, and the first balance took 31 to 40 s. Most of that protects nothing. Prices, pool reserves and the block number name nobody, and the main account is the user's public identity: it is public on-chain already, and Zama encrypts its amounts. What a network observer must not learn is which **accounts** belong to the user. SNAP!'s accounts (sub-wallets used with apps, one-time receive addresses) are funded through a private relay so that nobody can tie them to the main account on-chain; one direct request from the user's IP naming an account would undo that.

So SNAP!'s default network mode, **Balanced**, sends exactly the requests that name one of your accounts through the Nym mixnet, reads and writes alike, and lets the rest go direct. Home loads without waiting for Nym; every account stays unlinkable by IP.

### The rule

Every request has a route class, fixed where the code makes it (`utils/src/routing.ts`):

| Class | What it covers | Balanced | Maximum | Fast |
|---|---|---|---|---|
| **public** | Names none of your addresses: prices, pool reserves, block number, gas price, Zama's public keys, relay events, token metadata, and an app server's market data (Predict.fun's markets and books, Aster's prices, Flap's boards) | direct | Nym | direct |
| **main** | Names your main account: its balances, transactions, Zama decryption, gas station, faucet | direct | Nym | direct |
| **account** | Names one of your accounts: its balances, nonce, allowances, positions, sends, the sponsor, relay withdrawals, its Zama proofs and decryption, and every app server request naming an account, its login or signatures (or made because of one) | **Nym** | Nym | direct |
| your own RPC URL (it carries your API key) | | public + main only | public + main only | everything |

In every mode: no single request names two of your addresses; your own RPC never carries an account's request outside Fast; anything the code can't classify goes through Nym. A Content Security Policy per mode lets the page reach only its own origin, Nym and (Balanced) a fixed list of direct hosts, so nothing can slip around the rule by mistake. App servers that serve market data are on that list; each adapter names the route of every app request at the call site, and the wallet moves a "public" request that names one of your addresses, carries a login or an unreadable body to the account route. So one dead Nym exit no longer blanks an app: its markets load direct, and only the account's own card shows the failure, with a Retry (routing report section 2a). Maximum (everything through Nym) and Fast (no Nym: "Your RPC provider can link your accounts to you") are one tap away in Profile.

### Making it visible

- **Profile > Privacy > Network privacy**: the three modes in plain words, Balanced marked Recommended.
- **The Network panel** states the rule for the mode and counts this session's requests by class and route (Public, Main account, Accounts × Direct, Nym). An account request sent direct outside Fast would show red; the copied routing report carries the mode, the counts and each request's class. The self-test compares the IP an echo service sees through Nym with a direct attempt the page blocks.
- **"via Nym"** marks account cards, the app account picker, transfers ("Arrived · via Nym") and Activity rows for your accounts.
- **Tested in code**: `utils/test/routing-balanced.test.ts` drives the real wallet core through its account flows in each mode and fails if any request naming an account goes direct, reaches the user's own RPC, or names two of the user's addresses.

### Timing

Account requests start a random 250 to 900 ms apart, an account's reads wait 2 to 6 s after a main-account transaction, and account balances refresh on their own jittered timer, never in step with the main account's. The tunnel opens in the background after Home has loaded (or when an account needs it), so the main balance never waits for it.

---

## B. Demo video script (3 minutes)

Record on the live site in Chrome, in a wallet created on camera. The real waits are long (measured times are noted), so record each step in full and **cut the waits** in editing; put a small "waited 40 s, cut" caption where you cut. Before recording, open the site once so the tunnel is warm, then reload for the take; or cut the 18 to 35 s tunnel wait.

| Time | On screen | Voice-over |
|---|---|---|
| 0:00–0:15 | A block explorer (testnet.bscscan.com) on an ordinary wallet: balance, token transfers, every amount visible | "This is a normal crypto wallet. Anyone with the address sees the balance, every payment, every trade. That's how people get phished, copied and liquidation-hunted." |
| 0:15–0:30 | snapwallet.xyz: **Create a new wallet**, **Choose a passcode**, **Your recovery phrase** (12 words), **Check your phrase** (3 words) | "SNAP! is a private wallet for BNB Chain. Keys are made in the browser from a recovery phrase and encrypted with my passcode." |
| 0:30–0:50 | Home, **Buy**, **Get test tokens**: the four steps tick (0.01 tBNB for gas; 100 USDC, 1 NVDA and 1 TSLA, private). Cut the wait (14 to 29 s, then 20 to 29 s for the balance). Balance appears | "Test tokens go straight into my private balance. It's encrypted with Zama's fully homomorphic encryption, so only I can read it." |
| 0:50–1:10 | **Send**, **Select address**, 1 USDC, then the **Send** button. The confirmation sheet for about 2 s (what is public, what stays private), then **Confirm**. Progress steps. Cut the wait (about 39 s). Then the transaction on the explorer: addresses visible, amount shown as an encrypted handle | "A private send. The wallet says in plain words what's public before I sign. The amount is encrypted in my browser before it leaves. On the explorer you see that I sent something, never how much." |
| 1:10–1:35 | **Apps**, **Private swap**, 10 USDC to BNB, **Swap privately**. Cut the wait (43 s to join, about 110 s to receive). BNB arrives. Explorer: the batcher's PancakeSwap trade shows only the batch total | "Swaps are batched. Everyone's amounts are added up while encrypted, a bit of random noise is added, and only that total is traded on PancakeSwap. My share comes back encrypted." |
| 1:35–2:00 | **Apps**, **SNAP! perps**: Long, Margin 10 USDC, Leverage, an optional SL under "Stop-loss and take-profit", **Open long [market] · [n]x**. Cut the wait (about 4 minutes to fill). Position row with PnL and risk. Then Profile, Accounts, the gear on the main account, **Liquidation protection** on, level 1.5 | "A perp where size, side, entry, stop-loss and liquidation price are all encrypted on-chain. The keeper only ever learns one bit: close now or not. Liquidation protection is a hidden stop-loss, so nobody can hunt it." |
| 2:00–2:20 | Home, **Receive**, **Request**: USDC, an amount, a note, **Private receive** on, **Create request**: the QR code and the link. Then the **Private** tab: the one-time address the link pays | "Getting paid: a request is a QR code and a link. With private receive, the link pays a fresh one-time address, so the payer never sees my main address. The money reaches my private balance through the relay." |
| 2:20–2:45 | Profile, **Network privacy**: "Balanced · Nym for your accounts", the rule, the counts (Accounts × Direct: 0), exit IP, **Run**: both checks Passed. **Copy routing report** | "And the network: Nym where it protects you. Anything that names one of my accounts goes through the Nym mixnet, so no node or server can tie my accounts to my IP. Public data and my main account go direct, so Home loads in seconds. The page blocks every other direct connection, so code can't slip around it." |
| 2:45–3:00 | Home with the private balance and positions; the URL snapwallet.xyz | "Private balances, swaps, perps and prediction markets, live on BNB testnet. Try it at snapwallet.xyz." |

Tips: keep the explorer tabs ready before recording; hide the recovery phrase (or use a throwaway wallet and say so); show the "Testnet" badge once.

---

## C. X thread draft

Add the official Zama, Nym, BNB Chain and hackathon accounts and hashtag before posting. Attach a short screen recording to post 1 and screenshots to posts 3 to 6.

**1/**
A normal crypto wallet is a public bank statement: your balance, every payment, every trade, every liquidation price.

We built SNAP!, a private wallet for BNB Chain. Live on testnet now:
https://snapwallet.xyz

**2/**
Your balance is encrypted on-chain with Zama's fully homomorphic encryption. Contracts compute on it without decrypting it. Only you can read your numbers, in your browser.

**3/**
Private sends: the amount is encrypted before it leaves your device. The explorer shows that you sent something, never how much.

Getting paid: share a QR code or a payment link. With private receive, the payer pays a one-time address and never sees your main one.

**4/**
Private swaps: everyone's encrypted amounts are added up, random noise is added, and only that total is traded on PancakeSwap. Your share comes back encrypted.

**5/**
Private perps: size, side, entry, stop-loss and liquidation price are all encrypted. The keeper learns one bit: close now or not. Liquidation protection is a hidden stop-loss nobody can hunt.

**6/**
Network privacy: Nym where it protects you. Everything that names one of your accounts goes through the Nym mixnet, so no RPC node or server can tie your accounts to your IP. Public data and your main account go direct, so the wallet stays fast. The Network panel shows the rule and counts every request.

**7/**
Honest limits: addresses are still public, your main account's requests show your IP in the default mode (Maximum hides that too, slower), and it's testnet only. The privacy model and routing report are in the repo.

**8/**
Try it in a minute: create a wallet, tap Buy, then Get test tokens, then send, swap or trade privately.
https://snapwallet.xyz
On your phone: https://m.snapwallet.xyz
Code: [repository link]

---

## D. Submission checklist

### Before recording
- [x] Cloudflare analytics beacon turned off for snapwallet.xyz; check the page loads no `static.cloudflareinsights.com` script.
- [ ] Re-capture the routing report after that (and after batching), and update [ROUTING-REPORT.md](ROUTING-REPORT.md).
- [ ] `https://api.snapwallet.xyz/health` is up; the keeper holds well over 0.35 tBNB (the faucet stops below 0.31, the pool keeper's floor is 0.35).
- [ ] Faucet, private send, private swap and perps work end to end on the live site with a fresh wallet.
- [x] Receive works on the live site (checked 22 December 2026 through the mixnet, timings in ROUTING-REPORT.md section 5): a payment request paid through its link (opened from the address bar; pasting a link into Send was checked in demo mode), "Check payment" shows it paid; a one-time address paid and moved into the private balance; shield and unshield 1 USDC.
- [ ] `https://m.snapwallet.xyz` is up and loads its own Zama key mirror (no key download through the mixnet).
- [ ] Pools are within 1% of the oracle (pool keeper running), so swap batches trade.
- [x] Confirmation sheet checked on the live site through Nym: exactly one sheet per action (request, pay, private receive move, unshield, shield with two signatures).
- [x] Stall detection checked by cutting the network: reconnect bar after 94 s, requests then failed in 1 ms, working again 38 s after reconnecting.
- [ ] Accountant read access, approvals and the public view tried on the live site with a fresh wallet.
- [ ] Extension rebuilt (Zama key inside it) and a website connection tried with `apps/ext/test-dapp.html`.

### Zama track
- [ ] Live demo URL: https://snapwallet.xyz (and the mobile app, https://m.snapwallet.xyz)
- [ ] Public repository link, with README "Try it" section and contract addresses.
- [ ] Docs: README, ARCHITECTURE, SPEC, this write-up (part A).
- [ ] 3-minute video (part B), uploaded and linked.
- [ ] X thread (part C), posted and linked.
- [ ] Contracts verified on the testnet explorer, if the form asks for it.

### Nym track
- [ ] Routing report: [ROUTING-REPORT.md](ROUTING-REPORT.md), linked in the form.
- [ ] Network panel shown in the video (self-test passing).
- [ ] Extension zip built (`cd apps/ext && npx wxt zip`) and attached or linked, if useful.
- [x] Routing report mentions stall detection, unbatched per-address reads and the extension's key mirror (dated notes added 22 December 2026).
- [x] Routing report and this write-up describe Balanced (default), Maximum and Fast, with the routing table (23 December 2026).
- [ ] Measure Balanced on the live site (first balance, accounts after restore, app picker, PancakeSwap quote, route counts) and add it to the routing report.

### Final
- [ ] Repository check: no secrets, `.env` files or keys committed; build from a clean clone works (`npm install`, `npm run build`, `npm test`).
- [ ] Everything not live is labelled as such in the README.
- [ ] Submitted before 15 January 2027, 23:59 UTC.
