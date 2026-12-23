# SNAP!: product spec

**One wallet for everything you do on BNB Chain, and nobody can see what you own, what you hold, or where you get liquidated.**

Status: draft for review, 21 December 2026; status updated 22 December 2026. How it is built: [ARCHITECTURE.md](ARCHITECTURE.md). Most of this spec is built and live on BNB testnet at [snapwallet.xyz](https://snapwallet.xyz); [section 10](#10-status) lists what is built and what is not.

## 1. The problem

A normal wallet is a public bank statement. Anyone who knows your address, from a payment, a QR code, a screenshot or an exchange withdrawal, can see:

- your balance and net worth, live;
- every payment you send and receive;
- every trade, with its size and timing;
- every open position: its size, direction, collateral and liquidation price.

That has real costs. Wealthy wallets get phished and targeted. Profitable traders get copied. Large positions get front-run and pushed into liquidation on purpose. Funds and companies stay off public chains because their competitors could read their books.

## 2. The user

Linh, 29, Ho Chi Minh City. She keeps savings in stablecoins, buys tokenized stocks, trades perps now and then, bets on prediction markets and lends for yield, all on BNB Chain. Today she does it from one public address, so anyone who learns it sees everything she owns and every position she holds.

With SNAP! she uses the same protocols from one app, her balances and positions are hidden, and she still sees all of it in one portfolio.

## 3. How SNAP! hides things

| Mode | Used for | What is hidden |
|---|---|---|
| **Private balance** | Holding, sending and receiving money | Balances and amounts, encrypted with Zama's fully homomorphic encryption (FHE) |
| **Native private modules** | Swaps, perps, prediction markets, tokenized stocks | The position itself: size, direction, entry, liquidation price |
| **Shielded sub-wallets** | Any public protocol (Aster, Venus, Predict Fun, Four.meme…), and private receive | Who owns the position: it sits in a fresh address funded through a shared relay, with no on-chain link to Linh |
| **Nym routing** | Every network request | Linh's IP address, from RPC nodes, Zama's relayer and price APIs |

## 4. Features

### 4.1 Wallet basics
- **Create a wallet** in the app. Keys are generated in the browser from a recovery phrase and protected by a passcode.
- **Private balance** in dollars (Zama's official confidential USDC), BNB and other assets. Only Linh can read it.
- **Shield and unshield:** turn public tokens into private ones and back. The amount crossing that boundary is public.
- **Send** to any address or contact. The amount is encrypted.
- **Receive** with an address, a QR code, or a **payment request** ("$45 for dinner"). Only the payee can see whether it was paid in full. The amount is encrypted on-chain; the payer sees Linh's address. A request is shared as a link (a web address) or its QR code; the link carries the amount and note in the URL fragment, which the browser never sends to the server, so anyone with the link can read them. Opening the link, or pasting it into Send, opens a page to pay it.
- **Private receive:** a fresh one-time address (a sub-wallet) for each payer or payment request, so the payer never learns Linh's main address and the payment can't be linked to her (section 4.5).
- **Activity history,** readable only by Linh.
- **Public view:** the wallet as everyone else sees it, with every amount blacked out.
- **Accountant view:** read access for an accountant until a set date.
- **Connect to websites** through a sub-wallet, so the main account is never exposed to a dApp.

### 4.2 Security
- Passcode lock; keys encrypted with the passcode.
- One recovery phrase restores the wallet and every sub-wallet.
- Every transaction and signature is shown in plain words before it is confirmed.
- Address book.
- A list of approvals each sub-wallet has given, with one-tap revoke.
- Each protocol can only reach what was moved into its sub-wallet.

### 4.3 Native private modules
- **Swaps:** swap between private assets. Swaps are batched: everyone's encrypted amounts are added up, encrypted, and only the batch total (plus random noise) is decrypted and traded on PancakeSwap. Each user gets their share back, encrypted.
- **Perpetuals:** long or short crypto and tokenized stocks with leverage, against a shared pool at the oracle price. Size, direction, margin, limit price, stop-loss and take-profit are encrypted; liquidation reveals only "close now".
- **Prediction markets:** stakes and sides stay encrypted until the market resolves.
- **Tokenized stocks:** confidential versions of stock tokens, bought and sold through private swaps.

### 4.4 Shielded sub-wallets (accounts)
1. **Create.** On the Accounts page Linh creates a named account, for example "Trading". The app derives a fresh address from the recovery phrase. It has no history and no on-chain link to Linh.
2. **Fund.** On the same page she adds several tokens at once (rows of token and amount, one confirmation sheet). Only what she means to use leaves her private balance. Each token goes through its own shared relay: in encrypted, out later in a batch as the public token (BNB as BNB), so the payout can't be matched to her deposit.
3. **Use.** Every in-app platform has an account picker at the top, like MetaMask's, remembered per app; she picks "Trading". The app signs with the account's key; Linh just confirms in SNAP!. Her main key never touches the protocol. Using one account in several apps links that activity together, and the app says so. If the account lacks a token, the app offers "Add funds", which opens the Accounts page prefilled.
4. **Watch.** Her portfolio reads every sub-wallet's balances and positions from each protocol.
5. **Return.** When she is done, "Move to private balance" on the Accounts page sends the funds back through the relay into her private balance, encrypted again.

Gas for an account travels through the relay with its funds (or comes from the gas station), so no BNB is sent from her main account.

### 4.5 Private receive
A private transfer hides the amount, but everyone still sees who paid whom. Private receive hides the recipient too:
1. **One-time address.** Linh creates a new one-time address (with an optional label) on the Receive page, or creates a payment request with "Private receive" on. The app derives a fresh sub-wallet and shows its address or QR code, one per payer or per payment, never reused.
2. **The payer pays it.** They see an address with no history, never her main address.
3. **Into her private balance.** When she taps "Move to private balance", the one-time address deposits the money into the relay, encrypted and locked to her main account. Her main account withdraws it after a random delay, once the bucket has filled. On-chain, her main account is seen withdrawing an amount-hidden payout from the same bucket, alongside other people's deposits, but not which deposit was hers. If the bucket holds fewer people than the minimum crowd, she can choose "Move anyway", with a warning.
4. **Status** of each one-time address (waiting, paid, moving, arrived) and what it received, until the money arrives.

Gas: the one-time address has no BNB, and funding it from the main account would link them. SNAP!'s backend submits the relay deposit for it (EIP-7702, tested on BNB testnet) and takes a fee of 0.3 USDC per move from the received amount. Only USDC can be moved for now, because it is the only asset with a relay; an address that received both public and private USDC is moved in two sweeps, 0.3 USDC each. The wallet itself sends the relay withdrawal, so a moving payment only advances while a wallet is open.

If the payer sends confidential tokens, the amount stays hidden as well. With ordinary tokens, the amount paid to the one-time address is public, but not that it was paid to Linh.

### 4.6 One portfolio
- Every asset and position, from the private balance, the native modules and all sub-wallets, in one view.
- Profit and loss, margin, health factor and liquidation price per position, computed in the browser.
- Positions closest to liquidation first; exposure per asset.
- Alerts when a position nears liquidation or a rule fires.

### 4.7 Position management and secret rules
- Open, add to, reduce and close positions from the wallet.
- **Secret stop-loss, take-profit and liquidation protection.** The trigger is encrypted; the keeper learns only "fire" or "don't fire". On native modules this is built in. On public protocols it needs the sub-wallet to grant the keeper a permission limited to closing that one position (section 5 of the architecture).

### 4.8 Network privacy
- Nym where it protects you. The default network mode, **Balanced**, sends every request that names one of the user's accounts (reads and writes, the sponsor, relay withdrawals, an account's Zama proofs and decryption, every app server) through the Nym mixnet; prices, public chain data and the main account go direct. **Maximum** sends everything through Nym; **Fast** sends nothing through it ("Your RPC provider can link your accounts to you"). The rule is `utils/src/routing.ts`.
- In every mode: no request names two of the user's addresses, the user's own RPC never carries an account's request outside Fast, and a per-mode Content Security Policy blocks direct connections to anything not allowed.
- A Network panel shows the mode and its rule, this session's request counts by class and route, the IP seen with and without the mixnet, connection state and latency. Account requests are marked "via Nym".
- Encrypting a transaction through the mixnet takes about 35 seconds (measured), against about 4 seconds direct, because the encryption proof is a large upload. In Balanced the main account's proofs go direct; an account's go through the mixnet, with progress shown.

### 4.9 Apps
- **Web** app for desktop.
- **Mobile** app, installable as a progressive web app.
- **Browser extension** that stands in for a wallet on any website and connects each site through an account (a new one for the site by default, or one the user picks).

## 5. Protocols

| Protocol | Category | How SNAP! uses it | Network today |
|---|---|---|---|
| PancakeSwap V2 | DEX | Liquidity for private swaps; sub-wallets can also trade directly | Testnet and mainnet |
| SNAP! perps | Perpetuals | Native module | Testnet |
| Aster | Perpetuals | Sub-wallets | Mainnet only |
| SNAP! markets | Prediction markets | Native module | Testnet |
| Predict Fun | Prediction markets | Sub-wallets | Mainnet only |
| SOFA | Options | Sub-wallets | Mainnet only (to verify) |
| bStocks, xStocks, Ondo | Tokenized stocks | Confidential wrappers and private swaps; sub-wallets | Mainnet; test tokens on testnet |
| USYC, BUIDL | Tokenized treasuries | Sub-wallets | Mainnet only |
| Venus, Lista DAO | Lending and yield | Sub-wallets | Mainnet (Venus testnet to verify) |
| Four.meme | Meme launches | Sub-wallets | Mainnet only |

Zama's protocol on BNB Chain is testnet-only until its mainnet launch, planned for Q1 2027. The hackathon demo therefore runs on testnet with PancakeSwap, the native modules and test stock tokens. Mainnet-only protocols are reached through sub-wallets once SNAP! runs on mainnet.

## 6. What is private and what is public

| Data | Public | Linh | Notes |
|---|---|---|---|
| Main account address | Yes | Yes | |
| Balances in the private balance | No | Yes | |
| Send and payment amounts | No | Yes; the recipient sees what they received | A payment link's amount and note are readable by anyone who has the link |
| Who pays whom | Yes | Yes | Only amounts are hidden, unless paid to a private receive address |
| That a one-time receive address is Linh's | No | Yes | Derived from her recovery phrase; money reaches her through the relay |
| Native module positions | No | Yes | Except what a module must reveal, such as "close now" |
| Swap amounts per user | No | Yes | Batch totals plus noise are public |
| Sub-wallet addresses and their positions | Yes | Yes | Not linkable to Linh |
| Which sub-wallets are Linh's | No | Yes | Derived from her recovery phrase |
| Rules and their triggers | No | Yes | That a rule fired, and at what price, is public |
| Amounts shielded and unshielded | Yes | Yes | |
| Relay deposits (that one happened) | Yes | Yes | Amount encrypted |
| Relay payouts to sub-wallets | Yes | Yes | Which deposit they came from is hidden |
| IP address | Hidden from RPCs and APIs by Nym | | The app's own server and Nym's entry gateway see it |

Known limits, stated plainly:
- **Payout amounts can be matched.** A sub-wallet receives a public amount. If it equals a recent deposit, the two can be guessed together. The app nudges users toward standard amounts and lets payouts wait.
- **The crowd matters.** The relay hides which deposit a withdrawal came from among the deposits in its bucket (up to 40). With few users, that crowd is small, and someone who fills most of a bucket with their own deposits shrinks it further. The app spreads funds across buckets and waits a random time, but can't rule this out.
- **Sub-wallet positions are public.** Only the link to Linh is hidden.
- **Zama's official confidential USDC** lets observers chosen by Zama's DAO decrypt balances and transfers, as a compliance feature.
- **Our backend** submits relay withdrawals and private receive deposits, so it sees which sub-wallets withdraw and which one-time addresses deposit, though not how they connect to each other or to Linh.

## 7. Demo (3 minutes)

1. A block explorer on an ordinary wallet: balance, trades and an open perp with its liquidation price, all visible.
2. Linh's SNAP! account on the same explorer: addresses and times, amounts blacked out.
3. She swaps privately into a tokenized stock. The explorer shows only a batch total.
4. She opens a perp in the native module with a hidden stop-loss.
5. She opens a position on a public protocol through a sub-wallet funded via the relay. The explorer shows the position, and no path back to her.
6. Her portfolio shows everything together: balances, both positions, profit and loss, liquidation prices.
7. Network panel: her requests go through the Nym mixnet.

## 8. Hackathon tracks

| Track | What we enter |
|---|---|
| Zama: Confidential Onchain Finance (main) | The private balance, native modules, the relay and the portfolio |
| Nym: Network Privacy for Wallets | The mixnet routing and its routing report |

To confirm with the organisers: whether one project can win in both.

## 9. Out of scope for the hackathon
- Mainnet-only protocols (shown as the roadmap).
- Gas sponsorship on mainnet (on testnet, sub-wallet transactions are sponsored EIP-7702 batches, paid back in the sub-wallet's USDC or WBNB or by the gas account).
- Real stocks and treasuries: test tokens, clearly labelled.
- Native options module.

## 10. Status

As of 22 December 2026. The README's status table and [ARCHITECTURE.md](ARCHITECTURE.md) sections 7 to 9 give the details.

| Part | State |
|---|---|
| Contracts: relay, private swaps through PancakeSwap (batcher with noise), payment requests, perps, prediction markets, rules, sub-wallet account (EIP-7702) | Built, 96 tests, independently reviewed with fixes, live on BNB testnet |
| Wallet core (`utils`) | Live on testnet: keys, balances, shield, unshield, send, payment requests, private receive, swaps, sub-wallets and relay, activity, perps, prediction markets, sub-wallet rules, portfolio, accountant read access, sub-wallet approvals and revoke, the public view, and signing for websites through a site's sub-wallet. A confirmation hook before every signature. Demo mode (sample data, no network requests) covers everything |
| Backend | Live at `https://api.snapwallet.xyz`: prices, swap batches, relay withdrawals and cover deposits, unwraps, activity index, perps keeper, rule checks, prediction market settlement, sponsored private-receive sweeps, the test-token faucet and the pool keeper |
| Wallet basics (section 4.1) | Onboarding and keys, Home, Send, Activity, Portfolio. Receive: the address with a QR code; private receive with one-time addresses; payment requests shared as a link or QR code, with a Pay page for links opened in the browser or pasted into Send. Shield and unshield, with a Home prompt when public tokens sit at the main address. The public view of each account, and the accountant view: read access until a set date, revocable |
| Security (section 4.2) | Passcode lock with auto-lock (locking locks every tab; a new tab asks for the passcode), one recovery phrase, spending limits per account (checked in the app, not on-chain), separate sub-wallets. A confirmation sheet in plain words before every signature, one per action (the session's decryption permit, which moves nothing, is signed without one). Address book, kept on the device. Each sub-wallet's approvals, with revoke |
| Native modules, sub-wallets, portfolio, rules (sections 4.3 to 4.7) | Private swaps, SNAP! perps with hidden stop-loss and take-profit, SNAP! markets, private stocks (test tokens), sub-wallets funded and returned through the relay with rules, the portfolio with alerts, and liquidation protection on SNAP! perps |
| Nym routing (section 4.8) | Live in the web app, the mobile app and the extension: no clearnet fallback, a Content Security Policy that blocks direct connections, Network panel, self-test, the Balanced (default), Maximum and Fast network modes and routing report ([ROUTING-REPORT.md](ROUTING-REPORT.md)). A tunnel that stops answering is noticed, and a bar on every screen reconnects by itself when it is safe |
| Apps (section 4.9) | Web app live at [snapwallet.xyz](https://snapwallet.xyz). Mobile app (installable PWA, with an offline page) live at [m.snapwallet.xyz](https://m.snapwallet.xyz). Both serve Zama's public key from their own origin (mirrored at build time). Chrome extension side panel, built from the repository, with Zama's key inside it; it connects each website through an account (a new one for the site, or one the user picks) |
| Not live (hidden in live mode) | Manual swap claim (the backend claims for users) |
| Protocols (section 5) | PancakeSwap on testnet; the others are mainnet-only |

Known limits of what is built:
- Private receive takes USDC only, the only asset with a relay so far, and keeps 0.3 USDC per move (two moves if both public and private USDC arrived at one address).
- A payment moving through the relay advances only while a wallet is open, because the wallet sends the withdrawal itself.
- In demo mode, payment requests live in memory only.
- All of a wallet's requests leave through one Nym exit, so their timing could still link its addresses.
- Spending-limit records on the device are keyed by account address.
- Every website can detect that the extension is installed.
- Zama's confidential tokens are not on BNB mainnet yet.
