// Sponsored accounts (demo mode): an account never needs BNB. Each of its actions is one transaction that SNAP!'s
// sponsor sends; the account pays the fee back in its own USDC (demo: 0.02 USDC), else it pays with its own BNB
// (0.0001), else the gas account pays ($0.02). The confirmation sheet's fee row says which, and an account with no way to pay gets "Add USDC" and
// "Top up gas account" (or, with Cover network fees automatically off, a button that turns it on) instead of a sheet. Demo accounts get no BNB with their first payout.
import type { Page } from "@playwright/test";

import { amountIn, confirmSheet, expect, nav, openApp, openWallet, sheet, sheetsShown, test } from "../support/fixtures";

test.beforeEach(async ({ page }) => {
  await openWallet(page);
});

const accounts = (page: Page) => page.getByRole("list", { name: "Your accounts" });
const card = (page: Page, name: string) => accounts(page).getByRole("listitem").filter({ has: page.getByRole("heading", { level: 2, name, exact: true }) });
const bar = (page: Page) => page.getByRole("button", { name: /^Account for PancakeSwap: / });
const host = (page: Page) => page.getByRole("region", { name: "PancakeSwap in SNAP!" });
const swapCard = (page: Page) => host(page).getByRole("region", { name: "Swap", exact: true });
const holdings = (page: Page) => host(page).getByRole("region", { name: "Holdings" });
const notice = (page: Page, text: string | RegExp) => page.getByRole("main").locator(".prNotice").filter({ hasText: text });

/** Creates account `name` on the Accounts page and adds `items` to it (one sheet); waits until everything arrived. */
async function createFunded(page: Page, name: string, items: [asset: string, amount: string][]) {
  await nav(page, "Accounts").click();
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await page.getByRole("textbox", { name: "Account name" }).fill(name);
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  const c = card(page, name);
  const form = c.getByRole("form", { name: `Add funds to ${name}` });
  for (const [i, [asset, amount]] of items.entries()) {
    if (i > 0) await form.getByRole("button", { name: "Add another token" }).click();
    await form.getByRole("combobox", { name: `Token ${i + 1}` }).selectOption(asset);
    await form.getByRole("textbox", { name: `Amount of ${asset} to add` }).fill(amount);
  }
  await form.getByRole("button", { name: "Add funds", exact: true }).click();
  await confirmSheet(page);
  await expect(c.getByRole("status").filter({ hasText: `Arrived in ${name}` })).toBeVisible({ timeout: 30_000 });
  return c;
}

async function pickInPancake(page: Page, name: string) {
  await openApp(page, "PancakeSwap");
  await bar(page).click();
  await page.getByRole("listbox", { name: "Account for PancakeSwap" }).getByRole("option", { name: new RegExp(`^${name}`) }).click();
  await expect(bar(page)).toHaveAccessibleName(`Account for PancakeSwap: ${name}`);
}

/** Picks the swap's pay and receive tokens. */
async function pair(page: Page, from: string, to: string) {
  const swap = swapCard(page);
  await swap.getByRole("button", { name: "Token to pay" }).click();
  await page.getByRole("listbox", { name: "Token to pay" }).getByRole("option", { name: new RegExp(`^${from}\\b`) }).click();
  await swap.getByRole("button", { name: "Token to receive" }).click();
  await page.getByRole("listbox", { name: "Token to receive" }).getByRole("option", { name: new RegExp(`^${to}\\b`) }).click();
}

/** What the Holdings card shows of `symbol` (SNAP!'s tokens come from the account's one shared read). */
async function held(page: Page, symbol: string) {
  const row = holdings(page).locator(".ppBalances li").filter({ has: page.getByText(symbol, { exact: true }) }).first();
  return amountIn(await row.locator("b").innerText());
}

test("an account holding only USDC: no BNB row, fees paid in USDC, and a swap's sheet says so", async ({ page }) => {
  // 21 sent, 20 arrives (the relay's 1 USDC fee).
  const c = await createFunded(page, "Trading", [["USDC", "21"]]);
  // No BNB arrived with the payout, and nothing asks for any.
  await expect(c.getByRole("table").getByRole("row", { name: /^BNB/ })).toHaveCount(0);
  await expect(c.getByText("Network fees: paid in USDC by Trading. SNAP! sends its transactions.")).toBeVisible();
  await expect(page.getByText(/Low on BNB|keeps 0\.002 BNB|a little BNB for gas|4 to 8 minutes/)).toHaveCount(0);

  await pickInPancake(page, "Trading");
  await expect(holdings(page).locator(".ppBalances")).toContainText(/USDC\s*20\b/);
  await pair(page, "USDC", "BNB");
  const swap = swapCard(page);
  await swap.getByRole("textbox", { name: "Amount of USDC to pay" }).fill("2");
  await expect(swap.getByText("Route", { exact: true })).toBeVisible();
  await swap.getByRole("button", { name: /^(Allow USDC and swap|Swap)$/ }).click();

  // One sheet: the fee row names Trading's USDC, and the approval and the swap are one transaction.
  const s = sheet(page);
  const fee = s.locator("dt", { hasText: "Network fee" }).locator("xpath=following-sibling::dd");
  await expect(fee).toContainText(/About 0\.02 USDC from Trading/);
  await expect(fee).toContainText(/SNAP! sends this and pays the BNB/);
  await expect(s.locator("dt", { hasText: "Signatures" }).locator("xpath=following-sibling::dd")).toHaveText(/^One transaction: /);
  await confirmSheet(page);
  await expect(notice(page, /Swapped 2 USDC for [\d.]+ BNB/)).toBeVisible();
  // Every step chip checked, none spinning, once it has swapped.
  await expect(page.locator(".prSteps .prSpin")).toHaveCount(0);

  // 20 − 2 − the 0.02 fee, once the account has been read again.
  await expect.poll(() => held(page, "USDC"), { timeout: 15_000 }).toBeCloseTo(17.98, 2);
  await expect(page.getByText(/Low on BNB|Only USDC goes back/)).toHaveCount(0);
  expect(await sheetsShown(page)).toHaveLength(2);
});

test("the swap card's balances match the holdings after a swap", async ({ page }) => {
  await createFunded(page, "Swapper", [["USDC", "30"]]);
  await pickInPancake(page, "Swapper");
  await pair(page, "USDC", "BNB");
  const swap = swapCard(page);
  await swap.getByRole("textbox", { name: "Amount of USDC to pay" }).fill("5");
  await expect(swap.getByText("Route", { exact: true })).toBeVisible();
  await swap.getByRole("button", { name: /^(Allow USDC and swap|Swap)$/ }).click();
  await confirmSheet(page);
  await expect(notice(page, /Swapped 5 USDC for [\d.]+ BNB/)).toBeVisible();
  await expect(page.locator(".prSteps .prSpin")).toHaveCount(0);

  // "You pay · Balance" (USDC) and "You receive · Balance" (BNB) are what Holdings shows.
  const pay = swap.locator(".prLabel").filter({ hasText: "You pay" }).locator("em");
  const receive = swap.locator(".prLabel").filter({ hasText: "You receive" }).locator("em");
  await expect.poll(async () => amountIn(await pay.innerText()) - (await held(page, "USDC")), { timeout: 15_000 }).toBeCloseTo(0, 2);
  await expect.poll(async () => amountIn(await receive.innerText()) - (await held(page, "BNB")), { timeout: 15_000 }).toBeCloseTo(0, 3);
});

test("an account with only NVDA: the gas account pays, and the sheet says the server learns it is yours", async ({ page }) => {
  // Top the gas account up first (Home's gas row).
  const row = page.locator(".gasRow");
  await row.getByRole("button", { name: "Top up" }).click();
  const dialog = page.getByRole("dialog", { name: "Gas for network fees" });
  await dialog.getByRole("textbox", { name: "Amount of USDC for the gas account" }).fill("5");
  await dialog.getByRole("button", { name: "Review top-up", exact: true }).click();
  await confirmSheet(page, "Top up your gas account with 5 USDC");
  await dialog.getByRole("button", { name: "Close" }).click();

  const c = await createFunded(page, "Stocks", [["NVDA", "1"]]);
  await expect(c.getByText("Network fees: paid by your gas account")).toBeVisible();

  await pickInPancake(page, "Stocks");
  await pair(page, "NVDA", "USDC");
  const swap = swapCard(page);
  await swap.getByRole("textbox", { name: "Amount of NVDA to pay" }).fill("0.5");
  await expect(swap.getByText("Route", { exact: true })).toBeVisible();
  await swap.getByRole("button", { name: /^(Allow NVDA and swap|Swap)$/ }).click();
  const fee = sheet(page).locator("dt", { hasText: "Network fee" }).locator("xpath=following-sibling::dd");
  await expect(fee).toContainText(/from your gas account/);
  await expect(fee).toContainText(/learns that .* is yours/);
  await confirmSheet(page);
  await expect(notice(page, /Swapped 0\.5 NVDA for [\d.]+ USDC/)).toBeVisible();
});

test("an account holding BNB pays its own fee before the gas account would (the gas account links it to you)", async ({ page }) => {
  // "Cover network fees automatically" is on (the default), yet the account's own BNB pays: nothing tells the server.
  const c = await createFunded(page, "Own gas", [["NVDA", "1"], ["BNB", "0.01"]]);
  await expect(c.getByText("Network fees: paid in BNB by Own gas, which sends its own transactions")).toBeVisible();
  await expect(page.getByText(/sub-wallet/i)).toHaveCount(0);

  await pickInPancake(page, "Own gas");
  await pair(page, "NVDA", "USDC");
  const swap = swapCard(page);
  await swap.getByRole("textbox", { name: "Amount of NVDA to pay" }).fill("0.5");
  await expect(swap.getByText("Route", { exact: true })).toBeVisible();
  await swap.getByRole("button", { name: /^(Allow NVDA and swap|Swap)$/ }).click();
  const s = sheet(page);
  const fee = s.locator("dt", { hasText: "Network fee" }).locator("xpath=following-sibling::dd");
  await expect(fee).toContainText(/from Own gas's BNB/);
  await expect(fee).not.toContainText(/gas account/);
  await expect(s.getByText(/sub-wallet/i)).toHaveCount(0);
  await confirmSheet(page);
  await expect(notice(page, /Swapped 0\.5 NVDA for [\d.]+ USDC/)).toBeVisible();
});

test("no one can pay: the action says so with Add USDC, and no sheet opens", async ({ page }) => {
  // "Cover network fees automatically" off: the gas account doesn't pay for accounts.
  await page.evaluate(() => localStorage.setItem("snap-auto-gas", "off"));
  await createFunded(page, "Broke", [["NVDA", "1"]]);
  await pickInPancake(page, "Broke");
  await pair(page, "NVDA", "USDC");
  const swap = swapCard(page);
  await swap.getByRole("textbox", { name: "Amount of NVDA to pay" }).fill("0.5");
  await expect(swap.getByText("Route", { exact: true })).toBeVisible();
  const before = (await sheetsShown(page)).length;
  await swap.getByRole("button", { name: /^(Allow NVDA and swap|Swap)$/ }).click();
  // The core's words say what can help: with the switch off, not the gas account.
  const error = swap.getByRole("alert").filter({ hasText: /can't pay the network fee: add USDC or BNB to Broke, or turn on "Cover network fees automatically"/ });
  await expect(error).toBeVisible();
  // With the switch off, topping up the gas account wouldn't help: the button turns the switch on instead.
  await expect(error.getByRole("button", { name: "Turn on Cover network fees automatically" })).toBeVisible();
  await expect(error.getByRole("button", { name: "Top up gas account" })).toHaveCount(0);
  expect((await sheetsShown(page)).length).toBe(before);
  // Add USDC opens this account's add-funds form with a USDC row.
  await error.getByRole("button", { name: "Add USDC" }).click();
  await expect(page.getByRole("form", { name: "Add funds to Broke" })).toBeVisible();
  await expect(page.getByRole("form", { name: "Add funds to Broke" }).getByRole("combobox", { name: "Token 1" })).toHaveValue("USDC");
});
