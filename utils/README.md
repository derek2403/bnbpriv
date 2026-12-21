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

await snap.keys.create('a long passcode');            // { phrase, address }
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

## Status

| Area | Mock | Live |
|---|---|---|
| Keys | Real | Real |
| Balances (private, public, prices) | Yes | Yes, tested on testnet |
| Shield, unshield, send | Yes | Yes, tested on testnet (unshield is finalized by the backend) |
| Swaps (pairs, quote, swap, status, history) | Yes | Yes, tested on testnet (the backend trades and claims) |
| Sub-wallets and relay (list, create, fund, return, status) | Yes | Yes, tested on testnet (the backend relays and fills buckets) |
| Payment requests, private receive, sub-wallet approvals | Yes | Not yet |
| Portfolio, perps, prediction markets | Yes | Not yet |
| Activity, accountant access | Yes | Not yet |

## Commands

```bash
npm test -w @snap/utils             # keys, mock flows, amount helpers
npm run typecheck -w @snap/utils
node utils/scripts/live-smoke.ts    # shield, balances, private send on BNB testnet (throwaway wallet; uses contracts/.env)
node utils/scripts/swap-smoke.ts    # a private swap (needs the backend running)
node utils/scripts/relay-smoke.ts   # a sub-wallet round trip through the relay (needs the backend, COVER_AFTER_MS=10000)
```

In the browser, Zama's encryption needs the page served with `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`. Call `createSnap` after replacing `window.fetch` with the Nym-routed fetch, because Zama's SDK uses the global `fetch`.
