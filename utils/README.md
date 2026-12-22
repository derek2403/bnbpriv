# @snap/utils

The SNAP! wallet core, shared by the web app, the mobile app and the extension. The full API, with comments, is in [src/api.ts](src/api.ts).

## Use it in an app

Add `"@snap/utils": "*"` to the app's dependencies, then:

```ts
import { createSnap, formatAmount, parseAmount } from '@snap/utils';

const snap = createSnap({
  mode: 'mock',            // 'live' once each area is connected to BNB testnet
  fetch: routedFetch,      // the Nym-routed fetch from utils/src/nym (Person 1)
  storage: indexedDbStore, // any { get, set, delete } store; memoryStore() by default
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

## Keys and local records

- Passcodes need at least 8 characters (`create`, `restore`, `changePasscode`); a short one could be brute-forced from a copy of the device's storage.
- `create` and `restore` refuse to replace a stored wallet. Make sure its recovery phrase is backed up, call `keys.forget()`, then create or restore.
- In live mode the wallet keeps local records: relay transfers, the relay voucher counter, sub-wallet names, receive addresses, requests, swaps and rules. They say which addresses and deposits are yours, so they are encrypted at rest (AES-GCM, under a key derived from the unlocked phrase) and `keys.forget()` deletes them, even while locked.

## Restoring a wallet (live)

`keys.restore` scans the chain before it resolves: sub-wallets and receive addresses are checked in order until 5 unused ones in a row (used means it sent or authorized a transaction, has code, holds any token, or used the relay), and the relay voucher counter moves past every deposit the wallet's addresses made. So no one-time address and no voucher secret is reused. If the scan fails (network trouble), the restore still succeeds and the scan runs again before the next transfer, sub-wallet or receive address.

Found sub-wallets come back as "Sub-wallet N" with `recovered: true` and no app (their names and apps were only on the old device). `snap.quick.recovered()` lists the ones not yet given to an app, from the records with no chain read, and `subWallets.setApp(index, protocol)` gives one to an app (clearing `recovered`). The scan runs in the background: `subWallets.list()` and the quick listings answer from the records at once and start a scan still left to do, so a later listing shows what it found.

Names, requests, swaps and relay tickets are not on-chain and don't come back. **Relay transfers in flight can't be resumed on a new device**: which recipient a deposit was locked to is not recoverable from the chain. Let every transfer finish (state `done`) before moving to a new device.

## Relay transfers (live)

- A transfer is recorded before its deposit is sent. If the app closes or the answer is lost, `relayStatus` finds the deposit again (from the transaction, or from the relay's events), or marks it `failed` after 20 minutes if it never reached the chain.
- A withdrawal from a bucket says which bucket, so the bucket must hold other people: `relayStatus` withdraws only when at least `relayMinCrowd` people (default 3) deposited in it. The backend's cover deposits don't count and this wallet's addresses count once. While short it reports `waiting-bucket` with `crowd: { have, need }` and a `detail`. A full bucket never changes, so a transfer in a bucket that filled up with too few people stays held. The smoke scripts set `relayMinCrowd: 1` because testnet has few users; the apps should not.
- `fund` checks the amount first: at least the relay fee plus the smallest payout that earns the sub-wallet its BNB for gas, and no more than the private balance.
- Private receive works with USDC only (the one asset with a relay): `createRequest` refuses another asset with `privateReceive`, and a sweep leaves other assets where they are. To pay a private-receive request, open its link with `parseRequestLink` first; the link says which asset to send.

## Gas account (both modes)

`snap.gas` is a prepaid gas account, like Rabby's gas top-up, kept by the SNAP! backend and keyed by the main address (wire format and EIP-712 types in [src/gas.ts](src/gas.ts)).
- `topUp(amount)`: a confidential cUSDC transfer from the main account to the station (`info().station`), then `POST /gas/topup`. If the credit fails after the transfer is mined, the hash is kept and `account()` asks again.
- `account()`: balance and history, read with a `GasAccount` signature by the main account (no sheet: it moves nothing). History items name this wallet's accounts (`account: { kind, index, label }`) from local records.
- `ensureGas(account, wantWei)`: brings an account's BNB up to `wantWei` (capped at `maxDripWei`) with a `GasDrip` signed by the main account. Alone it shows a sheet, "Network fee from your gas account"; a planned `DRIP_STEP` in an action's intent covers it. Throws `GasAccountEmptyError` ("Top up your gas account or add BNB").
- `SnapConfig.autoGas` (a boolean, or a function read before each transaction): in the shared write path (`live/index.ts`, so every module and `ProtocolContext.send`), an account holding less than 1.5× the estimated fee plus the BNB it sends gets one drip up to 3× the fee, after its sheet (which sets `SignRequest.gasAccount` and says so in `notes`) and before the transaction. A transaction that holds the fee itself (only not the 1.5× margin) still goes ahead if the station can't help. A sheet asked ahead of the encryption (`Gate.ahead`: send, unshield, relay deposits) gets the same note when the account holds less than 1.5× a typical encrypted call's fee. Off by default in the core.

## On-demand funding

- `subWallets.fundAndWait(index, asset, amount, opts)`: `fund`, then follows `relayStatus` until `done`, with `opts.onStatus` and plain `onProgress` details (`relayDetail`). When the full bucket holds too few people, `opts.onSmallCrowd` is asked once; without a yes it rejects with `RelayHeldError` (the transfer stays held). The page must stay open. In demo mode the timeline runs in about 11 s.
- `snap.protocols.planFunding(subWallet, 'USDC', need)` says what a top-up would move (shortfall, a 2% or 0.5 USDC buffer, the relay fee, rounded up to whole USDC, at least the relay's minimum); `ensureFunds` does it and resolves when the funds have arrived (also on `ProtocolContext`, for adapters).
- Main-account mode: `MAIN_ACCOUNT` (-1) in place of a sub-wallet index makes a platform's adapter act from the main account, publicly (`protocols/types.ts`); its sheets carry `SigningAccount.public` (`{ kind: 'main', public: true }`), so the UI names the signer "Main account (public)".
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

In the browser, Zama's encryption needs the page served with `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`. Call `createSnap` after replacing `window.fetch` with the Nym-routed fetch, because Zama's SDK uses the global `fetch`.
