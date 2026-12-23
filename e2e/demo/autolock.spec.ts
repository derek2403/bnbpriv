// Auto-lock and relay transfers (demo mode, Playwright's clock). Auto-lock (Profile > Security > Ask for passcode)
// locks the wallet after the chosen time without use, but a relay transfer needs the wallet open to move forward
// (relayWatcher.ts): while one is under way, auto-lock waits, at most 30 minutes more, and says so. It locks as soon as
// the transfer ends (the idle time having passed), or when the 30 minutes are up.
//
// The demo relay normally lands in about 11 s; 'snap-demo-relay-scale' stretches its timeline so the transfer is still
// moving after the idle time (utils mock.ts).
import type { Page } from "@playwright/test";

import { confirmSheet, expect, nav, openWallet, test } from "../support/fixtures";

const MIN = 60_000;
const list = (page: Page) => page.getByRole("list", { name: "Your accounts" });
const card = (page: Page, name: string) => list(page).getByRole("listitem").filter({ has: page.getByRole("heading", { level: 2, name, exact: true }) });
const waiting = (page: Page) => page.getByRole("status").filter({ hasText: "Auto-lock is waiting for your transfer to arrive" });
const locked = (page: Page) => page.getByRole("heading", { name: "Welcome back" });

/** Opens the wallet with the demo relay `scale` times slower, sets auto-lock to 5 minutes and starts a transfer. */
async function transferWithAutoLock(page: Page, scale: number) {
  await page.addInitScript((s) => localStorage.setItem("snap-demo-relay-scale", String(s)), scale);
  // The page's clock is Playwright's from the start: time flows as usual until a test runs it forward.
  await page.clock.install();
  await openWallet(page);
  await nav(page, "Profile").click();
  await page.getByRole("combobox", { name: "Ask for passcode" }).selectOption("5");
  await expect(page.getByText("While a transfer is moving it waits, at most 30 minutes more.")).toBeVisible();

  await nav(page, "Accounts").click();
  const aster = card(page, "Aster perps");
  await aster.getByRole("button", { name: "Aster perps", exact: true }).click();
  await aster.getByRole("button", { name: "Add funds" }).click();
  const form = aster.getByRole("form", { name: "Add funds to Aster perps" });
  await form.getByRole("combobox", { name: "Token 1" }).selectOption("USDC");
  await form.getByRole("textbox", { name: "Amount of USDC to add" }).fill("10");
  await form.getByRole("button", { name: "Add funds", exact: true }).click();
  await confirmSheet(page, "Add 10 USDC to Aster perps");
  const moving = aster.getByRole("region", { name: "Adding funds to Aster perps" });
  await expect(moving.getByText(/In the relay|Sending to the relay|Random wait/).first()).toBeVisible({ timeout: 15_000 });
  return moving;
}

test("auto-lock waits while a transfer moves, says so, and locks once it has arrived", async ({ page }) => {
  test.setTimeout(180_000);
  // The demo transfer takes about 11 minutes.
  const moving = await transferWithAutoLock(page, 60);

  // 6 minutes without use: past the 5-minute auto-lock, but the transfer is still moving.
  await page.clock.runFor(6 * MIN);
  await expect(locked(page)).toHaveCount(0);
  await expect(waiting(page)).toBeVisible();
  await expect(waiting(page)).toContainText(/at most \d+ more minutes/);
  await expect(moving).toBeVisible();

  // It arrives (about 11 minutes in): the idle time has passed, so the wallet locks right after.
  await page.clock.runFor(6 * MIN);
  await expect(locked(page)).toBeVisible();
  await expect(waiting(page)).toHaveCount(0);
});

test("auto-lock waits at most 30 minutes more for a transfer", async ({ page }) => {
  test.setTimeout(240_000);
  // The demo transfer takes about 37 minutes: longer than auto-lock's 5 minutes plus the 30 it may wait.
  await transferWithAutoLock(page, 200);

  await page.clock.runFor(30 * MIN);
  await expect(locked(page)).toHaveCount(0);
  await expect(waiting(page)).toContainText(/at most [1-6] more minutes?/);

  // 35 minutes without use: locked, though the transfer is still moving.
  await page.clock.runFor(5 * MIN + 30_000);
  await expect(locked(page)).toBeVisible();
});

test("with no transfer under way, auto-lock locks on time and says nothing", async ({ page }) => {
  test.setTimeout(120_000);
  await page.clock.install();
  await openWallet(page);
  await nav(page, "Profile").click();
  await page.getByRole("combobox", { name: "Ask for passcode" }).selectOption("5");
  await page.clock.runFor(4 * MIN);
  await expect(locked(page)).toHaveCount(0);
  await expect(waiting(page)).toHaveCount(0);
  await page.clock.runFor(1 * MIN + 30_000);
  await expect(locked(page)).toBeVisible();
});
