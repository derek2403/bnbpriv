// Accounts: the user's named accounts (the old per-app sub-wallets among them), creating one, adding several tokens
// to it under one confirmation sheet, cancelling, and moving funds back to the private balance. Demo mode: a relay
// transfer arrives about 11 s after it is confirmed.
import { type Page } from "@playwright/test";

import { amountIn, cancelSheet, confirmSheet, expect, nav, openApp, openWallet, sheetsShown, test } from "../support/fixtures";

const OLD = ["Aster perps", "Venus lending", "PancakeSwap trades", "Predict.fun bets", "Flap coins"];

test.beforeEach(async ({ page }) => {
  await openWallet(page);
});

const list = (page: Page) => page.getByRole("list", { name: "Your accounts" });
const card = (page: Page, name: string) => list(page).getByRole("listitem").filter({ has: page.getByRole("heading", { level: 2, name, exact: true }) });

/** Home's private USDC: the main account's USD Coin row. */
async function privateUsdc(page: Page) {
  await nav(page, "Home").click();
  const row = page.getByRole("region", { name: "Assets" }).getByRole("button", { name: /^USD Coin [\d,.]+ USDC$/ });
  await expect(row).toBeVisible();
  return amountIn((await row.innerText()).split("\n").find((l) => l.endsWith("USDC"))!);
}

async function openAccounts(page: Page) {
  await nav(page, "Accounts").click();
  await expect(page.getByRole("heading", { level: 1, name: "Accounts" })).toBeVisible();
  await expect(list(page)).toBeVisible();
}

async function createTrading(page: Page) {
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await page.getByRole("textbox", { name: "Account name" }).fill("Trading");
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await expect(card(page, "Trading")).toBeVisible();
}

test("the old sub-wallets are accounts", async ({ page }) => {
  await openAccounts(page);
  for (const name of OLD) await expect(card(page, name)).toBeVisible();
  await expect(card(page, "Aster perps")).toContainText("Used in Aster");
  await expect(list(page)).not.toContainText(/create a sub-wallet/i);
});

test("create an account", async ({ page }) => {
  await openAccounts(page);
  await createTrading(page);
  const trading = card(page, "Trading");
  await expect(trading.getByRole("button", { name: "Trading", exact: true })).toHaveAttribute("aria-expanded", "true");
  await expect(trading).toContainText("$0.00");
  await expect(trading.getByRole("form", { name: "Add funds to Trading" })).toBeVisible();
  await expect(trading.getByRole("status").filter({ hasText: "Created Trading" })).toBeVisible();
  await nav(page, "Profile").click();
  await expect(page.getByRole("button", { name: /Trading/ }).first()).toBeVisible();
});

test("add two tokens under one sheet, and they arrive", async ({ page }) => {
  const before = await privateUsdc(page);
  await openAccounts(page);
  await createTrading(page);
  const trading = card(page, "Trading");
  const form = trading.getByRole("form", { name: "Add funds to Trading" });
  await form.getByRole("combobox", { name: "Token 1" }).selectOption("USDC");
  await form.getByRole("textbox", { name: "Amount of USDC to add" }).fill("50");
  await form.getByRole("button", { name: "Add another token" }).click();
  await form.getByRole("combobox", { name: "Token 2" }).selectOption("BNB");
  await form.getByRole("textbox", { name: "Amount of BNB to add" }).fill("0.1");
  await expect(form.getByText(/^No relay fee · 50 USDC arrives/)).toBeVisible();
  await expect(form.getByText(/^No relay fee · 0\.1 BNB arrives/)).toBeVisible();
  await form.getByRole("button", { name: "Add funds", exact: true }).click();
  await confirmSheet(page, "Add 50 USDC and 0.1 BNB to Trading");

  const moving = trading.getByRole("region", { name: "Adding funds to Trading" });
  await expect(moving.getByRole("listitem")).toHaveCount(2);
  await expect(moving.getByText("Arrived", { exact: true })).toHaveCount(2, { timeout: 30_000 });
  await expect(moving.getByRole("status")).toContainText("Arrived in Trading: 50 USDC and 0.1 BNB");
  const holdings = trading.getByRole("table");
  await expect(holdings.getByRole("row", { name: /USDC.* 50 / })).toBeVisible();
  await expect(holdings.getByRole("row", { name: /BNB.* 0\.1\d* / })).toBeVisible();
  expect(await sheetsShown(page)).toEqual(["Add 50 USDC and 0.1 BNB to Trading"]);
  // Home reads the balances again after the arrival (a moment in demo mode).
  await expect.poll(() => privateUsdc(page)).toBeCloseTo(before - 50, 2);
});

test("cancelling the sheet sends nothing", async ({ page }) => {
  const before = await privateUsdc(page);
  await openAccounts(page);
  await createTrading(page);
  const form = card(page, "Trading").getByRole("form", { name: "Add funds to Trading" });
  await form.getByRole("combobox", { name: "Token 1" }).selectOption("USDC");
  await form.getByRole("textbox", { name: "Amount of USDC to add" }).fill("20");
  await form.getByRole("button", { name: "Add funds", exact: true }).click();
  await cancelSheet(page);
  await expect(form.getByText("Cancelled. Nothing was sent.")).toBeVisible();
  await expect(form.getByRole("textbox", { name: "Amount of USDC to add" })).toHaveValue("20");
  expect(await privateUsdc(page)).toBeCloseTo(before, 2);
});

test("move an account's USDC back to the private balance", async ({ page }) => {
  const before = await privateUsdc(page);
  await openAccounts(page);
  const aster = card(page, "Aster perps");
  await aster.getByRole("button", { name: "Aster perps", exact: true }).click();
  await aster.getByRole("button", { name: "Move to private balance" }).click();
  const form = aster.getByRole("form", { name: "Move to your private balance" });
  await form.getByRole("combobox", { name: "Token 1" }).selectOption("USDC");
  await form.getByRole("button", { name: "Max", exact: true }).click();
  await expect(form.getByRole("textbox", { name: "Amount of USDC to move" })).toHaveValue("310");
  await form.getByRole("button", { name: "Move to private balance" }).click();
  await confirmSheet(page, "Move 310 USDC from Aster perps to your private balance");
  await expect(aster.getByRole("status").filter({ hasText: "Back in your private balance: 310 USDC" })).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => privateUsdc(page)).toBeCloseTo(before + 310, 2);
});

test("the whole journey: create, add two tokens, use it in PancakeSwap, move it back", async ({ page }) => {
  test.setTimeout(120_000);
  await openAccounts(page);
  await createTrading(page);
  const trading = card(page, "Trading");
  const form = trading.getByRole("form", { name: "Add funds to Trading" });
  await form.getByRole("combobox", { name: "Token 1" }).selectOption("USDC");
  await form.getByRole("textbox", { name: "Amount of USDC to add" }).fill("50");
  await form.getByRole("button", { name: "Add another token" }).click();
  await form.getByRole("combobox", { name: "Token 2" }).selectOption("BNB");
  await form.getByRole("textbox", { name: "Amount of BNB to add" }).fill("0.1");
  await expect(form.getByText(/^No relay fee · 0\.1 BNB arrives/)).toBeVisible();
  await form.getByRole("button", { name: "Add funds", exact: true }).click();
  await confirmSheet(page, "Add 50 USDC and 0.1 BNB to Trading");
  await expect(trading.getByRole("status").filter({ hasText: "Arrived in Trading: 50 USDC and 0.1 BNB" })).toBeVisible({ timeout: 30_000 });

  // PancakeSwap: pick Trading in the account picker; its holdings are what arrived.
  await nav(page, "Apps").click();
  await openApp(page, "PancakeSwap");
  await page.getByRole("button", { name: /^Account for PancakeSwap: / }).click();
  await page.getByRole("listbox", { name: "Account for PancakeSwap" }).getByRole("option", { name: /^Trading/ }).click();
  await expect(page.getByRole("button", { name: /^Account for PancakeSwap: / })).toHaveAccessibleName("Account for PancakeSwap: Trading");
  const holdings = page.getByRole("region", { name: "PancakeSwap in SNAP!" }).getByRole("region", { name: "Holdings" });
  await expect(holdings.locator(".ppBalances")).toContainText(/USDC\s*50\b/);
  await expect(holdings.locator(".ppBalances")).toContainText("BNB");

  // Back on the Accounts page: move the USDC back to the private balance.
  const before = await privateUsdc(page);
  await openAccounts(page);
  await trading.getByRole("button", { name: "Trading", exact: true }).click();
  await trading.getByRole("button", { name: "Move to private balance" }).click();
  const back = trading.getByRole("form", { name: "Move to your private balance" });
  await back.getByRole("combobox", { name: "Token 1" }).selectOption("USDC");
  await back.getByRole("button", { name: "Max", exact: true }).click();
  await expect(back.getByRole("textbox", { name: "Amount of USDC to move" })).toHaveValue("50");
  await back.getByRole("button", { name: "Move to private balance" }).click();
  await confirmSheet(page, "Move 50 USDC from Trading to your private balance");
  await expect(trading.getByRole("status").filter({ hasText: "Back in your private balance: 50 USDC" })).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => privateUsdc(page)).toBeCloseTo(before + 50, 2);
  expect(await sheetsShown(page)).toEqual(["Add 50 USDC and 0.1 BNB to Trading", "Move 50 USDC from Trading to your private balance"]);
});

test("Home lists the accounts and opens one on the Accounts page", async ({ page }) => {
  const home = page.getByRole("region", { name: "Accounts" });
  await expect(home).toContainText(/\d+ accounts · \$[\d,]+\.\d{2}/);
  await home.getByRole("button", { name: "Open Aster perps" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Accounts" })).toBeVisible();
  await expect(card(page, "Aster perps").getByRole("button", { name: "Aster perps", exact: true })).toHaveAttribute("aria-expanded", "true");
});

test("rename an account", async ({ page }) => {
  await openAccounts(page);
  const flap = card(page, "Flap coins");
  await flap.getByRole("button", { name: "Flap coins", exact: true }).click();
  await flap.getByRole("button", { name: "Rename" }).click();
  await flap.getByRole("textbox", { name: "New name for Flap coins" }).fill("Memes");
  await flap.getByRole("button", { name: "Save" }).click();
  await expect(card(page, "Memes")).toBeVisible();
  await expect(card(page, "Flap coins")).toHaveCount(0);
});
