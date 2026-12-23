// Profile > Privacy > Network privacy: Balanced by default, the three modes with their copy, Fast's warning, the
// choice kept across a reload, and the migration from the old Nym switch ("snap-nym" = "off" → Fast, anything else →
// Balanced). Demo mode only asks for public prices (directly), so the choice is only saved here; it applies in live mode.
import { type Page } from "@playwright/test";

import { expect, nav, openWallet, PASSCODE, test } from "../support/fixtures";

const BALANCED =
  "Nym where it protects you. Anything that names one of your accounts goes through the Nym mixnet. Prices, public chain data and your main account go direct, so Home loads in seconds.";
const MAXIMUM = "Everything through the Nym mixnet, your main account too. Slower: your balance takes about half a minute to load, and each request about a second.";
const FAST = "No Nym. Every request goes straight from this device.";
const FAST_WARNING = "Your RPC provider can link your accounts to you.";

/** Runs `setup` on the first page load of the test only (not on a reload). */
async function onFirstLoad(page: Page, setup: () => void) {
  await page.addInitScript(`(() => { if (sessionStorage.getItem("e2e-first-load")) return; sessionStorage.setItem("e2e-first-load", "1"); (${setup.toString()})(); })()`);
}

const modeRow = (page: Page) => page.getByRole("button", { name: /^Network privacy/ });

async function openProfile(page: Page) {
  await nav(page, "Profile").click();
  await expect(page.getByRole("heading", { level: 1, name: "Profile" })).toBeVisible();
}

test("Balanced by default, with the three modes and Fast's warning", async ({ page }) => {
  await onFirstLoad(page, () => localStorage.removeItem("snap-network-mode"));
  await openWallet(page);
  // Home's loading lines never mention Nym for the main account in Balanced.
  await expect(page.locator(".lnNote").filter({ hasText: "Nym" })).toHaveCount(0);
  await openProfile(page);
  await expect(modeRow(page)).toContainText("Balanced · Nym for your accounts");

  await modeRow(page).click();
  const group = page.getByRole("radiogroup", { name: "Network privacy" });
  await expect(group.getByRole("radio")).toHaveCount(3);
  await expect(group.getByRole("radio", { name: "Balanced", exact: true })).toBeChecked();
  await expect(group.getByText("Recommended")).toBeVisible();
  await expect(group.getByText(BALANCED, { exact: true })).toBeVisible();
  await expect(group.getByText(MAXIMUM, { exact: true })).toBeVisible();
  await expect(group.getByText(FAST, { exact: true })).toBeVisible();
  await expect(page.getByText("Your main account is public on-chain already. Zama keeps its amounts encrypted in every mode.")).toBeVisible();
  await expect(page.getByText("Applies in live mode. Demo mode only asks for public prices, directly.")).toBeVisible();

  await group.getByRole("radio", { name: "Fast", exact: true }).check();
  await expect(group.getByRole("radio", { name: "Fast", exact: true })).toBeChecked();
  await expect(page.getByRole("alert").filter({ hasText: FAST_WARNING })).toBeVisible();
  await expect(modeRow(page)).toContainText("Fast · no Nym");
  expect(await page.evaluate(() => localStorage.getItem("snap-network-mode"))).toBe("fast");
});

test("Maximum is kept across a reload", async ({ page }) => {
  await onFirstLoad(page, () => localStorage.removeItem("snap-network-mode"));
  await openWallet(page);
  await openProfile(page);
  await modeRow(page).click();
  await page.getByRole("radiogroup", { name: "Network privacy" }).getByRole("radio", { name: "Maximum", exact: true }).check();
  await expect(modeRow(page)).toContainText("Maximum · everything through Nym");

  await page.reload();
  // The remembered session may keep it unlocked; otherwise unlock again.
  const welcome = page.getByRole("heading", { name: "Welcome back" });
  await expect(welcome.or(page.getByText("Total balance"))).toBeVisible();
  if (await welcome.isVisible()) {
    await page.getByLabel("Passcode").fill(PASSCODE);
    await page.getByRole("button", { name: "Unlock" }).click();
  }
  await expect(page.getByText("Total balance")).toBeVisible();
  await openProfile(page);
  await expect(modeRow(page)).toContainText("Maximum · everything through Nym");
});

test.describe("migration from the old Nym switch", () => {
  test("Nym turned off → Fast, and the old key is gone", async ({ page }) => {
    await onFirstLoad(page, () => {
      localStorage.removeItem("snap-network-mode");
      localStorage.setItem("snap-nym", "off");
    });
    await openWallet(page);
    await openProfile(page);
    await expect(modeRow(page)).toContainText("Fast · no Nym");
    expect(await page.evaluate(() => [localStorage.getItem("snap-nym"), localStorage.getItem("snap-network-mode")])).toEqual([null, "fast"]);
  });

  test("Nym on → Balanced", async ({ page }) => {
    await onFirstLoad(page, () => {
      localStorage.removeItem("snap-network-mode");
      localStorage.setItem("snap-nym", "on");
      localStorage.setItem("snap-fast-mode", "1");
    });
    await openWallet(page);
    await openProfile(page);
    await expect(modeRow(page)).toContainText("Balanced · Nym for your accounts");
    expect(await page.evaluate(() => [localStorage.getItem("snap-nym"), localStorage.getItem("snap-fast-mode"), localStorage.getItem("snap-network-mode")])).toEqual([null, null, "balanced"]);
  });
});
