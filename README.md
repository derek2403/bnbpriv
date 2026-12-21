# Blindspot

**Private perpetual futures for crypto and stocks on BNB Chain.**

Your balance, and every order and position you hold, are encrypted on-chain: size, direction, margin, limit price, stop-loss and take-profit. No one else can read them: not other traders, not the keeper, not the team.

Blindspot is built on [Zama Protocol](https://docs.zama.org/protocol) (FHEVM) on BNB Smart Chain testnet, for the Zama track of the [BNB Privacy Hackathon](https://www.hackquest.io/hackathons/BNB-Privacy-Hackathon).

> **Status on 21 December 2026: live on BNB Smart Chain testnet.** The contracts are deployed, and deposits, market and limit orders, hidden stops and withdrawals work there with real encryption. The [Status](#status) section tracks what is done.

## The problem

Perpetual futures are the biggest business in DeFi. DefiLlama's derivatives category, which is mostly perp exchanges, shows about $188 million in fees for the 30 days to 18 December 2026.

Almost all of that trading happens in public. On an on-chain perp exchange, anyone can look up a wallet and see how big its position is, which way it points, how much leverage it uses and the price at which it gets liquidated. That has real costs:

- **Liquidation hunting.** When a liquidation price is visible, other traders can push the market to it and profit from the forced sale.
- **Stop hunting.** Where stop orders sit on-chain, everyone can see them and trade into them.
- **Copying and counter-trading.** A profitable wallet gets copied. A large one gets traded against.
- **No room for funds.** A fund or treasury that hedges on-chain shows its whole book to competitors.

Traders accept this because the alternative has been a centralised exchange, where the operator sees everything instead.

## What Blindspot does

- **One private balance.** You deposit once. Your balance, the margin in your orders and positions, and your profit stay encrypted until you withdraw.
- **Encrypted positions.** Size, direction and margin are stored as ciphertexts. The contracts calculate profit, loss and margin on them without decrypting.
- **Hidden limit orders.** A limit order's price is encrypted. It rests until the oracle price reaches it, and only then does the chain learn that it filled. A market order is a limit that is always reached, so the two cannot be told apart.
- **Hidden stop-loss and take-profit.** Trigger prices are encrypted too. Nobody can see where your stop is, so nobody can hunt it.
- **One-bit fills and closes.** When an order fills or a position has to close, the chain learns one thing: "now". It does not learn the limit price, or whether a close was a liquidation, a stop-loss or a take-profit.
- **Pool liquidity.** You trade against a shared liquidity pool at the oracle price, so every order has a counterparty from the first trade.
- **Crypto and stock markets.** Markets are synthetic: they track a price and settle in a stablecoin. No tokens or shares change hands.
- **Readable only by you.** The app decrypts your own account after you sign once with your wallet. A **Public view** switch shows the same screen the way everyone else sees it.

## Testnet deployment

BNB Smart Chain testnet, chain ID 97:

| Contract | Address |
|---|---|
| BlindspotExchange | [`0x9409ba2f5df277884e8ebac72128fcdc137fb5d0`](https://testnet.bscscan.com/address/0x9409ba2f5df277884e8ebac72128fcdc137fb5d0) |
| PriceFeed | [`0xa8b1c1c13dade03e5b987d88550966e9bb6056c4`](https://testnet.bscscan.com/address/0xa8b1c1c13dade03e5b987d88550966e9bb6056c4) |
| TestUSD | [`0x556e28a2ded49f4c2fda4e840cf5d29bbce301f1`](https://testnet.bscscan.com/address/0x556e28a2ded49f4c2fda4e840cf5d29bbce301f1) |

Times measured on testnet on 20 December 2026, from a handful of runs, with the first version of the contracts:

| Step | Time |
|---|---|
| Reading your own encrypted balance | 3 to 4 seconds |
| One close check, from request to signed answer | 8 to 9 seconds |
| Hidden stop-loss, from the price being posted to the position being closed | 11 seconds |
| First order after opening the page, including loading the encryption key | 25 to 30 seconds |

## Run it locally

You need Node.js 22.23.4 or newer. No wallet, test BNB or API key is required.

```sh
npm run setup   # installs contracts/, keeper/ and app/
npm run dev     # starts a local chain, deploys, and runs the keeper and the app
```

Open http://localhost:3000/trade, connect **Local test wallet 1**, press **Enable private trading**, then **Deposit** and **Get 10,000**, and trade. Press **Public view** to see what the rest of the world sees.

The local chain runs Zama's contracts in their development mode, which keeps values in the clear underneath so that tests can check them. Real encryption happens on BNB Smart Chain testnet. Prices come from Hyperliquid's public API, so the keeper and the chart need an internet connection.

| Folder | What it holds |
|---|---|
| `contracts/` | Solidity contracts, tests and the deploy script. `npm test` runs the tests. |
| `keeper/` | Service that posts prices, runs the checks that fill orders and close positions, and sends withdrawals |
| `app/` | Next.js app |

### Deploy to BNB Smart Chain testnet

1. Copy `contracts/.env.example` to `contracts/.env` and fill it in with a fresh, testnet-only key that holds some test BNB.
2. In `contracts/`, load that file into your shell (`set -a; source .env; set +a`) and run `npm run deploy:testnet`.
3. Copy `keeper/.env.example` to `keeper/.env`, add the keeper's key, and run `npm start` in `keeper/`.
4. In `app/`, run `npm run build && npm start`. It uses the testnet once a testnet deployment exists.

### Host the app and the keeper

`compose.yaml` runs both behind an existing Traefik proxy on a Docker network named `proxy`. Neither opens a port on the host.

```sh
cp .env.example .env && chmod 600 .env   # set the domain and the keeper's key
docker compose up -d --build
```

Nothing needs a backup except the keys: all state is on-chain. Run only one keeper per key, because two would send clashing transactions.

## How a trade works

1. **Deposit.** You move test USD from your wallet into Blindspot with one signature and one transaction. The amount is public, as every token transfer is. From then on your balance is encrypted.
2. **Order.** You pick a market, a direction, a size, a leverage, optionally a limit price, and optionally a take-profit and stop-loss. The app encrypts these values in your browser before sending them, and the contract sets the margin aside from your balance.
3. **Fill.** A keeper posts prices and asks the contract whether your order's limit is reached. A market order fills at the first price posted after it.
4. **Hold.** The keeper keeps asking whether your position should be closed. Each answer is a single yes or no.
5. **Close.** You close whenever you want, or the position closes when a check says yes. Your payout goes back into your encrypted balance.
6. **Withdraw.** You ask for an encrypted amount. Once it leaves it is public, so it is decrypted, and the keeper sends it to your wallet.

## What is private and what is public

| Data | Who can see it |
|---|---|
| Balance | Only the trader |
| Position and order size | Only the trader |
| Direction (long or short) | Only the trader, except that a limit order that waits before it fills gives its side away (see below) |
| Margin in each order and position | Only the trader |
| Limit price | Only the trader. Its fill shows that it lies between the last price it waited through and the price it filled at |
| Whether an order is a market or limit order | Only the trader, until a check answers no: a market order never waits |
| That a trader changed the stop-loss or take-profit of an open position | Public, but not the new prices |
| Stop-loss and take-profit prices | Only the trader |
| Liquidation price | Only the trader, because it follows from the hidden values |
| Profit, loss and payout | Only the trader |
| Wallet address, and which markets it has a position in | Public |
| Time an order is placed, and time and oracle price of each fill and close | Public |
| That an order filled, or a position closed, through a keeper check | Public, but not the reason |
| Amounts deposited and withdrawn | Public |
| Pool value and total open interest per market | Encrypted for now. Publishing totals at intervals is planned |

## How it works

Fully homomorphic encryption (FHE) lets a smart contract compute on encrypted numbers without decrypting them. Zama's FHEVM brings that to ordinary Solidity contracts: values such as `euint64` and `ebool` are handles to ciphertexts, and operations on them run on Zama's coprocessors.

```mermaid
flowchart LR
    T[Trader] -->|encrypted order| X[Exchange contract]
    L[Liquidity provider] -->|deposit| P[Liquidity pool]
    X -->|losses and fees| P
    P -->|profits| X
    K[Keeper] -->|prices, checks and withdrawals| X
    X -->|encrypted computation| Z[Zama coprocessors and key network]
    Z -->|one-bit answers and user decryptions| X
```

### One balance

Each trader has one encrypted balance inside the exchange. A deposit adds a public amount to it. Placing an order moves the order's margin out of it, cancelling or closing moves it back, and a withdrawal takes an encrypted amount out. Asking for more than is there takes zero.

### Encrypted orders and positions

Each wallet can hold one order or position per market, with its own margin (isolated margin). Each stores:

- **Encrypted:** size, direction, margin, limit price, stop-loss price, take-profit price.
- **Public:** market, time placed, entry price and time filled.

Profit and loss depend on the encrypted size and on the price move since entry. The price move is public, so the contract multiplies the encrypted size by a public number. Direction decides the sign, and the contract picks the right branch with an encrypted select, so neither branch is revealed.

### Rules without reverts

A contract cannot revert on an encrypted condition, because the revert itself would reveal the answer. An order that breaks a rule therefore becomes an order of size zero, and nothing leaves the balance. This covers too much leverage and more margin than the balance holds. If the pool cannot take an order when it fills, it opens at size zero and its margin goes back to the balance. The app decrypts the result and shows the rejection.

### Hidden limit orders

Every order carries an encrypted limit price. To fill it, a keeper asks the contract whether the latest price reaches the limit: at or below it for a long, at or above it for a short. The contract computes the answer encrypted and makes only that one bit public, the same way as a close check below. A market order uses a limit that is always reached. An order can only fill at a price posted after it was placed.

### The one-bit close check

The same mechanism closes positions. Three things can force a position to close: it falls below its maintenance margin, its stop-loss is hit, or its take-profit is hit. The contract folds all three into one encrypted yes-or-no flag.

```mermaid
sequenceDiagram
    participant K as Keeper
    participant X as Exchange contract
    participant Z as Zama key network
    K->>X: Check this position at the current price
    X->>X: Compute the encrypted close flag
    X->>Z: Mark the flag as publicly decryptable
    K->>Z: Request the flag
    Z-->>K: Yes or no, with signatures
    K->>X: Submit the answer and signatures
    X->>X: Verify, then close and settle if yes
```

- **Only the flag is decrypted.** Size, direction, collateral and trigger prices stay encrypted before, during and after the close.
- **The reason stays hidden.** A liquidation and a stop-loss look the same on-chain. The payout differs, but it is added to an encrypted balance.
- **The price is the checked price.** A yes settles at the price the check used, not at whatever the price is when the answer arrives.
- **Every position has trigger fields.** They are filled with never-reached values when unused, so nobody can tell who has set a stop.
- **Only the latest answer counts.** The signed answer is bound to its own check. A newer check of the same position, or a change to its triggers, voids older answers, and an answer expires after three minutes. A trader cannot save a favourable yes and cash it in later.
- **No cancelling after a yes.** While an order's latest fill check is open, cancelling it needs the signed proof that the answer was no.
- **Anyone can run a keeper.** A check reveals nothing the keeper could exploit, so checks do not need to be permissioned.

### Liquidity pool

The pool holds the confidential stablecoin. On testnet the deployer funds it. Deposits from anyone else are planned. The pool is the counterparty to every trade: it pays winning traders and keeps the losses of losing ones, plus fees.

Nobody funding the pool can see individual positions, so it is protected by public rules that the contract enforces on encrypted values:

- **Exposure limits.** Each market has a public cap on total open interest. An order that would exceed it becomes a zero-size position.
- **Capped profit.** Profit on a position is limited to 100% of its size. The sizes of all open positions together can never exceed the pool, so the pool can always pay every winner in full.
- **Published totals (planned).** Pool value and total open interest per market will be decrypted and published at fixed intervals. Deposits and withdrawals by liquidity providers will settle at those points, at the published value.

### Prices

- **Keeper-posted prices.** A keeper posts oracle prices on-chain. Prices are public.
- **Next-price execution.** An order fills only at a price posted after it was placed, never at the last one before. This stops traders from picking off a stale price at the pool's expense.
- **No stale prices.** A market takes no orders and runs no checks when its last price is more than five minutes old.
- **Testnet source.** The keeper reads prices from Hyperliquid's public API, where the stock markets trade around the clock.

### Fees

- **Trading fee.** A public percentage of the size, charged for opening and again for closing. Both are taken when the position closes.
- **Borrow fee.** A public hourly rate on the size while the position is open. Blindspot uses this in place of a funding rate, because funding depends on the balance of longs and shorts, which is hidden.
- **Keeper fee.** A flat fee in BNB, paid with the order, that covers filling it and closing it. Cancelling returns it. Whoever does the work earns it. It does not pay for checks that answer no, so on testnet the project runs the keeper at its own cost.

## Would it break if the data were public?

This is the question the Zama track asks. For Blindspot the answer is yes:

- **Hidden stops stop working.** A stop-loss that everyone can see is a target. The feature exists only because the trigger price is encrypted.
- **Liquidation hunting comes back.** The liquidation price follows from size, direction and collateral. Publish those and anyone can calculate it.
- **Large traders leave.** The traders who most need this product are the ones who lose the most when their positions are public.

## Trust and known limits

- **Zama's network.** Encrypted computation runs on Zama's coprocessors, and decryption needs a threshold of Zama's key-management nodes. Enough of those nodes acting together could decrypt user data.
- **Public metadata.** An observer sees which wallet trades which market, when, and at what entry price. They do not see how much or which way. A fresh wallet gives more privacy.
- **Public deposits and withdrawals.** Amounts deposited and withdrawn are visible, which puts an upper bound on what a wallet can have at stake. Depositing more than you trade loosens that bound.
- **What a "no" reveals.** Each failed check shows that an order's limit, or a position's liquidation and trigger prices, lie outside the prices seen so far. The levels still ahead stay hidden.
- **Limit orders reveal their side when they fill.** Every check answer is public, including the noes. A long fills when the price falls to its limit and a short when it rises to it, so a no followed by a yes at a different price shows which it was, and roughly where the limit sat. Market orders fill at their first check and give nothing away this way.
- **Changing triggers is visible.** Updating the take-profit or stop-loss of an open position is a public transaction, though the new prices stay encrypted. Setting them with the order avoids this.
- **Orders that never fill cost the keeper.** A resting order that never reaches its price, or a rejected one, is still checked, at most every 20 seconds, at the keeper's expense. The keeper limits how many checks it queues, and puts prices and answers that fill or close ahead of routine checks.
- **Not a matching engine.** Orders are filled by the pool at the oracle price, not matched against each other. Matching encrypted orders between traders needs many encrypted comparisons and no encrypted sorting is available, so a continuous private order book is not practical on-chain today.
- **Totals on quiet markets.** Once totals are published, the pool value can hint at a single trader's result when few traders are active. Longer publication intervals reduce this.
- **Closes are not instant.** A close needs a check, a decryption and a second transaction. Prices also arrive in steps, so a fast market can jump past a stop or a liquidation price, and the position then closes at the worse price. On testnet a hidden stop closed 11 seconds after its price was posted.
- **Encryption takes time.** Against BNB Smart Chain testnet, loading the encryption library and keys in a browser took about 30 seconds once per visit, and encrypting an order took four to five seconds.
- **Keeper and price trust.** If no keeper runs, closes wait. On testnet a single key posts prices, so the price feed is trusted.
- **Throughput.** Every check costs encrypted computation, so the cost grows with open positions and price updates. Larger scale needs batching and checks only on meaningful price moves.
- **Testnet only, unaudited.** Zama Protocol is live on BNB Smart Chain testnet. Zama has announced BNB Chain mainnet for Q1 2027.

## Stack

| Part | Technology |
|---|---|
| Contracts | Solidity, Zama's FHEVM Solidity library, OpenZeppelin Contracts, Hardhat |
| Keeper | TypeScript service that posts prices, runs checks, and submits decryption results for fills, closes and withdrawals |
| App | Next.js, wagmi, and Zama's `@fhevm/sdk` for encrypting inputs and decrypting your own positions |
| Network | BNB Smart Chain testnet (chain ID 97) |

## Status

Ticked items work on BNB Smart Chain testnet and are covered by tests.

- [x] **Testnet check.** Encrypted input, confidential deposit, user decryption and public decryption, with timings.
- [x] **1. Trade.** Deposit, then open and close a position.
- [x] **1b. One balance and hidden limit orders.**
- [x] **2. Liquidation.** The one-bit close check for positions below maintenance margin.
- [x] **3. Hidden triggers.** Stop-loss and take-profit folded into the same check.
- [x] **4a. Markets.** BTC, ETH, BNB, NVDA and TSLA.
- [ ] **4b. Liquidity.** Published totals, and deposits for liquidity providers.
- [ ] **5. Competition.** A testnet trading competition with an opt-in leaderboard.

After the hackathon:

- Mainnet launch once Zama Protocol is live on BNB Chain mainnet, after an audit and legal review.
- Deposits from other chains.
- Private on-ramps and off-ramps.

## Questions

**Can the team see my position?**
No. The contracts hold ciphertexts and the team holds no decryption key. Decryption goes through Zama's key network, which releases a value only to an address the contract has authorised: you for your own account, and the public for the one-bit answers and amounts being withdrawn.

**Why a pool and not an order book?**
A pool works from the first trade, with no need to find a counterparty. Matching encrypted orders between traders needs an encrypted comparison for every pair of orders, and encrypted prices cannot be sorted, so a live private order book costs far more than pricing against an oracle. Blindspot keeps what traders want from an order book, limit orders with hidden prices, and lets the pool fill them.

**Is there a zero-knowledge proof that a stop was hit?**
Not a separate one, because the keeper that closes the position never knows the position, so it could not write such a proof. Instead the contract computes the yes-or-no answer itself, encrypted, and Zama's key network signs the decrypted answer. The contract checks those signatures before it closes anything. Every encrypted order also carries Zama's zero-knowledge proof that the sender knows the values they encrypted.

**How can there be a leaderboard if profit is private?**
It will be opt-in. A trader who joins agrees to publish one number, their total realised profit for the competition. Their positions stay encrypted.

**Do I own shares when I trade a stock market?**
No. Stock markets are synthetic. They follow the stock's price and settle in the stablecoin.

**What happens when my order is rejected?**
It becomes an order of size zero and your margin stays in your balance. The app decrypts the result and shows the rejection. Cancel it to get the keeper fee back.

## Disclaimer

Blindspot is experimental software for a hackathon. It runs on a testnet with test tokens, has not been audited, and is not an offer to trade any financial product. Leveraged derivatives, and derivatives on stocks in particular, are regulated in many countries.
