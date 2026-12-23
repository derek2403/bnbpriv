# @snap/utils

The SNAP! wallet core, shared by the web app, the mobile app and the extension. The full API, with comments, is in [src/api.ts](src/api.ts).

## Use it in an app

Add `"@snap/utils": "*"` to the app's dependencies, then:

```ts
import { createSnap, formatAmount, parseAmount } from '@snap/utils';

const snap = createSnap({
  mode: 'live',                 // or 'mock' for the demo
  fetchFor,                     // (route) => fetch: wallet-ui/nym's routed fetch, direct or Nym per request
  networkMode: () => mode,      // 'balanced' (default), 'maximum' or 'fast'; read on every request
  networkReady: (route) => …,   // resolves once requests on `route` can leave (the Nym tunnel, for a Nym route)
  storage: indexedDbStore,      // any { get, set, delete } store; memoryStore() by default
});

await snap.keys.create('a long passcode');            // { phrase, address }; at least 8 characters
const balances = await snap.balances.private();       // [{ asset: 'USDC', amount: 2450250000n, usd: 2450.25 }, …]
await snap.payments.send('USDC', to, parseAmount('12.5'), {
  onProgress: ({ step, detail }) => setStatus(step, detail), // encrypting → signing → sending → confirming
});
formatAmount(balances[0].amount);                     // "2,450.25"
```

## Modes

- **mock**: an in-memory wallet with sample balances, positions, sub-wallets and activity. Actions change the state, and slow steps (encryption, swap batches, relay transfers) take realistic time. `mockSpeed: 0` makes everything instant.
- **live**: BNB testnet. Areas not connected yet throw `NotLiveYetError`.

Keys are real in both modes: the recovery phrase is generated on the device and stored encrypted with the passcode (scrypt and AES-GCM). Sub-wallet and receive addresses are derived from it, so they're the same in both modes.

## Network privacy (live)

"Nym where it protects you." Every request the core makes has a **route class** ([src/routing.ts](src/routing.ts)), fixed by the client or fetch it is made with:

- `public`: names no address of the user: prices, pool reserves, block number, gas price, Zama's public key data, relay events not filtered to one of the user's deposits, token metadata, `/sponsor/info`, `/gas/info`.
- `main`: names the main account (or a third party the main account looks at): its balances, handles, nonce, transactions, Zama proofs and decryption for it, `/gas/account|topup|advance`, a drip to it, the faucet. The main account is the user's public identity, and Zama encrypts its amounts anyway.
- `account`: names one of the user's accounts (sub-wallets, receive addresses) or one of their transactions, tickets or flows, reads and writes alike: balances, nonce, code, allowances, positions, `/sponsor/quote` and `/sponsor/execute`, `/relay/withdraw`, `/receive/sweep`, a drip to an account, Zama proofs or decryption for an account. Also every call to a third-party app server (Aster, Predict.fun, Flap, Venus): they are only contacted because an account uses the app.

| mode | public | main | account | the user's own RPC may carry |
|---|---|---|---|---|
| **Balanced** (default) | direct | direct | Nym | public + main only |
| **Maximum** | Nym | Nym | Nym | public + main only (through Nym) |
| **Fast** | direct | direct | direct | everything |

In every mode no single request names two of the user's addresses (the one exception, a fee the gas account pays for an account, is asked in the sheet and goes on the account route), and outside Fast the user's own RPC URL (it carries their API key) never carries an account's request. Anything that can't be classified goes through Nym.

In the core: `publicClient` (batched) is route main and carries public reads too; `soloClient`, `soloTransport` and the websites' `siteClient` (unbatched) are route account, and their requests start a random 250 to 900 ms apart (`accountSpacingMs`; none in Fast); module deps carry `fetch` (main), `publicFetch` and `accountFetch`; a protocol adapter's `ctx.client`, `ctx.fetch` and `ctx.json` are account, `ctx.sharedClient` public. A read made inside an account's action that picks out a specific relay, bucket or deposit goes on the account route (block number and gas price stay public). `SnapConfig.fetchFor(route)` decides direct or Nym on every request and `networkMode` is read on every request, so a switch applies at once; with only `fetch` set (scripts, tests) everything goes through it. The Zama SDK uses the global fetch: the apps' routed fetch classifies its relayer requests (`relayerRoute`: by `userAddress`, fail-closed). Tests: `test/routing.test.ts` (the rules), `test/routing-balanced.test.ts` (the core's flows over a recording fetch per route).

## Keys and local records

- Passcodes need at least 8 characters (`create`, `restore`, `changePasscode`); a short one could be brute-forced from a copy of the device's storage.
- `create` and `restore` refuse to replace a stored wallet. Make sure its recovery phrase is backed up, call `keys.forget()`, then create or restore.
- In live mode the wallet keeps local records: relay transfers, the relay voucher counter, sub-wallet names, receive addresses, requests, swaps and rules. They say which addresses and deposits are yours, so they are encrypted at rest (AES-GCM, under a key derived from the unlocked phrase) and `keys.forget()` deletes them, even while locked.

## Restoring a wallet (live)

`keys.restore` scans the chain before it resolves: sub-wallets and receive addresses are checked in order until 5 unused ones in a row (used means it sent or authorized a transaction, has code, holds any token, or used the relay), and the relay voucher counter moves past every deposit the wallet's addresses made. So no one-time address and no voucher secret is reused. If the scan fails (network trouble), the restore still succeeds and the scan runs again before the next transfer, sub-wallet or receive address.

Found sub-wallets come back as accounts named "Sub-wallet N" with `recovered: true` and no apps (their names and apps were only on the old device); the user can rename them. `snap.quick.recovered()` lists them from the records with no chain read. The scan runs in the background: `subWallets.list()` and the quick listings answer from the records at once and start a scan still left to do, so a later listing shows what it found.

Names, requests, swaps and relay tickets are not on-chain and don't come back. **Relay transfers in flight can't be resumed on a new device**: which recipient a deposit was locked to is not recoverable from the chain. Let every transfer finish (state `done`) before moving to a new device.

## Accounts

The UI calls sub-wallets **accounts**: separate HD addresses the user names ("Trading"), funds from the private balance through the relays, and picks in any app. The core keeps the `subWallets` name. Old per-app sub-wallets ("Aster perps") are accounts too and keep their names; their legacy `protocol` is still read.

- `subWallets.list()` / `balancesOf(index)`: an account's every public token, valued (`totalUsd`). USDC always, others when above 0. **BNB is native BNB plus WBNB** (the native part is also `gas`, in wei: never add it twice). `balancesOf` reads one account in one request naming only it; a failed read comes back with `balancesError` (and the last good read, `balancesAt`), never as an empty account.
- `create(label)` (no protocol): the name is trimmed and cut to 32 characters (`ACCOUNT_NAME_MAX`); an empty one is refused. Duplicates are allowed (the UI warns). `rename` has the same rules.
- `apps`: every in-app platform the account acted in, oldest first (the legacy `protocol` first). The core records an app when it **signs** something as the account (a transaction, a signature, a confirmed API action: `ProtocolContext` / the demo context call `used(i)`), not on reads and not from arguments (some actions take numbers that aren't accounts). Home reads each (account, app) pair's positions (`protocols/positions.ts`).
- `quoteFund(index, items)`: per item the relay fee, what arrives, the relay's least amount for this account, `bringsGas` (false on every current relay: their gas allowance is 0, accounts' fees are sponsored), the private balance, `at` (when it was read: `fundMany(..., { quotes })` reuses quotes up to 60 s old instead of reading again), and a plain `problem` ("At least 6 USDC: the relay takes a 1 USDC fee…", "More than your private USDC (4.20)", "Enter an amount above zero"). Sends nothing.
- `fundMany(index, items, { intent, onItemProgress })`: one relay deposit per item, one after the other, under **one sheet**: the intent's steps must include `fundManySteps(items)` (each deposit names its relay, so the gate matches every later deposit to its planned slot and asks only once). Any `problem` throws before the sheet; a cancel rejects with `UserRejectedError` and sends nothing; a later item's failure lands in `failed` and the rest go on. Resolves when every deposit is confirmed: follow `tickets` (all with the same `batch`) with `relayStatus`. Payouts arrive as public tokens; BNB arrives as WBNB and `relayStatus` then turns it into BNB (`unwrapping`, "Turning WBNB into BNB", one `WBNB.withdraw` from the account, no sheet), done with `detail: 'Arrived as WBNB'` if that fails.
- `returnMany(index, items, opts)`: the reverse, from the account, as **one sponsored batch** (one sheet, one transaction, all or nothing): per token [WBNB.deposit for native BNB], an exact approve if needed, wrap, setOperator if needed and the relay deposit, locked to the main account, which withdraws later. No amount means all of it (for BNB, native BNB too); when the fee is paid in a token being moved at Max, the real batch is quoted again once its amounts are encrypted (its relay deposits can be simulated then) and only that fee + 2% stays behind (re-encrypted under the same vouchers; 1.2× the live quote when that second quote can't be had), and the batch signs that as its fee cap; when the account pays its own fee in BNB, 1.2× the fee stays. If the fee rises past that before sending, nothing is sent and it is tried once more with the 2× cap. The sheet's "Then, on its own" also lists the main account's later withdrawals (one per token, `MAIN_GAS_UNITS.relayWithdraw` at the network's price): their fee, who pays it, and, when the gas account is short, "Top up your gas account with N USDC from your private balance" first (with an advance when the main account has no BNB). What that sheet confirms is kept with the tickets (`gas.ts LaterGas`); the background withdrawal runs it within those limits (`MainGas.runLater`, the top-up claimed once per batch). Anything more, or a withdrawal that still can't pay, holds the transfer with `RelayStatus.blocked` (the reason in plain words and 'top-up' or 'retry'); `retryWithdrawals(tickets)` then plans the fee in its own sheet. Every amount is encrypted at once; the tickets come from the one receipt. `{ asset, private: true }` moves funds the account holds in private form (setOperator and deposit only).
- `quoteReturn(index, items)`: what Max resolves to per item, a `problem` per item ("This account holds no NVDA"), and the batch's `networkFee` (who pays and about how much). `privateHeld(index)`: confidential balances the account holds (decrypted with its own key), e.g. after an interrupted move back.
- `transfers()` returns `batch` on each ticket, so a page can rebuild its progress after a reload.
- `dapps.connect(origin, account?)`: with `account`, the site sees that existing account (remembered for the origin); `'new'` always makes a new account for the site (kept as its own); without, the site's own account (one made for it earlier) or a new one named after the host, never one of the user's accounts picked for it before. `DappConnection.label` is the account's name.
- Deprecated, kept for old screens: `fund`, `returnFunds`, `fundAndWait`, `setApp`, `protocols.planFunding` / `ensureFunds`.
- Demo mode: the 5 sample sub-wallets are accounts with their app in `apps` and their BNB (gas) valued. No relay fee (`least` 1); accounts hold no BNB (the mock sponsor charges 0.02 USDC per batch, else $0.02 from the gas account, else 0.0001 BNB, else `NoFeePayerError`); `fundMany` and `returnMany` finish about 11 s after the sheet (scaled by `mockSpeed`), credited even if nobody polls. In the demo platforms, BNB an account receives (a PancakeSwap or Flap trade) is its native BNB, the same balance `balancesOf` shows.

## Relay transfers (live)

- A transfer is recorded before its deposit is sent. If the app closes or the answer is lost, `relayStatus` finds the deposit again (from the transaction, or from the relay's events), or marks it `failed` after 20 minutes if it never reached the chain.
- A withdrawal from a bucket says which bucket, so the bucket must hold other people: `relayStatus` withdraws only when at least `relayMinCrowd` people (default 3) deposited in it. The backend's cover deposits don't count and this wallet's addresses count once. While short it reports `waiting-bucket` with `crowd: { have, need }` and a `detail`. A full bucket never changes, so a transfer in a bucket that filled up with too few people stays held. The smoke scripts set `relayMinCrowd: 1` because testnet has few users; the apps should not.
- `fund` checks the amount first: more than the relay fee, and no more than the private balance. (A relay with a gas allowance would also want its minimum, `minGasPayout`, on its first payout to an account; every relay's allowance has been 0 since 2026-12-23, so none applies.)
- Timing: the random wait before a withdrawal counts from when the bucket filled (the block of its last deposit, stored as `filledAt`), `relayDelayMs` (the wallet UI sets 5 to 20 s on testnet; the default is 30 to 120 s). `fundAndWait` checks every 3 s. A BNB payout arrives as WBNB and is unwrapped as a sponsored batch (fee in USDC, else out of the arriving WBNB; with no payer it stays WBNB, `Arrived as WBNB`).
- Private receive works with USDC only (the one asset with a relay): `createRequest` refuses another asset with `privateReceive`, and a sweep leaves other assets where they are. To pay a private-receive request, open its link with `parseRequestLink` first; the link says which asset to send.

## Gas account (both modes)

`snap.gas` is a prepaid gas account, like Rabby's gas top-up, kept by the SNAP! backend and keyed by the main address (wire format and EIP-712 types in [src/gas.ts](src/gas.ts)).
- `topUp(amount)`: a confidential cUSDC transfer from the main account to the station (`info().station`), then `POST /gas/topup`. If the credit fails after the transfer is mined, the hash is kept and `account()` asks again.
- `account()`: balance, `debt` (an advance not repaid yet, micro-USD) and history, read with a `GasAccount` signature by the main account (no sheet: it moves nothing). History items name this wallet's accounts (`account: { kind, index, label }`) from local records.
- `ensureGas(account, wantWei)`: brings an account's BNB up to `wantWei` (capped at `maxDripWei`) with a `GasDrip` signed by the main account. Alone it shows a sheet, "Network fee from your gas account"; a planned `DRIP_STEP` in an action's intent covers it. Throws `GasAccountEmptyError` ("Top up your gas account or add BNB").
- Live only: `advance(wantWei)` asks `POST /gas/advance` (a `GasAdvance` signed by the main account) for BNB at the main address when it has none and the gas account can't pay a drip: at most `maxAdvanceWei` (0.003 tBNB), one per main per 24 h, booked as debt that the next credited top-up pays first. `planMainGas(wantWei)` / `planFor(calls)` return the main account's fee plan: `own`, `drip` (with `costUsd`), `topup-first` (`usdc`, `advance`) or `none` (with `reason`).
- The main account never uses EIP-7702. Every main-account action (send, shield, unshield, swap, add funds, the gas top-up itself) plans its fee BEFORE its sheet (`gas.ts` `planMainGasFrom`, `withMainGas`): the gas steps (an advance, then a top-up of N USDC from the private balance, then the drips) join the action's one sheet; `none` throws `NoMainGasError` before any sheet. A top-up, advance or drip that fails after the sheet throws `MainGasError` ("… Nothing was sent to the relay."). Gas steps never report `sending`. Perps, markets, payment requests and access grants keep the drip after their sheet, with the same error. Demo mode does the same; `localStorage['snap-demo-scenario']` = `'no-gas'` (no BNB, empty gas account) or `'nothing-pays'` (no private USDC either).
- `SnapConfig.autoGas` (a boolean, or a function read before each transaction): for accounts (sub-wallets) it lets the gas account pay a sponsored batch's fee when the account holds no USDC, WBNB or BNB to pay with (see Sponsored account transactions below). For the main account, in the shared write path (`live/index.ts`), an account holding less than 1.1× the estimated fee plus the BNB it sends gets one drip up to 1.25× the fee, never more (`gas.ts shortOf`, `dripTarget`), after its sheet (which sets `SignRequest.gasAccount` and says so in `notes`) and before the transaction. A transaction that holds the fee itself (only not the margin) still goes ahead if the station can't help. An advance planned by a top-up first covers the top-up's fee and, within the station's limit, the action after it (`MainGasPlan.advanceWei`), so no drip follows it. A sheet asked ahead of the encryption (`Gate.ahead`: send, unshield, relay deposits) gets the same note when the account holds less than 1.1× a typical encrypted call's fee. Off by default in the core.

## Sponsored account transactions (EIP-7702)

Every transaction an account (sub-wallet) sends goes through one function, `sendCalls` ([src/live/sponsor.ts](src/live/sponsor.ts); pure parts in [src/sponsor.ts](src/sponsor.ts)). The old `write()` hands any account's call to it, so nothing is ever sent self-paid by accident.
- An action's calls go out as **one** `SnapSubAccount.executeSigned` batch that the backend sends and pays the BNB for (`POST /sponsor/quote`, `/sponsor/execute`): one sheet (`Gate.batch`, which matches every call to the intent's planned steps), one transaction. Split only over the sponsor's limits (`maxGas`, `maxCalls`), between whole groups (`groups`: one token's calls stay together), under the same sheet.
- Who pays the fee, first that fits: the account's USDC, its WBNB (after what the calls spend, `spends`), the token a Max moves with the fee left behind (`leaveFee`), the account's own BNB as one self-sent transaction (`execute(calls)`, type 4 with the authorization when needed; a single call goes as a plain transaction), and last the gas account (`autoGas` on; a `GasSponsor` signature by the main key, and the sheet says the server learns the account is yours: the only payer that links the account to the main account). Else `NoFeePayerError` (name `'NoFeePayerError'`) before any sheet.
- The sheet's `SignRequest.networkFee` is an estimate (cached `/sponsor/info`, a gas table, balances read in the last 60 s) with its cap (2x); `networkFeeLater` is the backend's quote, started before the sheet. A fee above the cap, or a switch to the gas account, asks again. Words: `feeText` ("About 0.03 USDC from Trading").
- The authorization goes only to the `subAccount` bundled in `generated/deployment-97.json`; if `/sponsor/info` names other code, sponsorship counts as off.
- Errors: 402 re-signs with a higher cap (within what the sheet showed, else asks; the gas account too low is not retried); 503 for paused token payments (`loss-budget`) falls back to the account's BNB, else the gas account (asked again); other 503s, 403 and 429 (beyond 20 s) to the account's BNB; 401 re-signs once; 409 throws with the hash; a 400 is never retried. A batch with no `groups` is never split (an approval never goes without its follow-up). A lost answer is followed by `nonceUsed` and the `ExecutedSigned` event until the batch's deadline (5 minutes) plus 30 s; then "Not sent. Nothing changed." Reads that keep failing, a used nonce whose event can't be found, a broadcast with no answer, or a receipt that never arrives throw an error with `unsure: true` (`isUnsure`): the outcome is unknown, and `returnMany` then keeps its tickets for `relayStatus`. After a split batch's first part, errors start "N of M transactions went through, then:".
- `snap.sponsor.plan(index)`: who would pay a typical action's fee, with the account card's line (`planText`). Protocol adapters use `ctx.sendCalls(i, calls, { spends, groups })`, `ctx.gasless(i)` and `ctx.feeReserve(i, token)`.
- Website transactions from an account (`dapps.signer(i).sendTransaction`) go out the old way when the account holds 1.5x the fee plus the value in BNB, else sponsored (the site gets the sponsor transaction's hash; `estimate` then sets `networkFee`).

## Deprecated: on-demand funding

The wallet UI no longer tops accounts up per action (apps send the user to the Accounts page instead, see Accounts above). These stay for scripts and older callers:

- `subWallets.fundAndWait(index, asset, amount, opts)`: `fund`, then follows `relayStatus` until `done`, with `opts.onStatus` and plain `onProgress` details (`relayDetail`). When the full bucket holds too few people, `opts.onSmallCrowd` is asked once; without a yes it rejects with `RelayHeldError` (the transfer stays held). The page must stay open. In demo mode the timeline runs in about 11 s.
- `snap.protocols.planFunding(subWallet, 'USDC', need)` says what a top-up would move (shortfall, a 2% or 0.5 USDC buffer, the relay fee, rounded up to whole USDC, at least the relay's minimum); `ensureFunds` does it and resolves when the funds have arrived (also on `ProtocolContext`, for adapters).

## Main-account mode

- `MAIN_ACCOUNT` (-1) in place of a sub-wallet index makes a platform's adapter act from the main account, publicly (`protocols/types.ts`); its sheets carry `SigningAccount.public` (`{ kind: 'main', public: true }`), so the UI names the signer "Main account (public)".
- A platform used from the main account (any adapter call with `MAIN_ACCOUNT`) is noted in the sealed records, and `portfolio.positions()` then lists that platform's positions for the main account too: `holder: 'main'`, `subWallet: -1`, `mainAccount: true` (public and linked to you, unlike SNAP!'s own `'main'` positions).

## Opening fast

- `balances.lastKnown()`: the private balances the last successful `balances.private()` read, with `savedAt` and `ageMs`, or null. No network, so Home can show them at once after a reload and replace them when the fresh read answers. Live: kept in the sealed state cache (per wallet, deleted by `keys.forget()`); demo: the demo balances.
- PancakeSwap reads every token balance of a sub-wallet in one Multicall3 call on the unbatched client (naming only that sub-wallet), not one request per token.

## Status

| Area | Mock | Live |
|---|---|---|
| Keys | Real | Real |
| Balances (private, public, prices) | Yes | Yes, tested on testnet |
| Shield, unshield, send | Yes | Yes, tested on testnet (unshield is finalized by the backend) |
| Swaps (pairs, quote, swap, status, history) | Yes | Yes, tested on testnet (the backend trades and claims) |
| Sub-wallets and relay (list, create, fund, return, status) | Yes | Yes, tested on testnet (the backend relays and fills buckets) |
| Accounts (balancesOf, quoteFund, fundMany, returnMany, apps) | Yes | Yes, unit-tested against fake clients; not yet run on testnet |
| Payment requests, private receive | Yes | Yes, tested on testnet (the backend sends sweeps) |
| Sub-wallet approvals | Yes | Not yet |
| Portfolio, perps, prediction markets | Yes | Yes, tested on testnet |
| Activity | Yes | Yes (needs the backend) |
| Accountant access | Yes | Not yet |

## Commands

```bash
npm test -w @snap/utils             # keys, mock flows, local records, amount helpers
npm run typecheck -w @snap/utils
node utils/scripts/live-smoke.ts    # shield, balances, private send on BNB testnet (throwaway wallet; uses contracts/.env)
node utils/scripts/swap-smoke.ts    # a private swap (needs the backend running)
node utils/scripts/relay-smoke.ts   # a sub-wallet round trip through the relay (needs the backend, COVER_AFTER_MS=10000)
```

In the browser, Zama's encryption needs the page served with `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`. Call `createSnap` after replacing `window.fetch` with the routed fetch, because Zama's SDK uses the global `fetch`: the routed fetch sends the main account's proofs and decryptions direct in Balanced and an account's through Nym (`relayerRoute`).

The main account's transactions offer the network's gas price (`live/gasPrice.ts`: recent blocks' median × 1.1, at least 0.2 gwei, at most `eth_gasPrice`), once more at `eth_gasPrice` if a node refuses it as underpriced.
