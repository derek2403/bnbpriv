# SNAP!

**One wallet for everything you do on BNB Chain (paying, swapping, trading perps, betting on predictions, buying tokenized stocks, earning yield), and nobody can see what you own, what you hold, or where you get liquidated.**

Built on [Zama](https://docs.zama.org/protocol)'s fully homomorphic encryption (FHE) and the [Nym](https://nym.com) mixnet, for the [BNB Privacy Hackathon](https://www.hackquest.io/hackathons/BNB-Privacy-Hackathon).

> **Status, 21 December 2026:** the repository has just been restructured. This README describes the product being built; [Status](#status) says what works today. Design details are in [docs/SPEC.md](docs/SPEC.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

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

### Mode 2: shielded sub-wallets
Public protocols can't run on encrypted data, so their positions are visible. What SNAP! hides is **who owns them**:
- **A fresh address per protocol or position.** Its key is derived from your main wallet's secret, so only you can find your sub-wallets, and nothing on-chain connects them to you or to each other.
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

1. **Create it.** The app derives a new key from your main wallet's secret, for example "sub-wallet #3 for Aster". Nothing goes on-chain, so the address has no history and no link to you. Because it is derived, your main wallet's recovery restores every sub-wallet; there is nothing extra to back up.
2. **Fund it with only what the position needs.** To open a $1,000 position, only $1,000 leaves the vault. A hacked or broken protocol can reach that $1,000 and nothing else. The money goes through the relay, never straight from you: going in, the amount is encrypted and looks like every other user's deposit; coming out, it arrives as a normal token (the protocol needs real tokens), in a batch and after a delay, so it can't be matched to your deposit.
3. **The sub-wallet signs.** The app holds the sub-wallet's key and signs with it for you. You tap "Open long on Aster" in SNAP! and confirm; the app signs as the sub-wallet in the background. Your main key never touches the protocol.
4. **Your main wallet stays in charge.** The app knows every sub-wallet's address, so it reads their positions, profit and loss and liquidation prices from each protocol into your portfolio. Closing, adjusting and secret stop-losses all go through the sub-wallet's key.
5. **Bring the money back.** When the position closes, the funds go from the sub-wallet through the relay back into the vault, where they are encrypted again.

**Gas.** A sub-wallet also needs BNB to pay transaction fees. Sending that BNB straight from your main wallet would link the two, so gas travels through the relay together with the funds. Later, a gas sponsor can pay fees on the sub-wallet's behalf (BNB Chain supports this through EIP-7702 smart accounts), at the cost of trusting the sponsor not to keep records of which sub-wallets it pays for.

**When no sub-wallet is needed.** Native SNAP! modules (private swaps, perps and prediction markets) never move money out of the vault. The vault itself holds the encrypted position.

#### Receiving through a sub-wallet (private receive)

A private transfer hides the amount but not the addresses: everyone can see that the payer sent something to you. To hide that too, receive into a sub-wallet:

1. **Get a one-time address.** Tap "Private receive" or create a payment request; the app derives a fresh sub-wallet and shows its address or QR code. Use one per payer or per payment, so two payers can't tell they paid the same person.
2. **The payer pays it.** They see an address with no history. They never see your main address, your balance or your other payments.
3. **The money moves into your private balance.** The sub-wallet deposits it into the relay, encrypted, and your main wallet withdraws it later, after a random delay. Nothing on-chain connects the one-time address to you.
4. **Your portfolio shows it as incoming** until it arrives.

A fresh address has no BNB for gas, and sending it some from your main wallet would link the two. So SNAP!'s backend pays the gas for that relay deposit and takes a small fee from the received amount (this uses EIP-7702 and still has to be tested on BNB testnet). A payment received in BNB can pay its own gas.

If the payer sends confidential tokens, even the amount stays hidden. If they send ordinary tokens, the amount paid to the one-time address is public, but not that it was paid to you.

### Secret rules
Rules are stored encrypted. The keeper checks them against public prices and learns only "fire" or "don't fire". Nobody can see your stop-loss, your limits or your liquidation protection, so nobody can hunt them.

## Features

### Wallet basics
- **Create a wallet in the app.** Keys are generated in your browser and protected by a passcode, with a recovery phrase to back up.
- **Private balance:** dollars (Zama's official confidential USDC), BNB and other assets, all encrypted, readable only by you.
- **Send** to any address or contact. The amount is encrypted.
- **Receive** with your address, a QR code, or a **payment request** ("$45 for dinner"). Only you can see whether it was paid in full. The amount is encrypted, but the payer sees your address.
- **Private receive:** get a fresh one-time address for each payer or payment request. The payer never learns your main address, and nothing on-chain links the payment to you. The app then moves the money into your private balance through the relay.
- **Shield and unshield:** turn public tokens into private ones and back.
- **Activity history** of everything you did, readable only by you.
- **Public view:** see your wallet the way everyone else sees it: addresses and times, every amount blacked out.
- **Accountant view:** let an accountant read your account for a fixed period, then it expires.
- **Connect to any website** through a sub-wallet, so your vault is never exposed to a dApp.

### Security
- **Passcode lock:** the app locks itself, and your keys are encrypted with your passcode.
- **Recovery phrase:** back up one recovery phrase; it restores your wallet and every sub-wallet.
- **Review before you sign:** every transaction and signature is shown in plain words before you confirm it.
- **Address book:** save the addresses you pay often, to avoid copy-paste mistakes.
- **Approvals:** see and revoke what each sub-wallet has allowed a protocol to spend.
- **Separate sub-wallets:** a protocol you use can only ever reach what you moved into its sub-wallet.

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
- **Alerts** when a position nears liquidation or a rule fires.

### Manage positions
- **Open, add to, reduce and close** positions from the wallet, on native modules and on connected protocols.
- **Secret stop-loss and take-profit** on any position, native or external.
- **Liquidation protection:** automatically top up margin or reduce a position before it is liquidated, with the threshold hidden.
- **Price rules:** "sell if it drops to X", "buy if it drops to Y", all encrypted.
- **Sweep and consolidate:** bring sub-wallet funds back into the vault through the relay.

### Network privacy
- **Every request goes through the Nym mixnet:** blockchain reads, transactions, Zama's relayer and price data. RPC nodes and APIs never see your IP address next to your activity.
- **Bypass protection:** the app blocks direct connections, so nothing leaks around the mixnet by accident.
- **Network panel:** shows your IP with and without the mixnet, the connection state, and the latency of each kind of request.

### Apps
- **Web app** for desktop.
- **Mobile app**, installable on your phone as a progressive web app.
- **Browser extension**, which can stand in for your wallet on any website and connect each site through its own sub-wallet automatically.

## What stays private

| | Native modules | Shielded sub-wallets |
|---|---|---|
| Your balance and positions | Encrypted | Visible on the protocol, not linkable to you |
| Size, side, entry, liquidation price | Encrypted | Visible, not linkable to you |
| Stop-loss, take-profit, limits, rules | Encrypted | Encrypted |
| That an address is yours | Your vault address is public | Hidden: derived and funded through the relay |
| Who paid you | Visible for payments to your main address | Hidden with private receive |
| Your IP address | Hidden by Nym | Hidden by Nym |

Honest limits:
- **A normal send or receive hides the amount, not the addresses:** anyone can see who paid whom. Private receive hides that a payment was to you.
- **Amounts crossing the public boundary are public:** shielding, unshielding, funding a sub-wallet out of the relay, and ordinary tokens paid to a one-time receive address.
- **Unlinkability depends on the crowd:** a sub-wallet funded right after you deposit, with a matching amount, can be correlated. The relay batches and delays payouts to make this hard; it can't make it impossible with few users.
- **Public protocols see their own positions:** a sub-wallet's position on Aster is public; it's just not yours as far as anyone can tell.
- **Zama's official confidential USDC** lets observers chosen by Zama's DAO decrypt balances, as a compliance feature.
- **Testnet first:** Zama on BNB Chain runs on testnet until its mainnet launch, planned for Q1 2027. Protocols that only exist on mainnet are connected through sub-wallets once SNAP! runs there.

## Repository layout

| Path | What it is |
|---|---|
| `contracts/` | Solidity contracts, tests and deploy scripts (Hardhat 3, Zama FHEVM, BNB Smart Chain testnet) |
| `utils/` | Shared TypeScript: chain configuration, contract addresses and ABIs, encryption helpers |
| `backend/` | The keeper service: prices, rule checks, swap batches, relay payouts, delayed releases |
| `apps/web/` | Web app (Next.js) |
| `apps/mobile/` | Mobile app, installable as a progressive web app (Next.js) |
| `apps/ext/` | Browser extension (WXT, React) |
| `docs/` | Product spec and architecture |

## Commands

Needs Node.js 22.23.4 or newer.

```sh
npm install          # once, from the root
npm run dev          # web (localhost:3000), mobile (localhost:3001) and backend together
npm run dev:ext      # the browser extension, in its own browser window
npm run build
npm test
```

## Status

| Part | State |
|---|---|
| Repository structure: contracts, utils, backend, web, mobile, extension | Set up; web, mobile and the extension share one React wallet UI in `wallet-ui/` |
| Contracts: relay, private swaps, payment requests, perps, prediction markets, rules, sub-wallet account | Built, 96 tests, independently reviewed with fixes, live on BNB testnet |
| Wallet core (`utils`) live on testnet | Keys, balances, shield, send, swaps, sub-wallets and relay, payment requests, private receive, activity, perps, prediction markets, sub-wallet rules, portfolio; mock mode for everything |
| Backend | Running on the home server: prices, swap batches, relay withdrawals and cover deposits, unwraps, activity index, perps keeper, sub-wallet rules, prediction market settlement, sponsored private-receive sweeps. API at `https://api.snapwallet.xyz` |
| EIP-7702 on BNB testnet | Checked with real transactions; works with gas paid by the backend |
| Nym routing in the browser alongside Zama | Proven in a spike; to be built into the apps |
| Apps (web, mobile, extension) | Wallet UI preview in `wallet-ui/` (holdings, portfolio, accounts, apps); being connected to the wallet core |
| Protocol connectors beyond PancakeSwap (Aster, Venus, …) | Mainnet only; on the roadmap |

### Live on BNB testnet

| Contract | Address |
|---|---|
| SnapRelay (cUSDC, buckets of 8) | `0x249949ae20734f570fa28824d69bcd7c964aeef3` |
| PaymentRequests | `0xdee42b47cc4e3d7f00d947483aba58dec2ba4712` |
| SnapPerps | `0xa433d936768feaf940c06f426ec735bfd84db4c7` |
| SnapMarkets | `0xad71ecb630a2cbe6128c5d1014376e63224e617b` |
| SnapRules | `0x5bc4c52b484fccade4a8258a679d243d741d3abb` |
| SnapSubAccount (EIP-7702 delegate) | `0x3596da42a72bb78caf31f9295c2d9373141958db` |
| Swap batchers, wrappers, oracle | See `contracts/deployments/snap-97.json` |

## Disclaimer

Experimental software for a hackathon. It runs on a testnet with test tokens, has not been audited, and is not financial advice or an offer of any financial product. Tokenized stocks and derivatives are regulated in many countries.
