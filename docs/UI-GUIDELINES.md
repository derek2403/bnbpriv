# UI guidelines: building screens in SNAP!

For anyone adding or changing a screen in the wallet: teammates and AI coding agents. It covers how a screen is put
together and which piece to use when. Token values, component props and the depth recipes are in
[`wallet-ui/DESIGN.md`](../wallet-ui/DESIGN.md). This file links to them and doesn't repeat them.

The quickest way to start is to copy the template: [`wallet-ui/templates/`](../wallet-ui/templates/README.md).

## 1. Purpose and where things live

The wallet uses direction C, "Toy objects". Money is drawn as small solid things: private funds in a vault, public
funds as coins, accounts as cards, gas as a fuel gauge, a confirmation as a printed receipt, a send as a card going
into a terminal. The objects are decoration. Every number next to them is plain text.

| What | Where |
|---|---|
| Design system: tokens, depth, motion, keys, surfaces, objects, accessibility, do and don't | `wallet-ui/DESIGN.md` |
| Keys (buttons): `Key`, `ToyKey`, `Segmented`, `Switch`, `keyClass()` | `wallet-ui/Keys.tsx`, `buttons.css` |
| Surfaces: `Plate`, `Chip`, `Well`, `AmountInput`, `Meter`, `InfoRow`, `toast()` | `wallet-ui/Surfaces.tsx`, `surfaces.css` |
| Objects and hooks: `Vault`, `Coins`, `Gauge`, `AccountCard`, `CardFan`, `Receipt`…, `useReducedMotion`, `useArmed` | `wallet-ui/Objects.tsx`, `objects.css` |
| Sheets | `wallet-ui/Dialog.tsx` (signing requests: `ConfirmSheet.tsx`) |
| Hide balances: `useHideBalances`, `mask`, `maskAmounts`, `MASK` | `wallet-ui/privacy.ts` |
| Number and error helpers: `usd`, `signedPct` (`data.ts`), `formatAmount`, `parseAmount` (`@snap/utils/mock`), `priceText` (`quotes.ts`), `shortAddress` (`addressBook.ts`), `errorText` (`errors.ts`) | as listed |
| The shell (sidebar, phone top bar and tab bar, page switch) | `wallet-ui/Desktop.tsx`, `home.css` |
| Native apps (Swap, Perps, Markets) and their host | `wallet-ui/apps/`, `wallet-ui/Workspace.tsx`, `apps/catalog.ts` |
| Screen CSS, one file per screen with its own prefix, `@import`ed from `wallet.css` | e.g. `send.css` (`snd`), `accounts.css` (`acct`) |
| Template screen and sheet | `wallet-ui/templates/` |
| Browser tests | `e2e/` (see `e2e/README.md`) |

Screens that already follow the system, worth reading before you write a new one: `HomeCards.tsx` (vault, gauge,
meter), `SendPage.tsx` (form, wells, privacy line), `ConfirmSheet.tsx` (receipt, arming), `GasTopUpSheet.tsx`
(a compact confirmation), `AccountsPage.tsx` (card deck, empty and error states), `apps/SwapApp.tsx` (an app screen).

The web app, the mobile PWA and the browser extension all render the same `wallet-ui/` files, so a screen has to work
on all three (section 10).

## 2. Screen anatomy

From top to bottom, a page has:

1. **Title row.** The page's one `<h1 className="dkTitle">` on the left. Tools on the right: a chip, the hide-balances
   key, one small action. Full pages (Send, Receive, Shield) put a round back key (`key icon sm`) before the title.
2. **Hero zone.** At most one plate with the screen's one object. The real number goes beside it as text, then
   an accent if useful (a `Meter`), then up to four `ToyKey`s for the main actions. Many screens don't need a hero.
   Lists and app screens have none.
3. **Content plates.** `Plate`s with a small caps title and, if needed, one tool on the right (a `Segmented` filter or
   a small key). Rows inside a plate are flat.
4. **Action keys.** Every form ends in its keys: the primary key (one per view) last or on the right, the secondary
   key beside it. On a phone a full page pins its primary key at the bottom (`sndFoot`, `cfButtons`).
5. **Sheets.** A `Dialog` for anything you check before going on, or for a short side task. It pops in centred on wide
   screens and slides up from the bottom under 700 px.

Desktop (1400 wide, sidebar on the left):

```
+-----------+-----------------------------------------------------------+
| Snap!     | Private balance                          [Private] (eye) |  title row
|           | +-------------------------------------------------------+ |
| Home      | |  [ VAULT ]   Private balance                          | |  hero plate:
| Accounts  | |  object      $4,585.37                                | |  one object,
| Apps      | |              Encrypted with Zama...                   | |  number as text,
| Activity  | |              [==========mint==========][=butter=]     | |  meter,
| Profile   | |              [Send] [Receive]   <- ToyKeys            | |  toy keys
|           | +-------------------------------------------------------+ |
|           | +--------------------------------+ +-------------------+ |
| Nym card  | | YOUR TOKENS    [All|Priv|Pub]  | | MOVE FUNDS        | |  content plates
| 0xf39F... | | (o) USD Coin   $2,450 [Private]| | [Unshield|Shield] | |
|           | | (o) BNB        $1,923 [Private]| | [ 25        USDC ]| |
|           | +--------------------------------+ | [Clear] [Review]  | |
|           |                                    +-------------------+ |
+-----------+-----------------------------------------------------------+
```

Phone (390 wide, top bar and floating tab bar):

```
+--------------------------------------+
| Snap!               [0xf39F...] (o)  |  top bar (shell)
| Private balance       [Private] (eye)|  title row
| +----------------------------------+ |
| | [VAULT]  Private balance         | |  hero: object scaled to ~0.56,
| | small    $4,585.37               | |  text beside it
| |          [======mint=====][b]    | |
| | [  Send  ]        [ Receive ]    | |  toy keys, full width
| +----------------------------------+ |
| +----------------------------------+ |
| | YOUR TOKENS                      | |  one column
| | [All|Private|Public]             | |
| | (o) USD Coin      $2,450.25      | |
| +----------------------------------+ |
| +----------------------------------+ |
| | MOVE FUNDS ...      [Review]     | |
| +----------------------------------+ |
| (Home)(Accounts)(Apps)(Activity)(Me) |  tab bar (shell)
+--------------------------------------+
```

The shell gives you `.dk` (and `.dk.narrow` under 1100 px) and the scrolling `.dkStage`. A page's root is a
`<div className="dkPage yourPrefixPage">`: `.dkPage` gives the shared column, gap and max width.

## 3. Choosing components

Prop lists and markup are in DESIGN.md ("Keys", "Surfaces", "Objects"). How to choose:

**Plate or flat rows?**
- A group of content that belongs together (a card, a form, a panel): `Plate` (depth-1).
- The items of a list inside it: flat rows with hairlines between them. Never a wall on a row. A row that opens
  something only tints on hover.
- A read-only block on the page or inside a plate: `<Plate flat>` (paper, depth-0).
- A box of facts inside a plate: `<Plate sunk>` or an `InfoRow`.
- A whole plate that is one link: `<Plate lift>`.

**Which key?** Anything you press is a key. Nothing else gets a wall.
- `Key variant="primary"`: the one main action of a view ("Review send", "Confirm", "Create account").
- `Key` (secondary): Cancel, Clear, Try again, other actions.
- `Key variant="ghost"`: low-weight actions in dense places (Details, More).
- `Key variant="danger"`: destructive actions (Remove wallet, Reset).
- `Key icon` + `aria-label`: round icon-only keys (copy, close, back, hide balances). `size="sm"` for Max, chips of
  actions, keys inside rows. `size="lg"` for a form's main key and sheet buttons. `wide` fills the width.
- `loading`: while the action you just started is preparing or running. It keeps the label's width and name, shows a
  spinner and sets `aria-busy`. Change the label too when it says something useful ("Unshielding…").
- `disabled`: when it can't run yet. Say why in the label or a line next to it ("Enter an amount", "Not enough private
  USDC"), the way Send and Swap do.
- For an `<a>` or `<label>` that looks like a key, use `keyClass({ … })`.

**ToyKey (and what cap colours mean).** Square keys with a coloured cap, only for the hero's main actions (Home's
Send, Receive, Swap, Buy), at most four in a row. The cap colour is the meaning: **berry** sends, **mint**
receives, **lilac** swaps, **butter** buys or gets tokens, **sky** accounts. Don't use a cap colour for a different
meaning, and don't use ToyKeys inside forms, lists or sheets.

**Chip kinds.** Chips are labels, not keys. Never put an `onClick` on one.
- `private` (mint, lock): encrypted with Zama. Only the owner can read the amount.
- `public` (butter, eye): visible on-chain, at the main address or an account. Anyone can see the amount.
- `nym` ("Through Nym", lilac, hopping dots): the request goes through the Nym mixnet, so the server doesn't see the
  device's IP address. Only show it when that is true for this screen's traffic (see `NymChip` in `HomeCards.tsx`,
  which follows the network mode).
- `accounts` (sky): something about one of your accounts. `testnet`: testnet-only. `danger`: a warning label.
  `neutral` + children: anything else ("In app", "Direct").

**Well and AmountInput.**
- A text field (an address, a name, a search): `<label className="fieldLabel">` + `Well` with an icon and the
  `<input>`.
- The big number you type: `AmountInput` with `label`, the token key in `token`
  (`<Key className="tokenPick">` with a `TokenIcon`) and a `foot` line ("≈ $25.00" on the left, the balance and a
  small Max key on the right). Use `invalid` for a bad amount and put the reason in a `role="alert"` line under it.
- Platform panels in `apps/protocols/` have their own `AmountInput` and `Segmented` (`apps/protocols/shared.tsx`)
  with different props. Don't mix the two in one file.

**Segmented or tabs?**
- `Segmented` (aria-pressed buttons in a sunk track) for choosing an option or a filter inside one view: the list
  filter, buy or sell, a direction, quick amounts.
- Real tabs (`role="tablist"`, `role="tab"`, `aria-selected`) only where existing screens already have them and e2e
  relies on them (Receive's "How to receive", Shield's direction, the Apps and Markets filters, the Home asset
  filter). Keep those as they are. New code uses `Segmented`.

**Meter.** Shows what a total is made of, with a legend: private, public, accounts, positions. It's an accent and can
sit next to a hero or on its own. Colours by meaning (`mint`, `butter`, `sky`, `berry`). Pass `amount` already
formatted: the Meter masks it and draws equal slabs while balances are hidden. Don't use it for progress (use text
or a spinner) or for anything with more than four parts.

**Also:** `InfoRow` for one line about privacy or fees with a coloured icon cap (tone by meaning). `toast()` for a
short "it worked" ("Address copied"). It reads out politely and needs nothing mounted by you. `TokenIcon lock raised`
for a private coin in a list. `MiniCard` instead of a letter avatar for an account.

## 4. 3D objects

1. **One hero object per screen at most.** Smaller accents (a `MiniCard`, a `TokenIcon` with a lock, chips, the
   meter, a `FuelStrip`) are fine anywhere. **Home is the one exception**: it is the dashboard, so the `Vault` is its
   hero and `Coins` (public balance), the `Gauge` (gas plate) and the `CardFan` fan (accounts) sit there as smaller
   secondary objects, one per concept. Every other screen gets at most one object.
2. **One object per concept**, always the same one:

   | Concept | Object |
   |---|---|
   | Private balance | `Vault` (LCD shows the amount, ciphertext while hidden) |
   | Public balance | `Coins` (no amount on it) |
   | Accounts | `AccountCard`, `CardFan` (`layout="deck"` on Accounts, `"fan"` as a Home accent), `MiniCard` in rows |
   | Gas account | `Gauge` (fuel gauge); `FuelStrip` for how much a step uses |
   | Confirmation | `Receipt` with `ReceiptAmount`, `ReceiptRow`, `ReceiptCut` |
   | Sending | `Terminal` (Hansen's, `SendMotion.tsx`) |

   Don't draw a vault for something that isn't the private balance, or a card for something that isn't an account.
3. **Never in trading panels, app screens or lists**: no objects in Swap, Perps, Markets, the platform panels,
   Activity, the Apps gallery, long account lists or any row. Those screens are about reading numbers fast.
4. **Decorative, next to real text.** Every object is `aria-hidden` (the components do it). The amount it shows must
   also be on the page as plain text, masked with `mask()`. A screen reader must never get the number twice or only
   from a picture.
5. Scale with the `size` prop (phone around `0.5`–`0.86`). Never resize an object's parts in CSS, and never put
   `opacity`, `overflow` or `filter` on an object's wrappers (it flattens the 3D stack). DESIGN.md "Objects" has the
   design sizes.
6. Turn `tilt` off on a phone (`tilt={!compact}`). Use `interactive={false}` on a Vault that shouldn't spin.
7. Keep phone layouts short: the object must not push the screen's main content below the fold.

## 5. Motion

- Use the tokens: `--dur-tap`, `--dur-quick`, `--dur-base`, `--dur-flip`, `--dur-sheet`, `--dur-print`… with
  `--ease-out`, `--ease-pop`, `--ease-spring` (values and uses in DESIGN.md "Motion"). Never hard-code a duration.
- Animate `transform`, `translate` and `opacity` only. No width, height, top or margin animations, and no big blur
  filters.
- Objects assemble once when they appear. Only "in progress" things loop (a spinner, the Nym hops, a printer LED).
- **Anything you can confirm after an animation is armed**: `useArmed(ms, key)` + the `.armKey` class +
  `data-arming` + `aria-disabled` + a guard in `onClick` (`TemplateSheet.tsx`, `ConfirmSheet.tsx`). Give a new `key`
  for every new request so it arms again. Keep Done `aria-disabled` while a send is still running.
- **Reduced motion.** The global rule in `wallet.css` sets every `--dur-*` to 0 and removes animations, so CSS that
  uses the tokens needs no extra rule. In JS, use `useReducedMotion()` to skip effects you time yourself (scrambles,
  sweeps, smooth scrolling, printing). Safety waits such as Confirm's arming **stay** under reduced motion. Only
  something that must move to be understood keeps moving, with `data-motion="essential"` (`Key`'s loading spinner).

## 6. Privacy (Hide balances)

- **Every amount you hold, and every dollar value of it, goes through `mask(hidden, text)`** while hidden, using
  `const { hidden } = useHideBalances()`. This covers balances, token amounts, values, totals, P&L in dollars,
  account values, gas credit and history amounts.
- **A sentence with amounts in it** ("Swapped 500 USDC for 3.52 NVDA", a toast, a status line) goes through
  `maskAmounts(hidden, text)`. Quoted names and figures glued to words (10x) are left alone.
- Prices and percentages stay visible: they say nothing about what you hold (privacy.ts).
- **Objects take a `hidden` prop** and default it to the same switch. They mask their own drawn amount: the Vault's
  LCD, the Gauge's reading and needle, card values, the fan label. `Meter` masks its legend and draws equal slabs.
  Pass `hidden` yourself only to override (a preview), and never pass an object a number it would show unmasked.
- **Never give away proportions** while hidden: no bar widths, needle angles, coin counts or chart heights that follow
  the real amounts. Draw the neutral version (equal slabs, the needle away, a fixed number of coins: `coinStacks` in
  `HomeCards.tsx`). While hidden, list every kind, zero parts included, so it doesn't show which kinds hold money.
- What the user typed and what they are about to sign is **not** masked: the amount field, the review sheet and
  `ConfirmSheet` show the real amount, because you must see what you sign.
- "…" while a value is still being read, "–" when it couldn't be read. Never show a made-up `$0.00`.

## 7. Copy

Write the way the rest of the app reads. Copy existing wording when the same thing comes up.

- **Sentence case** everywhere: titles, keys, labels, chips ("Review send", "Your tokens", "Through Nym"). Caps only
  come from CSS (plate titles, receipt heads). Ellipsis `…` for "in progress" ("Reading your tokens…").
- **Plain words, short sentences**, second person. Say what happens and who can see it: "Only you and the recipient
  can see the amount." Not "Confidential transfer executed via FHE".
- **Private / public**: "private balance" (encrypted with Zama, only you can read it) and "public balance" (at your
  main address, anyone can see it). Shield = make it private. Unshield = make it public. Accounts are "accounts",
  funded "through the relay".
- **Fees and gas**: call it the "Network fee". Say what it is in dollars or BNB and who pays it, in words: "About
  $0.02 from your gas account", "Paid by: Account 2". The gas account "pays network fees when your BNB is short". No
  raw gas units or gwei. `ConfirmSheet.tsx` `feeText` is the reference.
- **Nym**: "Through Nym" or "through the Nym mixnet". Say what it protects: "so the server doesn't see your IP
  address". It doesn't hide amounts (Zama does that), so never say it does. Say "Direct" when traffic doesn't go
  through Nym.
- **Errors**: what failed, whether anything changed, one way out. "Couldn't read your accounts." + `Try again`.
  "Couldn't send it. Nothing was sent. Try again." Run every caught error through `errorText(e, fallback)`: it gives
  one plain line and never a stack or calldata. Put errors in `role="alert"`.
- **Empty states**: what goes here and the one next step as a key. "No accounts yet. Create an account, add funds to
  it, then pick it in any app." + `Create your first account`. A filter with no matches says "Nothing matches this
  filter".
- **Numbers**: dollars with `usd()` (true minus sign, two decimals), percentages with `signedPct()`, token amounts
  with `formatAmount(amount, decimals)` from bigint base units (token amounts stay bigint: never float maths on
  them; only a dollar estimate for display may convert to `Number`), user input with `parseAmount()`, prices with
  `priceText()`, addresses with `shortAddress()` (full in a `mono` span where people compare them). Use `font-variant-numeric: tabular-nums` on columns of numbers.
- Testnet: say so where it matters ("Get test tokens", "On testnet an account can still be linked to you").

## 8. Accessibility

- **Contrast**: WCAG AA in both themes. Body text uses `--ink` and `--muted`, text on a tint uses its `-ink`
  (`--mint-ink` on `--mint-soft`), errors use `--down` / `--down-strong` on `--down-soft`. `--faint` is for
  placeholders, decoration and disabled text only.
- **Focus**: `:focus-visible` draws the 3 px `--focus` ring everywhere. Don't remove it, make it translucent or clip
  it with `overflow: hidden` on a tight parent.
- **Roles and labels**: one `<h1>` per page, `<h2>` for sections and sheet titles. Icon-only keys get `aria-label`.
  Toggle keys use `aria-pressed`, switches use `Switch` (`role="switch"`), segments use `Segmented` (a labelled
  group). Lists are `<ul>` with an `aria-label`. Label pairs are `<dl>`. Busy areas get `aria-busy`, errors
  `role="alert"`, results `role="status"`.
- **Colour is never the only signal**: chips carry words and the meter has a legend.
- **Keyboard**: everything pressable is a `<button>` or `<a>`, reachable in a sensible order. Forms submit on Enter
  (a `<form>` with `onSubmit`). Sheets close on Escape. Focus never lands on Confirm when a sheet opens. A waiting
  key uses `aria-disabled`, so it keeps its place in the tab order.
- Objects and decorative parts are `aria-hidden`. Their meaning is in the text next to them.

## 9. Responsive targets

| Target | Width | What you get |
|---|---|---|
| Desktop | 1100 px and up (test at 1400) | `.dk` with the sidebar, the wide page column |
| Tablet and small windows | 521–1099 px | `.dk.narrow`: top bar and tab bar, one column |
| Phone | 390 px (test at 390x844) | `.dk.narrow`, compact sizes |
| Extension side panel | 360–420 px | `.dk.narrow` with `data-surface="extension"` on `<html>`, a docked tab bar |

- In CSS, use `.dk.narrow .yourClass` for the phone layout, plus `@media (max-width: 420px)` for things that depend on
  the real width (stacking keys, legends).
- In JS, only for sizes CSS can't set (an object's `size`), use a `(max-width: 520px)` media query hook (as
  `AccountsPage.tsx`'s `useNarrow` and the template's `useCompact` do), or the `compact` prop Desktop passes to Home.
- No horizontal page scroll at 360 px. Long addresses wrap or shorten, rows use `min-width: 0` on text.
- Touch targets at least 40 px high. Keys already are.
- Two known traps in `wallet.css`. It keeps every phone input at 16 px or more with a heavy selector, which also
  shrinks `AmountInput`'s big number under `.dk.narrow`: win it back by weight
  (`:root:root .dk.narrow .abcAmount .amountTop > input { font-size: 38px; }`, as `send.css` and `template.css` do).
  Some bare `<p>` rules centre text: set `text-align` on your own paragraphs.

## 10. Stability for tests and code

- **e2e relies on text, roles and labels.** The Playwright suites in `e2e/demo/`, `e2e/extension/`, `e2e/mobile/`
  and `e2e/live/` find things by role and accessible name (`getByRole("button", { name: "Review send" })`), by label
  (`getByLabel("Passcode")`), by text and by a few `data-testid`s (`balance-breakdown`). Keep every existing label,
  heading, role, `aria-label` and `data-*` when you restyle.
- Before changing markup or wording, grep for it:

  ```sh
  grep -rn "Review send" e2e/            # a key's or heading's text
  grep -rn "balance-breakdown" e2e/       # a test id
  grep -rn "Token: " e2e/ design-ideas/scripts/   # an aria-label pattern
  ```

  If you must change one, change the tests in the same commit and run the suite (`e2e/README.md`). Agents: the user
  runs the e2e suites. Run `npm run test:e2e` only when asked.
- New screens: give main controls clear accessible names, so tests don't need test ids. Add a `data-testid` only for
  something with no stable text (a breakdown, a status block).
- Keep shared class names and component props stable. If you change a prop in `Keys.tsx`, `Surfaces.tsx` or
  `Objects.tsx`, the template stops compiling (`apps/web`'s `typecheck` script also runs
  `wallet-ui/templates/tsconfig.json`, so the root `npm run typecheck` fails). Update every caller and the template
  in the same PR, and DESIGN.md's tables. The template is not in `apps/web/tsconfig.json`, so it never blocks
  `next build` or the web Docker build, which makes `npm run typecheck` the only thing that catches it: run it.

## 11. Performance

- Load a whole page lazily when it isn't on the first screen (`lazy(() => import("./YourPage"))` as `Desktop.tsx` and
  `Workspace.tsx` do). Keep heavy code (charts, protocol SDKs) out of Home.
- Objects are CSS plates: no images, canvas or WebGL, and no new heavy dependencies.
- No `backdrop-filter` (only the phone tab bar has one), no big blurs, no layout animations.
- Don't read on every render. Read once, cache where the app already does (`accountStore.ts`, `fastOpen.ts`), and stop
  timers and subscriptions on unmount. A read that goes through Nym takes seconds: show `LoadingNote` and keep the
  last known value on screen while refreshing.
- Long lists: render what is visible. Don't put objects or animated parts in rows.

## 12. New screen checklist

- [ ] Started from `wallet-ui/templates/`, prefix renamed, template comments and sample data removed.
- [ ] Root is `.dkPage` + your page class, one `<h1 className="dkTitle">`, sentence-case title.
- [ ] At most one hero object, the right one for the concept, `aria-hidden`, with the number as text beside it. None on
      list or trading screens.
- [ ] Plates for groups, flat rows in lists, keys for everything pressable and nothing else raised.
- [ ] One primary key per view. Disabled keys say why, loading keys use `loading`.
- [ ] Loading ("…" or `LoadingNote`), empty (what goes here + next step) and error (`errorText` + Try again,
      `role="alert"`) states all exist.
- [ ] Every held amount through `mask`, every sentence with amounts through `maskAmounts`. Nothing shows proportions
      while hidden.
- [ ] Numbers through `usd`, `formatAmount`, `signedPct`, `priceText`. Amounts kept as bigint.
- [ ] Copy follows section 7 (fees, gas, Nym, private and public wording).
- [ ] Confirmations use `useArmed` + `.armKey`, or go through `ConfirmSheet` for signing.
- [ ] CSS in its own file with your prefix, tokens only (no hex colours, no hard-coded durations), `@import`ed from
      `wallet.css`. Phone rules under `.dk.narrow`.
- [ ] Checked at 1400, 390 and 360–420 (side panel), light and dark, hidden balances on, reduced motion on.
- [ ] Keyboard only: reach and use everything, see the focus ring, Escape closes sheets.
- [ ] Registered in `Desktop.tsx` (a page) or `apps/catalog.ts` + `Workspace.tsx` (an app).
- [ ] `npm run typecheck`, `tsc --noEmit` in `apps/web`, `apps/mobile`, `apps/ext` pass.

## 13. PR review checklist

- [ ] No existing label, heading, role, `aria-label` or `data-*` changed without matching e2e changes (grep `e2e/`).
- [ ] No new global class names. Shared pieces went into `surfaces.css` / `Surfaces.tsx` with a comment.
- [ ] No hard-coded colours, greys, durations or shadows. Both themes checked.
- [ ] Depth used correctly: no walls on rows, chips or links, and nothing pressable left flat.
- [ ] Objects: one per screen at most (Home excepted, section 4), the right concept, scaled with `size`, nothing in
  lists or trading panels.
- [ ] Hidden balances: every amount masked, no proportions shown, the review and confirm amounts left visible.
- [ ] Motion: transform and opacity only, tokens used, reduced motion respected, confirm keys armed.
- [ ] Copy: sentence case, plain words, fees and Nym described the way the app already does, errors say what changed.
- [ ] Accessibility: AA contrast, focus ring intact, icon keys labelled, `role="alert"` on errors, keyboard works.
- [ ] Works at 390 and in the side panel with no sideways scroll.
- [ ] Heavy code lazy-loaded, timers cleaned up, no new heavy dependencies.
- [ ] DESIGN.md updated if a token, a shared class or a component prop changed. The template still compiles.

## 14. Starting from the template

`wallet-ui/templates/` has a complete screen and sheet that use only the real components:

- `TemplateScreen.tsx`: title row, a hero with the Vault, a tokens plate with rows and chips, a Segmented filter, an
  `AmountInput` + `Segmented` form, primary and secondary keys (loading and disabled), loading, empty and error states
  with Try again, hidden balances through `mask` / `maskAmounts`, and reduced motion through `useReducedMotion`.
- `TemplateSheet.tsx`: a confirmation in a `Dialog` with `Receipt`, `ReceiptAmount`, `ReceiptRow`, an armed Confirm
  (`useArmed`) and Cancel.
- `template.css`: screen-scoped CSS with the `tpl` prefix, tokens and depth levels only.
- `README.md`: how to copy it, rename the prefix, register the page or app, and what to delete.

The template has its own `wallet-ui/templates/tsconfig.json` (it extends `apps/web`'s), and `apps/web`'s `typecheck`
script runs it, so the root `npm run typecheck` checks it. It is deliberately not in `apps/web/tsconfig.json`, so a
stale template never fails `next build` or the web Docker build. Nothing imports it, so it is never bundled.
