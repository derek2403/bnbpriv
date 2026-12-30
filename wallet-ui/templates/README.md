# Screen template

A complete example screen and confirmation sheet in direction C ("Toy objects"), built only from the real shared
components. Copy it to start a new screen. The rules behind it are in
[`docs/UI-GUIDELINES.md`](../../docs/UI-GUIDELINES.md), and tokens and component props are in
[`wallet-ui/DESIGN.md`](../DESIGN.md).

| File | What it shows |
|---|---|
| `TemplateScreen.tsx` | Title row with tools, a hero plate with one object (Vault), a meter and toy keys, a tokens plate with flat rows, chips and a Segmented filter, a form with Segmented + AmountInput + InfoRow, primary and secondary keys (loading, disabled), loading, empty and error states with Try again, hidden balances (`useHideBalances`, `mask`, `maskAmounts`), reduced motion (`useReducedMotion`) |
| `TemplateSheet.tsx` | A confirmation in a `Dialog`: `Receipt`, `ReceiptAmount`, `ReceiptRow`, `ReceiptCut`, an armed Confirm (`useArmed` + `.armKey`) and Cancel |
| `template.css` | Screen-scoped CSS with the `tpl` prefix: tokens and depth levels only, phone rules under `.dk.narrow` |

**Not bundled, but typechecked.** Nothing in the app imports these files, so no page ships them.
`tsconfig.json` in this folder (it extends `apps/web/tsconfig.json`) typechecks them, and `apps/web`'s `typecheck`
script runs it, so `npm run typecheck` at the root (or `npm run typecheck -w @snap/web`) fails if a shared
component's props change. It is kept out of `apps/web/tsconfig.json` on purpose: a stale template never fails
`next build` or the web Docker build, so `npm run typecheck` is the only thing that catches it. When you change
`Keys.tsx`, `Surfaces.tsx`, `Objects.tsx`, `Dialog.tsx` or `privacy.ts`, keep the template compiling in the same PR.

## Copying it

1. **Copy and rename.** Copy `TemplateScreen.tsx` to `wallet-ui/YourScreen.tsx` (or `wallet-ui/apps/YourApp.tsx` for
   an app). Copy `TemplateSheet.tsx` too if the screen needs its own "check, then go" step. Copy `template.css` to
   `wallet-ui/your-screen.css`. Fix the relative imports: in `wallet-ui/` change `../X` to `./X` (and
   `./TemplateSheet` to your sheet's name); in `wallet-ui/apps/` the `../X` imports stay as they are. Don't copy
   this folder's `tsconfig.json`: real screens are typechecked through `apps/web`.
2. **Pick a prefix** of 2–4 letters that no other file uses (`grep -rn "\.abc[A-Z]" wallet-ui/*.css` should find
   nothing). Replace `tpl` with it everywhere: class names in the CSS and TSX, the `tpl-tokens` id, the `Tpl` type
   names.
3. **Move the CSS import.** Delete `import "./template.css"` from the TSX. Add `@import "./your-screen.css";` to
   the top of `wallet-ui/wallet.css`, next to the other screen files (before `surfaces.css`). The template's
   overrides are already written as compounds (`.plate.tplHero`), so they still win from there.
4. **Register it.**
   - *A page in the shell:* in `wallet-ui/Desktop.tsx`, add its name to `DesktopPage` and `pages` (with a lucide
     icon) for a sidebar and tab-bar entry, or to `FullPage` / `fullPages` for a full page opened from Home (like
     Send). Then render it in `<main className="dkStage">` next to the others:
     `{page === "Yours" && <YourScreen open={…} />}`. Use `lazy(() => import("./YourScreen"))` inside the existing
     `<Suspense>` if it isn't needed on the first screen. Wire Back with `pushBack` / `goBack` (`backStack.ts`) the
     way `openFull` does.
   - *An app:* add an entry to `apps` in `wallet-ui/apps/catalog.ts` (a new `view` if it needs one). Map the view to
     your component in `screens` in `wallet-ui/Workspace.tsx` with `lazy(() => import("./apps/YourApp"))`. App
     screens get `AppViewProps` (`app`, `changed`). Call `changed()` after anything that moves funds. App screens have
     no hero object (UI-GUIDELINES.md section 4).
5. **Delete what you don't need**, then remove the template-only parts:
   - `SAMPLE`, `readTokens`, the `sample` prop and `TplSample`: replace them with the real read (the `snap` core,
     `accountStore.ts`, `publicBalances.ts`…). Keep the loading, error and empty branches.
   - `moved()` and the `later()` timers that fake the action: call the real core method. Signing requests show
     `ConfirmSheet` by themselves, so drop `TemplateSheet` if the core's sheet already says everything.
   - The hero, if the screen isn't one of the concepts that has an object (UI-GUIDELINES.md section 4). Keep the
     title row and plates.
   - The ToyKeys, unless these are the screen's main actions. Use `Key` elsewhere.
   - The long teaching comments. Keep the short ones that say why.
6. **Check it** against the "New screen checklist" in UI-GUIDELINES.md: 1400 wide, 390 phone and a 360–420 side
   panel, light and dark, hidden balances on, reduced motion on, keyboard only. Then run `npm run typecheck` and
   `npx tsc --noEmit` in `apps/web`, `apps/mobile` and `apps/ext`.

## Previewing the template itself

The template isn't mounted anywhere. To look at it, mount it temporarily in a scratch copy of the repo (never commit
the change). For example, in a copy, replace the Activity page's body in `Desktop.tsx` with `<TemplateScreen />`, run
the web app in demo mode and open Activity. `sample="empty"` and `sample="error"` show the other states.
