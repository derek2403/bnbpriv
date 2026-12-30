# SNAP!

**One wallet for everything you do on BNB Chain (paying, swapping, trading perps, betting on predictions, buying tokenized stocks, earning yield), and nobody can see what you own, what you hold, or where you get liquidated.**

Built on [Zama](https://docs.zama.org/protocol)'s fully homomorphic encryption (FHE) and the [Nym](https://nym.com) mixnet, for the [BNB Privacy Hackathon](https://www.hackquest.io/hackathons/BNB-Privacy-Hackathon).

> **Status, 22 December 2026:** the wallet runs live on BNB testnet at [snapwallet.xyz](https://snapwallet.xyz), with real keys, Zama-encrypted balances and Nym where it protects you: in the default **Balanced** network mode, every request that names one of your accounts goes through the Nym mixnet, while public data and your main account go direct. [Status](#status) says exactly what works and what doesn't yet. Design details are in [docs/SPEC.md](docs/SPEC.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). The Nym routing report is in [docs/ROUTING-REPORT.md](docs/ROUTING-REPORT.md); the hackathon write-up is in [docs/SUBMISSION.md](docs/SUBMISSION.md). Which BNB Chain platforms SNAP! could wrap, on testnet and mainnet, is in [docs/PLATFORMS.md](docs/PLATFORMS.md).

## Try it

**Web app:** [https://snapwallet.xyz](https://snapwallet.xyz) (BNB Smart Chain testnet, test tokens only). Tested in Chrome; Safari works but encrypts single-threaded, so it is slower.

The app opens in **live mode**: real keys, real encrypted balances on BNB testnet, and the **Balanced** network mode: anything that names one of your accounts (its balances, transactions, the sponsor, the apps' servers) goes through the Nym mixnet; prices, public chain data and your main account go direct, so Home doesn't wait for Nym. The mixnet tunnel opens in the background after Home has loaded (it took 17.7 to 34.7 s to connect on cold starts), and every account step below is slower than a normal wallet because of it. **Maximum** (everything through Nym, as the wallet worked before 23 December 2026) and **Fast** (no Nym) are in Profile. The times below were measured with everything through Nym, so they are what Maximum costs.

**The 60-second path** (plus waiting):

1. **Create a wallet.** "Create a new wallet", choose a passcode, write down the 12 words, type back the 3 words it asks for.
2. **Get test tokens.** Home, then **Buy**, then **Get test tokens**. The backend sends 0.01 tBNB for gas and wraps 100 USDC, 1 NVDA and 1 TSLA straight into your private balance. No signature needed. It takes 14 to 29 s, and the private balance shows the tokens 20 to 29 s after that.
3. **Private send.** Home, then **Send**, pick an address and 1 USDC. About 39 s, of which about 30 s is encrypting the amount and uploading its proof through the mixnet.
4. **Private swap.** **Apps**, then **Private swap**, swap 10 USDC to BNB with **Swap privately**. Joining the batch takes about 43 s; the BNB arrives about 110 s later, after the keeper trades the batch on PancakeSwap.
5. **Private perps.** **Apps**, then **SNAP! perps**. Pick Long or Short, a margin and leverage, and open. The screen is ready in about 24 s; opening a 10 USDC long and the keeper filling it took about 236 s (about 4 minutes).
6. **Check the network.** **Profile**, then **Network privacy** in the Privacy card to pick the mode, and the **Network privacy · Balanced** card below it: the routing rule, how many requests went direct and through Nym this session by class (public, main account, accounts; accounts × direct must stay 0), tunnel state and setup time, the exit IP servers see for your accounts, **Run** for the self-test (direct requests outside the allowed hosts blocked, mixnet answers), latency per kind of request, each request with its class, and **Copy routing report**.

Before anything is signed, a **confirmation sheet** says in plain words what it does, what is public and what stays private, which account signs, the fee and how many signatures it takes, with the decoded contract call under Details. One sheet per action; Confirm becomes active after a moment. If the mixnet connection stops answering, the app starts a new connection in the page by itself ("Reconnecting to the mixnet…"), without a reload and without losing anything on screen; after 3 failed attempts a bar says "Couldn't reach the mixnet." with Try again. In Balanced the bar shows only once an account's request couldn't get through; your main account and the apps' markets keep working.

Also on Home: **Receive** shows your address as a QR code, makes one-time addresses for private receive (**Private**) and payment requests with a QR code and a link (**Request**). Opening a request link in the address bar, or pasting it into Send, opens the Pay page. The **Shield** page (linked from Receive, and from a Home row when public tokens sit at your address) moves tokens between your public and private balance. Measured through the mixnet on the live site: a normal request takes about 30 s to create and 32 s to pay, a private one is instant to create; a one-time address payment reached the private balance about 5 minutes after "Move to private balance" (most of it the relay's wait for a full bucket and a random delay); unshield about 35 s plus the backend's release, shield about 16 s.

Want to look around without waiting? Profile, then Advanced, then Wallet core switches to **demo mode** with sample balances and positions (no network requests).

**Mobile app:** [https://m.snapwallet.xyz](https://m.snapwallet.xyz), the same wallet UI in a mobile layout, also in live mode by default. Open it in your phone's browser and add it to the home screen to install it as an app. When the server can't be reached, its service worker shows an offline page.

**Browser extension** (Chrome, MV3 side panel): build it with `cd apps/ext && npx wxt zip`. That writes `apps/ext/.output/snapext-0.1.0-chrome.zip` and the unpacked build in `apps/ext/.output/chrome-mv3`. To load it, open `chrome://extensions`, turn on Developer mode, click "Load unpacked" and pick `apps/ext/.output/chrome-mv3`. Click the toolbar icon to open the wallet in the side panel. It runs the same wallet UI and routes through the mixnet the same way, and Zama's key ships inside the extension. Websites can connect to it like any browser wallet, each through an account (a new one for the site, or one you pick); `apps/ext/test-dapp.html` is a test page ([apps/ext/README.md](apps/ext/README.md) says how to serve it).

**Backend:** [https://api.snapwallet.xyz](https://api.snapwallet.xyz) (health, activity index, relay withdrawals, sponsored private-receive sweeps, unshield releases, the test-token faucet, swap batches, perps keeper, rules, market settlement, pool keeper).

## The idea

A normal wallet is a public bank statement. Anyone with your address sees your balance, every payment, every trade, and every open position with its liquidation price. People get phished, followed, copied, front-run, liquidation-hunted and robbed because of it.

SNAP! keeps your money in an **encrypted vault** and lets you use the protocols you already use, from one app, without exposing yourself:

- **Native private modules** run on encrypted data, so the position itself is hidden: size, side, entry and liquidation price.
- **Shielded sub-wallets** let you use any public protocol through a fresh address that can't be traced back to you. The protocol sees a position; nobody can tell it is yours.
- **One portfolio** shows you everything you own across the vault and all sub-wallets: balances, positions, profit and loss, health and liquidation prices. Only you can read it.
- **Secret rules** manage your positions: stop-losses, take-profits and liquidation protection that the contracts enforce without anyone being able to read them.

## How positions stay private

```mermaid
flowchart TB
    U[You: main wallet<br/>spend key + viewing key] --> V[Encrypted vault<br/>Zama confidential tokens]
    V --> N[Native private modules<br/>swaps, perps, prediction markets, options]
    V --> R[Shared relay pool<br/>encrypted, used by every user]
    R --> S1[Sub-wallet A]
    R --> S2[Sub-wallet B]
    R --> S3[Sub-wallet C]
    S1 --> P1[Aster perps]
    S2 --> P2[Venus lending]
    S3 --> P3[Predict Fun]
    U -. reads everything .-> V
    U -. reads everything .-> N
    U -. derives and reads .-> S1 & S2 & S3
```

### Mode 1: native private modules
For products we can run on Zama's FHE, every number in the position is encrypted on-chain. The contracts compute profit, loss, margin and triggers without decrypting them, and reveal only what must be public, such as "this position must close now", as a single yes or no. Liquidity comes from real BNB venues: swaps, for example, are batched and executed on PancakeSwap, and only the batch total is ever decrypted.

### Mode 2: private accounts (shielded sub-wallets)
Public protocols can't run on encrypted data, so their positions are visible. What SNAP! hides is **who owns them**. You create named **accounts** (for example "Trading") on the Accounts page; in the code they are sub-wallets:
- **A fresh address per account.** Its key is derived from your main wallet's secret, so only you can find your accounts, and nothing on-chain connects them to you or to each other. Using one account in several apps does link that activity together, so the app says so.
- **Funded through a shared relay.** Money moves from your vault into an encrypted relay pool that every user shares, and from there to the sub-wallet in batches. There is no direct transfer from you to it.
- **Read authority stays with you.** Your main wallet knows every sub-wallet's address, so it can read their positions on any protocol, and Zama's decryption delegation lets it read anything encrypted that a sub-wallet holds.
- **Automation without handing over keys.** A sub-wallet can give the keeper a narrow permission (for example "close this one position and send the proceeds back to the relay") so secret rules can act on public protocols. The keeper can't do anything else with it.

#### How a sub-wallet is used, step by step

```mermaid
sequenceDiagram
    participant V as Your vault (encrypted)
    participant R as Relay pool (shared)
    participant S as Sub-wallet
    participant P as Public protocol
    V->>R: Move only what the position needs (encrypted)
    R->>S: Pay out in a batch, after a delay
    S->>P: Open, adjust or close the position (signed by the sub-wallet)
    P->>S: Proceeds when the position closes
    S->>R: Return the funds
    R->>V: Back into the vault, encrypted again
```

1. **Create it.** On the Accounts page, name it ("Trading"); the app derives a new key from your main wallet's secret. Nothing goes on-chain, so the address has no history and no link to you. Because it is derived, your main wallet's recovery restores every sub-wallet; there is nothing extra to back up.
2. **Add funds.** On the Accounts page, pick one or more tokens and amounts; each goes through its own relay, all under one confirmation sheet, and arrives as the normal public token (BNB as BNB) in usually 1 to 3 minutes on testnet. Fund it with only what you mean to use: to open a $1,000 position, only $1,000 leaves the vault. A hacked or broken protocol can reach that $1,000 and nothing else. The money goes through the relay, never straight from you: going in, the amount is encrypted and looks like every other user's deposit; coming out, it arrives as a normal token (the protocol needs real tokens), in a batch and after a delay, so it can't be matched to your deposit.
3. **Pick it in an app and use it.** Every in-app platform has a MetaMask-style account picker at the top (your accounts, or "Main account (public)"), remembered per app. The app holds the account's key and signs with it for you. You tap "Open long on Aster" in SNAP! and confirm; the app signs as the sub-wallet in the background. Your main key never touches the protocol.
4. **Your main wallet stays in charge.** The app knows every sub-wallet's address, so it reads their positions, profit and loss and liquidation prices from each protocol into your portfolio. Closing, adjusting and secret stop-losses all go through the sub-wallet's key.
5. **Bring the money back.** "Move to private balance" on the Accounts page (several tokens at once) sends the funds from the account through the relay back into the vault, where they are encrypted again.

**Gas.** An account never needs BNB. Sending it BNB from your main wallet would link the two, so instead every transaction an account makes is one sponsored EIP-7702 batch: the account signs its calls (an approval and a swap, or every token of a move back) as one batch, and SNAP!'s backend sends it as one transaction and pays the BNB. The account pays SNAP! back in its own USDC (or WBNB) inside that same transaction, so nothing links it to you. The first batch also turns on SNAP!'s account code for the account (`SnapSubAccount`, one authorization, covered by the same confirmation sheet). Without either, an account holding BNB pays its own fee in one transaction it sends itself (still unlinked); only when it holds none of them does the gas account (see Wallet basics) pay, and then SNAP!'s backend learns the account is yours. The confirmation sheet says who pays ("About 0.03 USDC from Trading") and the most it can cost. A Max move back takes everything, leaving the fee behind when the fee comes out of a token being moved.

**Opening an app.** An app opens straight in with the account picked for it last (else the account used there before, the last used one, or the first). Apps never create or fund accounts: when the picked account lacks a token, the app says so ("Trading holds 0 USDC. This needs 5.") with "Add funds", which opens the Accounts page with that token prefilled. Accounts made per app before this change stay, as accounts with their old names.

**When no sub-wallet is needed.** Native SNAP! modules (private swaps, perps and prediction markets) never move money out of the vault. The vault itself holds the encrypted position.

#### Receiving through a sub-wallet (private receive)

A private transfer hides the amount but not the addresses: everyone can see that the payer sent something to you. To hide that too, receive into a sub-wallet:

1. **Get a one-time address.** Open Receive, then **Private**, and tap "New one-time address" (with an optional label), or create a payment request with "Private receive" on (the default for USDC). The app derives a fresh sub-wallet and shows its address with a QR code, or a request link that pays it. Use one per payer or per payment, so two payers can't tell they paid the same person.
2. **The payer pays it.** They see an address with no history. They never see your main address, your balance or your other payments.
3. **The money moves into your private balance.** Tap "Move to private balance": the one-time address deposits it into the relay, encrypted and locked to your main account, and your main wallet withdraws it later, after a random delay. On-chain, your main account is seen taking an amount-hidden payout from the same relay bucket, alongside other people's deposits, so it isn't shown which deposit was yours. If the bucket holds fewer people than the minimum crowd, the app waits, and offers a warned "Move anyway".
4. **The Private tab shows each one-time address** as waiting, paid, moving or arrived, and what it received.

A fresh address has no BNB for gas, and sending it some from your main wallet would link the two. So the one-time address signs the sweep, SNAP!'s backend submits it and pays the gas (this uses EIP-7702, which works on BNB testnet), and takes 0.3 USDC per move from the received amount. Only USDC can be moved for now, because it is the only token with a relay.

If the payer sends confidential tokens, even the amount stays hidden. If they send ordinary tokens, the amount paid to the one-time address is public, but not that it was paid to you.

### Secret rules
Rules are stored encrypted. The keeper checks them against public prices and learns only "fire" or "don't fire". Nobody can see your stop-loss, your limits or your liquidation protection, so nobody can hunt them.

## Features

This section describes the product. What is live on testnet today is in [Status](#status). Everything under Wallet basics, Security, Network privacy and Apps is live on testnet now. Under Trade and invest, the protocols other than PancakeSwap and SNAP!'s own modules are mainnet-only and come once SNAP! runs there.

### Wallet basics
- **Create a wallet in the app.** Keys are generated in your browser from a 12-word recovery phrase and encrypted with your passcode (scrypt, then AES-GCM). Create, restore, unlock, lock and remove the wallet; show the phrase or one account's private key behind the passcode.
- **Get test tokens:** one tap gives a new wallet 0.01 tBNB for gas plus 100 USDC, 1 NVDA and 1 TSLA, already private. One claim per address per 24 hours.
- **Private balance:** dollars (Zama's official confidential USDC), BNB and other assets, all encrypted, readable only by you.
- **Send** to any address. The amount is encrypted.
- **Receive** with your address, shown as a QR code, with Copy and Share.
- **Payment requests** ("$45 for dinner", with an optional note): a QR code and a link as a web address (for example `https://snapwallet.xyz/#snap:pay?r=...`; the request rides in the URL fragment, which browsers never send to the server). Opening the link, or pasting it into Send, opens a Pay page that shows the amount, who gets it and what is public, and pays from the main account. Before paying a normal request, the app checks the link's payee and token against the request on-chain, so an edited link is refused. The amount and note are readable by anyone with the link; on-chain the amount stays hidden. A normal request is an on-chain transaction: the payer sees your address, and only you can see whether it was paid in full. A private request (USDC only) is off-chain and pays a fresh one-time address.
- **Private receive** (USDC only): get a fresh one-time address for each payer or payment request, with a QR code. The payer never learns your main address. "Move to private balance" then moves the money into your private balance through the relay; SNAP!'s backend takes 0.3 USDC per move for the gas it pays.
- **Shield and unshield:** turn public tokens (USDC, BNB, NVDA, TSLA) into private ones and back; the amount crossing is public. A Home row offers to shield public tokens sitting at your address. Unshielded BNB comes back as WBNB.
- **Gas account** (like Rabby's gas top-up): top it up once with private USDC. With "Cover network fees automatically" on (Profile), the SNAP! gas station pays network fees for your main account when it runs low on BNB (it sends the BNB first; your main account never uses EIP-7702). Your main account needs no BNB at all: when the gas account is short, the confirmation sheet puts a top-up from your private USDC first, and when the main account has no BNB even for that top-up, the station advances a little BNB (at most 0.003 tBNB, once a day) and takes it back from the top-up. When nothing can pay, the action says so before you confirm. The station also pays the fees of your accounts when they hold no USDC, WBNB or BNB to pay their transactions with (then the SNAP! server learns the account is yours). The confirmation sheet says when the fee comes from the gas account. The station charges the BNB at the oracle price plus 2%.
- **Activity history** of everything you did, readable only by you.
- **Public view:** see your wallet the way everyone else sees it: which tokens it holds, its public balances, and its transfers with addresses and times, every private amount blacked out (in each account's settings, main account and sub-wallets).
- **Accountant view:** give an accountant read access to your private balances and transfers until an end date (7, 30 or 90 days, or a year), and revoke it early. It uses Zama's decryption delegation, one transaction for every token. The accountant opens it in their own SNAP! wallet under "View an account shared with you".
- **Connect to websites** (extension): a website connects to an account, a new one made for it by default or one of yours picked in the connect sheet, so your main account is never exposed to a dApp. Each request opens a sheet in the side panel; connected sites are listed in Profile.

### Security
- **Passcode lock:** the app locks itself after a time you choose (every time, 5 minutes, 15 minutes by default, 1 hour, 4 hours or 1 day), and your keys are encrypted with your passcode. The unlock key is kept in this tab's session storage only, so a new tab asks for the passcode; locking or removing the wallet locks every open tab.
- **Recovery phrase:** back up one recovery phrase; it restores your wallet and every sub-wallet.
- **Spending limits per account:** for the main account, the most per transaction and per day; for a sub-wallet, the most it can hold and the most moved into it per day. The app checks them before signing. They are not enforced on-chain.
- **Review before you sign:** a confirmation sheet before every signature: a plain title and rows, what is public and what stays private, the signing account, the fee, how many signatures the action takes, and a Details section with the decoded contract call. One sheet per action, even when it takes several signatures; a relay withdrawal is covered by its deposit's sheet, and liquidation protection is confirmed once, when it is turned on. Confirm becomes active after 800 ms, so a stray tap can't approve. Website requests in the extension get the extension's own sheet.
- **Address book:** save the addresses you pay often, pick them in Send, manage them in Profile. Contacts stay on this device and are removed with the wallet. A mixed-case address whose capitals don't match its checksum is refused, here and in Send.
- **Approvals:** see and revoke what each sub-wallet has allowed a protocol to spend (in the sub-wallet's settings).
- **Separate sub-wallets:** a protocol you use can only ever reach what you moved into its sub-wallet.
- **No framing:** the web and mobile apps refuse to be shown inside another site's frame (`frame-ancestors 'none'`, `X-Frame-Options: DENY`), and links out send no referrer.

### Trade and invest

| Category | What you can do | Mode | Protocols |
|---|---|---|---|
| **Swaps** | Swap any listed asset; hidden limit orders and buy-the-dip rules | Native: batched encrypted swaps executed on PancakeSwap | PancakeSwap |
| **Perpetuals** | Long or short crypto and stocks with leverage; hidden size, side, stop-loss, take-profit and liquidation price | Native private perps; or shielded sub-wallets on public perp DEXs | SNAP! perps, Aster |
| **Prediction markets** | Bet on outcomes; your positions stay hidden until resolution | Native private markets; or shielded sub-wallets | SNAP! markets, Predict Fun |
| **Options** | Buy and sell calls and puts without revealing your strategy | Shielded sub-wallets; native module planned | SOFA |
| **Tokenized stocks** | Buy and hold stocks like NVDA and TSLA privately, 24/7 | Native confidential versions of stock tokens | bStocks, xStocks, Ondo |
| **Treasuries and yield** | Hold tokenized T-bills or lend for yield without showing your cash position | Shielded sub-wallets; native fund shares planned | USYC, BUIDL, Venus, Lista DAO |
| **Meme coins** | Join launches and trade without broadcasting your entries | Shielded sub-wallets | Four.meme |

### One portfolio
- **Everything in one place:** vault balances, sub-wallet balances, and every position on every connected protocol.
- **Live profit and loss, margin, health factor and liquidation price** for each position, computed in your browser from data only you can read.
- **Risk at a glance:** positions closest to liquidation, total exposure per asset, total collateral.
- **Alerts** on Home when a position nears liquidation or protection acts, with opt-in browser notifications.

### Manage positions
- **Open and close** positions from the wallet, on native modules and on connected protocols. (SNAP! perps closes a position whole; it has no partial close and no add-margin.)
- **Secret stop-loss and take-profit** on any position, native or external.
- **Liquidation protection:** turned on in the main account's settings, with a health level of 1.1, 1.2, 1.5 or 2.0. On SNAP! perps it sets a hidden, encrypted stop-loss at the price where the position's health would fall to that level, and the keeper's one-bit check closes it there before it can be liquidated. A position already at or below the level is closed. "Top up margin" is shown as not supported, because the perps contract has no way to add margin. The app places and updates these stops while the wallet is unlocked in an open tab; once placed, the keeper enforces them on its own. Sub-wallet positions on public protocols are not protected automatically yet (each protocol needs its own SnapRules close action).
- **Price rules:** "sell if it drops to X", "buy if it drops to Y", all encrypted.
- **Sweep and consolidate:** bring sub-wallet funds back into the vault through the relay.

### Network privacy
- **Nym where it protects you.** Every request has a route class: **public** (names none of your addresses: prices, pool reserves, block number, gas price, Zama's public keys), **main account** (its balances, transactions, the gas station, the faucet), or **account** (names one of your accounts: its balances, nonce, allowances, positions, sends, the sponsor, relay withdrawals, its Zama proofs and decryption, and every app server: Aster, Predict.fun, Flap, Venus). The rule is in `utils/src/routing.ts`; the class is fixed where each request is made. Built on `@nymproject/mix-fetch` 3.1.2.
- **Three modes**, in Profile > Privacy:

  | mode | public | main account | accounts | your own RPC may carry |
  |---|---|---|---|---|
  | **Balanced** (default) | direct | direct | Nym | public + main only |
  | **Maximum** | Nym | Nym | Nym | public + main only (through Nym) |
  | **Fast** | direct | direct | direct | everything |

  Balanced treats the main account as your public identity (it is public on-chain already, and Zama encrypts its amounts), so Home loads without waiting for Nym, while no RPC node, SNAP!'s server or app server can tie one of your accounts to your IP address. Fast says plainly: "Your RPC provider can link your accounts to you." Whoever had turned Nym off before gets Fast; everyone else gets Balanced, and nobody lands in Maximum without choosing it.
- **In every mode:** no single request names two of your addresses (the one exception, a fee your gas account pays for an account, is asked in the sheet), anything the wallet can't classify goes through Nym, and outside Fast your own RPC URL, which carries your API key, never carries a request naming one of your accounts.
- **Timing:** an account's reads through Nym wait 2 to 6 s (random) after any main-account action, account requests start 250 to 900 ms apart, and accounts refresh on their own jittered timer, never in lockstep with the main account's.
- **No clearnet fallback, and bypass protection:** a Nym request fails if the tunnel is down. The page's Content Security Policy lets it reach only its own origin, Nym and, in Balanced, a fixed list of direct hosts (the public BNB testnet nodes, the Sepolia RPC, Zama's relayer and key bucket, SNAP!'s backend); app servers are never listed, so code that skips the routed fetch can't reach them directly (secure WebSockets stay allowed, because the Nym gateway needs one; see [docs/ROUTING-REPORT.md](docs/ROUTING-REPORT.md)).
- **Visible:** the Network panel states the rule for the mode and counts this session's requests by class and route; account activity carries a small "via Nym" marker.
- **Network panel** (Profile): tunnel state and setup time, the exit IP an echo service sees (and that a direct request is blocked), a self-test, latency per kind of request, a log of recent routes, and "Copy routing report".
- **Reads never bundle two of your addresses:** the main account's blockchain reads are batched; anything naming a sub-wallet or a one-time address, and every website's read in the extension, goes in a request of its own, so the RPC provider never sees two of your addresses in one request.
- **Stall detection and reconnect:** Nym's client can say "ready" while its tunnel has stopped forwarding. After a few slow failures with nothing answered for a while, the app sends two check requests; if neither answers, the tunnel counts as down and requests fail at once instead of waiting. A bar on every screen offers Reconnect; in Maximum it reconnects by itself (a page reload) when no transaction is waiting for its answer and you aren't typing, at most 3 times in 15 minutes. In Balanced the tunnel opens lazily and never reloads the page by itself.
- Price quotes on the web come from the app's own server, which asks Binance and Yahoo for everyone, so no user IP reaches them. Token logos are served from the app itself. Details and the known exceptions are in [docs/ROUTING-REPORT.md](docs/ROUTING-REPORT.md).

### Apps
- **Web app** for desktop, live at [snapwallet.xyz](https://snapwallet.xyz).
- **Mobile app** (`apps/mobile`), the same wallet UI in a mobile layout, installable on your phone as a progressive web app, live at [m.snapwallet.xyz](https://m.snapwallet.xyz).
- **Browser extension**, a Chrome side panel running the same wallet UI and the same mixnet routing, with Zama's key shipped inside it. It stands in for your wallet on websites (EIP-1193, announced through EIP-6963), with one sub-wallet per site, a request sheet in the side panel, and a cap on how many requests each site may have open. See [apps/ext/README.md](apps/ext/README.md).

## What stays private

| | Native modules | Shielded sub-wallets |
|---|---|---|
| Your balance and positions | Encrypted | Visible on the protocol, not linkable to you |
| Size, side, entry, liquidation price | Encrypted | Visible, not linkable to you |
| Stop-loss, take-profit, limits, rules | Encrypted | Encrypted |
| That an address is yours | Your vault address is public | Hidden: derived and funded through the relay |
| Who paid you | Visible for payments to your main address | Hidden with private receive |
| Your IP address | Balanced: hidden by Nym for everything that names an account; seen with the main account and public reads. Maximum: hidden by Nym, except from the app's own server (and Cloudflare in front of it) and Nym's directory and entry gateway | Same |

Honest limits:
- **A normal send or receive hides the amount, not the addresses:** anyone can see who paid whom. Private receive hides that a payment was to you.
- **Amounts crossing the public boundary are public:** shielding, unshielding, funding a sub-wallet out of the relay, and ordinary tokens paid to a one-time receive address. A payment link's amount and note are readable by anyone who has the link.
- **Private receive is USDC only** (the only token with a relay), and SNAP!'s backend takes 0.3 USDC per move for the gas it pays; a one-time address that received both public and private USDC is moved in two sweeps, 0.3 USDC each. A moving payment only advances while a wallet is open, because the wallet itself sends the relay withdrawal.
- **Unlinkability depends on the crowd:** a sub-wallet funded right after you deposit, with a matching amount, can be correlated. The relay batches and delays payouts to make this hard; it can't make it impossible with few users.
- **Public protocols see their own positions:** a sub-wallet's position on Aster is public; it's just not yours as far as anyone can tell.
- **Zama's official confidential USDC** lets observers chosen by Zama's DAO decrypt balances, as a compliance feature.
- **The mixnet is slow:** in Maximum a private send takes about 39 s and a swap about 2.5 minutes end to end. Balanced keeps the main account off the mixnet, so its sends and balance skip that cost; an account's steps still pay it.
- **Balanced shows your IP with your main account** to the RPC node, Zama's relayer and SNAP!'s server. That is the trade: the main account is public on-chain already and its amounts are encrypted. Choose Maximum to hide it too.
- **One exit for every account:** all of a wallet's Nym requests leave through the same Nym exit during a session. Unbatched reads keep your addresses out of the same request, and the quiet window and spacing blur their timing, but the exit's IP address could still link your accounts to one another (not to your IP).
- **SNAP! sends every account transaction:** an account's transactions are sponsored batches sent from SNAP!'s sponsor address, so on-chain anyone can see the account uses SNAP!, though not whose it is. Paid in the account's own USDC or WBNB, the backend learns nothing more. Paid by your gas account (only when the account holds neither, with "Cover network fees automatically" on), SNAP!'s backend learns that the account is yours and keeps it in your gas account's history; the sheet says so first. Turn the switch off to keep that from the backend.
- **Our backend** submits relay withdrawals and sweeps, runs the faucet, and serves the activity index, so it sees which addresses it acts for and which address's activity is asked for: from your IP for the main account in Balanced, through the mixnet (not from which IP) for your accounts.
- **Spending limits and liquidation protection run in the app.** Limits are checked before signing, not on-chain, and the settings and what was spent are kept unencrypted on this device, keyed by each account's address (so whoever can read this browser's storage sees which addresses have limits set). Protection places its hidden stop-losses only while the wallet is unlocked in an open tab (the keeper then enforces them without the app).
- **The Zama decryption permit is signed without a sheet:** one signed permit per session lets the app decrypt your own balances; it moves nothing, so it gets no confirmation sheet.
- **Contacts are stored unencrypted** on this device, like bookmarks, and never leave it.
- **Websites can tell the extension is installed:** like any wallet extension, it announces itself to every page. A site learns nothing else until you connect it, and then only its own sub-wallet's address; the site itself still sees your IP, because it loads in the browser as usual.
- **Testnet first:** Zama's confidential tokens are not on BNB mainnet yet; Zama on BNB Chain runs on testnet until its mainnet launch, planned for Q1 2027. Protocols that only exist on mainnet are connected through sub-wallets once SNAP! runs there.

## Repository layout

| Path | What it is |
|---|---|
| `contracts/` | Solidity contracts, tests and deploy scripts (Hardhat 3, Zama FHEVM, BNB Smart Chain testnet) |
| `utils/` | Shared TypeScript: chain configuration, contract addresses and ABIs, encryption helpers |
| `backend/` | The keeper service: prices, rule checks, swap batches, relay payouts, delayed releases, the faucet, the pool keeper |
| `wallet-ui/` | The React wallet UI shared by web, mobile and the extension; `wallet-ui/nym/` is the Nym routing ([README](wallet-ui/nym/README.md)). Building a screen: [docs/UI-GUIDELINES.md](docs/UI-GUIDELINES.md) |
| `apps/web/` | Web app (Next.js, standalone build in Docker) |
| `apps/mobile/` | Mobile app, installable as a progressive web app (Next.js) |
| `apps/ext/` | Browser extension (WXT, React, Chrome MV3 side panel) |
| `docs/` | Product spec, architecture, routing report, submission write-up |

## Commands

Needs Node.js 22.23.4 or newer.

```sh
npm install          # once, from the root
npm run dev          # web (localhost:3000), mobile (localhost:3001) and backend together
npm run dev:ext      # the browser extension, in its own browser window
npm run build
npm test
```

The apps live on one domain (`snapwallet.xyz` by default; `SNAP_DOMAIN` at build time, `WEB_DOMAIN` on the server). Moving them to another: [docs/SWITCH-DOMAIN.md](docs/SWITCH-DOMAIN.md).

## Status

As of 22 December 2026.

| Part | State |
|---|---|
| Contracts: relay, private swaps, payment requests, perps, prediction markets, rules, sub-wallet account | Built, 96 tests, independently reviewed with fixes, live on BNB testnet |
| Wallet core (`utils`) live on testnet | Keys, balances, shield, send, swaps, sub-wallets and relay, payment requests, private receive, activity, perps, prediction markets, sub-wallet rules, portfolio, accountant read access (grant, revoke, read as), sub-wallet approvals and revoke, the public view, and signing for websites through a site's sub-wallet; demo mode for everything. Clear signing: a confirmation hook before every signature (`SnapConfig.confirm`), with the decoded call and one ask per planned action (`ActionOptions.intent`). The main account's blockchain reads are batched (JSON-RPC batches and Multicall3); reads naming a sub-wallet or one-time address, and websites' reads, go on separate unbatched clients. Routed RPC calls time out after 60 s and retry once. Payment links are checked against their on-chain request (payee and token) before paying |
| Backend | Running on the home server at `https://api.snapwallet.xyz`: prices, swap batches, relay withdrawals and cover deposits, unwraps, activity index, perps keeper, sub-wallet rules, prediction market settlement, sponsored private-receive sweeps, the test-token faucet, and the pool keeper. Security pass done: faucet and sweep abuse limits, a keeper reserve (0.1 tBNB by default) below which only price posts are sent, request timeouts, pool keeper guards (a minimum output at the oracle price, at most 0.2 tBNB sold per day by default), and a cap on the activity index |
| Web app | Live at `https://snapwallet.xyz`: Next.js standalone build in Docker on the home server, behind Traefik and a Cloudflare Tunnel. Live mode by default, demo mode in Profile. Refuses framing and sends no referrer |
| Mobile app | Live at `https://m.snapwallet.xyz`: its own Docker service on the home server, behind the same Traefik and Cloudflare Tunnel. The same wallet UI, installable as a progressive web app, with an offline page from its service worker. Refuses framing and sends no referrer |
| Onboarding and keys | Create (passcode, 12 words, 3-word check), restore, unlock, auto-lock, lock, show phrase, reveal one account's private key, remove wallet. The unlock key lives in this tab's session storage only (a new tab asks for the passcode); locking or removing locks every tab |
| Zama in the browser | Cross-origin isolated pages (COOP `same-origin`, COEP `credentialless`), so encryption is multi-threaded (Safari ignores `credentialless` and runs single-threaded, which still works). Zama's public key and CRS are mirrored at build time on the web and mobile apps' own sites (snapwallet.xyz, m.snapwallet.xyz) and shipped inside the extension, and still checked against on-chain digests; the key starts loading at unlock |
| Nym routing | Live in web, mobile and the extension: the Balanced network mode (default; accounts through Nym, public data and the main account direct), Maximum (everything through Nym) and Fast (no Nym), with each request's class fixed where it is made, a Content Security Policy per mode, no clearnet fallback for a Nym request, and the Network panel's counts by class. Stall detection: a tunnel that stops answering while Nym reports ready is noticed, requests then fail at once, and a reconnect bar on every screen reconnects by itself when it is safe (at most 3 automatic reloads per 15 minutes). Tested by cutting the network: the bar showed after 94 s, requests then failed in 1 ms, and the wallet worked again 38 s after the network came back. Network panel, self-test and routing report built. Measured in [docs/ROUTING-REPORT.md](docs/ROUTING-REPORT.md) |
| Test-token faucet | Buy, then Get test tokens: 0.01 tBNB plus 100 USDC, 1 NVDA and 1 TSLA wrapped straight into the private balance. One claim per address per 24 h, 30 claims per hour overall; it refuses while the keeper holds less than 0.31 tBNB |
| Pool keeper | Every 10 minutes, trades the PancakeSwap testnet pools behind the swap batchers back to the oracle price when they are more than 1% off. The batchers cancel any batch more than 3% from the oracle (the sandwich guard); before this job, testnet pools had drifted 2 to 7% and USDC to BNB batches were cancelled. The USDC/WBNB pool was also deepened to about 1,051 USDC and 2.40 BNB |
| Liquidation protection and alerts | Hidden stop-loss at the chosen health level on SNAP! perps, enforced by the keeper; alerts on Home and opt-in browser notifications. The app places the stops while the wallet is unlocked; the keeper enforces them. Main account only; not for sub-wallet positions on public protocols yet |
| Spending limits | Per account, checked in the app before signing; not enforced on-chain |
| Browser extension | Chrome MV3 side panel with the same UI and routing, and Zama's key shipped inside it. Website connections through one sub-wallet per site: an EIP-1193 provider announced through EIP-6963, a background relay, a request sheet whose approve button arms after a moment, per-site request limits, connected sites in Profile; websites' reads go on a separate unbatched client. Test page: `apps/ext/test-dapp.html` |
| Receive, payment requests, shield | Receive page with Address (QR code), Private (one-time addresses, "Move to private balance" through the USDC relay, relay progress) and Request (QR code and link, "Check payment"); the Pay page for request links; the Shield page and a Home row for public tokens worth shielding. Private receive is USDC only, 0.3 USDC per move; a moving payment advances only while a wallet is open (the wallet checks every minute). In demo mode, requests live in memory only |
| Confirmation sheet | Before every signature (`wallet-ui/ConfirmSheet.tsx`), one per planned action; relay withdrawals pre-confirmed by their deposit's sheet; protection confirmed once when turned on; Confirm arms after 800 ms. Live-tested on testnet through Nym: exactly one sheet per action (request, pay, private receive move, unshield, shield with two signatures). The session's Zama decryption permit is signed without a sheet (it moves nothing) |
| Address book | Contacts on this device, used in Send, managed in Profile, removed with the wallet; mixed-case checksum typos refused (also in Send) |
| Accountant access, approvals, public view | Live: read access with an end date (Zama ACL decryption delegation), grant, revoke and "View an account shared with you"; each sub-wallet's approvals with revoke; the public view of each account |
| Not live in the core yet (hidden in live mode) | Manual swap claim (the backend claims for users) |
| EIP-7702 on BNB testnet | Checked with real transactions; works with gas paid by the backend |
| Sponsored account transactions | Every account transaction is one `SnapSubAccount.executeSigned` batch sent by the backend (`POST /sponsor/quote`, `/sponsor/execute`); the fee is paid back in the account's USDC or WBNB, else by the gas account, else self-paid in BNB as one transaction. A move back of several tokens is one transaction. Batches up to 6M gas and 16 calls, split between tokens above that |
| Protocol connectors beyond PancakeSwap (Aster, Venus, …) | Mainnet only; on the roadmap |

- **End-to-end tests:** `npm run test:e2e` builds the web and mobile apps and runs 182 browser tests in demo mode (91 journeys at a phone and a desktop size), plus the mobile offline page: onboarding, Send with the confirmation sheet, Receive and Pay, Shield, the apps (including the private or main-account choice and on-demand funding), the gas account (including a main account with no BNB, paid through a top-up and an advance), Profile and Security, the network modes (Balanced by default, Maximum, Fast, and the migration from the old Nym switch), auto-lock waiting for a transfer, and the reconnect bar (5.4 min for the tests, after the builds). `npm run test:e2e:live` runs one wallet on BNB testnet through Nym (opt-in; it spends faucet funds). See [e2e/README.md](e2e/README.md).

### Live on BNB testnet

| Contract | Address |
|---|---|
| SnapRelay (cUSDC, buckets of 8) | `0x249949ae20734f570fa28824d69bcd7c964aeef3` |
| PaymentRequests | `0xdee42b47cc4e3d7f00d947483aba58dec2ba4712` |
| SnapPerps | `0xa433d936768feaf940c06f426ec735bfd84db4c7` |
| SnapMarkets | `0xad71ecb630a2cbe6128c5d1014376e63224e617b` |
| SnapRules | `0x5bc4c52b484fccade4a8258a679d243d741d3abb` |
| SnapSubAccount (EIP-7702 delegate) | `0xf1004f8d9884A8208B11AE06aD32A9685581449d` (earlier code, still accepted: see `subAccountPrevious`) |
| Swap batchers, wrappers, oracle | See `contracts/deployments/snap-97.json` and `utils/src/generated/deployment-97.json` |

## Disclaimer

Experimental software for a hackathon. It runs on a testnet with test tokens, has not been audited, and is not financial advice or an offer of any financial product. Tokenized stocks and derivatives are regulated in many countries.
