# Quiet Wallet: spec

**The wallet with secret rules. A phishing site can't drain you, a robber can't rob you, and nobody can see what you hold.**

Status: draft for review, 21 December 2026. Nothing in this spec is built yet. Parts reused from the current exchange (this repository) are marked. How it is built: [ARCHITECTURE.md](ARCHITECTURE.md).

## 1. What makes it different

Confidential wallets already exist, and Zama has rewarded several. They hide balances. Quiet Wallet adds what only fully homomorphic encryption (FHE) can do: **rules that the contract enforces on numbers nobody can read, including the attacker.**

| Rule | What it stops | Why it must be secret |
|---|---|---|
| **Site limits** | A phishing or drainer site taking more than you allowed | If the limit were visible, the drainer would ask for exactly that much |
| **Duress mode** | Someone forcing you to send them your money | If the duress PIN or the freeze were visible, the attacker would notice |
| **Delayed large sends** | A stolen phone or key emptying the wallet at once | If the threshold were visible, the thief would send just under it |
| **Price rules** | Stop-losses and take-profits being hunted | If trigger prices were visible, others would trade against them |

Each rule passes Zama's test, "would the app break if data were public?": a public limit, PIN or trigger is useless.

## 2. The user

Linh, 29, Ho Chi Minh City. She keeps savings in stablecoins, buys tokenized stocks on BNB Chain, claims airdrops and tries new apps. Three things can go wrong for her today:

1. **She connects to a fake airdrop site** and signs one approval. Her whole wallet is drained.
2. **Someone learns what she holds,** because her wallet is public, and threatens her into sending it. "Wrench attacks" on crypto holders have been rising.
3. **Her phone is stolen** while unlocked, and the thief sends everything before she can react.

## 3. Tracks

| Track | Prize | What we enter |
|---|---|---|
| Zama: Confidential Onchain Finance | 10,000 cUSDT | The wallet, its secret rules and private swaps. Main track. |
| Nym: Network Privacy for Wallets | $10,000 | The app's network traffic routed through the Nym mixnet, plus the routing report |

To confirm with the organisers: whether one project can win in several tracks.

## 4. Features

### 4.1 Private vault (base layer)
- Quiet Wallet has its **own built-in account**: a key created in the browser and protected by her passcode. It signs everything, so every request can go through the Nym mixnet (section 9). MetaMask can be connected instead, as an option with weaker network privacy.
- Linh's money lives in her **vault**, a contract that holds ERC-7984 confidential tokens. Every balance is encrypted. Only she can decrypt it in her browser, after one signature.
- Assets: dollars as Zama's official **cUSDCMock**, plus confidential versions of test BNB and test stock tokens (NVDA, TSLA).
- Shield (public token into the vault) and unshield (vault to a public address). The amounts crossing that boundary are public; everything inside is hidden.
- **"What do others see?"** shows the wallet as the world sees it: addresses, times and blacked-out amounts. Reused from the exchange.

### 4.2 Safe Connect: site wallets with secret limits
1. Linh wants to claim an airdrop on a site she doesn't fully trust. In Quiet Wallet she taps **Connect to a site**.
2. Quiet creates a **site wallet**: a fresh address used only for that site, with its key kept in her browser. It connects to the site through WalletConnect.
3. She sets a **secret limit** for it (say $50) and an expiry (say 24 hours). The limit is encrypted and stored in her vault.
4. The site wallet pulls what it needs from the vault. Each pull is checked, encrypted, against the remaining limit. A pull over the limit **moves nothing**, and it silently **locks the site wallet** with an encrypted flag. A drainer can't tell whether it hit a limit or a lock, so it can't probe its way up.
5. If the site is a drainer, it can take at most what is already in the site wallet. Her vault is never connected anywhere.
6. When she is done, she sweeps what's left back into the vault and the site wallet is retired.

**Airdrop eligibility:** a site that checks her main address sees the site wallet instead. Where the project supports delegation (for example delegate.xyz, which many claims use), Quiet links the site wallet to her main identity without giving it any authority. Otherwise the app tells her plainly that the site needs her main address.

### 4.3 Duress mode
- Linh sets two PINs: her normal PIN and a **duress PIN**. Both are stored encrypted in the vault. Every send from the app asks for a PIN, which is encrypted in the browser before it is sent.
- If she is forced to send money, she enters the duress PIN. The app opens a **decoy view** showing a small balance she chose in advance, say $200.
- On-chain, the contract compares the PIN, encrypted. On a match the vault **freezes**, with the freeze stored as an encrypted flag, and from then on everything that leaves the vault is capped by a decoy amount that shrinks with each send. The attacker receives at most the decoy amount in total and sees normal transactions. Even the key the duress PIN unlocks cannot read the freeze flag or the real balance (see ARCHITECTURE.md, section 3.2).
- Her **guardian** (a trusted friend or second device) is the only one allowed to decrypt the freeze flag, so their app shows an alert. Unfreezing needs the guardian's approval and a waiting period.

### 4.4 Delayed large sends
- Linh sets a **secret instant limit**, say $500 a day. Every send is split, encrypted, into an instant part (up to the remaining limit) and a held part.
- A send goes out whole if it fits the remaining instant limit, and is held whole if it doesn't. **Every** send creates a held record with a 24-hour release time, even when it is empty, so no outside observer can tell which sends were delayed. The recipient can tell that theirs was delayed, but not the limit.
- During the 24 hours, Linh or her guardian can cancel a held part. After that, the keeper releases it.

### 4.5 Private swaps through PancakeSwap
- Swaps go through **PancakeSwap V2**, the real AMM, live on BNB testnet with about 378,000 pairs.
- An AMM needs plain numbers, so swaps are **batched**: everyone's encrypted swap amounts for a pair are added up, encrypted, and only the batch total is decrypted. The batch swaps once on PancakeSwap, and each user receives their share of the output, computed encrypted. Built on OpenZeppelin's `BatcherConfidential`, the primitive Zama's confidential vaults use.
- **Hiding a lone swap:** a batch with one user would reveal that user's amount. Each batch therefore includes a deposit of random size from a house account, generated with Zama's encrypted randomness, so the public total never equals any one user's amount.
- What is public: that a batch for that pair ran, its total, and the PancakeSwap trade. What is encrypted: who swapped how much.
- On testnet we create the pools on PancakeSwap (test USDC against test BNB, NVDA and TSLA) and seed them. A small keeper job keeps pool prices close to the oracle price.

### 4.6 Price rules
- **Hidden stop-loss, take-profit and buy-the-dip** on her holdings: "sell NVDA if it drops to 120". The trigger price is encrypted.
- The keeper runs one-bit checks: the contract computes, encrypted, whether the rule fires, and only that yes/no is decrypted. On a yes, the swap joins the next batch. Reused from the exchange, including its security fixes (only the latest check counts; answers expire).

### 4.7 Payments
- **Send** to anyone, with the amount encrypted. Every send passes through the rules above.
- **Payment requests:** Linh shares a link or QR code ("$45, dinner"). The contract checks, encrypted, whether the amount paid matches, and only she can read "paid in full" or "paid $30 of $45".

### 4.8 Accountant view
- Linh lets an accountant decrypt her vault for a fixed period, using the Zama protocol's **decryption delegation with an expiry date**. After expiry the accountant can no longer decrypt.

### 4.9 Network privacy (Nym)
Every request the app makes (blockchain reads and transactions, Zama's relayer, price data) goes through the Nym mixnet, so RPC nodes and APIs never see Linh's IP address. See section 9.

## 5. Zama protocol functions used

| Zama function | Used for |
|---|---|
| Encrypted integers and booleans (`euint64`, `ebool`) with `add`, `sub`, `mul`, `le`, `eq`, `select`, `and`, `or` | Site limits, duress comparison, instant/held split, batch shares, price rules, "paid in full" |
| Client-side encryption with a zero-knowledge proof of the input (`FHE.fromExternal`) | Every amount, limit, PIN and trigger price entered |
| Access control (`allow`, `allowThis`, `allowTransient`) | Owner reads balances; guardian reads the freeze flag; payee reads "paid in full" |
| User decryption with a signed permit | Linh's own screens |
| Public decryption with KMS-signed proof (`makePubliclyDecryptable`, `checkSignatures`) | Batch totals, one-bit rule checks, unshield amounts |
| Decryption delegation with expiry | Accountant view |
| Encrypted randomness (`FHE.randEuint64`) | Random house deposit in each swap batch |
| ERC-7984 tokens, ERC-20 wrappers and the wrapper registry; official cUSDCMock | All assets |
| `BatcherConfidential` (OpenZeppelin Confidential Contracts) | Private swaps through PancakeSwap |
| `@fhevm/sdk` | Encryption, decryption and permits in the browser |

## 6. What is private and what is public

| Data | Public | Linh | Guardian | Site |
|---|---|---|---|---|
| Vault and site wallet addresses | Yes | Yes | Yes | Its own site wallet only |
| Balances in the vault | No | Yes | No | No |
| Site limits and their remaining amount | No | Yes | No | No |
| Whether a site wallet is locked | No | Yes | No | No |
| PINs, and whether a send used the duress PIN | No | Yes | No | No |
| Whether the vault is frozen | No | Yes | Yes | No |
| Instant limit, held amounts | No | Yes | Yes | No |
| That a send happened, and its release time | Yes | Yes | Yes | No |
| Amount of each send | No | Yes | No | No |
| Swap amounts per user | No | Yes | No | No |
| Swap batch totals and the PancakeSwap trade | Yes | Yes | Yes | Yes |
| Price rule triggers | No | Yes | No | No |
| That a price rule fired, and the price | Yes | Yes | Yes | Yes |
| Amounts shielded, unshielded, and pulled to a site wallet | Yes | Yes | Yes | Yes |
| Balances of Zama's official cUSDC, for observers that Zama's DAO adds to that token | Observers only | Yes | No | No |

Known limits, stated openly:
- **Funding a site wallet is visible.** Funding it from the vault links the two addresses and shows the amount.
- **Zama's official cUSDC has observers.** Its owner, Zama's DAO, can add observers who can decrypt balances of that token, as a compliance feature.
- **A price rule that fires reveals the side of the trade** through the yes/no answers before it, as the security review of the exchange found.
- **Duress protects the vault, not the decoy amount,** and it relies on the attacker accepting the decoy view.
- **Airdrop eligibility** only works through delegation, where the project supports it.

## 7. Architecture

### Contracts (Solidity, `@fhevm/solidity` 0.14.9, BNB testnet)

| Contract | Purpose | New or reused |
|---|---|---|
| `QuietVault` (one per user, from `VaultFactory`) | Holds confidential tokens; enforces site limits, duress, delayed sends; sends and pulls | New |
| `ConfidentialAsset` wrappers | ERC-7984 versions of test BNB, NVDA and TSLA | New, from OpenZeppelin's wrapper |
| `SwapBatcher` (one per pair) | Batches encrypted swaps and executes them on PancakeSwap V2 | New, extends `BatcherConfidential` |
| `PriceRules` | Encrypted triggers with one-bit checks | Adapted from the exchange |
| `PaymentRequests` | Requests with an encrypted "paid in full" answer | New |
| `PriceFeed` | Oracle prices for rules and pool rebalancing | Reused |

### Keeper (Node)
Reused and extended. Posts prices, runs rule checks, dispatches and finalizes swap batches, releases held sends after 24 hours, rebalances the testnet PancakeSwap pools to the oracle price.

### App (Next.js, mobile-first)
A new front end replaces the trading terminal. Encryption, decryption, wallet connection and the public view are reused.

Screens: **Home** (balance, assets, recent activity), **Send and Receive**, **Swap**, **Connect to a site** (site wallets, limits, sweep), **Rules** (instant limit, duress PIN, guardian, price rules), **Activity**, **Settings** (accountant access, network privacy status, public view).

### Hosting
The home server, as today.

## 8. Demo (3 minutes)

1. **The problem.** A block explorer on an ordinary wallet: everything visible. A fake airdrop site drains it.
2. **The vault.** Linh's money in Quiet Wallet: on the explorer, only blacked-out amounts.
3. **Safe Connect.** She connects to the same fake airdrop site through a site wallet with a secret $50 limit. The site tries to pull $5,000: nothing moves, the site wallet locks, and the site can't tell why.
4. **Duress.** She is "forced" to send money and enters the duress PIN. The attacker sees $200 arrive and a normal transaction. Her guardian's phone shows the freeze alert.
5. **Delayed send.** A $2,000 send waits 24 hours, and she cancels it. On-chain it looks identical to a normal send.
6. **Private swap.** She swaps into NVDA through PancakeSwap. The explorer shows a batch total, not her amount. She sets a hidden stop-loss.
7. **Network.** Her app's traffic goes through the Nym mixnet: IP comparison.

## 9. Nym: network privacy

Checked on 21 December 2026 with live runs from a development machine.

### How it works
- `@nymproject/mix-fetch` 3.1.2 opens a tunnel through the mixnet in the browser (and in Node for the keeper). Nym's exit nodes accept any HTTPS host, so no allowlist is needed. Live runs reached the BNB testnet RPC, Zama's relayer and the price API.
- **Blockchain traffic:** viem accepts the mixnet's fetch as its transport, so all reads, and transactions signed by the built-in account, go through the mixnet.
- **Zama's SDK** calls the browser's global `fetch` with no option to change it, so the app replaces `window.fetch` with a routed version. Embedded files (`data:`, `blob:`) and our own origin are left alone.
- **Zama's public key and parameters** (about 4.6 MB) are far too slow through the mixnet (about 8–9 KB/s measured). The app serves them from its own origin. The SDK checks both against digests published on-chain, so a copy cannot be swapped.
- **The keeper** routes its own traffic through the same package in Node.

### Routing report (required by the track)
| Flow | Route |
|---|---|
| Blockchain reads and transactions (built-in account) | Mixnet |
| Zama relayer: input proofs, user and public decryption | Mixnet |
| Price data | Mixnet |
| Keeper traffic | Mixnet |
| Nym directory and entry gateway | Clearnet, by design: the entry gateway sees the IP but not the destination |
| The app's own pages and Zama key files | Clearnet from our own origin: identical public files for every visitor, revealing only that someone uses the app |
| MetaMask, if chosen instead of the built-in account | Clearnet exception: MetaMask makes its own calls |

- **IP comparison:** an echo service (api.ipify.org) is called with and without the mixnet, and both IPs are shown in a Network panel.
- **Bypass protection:** a Content Security Policy blocks direct connections to the routed hosts, and the routed fetch fails closed instead of falling back to clearnet. A self-test in the Network panel tries a direct request and shows that it was blocked.
- **Latency,** measured warm: blockchain read 588 ms through the mixnet against 194 ms direct; relayer 705 ms against 230 ms; price data 1,344 ms against 97 ms. Opening the tunnel takes about 9 s, and the first request to each host about 4–5 s.

### Risks
- **The tunnel failed to open in 2 of 3 tries** during the check, at the exit-node handshake (an open Nym issue). A failed tunnel needs a page reload. The app shows the tunnel state and a reconnect button, and the demo pins an exit node we have tested.
- Every request is slower. The app batches reads and polls less often.
- VeilPay, another entry, already combines Zama and Nym. Ours routes everything, including Zama's relayer and the wallet's own transactions, and documents it.

Effort: about 5 days, plus about 1 day for the built-in account.

## 10. Plan

| Days | Work |
|---|---|
| 22 Dec | Zama office hours: confirm multi-track entries; feedback on the idea. Half-day spike: Nym tunnel and Zama SDK together in the browser. |
| 22–27 Dec | `QuietVault` with site limits, duress and delayed sends; built-in account; tests |
| 28 Dec–1 Jan | `SwapBatcher` on PancakeSwap testnet, test pools, price rules, payment requests; tests |
| 2–6 Jan | Keeper changes; app screens |
| 7–11 Jan | Nym routing, Network panel and the routing report |
| 12–14 Jan | Testnet deployment, end-to-end tests, independent security review, polish |
| 15 Jan | Video, X thread, submission |

Cut order if late: payment requests, then price rules. Site limits, duress and private swaps are the core and are not cut.

## 11. Out of scope
- A browser extension. Sites connect to site wallets through WalletConnect.
- Bridges to other chains.
- Leverage and perpetuals.
- Real stocks: test tokens, clearly labelled.

## 12. Risks and open questions
- **Duress design** is the hardest part: the decoy view, the attacker reading what they received, and safe unfreezing. It needs its own threat model and tests.
- **Batch privacy** depends on the random house deposit and on enough users. Both are explained in the README.
- **Zama's official cUSDCMock and `BatcherConfidential`:** the batcher needs wrappers from OpenZeppelin v0.4.0 or later. Whether Zama's official wrapper qualifies must be checked; if not, we route through our own wrapper of USDCMock.
- **The built-in account's key** lives in the browser, protected by a passcode. It is a hackathon-grade wallet, not an audited one.
- **Site-wallet keys** live in the browser. Losing the browser loses only what is in site wallets, never the vault.
- **Prior art:** encrypted spending limits appear in this hackathon's AI-agent wallets. Ours protect a person from phishing and coercion; the pitch must make that clear.
