// Shield (public to private) and Unshield (private to public), each through one confirmation sheet; and Cancel.
import { type Page } from "@playwright/test";

import { amountIn, cancelSheet, confirmSheet, expect, openWallet, sheetsShown, statusIn, test } from "../support/fixtures";

async function openShield(page: Page) {
  await page.getByRole("button", { name: "Receive", exact: true }).click();
  await page.getByRole("button", { name: "Make public tokens private" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Shield" })).toBeVisible();
}

/** The balance the form can use: public USDC on the Shield tab, private USDC on Unshield. */
const available = (page: Page) => page.getByRole("button", { name: /^Available [\d,.]+ USDC\. Use all of it$/ });
const publicUsdc = async (page: Page) => amountIn((await available(page).getAttribute("aria-label"))!);

/** Done (or Back) returns Home; open Shield again, which loads the balances afresh from the core. */
async function reopenShield(page: Page) {
  await expect(page.getByText("Total balance")).toBeVisible();
  await openShield(page);
  await expect(page.getByRole("tab", { name: "Shield", exact: true })).toHaveAttribute("aria-selected", "true");
  return publicUsdc(page);
}

test.beforeEach(async ({ page }) => {
  await openWallet(page);
  await openShield(page);
});

test("shield 10 USDC from the public balance", async ({ page }) => {
  await expect(page.getByRole("tab", { name: "Shield", exact: true })).toHaveAttribute("aria-selected", "true");
  const before = await publicUsdc(page);
  const go = page.getByRole("button", { name: "Shield", exact: true });
  await expect(go).toBeDisabled();
  await page.getByRole("textbox", { name: "Amount" }).fill("10");
  await go.click();
  await confirmSheet(page, "Shield 10 USDC");
  const done = statusIn(page).filter({ has: page.getByRole("heading", { name: "Shielded 10 USDC" }) });
  await expect(done).toBeVisible();
  await expect(done.getByText("This is the demo wallet, so no real funds moved.")).toBeVisible();
  // Demo hashes are made up: no BscScan link (live only), which would open a page that doesn't exist.
  await expect(page.locator('a[href*="bscscan.com"]')).toHaveCount(0);
  expect(await sheetsShown(page)).toEqual(["Shield 10 USDC"]);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await done.getByRole("button", { name: "Done" }).click();
  expect(await reopenShield(page)).toBeCloseTo(before - 10, 6);
});

test("unshield 5 USDC to the public balance", async ({ page }) => {
  const before = await publicUsdc(page);
  await page.getByRole("tab", { name: "Unshield" }).click();
  await expect(page.getByRole("tab", { name: "Unshield" })).toHaveAttribute("aria-selected", "true");
  await page.getByRole("textbox", { name: "Amount" }).fill("5");
  await page.getByRole("button", { name: "Unshield", exact: true }).click();
  await confirmSheet(page, "Unshield 5 USDC");
  const done = statusIn(page).filter({ has: page.getByRole("heading", { name: "Unshielded 5 USDC" }) });
  await expect(done).toBeVisible();
  expect(await sheetsShown(page)).toEqual(["Unshield 5 USDC"]);
  await done.getByRole("button", { name: "Done" }).click();
  expect(await reopenShield(page)).toBeCloseTo(before + 5, 6);
});

test("cancelling the sheet shields nothing", async ({ page }) => {
  const before = await publicUsdc(page);
  await page.getByRole("textbox", { name: "Amount" }).fill("10");
  await page.getByRole("button", { name: "Shield", exact: true }).click();
  await cancelSheet(page);
  await expect(statusIn(page).filter({ hasText: "Cancelled. Nothing was sent." })).toBeVisible();
  await expect(page.getByRole("heading", { name: /^Shielded / })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Shield", exact: true })).toBeEnabled();
  // The core's public balance is untouched (the shield test shows a new form sees it drop after a shield).
  await page.getByRole("button", { name: "Back" }).click();
  expect(await reopenShield(page)).toBe(before);
});
