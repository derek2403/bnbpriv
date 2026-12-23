// Accounts: the user's named accounts (the old per-app sub-wallets among them), creating one, adding several tokens
// to it under one confirmation sheet, cancelling, and moving funds back to the private balance (one sheet and one
// transaction for every token; its network fee, 0.02 USDC in demo mode, is paid in the account's USDC, so a Max of
// USDC leaves exactly that fee behind and no dust; live re-quotes the real batch and leaves that fee + 2%). Demo mode:
// a relay transfer arrives about 11 s after it is confirmed.
import { type Page } from "@playwright/test";

import { amountIn, cancelSheet, confirmSheet, expect, nav, openApp, openWallet, sheet, sheetsShown, test } from "../support/fixtures";

const OLD = ["Aster perps", "Venus lending", "PancakeSwap trades", "Predict.fun bets", "Flap coins"];

test.beforeEach(async ({ page }) => {
  await openWallet(page);
});

const list = (page: Page) => page.getByRole("list", { name: "Your accounts" });
const card = (page: Page, name: string) => list(page).getByRole("listitem").filter({ has: page.getByRole("heading", { level: 2, name, exact: true }) });

/** Home's private USDC: the main account's USD Coin row marked Private (its public USDC has a row of its own). */
async function privateUsdc(page: Page) {
  await nav(page, "Home").click();
  const row = page.getByRole("region", { name: "Assets" }).getByRole("button", { name: /^USD Coin [\d,.]+ USDC Private$/ });
  await expect(row).toBeVisible();
  return amountIn((await row.innerText()).split("\n").find((l) => /\bUSDC\b/.test(l) && /\d/.test(l))!);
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
  // The demo relay takes the deployed fee (about $1 a token), as live.
  await expect(form.getByText(/^Relay fee 1 USDC · 49 USDC arrives/)).toBeVisible();
  await expect(form.getByText(/^Relay fee 0\.0023 BNB · 0\.0977 BNB arrives/)).toBeVisible();
  await form.getByRole("button", { name: "Add funds", exact: true }).click();
  await confirmSheet(page, "Add 50 USDC and 0.1 BNB to Trading");

  const moving = trading.getByRole("region", { name: "Adding funds to Trading" });
  await expect(moving.getByRole("listitem")).toHaveCount(2);
  await expect(moving.getByText("Arrived", { exact: true })).toHaveCount(2, { timeout: 30_000 });
  await expect(moving.getByRole("status")).toContainText("Arrived in Trading: 49 USDC and 0.0977 BNB");
  const holdings = trading.getByRole("table");
  await expect(holdings.getByRole("row", { name: /USDC.* 49 / })).toBeVisible();
  await expect(holdings.getByRole("row", { name: /BNB.* 0\.0977\d* / })).toBeVisible();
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
  // The network fee, from the account's own USDC (Max leaves it behind).
  await expect(form.getByText(/^Network fee: about 0\.02 USDC from Aster perps/)).toBeVisible();
  await form.getByRole("button", { name: "Move to private balance" }).click();
  // The sheet says what really moves: Max leaves the fee behind in USDC.
  await expect(sheet(page)).toContainText("309.98 USDC · no relay fee (the network fee stays behind in USDC)");
  await confirmSheet(page, "Move 309.98 USDC from Aster perps to your private balance");
  await expect(aster.getByRole("status").filter({ hasText: "Back in your private balance: 309.98 USDC" })).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => privateUsdc(page)).toBeCloseTo(before + 309.98, 2);
});

test("an account's settings open its move-back form on the Accounts page, and show how it pays fees, not a Gas row", async ({ page }) => {
  await nav(page, "Profile").click();
  await page.getByRole("button", { name: "Settings for Aster perps" }).click();
  const dialog = page.getByRole("dialog", { name: "Account settings" });
  await expect(dialog.getByText(/^Network fees:/)).toBeVisible();
  await expect(dialog.getByText("Gas", { exact: true })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Move to private balance" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Accounts" })).toBeVisible();
  await expect(card(page, "Aster perps").getByRole("form", { name: "Move to your private balance" })).toBeVisible();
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
  await expect(form.getByText(/^Relay fee 0\.0023 BNB · 0\.0977 BNB arrives/)).toBeVisible();
  await form.getByRole("button", { name: "Add funds", exact: true }).click();
  await confirmSheet(page, "Add 50 USDC and 0.1 BNB to Trading");
  await expect(trading.getByRole("status").filter({ hasText: "Arrived in Trading: 49 USDC and 0.0977 BNB" })).toBeVisible({ timeout: 30_000 });

  // PancakeSwap: pick Trading in the account picker; its holdings are what arrived.
  await nav(page, "Apps").click();
  await openApp(page, "PancakeSwap");
  await page.getByRole("button", { name: /^Account for PancakeSwap: / }).click();
  await page.getByRole("listbox", { name: "Account for PancakeSwap" }).getByRole("option", { name: /^Trading/ }).click();
  await expect(page.getByRole("button", { name: /^Account for PancakeSwap: / })).toHaveAccessibleName("Account for PancakeSwap: Trading");
  const holdings = page.getByRole("region", { name: "PancakeSwap in SNAP!" }).getByRole("region", { name: "Holdings" });
  await expect(holdings.locator(".ppBalances")).toContainText(/USDC\s*49\b/);
  await expect(holdings.locator(".ppBalances")).toContainText("BNB");

  // Back on the Accounts page: move the USDC back to the private balance.
  const before = await privateUsdc(page);
  await openAccounts(page);
  await trading.getByRole("button", { name: "Trading", exact: true }).click();
  await trading.getByRole("button", { name: "Move to private balance" }).click();
  const back = trading.getByRole("form", { name: "Move to your private balance" });
  await back.getByRole("combobox", { name: "Token 1" }).selectOption("USDC");
  await back.getByRole("button", { name: "Max", exact: true }).click();
  await expect(back.getByRole("textbox", { name: "Amount of USDC to move" })).toHaveValue("49");
  await back.getByRole("button", { name: "Move to private balance" }).click();
  await confirmSheet(page, "Move 49 USDC from Trading to your private balance");
  await expect(trading.getByRole("status").filter({ hasText: "Back in your private balance: 48.98 USDC" })).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => privateUsdc(page)).toBeCloseTo(before + 48.98, 2);
  expect(await sheetsShown(page)).toEqual(["Add 50 USDC and 0.1 BNB to Trading", "Move 49 USDC from Trading to your private balance"]);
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

/** Home's private amount of the asset named `name` (e.g. "NVIDIA"), from its row in Assets. */
async function privateOf(page: Page, name: string, symbol: string) {
  await nav(page, "Home").click();
  const row = page.getByRole("region", { name: "Assets" }).getByRole("button", { name: new RegExp(`^${name}\\b.* [\\d,.]+ ${symbol} Private$`) });
  if (!(await row.count())) return 0;
  return amountIn((await row.first().innerText()).split("\n").find((l) => l.includes(` ${symbol}`) && /\d/.test(l))!);
}

test("moving two tokens back is one sheet and one transaction, and the private balance shows both", async ({ page }) => {
  test.setTimeout(120_000);
  await openAccounts(page);
  await createTrading(page);
  const trading = card(page, "Trading");
  const form = trading.getByRole("form", { name: "Add funds to Trading" });
  await form.getByRole("combobox", { name: "Token 1" }).selectOption("USDC");
  await form.getByRole("textbox", { name: "Amount of USDC to add" }).fill("20");
  await form.getByRole("button", { name: "Add another token" }).click();
  await form.getByRole("combobox", { name: "Token 2" }).selectOption("NVDA");
  await form.getByRole("textbox", { name: "Amount of NVDA to add" }).fill("1");
  await form.getByRole("button", { name: "Add funds", exact: true }).click();
  await confirmSheet(page, "Add 20 USDC and 1 NVDA to Trading");
  await expect(trading.getByRole("status").filter({ hasText: "Arrived in Trading: 19 USDC and 0.9926 NVDA" })).toBeVisible({ timeout: 30_000 });

  const usdcBefore = await privateUsdc(page);
  const nvdaBefore = await privateOf(page, "NVIDIA", "NVDA");
  await openAccounts(page);
  await trading.getByRole("button", { name: "Trading", exact: true }).click();
  await trading.getByRole("button", { name: "Move to private balance" }).click();
  const back = trading.getByRole("form", { name: "Move to your private balance" });
  await back.getByRole("combobox", { name: "Token 1" }).selectOption("USDC");
  await back.getByRole("button", { name: "Max", exact: true }).click();
  await back.getByRole("button", { name: "Add another token" }).click();
  await back.getByRole("combobox", { name: "Token 2" }).selectOption("NVDA");
  // 1 NVDA sent, 0.9926 arrived (the relay's 0.0074 NVDA fee).
  await back.getByRole("textbox", { name: "Amount of NVDA to move" }).fill("0.9926");
  await back.getByRole("button", { name: "Move to private balance" }).click();

  // ONE sheet: one transaction for both tokens, with its fee row.
  const s = sheet(page);
  await expect(s.locator("dt", { hasText: "Signatures" }).locator("xpath=following-sibling::dd")).toHaveText(/^One transaction: /);
  await expect(s.locator("dt", { hasText: "Network fee" }).locator("xpath=following-sibling::dd")).toContainText(/USDC from Trading/);
  await confirmSheet(page, "Move 19 USDC and 0.9926 NVDA from Trading to your private balance");
  const moving = trading.getByRole("region", { name: "Moving to your private balance from Trading" });
  await expect(moving.getByText("Arrived", { exact: true })).toHaveCount(2, { timeout: 30_000 });
  await expect(moving.getByRole("status")).toContainText("Back in your private balance:");
  expect((await sheetsShown(page)).filter((t) => t.startsWith("Move"))).toEqual(["Move 19 USDC and 0.9926 NVDA from Trading to your private balance"]);
  // Home shows both, without a reload.
  await expect.poll(() => privateOf(page, "NVIDIA", "NVDA"), { timeout: 15_000 }).toBeCloseTo(nvdaBefore + 0.9926, 4);
  await expect.poll(() => privateUsdc(page), { timeout: 15_000 }).toBeCloseTo(usdcBefore + 18.98, 2);
});

test("the add-funds sheet opens at once", async ({ page }) => {
  await openAccounts(page);
  await createTrading(page);
  const form = card(page, "Trading").getByRole("form", { name: "Add funds to Trading" });
  await form.getByRole("combobox", { name: "Token 1" }).selectOption("USDC");
  await form.getByRole("textbox", { name: "Amount of USDC to add" }).fill("10");
  await form.getByRole("button", { name: "Add another token" }).click();
  await form.getByRole("combobox", { name: "Token 2" }).selectOption("NVDA");
  await form.getByRole("textbox", { name: "Amount of NVDA to add" }).fill("1");
  await expect(form.getByText(/^Relay fee 0\.0074 NVDA · 0\.9926 NVDA arrives/)).toBeVisible();
  const t0 = Date.now();
  await form.getByRole("button", { name: "Add funds", exact: true }).click();
  await expect(sheet(page)).toBeVisible({ timeout: 1_500 });
  expect(Date.now() - t0).toBeLessThan(1_500);
  await expect(sheet(page)).toContainText("USDC");
  await expect(sheet(page)).toContainText("NVDA");
  await cancelSheet(page);
});

test("no talk of BNB for gas, and the relay's time in demo mode", async ({ page }) => {
  await openAccounts(page);
  const aster = card(page, "Aster perps");
  await aster.getByRole("button", { name: "Aster perps", exact: true }).click();
  await expect(aster.getByText(/^Network fees: /)).toBeVisible();
  await aster.getByRole("button", { name: "Move to private balance" }).click();
  await expect(aster.getByText(/usually about 10 seconds/)).toBeVisible();
  await aster.getByRole("button", { name: "Cancel" }).click();
  await aster.getByRole("button", { name: "Add funds" }).click();
  await expect(aster.getByText(/usually about 10 seconds/)).toBeVisible();
  await expect(page.getByRole("main")).not.toContainText(/Low on BNB|keeps 0\.002 BNB|a little BNB for gas|4 to 8 minutes/);
});

test("the Accounts page shows Create account at once, and the accounts before their balances are read", async ({ page }) => {
  await nav(page, "Accounts").click();
  await expect(page.getByRole("button", { name: "Create account", exact: true })).toBeVisible({ timeout: 1_000 });
  await expect(card(page, "Aster perps")).toBeVisible();
});

test("Create account answers at once, and the new account stays listed when the list is read again", async ({ page }) => {
  await openAccounts(page);
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await page.getByRole("textbox", { name: "Account name" }).fill("Quick one");
  const started = Date.now();
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await expect(card(page, "Quick one")).toBeVisible({ timeout: 3_000 });
  expect(Date.now() - started).toBeLessThan(3_000);
  await expect(page.getByRole("button", { name: "Creating…" })).toHaveCount(0);
  // Nothing is being recovered in demo mode: no "Still finding" note, and the old accounts are all there.
  await expect(page.getByText(/Still finding your accounts/)).toHaveCount(0);
  for (const name of OLD) await expect(card(page, name)).toBeVisible();
  // Leaving and coming back (Home reads the list again meanwhile): still listed.
  await nav(page, "Home").click();
  await openAccounts(page);
  await expect(card(page, "Quick one")).toBeVisible();
});

test("Max moves BNB dust too: it is listed, never 'holds nothing to move', and what moves is the core's amount", async ({ page }) => {
  test.setTimeout(90_000);
  await openAccounts(page);
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await page.getByRole("textbox", { name: "Account name" }).fill("Dust");
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  const dust = card(page, "Dust");
  const fund = dust.getByRole("form", { name: "Add funds to Dust" });
  await fund.getByRole("combobox", { name: "Token 1" }).selectOption("BNB");
  // 0.0026 sent, 0.0003 arrives (the relay's 0.0023 BNB fee).
  await fund.getByRole("textbox", { name: "Amount of BNB to add" }).fill("0.0026");
  await fund.getByRole("button", { name: "Add funds", exact: true }).click();
  await confirmSheet(page, "Add 0.0026 BNB to Dust");
  await expect(dust.getByRole("status").filter({ hasText: "Arrived in Dust: 0.0003 BNB" })).toBeVisible({ timeout: 30_000 });

  // The account pays its own fee in BNB and holds about what that costs: before, Max kept 0.002 BNB back and the
  // form said it held nothing to move.
  await dust.getByRole("button", { name: "Move to private balance" }).click();
  const back = dust.getByRole("form", { name: "Move to your private balance" });
  await expect(back).not.toContainText("holds nothing to move");
  await expect(back.getByRole("combobox", { name: "Token 1" })).toHaveValue("BNB");
  await back.getByRole("button", { name: "Max", exact: true }).click();
  await expect(back.getByRole("textbox", { name: "Amount of BNB to move" })).toHaveValue("0.0003");
  // The core says what Max really moves (the rest pays the network fee), or why it can't (its words, not ours).
  await expect(back).toContainText(/Moves 0\.000\d+ BNB: the rest stays for the network fee|about what moving it costs/);
  const moves = back.getByText(/^Moves 0\.000\d+ BNB/);
  if (await moves.count()) {
    // The sheet names what really moves (accounts-7): the core's Max amount, not the 0.0003 in the field.
    const amount = /^Moves (0\.000\d+) BNB/.exec((await moves.textContent()) ?? "")![1]!;
    await back.getByRole("button", { name: "Move to private balance" }).click();
    await confirmSheet(page, `Move ${amount} BNB from Dust to your private balance`);
    await expect(dust.getByRole("status").filter({ hasText: /Back in your private balance: 0\.000[1-9]\d* BNB/ })).toBeVisible({ timeout: 30_000 });
  }
});
