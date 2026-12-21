# SNAP!: architecture and build plan

Companion to [SPEC.md](SPEC.md), which says what the product does. This document says how it is built. Status: draft, 21 December 2026. Targets: Zama track (main) and Nym track, on BNB Smart Chain testnet (chain 97).

## 1. System overview

```mermaid
flowchart LR
    subgraph Apps["Apps: web, mobile PWA, extension"]
        K[Keys from the recovery phrase<br/>main account + sub-wallets]
        F[Zama SDK: encrypt and decrypt]
        P[Portfolio and protocol adapters]
        N[Nym mix-fetch tunnel]
    end
    subgraph Chain["BNB testnet"]
        T[Confidential tokens<br/>cUSDC, cWBNB, cNVDA, cTSLA]
        B[Swap batchers]
        PS[PancakeSwap V2]
        PERP[Perps module]
        PM[Prediction markets module]
        R[Relay]
        PR[Payment requests]
        RU[Rules]
        PF[Price feed]
        X[Public protocols]
    end
    BE[Backend: keeper, relayer, indexer]

    K --> N
    F --> N
    P --> N
    N --> Chain
    N --> BE
    T --> B --> PS
    T --> PERP
    T --> PM
    T --> R --> X
    BE -->|prices, checks, batches, relay withdrawals| Chain
```

| Part | Job |
|---|---|
| **Contracts** | Hold encrypted balances and positions and enforce the rules on them |
| **Backend** | Timed and decryption-dependent work: prices, one-bit checks, swap batches, relay withdrawals, unwrap finalization, an event index for activity history |
| **Apps** | Hold the keys, encrypt inputs, decrypt the user's own data, read protocols, and route every request through Nym |

## 2. Key decisions

| Decision | Choice | Why |
|---|---|---|
| Main account | An ordinary address (EOA) that holds Zama confidential (ERC-7984) tokens directly | Works like any wallet; no per-user contract to deploy, secure or upgrade. Swaps, payments and the relay all accept ordinary addresses. |
| Keys | One BIP-39 recovery phrase. The main account and every sub-wallet are BIP-32 children of it. | One backup restores everything; sub-wallets are found by deriving, not by anything stored on-chain |
| Dollars | Zama's official cUSDCMock on BNB testnet | The real confidential token |
| Other assets | Our ERC-7984 wrappers (OpenZeppelin) around testnet WBNB and test stock tokens | No official ones exist on testnet |
| Swaps | Fork of OpenZeppelin's `BatcherConfidential`, executed on PancakeSwap V2 | Real liquidity; only the noisy batch total is public. Prototyped and tested. |
| Unlinking sub-wallets | An FHE-native **relay** with encrypted vouchers (section 4) | Hides which deposit a withdrawal came from, without zero-knowledge circuits |
| Sub-wallet gas | Paid out by the relay with the funds; the backend submits relay withdrawals and private receive deposits | No BNB moves from the main account to a sub-wallet |
| Private receive | A one-time sub-wallet per payer or payment, swept into the relay by the backend | Confidential transfers hide amounts but not addresses; this hides the recipient |
| Secret rules on public protocols | Sub-wallet as an EIP-7702 smart account with a close-only permission for the keeper | The keeper can close one position and nothing else |
| Activity history | Indexed by the backend from on-chain events, served through Nym | Public BNB testnet RPCs limit log queries |

## 3. Contracts

All use `@fhevm/solidity` 0.14.9 with the BNB coprocessor configuration, and OpenZeppelin Contracts and Confidential Contracts 0.5.3. Shared patterns, tested in the earlier prototypes:
- **No reverts on encrypted conditions:** a rule broken in secret turns the amount into zero.
- **One-bit checks:** the contract computes an encrypted yes/no, only that bit is decrypted, and the KMS-signed answer is verified on-chain. Only the latest check of a position counts, and answers expire.

| Contract | Purpose | State |
|---|---|---|
| `ConfidentialAsset` | ERC-7984 wrapper of a public ERC-20 | Prototyped |
| `PancakeSwapBatcher` (on `ConfidentialBatcher`) | Private swaps through PancakeSwap: keeper-only dispatch, random noise from a reserve nobody can decrypt, cancel instead of revert | Prototyped, tested, deployed on testnet |
| `SnapOracle` and `PriceFeed` | Oracle prices posted by the keeper; staleness checks | Prototyped |
| `PaymentRequests` | Encrypted expected amount; "paid in full" readable by the payee. Anyone pays with the token's transfer-and-call; a `Paid` event is only an attempt (it fires for zero too), so the app shows "paid" from the payee's decryption | Built and tested |
| `SnapRelay` | Unlinks sub-wallets from the main account (section 4) | Built and tested; independent review fixed |
| `SnapPerps` | Native perps: encrypted positions against a pool, one-bit fills and closes (section 6.2) | Built and tested, reviewed, live on testnet |
| `SnapMarkets` | Native prediction markets with encrypted stakes and sides until resolution (section 6.3) | Built and tested, reviewed, live on testnet |
| `SnapRules` | Encrypted price triggers for positions on public protocols; one-bit checks per price round | Built and tested, reviewed, live on testnet |
| `SnapSubAccount` | EIP-7702 delegate code for sub-wallets and receive addresses: owner calls, signed sweeps into the relay (private receive), and one registered action per rule that only `SnapRules` can run, once | Built and tested, reviewed, live on testnet |

## 4. The relay

### 4.1 Goal
Move value from the main account to a sub-wallet, and back, so that no observer can link the two.

### 4.2 Design: encrypted vouchers
Built and tested: `contracts/contracts/SnapRelay.sol`, one relay per confidential token.

**Deposit.** The depositor picks a voucher secret and the recipient (the sub-wallet to fund, or the main account for a return), and encrypts two values: the amount, and a **lock** `secret XOR bindingOf(recipient)`, where `bindingOf` is a public 64-bit hash of the chain, the relay and the recipient. The relay pulls the amount with the token's operator transfer (one `setOperator` per token beforehand) and stores `(encrypted amount, encrypted lock)` as deposit `i`. On-chain, everyone sees that this address made a deposit; nobody sees how much, the secret, or for whom. A depositor without the balance deposits zero.

**Buckets.** Deposits are grouped in fixed buckets (`bucketSize` per relay, at most 40). A bucket can be withdrawn from only once it is full. The bucket is the anonymity set.

**Withdraw.** The recipient presents the encrypted secret for a bucket. The contract computes `lock = secret XOR bindingOf(recipient)` and, for every deposit in the bucket, encrypted:
- `match_i = (lock_i == lock)`
- `payout += match_i ? amount_i : 0` (summed pairwise, so the depth grows with log2 of the bucket)
- `amount_i = match_i ? 0 : amount_i`

Which deposit matched is never decrypted, and every amount handle in the bucket is rewritten, matched or not. A wrong secret, an already spent deposit, or the right secret presented for any other recipient pays out zero. Because the lock is bound to the recipient, whoever relays a withdrawal (including our backend) cannot redirect it to itself.

**Payout.**
- **To a sub-wallet** (for a public protocol): the relay unwraps the payout to the sub-wallet's public address. The amount becomes public when anyone finalizes the unwrap with Zama's decryption proof (the backend does), as it must for the protocol to use it.
- **Back to a main account:** the relay sends confidential tokens; the amount stays encrypted.

**Who submits.** A new sub-wallet has no BNB, so it signs the withdrawal (EIP-712: recipient, bucket, encrypted secret, payout kind, the most fee it accepts, deadline) and the backend submits it with `withdrawFor`. The secret is encrypted for the backend's address, which is the transaction sender. The relay takes its fee (at most the signed cap). The backend learns which sub-wallet withdrew, never which deposit.

**Gas allowance.** For a submitted public payout, the relay records a gas claim with the allowance and minimum in force. Once the payout is publicly decrypted, anyone (the backend) calls `claimGas` with the decryption proof, and the relay sends the allowance from its gas pool, once per address and only if the payout is at least the minimum. A withdrawal that matched nothing earns no gas. On testnet: fee 1 USDC, allowance 0.001 BNB, minimum 5 USDC.

**Secrets.** Each voucher secret is derived from the recovery phrase and an index (`m/44'/60'/3'/0/i`), so it can be recovered.

### 4.3 Limits and mitigations
| Risk | Mitigation |
|---|---|
| A public payout amount equals a recent deposit's amount | Standard denominations encouraged in the app; payouts can be split and delayed |
| Small buckets, few users | Buckets must be full before any withdrawal; production buckets of 32; the backend adds cover deposits (encrypted zero) to buckets that stall, so funds never wait forever |
| **Flooding (n-1 attack):** someone fills most of a bucket with their own deposits, so they know every deposit but yours | Deposits are cheap for anyone, so this can't be prevented on-chain. The app spreads a user's funds across buckets, prefers buckets whose deposits come from many distinct, older addresses (from the event index), and waits a random time. Stated as a limit in the privacy model |
| Timing: deposit then immediate withdrawal | The app delays withdrawals by a random interval |
| The backend learns whether a relayed withdrawal paid out, from the fees it collects | Accepted: the backend already knows which sub-wallets withdraw; fees are collected rarely |
| Gas pool drained | Gas only after a proven payout of at least the minimum (as set when the withdrawal was sent), once per address; a gas allowance requires a relay fee, set above the allowance plus the submitter's gas; a claim waits (it isn't lost) while the pool is empty |
| Withdrawals that match nothing cost the backend gas and pay no fee (the backend can't tell, the secret is encrypted) | The backend relays at most `bucketSize` withdrawals per bucket and a fixed number per hour. Accepted limit for the hackathon; a prepaid, unlinkable relay ticket would close it |
| The submitter key is stolen | It can delay withdrawals but cannot take them (locks are bound to recipients); the owner sets a new submitter |

### 4.4 Measured compute
Measured in the test suite (`contracts/test/relay.ts`):

| | HCU | Depth |
|---|---|---|
| Deposit | 0.59M | |
| Withdrawal, bucket of 8 | 3.6M | 1.1M |
| Withdrawal, bucket of 32 | 13.0M | 1.4M |
| Signed withdrawal with fee and public payout, bucket of 40 (the largest allowed) | 16.5M | 1.9M |

Zama's limits are 20M HCU and 5M depth per transaction, so the contract refuses buckets above 40.

## 5. Sub-wallets

- **Derivation:** BIP-32 path `m/44'/60'/1'/0/i` from the recovery phrase. The app keeps an encrypted list of which index is used for which protocol and position, in local storage, backed up through the recovery phrase plus a scan of indexes.
- **Signing:** the app signs with the sub-wallet's key after the user confirms in SNAP!.
- **Reading:** protocol adapters read balances and positions for each sub-wallet address.
- **Closing a position and returning funds:** the sub-wallet wraps its public tokens into confidential tokens and deposits them into the relay with a new voucher; the main account withdraws them later, encrypted.
- **Secret rules on public protocols:** the sub-wallet delegates to `SnapSubAccount` with EIP-7702. That code lets the keeper call one adapter function (close a given position and deposit the proceeds into the relay) and nothing else. `SnapRules` holds the encrypted trigger; the keeper's one-bit check decides when to act. EIP-7702 works on BNB testnet, with the gas paid by another account (checked with real transactions, `contracts/scripts/check-7702.ts`). Limit, stated: whoever posts oracle prices, together with the keeper, could search for a rule's hidden threshold or trigger it by posting prices; each probe needs its own price round and the minimum gap between checks, which slows it down but doesn't remove the trust. An independent oracle would.

### 5.1 Private receive addresses

A confidential transfer hides the amount, but the sender and recipient addresses are public. Private receive gives the payer a one-time address instead of the main account.

- **Derivation:** a separate branch, `m/44'/60'/2'/0/i`, one index per payer or payment request, never reused. Recovery scans this branch with a gap limit (stop after 20 unused addresses in a row), as ordinary HD wallets do.
- **Payment requests** carry the one-time address; the encrypted expected amount and the "paid in full" check work as before.
- **Watching:** the app (through the backend's event index) watches open receive addresses and shows payments as incoming.
- **Sweep:** once paid, the one-time address moves the funds into the relay with a new voucher, after a random delay. Public tokens are wrapped first; confidential tokens go in as they are. The main account withdraws them later, encrypted, like any relay return.
- **Gas:** the address has no BNB. It signs an EIP-7702 authorization delegating to `SnapSubAccount` plus an EIP-712 sweep instruction (token, fee cap, relay deposit). The backend sends it as a type-4 transaction and takes its fee from the received tokens. A payment received in BNB can pay its own gas.
- **EIP-7702 works on BNB testnet**, so the fallback below isn't needed. A sweep of funds that are already confidential can't check the fee before taking it, so a bad order can cost the backend gas; the backend decrypts the fee it received and stops serving addresses that paid nothing.
- **Fallback without EIP-7702** (not needed on BNB testnet): the backend sends a small fixed amount of BNB for gas from one shared SNAP! gas address. Every user's receive addresses get the same drip from the same address, so it shows that an address belongs to some SNAP! user, not which one. The fee is taken back from the swept funds.
- **What stays visible:** ordinary tokens paid to the address (the amount, but not that Linh received it); the timing of the sweep (mitigated by the delay); and, to the backend, which receive addresses it swept (but not whose they are).

## 6. Native modules

### 6.1 Swaps
`PancakeSwapBatcher`, one per pair and direction. A user joins a batch with `confidentialTransferAndCall` from the main account. The keeper dispatches when a batch has deposits and is 30 to 60 seconds old, adds noise inside the dispatch, decrypts only the total, swaps on PancakeSwap with a minimum output from the oracle, and claims each user's share. Measured on testnet: an encrypted 10 USDC swap settled in about a minute, and only the noisy total (10.58) was public.

### 6.2 Perps
`SnapPerps`, built and tested (43 tests), live on testnet. Adapted from the Blindspot exchange built earlier in this project:
- margin is pulled from the main account with the token's operator transfer (one `setOperator` per token), together with the encrypted order: size, side, margin, limit price and the two triggers, in one input proof;
- every order is a limit order with an encrypted limit (a market order is a limit that is always reached);
- fills and closes go through one-bit checks that only the keeper may request and finalize (the trader may finalize their own check, too);
- refunds, rejected fills and payouts go back as confidential transfers, so no amount is ever public;
- profit is capped at the position size, and total open size is capped at the pool and each market's open-interest limit, so the pool can always pay.

Security rules, from the earlier review and this one:
- only the latest check of a position counts, and answers expire after 3 minutes;
- cancelling an order, changing triggers, or closing by hand while a check is open needs the decryption proof that the check said no, so a stop-loss or liquidation that has already fired can't be dodged;
- new triggers count only from the next price round, so nobody can set "close now" at a price already posted.

Stop-loss and take-profit are stored as a lower and an upper trigger, so the side stays hidden: for a long, the stop-loss is the lower trigger; for a short, the upper.

Known leaks, stated:
- a limit order that waits before filling reveals its side when it fills;
- **pool capacity:** each fill checks, encrypted, that the pool can cover it, and the trader learns their own fill result, so repeated probing orders can estimate the free room and, from it, others' open size. Mitigation: keep the pool and each market's limit well above the expected open size, so no order is ever rejected.

Measured: the most expensive path (a close check that settles, with the payout transfer) is 2.8M HCU, well under the limit.

### 6.3 Prediction markets
`SnapMarkets`, built and tested (12 tests), live on testnet with three demo markets. Parimutuel markets with up to four outcomes:
- a stake carries one encrypted amount per outcome: the real amount on the chosen outcome and an encrypted zero on the others, so the side is hidden as well as the size; a stake larger than the balance credits nothing;
- per-outcome totals stay encrypted until the resolver posts the outcome; then they are made publicly decryptable and the keeper settles with the decryption proof;
- each winner is paid `stake × pool ÷ winning total` (computed in 128 bits) as a confidential transfer; if nobody backed the winner, everyone is refunded; a 1% fee goes to the owner;
- a resolved market that nobody settles within 7 days can be cancelled by anyone, refunding everyone.

Only the per-outcome totals ever become public, at the end. On testnet the keeper is the resolver, from oracle prices.

### 6.4 Tokenized stocks
Confidential wrappers of stock tokens (test tokens on testnet), bought and sold through the private swaps.

## 7. Backend

| Job | Notes |
|---|---|
| Post oracle prices | Hyperliquid's public API for crypto and stocks; on move or every 60 seconds |
| One-bit checks | Perps fills and closes, rule triggers |
| Swap batches | Dispatch, noise, decryption, PancakeSwap trade, claims |
| Relay withdrawals | Verify the sub-wallet's signature, submit, pay gas from the gas pool |
| Private receive sweeps | Submit a receive address's signed sweep into the relay (EIP-7702) and take the fee from the funds; or, as a fallback, send the gas drip |
| Unwrap finalization | Public decryption and finalize for unshields and relay payouts |
| Event index | Activity history for each address, served through an API reachable through Nym |

Transactions go out one at a time per key, urgent ones (prices, answers that fill or close, withdrawals) ahead of routine checks. Each step runs even when another fails. All of this is carried over from the earlier keeper.

## 8. Apps

All three apps share one TypeScript core in `utils/`: keys, encryption and decryption, contract addresses and ABIs, protocol adapters, and Nym routing.

| App | Notes |
|---|---|
| Web (`apps/web`) | Full product, desktop layout |
| Mobile (`apps/mobile`) | The same product as an installable PWA, mobile layout |
| Extension (`apps/ext`) | Injects an EIP-1193 wallet provider into websites. Each site is connected to its own sub-wallet; requests open a confirmation popup. |

Key handling: the recovery phrase is generated in the browser, encrypted with a key derived from the passcode (scrypt, then AES-GCM), and stored in IndexedDB (extension: `chrome.storage.local`).

Decryption: one signed permit per session, covering the confidential tokens and the native modules. Zama's large key files are served from our own origin.

## 9. Nym routing

Proven in a browser spike on 21 December 2026, with Zama's multithreaded encryption running alongside:

| Flow | Route |
|---|---|
| BNB testnet RPC: reads and transactions | Mixnet (viem transport with `fetchFn`) |
| Zama relayer: input proofs, user and public decryption | Mixnet (`window.fetch` replaced, because the Zama SDK calls the global `fetch`) |
| Price data, backend API, Ethereum Sepolia RPC (Zama key check) | Mixnet |
| Zama public key and parameters (~4.6 MB) | Same origin, mirrored and checked against on-chain digests |
| App pages and assets | Same origin, clearnet |
| Nym directory and entry gateway | Clearnet by design |
| Encryption proof upload in "fast mode" | Clearnet, only when the user chooses it |

- **Bypass protection:** a Content Security Policy allows only `'self'`, `https://validator.nymtech.net` and `wss:` for connections, so direct calls fail. The routed fetch never falls back to clearnet.
- **Reliability:** about half of Nym's exit nodes report ready but forward nothing. After connecting, the app sends one probe request and reconnects if it fails. In the spike, every session worked within two tries.
- **Measured** (mixnet vs direct): blockchain read 0.7 s vs 0.18 s; price data 1.9 s vs 0.09 s; public decryption 4.1 s vs 3.1 s; encryption with proof upload 35 s vs 3.8 s; first private request after opening the app 12 to 20 s.
- `@nymproject/mix-fetch` 3.1.2 is loaded with a dynamic import in the browser only (about 6.5 MB gzipped).

## 10. Testing

| Level | What | Tools |
|---|---|---|
| Contracts | Every function, including every "broken in secret gives zero" case; relay matching, double-spend and window behaviour; HCU per function | Hardhat 3 with Zama's mock FHEVM |
| Swaps | Batcher against real Uniswap V2 contracts locally (PancakeSwap V2 is a fork) | Hardhat |
| Testnet | Scripted end-to-end runs: shield, send, swap through PancakeSwap, relay deposit and withdrawal, perps fill and close | Node scripts |
| Backend | Every job against a local chain | Local node plus backend |
| Apps | Browser journeys for every feature, including the Nym routing self-test | Playwright |
| Security | Independent adversarial review of contracts and backend before submission | Review agents, as done for the earlier designs |

## 11. Build plan

| Dates | Milestone | Done when |
|---|---|---|
| 22 Dec | Zama office hours: multi-track question, feedback. Move the tested batcher, wrappers and payment requests into `contracts/`. | Tests pass in the new layout |
| 22–27 Dec | `SnapRelay` with tests and measured window size; `utils/` core: keys, encryption, addresses | Relay round trip works locally and on testnet |
| 28 Dec–1 Jan | Backend: prices, batches, relay withdrawals, unwraps, event index. Web app: create wallet, balance, send, receive, shield, swap, activity | Full basic flow on testnet in the browser |
| 2–6 Jan | Sub-wallets with one public protocol adapter on testnet (PancakeSwap direct trading); private receive; portfolio view; perps module adapted | Sub-wallet funded through the relay trades and returns funds; a payment to a one-time address reaches the private balance |
| 7–10 Jan | Nym routing in the apps, Network panel, routing report; mobile PWA layout | Routing report complete |
| 10–12 Jan | Prediction markets module; extension provider (if time) | Demo flows work |
| 12–14 Jan | Security review and fixes, polish, README | Review findings fixed or documented |
| 15 Jan | Video, X thread, submission | Submitted |

Cut order if late: extension, prediction markets, secret rules on public protocols, perps. Not cut: private balance with send and receive, private swaps, the relay with sub-wallets, the portfolio, Nym.

## 12. Risks

| Risk | Mitigation |
|---|---|
| Relay compute cost limits the window too much | Measure first; batch withdrawals; tree of windows if needed |
| Payout amounts make relay links guessable | Standard denominations and delays; stated in the privacy model |
| EIP-7702 not available or unreliable on BNB testnet | Checked: it works, with the gas paid by the backend. If a node stops accepting it, private receive falls back to the shared gas drip |
| Most public protocols are mainnet-only | Demo uses PancakeSwap and native modules on testnet; mainnet adapters on the roadmap |
| Nym tunnel unreliability and slow encryption uploads | Probe and reconnect; progress UI; opt-in fast mode |
| Scope for one person in 3.5 weeks | Cut order above; prototypes reused |

## 13. Path to mainnet
- Zama protocol on BNB mainnet (planned Q1 2027), with official confidential USDT.
- Adapters for Aster, Venus, Lista DAO, Predict Fun, SOFA, bStocks and Four.meme.
- Gas sponsorship for sub-wallets.
- Passkeys instead of a passcode-encrypted phrase.
- An audit of the relay, batcher and modules.
