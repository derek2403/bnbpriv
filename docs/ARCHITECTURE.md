# SNAP!: architecture and build plan

Companion to [SPEC.md](SPEC.md), which says what the product does. This document says how it is built. Status: updated 23 December 2026. Sections 3 to 6 are the design, with each contract's state in section 3; sections 7 to 9 say what is built and live on testnet, and what isn't yet. Targets: Zama track (main) and Nym track, on BNB Smart Chain testnet (chain 97).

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
| **Apps** | Hold the keys, encrypt inputs, decrypt the user's own data, read protocols, and route every request that names one of the user's accounts through Nym (section 9) |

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

**Gas allowance.** For a submitted public payout, the relay records a gas claim with the allowance and minimum in force. Once the payout is publicly decrypted, anyone (the backend) calls `claimGas` with the decryption proof, and the relay sends the allowance from its gas pool, once per address and only if the payout is at least the minimum. A withdrawal that matched nothing earns no gas. On testnet: fee 1 USDC. The gas allowance was set to 0 on all relays on 2026-12-23 (accounts' network fees are sponsored), so no minimum applies.

**Secrets.** Each voucher secret is derived from the recovery phrase and an index (`m/44'/60'/3'/0/i`), so it can be recovered.

### 4.3 Limits and mitigations
| Risk | Mitigation |
|---|---|
| A public payout amount equals a recent deposit's amount | Standard denominations encouraged in the app; payouts can be split and delayed |
| Small buckets, few users | Buckets must be full before any withdrawal; production buckets of 32; the backend adds cover deposits (encrypted zero) to buckets that stall, so funds never wait forever |
| **Flooding (n-1 attack):** someone fills most of a bucket with their own deposits, so they know every deposit but yours | Deposits are cheap for anyone, so this can't be prevented on-chain. The app spreads a user's funds across buckets, prefers buckets whose deposits come from many distinct, older addresses (from the event index), and waits a random time. Stated as a limit in the privacy model |
| Timing: deposit then immediate withdrawal | The app delays withdrawals by a random interval counted from when the bucket filled (the block of its last deposit): 5 to 20 s on testnet (`wallet-ui/snap.ts` `relayDelayMs`), 30 to 120 s by default for mainnet. With the backend's cover deposits filling buckets, a transfer usually takes 1 to 3 minutes on testnet (fund to done measured at 90 to 98 s on the backend) |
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
- **Closing a position and returning funds:** the sub-wallet wraps its public tokens into confidential tokens and deposits them into the relay with a new voucher (every token in one sponsored batch, below); the main account withdraws them later, encrypted.
- **Network fees (sponsored, EIP-7702):** a sub-wallet never needs BNB. Every transaction it makes goes through one core function (`utils/src/live/sponsor.ts` `sendCalls`): the action's calls (an approval and a swap, or approve, wrap, setOperator and relay deposit for every token of a move back) are signed as ONE `SnapSubAccount` batch (EIP-712, domain `SnapSubAccount`/1/97/the sub-wallet's own address; `Batch {Call[] calls, submitter, feeToken, maxFee, nonce, deadline}`) and the backend sends it with `executeSigned` and pays the BNB. The first batch carries the sub-wallet's EIP-7702 authorization to the `SnapSubAccount` code bundled with the app (the app never authorizes another address, whatever the server names). Who pays SNAP! back, first that fits: the sub-wallet's own USDC, then its own WBNB (taken on-chain inside the same transaction, at most the signed `maxFee`; nothing links it to the main account); then the sub-wallet's own BNB as one self-sent transaction calling `execute(calls)` (still unlinked); last the gas account (a `GasSponsor` signature by the main key, so the backend learns the sub-wallet is the user's; only with "Cover network fees automatically" on, and the sheet says so). With none, nothing is sent and the app offers "Add USDC" and "Top up gas account". The sheet opens at once with an estimate (cached `/sponsor/info`, a per-call gas table and balances read in the last minute) and the most it can cost (2x); the backend's quote replaces it while the sheet is open. A higher fee, or a switch to the gas account, asks again. Batches over the sponsor's limits (6M gas, 16 calls) are split only between whole tokens, under one sheet. A lost answer is followed by the batch's nonce on-chain (`nonceUsed`, then its `ExecutedSigned` event) until its deadline (5 minutes) plus 30 s, so a batch is never sent twice; when those reads keep failing the app says the outcome is unknown (never "nothing was sent") and a move back keeps its tickets for `relayStatus` to settle. A BNB payout, which arrives as WBNB, is unwrapped the same way, the fee taken from the arriving WBNB when the sub-wallet has no USDC.
- **Network fees of the main account (gas station, never EIP-7702):** the main account pays its own fees in BNB. Before each main-account action's sheet (send, shield, unshield, swap, relay deposits, gas top-up) the core plans the fee (`utils/src/gas.ts` `planMainGasFrom`, live `createGas().planMainGas`/`planFor`): its own BNB (one batched read naming only the main address); a drip from the gas account; a top-up of the gas account from the private USDC balance first, in the same sheet (never USDC the action itself spends), with a `GasAdvance` of BNB for the top-up's own fee when the main account holds none; or nothing can pay, which refuses the action before any sheet (`NoMainGasError`, "Nothing can pay the network fee: add private USDC or BNB"). After the sheet, a top-up, advance or drip that fails stops the action with a `MainGasError` that says nothing was sent; gas steps never report `sending`, so a relay deposit never counts itself under way before its own transfer. `sponsor.sendCalls` refuses the main account.
- **Secret rules on public protocols:** the sub-wallet delegates to `SnapSubAccount` with EIP-7702 (its first sponsored batch does it). That code lets the keeper call one adapter function (close a given position and deposit the proceeds into the relay) and nothing else. `SnapRules` holds the encrypted trigger; the keeper's one-bit check decides when to act. EIP-7702 works on BNB testnet, with the gas paid by another account (checked with real transactions, `contracts/scripts/check-7702.ts`). Limit, stated: whoever posts oracle prices, together with the keeper, could search for a rule's hidden threshold or trigger it by posting prices; each probe needs its own price round and the minimum gap between checks, which slows it down but doesn't remove the trust. An independent oracle would.

### 5.1 Private receive addresses

A confidential transfer hides the amount, but the sender and recipient addresses are public. Private receive gives the payer a one-time address instead of the main account.

- **Derivation:** a separate branch, `m/44'/60'/2'/0/i`, one index per payer or payment request, never reused. Recovery scans this branch with a gap limit (stop after 20 unused addresses in a row), as ordinary HD wallets do.
- **Payment requests:** a private request (USDC only; on by default for USDC) is kept off-chain, and its link carries a fresh one-time address; "paid" is read from what that address received. A normal request is a `PaymentRequests` transaction from the main account: the payer sees the requester's address, and the encrypted expected amount and the "paid in full" check work as in section 3.
- **Watching:** the Receive page (Private tab) reads each one-time address's balances and shows it as waiting, paid, moving or arrived, with what it received.
- **Sweep:** once paid, the user taps "Move to private balance": the one-time address deposits the funds into the relay with a new voucher locked to the main account. Public USDC is wrapped first; confidential USDC goes in as it is, in a second sweep. Only USDC can be moved, because it is the only token with a relay; other tokens stay at the address. The main account withdraws them later, encrypted, like any relay return, once the bucket is full and a random delay has passed. If the full bucket holds fewer people than the minimum crowd, the app waits and offers a warned "Move anyway". The wallet sends that withdrawal itself, so a moving payment advances only while a wallet is open (`wallet-ui/relayWatcher.ts` checks every 10 s while a transfer is open, every minute otherwise, and when a transfer's random wait ends).
- **Gas:** the address has no BNB. It signs an EIP-7702 authorization delegating to `SnapSubAccount` plus an EIP-712 sweep instruction (token, fee cap, relay deposit). The backend sends it as a type-4 transaction and takes its fee from the received tokens: 0.3 USDC per sweep, so an address that received both public and private USDC pays it twice.
- **EIP-7702 works on BNB testnet**, so the fallback below isn't needed. A sweep of funds that are already confidential can't check the fee before taking it, so a bad order can cost the backend gas; the backend decrypts the fee it received and stops serving addresses that paid nothing.
- **Fallback without EIP-7702** (not needed on BNB testnet): the backend sends a small fixed amount of BNB for gas from one shared SNAP! gas address. Every user's receive addresses get the same drip from the same address, so it shows that an address belongs to some SNAP! user, not which one. The fee is taken back from the swept funds.
- **What stays visible:** ordinary tokens paid to the address (the amount, but not that Linh received it); the timing of the sweep and of the withdrawal (mitigated by the full bucket and the delay); that the main account withdrew an amount-hidden payout from the same relay bucket the address deposited into, alongside other people's deposits, but not which deposit was its own; and, to the backend, which receive addresses it swept (but not whose they are). The payer never learns the main address.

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
| Sponsored batches (`backend/src/sponsor.ts`, `sponsorRules.ts`) | `GET /sponsor/info` (enabled, delegate code, sponsor address, fee per million gas in USDC and WBNB, `maxGas` 6M by default or `SPONSOR_MAX_GAS`, `maxCalls` 16). `POST /sponsor/quote {address, calls}`: simulates the calls as the account (as if delegated), answers the gas, the fee per token, a suggested cap and whether an authorization is needed. `POST /sponsor/execute {address, batch, signature, authorization?, gasAccount?}`: checks the signature, the submitter (the sponsor), the deadline, simulates twice (without and with the fee), checks the fee against the cap and sends `executeSigned`, answering after it is mined. No target or selector allowlist: anything that passes simulation passes. Machine-readable errors: 400 `too-much-gas` (split), `would-fail` (names the failing call; `fee: true` when only the fee fails), `nonce-used`; 402 `fee-cap` / `cost-cap` / `gas-account-low`; 429 `busy` / `in-flight` / `rate-limited` with `retryAt`; 503 `off` / `unavailable` / `loss-budget` / `low-reserve`; 409 `reverted` / `did-not-run` with the hash. Limits: one batch in flight per address, 30 per address and 300 in all per hour, an address whose batch reverted on-chain is no longer sponsored, and a loss budget (0.01 tBNB per hour, 0.05 per day) on batches paid on-chain that revert |
| Private receive sweeps | Submit a receive address's signed sweep into the relay (EIP-7702) and take the fee from the funds; or, as a fallback, send the gas drip |
| Unwrap finalization | Public decryption and finalize for unshields and relay payouts |
| Event index | Activity history for each address, served through an API reachable through Nym |
| Test-token faucet (`backend/src/faucet.ts`) | `POST /faucet`: sends 0.01 tBNB for gas, then mints test USDC, NVDA and TSLA to the keeper and wraps 100 USDC, 1 NVDA and 1 TSLA straight into the user's confidential balance (`wrap(to=user)`). No signature needed. One claim per address per 24 hours, 30 per hour overall, one claim at a time; refuses while the keeper holds less than 0.31 tBNB, so prices and keeper jobs keep their gas |
| Gas station (`backend/src/gas.ts`, `gasBook.ts`) | A prepaid gas account per wallet, keyed by its main address, in micro-USD, like Rabby's gas top-up. `GET /gas/info` (station address, fee, minimum top-up, largest drip, largest advance `maxAdvanceWei`, BNB price, `enabled`). `POST /gas/topup {main, hash[, ts, signature]}`: checks the receipt for a cUSDC `ConfidentialTransfer` from main to the keeper in a transaction main itself sent to the cUSDC contract (so fees contracts pay the keeper, such as a sweep's, are never credited), decrypts the amount with the keeper key (the recipient may), credits each hash once; the amount and balance are returned only with a `GasAccount` signature. `POST /gas/account {main, ts, signature}`: balance and history, EIP-712 `GasAccount{main, ts}` by main, `ts` within 5 minutes. `POST /gas/drip {main, to, wantWei, nonce, deadline, signature}` (EIP-712 `GasDrip`, domain `{name: 'SNAP Gas Station', version: '1', chainId: 97}`): sends `to` only what it lacks up to `wantWei` (at most `GAS_MAX_DRIP_BNB`, 0.01), on its own `gas` lane, and debits the BNB plus the transfer's gas at the oracle price plus `GAS_FEE_BPS` (2%); 402 when the account can't cover it. Each signed drip is used once (its nonce is saved on admission, even when nothing is sent); a drip that reverts is charged the gas it burned. One drip per main at a time, 30 per main and 300 overall per hour, 0.5 tBNB per day (drips in flight count, and the day's sends are saved), and the keeper reserve holds (counting drips not yet mined). `POST /gas/advance {main, wantWei, nonce, deadline, signature}` (EIP-712 `GasAdvance{main, wantWei, nonce, deadline}`, same domain, nonces shared with drips) is the way in for a wallet with no BNB anywhere, whose main account can't pay the gas of its first top-up: it sends main `wantWei` (at most `GAS_ADVANCE_MAX_WEI`, 0.003 tBNB) when main holds less than that and its gas account can't pay a drip of it, takes the cost (BNB plus gas at the oracle price plus the fee) from the balance first and books the rest as debt, which the next credited top-up pays first (`/gas/account` and an authenticated `/gas/topup` answer `debt`; a top-up's history entry carries `repaid`). Answers 200 `{hash, amount (wei), cost, debt (micro-USD)}`, 402 `{code: 'not-eligible', reason: 'over-max' \| 'has-bnb' \| 'gas-account-covers'}`, 409 `{code: 'advance-outstanding'}` (unpaid or in flight) or `{code: 'nonce-used'}`, 429 `{code: 'rate-limited', retryAt}` (one per main per rolling 24 h, `GAS_ADVANCE_PER_HOUR` overall, 30), 503 `{code: 'off'}` (station off, low on tBNB, stale price, or the day's share of advances, `GAS_ADVANCE_MAX_BNB_PER_DAY` 0.15, sent; advances also count in the 0.5 tBNB day). The same reserve, revert and unconfirmed rules as drips. The book is a JSON file at `GAS_DB` (`/data/gas.json` on the `snap-data` volume), written atomically; logs never pair a main address with a recipient. Dry runs: `backend/scripts/gas-dry-run.ts` and `gas-advance-dry-run.ts` (`--chain` adds read-only checks on testnet with a throwaway keeper) |
| Pool keeper (`backend/src/jobs/pools.ts`) | Every 10 minutes, trades each PancakeSwap testnet pool behind a swap batcher back to the oracle price if it is more than 1% off. Batchers cancel a batch whose trade would land more than 3% from the oracle (the sandwich guard), and nobody else trades these testnet pools, so they drift: before this job they were 2 to 7% off and USDC to BNB batches were cancelled. Test tokens are minted; BNB is wrapped from the keeper's tBNB, at most 0.05 per run and never below a 0.35 tBNB floor. The USDC/WBNB pool was also deepened to about 1,051 USDC and 2.40 BNB |

The backend runs in Docker Compose on the team's home server behind Traefik and a Cloudflare Tunnel, at `https://api.snapwallet.xyz`. The same `compose.yaml` runs the web app and the mobile app (services `backend`, `web` and `mobile`). One domain names all three (`WEB_DOMAIN` on the server, `SNAP_DOMAIN` at build time, `wallet-ui/site.ts`); moving to another domain: [SWITCH-DOMAIN.md](SWITCH-DOMAIN.md). Users' swap shares are claimed by the backend, so the app has no manual claim in live mode.

Transactions go out one at a time per key, urgent ones (prices, answers that fill or close, withdrawals) ahead of routine checks. Each step runs even when another fails. All of this is carried over from the earlier keeper.

Abuse limits (security pass, 22 December 2026): below a keeper reserve (`KEEPER_RESERVE_BNB`, 0.1 tBNB by default) only price posts are sent, so nothing anyone can ask the backend to pay for can starve the oracle; the keeper's balance is read at most every 10 s. Request fields are parsed strictly; at most 4 sweeps and relayed withdrawals are checked at once; a sweep that reverts on-chain is never served again for that address; a value transfer whose recipient would burn more than 100,000 gas is refused. A request must arrive whole within 15 s (headers) and 30 s. The pool keeper never accepts less than the oracle price minus 0.5% (the swap reverts instead) and sells at most 0.2 tBNB per rolling day by default (`POOLS_MAX_BNB_PER_DAY`). The activity index holds at most 200,000 transfers by default (`ACTIVITY_MAX_ITEMS`), forgetting the addresses quiet for longest. Dry runs: `backend/scripts/guards-dry-run.ts`, `faucet-dry-run.ts`, `gas-dry-run.ts`.

## 8. Apps

All three apps share one TypeScript core in `utils/` (keys, encryption and decryption, contract addresses and ABIs, protocol adapters, portfolio maths) and one React wallet UI in `wallet-ui/`, which includes the Nym routing (`wallet-ui/nym/`). The UI runs the live core on BNB testnet by default; demo mode (Profile, Advanced, Wallet core) uses sample data and makes no network requests.

| App | State |
|---|---|
| Web (`apps/web`) | Live at `https://snapwallet.xyz`: Next.js standalone build in Docker on the home server, behind Traefik and a Cloudflare Tunnel. Desktop layout |
| Mobile (`apps/mobile`) | Live at `https://m.snapwallet.xyz`: the same wallet UI as an installable PWA, mobile layout. Next.js standalone build in Docker (compose service `mobile`) on the same home server, behind the same Traefik and Cloudflare Tunnel. Its own Zama key mirror is fetched at build time (`apps/web/scripts/mirror-zama-keys.mjs apps/mobile`). Its service worker (`apps/mobile/public/sw.js`) caches only an offline page (`offline.html`) and the logo, shows that page when a page can't load, and reloads once the server answers again; everything else always comes from the network |
| Extension (`apps/ext`) | Chrome MV3 side panel running the same wallet UI and routing (`npx wxt zip`, or load `apps/ext/.output/chrome-mv3` unpacked). Zama's key and CRS are mirrored into the build (`mirror-zama-keys.mjs apps/ext`, a `build:before` hook) and served from the extension's own origin. Website connections: an EIP-1193 provider (`window.ethereum`, also announced through EIP-6963) relayed by the background to the side panel, one sub-wallet per site (`utils/src/live/dapp.ts`), a request sheet (`wallet-ui/connect/`), connected sites in Profile. Each site may have at most 32 requests open and 5 waiting, and a request's params are capped at about 1 MB; the approve button arms after 800 ms. Websites' reads go on a separate client with no batching or multicall. Test page: `apps/ext/test-dapp.html`. Details in [apps/ext/README.md](../apps/ext/README.md) |

| UI feature | State |
|---|---|
| Onboarding and keys | Create (passcode, 12 words, 3-word check), restore, unlock, auto-lock (every time, 5 min, 15 min by default, 1 h, 4 h, 1 day), lock, show phrase, reveal one account's private key behind the passcode, remove wallet |
| Home, Send, Receive, Activity, Portfolio, accounts | Live |
| Sub-wallets: create, fund through the relay, return funds, rules | Live (from Apps, on a public protocol, and in account settings) |
| Receive page: Address (QR code, copy, share), Private (one-time addresses moved into the private balance, section 5.1), Request (payment requests with a QR code and a link) | Live, and in demo mode. Private receive is USDC only, at 0.3 USDC per move (two moves if both public and private USDC arrived); a moving payment advances only while a wallet is open. Demo-mode requests live in memory only |
| Payment links and the Pay page | Live. A link is a web address on the app's own site (`https://snapwallet.xyz/#snap:pay?r=…`; the web app's address, `wallet-ui/site.ts` `WEB_ORIGIN`, from the extension) whose request rides in the URL fragment, which browsers never send to the server. Opening it, or pasting it into Send's recipient field, opens Pay: amount, token, note, who gets it and what is public, under the same spending limits as a private send. Before paying a normal request, the core reads the request on-chain and refuses a link whose payee or token doesn't match it. The amount and note are readable by anyone with the link; on-chain the amount stays hidden and the payer's address shows as the sender |
| Shield page (shield and unshield) and a Home row for public tokens worth shielding | Live for USDC, BNB, NVDA and TSLA. The amount crossing is public both ways; Max keeps 0.01 tBNB for network fees when shielding BNB. The backend releases unshielded tokens within a few minutes; unshielded BNB comes back as WBNB, which the app counts as public BNB |
| Confirmation sheet (clear signing) | Live. The core calls `SnapConfig.confirm` before every signature (`utils/src/confirm.ts`), with the request decoded against the known contracts. A screen passes `ActionOptions.intent` with the planned signatures: the first signature of an action asks once, with the whole plan, and later signatures that match an unused planned step go ahead; anything else asks again. `wallet-ui/ConfirmSheet.tsx` shows a plain title and rows, what is public and what stays private, the signer, the fee, the number of signatures, and Details with the decoded contract call; Confirm arms after 800 ms. Relay withdrawals are pre-confirmed by their deposit's sheet; liquidation protection is confirmed once, when turned on. Website requests use the extension's own sheet. The session's Zama decryption permit is signed without a sheet (it moves nothing). Live-tested on testnet through Nym: exactly one sheet per action (request, pay, private receive move, unshield, shield with two signatures) |
| Address book (`wallet-ui/addressBook.ts`, `AddressBook.tsx`) | Live. Contacts kept in this browser's storage per wallet (keyed by the main address), unencrypted, like bookmarks; used in Send, managed in Profile, removed with the wallet. A mixed-case address whose capitals don't match its checksum is refused, here and in Send |
| Mixnet reconnect bar (`wallet-ui/NetworkBanner.tsx`) | Live. Shown on every screen when the tunnel is down (section 9.2) |
| Buy, then Get test tokens | Live, through the backend faucet (section 7) |
| Private swap, SNAP! perps, SNAP! markets, private stocks | Live |
| Liquidation protection and alerts (`wallet-ui/protection.ts`) | Live for SNAP! perps on the main account. The app places and updates the stops while the wallet is unlocked in an open tab; the keeper enforces them on its own. SnapPerps has no add-margin and no partial close, so protection is a hidden stop-loss at the price where the position's health would reach the chosen level (1.1, 1.2, 1.5 or 2.0), enforced by the keeper's one-bit check; a position already at or below the level is closed; "Top up margin" is shown as not supported. Alerts card on Home and opt-in browser notifications. Sub-wallet positions on public protocols aren't protected automatically: each protocol needs its own `SnapRules` close action |
| Spending limits per account | Main account: per transaction and per day. Sub-wallets: the most it can hold and the most moved in per day. Checked in the app before signing; not enforced on-chain |
| Accountant read access (`utils/src/live/access.ts`) | Live. Zama ACL user-decryption delegation for every confidential token until an end date (7, 30 or 90 days, or a year; at most a year), one ACL multicall to grant or revoke. The accountant reads the shared balances and activity in their own wallet (`access.readAs`, "View an account shared with you") |
| Sub-wallet approvals and revoke (`utils/src/live/approvals.ts`) | Live, in each sub-wallet's settings |
| Public view (`utils/src/live/publicView.ts`) | Live, for each account: which confidential tokens it holds, its public balances, and its transfers from the activity index, with amounts hidden except where the chain makes them public (shields and unshields) |
| Manual swap claim | Not in the live core; hidden in live mode (the backend claims for users) |

Key handling: the recovery phrase is generated in the browser, encrypted with a key derived from the passcode (scrypt, then AES-GCM), and stored in the browser's local storage (the extension's side panel has its own). The unlock key is kept in this tab's session storage only, for the auto-lock time: a reload (or a mixnet reconnect) stays unlocked, but a new tab, a reopened browser or a copy of the browser profile asks for the passcode. Locking or removing the wallet locks every open tab.

Security headers: the web and mobile apps send `frame-ancestors 'none'` and `X-Frame-Options: DENY` (no other site may show the wallet in a frame, where a hidden frame could trick a tap onto Confirm), `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`; the mobile offline page carries the same headers.

Decryption: one signed permit per session, covering the confidential tokens and the native modules; it moves nothing, so it is signed without a confirmation sheet. Zama's large key files are served from our own origin on the web and mobile apps, and from inside the extension (section 9).

## 9. Nym routing

Live in the web app, the mobile app and the extension (as of 22 December 2026), with Zama's multi-threaded encryption running alongside. The code is in `wallet-ui/nym/` (see its [README](../wallet-ui/nym/README.md)) and the rule in `utils/src/routing.ts`; the Nym track's routing report is [ROUTING-REPORT.md](ROUTING-REPORT.md).

### 9.0 The rule: Nym where it protects you

Every request has a route class, fixed where the core makes it (which client or fetch the code uses is its route):

- **public**: names no address of the user (prices, pool reserves, block number, gas price, Zama's public key data, relay events not filtered to one of the user's deposits, token metadata, `/sponsor/info`, `/gas/info`);
- **main**: names the main account (its balances, handles, nonce, transactions, Zama proofs and decryption for it, the gas station for it, the faucet). The main account is the user's public identity, and Zama encrypts its amounts anyway;
- **account**: names one of the user's accounts (sub-wallets, one-time receive addresses) or one of their transactions, tickets or flows, reads and writes alike (the sponsor's `/sponsor/quote` and `/sponsor/execute`, relay withdrawals to an account, receive sweeps, Zama proofs or decryption for an account), plus every call to a third-party app server (Aster, Predict.fun, Flap, Venus), which is only contacted because an account uses the app.

| Network mode | public | main | account | the user's own RPC may carry |
|---|---|---|---|---|
| **Balanced** (default) | direct | direct | Nym | public + main only |
| **Maximum** (the behaviour until 23 December 2026) | Nym | Nym | Nym | public + main only (through Nym) |
| **Fast** | direct | direct | direct | everything ("Your RPC provider can link your accounts to you") |

In every mode: no single request names two of the user's addresses (the one exception, a fee the gas account pays for an account, is asked in the sheet: "The SNAP! server learns that X is yours", and goes on the account route); outside Fast the user's own RPC URL, which carries their API key, never carries an account's request; anything that can't be classified goes through Nym. In the core, the batched `publicClient` is route main (public reads ride its batch), the unbatched `soloClient` and `siteClient` are route account, and module deps carry a fetch per route (`fetch` main, `publicFetch`, `accountFetch`); the mode is read on every request, so a switch applies at once. Account requests start a random 250 to 900 ms apart, account reads wait a few seconds after a main-account transaction, and account balances refresh on their own jittered timer, never in step with the main account's. The Zama SDK owns its fetch, so its relayer requests are classified from the URL and `userAddress` (`relayerRoute`, fail-closed). Existing users who had turned Nym off get Fast; everyone else gets Balanced. `utils/test/routing-balanced.test.ts` drives the core's flows over a recording fetch per route and checks the rule.

### 9.1 What is routed where

Routes below are Balanced's; Maximum sends every one of them through the mixnet, Fast none.

| Flow | Route | How |
|---|---|---|
| BNB testnet RPC: prices, pool reserves, block number, gas price, unfiltered relay events | Direct | The core's main-route viem transport (`fetchFor('public' / 'main')`); the user's own RPC may carry them |
| BNB testnet RPC: the main account's balances, handles, transactions | Direct | The same batched main-route transport |
| BNB testnet RPC: an account's balances, nonce, code, allowances, positions, transactions, relay tickets | Mixnet | The unbatched account-route transport, never the user's own RPC, starts spaced 250 to 900 ms |
| Zama relayer: the main account's input proofs and decryption; public decryption; keys | Direct | `window.fetch` is replaced by the routed fetch, which reads the request's `userAddress` (the Zama SDK calls the global `fetch`) |
| Zama relayer: an account's input proofs and decryption (and anything it can't read) | Mixnet | The same, fail-closed |
| Ethereum Sepolia RPC (Zama key check) | Direct | Public route |
| SNAP! backend: `/sponsor/info`, `/gas/info`, the main account's `/gas/*`, faucet, `/activity/<main>` | Direct | Public or main route |
| SNAP! backend: `/sponsor/quote`, `/sponsor/execute`, `/relay/withdraw`, `/receive/sweep`, a drip to an account, `/activity/<account>` | Mixnet | Account route |
| Third-party app APIs (Aster, Predict.fun, Flap, Venus) | Mixnet | Account route, even for their public data; Balanced's page policy doesn't list those hosts |
| Price quotes, web and mobile | Same origin | The app's own `/api/quotes` route fetches Binance and Yahoo on the server, so no user IP reaches them |
| Price quotes, extension | Mixnet | The extension asks the web app's `/api/quotes` (`wallet-ui/site.ts` `WEB_ORIGIN`) through the mixnet (one request, about 2 s once warm) |
| Zama public key and CRS (~4.6 MB), web and mobile apps | Same origin | Mirrored at build time by `apps/web/scripts/mirror-zama-keys.mjs` (each app's Docker image runs it; the mobile app passes `apps/mobile`); the SDK still checks them against on-chain digests. A file not in the mirror (after a key rotation) goes through the mixnet |
| Zama public key and CRS, extension | Same origin | Mirrored into the extension at build time (`mirror-zama-keys.mjs apps/ext`) and served from `chrome-extension://<id>/zama-keys/`, still checked against on-chain digests. A file not in the mirror goes through the mixnet |
| Websites' reads in the extension (`eth_call`, `eth_getBalance`, …) | Mixnet | Account route. Sent by the side panel on a separate client with no JSON-RPC batching or multicall, so a site's read never shares an HTTP request with the wallet's own. The website itself loads in the browser as usual, so it sees the user's IP |
| IP echo (`api.ipify.org`): tunnel probe and self-test | Mixnet | The direct request in the self-test is expected to be blocked |
| App pages, assets, token logos | Same origin | Our own server; logos are self-hosted rendered PNGs, with no third-party image hosts |
| Nym directory (`validator.nymtech.net`) and entry gateway (`wss:`) | Clearnet | Needed to join the mixnet; they see that you use Nym, not what for |
| Cloudflare's injected analytics beacon (`static.cloudflareinsights.com`) | Clearnet | Not ours: Cloudflare added it in front of the site. Seen in the measurement below. Turned off on 22 December 2026 (a Cloudflare configuration rule, "Disable Real User Monitoring", for all requests); a later check saw only the app's origin and Nym hosts |

### 9.2 How it works

- **Tunnel.** `@nymproject/mix-fetch` 3.1.2 is loaded with a dynamic import in the browser only (about 6.5 MB gzipped), when the live core starts. Some of Nym's exits report ready but forward nothing, so the tunnel counts as ready only after one probe request (to the IP echo service) has come back through it.
- **Routed fetch, no fallback.** `fetchFor(route)` (the core's `SnapConfig.fetchFor`) sends each request direct or through the mixnet by its route class and the mode, decided per request; the global `fetch` (the Zama SDK's) classifies its own requests, fail-closed. A request on a Nym route never falls back to clearnet: if the tunnel is down, it fails. A direct request to a host the page's policy doesn't list (an own RPC saved after load) goes through the mixnet instead. GET requests to a mirrored host are served from the app's own origin.
- **Bypass protection.** In live mode in Maximum, the page adds a meta Content Security Policy, `connect-src 'self' data: blob: https://validator.nymtech.net wss:`; in Balanced the same plus the hosts that may be reached direct (the public BNB nodes, the Sepolia RPC, the Zama relayer and key host, the SNAP! backend, and the user's own RPC when set at load), never a third-party app host. Any direct `fetch`, XHR, `sendBeacon` or `EventSource` to another host is blocked by the browser, including from the Zama SDK's `blob:` workers. `wss:` stays open to any host, because the entry gateway is chosen at run time, so a secure WebSocket is the one direct path the policy doesn't close; neither the wallet's code nor the Zama SDK opens one. A meta policy can only be added, never removed, so a switch to a looser mode (to Fast, or Maximum to Balanced) reloads the page; the wallet stays unlocked.
- **Warm-up.** The first request to a host through the mixnet takes 7 to 23 s, because the exit resolves the host and opens a TLS connection. Once the tunnel is ready, `warmHosts()` sends one cheap request to the BNB RPC, the Sepolia RPC, the Zama relayer and the backend's `/health`, in parallel. At unlock, the core's prewarm starts loading the Zama key.
- **Fewer requests.** The core batches blockchain reads (JSON-RPC batches and Multicall3). Only the main account's reads, and reads that name none of the wallet's addresses, are batched: anything naming a sub-wallet or a one-time receive address (or one of their transactions, or the ACL check behind decrypting its balance) goes in a request of its own, so the RPC provider never gets two of the wallet's addresses in one request. They still leave through the same Nym exit, so timing and the exit's IP address remain a weaker link. Websites' reads in the extension get a third client, also unbatched. Each RPC provider gets 25 s through the mixnet (counted from when the tunnel is ready) and 10 s direct, decided per request, with no retry on the same provider before the next one is tried: once connected a read answers in a few seconds, and a stalled tunnel is caught by the check below, not by waiting. Batching cut a private send from 82 s to 39 s and the perps screen from over 120 s to 24 s.
- **Stall detection.** Nym's client can keep reporting "ready" while its gateway or exit forwards nothing, so every request just waits for its timeout. `routedFetch` reports how each mixnet request ended to `tunnel.ts`; after 3 failures in a row that each took at least 15 s, with nothing answered for 45 s, two check requests go out (the IP echo and the BNB RPC, 20 s each). If neither answers, the tunnel is marked failed and every routed request fails at once instead of waiting. A request still in flight that answers later marks the tunnel ready again (a very slow tunnel can look stalled). Tested by cutting the network: the reconnect bar (next item) showed after 94 s, requests then failed in 1 ms, and the wallet worked again 38 s after the network came back.
- **Reconnect by reload.** mix-fetch sets up its tunnel once per page and can't set it up again. If the tunnel fails, the app reloads the page to get a new one, up to 3 page loads in a row (counted in `sessionStorage`). `wallet-ui/NetworkBanner.tsx` shows a bar on every screen while the tunnel is down, with Reconnect and Not now, and reconnects by itself after a 10 s countdown, unless the user is typing or a transaction or upload is still waiting for its answer (it waits up to 2 minutes for that). Automatic reloads are capped at 3 per 15 minutes, so tunnels that connect, stall and reload can't loop. The Network panel also has Connect and Reconnect buttons.
- **Lazy tunnel (Balanced).** Nothing waits for Nym at load: the tunnel opens in the background a few seconds after Home's first balance, or as soon as an account's request needs it. The old "fast mode" (the main account's proofs direct) is part of Balanced now.
- **Cross-origin isolation.** Pages are served with COOP `same-origin` and COEP `credentialless`, so Zama encrypts multi-threaded. Safari ignores `credentialless` and runs single-threaded, which still works.
- **Network panel and self-test** (Profile): tunnel state and setup time, the exit IP seen by an echo service and that a direct request is blocked, the network mode and the rule, this session's counts of direct and Nym requests per route class (Public, Main account, Accounts), the self-test, latency per kind of request, the recent route log (host, kind, class, route, time, status; never bodies or query strings) and "Copy routing report".

### 9.3 Extension specifics

The Chrome MV3 side panel runs the same code. Checked in Chrome for Testing with the unpacked build:
- mix-fetch's worker is inlined and started from a `blob:` URL, and its WebAssembly is compiled from an inlined copy, so the manifest needs `'wasm-unsafe-eval'` and nothing else. Chrome exempts `blob:chrome-extension://` workers from the extension's `script-src` and `worker-src`.
- The `connect-src` policy is the same meta tag as on the web, not a manifest entry: a manifest policy would apply in every mode, including demo mode and Fast. Chrome enforces the meta tag on the side panel and on the `blob:` workers it starts.
- Prices come from the web app's `/api/quotes` (`https://snapwallet.xyz/api/quotes` with the default domain) through the mixnet, because about 20 direct price requests per poll each timed out through the mixnet.
- Zama's key and CRS ship inside the extension (mirrored at build time) and are read from its own origin, which the lock's `connect-src 'self'` allows, so the first encryption no longer waits for a download through the mixnet.
- Websites connect through one sub-wallet per site; see section 8 and [apps/ext/README.md](../apps/ext/README.md). Every website can detect that the extension is installed (it injects a provider into every page, like any wallet extension).

### 9.4 Measured

On the public site, 22 December 2026, headless Chromium, a cold tunnel on each run:

| What | Time |
|---|---|
| Tunnel ready after page load | 17.7 to 34.7 s (connect about 11.5 s; first request 5.8 to 22.7 s) |
| Test-token claim | 14 to 29 s (4 steps); the private balance shows the tokens 20 to 29 s later |
| Private send of 1 USDC | 39 s (82 s before batching); about 30 s of it is encrypting the amount and uploading the proof |
| Private swap, 10 USDC to BNB | 43 s to encrypt and join the batch; BNB received 110 s after that (0.02259 BNB, oracle 0.0228) |
| Perps screen ready | 24 s (over 120 s before batching) |
| Perps: 10 USDC long opened and filled | about 236 s, including the keeper's fill |

Self-test: IP comparison passed (the echo service saw a Nym exit, 148.113.172.80 or 128.127.180.150; the direct request was blocked by the CSP) and the bypass check passed (direct RPC blocked; the same request through the mixnet returned a block in 2.9 s). Latency per request, before batching: blockchain median 5.6 s, p90 38.0 s (108 requests); Zama key check median 1.0 s; backend median 1.6 s; Zama relayer 0.9 s; IP echo 2.5 s. Besides the app's own origin, the browser connected directly only to `validator.nymtech.net` and one `wss:` Nym gateway, plus Cloudflare's injected analytics beacon, since turned off (section 9.1).

From the earlier spike (21 December, mixnet vs direct): blockchain read 0.7 s vs 0.18 s; public decryption 4.1 s vs 3.1 s; encryption with proof upload 35 s vs 3.8 s.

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

The original plan, kept for reference. As of 22 December the contracts, backend, wallet core, Nym routing, onboarding and live mode are already done; see [job.md](job.md) for what is left.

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
| Nym tunnel unreliability and slow encryption uploads | Probe and reconnect by reload; stall detection with a reconnect bar and automatic reconnect when safe; warm-up; batched reads; progress UI; Balanced mode (only accounts' requests wait for Nym) |
| Testnet pools drift from the oracle, so swap batches cancel | Pool keeper re-pegs them every 10 minutes (section 7) |
| Scope for one person in 3.5 weeks | Cut order above; prototypes reused |

## 13. Path to mainnet
- Zama protocol on BNB mainnet (planned Q1 2027), with official confidential USDT.
- Adapters for Aster, Venus, Lista DAO, Predict Fun, SOFA, bStocks and Four.meme.
- Sponsored sub-wallet transactions on mainnet (a paymaster budget per user, and an ERC-1271 `isValidSignature` on `SnapSubAccount` so delegated accounts can sign orders for exchanges that check contract signers).
- Passkeys instead of a passcode-encrypted phrase.
- An audit of the relay, batcher and modules.
