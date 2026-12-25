# SNAP! redesign ideas

Samples for a semi-3D, animated design system built around Hansen's send animation (`wallet-ui/SendMotion.tsx`, `wallet-ui/buttons.css`). Nothing here is used by the app.

Open `index.html` in a browser: it shows the current UI next to three directions, with scores and a recommendation.

| Folder | What it is |
|---|---|
| `current/` | Screenshots of today's UI (desktop and phone, light and dark) and `INVENTORY.md`, the current colours, type, depth and animation recipes |
| `a-tactile/` | **Tactile keys**: Hansen's keys everywhere, raised plates, sunken wells, "down = on" tabs, odometer numbers, upgraded terminal |
| `b-glass/` | **Glass and depth**: dark frosted layers that tilt with the cursor |
| `c-objects/` | **Toy-like 3D objects**: vault for the private balance, account cards, fuel gauge, receipt confirmation |
| `scripts/` | The Playwright scripts that took the screenshots |

Each direction's `index.html` is a live page: buttons press, the send animation plays, the confirmation sheet opens and the theme switches.

**Recommendation from the review:** build A as the design system, and add three objects from C: the receipt confirmation sheet (with a You → Nym ×3 → recipient route strip), the vault on Home's private balance, and the fuel gauge in the gas sheet. No decision has been made yet.
