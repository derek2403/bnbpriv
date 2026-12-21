# Quiet Wallet: architecture and build plan

Companion to [SPEC.md](SPEC.md), which says what the product does. This document says how it is built. Status: draft, 21 December 2026, revised after an independent design review (section 13 lists what changed).

Targets: Zama track (main) and Nym track, both on BNB Smart Chain testnet (chain 97).

## 1. System overview

```mermaid
flowchart LR
    subgraph Browser["Quiet app (browser)"]
        UI[Screens]
        ACC[Built-in account<br/>key encrypted with passcode]
        SITE[Site wallets<br/>one key per site]
        FHE[Zama SDK<br/>encrypt / decrypt]
        NYM[Nym mix-fetch tunnel]
    end
    subgraph Chain["BNB testnet"]
        F[VaultFactory]
        V[QuietVault<br/>one per user]
        T[Confidential tokens<br/>cUSDCMock, cWBNB, cNVDA, cTSLA]
        B[SwapBatchers<br/>one per pair and direction]
        PS[PancakeSwap V2]
        PR[PaymentRequests]
        PF[PriceFeed]
        Z[Zama FHEVM<br/>ACL, coprocessor, KMS]
    end
    K[Keeper service]
    D[Site the user connects to]

    UI --> ACC --> NYM
    FHE --> NYM
    NYM -->|RPC, Zama relayer, prices| Chain
    SITE -->|WalletConnect| D
    F --> V
    V --> T
    V --> B --> PS
    V --> PR
    K -->|prices, checks, batches, releases| Chain
    K --> NYM
    Chain --- Z
```

Three parts:
- **Contracts** hold the money and enforce the rules on encrypted state.
- **The keeper** does the timed and decryption-dependent work: prices, rule checks, swap batches, delayed releases, unwrap finalization.
- **The app** holds the user's keys, encrypts inputs, decrypts the user's own data, and routes all its traffic through Nym.

## 2. Key decisions

| Decision | Choice | Why |
|---|---|---|
| Where the money lives | **One vault contract per user** (EIP-1167 clone), holding ERC-7984 tokens | Funds are segregated; every outflow goes through the vault's rules; each vault joins OpenZeppelin's batcher as its own depositor, so we reuse its accounting |
| Who controls the vault | A **built-in account**: a spend key plus separate viewing keys, created in the browser and encrypted with the user's PINs (section 5.1) | Lets every request go through Nym, and keeps duress undetectable; MetaMask can be connected instead, with weaker network privacy |
| Gas | The keeper **drips test BNB** to new accounts and site wallets | Simplest on testnet. A gasless relayer is the mainnet path (section 12) |
| Dollars | Zama's official **cUSDCMock** | Uses the real confidential token on BNB testnet |
| Other assets | Our own ERC-7984 wrappers (OpenZeppelin 0.5.3) around **WBNB** (the real testnet WBNB) and test **NVDA** and **TSLA** ERC-20s | No confidential versions exist on testnet |
| Swaps | **PancakeSwap V2** on testnet, through a **fork of OpenZeppelin's `BatcherConfidential`** | Real AMM. The fork only relaxes the ERC-165 check that Zama's wrapper fails (it reports an older interface ID but has the same functions) |
| Reading the vault's balances | The vault **delegates its decryption rights for each token contract** to a **viewing key**, not to the spend key (`FHE.delegateUserDecryptions`) | Token balances belong to the vault address. Keeping read access off the spend key means a coerced spend key reveals nothing (section 3.2) |
| Activity history | Kept **on-chain in the vault** as a list of records | Public BNB testnet RPCs limit log queries; reading a list is simple and works through Nym |
| Rule changes | **Delayed 24 hours**, and the guardian can veto. New site allowances count as rule changes. Freezing is always immediate. The owner has a **7-day path** the guardian cannot veto | A thief with the key must not be able to switch the rules off, and a bad or absent guardian must not trap the owner |
| One spending budget | Every way money leaves the vault (send, pay, swap, site top-up, unshield, rule-triggered swap) goes through **one internal outflow function** with one daily instant budget and the frozen/decoy logic | The review found a thief could skip the limits through a site wallet |

## 3. Contracts

All contracts use `@fhevm/solidity` 0.14.9 with the BNB coprocessor configuration, and OpenZeppelin Contracts and Confidential Contracts 0.5.3. Patterns carried over from the exchange in this repository, with its tests and security fixes:
- **No reverts on encrypted conditions:** a rule broken in secret turns the amount into zero.
- **One-bit checks:** the contract computes an encrypted yes/no, only that bit is decrypted, and the KMS-signed answer is verified on-chain. Only the latest check counts, and answers expire.

### 3.1 `VaultFactory`
- `createVault(guardian, viewingKey)` deploys a clone for `msg.sender` at an address derived from the owner (`cloneDeterministic`), so nobody can create a user's vault first with their own guardian. Clones skip constructors, so `initialize` sets the Zama coprocessor configuration itself.
- `isVault(address)` lets other contracts (payment requests) check that a caller is a real vault.
- `vaultOf(owner)` for lookups.

### 3.2 `QuietVault`

**State.** Public values are plain; encrypted values are `euint64` or `ebool`.

| Field | Type | Notes |
|---|---|---|
| `owner` (spend key), `viewer` (viewing key), `guardian` | address | Public |
| `frozen` | `ebool` | Readable by owner and guardian |
| `duressPin` | `euint64` | Hash of the PIN, computed in the browser, then encrypted |
| `decoyAllowance` | `euint64` | What a duress session may still send |
| `sessionDuress` | `ebool` | Result of the last unlock; readable by owner only |
| `instantLimit[token]`, `spentToday[token]` | `euint64` | Daily instant limit and what is used; the day number is public |
| `sites[site]` | struct | `token`, encrypted `capRemaining`, encrypted `locked`, public `expiry` |
| `held[id]` | struct | `token`, `to`, encrypted `amount`, public `releaseAt`, `cancelled`, `released` |
| `rules[id]` | struct | Price rule: `market`, encrypted `trigger`, encrypted `above` (fire above or below the trigger), encrypted `amount`, public status (active or fired), `lastCheckId` |
| `pendingChange[id]` | struct | A rule change waiting 24 hours |
| `activity[]` | records | Type, token, counterparty, amount handle, time |

**Functions.** Every outflow goes through one internal function, `_outflow(token, amount)`:
- `allowed = frozen ? min(amount, decoyAllowance) : amount`, and while frozen `decoyAllowance -= allowed`, so a duress session can never send more than the decoy in total.
- `remaining = spentToday <= instantLimit ? instantLimit - spentToday : 0` (clamped, so lowering the limit can't wrap around).
- **All or nothing:** `instant = allowed <= remaining ? allowed : 0`, and `held = allowed - instant`. A recipient therefore learns only that a payment was delayed, never the limit.
- `spentToday += instant`, using the amount the token actually transferred.

| Function | Caller | What it does |
|---|---|---|
| `beginSession(pin)` | Spend key, at each app unlock | `isDuress = (pin == duressPin)`; `frozen |= isDuress`. Readable by nobody but the vault and, for `frozen`, the guardian. The app does not wait for it (section 5.1). |
| `send(token, to, amount)` | Owner | `_outflow`; transfers the instant part now; **always** writes a held record for the rest, even when zero, releasing after 24 hours |
| `release(ids[])` | Anyone, after `releaseAt` | Transfers `frozen ? 0 : amount` per record; a frozen vault keeps the amount in the record, still cancellable. The public transaction looks the same either way. |
| `cancelHeld(id)` | Owner or guardian, before release | Cancels; the amount stays in the vault |
| `grantSite(site, token, cap, expiry)` | Owner, as a 24-hour delayed change unless the cap is within the remaining instant budget | Creates a site allowance with an encrypted cap |
| `topUpSite(token, amount)` | The site wallet | `ok = amount <= capRemaining AND NOT locked AND now < expiry`; `_outflow(ok ? amount : 0)`; `locked |= NOT ok`. Sends the result as a **confidential transfer** to the site wallet, so a refusal is an encrypted zero only the site wallet's key can read. The app unwraps in the site wallet only what a transaction needs. |
| `unshield(token, to, amount)` | Owner | `_outflow`, all or nothing (held unshields release later), then unwrap |
| `swap(fromToken, toToken, amount)` | Owner | `_outflow`, then `confidentialTransferAndCall` into an allowlisted batcher |
| `claimSwap(batcher, batchId)` / `quitSwap(batcher, batchId)` | Anyone (the keeper) | Claims a finished batch, or takes the deposit back from a cancelled one. Only allowlisted batchers; each batch is recorded once. |
| `addRule(market, above, trigger, amount)` / `removeRule(id)` | Owner | Hidden price rules; direction encrypted |
| `requestRuleCheck(id)` / `finalizeRuleCheck(checkId, yes, proof)` | Keeper | One-bit check on `above ? price >= trigger : price <= trigger`. On yes, an active rule fires once (status becomes fired) and goes through `_outflow` into a batch. Only the latest check counts. |
| `pay(requestId, token, amount)` | Owner | `_outflow`, then `confidentialTransferAndCall` into `PaymentRequests` with the request ID |
| `freeze()` | Owner or guardian | Sets `frozen` immediately |
| `proposeChange(...)` / `applyChange(id)` / `vetoChange(id)` | Owner; anyone after the delay; guardian | One generic public change type, with encrypted contents: PIN, decoy, limits, new site allowances, guardian, unfreeze, accountant. 24 hours with guardian veto, or 7 days without (the owner's escape from a bad guardian). |
| `rotateOwner(newOwner, newViewer)` | Guardian, applied after 48 hours | Recovery after theft. Revokes the old keys' delegations and re-delegates to the new viewing key. |
| `grantAccountant(account, expiry)` | Owner, as a delayed change | Delegates the token contexts with `FHE.delegateUserDecryptions(account, tokens, expiry)`. Vault-stored values the accountant may see (limits, held amounts, caps, triggers) live in a companion `VaultLedger` contract, delegated the same way; duress state never does. |

**Duress details.**
- **Separate keys.** The browser stores two blobs of the same size, one encrypted under each PIN. Both contain the spend key. The normal blob also holds the **real viewing key**; the duress blob holds a **decoy viewing key** that can read only a decoy balance the vault keeps. The app knows from which blob opened whether it is in duress, instantly, with nothing on-chain to wait for.
- **The spend key can't read duress state.** `duressPin` is readable by nobody (the vault only). `frozen` is readable by the vault and the guardian only. So a robber who extracts the spend key still can't decrypt whether the vault is frozen or how much it really holds.
- `beginSession` still runs in the background on every unlock, so a duress unlock and a normal unlock produce the same transaction.
- During duress, every outflow is capped by a decoy allowance that shrinks with each send, and refusals are encrypted zeros, not public ones.
- **Stated limit:** the decoy is believable only if the vault's public history (amounts shielded in) doesn't contradict it. The app recommends receiving confidential transfers rather than shielding large amounts, and shows public inflow next to the decoy setting.

**Who can decrypt what (access control).**

| Value | Vault | Spend key | Real viewing key | Decoy viewing key | Guardian | Accountant |
|---|---|---|---|---|---|---|
| Token balances of the vault | Yes (holder) | No | Through delegation | No | No | Through delegation, until expiry |
| Decoy balance | Yes | No | Yes | Yes | No | No |
| `frozen` | Yes | No | No | No | Yes | No |
| `duressPin`, `decoyAllowance` | Yes | No | No | No | No | No |
| Limits, held amounts, site caps and locks, rule triggers and directions | Yes (in `VaultLedger`) | No | Yes | No | Held amounts only | Through delegation, until expiry |

### 3.3 Confidential tokens
| Token | Underlying | Contract |
|---|---|---|
| cUSDCMock | USDCMock | Zama's official `ConfidentialWrapper` at `0xbD875FBC6048461f703691793049Da082CeF9e78` |
| cWBNB | Testnet WBNB `0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd` | Ours, OpenZeppelin `ERC7984ERC20Wrapper` |
| cNVDA, cTSLA | Our test ERC-20s, labelled as test tokens | Ours, OpenZeppelin `ERC7984ERC20Wrapper` |

Privacy note: Zama's official wrapper has an owner (Zama's DAO) that can add **observers with decryption access to all balances**, a compliance feature. This is stated in the README's privacy model.

### 3.4 `SwapBatcher`
- A fork of OpenZeppelin's `BatcherConfidential` (MIT). Changes:
  - the ERC-165 wrapper check accepts Zama's wrapper;
  - `dispatchBatch` and `dispatchBatchCallback` are **keeper-only**, so nobody can dispatch a lone user's batch or sandwich the swap around the callback;
  - `_executeRoute` checks that the pool's price agrees with the oracle within a tight band, calls PancakeSwap V2's `swapExactTokensForTokens` with a minimum output, and returns **Cancel** instead of reverting if anything fails, so a batch can never get stuck;
  - `quitFor(batchId, account)` returns a cancelled batch's deposits to each vault.
- One batcher per pair and direction: USDC to WBNB, WBNB to USDC, USDC to NVDA, and so on.
- Lifecycle: vaults join a batch; the keeper calls `dispatchBatch` when a batch has deposits and is old enough, decrypts the batch total, calls `dispatchBatchCallback` (which swaps on PancakeSwap), then claims for each vault.
- **Noise deposit, inside the dispatch.** In the same transaction that dispatches, the batcher adds `FHE.randEuint64(B)` (B a fixed power of two) from a reserve it holds itself. The noise handle and the reserve are readable by nobody but the batcher: no key, including the keeper's, can decrypt them. So the public total never equals one user's amount, and the operator can't subtract the noise. The reserve is topped up with public wraps; a batch is not dispatched if the reserve is below B.
- **Stated limit:** with one user, the public total still bounds that user's amount within B.

### 3.5 `PaymentRequests`
- `create(amount)` by the payee, with the expected amount encrypted. Returns a request ID, shared as a link or QR code.
- Payment arrives as `confidentialTransferAndCall` from the payer's vault with the request ID. The contract accepts only allowlisted tokens and real vaults (`factory.isVault`), uses the amount the token itself reports, adds it to the encrypted paid total, forwards the money to the payee, and computes `paidInFull = paid >= expected`, readable by payee and payer.
- A delayed (held) part is reported only when it is released, so "paid in full" never counts money that hasn't arrived. The payee sees "received" and "pending" separately.

### 3.6 `PriceFeed`
Reused from the exchange: rounds of prices per market, posted by the keeper.

### 3.7 PancakeSwap pools (testnet)
Created through the PancakeSwap V2 factory (`0x6725F303b657a9451d8BA641348b6761A6CC7a17`) and router (`0xD99D1c33F9fC3444f8101754aBC46c52416550D1`): USDCMock against WBNB, NVDA and TSLA. Seeded by the deployer. The keeper trades small amounts against them to keep their prices near the oracle.

### 3.8 Compute budget
Zama limits each transaction to 20M HCU in total and 5M in depth. Rough estimates from the exchange's measured operation costs:

| Function | Estimated HCU | Notes |
|---|---|---|
| `send` | ~2M | Recomputed from Zama's price table by the review |
| `topUpSite` | ~2M | Cap check, lock update, `_outflow`, confidential transfer |
| `beginSession` | ~0.3M | One comparison and two boolean updates |
| `swap`, `finalizeRuleCheck` (yes) | ~2.5M | `_outflow` plus batch join |
| Batch join | ~2.1–2.6M | Corrected upward by the review |

Every function gets a measured test like the exchange's existing compute-limit test.

## 4. Keeper service

Reused from the exchange (priority lanes for transactions, independent steps, routed through Nym in Node) and extended:

| Job | Frequency | Lane |
|---|---|---|
| Post oracle prices (Hyperliquid for BNB, NVDA, TSLA) | On move or every 60 s | Urgent |
| Price rule checks | Once per new price per rule, rate-limited | Routine |
| Dispatch swap batches, with the house deposit; finalize; claim | When a batch has deposits and is 30 to 60 s old | Urgent |
| Release held sends | When `releaseAt` passes, many per transaction (`release(ids[])`), with a per-vault budget | Own lane, below urgent |
| Finalize unwraps (site top-ups) | As requested | Urgent |
| Rebalance PancakeSwap test pools | Every few minutes | Routine |
| Drip test BNB to new vaults and site wallets | When the factory or a site grant emits an event, rate-limited; no HTTP request from the user, so no IP is tied to addresses | Routine |

It holds three keys, each in `.env` on the server: the keeper key, the house vault owner key, and the faucet key.

## 5. App

### 5.1 Built-in account
- Keys created in the browser: one spend key, one real viewing key, one decoy viewing key. They are stored as two blobs of equal size, each encrypted with a key derived from one PIN (scrypt, then AES-GCM), in IndexedDB.
- Unlock: whichever blob the PIN opens decides the view, at once. `beginSession` is sent in the background in both cases.
- At setup the app asks the user to export a recovery key and choose a guardian; recovery uses `rotateOwner` (section 3.2).
- MetaMask can be connected instead, with a warning that its own network calls are not routed through Nym and that duress mode needs the built-in account.

### 5.2 Site wallets and WalletConnect
- Each site wallet is a fresh key, stored like the main key.
- The app acts as a **wallet** on WalletConnect (Reown WalletKit). The user scans a site's WalletConnect QR code or pastes its link, and Quiet connects the site wallet for that site.
- Requests from the site (transactions, signatures) are shown to the user with the site wallet's balance. If a transaction needs more funds, Quiet asks the vault for a top-up within the secret cap.
- Requires a **Reown project ID**, which needs a free Reown account (Derek's action). WalletConnect's relay uses WebSockets, which mix-fetch does not carry; it is listed in the Nym report as a clearnet exception. Each site wallet gets its own WalletConnect client with separate storage, so the relay can't link site wallets to each other.
- We build a **demo drainer site** ("Free Airdrop"), clearly labelled, for the demo.

### 5.3 Decryption
- The user signs one permit per session. Vault-held token balances are decrypted with delegated user decryption (the vault is the delegator). Values in the vault's own storage are decrypted directly.
- Zama's large key files are served from our own origin (section 6).

### 5.4 Screens
Home, Send and Receive, Swap, Connect to a site, Rules, Activity, Settings (guardian, accountant access, network panel, public view). Mobile-first, with the dark design language of the current app.

## 6. Nym routing

| Flow | Route | How |
|---|---|---|
| BNB testnet RPC (reads and the built-in account's transactions) | Mixnet | viem `http` transport with `fetchFn: routedFetch` |
| Zama relayer (input proofs, user and public decryption) | Mixnet | `window.fetch` replaced by `routedFetch`, because the Zama SDK calls the global `fetch` |
| Price data (Hyperliquid) | Mixnet | `routedFetch` |
| Keeper traffic | Mixnet | Same package in Node |
| Zama public key and parameters (~4.6 MB) | Same origin | Mirrored on our server; the SDK checks them against on-chain digests |
| Ethereum Sepolia RPC (key check) | Mixnet | `routedFetch` |
| The site the user connects to | Not covered | Nym hides the IP from RPCs and Zama, not from the site itself, which loads in the user's browser |
| App pages and assets | Same origin, clearnet | Identical public files for every visitor |
| Nym directory and entry gateway | Clearnet by design | The gateway sees the IP but not the destination |
| WalletConnect relay | Clearnet exception | WebSockets are not carried by mix-fetch |
| MetaMask, if used | Clearnet exception | MetaMask makes its own calls |

- `routedFetch` fails closed: it never falls back to a direct connection.
- A Content Security Policy blocks direct connections to the routed hosts. The Network panel runs a self-test that tries one and shows it blocked.
- The Network panel shows the echo service's view of the IP with and without the mixnet, tunnel state, and latency per flow, which become the routing report.
- `@nymproject/mix-fetch` 3.1.2 is pinned and loaded with a dynamic import, client-side only. Reads are batched and polled less often, since each round trip costs 0.6 to 1.3 s.

## 7. Privacy model summary

Public: addresses (owner, vault, site wallets, guardian), which contracts are called and when, prices, batch totals and PancakeSwap trades, amounts that cross the public boundary (shield, unshield, site top-ups), that a rule fired and at what price, held-send release times.

Encrypted: every balance, send amount, limit, site cap, lock, PIN, frozen flag, decoy allowance, rule trigger and amount, swap amount per user, and "paid in full".

Also public: unlock times (one `beginSession` per unlock), guardian, viewing-key and accountant addresses with expiry dates, and access-control and delegation events.

Leaks we state:
- **Observers of Zama's official cUSDC** can decrypt every cUSDC balance and transfer, including per-user swap amounts and held splits. Before the demo we read `observers()` on the token and say whether the list is empty.
- **Unwrapped amounts:** what a site wallet unwraps to use on a site is public, as is its link to the vault.
- **Recipients learn delays:** a recipient sees whether a payment was delayed (one bit), not the limit.
- **Price rules** reveal their direction and approximate trigger once they fire.
- **Batches with one user** reveal that user's amount to within the noise bound B.
- **Duress** is credible only if public inflows to the vault don't contradict the decoy.

## 8. Repository layout

| Path | Contents |
|---|---|
| `contracts/` | New contracts and tests. The exchange contracts move to `contracts/legacy/`, and the current state is tagged `blindspot-exchange` in git. |
| `keeper/` | Extended keeper |
| `app/` | New screens; the exchange UI is retired |
| `docs/` | SPEC, ARCHITECTURE, and later the Nym routing report and threat model |

## 9. Testing

| Level | What | Tools |
|---|---|---|
| Contract unit tests | Every function, including each "rule broken in secret gives zero" case, duress and decoy, delayed sends, site caps and locks, rule checks with expired and replayed proofs | Hardhat 3 with Zama's mock FHEVM, as in the exchange |
| Swap integration | Batcher with real Uniswap V2 contracts deployed locally (PancakeSwap V2 is a fork with the same interface) | Hardhat |
| Compute limits | Measured HCU for every function | Zama's Hardhat plugin |
| Keeper | End-to-end on a local chain | Local node plus keeper |
| Testnet | Scripted end-to-end runs: shield, send, held release, site top-up, duress, swap through PancakeSwap | Node scripts |
| App | Browser journeys, including the duress and drainer demos | Playwright, as used for the exchange |
| Nym | Tunnel setup rate, routed versus direct IP, bypass test, latency | Network panel and a Node script |
| Security | Independent adversarial review of contracts and keeper before submission | Review agents, as done for the exchange |

## 10. Build plan

| Dates | Milestone | Done when |
|---|---|---|
| 22 Dec | Zama office hours. Spike: Nym tunnel and Zama SDK together in the browser under the app's COOP/COEP headers. Spike: forked batcher against cUSDCMock on testnet. | Both spikes work, or the plan is adjusted |
| 22–27 Dec | `VaultFactory`, `QuietVault` (send, held, duress, sessions, freeze, rule-change delay, site allowances), token wrappers | Unit tests pass; HCU measured |
| 28 Dec–1 Jan | `SwapBatcher` with PancakeSwap, house deposit, price rules, `PaymentRequests`; testnet deployment and pools | Testnet script swaps through PancakeSwap from a vault |
| 2–6 Jan | Keeper jobs; app: built-in account, Home, Send and Receive, Swap, Rules, Activity | Full flow works in the browser on testnet |
| 5–8 Jan | Site wallets with WalletConnect; demo drainer site | The drainer demo works end to end |
| 7–11 Jan | Nym routing, Network panel, routing report | Report has all four required parts |
| 12–14 Jan | Security review and fixes, accountant view, polish, README | Review findings fixed or documented |
| 15 Jan | Video, X thread, submission | Submitted |

Cut order if late: accountant view, payment requests, price rules. Not cut: vault with duress, held sends and site caps; private swaps; Nym.

## 11. Risks

| Risk | Mitigation |
|---|---|
| Nym tunnel fails to open (2 of 3 tries in the check) | Status and reconnect in the app; pinned exit node for the demo; ask Nym at their office hours |
| Forked batcher misbehaves with Zama's wrapper | Spike on 22 December; fallback is our own wrapper of USDCMock for swaps |
| Duress has a hole an attacker could see | Written threat model; dedicated tests; review |
| Scope for one person in 3.5 weeks | Cut order above; keeper and UI patterns reused from the exchange |
| Testnet RPC limits and the 0.1 gwei gas floor | Keeper already pays twice the quote and uses priority lanes |
| WalletConnect needs a Reown project ID | Derek creates a free Reown account early |

## 12. Path to mainnet
- Zama protocol on BNB mainnet, planned for Q1 2027, with official confidential USDT.
- A gasless relayer, so users need no BNB.
- Passkeys or a hardware-backed key instead of a passcode-encrypted browser key.
- An audit of the vault and batcher.
- Real tokenized assets (for example bStocks) as the swap targets, and deeper PancakeSwap liquidity.
- A browser extension for one-click Safe Connect.

## 13. Changes from the design review

An independent review (three reviewers on feasibility, security and privacy, each checked by a verifier against Zama's and OpenZeppelin's code) confirmed these problems in the first draft. All are fixed above.

| Severity | Problem in the first draft | Fix |
|---|---|---|
| Blocker | A thief with the key could grant a huge site allowance and drain the vault at once, skipping the daily limit and the 24-hour hold | One `_outflow` budget for every outflow; new site allowances are delayed changes |
| Blocker | The duress PIN unlocked a key that could decrypt the freeze flag, the PIN hash and the real balance | Separate spend and viewing keys; duress state readable by nobody but the vault and guardian |
| High | The decoy allowance never shrank, so a robber could take it repeatedly | It shrinks with every send while frozen |
| High | Anyone could dispatch a one-user swap batch before the noise was added, and the keeper could decrypt the noise | Keeper-only dispatch; noise added inside the dispatch from a reserve nobody can decrypt |
| High | Swap deposits could be stuck forever if PancakeSwap reverted | Route returns Cancel instead of reverting; `quitFor` and `quitSwap` return deposits |
| High | Swaps could be sandwiched around the public callback | Keeper-only callback; pool price must match the oracle within a band |
| High | No recovery after theft; a bad guardian could trap the owner | `rotateOwner` by the guardian after 48 hours; the owner's 7-day path the guardian cannot veto |
| High | Anyone could create a user's vault first with their own guardian | Vault created for `msg.sender` at a deterministic address |
| High | "Always write a held record" did not hide delays from recipients | All-or-nothing split; recipients learn one bit; wording corrected |
| Medium | "Paid in full" could be faked, and counted held money | Payments arrive through the token's own transfer-and-call; held parts count on release |
| Medium | The accountant view as designed would revert (a contract can't delegate its own context) | Token contexts delegated; vault values moved to a companion ledger contract |
| Medium | Freezing did not stop held sends already queued | Release sends zero while frozen and keeps the amount |
| Medium | A price rule could fire on every round and spend everything; take-profit and buy-the-dip couldn't be expressed | Rules fire once; direction encrypted |
| Medium | Several things revealed a duress freeze publicly | Refusals are encrypted zeros; one generic change type |
| Medium | Faucet requests tied the user's IP to their addresses | The keeper drips on-chain events; no HTTP request |
| Medium | cUSDC observers see transfers too, not just balances | Disclosed |
| Low | Lowering the limit mid-day wrapped around and removed it | Clamped |
| Low | Compute estimates for batch joins were low | Corrected; every function still gets a measured test |
