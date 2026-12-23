// Home: the balance card and its actions, the assets list (private and public), hiding balances, the theme.
import { expect, isWide, MAIN_ADDRESS, nav, openWallet, test } from "../support/fixtures";

const money = /^\$[\d,]+\.\d{2}$/;

test.beforeEach(async ({ page }) => {
  await openWallet(page);
});

test("balances: total, actions, assets and positions", async ({ page }) => {
  const total = page.locator(".dkTotal");
  await expect(total).toHaveText(money);
  for (const name of ["Buy", "Send", "Receive", "Swap"]) await expect(page.getByRole("button", { name, exact: true })).toBeVisible();
  // The demo wallet's sample tokens, with amounts, each marked Private or Public.
  const assets = page.getByRole("region", { name: "Assets" });
  await expect(assets.getByRole("button", { name: /^USD Coin [\d,.]+ USDC Private$/ })).toBeVisible();
  await expect(assets.getByRole("button", { name: /^BNB [\d.]+ BNB Private$/ })).toBeVisible();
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

test("the main account's assets list its private and public holdings, and the total adds both", async ({ page }) => {
  const assets = page.getByRole("region", { name: "Assets" });
  // The demo main account holds 120 USDC and 0.21 tBNB public at its address, beside its private balance.
  const publicUsdc = assets.getByRole("button", { name: /^USD Coin 120 USDC Public$/ });
  const publicBnb = assets.getByRole("button", { name: /^BNB 0\.21 BNB Public$/ });
  await expect(publicUsdc).toBeVisible();
  await expect(publicBnb).toBeVisible();
  // A token held both ways has a row for each.
  await expect(assets.getByRole("button", { name: /^USD Coin [\d,.]+ USDC (Private|Public)$/ })).toHaveCount(2);
  // The old one-line hint is gone: the rows say it.
  await expect(page.getByText(/public at your address ·/)).toHaveCount(0);
  // The card's total is every row's value, and the total balance's breakdown names the public part.
  const dollars = (t: string) => Number(t.replace(/[^\d.]/g, ""));
  const rowValues = await assets.locator(".assetRow .assetValue strong").allInnerTexts();
  const sum = rowValues.reduce((t, v) => t + dollars(v), 0);
  const card = page.locator(".dkAssets .dkCardHead strong");
  expect(dollars(await card.innerText())).toBeCloseTo(sum, 0);
  await expect(page.getByTestId("balance-breakdown")).toContainText(/Private \$[\d,]+\.\d{2} · Public \$[\d,]+\.\d{2}/);
  // The total balance is its parts.
  const parts = (await page.getByTestId("balance-breakdown").innerText()).match(/−?\$[\d,]+\.\d{2}/g)!.map((v) => (v.startsWith("−") ? -1 : 1) * dollars(v));
  expect(dollars(await page.locator(".dkTotal").innerText())).toBeCloseTo(
    parts.reduce((t, v) => t + v, 0),
    1,
  );
  // A public row's details are the public amount, not the private one.
  await publicUsdc.click();
  const details = page.getByRole("dialog", { name: "USD Coin · Public" });
  await expect(details).toContainText("Public, at your main address");
  await expect(details.getByRole("heading", { level: 2, name: /^120 USDC · \$120\.00$/ })).toBeVisible();
  await details.getByRole("button", { name: "Close" }).click();
  // A public row offers Shield.
  await assets.getByRole("button", { name: "Shield USDC" }).click();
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
  const names = ["Private swap", "SNAP! perps", "SNAP! markets", "SNAP! stocks", "PancakeSwap", "Aster", "Predict.fun", "SOFA", "bStocks", "Ondo", "Venus", "Lista DAO", "Flap", "Four.meme"];
  for (const name of names) {
    await page.getByRole("button", { name: new RegExp(`^${name.replace(/[.!]/g, "\\$&")} `) }).click();
    await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
    await page.getByRole("button", { name: "Back to apps" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Apps" })).toBeVisible();
  }
  await nav(page, "Activity").click();
  await expect(page.getByRole("heading", { level: 1, name: "Activity" })).toBeVisible();
  // The sample activity has made-up hashes: its rows show no BscScan link (links are live only).
  await expect(page.locator(".actRow").first()).toBeVisible();
  await expect(page.locator('a[href*="bscscan.com"]')).toHaveCount(0);
  expect(problems.pageErrors).toEqual([]);
});
