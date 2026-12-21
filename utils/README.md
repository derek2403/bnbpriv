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

Names, requests, swaps and relay tickets are not on-chain and don't come back. **Relay transfers in flight can't be resumed on a new device**: which recipient a deposit was locked to is not recoverable from the chain. Let every transfer finish (state `done`) before moving to a new device.

## Relay transfers (live)

- A transfer is recorded before its deposit is sent. If the app closes or the answer is lost, `relayStatus` finds the deposit again (from the transaction, or from the relay's events), or marks it `failed` after 20 minutes if it never reached the chain.
- A withdrawal from a bucket says which bucket, so the bucket must hold other people: `relayStatus` withdraws only when at least `relayMinCrowd` people (default 3) deposited in it. The backend's cover deposits don't count and this wallet's addresses count once. While short it reports `waiting-bucket` with `crowd: { have, need }` and a `detail`. A full bucket never changes, so a transfer in a bucket that filled up with too few people stays held. The smoke scripts set `relayMinCrowd: 1` because testnet has few users; the apps should not.
- `fund` checks the amount first: at least the relay fee plus the smallest payout that earns the sub-wallet its BNB for gas, and no more than the private balance.
- Private receive works with USDC only (the one asset with a relay): `createRequest` refuses another asset with `privateReceive`, and a sweep leaves other assets where they are. To pay a private-receive request, open its link with `parseRequestLink` first; the link says which asset to send.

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
