# UI guide: platform integrations

> **Historical.** This is the task list for aligning the platform panels from before the direction C redesign. Its
> class names and rules may be out of date. The current guide is [UI-GUIDELINES.md](UI-GUIDELINES.md), and the
> design system is [wallet-ui/DESIGN.md](../wallet-ui/DESIGN.md).

How to make the in-app platform screens (PancakeSwap, Aster, Venus, Predict.fun, Flap) look and feel like the rest of
SNAP!. The logic behind them works and is live-tested on BNB testnet; this is about the interface: layout, hierarchy,
copy and consistency.

## The goal

Today each platform screen works, but it reads like a form. It stacks segmented controls, repeats the same balances
twice, and puts long privacy paragraphs inside the order form. Next to SNAP!'s own apps (Private swap, SNAP! perps,
SNAP! markets) it looks like a different product.

After this work, opening PancakeSwap should feel like opening Private swap, Aster like SNAP! perps, and Predict.fun like
SNAP! markets: same card shapes, same token boxes, same order tickets, same position cards, same type sizes, same tone.
Someone switching between them should not notice where SNAP! ends and a wrapped platform begins, except for the
platform's logo and the line that says what that platform can see.

## Where things are

| What | File |
|---|---|
| The screen around every platform: app bar, the account picker on top, then the panel, error boundary | `wallet-ui/apps/ProtocolApp.tsx` |
| The account picker (MetaMask-style: the main account or one of the user's accounts, remembered per app) | `wallet-ui/AccountPicker.tsx` |
| The Accounts page (create, rename, add funds and move back, several tokens under one sheet) and the one balance source every screen reads accounts from | `wallet-ui/AccountsPage.tsx`, `wallet-ui/accountStore.ts`, `wallet-ui/accountsNav.ts` |
| One panel per platform | `wallet-ui/apps/protocols/PancakeSwapPanel.tsx`, `AsterPanel.tsx`, `VenusPanel.tsx`, `PredictFunPanel.tsx`, `FlapPanel.tsx` |
| Shared panel pieces: `AmountInput`, `TokenSelect`, `Segmented`, `Rows`, `Balances`, `NeedFunds`, `Positions`, `Alerts`, `ProgressSteps`, `Notice`, `ErrorText`, `Cancelled`, `Notes`, `Loading`, `Card`, `Reload`, and the hooks `useProtocolState`, `useAction` | `wallet-ui/apps/protocols/shared.tsx` |
| Styles for all panels | `wallet-ui/apps/protocols.css` (imported from `wallet-ui/wallet.css`) |
| The gallery entries ("In app" badge, categories) | `wallet-ui/apps/catalog.ts`, `wallet-ui/Workspace.tsx` |
| What each panel can do (data and actions) | `utils/src/protocols/<key>.ts` (live) and `<key>.mock.ts` (demo). Don't change these for UI work; if a screen needs data the adapter doesn't return, ask |

The panels get the platform's own data from the adapter through `useProtocolState(key, subWallet)` (positions, alerts,
platform tokens) and the adapter's `actions`; the SNAP tokens an account holds come from `accountStore.ts` (one shared
read per account). Apps never create or fund accounts: when the picked account lacks a token, the panel shows
`NeedFunds` ("Trading holds 0 USDC. This needs 5." with "Add funds", which opens the Accounts page prefilled). Every action already opens the confirmation sheet, reports progress and handles "Cancelled.
Nothing was sent." through `useAction`. Keep using those; the UI work is above them.

## What to align with

Each platform has a counterpart in SNAP!'s own apps. Copy its structure and reuse its classes or components where you
can, rather than inventing new ones.

| Platform | Align with | Reference files |
|---|---|---|
| PancakeSwap (swaps) | Private swap | `wallet-ui/apps/SwapApp.tsx`, `swap.css` (the `sw*` classes: `swBox`, `swFlip`, `swAmount`, token chip, balance line) |
| Aster (perps) | SNAP! perps | `wallet-ui/apps/PerpsApp.tsx`, `perps.css` (market header, order ticket, position cards on phones via the container query) |
| Predict.fun (prediction) | SNAP! markets | `wallet-ui/apps/MarketsApp.tsx`, `markets.css` (market cards, outcome chips, stake ticket) |
| Venus (lending) | No native counterpart: use the Home and Portfolio cards for holdings, and the perps risk display for health | `wallet-ui/Holdings.tsx`, `wallet-ui/Portfolio.tsx`, `perps.css` |
| Flap (meme coins) | Private swap for the trade ticket, SNAP! markets for the token list | as above |
| Full pages and forms in general | Send, Receive, Shield | `wallet-ui/SendPage.tsx` + `send.css`, `ReceivePage.tsx` + `receive.css`, `ShieldPage.tsx` + `shield.css` |

### The design rules the rest of the app follows

- **Colours:** only the theme variables from `wallet-ui/wallet.css` (`--card`, `--ink`, `--muted`, `--soft`,
  `--soft-hover`, `--border`, `--line`, `--accent`, `--accent-soft`, `--up`, `--down`, `--warn`, and their `-soft`
  versions). Never a hard-coded colour, so light and dark both work. Gains and longs use `--up`, losses and shorts
  `--down`, warnings `--warn`.
- **Type:** Inter (already global). Page titles 22 px bold, card titles 15–16 px semibold, body 14–15 px, small print
  12–13 px in `--muted`. Big amounts in inputs about 28–34 px, like Send's amount box. Numbers that line up in columns use
  tabular figures.
- **Cards:** the existing `dkCard` look: `--card` background, rounded corners (about 20–24 px on desktop, edge to edge on
  phones), no heavy borders. One card per job (the order ticket; positions; markets), not one card per field.
- **Buttons:** one primary button per card (`.primary`, full width at the bottom of a ticket). Secondary actions are
  small pill buttons or links. Disabled primary buttons say why nearby (not enough balance, below the minimum).
- **Choices:** a `Segmented` control for one clear either/or (Buy | Sell, Long | Short). Settings that rarely change
  (slippage, deadline, margin mode, "approve unlimited") go behind a small settings button or a "More options"
  disclosure, as most wallets do, not as another full-width control.
- **Tokens:** always `TokenIcon` / the logos in `wallet-ui/images.ts` (served from our own `public/logos`); never load an
  image from a third party at runtime (privacy: it would leak the user's IP).
- **Balances:** respect "Hide balances" with `mask(hidden, …)` from `wallet-ui/privacy.ts`, as every other screen does.
- **Phones and the extension:** must work at 390 px and in the extension's side panel (about 360 px). Inputs 16 px or
  more (iOS zooms otherwise). On phones, the main action button can stick to the bottom like Send's `.sndFoot`. Tables
  become cards (see `perps.css`).
- **States:** a loading state that keeps the layout (skeleton rows or the previous data), not a bare "Loading…" line; a
  clear empty state with the next step ("No positions yet. Open one above."); errors next to the thing that failed.

### Copy

- Short, plain English. No jargon in main text (no "calldata", "selector", "EIP-712", "JWT"); contract and function
  names belong only in the confirmation sheet's Details.
- Say once per screen what the platform can see, in one line under the app bar: e.g. "Aster sees this account and its
  orders, never your main account." Don't repeat it inside the form or after every action.
- Testnet limits (test tokens, odd prices, minimums) go in one place: an "About this testnet" note or info popover, not a
  list of grey notes under every panel. Keep the small "test" badge on test tokens.
- Never promise more privacy than there is. If unsure, keep the current wording; it was checked against the code.

## What to fix

### Everywhere (the host, `ProtocolApp.tsx`)

1. **Account picker.** Done: the per-app sub-wallet bar, the "Sub-wallets" tab and the first-open choice screen are
   gone. The picker on top shows "{name} · {total}"; funding happens on the Accounts page.
2. **The summary banner.** The pink box at the top repeats the "what the platform sees" line. Make it a single muted
   line under the app bar title.
3. **One holdings list.** Keep one list of what the account holds, styled like Home's holdings rows (logo, name,
   amount, value).
4. **Notes.** Replace the grey bullet notes at the bottom of each panel with one collapsible "About this testnet" row.
5. **Stacked controls.** Several panels stack three or four full-width segmented controls (outcome, side, order type,
   slippage). Keep only the primary choice visible; move the rest into the ticket's options.

### PancakeSwap: make it look like Private swap

- Two token boxes ("You pay" / "You receive") with the big amount on the left, the token chip on the right and the
  balance plus Max underneath, and the round flip button between them: exactly `swBox` and `swFlip`.
- Price, minimum received, price impact, route and pool fee in one collapsible details row under the boxes, showing
  only price impact (coloured when high) when collapsed.
- Slippage and "approve unlimited" behind a settings button. The approve step shows inside the primary button
  ("Allow USDC and swap"), which it already does.
- The privacy paragraph inside the card goes (see Copy).
- After the full-coverage work lands: the token list (our tokens, PancakeSwap testnet tokens, "paste any address") as a
  searchable token picker like Send's token list, and liquidity positions as cards.

### Aster: make it look like SNAP! perps

- A market header: symbol picker, mark price, 24 h change, funding, like the perps market bar.
- The order ticket: Long | Short as the main coloured choice, then Market | Limit as a small toggle, the size input, the
  leverage chips (already there) and the summary rows (size, margin, liquidation if available). One primary button
  coloured by side.
- Positions and open orders in tabs under the ticket, as cards on phones, with PnL in `--up` / `--down`.
- First-time steps (approve the trading key, claim test margin) as a small "Get started" card with numbered steps that
  disappears when done, instead of inline buttons and notices.
- An account strip: equity, available, margin used.

### Predict.fun: make it look like SNAP! markets

- Market list as SNAP! markets' cards: question, the two outcome prices as coloured chips, volume or end date if
  available; categories and search on top.
- Selecting a market opens a detail view (or a side panel on wide screens) with the outcome choice as two large
  buttons showing their prices, then the ticket.
- Buy | Sell and Market | Limit as small toggles inside the ticket; slippage behind options.
- "Your bets": positions as cards (outcome, shares, average price, value, PnL), open orders with Cancel, resolved ones
  with Redeem as the primary action.
- Login and "Get test USDT" as a first-time "Get started" card, as for Aster. Success messages ("Got 100 test USDT") as
  a short toast or inline tick that fades, not a permanent green box.

### Venus: a lending dashboard

- A summary card at the top: supplied, borrowed, borrow limit used (a bar), health factor (a bar coloured `--up` →
  `--warn` → `--down`, with the liquidation point marked). This is the most important number on the screen.
- A markets list: asset, supply APY, borrow APY, your supply, your borrow, collateral on/off as a switch in the row.
- Tapping a market opens one dialog with Supply | Withdraw | Borrow | Repay tabs and the amount box, showing the health
  factor before → after (the panel already computes it). This replaces the stacked segmented controls.
- Positions as cards like the current "USDC supplied" card, which is already close.

### Flap: a token board and a swap ticket

- Token list: logo or initial, name, ticker, price, bonding-curve progress as a thin bar, a "graduated" badge for tokens
  on PancakeSwap. Search and "paste an address" on top.
- Fix the header that wraps oddly ("Snap Cat · 0xF1A9… 7777 · on the bonding curve"): name and ticker on one line, short
  address with copy and the curve status on the second.
- Trade ticket as PancakeSwap's: two token boxes and the flip button, Buy | Sell as the main toggle, the pay token (USDC
  or BNB) as the token chip rather than a separate segmented control, slippage behind options, fees in the details row.
- "Launch a token" (after the full-coverage work lands) as a dialog or full page like Send, with a preview card.

## Things that must not break

- **Every action goes through the adapter.** Don't call contracts, APIs or `fetch` from a panel. The adapter sends
  through the private network and opens the confirmation sheet; a panel that bypasses it would leak the user's IP and
  skip the sheet.
- **`useAction` for every button that acts**, so progress, errors and the calm "Cancelled. Nothing was sent." keep
  working. An account that can't pay a network fee gets its error ("Trading can't pay the network fee: add USDC to
  Trading, or top up your gas account.") with [Add USDC] and [Top up gas account] from `ErrorText` (`shared.tsx`,
  matched on that text): keep the wording if you wrap errors.
- **Accounts never need BNB.** Every account action is one sponsored transaction (the sheet's Network fee row says who
  pays: "About 0.02 USDC from Trading"). Don't warn about low BNB or keep BNB back for fees in an account's form unless
  `gasCoveredFor(account)` (`wallet-ui/gas.ts`) is false; the main account still pays its own fees in BNB.
- **No new runtime third-party assets** (fonts, images, scripts). Everything ships from our own origin.
- **The e2e tests** in `e2e/demo/protocols.spec.ts` find things by role and visible text (button names, headings,
  labels). If you rename a button or heading, update the test in the same change. Prefer keeping accessible names
  stable.
- **Hide balances**, dark mode, 390 px and the extension side panel.

## How to work

- **Demo mode** shows every panel with sample data and no waiting: Profile → Advanced → Wallet core → switch to demo
  (or set `localStorage['snap-core-mode'] = 'demo'` before loading). The demo's accounts (the old per-platform ones, e.g.
  "PancakeSwap trades") already hold funds. The confirmation sheets and progress steps behave as in live mode.
- **Run:** `npm run dev:web` (http://localhost:3000). Open Apps → a platform with the "In app" badge.
- **Check:** `npm run test:e2e` (about 1.5 minutes, phone and desktop) and `cd apps/web && npx tsc --noEmit -p .`.
- **Look at it** at 390 px and 1400 px, light and dark, and once in the extension (`cd apps/ext && npx wxt`, side panel).
- **Live mode** (real testnet, through the private network) is slower: a transaction takes 25–40 s. Design for that:
  progress inside the button, the form disabled while it runs, nothing jumping around.

## Done when

- [ ] Each platform screen uses the same cards, token boxes, tickets, tabs and position cards as its SNAP! counterpart.
- [ ] No panel shows the same balances twice; testnet notes are in one collapsible place; the privacy line appears once.
- [ ] No more than one full-width segmented control visible per ticket; settings are behind options.
- [ ] Account picker readable at 390 px, header text doesn't wrap oddly.
- [ ] Loading, empty and error states designed for each panel.
- [ ] Light and dark, 390 px, 1400 px and the extension side panel checked; screenshots in the PR.
- [ ] `npm run test:e2e` passes; typecheck clean; no logic changed in `utils/src/protocols/`.

## Timing

The platforms are getting more functions right now (liquidity on PancakeSwap, stop orders and history on Aster, rewards
and isolated pools on Venus, split/merge on Predict.fun, token launch on Flap). Start from `main` once that work is
merged, so the new screens are covered too; the host and shared pieces (`ProtocolApp.tsx`, `shared.tsx`,
`protocols.css`) can start straight away.
