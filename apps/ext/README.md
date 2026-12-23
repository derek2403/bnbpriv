# SNAP! browser extension

The SNAP! wallet in Chrome's side panel (MV3, built with [WXT](https://wxt.dev)). It runs the same wallet UI as the web and mobile apps (`wallet-ui/`), live on BNB testnet. The network mode is Balanced by default, as on the web: anything that names one of your accounts (a website's reads and sends included) goes through the Nym mixnet, while prices, public chain data and the main account go direct (see `wallet-ui/nym/README.md`). Maximum (everything through Nym) and Fast (no Nym) are in Profile.

## Build and load

```sh
cd apps/ext
npx wxt zip      # .output/snapext-0.1.0-chrome.zip, and the unpacked build in .output/chrome-mv3
```

Open `chrome://extensions`, turn on Developer mode, click "Load unpacked" and pick `apps/ext/.output/chrome-mv3`. Click the toolbar icon to open the wallet in the side panel.

## Zama key mirror

Every build (`wxt build`, `wxt zip`, `wxt` dev) first runs `apps/web/scripts/mirror-zama-keys.mjs apps/ext` (a `build:before` hook in `wxt.config.ts`), which downloads Zama's public key and CRS (~4.6 MB) into `public/zama-keys/`, so they ship inside the extension. `wallet-ui/snap.ts` reads `/zama-keys/manifest.json` from the page's own origin (`chrome-extension://<id>/`, allowed by the page policy's `connect-src 'self'`) and serves those files locally. The Zama SDK still checks them against the on-chain digests; a file not in the mirror (after a key rotation) comes from Zama's bucket (public data: direct in Balanced, through the mixnet in Maximum).

- A mirror younger than 12 hours is reused. `SNAP_ZAMA_MIRROR=refresh` downloads it again; `SNAP_ZAMA_MIRROR=skip` leaves it out.
- If the download fails, the build keeps an older mirror, or builds without one (the first encryption then waits for the key from Zama's bucket).
- `public/zama-keys/` is in `.gitignore`.

## Website connections

The extension answers websites like other browser wallets: `window.ethereum` (EIP-1193), also announced through EIP-6963 (name `SNAP! Wallet`, `rdns: xyz.snapwallet`, both in `wallet-ui/connect/identity.ts`), so it shows up by itself in RainbowKit and other wallet lists. Each website (origin) is connected to **an account** (a sub-wallet): by default a new one made for it the first time it connects (named after the site's host), or any of the user's accounts picked in the connect sheet's "Account" choice. The choice is reused when the site connects again, so a site never sees the main account. Like every account, it is funded through the relay on the Accounts page. Using the same account on a site and in other apps links that activity together; the sheet says so.

| Piece | File |
|---|---|
| The provider in the page's own JavaScript world | `entrypoints/inpage.content.ts` |
| Carries requests between the page and the extension (isolated world) | `entrypoints/content.ts` |
| Relays between tabs and the side panel; answers the chain id and `eth_accounts` | `entrypoints/background.ts` |
| Message formats and error codes | `wallet-ui/connect/protocol.ts` |
| The side panel's end: reads, the request queue | `wallet-ui/connect/bridge.ts` |
| The request sheet and the connected sites list | `wallet-ui/connect/ConnectRequests.tsx`, `wallet-ui/connect.css` |
| Signing as a sub-wallet (`snap.dapps`) | `utils/src/live/dapp.ts`, mock in `utils/src/mock-dapp.ts` |

What a site can ask:

- `eth_requestAccounts` / `wallet_requestPermissions`: the sheet asks the user the first time; a connected site gets its address at once. `eth_accounts`, `wallet_getPermissions`, `wallet_revokePermissions` (disconnects; it needs the wallet open and unlocked). wagmi's Disconnect, which RainbowKit uses, calls it, so it ends the site's permission too; with the wallet closed only the site forgets the connection, until you disconnect it in the wallet.
- `eth_chainId` (`0x61`), `net_version` (`97`). `wallet_switchEthereumChain` / `wallet_addEthereumChain` succeed only for `0x61`. Any other chain is refused with a plain message: 4902 for a switch, 4200 for an add.
- Reads (`eth_call`, `eth_getBalance`, `eth_blockNumber`, `eth_estimateGas`, `eth_getTransactionReceipt`, `eth_gasPrice`, `eth_getLogs` and the rest of `DAPP_READ_METHODS` in `utils/src/api.ts`): sent by the wallet core on the account route (through the Nym mixnet in Balanced and Maximum, direct only in Fast), never from the page, on a separate client with no JSON-RPC batching or multicall, so a site's read never shares an HTTP request with the wallet's own.
- `personal_sign`, `eth_signTypedData_v4`, `eth_sendTransaction`: signed by the site's account after the user approves in the sheet (site, account, the message as text, or to (named when it is a known contract), amount in BNB, data size and function selector, estimated fee and the account's BNB). The approve button arms after 800 ms, so a click meant for the page can't land on it. Typed data for another chain and `eth_sign` are refused.
- Events: `accountsChanged` (connect, disconnect; it also reaches tabs whose port dropped because Chrome stopped the idle background, see `wakeTabs` in `background.ts`), `connect`. `chainChanged` is supported but never fires: there is one chain.

The keys and the Nym tunnel live in the side panel, which talks to the background only while the wallet is open and unlocked. While it isn't, reads fail at once with 4100 ("SNAP! Wallet is closed or locked…"), and connect or signing requests wait up to 2 minutes, then end as not approved (4001). Chrome lets the background open the side panel only as part of a click, and a click on the website counts only while its message is being handled, so `openPanel` in `background.ts` runs before any `await`. A request without a click can't open it. Either way the toolbar icon shows a badge with the number of waiting requests and names the waiting site in its tooltip. After unlocking, the request comes up in the sheet. `eth_accounts` keeps answering while the panel is closed, from a list the panel sends the background, kept in `storage.session` (memory only, gone when the browser closes). The connections themselves are stored with the wallet's other local records, encrypted.

Limits per site, so a page can't flood the wallet's one Nym tunnel or bury it under prompts: at most 32 requests open at once over all its tabs, of which at most 5 waiting for the wallet to open, and 5 waiting in the sheet; a request whose params are over about 1 MB (as JSON) is refused. Over a limit, the site gets an error (-32005 for too many open) with a plain message.

The connected sites list opens from the small link pill at the bottom right of the side panel (shown while a site is connected), and from Profile (`ConnectedSitesCard`).

What a site still sees: its account's address and everything that address does on-chain (public, like any address), and, because the site itself loads in the browser as usual, the user's IP address. Only the wallet's own requests are routed (an account's through the mixnet, outside Fast). Every website, connected or not, can tell that the extension is installed: the provider is injected into every page and announced through EIP-6963, as other wallet extensions do.

### Try it

```sh
cd apps/ext && python3 -m http.server 8765
```

Open `http://localhost:8765/test-dapp.html` (content scripts don't run on `file://` pages) with the wallet open in the side panel: Connect, Sign a message, Read balance, Send 0 BNB to myself, Disconnect. Sending needs a little tBNB at the site's address, from a BNB testnet faucet.

### RainbowKit

`e2e/fixtures/rainbowkit` is a small RainbowKit site with its own pinned dependencies (nothing in it ships). It uses ordinary discovery and knows nothing about SNAP!. From the repository root:

```sh
npm ci --prefix e2e/fixtures/rainbowkit      # once
npm run test:e2e:ext                         # builds the extension and runs e2e/extension in a fresh Chromium profile
E2E_HEADED=1 npm run test:e2e:ext            # the same, in a window you can watch
```

By hand, in your own Chrome:

1. `npm run build -w @snap/ext`, then load or reload `apps/ext/.output/chrome-mv3` at `chrome://extensions`. Pin it from the puzzle-piece menu, and leave its site access on "On all sites".
2. `node e2e/fixtures/rainbowkit/serve.mjs`, then open `http://localhost:3210` (reload pages that were open before the extension). `http://localhost:3211` is the same site as a second origin. Set `VITE_RPC_URL` to a BNB testnet node for real balances on the button; without it the site is offline.
3. **Connect Wallet → Installed → SNAP! Wallet**. The side panel opens; unlock it, check the site's address in the sheet, Connect. The address in the panel's Connected sites and on the page are the same.
4. **Sign a challenge** says "verified" once you sign. **Switch to BNB mainnet** is refused. On the second site you get a different address.

The test run saves pictures of the Installed row, the approval sheet and the connected site in its report (`npx playwright show-report e2e/.report-extension`).
