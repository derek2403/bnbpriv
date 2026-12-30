# SNAP! design system: direction C, "Toy objects"

The wallet's money is drawn as small, solid things on a table: private funds sit in a **vault**, public funds are
**coins**, accounts are **cards**, gas is a **fuel gauge**, a confirmation is a printed **receipt** and a send is a
card going into Hansen's **terminal**. The objects are the hero; the numbers next to them are always plain text.

How to build a screen with all this (anatomy, which component when, privacy, copy, checklists, the template):
[`docs/UI-GUIDELINES.md`](../docs/UI-GUIDELINES.md).

Source of truth: `design-ideas/c-objects/index.html` (tokens, components, the four screens, Notes) and its
`shot-*.png`; the critique in `design-ideas/index.html`; the current screens in `design-ideas/current/`.
The web app, the mobile app and the extension all render these shared `wallet-ui/` files.

## Files and prefixes

| File | What | Class prefix |
|---|---|---|
| `wallet.css` | `:root` / `[data-theme="dark"]` tokens, old-name aliases, global base (body, focus, `dialog` sheets, dropdown menu), the global reduced-motion rule. Screen sections below it belong to each screen. | screen prefixes (`dk`, `snd`…) |
| `buttons.css` | keys: `.key` family, `.toyKey` + `.cap`, `.seg`, `.toggle`, the shell's keys, and the **bridge** that maps older button classes onto the key | `key`, `toyKey`, `cap`, `seg`, `toggle` |
| `surfaces.css` | non-pressable surfaces: `.plate`, `.chip`, `.hops`, `.well`, `.fieldLabel`, `.amountWell`, `.meter`, `.meterLegend`, `.toast`, `.infoRow`, `.ico`, `.dots`, `.coinIcon` | none (short global names) |
| `objects.css` | 3D objects and the receipt | `obj*` base; `ov` vault, `ok` coins, `og` gauge, `oc` account card, `od` deck, `of` fan, `or` receipt; `.armKey` |
| `send.css` | Hansen's terminal and ticket | `snm*` (keep) |
| `Keys.tsx` | `Key`, `ToyKey`, `Segmented`, `Switch`, `keyClass()` | |
| `Surfaces.tsx` | `Plate`, `Chip`, `Hops`, `Well`, `AmountInput`, `Meter`, `InfoRow`, `Toast`, `ToastHost`, `toast()` | |
| `Objects.tsx` | `Plates`, `Vault`, `Coins`, `Gauge`, `AccountCard`, `MiniCard`, `CardFan`, `DeckDots`, `Receipt` (+ parts), `FuelStrip`, `Terminal`; hooks `useReducedMotion`, `useArmed`; `cssVars`, `CARD_COLORS`, `cardColor` | |
| `Dialog.tsx` | the sheet | `sheet`, `sheetGrab` |
| `Icons.tsx` | `TokenIcon` (`lock`, `raised`), `AppImage` | `roundIcon`, `coinIcon` |
| `theme.tsx` | `ThemeToggle`, `useTheme()`; paints the browser bar with `--bg` | |

Screen agents: put your styles in your screen's CSS file with your screen's prefix. Don't add new global class names;
if something is shared by two screens, it belongs here (ask the foundation owner, or add it to `surfaces.css` with a
comment). New buttons use `.key` classes; when you move a screen's buttons to `.key`, delete their old class names
from the bridge in `buttons.css` (each is listed once).

## Tokens (wallet.css)

All colours switch with `data-theme="dark"` on `<html>`. Objects keep their own material in both themes; receipts
and tickets stay paper (`--paper*`) in both.

**Surfaces:** `--bg` page, `--bg-deep` table, `--card` plate face, `--card-wall` plate wall, `--subtle` wells,
`--line` hairline, `--line-strong`.
**Ink:** `--ink`, `--muted` (AA on every surface), `--faint` (decoration and disabled only, not for text that matters).
**Brand:** `--plum` (accent text, links), `--berry` (primary key), `--berry-hi` (hover, still AA with white),
`--berry-press`, `--berry-deep`, `--select` (selection), `--focus` (the focus ring: opaque, `--select` in light and `--plum` pink in dark, 3:1 or more on every surface), `--accent-soft` (tint).
**One colour per meaning**, each as face / `-deep` wall / `-soft` tint / `-ink` text on the tint:
`--mint*` private, `--butter*` public, `--lilac*` Nym, `--sky*` accounts, `--coral*` empty or low.
`--up` gain, `--down` loss.
**Keys:** `--key-face`, `--key-face-hover`, `--key-well` (pressed / sunk), `--key-bevel`, `--key-side`,
`--key-solid-bevel`, `--key-solid-side`, shadows `--sh-near`, `--sh-far`, `--sh-sunk`, `--sh-solid`, `--ground`.
**Paper and LCD:** `--paper`, `--paper-ink`, `--paper-muted`, `--paper-line`; `--lcd`, `--lcd-ring`, `--lcd-ink`,
`--lcd-label`.
**Type:** `--f-sans` (Inter Variable, `font-feature-settings: "cv11", "ss01"` on body), `--f-mono`; sizes
`--t-12 13 15 17 20 26 34 48 64`. Scale in use: 64/820 hero number, 34/780 page title, 26/790 card total,
20/760 sheet title, 15/500 body, 13/600 meta, 12/700 caps labels (0.06–0.08em), mono 15/700 addresses.
**Radii:** `--r-xs 8`, `--r-sm 12`, `--r-key 14`, `--r-md 16`, `--r-lg 24` (cards), `--r-sheet 30`, `--r-xl 32`,
`--r-pill`. Every plate of an object uses the same radius so the wall follows the corner.

**Old names still work** (mapped onto the new palette, so screens not yet restyled take the new look):
`--soft` (well / flat fill), `--soft-hover`, `--border` (= `--line`), `--accent` (= `--plum`), `--primary`
(= `--berry`), `--primary-hover`, `--fill` (dark avatar), `--up-strong/-soft/-solid`, `--down-strong/-soft/-solid`,
`--warn` (= `--butter-ink`, text), `--warn-soft`, `--warn-line`, `--pad`, `--small`, `--wallet-font`, and in
buttons.css `--btn-*` (= `--key-*`). New code uses the new names.

## Depth: depth means you can press it

| Level | Token / class | Use | Recipe |
|---|---|---|---|
| depth-0 paper | `--depth-0`, `.plate.flat` | lists, rows, read-only blocks. Never pressable. | `inset 0 0 0 1px var(--line)` |
| depth-1 plate | `--depth-1`, `--depth-1-hover`, `.plate` | cards, sidebar, sheets: a 4 px slab wall, no outline | `inset 0 1px 0 #fff/.75, 0 0 0 1px var(--line), 0 4px 0 var(--card-wall), 0 18px 30px -18px var(--sh-far)` |
| depth-2 key | `.key` (`--depth-2` is a static copy) | anything you press | Hansen's five shadows: `inset 0 1.5px .5px var(--lit)`, `inset 0 -wall .5px var(--side)`, `inset 0 0 0 transparent`, `0 1px 2px var(--near)`, `0 2w 4w -.5w var(--far)`; pressed sinks by wall − 1 px |
| depth-3 object | `objects.css` | one hero per screen | `perspective: 900px`; plates `translateZ(0…36px)` step 3; face on top; ground `blur(14px) var(--ground)` |
| well | `--depth-well`, `--depth-well-focus`, `.well`, `.amountWell`, `.plate.sunk` | inputs, sunk info panels | `inset 0 2px 4px var(--sh-sunk), inset 0 0 0 1px var(--line)` |
| float | `--depth-float` | toasts, menus, centred sheets | slab wall + soft drop |
| sheet | `--depth-sheet` | bottom sheets | top bevel + upward shadow |

Disabled keys go flat. Chips have a 2 px wall but are labels, not keys. Rows (inactive nav pages, list rows, text
links) only tint on hover.

## Motion

| Token | Value | Use |
|---|---|---|
| `--dur-tap` | 70 ms | key press down |
| `--dur-quick` | 160 ms | menus, row tints |
| `--dur-base` | 240 ms | key release, hover, colour |
| `--dur-flip` | 520 ms (spring) | card flip, switch knob |
| `--dur-sheet` | 500 ms (spring) | sheets |
| `--dur-ticket` | 600 ms | ticket, toast |
| `--dur-assemble` | 620 ms (+`--stagger-plate` 38 ms per plate) | objects assembling |
| `--dur-print` | 1500 ms | receipt printing |
| `--dur-sweep` | 1400 ms (spring) | gauge needle |
| `--arm-delay` | 800 ms | Confirm arming |

Easings: `--ease-out` `cubic-bezier(.2,.8,.2,1)`, `--ease-in`, `--ease-pop` `(.3,1.6,.6,1)`, `--ease-ticket`
`(.2,.9,.25,1.15)`, `--ease-spring` `linear(…)` (about 10% overshoot, settled by 66%). Animate `transform`,
`translate`, `opacity` only; no layout properties, no big blur filters. Objects assemble once; only "in progress"
indicators loop (spinner, hops, printer LED).

**Reduced motion** (global rule at the top of wallet.css): every `--dur-*` becomes 0 and every animation and
transition is removed, so objects show assembled and still. In JS use `useReducedMotion()` to skip timed effects
(scramble, sweep). An element that must keep moving to be understood can opt out with `data-motion="essential"`
(use sparingly). Progress spinners are essential and keep turning under reduced motion: `Key`'s loading spinner
carries `data-motion="essential"`, and the older spinners that already kept turning (`.cnSpin`, `.lnSpin` slowed,
`.prSpin`, `.ttSpin`) are exempted in the global rule. `.cfSpin`, `.prvSpin`, `.reqSpin` and the send terminal stop under
reduced motion by their own files' rules; their text or `aria-busy` carries the state. Safety waits (Confirm arming) stay under reduced motion; only their sweep is not drawn.

## Keys (buttons.css, Keys.tsx)

```tsx
<button className="key primary lg wide">Review send</button>           // or <Key variant="primary" size="lg" wide>
<button className="key">Cancel</button>                                 // secondary
<button className="key ghost">Details</button>
<button className="key danger">Remove wallet</button>
<button className="key icon" aria-label="Copy address"><Copy size={18} /></button>
<button className="key sm">Max</button>
<Key variant="primary" loading={busy}>Confirm</Key>                      // aria-busy + spinner, keeps its width
<ToyKey cap="berry" icon={<ArrowUpRight />}>Send</ToyKey>                // cap colours: berry mint lilac butter sky
<Segmented label="Asset filter" value={f} onChange={setF} options={[{ value: "all", label: "All" }, …]} />
<Switch checked={hidden} onChange={toggle} label="Hide balances" />
```

- States: hover lifts 1 px and lengthens the drop; `:active` / `.is-pressed` sinks by the wall in 70 ms; a toggle key
  with `aria-pressed="true"` (or a dropdown with `aria-expanded="true"`) stays down; `:disabled` /
  `aria-disabled="true"` goes flat; `.is-loading` / `aria-busy="true"` hides the label under `<i class="spin">`.
- Walls: 3 px default for bridge keys, 4 px for `.key`, 3 px `.sm` / `.icon`, 5 px `.lg` and toy keys.
- Segments: the track is sunk (`--key-well`), the chosen button (`aria-pressed`) is a raised key. Filter chip rows
  of older screens keep "chosen = filled berry key".
- The shell: the chosen page in the sidebar and in the phone tab bar is a filled berry key; other pages are flat
  rows. Home's `.dkActions` are `ToyKey`s: a square key with a separate coloured cap (its own little key, holding the
  icon) over the label (Send berry, Receive mint, Swap lilac, Buy butter). The old "Home and the shell stay flat" rule
  is gone.
- **The bridge:** older class names (`.prGhost`, `.asSmallButton`, `.primary`, `.cfConfirm`, …) join the key in one
  table, each listed once, at a fixed weight `(0,3,1)` (`:root:root:root :is(button,a,label,summary):where(…)`),
  so screen CSS can't flatten them by accident. Text links, list rows, cards and anything not in the table stay flat.

## Surfaces (surfaces.css, Surfaces.tsx)

```tsx
<Plate title="Gas account" action={<Key size="sm">Top up</Key>}>…</Plate>    // .plate (.flat .sunk .lift .tight)
<Chip kind="private" />  <Chip kind="public" />  <Chip kind="nym" size="lg" />  <Chip kind="neutral">In app</Chip>
<label className="fieldLabel" htmlFor="to">Recipient</label>
<Well icon={<User size={20} />}><input id="to" placeholder="A contact's name or an address" /></Well>
<AmountInput label="Amount" value={v} onChange={setV} invalid={tooMuch}
  token={<button className="key tokenPick"><TokenIcon symbol="USDC" size={26} />USDC</button>}
  foot={<><span>≈ $25.00</span><span>Private 2,450.25 <Key size="sm">Max</Key></span></>} />
<Meter label="Total balance by kind" parts={[{ label: "Private", value: p, color: "mint", amount: usd(p) }, …]} />
<InfoRow icon={<Lock />} tone="mint"><b>Only you and the recipient</b> can see the amount.</InfoRow>
toast("Address copied", { sub: short });   // needs one <ToastHost raised={narrow} /> (mount it in Wallet.tsx)
<TokenIcon symbol="BNB" lock raised />    // the mint lock badge of a private balance
```

Sheets: every `<dialog>` is a sheet (wallet.css): centred, `--r-sheet`, popping in on wide screens; a bottom sheet
with a grab bar under 700 px. `Dialog` takes `title`, `close`, `className`, `wide`. ConfirmSheet keeps its own
`<dialog className="cfSheet">` and gets the same base look.

## Objects (objects.css, Objects.tsx)

| Component | Props | Notes |
|---|---|---|
| `Vault` | `amount`, `hidden?`, `label?` ("PRIVATE"), `cipher?`, `interactive?`, base | LCD shows the amount, or `cipher` (default `VAULT_CIPHER`) while hidden; tap spins the dial and decrypts; un-hiding decrypts |
| `Coins` | `stacks?` (1–5), base | public balance image; no amount |
| `Gauge` | `value` (0–1), `reading`, `hidden?`, `low?` (0.15), `sweep?`, base | needle sweeps once; hidden masks the reading **and hides the needle** |
| `AccountCard` | `name`, `app?`, `logo?`, `value`, `address`, `fullAddress?`, `color?`, `hidden?`, `flipped?`, `back?`, `qr?`, `decorative?` (default true), `className?`, `style?`, `onClick?` | face and back; value masked while hidden |
| `CardFan` | `cards`, `index`, `onIndex?`, `flipped?`, `onFlip?`, `layout?` ("deck" \| "fan"), `hidden?`, `compact?`, `assemble?`, `size?` | deck: swipe / tap to flick, tap the front card to flip; the deck clips its side cards at its own edges (`overflow-x: clip`, 12 px margin for shadows) so it never makes the page scroll sideways; fan: cards out of a pocket with the chosen one's name and value on the label |
| `MiniCard` | `color?`, `logo?`, `letter?` | 40×28 card in place of a letter avatar |
| `DeckDots` | `count`, `index` | |
| `Receipt` | `printing?`, `label?`, `count?`, `head?` [what, when], `route?` {from?, to, hops?}, `stamp?`, `bare?`, `children` | rows stay real content; printer, torn edge, stamp are decoration; route strip is `role="img"` with a label |
| `ReceiptAmount` / `ReceiptRow` / `ReceiptCut` / `FuelStrip` | `icon?`, `sub?` / `label`, `stamp?` / – / `used`, `of?` | rows go in `<dl className="orRows">` |
| `Terminal` | `children` (face content), `className?` | Hansen's device shell on `snm` classes; plates via `Plates` |
| `Plates` | `z?` heights or `count`+`step`+`start`, `first?`, `className?`, `transform?` | the shared form of SendMotion's `PLATES` (`TERMINAL_PLATES`) |

Base props on every object: `size?` (scale, 1 = design size: vault 190×200, coins 150, gauge 170, fan 270×214,
card 296×184), `assemble?` (default true), `tilt?` (hover tilt, desktop, off under reduced motion), `className?`,
`style?`.

Hooks: `useArmed(ms, key)` returns false for `ms` after `key` changes; use it with `.armKey` so a key can't be
pressed mid-animation:

```tsx
const armed = useArmed(800, request.id);
<button className="key lg primary armKey" data-arming={armed ? undefined : ""} aria-disabled={!armed}
  onClick={() => armed && confirm()} style={cssVars({ "--arm-ms": "800ms" })}>Confirm</button>
```

### How screens use objects

- **At most one hero object per screen**: Home the vault (with coins as a smaller accent), Send the terminal,
  Accounts the card deck, the gas sheet the gauge, Confirm the receipt. Smaller accents (mini cards, coin icons with
  a lock, chips, the meter) are fine anywhere. **Never** put a hero object on list screens (Activity, Apps, long
  account lists).
- **Every number is plain text next to the object**, masked with `mask(hidden, …)` from privacy.ts. The object is
  `aria-hidden`; its drawn display is decoration, so nothing is read twice.
- Objects read the hide-balances switch themselves; pass `hidden` only to override.
- Keep phone layouts compact: scale objects down (about `size={0.5}`–`0.86`, as HomeCards does) and don't push the assets list below the fold
  on Home.
- Actions must not be live mid-animation: arm Confirm while the receipt prints, keep Done `aria-disabled` while a
  send runs.
- 3D rules: never put `opacity`, `overflow` or `filter` on `.objTilt`, `.obj` or anything between it and the plates
  (it flattens the stack). Animate the plates, not the parents.

## Accessibility rules

- Text meets WCAG AA (4.5:1, 3:1 for 18 px bold and up) in both themes: `--muted` on every surface, white on
  `--berry` and `--berry-hi`, `-ink` on each `-soft` tint, `--up` on `--mint-soft`, text on every card colour.
  `--faint` is only for placeholders, decoration and disabled text.
- Colour is never the only signal: chips carry words ("Private", "Public", "Through Nym"), the meter has a legend.
- Focus: `:focus-visible` draws a 3 px solid `--focus` ring everywhere (the dropdown menu uses it as an inset ring); don't remove it or make it translucent, it must keep 3:1 against its background.
- Icon-only keys need `aria-label`; toggles use `aria-pressed`, switches `role="switch"` + `aria-checked`,
  segments `role="group"` + `aria-label`.
- Objects and decorative parts are `aria-hidden`; the route strip has a text label; toasts are a polite live region.
- Keep every existing text label, aria role / label and `data-*` attribute; grep `e2e/` before changing markup.
- Reduced motion: everything static and readable (see Motion). Hidden balances: every amount masked, including the
  vault LCD, the gauge reading (and needle), card values, the fan label and the meter legend. No object gives away
  proportions either: the gauge hides its needle and the `Meter` draws one equal slab per part (zero parts included)
  instead of the real split.

## Do and don't

- Do use `.key` for anything pressable and `.plate` for anything that groups; don't give rows, links or chips a wall.
- Do pick colours by meaning (mint private, butter public, lilac Nym, sky accounts, berry brand / send);
  don't use mint or butter decoratively.
- Do use the tokens (`var(--dur-base) var(--ease-out)`, `var(--r-lg)`); don't hard-code durations or new greys.
- Do scale an object with `size`; don't resize its parts with CSS.
- Don't add new heavy dependencies, images or WebGL for objects: plates in CSS only.
- Don't add `backdrop-filter` anywhere except the phone tab bar (already there).
