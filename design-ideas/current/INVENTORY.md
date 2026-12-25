# SNAP! wallet UI: current state (captured 2026-12-25 from main @ 1ee319d, demo mode)

Screenshots are in this folder, named `<viewport>-<theme>-<NN>-<screen>.png`.
- viewport: `desktop` = web app at 1400x900 (sidebar layout); `phone` = mobile app at 390x844 (top bar + floating tab bar). All are @2x.
- theme: `light` and `dark`. The app supports both: `localStorage["snap-theme"] = "dark"` sets `html[data-theme="dark"]` before first paint (wallet-ui/themeScript.ts). The sun/moon key in the sidebar or top bar toggles it.
- Demo wallet: Hardhat test phrase, main address 0xf39F…2266, fixed prices (BNB $620.40, USDC $1, and so on). The numbers are the demo's sample data.

| NN | screen |
|---|---|
| 01 | Home (phone also has 01b, scrolled to the Accounts and Positions cards) |
| 02a/b/c | Send: empty form, "Select address" list, filled in (25 USDC to 0x7099…79C8) |
| 03 | Confirmation sheet "Send 25 USDC" |
| 04-1..6 | Send animation, SendingScene frames at about 150, 500, 1000, 1700, 3200 and 4800 ms after Confirm |
| 04-7 | SendingScene approved (green screen, tick), about 5.35 s |
| 05-1/2 | SentTicket entering (120 ms into its 0.6 s spring) and settled |
| 06 | Accounts page |
| 07 | One account's details (PancakeSwap trades, expanded) |
| 09a | Home gas row (cropped to the element) |
| 09b | Gas top-up sheet "Gas for network fees" |
| 10 | Apps list |
| 11 | App panel: PancakeSwap (inside SNAP!, from the "PancakeSwap trades" account) |
| 12 | App panel: Private swap (SNAP!'s own batch swap) |
| 13 | Profile |
| 14 | Profile > Privacy > Network privacy, expanded |
| 15 | Activity |

Demo timing for a send: Confirm, then about 5.3 s of "Sending" (status line: "Hiding the amount… N s", and so on), then 1.1 s of approved state (APPROVED_MS), then the ticket.

---

## 1. Colour tokens ("Plum Smoke"), wallet-ui/wallet.css `:root`

| token | light | dark | used for |
|---|---|---|---|
| --bg | #faeff7 | #190f19 | page behind the cards (plum-tinted) |
| --card | #ffffff | #311e30 | cards, sidebar, sheets |
| --ink | #151319 | #f5e6ef | main text |
| --muted | #695361 | #bba4b6 | secondary text |
| --soft | #faeff7 | #432b41 | flat button and well fill |
| --soft-hover | #f3e2ed | #523750 | hover |
| --border | #ebdde6 | #4b3349 | hairlines, card outlines |
| --line / --line-strong | #dfd0da / #d3c2cd | #5e415a / #745370 | dividers |
| --subtle | #fdf7fb | #3a2539 | very light panels (the gas row, the privacy boxes) |
| --faint | #a8959f | #a58ca0 | placeholders, scrollbars |
| --accent | #8b306f | #f3aee0 | links, focus ring, accent text |
| --accent-soft | #f6e4ef | #4f2947 | tinted panels (the ticket's route band, the chosen radio card) |
| --primary / hover | #99537d / #87496e | same | main filled button (mulberry): Confirm, Done, Create account |
| --select | #ba3b98 | same | selection pink: active nav pill, address chip, "All" filter chip |
| --fill | #151319 | #5d3c59 | solid avatars (A, V, P, F, M) |
| --up / -strong / -soft | #12805c / #0b6648 / #e7f4ee | #5ad1a0 / #8fe3c0 / #1f4238 | gains, "Testnet" and "Private" pills, "What stays private" |
| --down / -strong / -soft | #d92d3a / #b0222e / #fdecee | #ff8a92 / #ffb0b5 / #562631 | losses (−$12.83 today) |
| --warn / -soft / -line | #775308 / #fdf6e1 / #e3cf8c | #f0cf7a / #473718 / #6e5a2a | "Public" pill, warnings, "What's public" |

Button tokens (buttons.css):

| token | light | dark |
|---|---|---|
| --btn-face | #fdf5fa | #553950 |
| --btn-face-hover | #fffafd | #60425b |
| --btn-well (pressed) | #f0dfea | #3a2338 |
| --btn-bevel | #ffffff | rgb(255 255 255 / .2) |
| --btn-side (wall) | #e3c8d8 | #2a1728 |
| --btn-solid-bevel | rgb(255 255 255 / .34) | rgb(255 255 255 / .3) |
| --btn-solid-side | rgb(50 6 38 / .36) | rgb(24 0 18 / .46) |
| --btn-near / far / sunk | rgb(74 20 58 / .16) each | rgb(0 0 0 / .36 / .34 / .42) |

Allocation donut (Portfolio.tsx): Tokens are muted gold (#ded384, deep #8f7c2a), Stablecoins dusty lilac (#ac99c7, deep #7a62a6), RWA sage teal (#84bdb3, deep #2f7a6e), Positions plum (#9a3fa8, deep #5c1f66). App icon tiles (data.ts) are pastel squares: perps #e2eaff with ink #2c57cc, markets #ffe4cd with #a84a05, stocks mint, private swap #25262a.

Terminal colours are hard-coded rather than tokens: plates #b7a9b3, face gradient #f4edf2 to #d9ccd5, screen #1f1420 with a #38263a ring, approved screen #0e3b2c with a #5ad1a0 ring, card gradient #ba3b98 to #8b306f, chip #f0cf7a.

## 2. Type, radii, shadows, spacing

- Font: Inter Variable (`@fontsource-variable/inter`), falling back to the system font. Monospace (ui-monospace, SF Mono, Menlo) is used only for address endings in the send animation and for the full address on the sheet. No display or brand typeface: the "Snap!" wordmark is Inter at 28 to 30 px, weight 700 or more, next to a squid mascot PNG.
- Base: body is 500 20px/1.4. The desktop shell `.dk` sets 15 px. `--small` is 18 px (14 px on narrow screens). `--pad` is 20 px (16 px on narrow screens).
- Most-used sizes: 13 px (165 uses), 14 (121), 12 (94), 15 (62), 16 (42), then 17, 18, 20, 22, 24, 26, 30 and 34. Hero numbers: `.dkTotal` 44 px / 760 / −0.02em, tabular-nums. Page titles (`.dkTitle`): 30 px / 750 / −0.02em. Card totals: 22 px / 750.
- Weights: mostly 600 (120 uses), then 700, 500, 650, 750 and 760. The variable font allows in-between weights such as 580, 720 and 760.
- Radii: 999px pills (99 uses: nav items, chips, tags, address chip, tab bar), 12px (64), 50% circles (53: avatars, round icon keys), 16px (36), 14px (35), 10px (the base button). Big surfaces: sidebar and stage 28px, `.dkCard` 24px, the ticket 24px, terminal plates 26px, Home action keys 18px.
- Shadows are almost absent on surfaces: `.dkCard` and `.dkSide` use `0 1px 3px #1415180d` (practically flat). The phone tab bar is the exception: floating glass with `backdrop-filter: blur(22px) saturate(180%)`, `color-mix(card 58%, transparent)`, a 1 px white rim and a 0 12px 32px plum shadow. Sheets and dialogs use `0 16px 40px #1415182b, 0 2px 8px #14151810`. The ticket uses `0 14px 34px rgb(40 10 32 / .14)`.
- Spacing: shell padding 20, gap between sidebar and stage 20, card padding 22/24, gap between cards 16, action-key grid gap 10, nav items 12x16 with a gap of 4, sidebar width 248, content max-width 1240.

## 3. Hansen's 3D key (wallet-ui/buttons.css)

Header idea: "A button is a solid key: a smooth face, a lit bevel along its top edge, a side wall you can see under it, and a soft shadow on the page. There is no outline: the wall and the shadow draw its shape. Pressing it pushes the key down until the wall is gone." Every state uses the same five shadows in the same order, so the browser can animate between them:

```css
--wall: 2px;            /* 4px on big keys: primary, Confirm, Cancel, Send's To row, Home actions */
box-shadow:
  inset 0 1.5px 0.5px var(--lit),                                   /* 1 bevel: highlight on the top edge */
  inset 0 calc(-1 * var(--wall)) 0.5px var(--side),                 /* 2 wall: the visible side under the face */
  inset 0 0 0 transparent,                                          /* 3 inner shade (used when pressed) */
  0 1px 2px var(--btn-near),                                        /* 4 contact shadow */
  0 calc(2 * var(--wall)) calc(4 * var(--wall)) calc(-0.5 * var(--wall)) var(--btn-far); /* 5 soft drop */
transition: box-shadow .2s cubic-bezier(.2,.8,.2,1), translate .2s, background-color .2s;
```

- Pressed (`:active`): the face becomes `--btn-well`, `translate: 0 calc(var(--wall) - 1px)`, the bevel goes transparent, the wall shrinks to 1 px, the inner shade becomes `inset 0 2px 5px var(--btn-sunk)`, the drop goes to 0, and the transition takes 0.07 s.
- Toggled on (aria-pressed, selected, expanded): stays sunk in the well.
- Filled keys (primary, Confirm, the chosen chip) swap in `--btn-solid-bevel` and `--btn-solid-side`.
- Labels get `padding-bottom: var(--wall)` so the text is centred on the face.
- Toggles (segmented controls, tabs, the PancakeSwap Swap/Liquidity/Farms/Approvals bar): the track is `inset 0 1px 3px rgb(ink/.12)` and the chosen segment is a raised key.
- Disabled buttons, text links, list rows and content cards stay flat, so depth always means "press me".
- **Exclusion:** Home and the shell (`.dkHome`, `.dkSide`, `.dkTop`, `.dkTabs`) are deliberately kept flat, "the flat look they have on snapwallet.xyz". So the Home action keys (Buy, Send, Receive, Swap), the sidebar nav and the tab bar are flat fills, while the same keys in a dialog or on other pages are 3D. That split is visible when you compare 01-home with 06, 07, 09b, 11 and 03.
- Opt-in works by class lists: a new button class must be added to the lists.
- Reduced motion: `transition: none` on buttons and links.

## 4. Terminal and ticket animation (SendMotion.tsx, send.css prefix `snm`)

- **Scene:** `.snmScene` is a 300 px tall grid with `perspective: 1100px`. `.snmDevice` is 184x204 px, `transform: rotateX(46deg) rotateZ(-24deg)`, `transform-style: preserve-3d`: a payment terminal lying on a table, seen from above at an angle. The comment warns: no opacity or overflow on 3D parents, because they flatten it.
- **Extruded body from stacked plates:** six `.snmPlate` spans (#b7a9b3, radius 26) at `translateZ(0, 4, 8, 16, 20, 24px)`. A gradient face `.snmFace` sits at `translateZ(28px)`. A blurred shadow (`rgb(40 10 32/.34)`, blur 16 px) sits at `translate3d(-12px,16px,-2px)`.
- **Card in the slot:** `.snmCard` (pink-to-plum gradient, gold chip) sits at `translate3d(0,78px,12px)`, between plates 8 and 16, so the plates above hide the part that is "inside" the terminal.
- **Screen:** dark plum (#1f1420) showing "Sending to" with a spinning LoaderCircle (#f3aee0), then "…" and the last 6 characters of the address in 27 px / 700 monospace, each character staggered at 500 + 90 ms × i. On approval the screen turns green (#0e3b2c, #5ad1a0 ring, 0.3 s transition), the label reads "Sent to" and a tick pops in. The keypad is six white 13 px keys; the last one is `--select` pink.
- **Keyframes:**
  - `snmLand` 0.55 s cubic-bezier(.2,.8,.2,1): from translateY(28px) rotateX(30) rotateZ(−12), so the device settles into its tilt.
  - `snmInsert` 0.8 s after a 0.25 s delay: the card slides from y = 154 px with opacity 0 into the slot.
  - `snmNudge` 2.4 s infinite after 1.05 s: the card bobs out to 88 px and back while waiting. It stops on approval.
  - `snmDigit` 0.3 s: each character rises 8 px and fades in.
  - `snmTurn`: the spinner turns. `snmPop` 0.35 s cubic-bezier(.3,1.6,.6,1): the tick scales from 0.
  - `snmTicket` 0.6 s cubic-bezier(.2,.9,.25,1.15): the ticket rises from translateY(48px) scale(.94), opacity 0, with a slight overshoot.
- **Text under the scene:** h1 "Sending 25 USDC" (26/700, −0.02em, focused for screen readers), "To …dc79C8" (with the contact's name if saved), and a live status line in tabular-nums with a seconds counter.
- **Ticket (SentTicket):** h1 "Sent 25 USDC", sub "Only you and the recipient can see the amount.", then a 24 px rounded card. Its route band is `--accent-soft`, 168 px tall, and holds a "✓ Sent" pill, the 56 px token icon, an arrow and a white mono chip "…dc79C8". Below the band: "Private transfer" or "To <name>", the full address, date and time, a BscScan link (live mode only), the demo note, and a sticky "Done" primary button.
- **Reduced motion:** `.snmDevice`, its children, the card and the ticket get `animation: none` and hold still. The colour change and the text still update.
- **Phone:** sending takes the full screen (`.dk.narrow.full` hides the top bar and tab bar). The footer button is sticky above the safe area.

## 5. Layout structure

- **Desktop (≥1100 px, `.dk`):** the page is `--bg`, with a 20 px padding and gap.
  - `.dkSide`: a 248 px white card, radius 28. From top to bottom: squid mascot, "Snap!" wordmark, green "Testnet" pill; the nav (Home, Accounts, Apps, Activity, Profile) as 16/600 muted rows with lucide icons, the active one a solid `--select` pink pill with white text; at the bottom a pink address chip "0xf39F…2266" with a copy icon and a round theme key.
  - `.dkStage`: scrolls on its own, radius 28, max content width 1240. Home is a stack of `.dkCard`s (radius 24, padding 22/24, gap 16). Other pages have a 30 px `.dkTitle` on the bg, with cards below.
- **Phone (`.dk.narrow`, the mobile PWA):**
  - `.dkTop`: squid and "Snap!" on the left; on the right a soft address-chip pill and a round theme key; a hairline underneath.
  - Cards fill the width with a 16 px pad.
  - `.dkTabs`: a floating frosted-glass pill tab bar 16 px from the edges and 12 px from the bottom, with five icon-over-label tabs. The active tab is accent-coloured text only (no pill).
  - Sheets (gas top-up, confirm) slide up from the bottom (`sheetUp`) with 24 px+ top radius and a dimmed backdrop.
- **Home cards, top to bottom:**
  1. **Balance card:** "Total balance" $7,527.66 (44 px); "−$12.83 (−0.20%) today" in red; the breakdown line "Private $5,688.58 · Public $250.28 · Accounts $569.00 · Positions $1,019.80"; an eye key that hides balances; four flat action keys (Buy, Send, Receive, Swap) with lucide icons; the gas row (`.gasRow`): fuel icon, "Gas · 0.21 BNB at your address · $2.40 gas account credit", and a "Top up" pill.
  2. **"Your assets · Main account":** $5,938.86; filter chips All / Tokens / Stablecoins / RWA; grouped rows (Tokens $1,271.82; Stablecoins $2,570.25; …). Each row has a round token icon, the name, the amount and a Private/Public tag, a star, and on the right the USD value with the 24 h % change. Public BNB has a "Shield" key. On desktop a sliders icon sits top right; on the phone, a list/pie segmented toggle.
  3. **"Asset allocation"** (desktop right column, phone toggle): a big donut with "Total assets $6,507.86 / −$12.83 (−0.20%)" in the centre and "All accounts ⌄ / All assets ⌄" dropdowns.
  4. **Accounts summary card:** avatar rows such as "Venus lending · Used in Venus · $1.55".
  5. **"Your positions":** $1,019.80, +15.89% (+$139.80), with a "Sample trades" note. Rows: NVDA "Short 4x · SNAP! perps" −9.13%; BTC "Long 10x" +33.44%; "BTC above $100k on 31 Jan? Yes · SNAP! markets".

## 6. Content on each screen

- **Send (02):** title "Send" with a "Main account ⌄" scope; a big pink "To" key row ("Select address", then the short address with a chevron); an amount card with a token picker (USDC with its chain badge) and the balance "2,450.25" (tap for Max); "Only you and the recipient can see the amount."; a primary "Send". The select-address view has a recipient field ("a contact's name or an address"), Contacts, "Use this address" and "Save as contact".
- **Confirmation sheet (03):** h2 "Send 25 USDC". Rows: To (full address), Amount 25 USDC, From "Your main account", Signs with "Main account" plus the full mono address, Network fee "About 0.000149 BNB" with "Paid by your main account, in BNB (your gas account sends BNB first if it runs short)", Signatures "1 signature: Send". Then two boxes side by side: "What's public" (eye icon, warn colour: sender address, recipient address, that a transfer happened and when) and "What stays private" (eye-off icon, green: "The amount: only you and the recipient can read it"). A collapsible "Details", then Cancel (light 3D key) and Confirm (mulberry 3D key; it arms after 0.8 s).
- **Accounts (06/07):** "Accounts", "Separate addresses for using apps, funded privately through the relay. On testnet an account can still be linked to you.", a "What stays private, and its limits ⌄" link, and a "+ Create account" primary key. Each account is a white card with a black letter avatar, the name, an address chip "0x8C8d…d650" with copy, "Used in Aster", the value and a chevron. Demo accounts: Aster perps $312.48, Venus lending $1.55, PancakeSwap trades $151.86, Predict.fun bets $61.24, Flap coins $41.86. Expanded: "Holdings · public at this address $151.86", a Coin/Amount/Value table (USDC 150 $150.00; BNB 0.003 $1.86), "Network fees: paid in USDC by PancakeSwap trades. SNAP! sends its transactions.", and keys for Add funds, Move to private balance and Rename.
- **Gas (09):** the Home row as above. The sheet "Gas for network fees" has two stat tiles ("BNB at your address 0.21 BNB, Pays your main account's fees first"; "Gas account credit $2.40, Pays when BNB is short, after asking you"), "How these pay network fees ⌄", "Top up with private USDC" with an amount well (0 USDC, "Private balance 2,450.25 USDC", Max), quick chips 2 / 5 / 10 USDC, a facts table (Privacy: "Sent privately: the amount is encrypted"; Station price: "BNB price plus 2% on fees it pays"; If you have no BNB: "The station can advance up to 0.003 tBNB…"), "What a top-up pays for ⌄", and "Review top-up". Profile has a "Gas account" card: $2.40, "Credit · About 21 transactions at $0.11 each", a black "+ Top up" pill, the "Cover network fees automatically" switch and "History (2)".
- **Apps (10):** "Apps", "Trade, predict and earn: privately in SNAP!'s own apps, or from accounts that nothing on-chain links to you.", a search field, and filter chips All / Trade / Predict / RWA / Earn.
  - Section "Private on SNAP!": Private swap, SNAP! perps, SNAP! markets, SNAP! stocks. Each has a pastel square icon and a green "🔒 Private · BNB testnet" tag.
  - Section "From one of your accounts": PancakeSwap, Aster, Venus, Predict.fun, Flap, Four.meme… with round logos and an "In app" tag.
  - It is a plain list with one-line descriptions.
- **PancakeSwap panel (11):** a header with "← Apps", the logo, "PancakeSwap · Swaps · BNB testnet", an "In app" tag and a pancakeswap.finance link. The account picker key reads "P PancakeSwap trades · $151.86 ⌄" with the shield line "PancakeSwap sees PancakeSwap trades's address, not who you are." Then a segmented bar (Swap / Liquidity / Farms / Approvals), a Swap card (You pay 0.00 [Max][USDC], flip, You receive [BNB], "Slippage 1% · deadline 10 min", Swap, "Add a token by address", and a long disclosure paragraph) and a Holdings card (USDC 150 $150.00, BNB 0.003 $1.86, "Swap all to USDC").
- **Private swap (12):** the swap form (USDC to BNB), "Swap privately", "Your swaps" ("No swaps yet" or a batch status).
- **Profile (13/14):** "Active account: Main account" with an address chip; an "Accounts" tree (Main account "Private balance" $5,663.58 with a check, the sub-accounts connected by tree lines, a gear on each, "+ Create account" with a dashed circle); the Gas account card; "Privacy" with a "Hide balances" switch and "Network privacy: Balanced · Nym for your accounts". Expanded, Network privacy shows three radio cards: Balanced (Recommended), Maximum and Fast. Fast shows the warning "Your RPC provider can link your accounts to you." Further down are Security (auto-lock, lock now, recovery phrase, remove wallet), the address book and more.
- **Activity (15):** one card grouped by month ("December"). Each row has a round soft icon (arrow out, arrow in, swap, shuffle for relay, lock for shield), a title ("Sent 25 USDC", "Payment for "Dinner"", "Swapped 500 USDC for 3.52 NVDA", "Funded "Venus lending" through the relay", "Shielded 3,000 USDC"), "Just now · 0x7099…79C8", and an amount on the right (−25 USDC; +45 USDC in green).

Kinds of numbers throughout: USD totals with cents; ±% and ±$ daily change in green or red; token amounts (1.84 BNB, 2,450.25 USDC, 0.003 BNB, 0.000149 BNB fee, 0.003 tBNB advance); a **Private vs Public** split on every balance; per-account USD; gas credit in USD plus "≈ N transactions"; short addresses as 0x1234…abcd and the last 6 characters in mono.

## 7. What feels "too simple" (room to push)

- **Home is deliberately flat** while every other screen has 3D keys. The four action keys are pale rounded rectangles with thin 1.7-stroke lucide icons, and the balance card is a white box with a big number. There is no hero treatment, depth, texture or brand moment, even though privacy (private vs public) is the core story. The private/public split is a single grey text line.
- **Cards are white boxes with an almost invisible shadow** (`0 1px 3px #1415180d`) on a pink-tinted page. Every card looks the same: same radius, same padding, no hierarchy between the hero card and secondary cards.
- **Lists are plain rows:** Apps is a long text list (icon, title, one-line description, tag); Activity, the asset rows, the Profile account tree and the Accounts cards are mostly text plus a value. Accounts use generic black letter avatars (A, V, P, F) on Accounts but brand logos on Profile, which is inconsistent.
- **The Private/Public tags are small grey or yellow pills.** Privacy, the main idea, has no strong visual signature, such as an encrypted or "sealed" look for private amounts.
- **The gas row** is one line of mixed-weight text in a faint box. The top-up sheet is clean but dense (stat tiles, a table, two disclosures).
- **The confirmation sheet** is a plain definition list. The "What's public / What stays private" boxes are its only visual idea.
- **The donut chart** uses muted gold, lilac and teal that do not tie back to the plum brand. The centre label is large but plain.
- **The send animation is the richest moment** (a CSS-3D terminal and card, a spring ticket). Its language (isometric 3D objects, plates, a physical card) is not reused anywhere else: Receive, swaps, top-ups and account funding have no matching motion.
- **The brand** is just the squid mascot plus an Inter wordmark: no custom type, iconography or illustration system beyond lucide.
- **Visual bug seen in 14-network-privacy:** with Fast chosen, the warning headline "Your RPC provider can link your accounts to you." renders far too large (heading-size text inside the radio card).
- **Phone:** the floating glass tab bar is the most "designed" element in the shell. The top bar and the cards are plain. Long tables, such as the account holdings and the gas facts, are just squeezed.
