# SNAP!: product spec

**One wallet for everything you do on BNB Chain, and nobody can see what you own, what you hold, or where you get liquidated.**

Status: draft for review, 21 December 2026. How it is built: [ARCHITECTURE.md](ARCHITECTURE.md). Nothing in this spec is built in this repository yet; [section 10](#10-status) lists what has been prototyped.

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
- **Receive** with an address, a QR code, or a **payment request** ("$45 for dinner"). Only the payee can see whether it was paid in full. The amount is encrypted; the payer sees Linh's address.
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

### 4.4 Shielded sub-wallets
1. **Create.** The app derives a fresh address from the recovery phrase, for example "sub-wallet #3 for Aster". It has no history and no on-chain link to Linh.
2. **Fund.** Only what the position needs leaves her private balance. It goes through the shared relay: in encrypted, out later in a batch, so the payout can't be matched to her deposit.
3. **Use.** The app signs with the sub-wallet's key; Linh just confirms in SNAP!. Her main key never touches the protocol.
4. **Watch.** Her portfolio reads every sub-wallet's balances and positions from each protocol.
5. **Return.** When she is done, the funds go back through the relay into her private balance, encrypted again.

Gas for a sub-wallet travels through the relay with its funds, so no BNB is sent from her main account.

### 4.5 Private receive
A private transfer hides the amount, but everyone still sees who paid whom. Private receive hides the recipient too:
1. **One-time address.** Linh taps "Private receive" or creates a payment request. The app derives a fresh sub-wallet and shows its address or QR code, one per payer or per payment, never reused.
2. **The payer pays it.** They see an address with no history, never her main address.
3. **Into her private balance.** The sub-wallet deposits the money into the relay, encrypted. Her main account withdraws it after a random delay. Nothing on-chain links the two.
4. **Incoming in the portfolio** until it arrives.

Gas: the one-time address has no BNB, and funding it from the main account would link them. SNAP!'s backend submits the relay deposit for it and takes a small fee from the received amount (needs EIP-7702; to be tested on BNB testnet). A payment received in BNB can pay its own gas.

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
- Every request from the app goes through the Nym mixnet, with direct connections blocked.
- A Network panel shows the IP seen with and without the mixnet, connection state and latency.
- Encrypting a transaction through the mixnet takes about 35 seconds (measured), against about 4 seconds direct, because the encryption proof is a large upload. The app shows progress. A "fast mode" setting sends only that upload directly, as a choice the user makes, listed in the routing report.

### 4.9 Apps
- **Web** app for desktop.
- **Mobile** app, installable as a progressive web app.
- **Browser extension** that stands in for a wallet on any website and connects each site through its own sub-wallet.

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
| Send and payment amounts | No | Yes; the recipient sees what they received | |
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
- Gas sponsorship (sub-wallet gas goes through the relay instead).
- Real stocks and treasuries: test tokens, clearly labelled.
- Native options module.

## 10. Status

| Part | State |
|---|---|
| Private swaps through PancakeSwap (batcher with noise) | Prototyped and tested earlier, deployed on BNB testnet; to be moved into `contracts/` |
| Payment requests | Prototyped and tested earlier; to be moved |
| Native perps engine | Prototyped earlier (the Blindspot exchange); to be adapted |
| Nym routing alongside Zama in the browser | Proven in a spike |
| Relay, sub-wallets, portfolio, apps | Designed; not built |
