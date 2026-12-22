// Home: the balance card and its actions, the assets list, hiding balances, the theme, and the public-balance row.
import { expect, isWide, MAIN_ADDRESS, nav, openWallet, test } from "../support/fixtures";

const money = /^\$[\d,]+\.\d{2}$/;

test.beforeEach(async ({ page }) => {
  await openWallet(page);
});

test("balances: total, actions, assets and positions", async ({ page }) => {
  const total = page.locator(".dkTotal");
  await expect(total).toHaveText(money);
  for (const name of ["Buy", "Send", "Receive", "Swap"]) await expect(page.getByRole("button", { name, exact: true })).toBeVisible();
  // The demo wallet's sample tokens, with amounts.
  const assets = page.getByRole("region", { name: "Assets" });
  await expect(assets.getByRole("button", { name: /^USD Coin [\d,.]+ USDC$/ })).toBeVisible();
  await expect(assets.getByRole("button", { name: /^BNB [\d.]+ BNB$/ })).toBeVisible();
  // Sample positions in the native apps and through accounts.
  await expect(page.getByText("Your positions")).toBeVisible();
  await expect(page.getByRole("button", { name: /^BTC Long 10x · SNAP! perps/ })).toBeVisible();
  // The address in the header or sidebar is the wallet's own.
  await expect(page.getByRole("button", { name: `${MAIN_ADDRESS.slice(0, 6)}…${MAIN_ADDRESS.slice(-4)}` }).first()).toBeVisible();
  // A phone shows the list or the allocation chart, with a toggle; a wide screen shows both.
  if (isWide(page)) await expect(page.getByRole("group", { name: "Show assets as" })).toHaveCount(0);
  else {
    await page.getByRole("button", { name: "Chart", exact: true }).click();
    await expect(assets).toHaveCount(0);
    await page.getByRole("button", { name: "List", exact: true }).click();
    await expect(assets).toBeVisible();
  }
});

test("hide balances masks every amount, and remembers it", async ({ page }) => {
  const total = page.locator(".dkTotal");
  const before = await total.innerText();
  const assetDollars = page.getByRole("region", { name: "Assets" }).getByText(money);
  await expect(assetDollars).not.toHaveCount(0);
  await page.getByRole("button", { name: "Hide balances" }).click();
  await expect(total).toHaveText("*****");
  await expect(page.getByRole("button", { name: "Show balances" })).toHaveAttribute("aria-pressed", "true");
  await expect(assetDollars).toHaveCount(0);
  // Kept on this device: still hidden after a reload (the tab stays unlocked).
  await page.reload();
  await expect(page.locator(".dkTotal")).toHaveText("*****");
  await page.getByRole("button", { name: "Show balances" }).click();
  await expect(page.locator(".dkTotal")).toHaveText(before);
  await expect(assetDollars).not.toHaveCount(0);
});

test("theme toggle switches light and dark, and remembers it", async ({ page }) => {
  const html = page.locator("html");
  await expect(html).toHaveAttribute("data-theme", "light");
  await page.getByRole("button", { name: "Switch to dark mode" }).click();
  await expect(html).toHaveAttribute("data-theme", "dark");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.getByRole("button", { name: "Switch to light mode" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
});

test("public-balance row offers to shield public tokens", async ({ page }) => {
  const row = page.locator(".shdPublicRow");
  await expect(row).toContainText(/\d+ tokens? public at your address · \$[\d,]+\.\d{2}/);
  await row.getByRole("button", { name: "Shield" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Shield" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Shield", exact: true })).toHaveAttribute("aria-selected", "true");
  await page.getByRole("button", { name: "Back" }).click();
  await expect(page.getByText("Total balance")).toBeVisible();
});

test("Buy explains test tokens in demo mode", async ({ page }) => {
  await page.getByRole("button", { name: "Buy", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Buy" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("Buying with a card or bank transfer comes with mainnet.");
  // The faucet is live-only: the demo has nothing to claim.
  await expect(dialog.getByRole("button", { name: /test tokens/i })).toHaveCount(0);
});

test("every tab and every app opens without a page error", async ({ page, problems }) => {
  for (const tab of ["Accounts", "Apps", "Activity", "Profile", "Home"] as const) {
    await nav(page, tab).click();
    if (tab === "Home") await expect(page.getByText("Total balance")).toBeVisible();
    else await expect(page.getByRole("heading", { level: 1, name: tab })).toBeVisible();
  }
  await nav(page, "Apps").click();
  const names = ["Private swap", "SNAP! perps", "SNAP! markets", "SNAP! stocks", "PancakeSwap", "Aster", "Predict Fun", "SOFA", "bStocks", "Ondo", "Venus", "Lista DAO", "Flap", "Four.meme"];
  for (const name of names) {
    await page.getByRole("button", { name: new RegExp(`^${name.replace(/[.!]/g, "\\$&")} `) }).click();
    await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
    await page.getByRole("button", { name: "Back to apps" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Apps" })).toBeVisible();
  }
  await nav(page, "Activity").click();
  await expect(page.getByRole("heading", { level: 1, name: "Activity" })).toBeVisible();
  expect(problems.pageErrors).toEqual([]);
});
