// The main account's network fee through the gas station (demo mode; utils gas.ts planMainGasFrom). The main account
// never uses EIP-7702: before the sheet the core plans how its fee is paid, and puts that in the same sheet.
//  - a wallet with no BNB and an empty gas account adds funds to an account in ONE sheet: a gas top-up from the private
//    USDC balance goes first, the gas station advances the BNB for that top-up, then the deposit;
//  - when nothing can pay (no BNB, no gas credit, no private USDC), it says so before any sheet and sends nothing;
//  - with an empty gas account, an account card never claims "paid by your gas account".
// The demo wallet for each case is picked with localStorage 'snap-demo-scenario' before the page loads (utils mock.ts).
import type { Page } from "@playwright/test";

import { confirmSheet, expect, nav, openWallet, sheet, sheetsShown, test } from "../support/fixtures";

const list = (page: Page) => page.getByRole("list", { name: "Your accounts" });
const card = (page: Page, name: string) => list(page).getByRole("listitem").filter({ has: page.getByRole("heading", { level: 2, name, exact: true }) });

async function openWith(page: Page, scenario: "no-gas" | "nothing-pays") {
  await page.addInitScript((s) => localStorage.setItem("snap-demo-scenario", s), scenario);
  await openWallet(page);
  await nav(page, "Accounts").click();
  await expect(page.getByRole("heading", { level: 1, name: "Accounts" })).toBeVisible();
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await page.getByRole("textbox", { name: "Account name" }).fill("Trader 2");
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await expect(card(page, "Trader 2")).toBeVisible();
  return card(page, "Trader 2").getByRole("form", { name: "Add funds to Trader 2" });
}

test("a wallet with no BNB and an empty gas account adds funds in one sheet", async ({ page }) => {
  const form = await openWith(page, "no-gas");
  await form.getByRole("combobox", { name: "Token 1" }).selectOption("USDC");
  await form.getByRole("textbox", { name: "Amount of USDC to add" }).fill("10");
  await form.getByRole("button", { name: "Add funds", exact: true }).click();

  // The one sheet says how the fee is paid: a top-up from the private balance first, the BNB for it advanced.
  const s = sheet(page);
  await expect(s.getByRole("heading", { level: 2 })).toHaveText("Add 10 USDC to Trader 2");
  await expect(s).toContainText(/Top up your gas account with \d+ USDC from your private balance/);
  await expect(s).toContainText("The gas station advances the BNB for this top-up, repaid from it");
  await expect(s).toContainText("Paid from your gas account, topped up first from your private balance");
  await confirmSheet(page, "Add 10 USDC to Trader 2");

  const moving = card(page, "Trader 2").getByRole("region", { name: "Adding funds to Trader 2" });
  await expect(moving.getByText("Arrived", { exact: true })).toHaveCount(1, { timeout: 45_000 });
  expect(await sheetsShown(page)).toEqual(["Add 10 USDC to Trader 2"]);

  // The gas account shows the top-up; the advance was repaid from it (no debt notice).
  await nav(page, "Profile").click();
  const gas = page.getByRole("region", { name: "Gas account" });
  await gas.getByText(/^History/).click();
  await expect(gas.getByRole("listitem").filter({ hasText: "Top up" })).toHaveCount(1);
  await expect(gas).not.toContainText("your next top-up repays it first");
});

test("with no gas credit, an account that holds nothing never says the gas account pays its fees", async ({ page }) => {
  await openWith(page, "no-gas");
  const trader = card(page, "Trader 2");
  // The new account holds nothing and the gas account is empty: its fee line says no one can pay yet.
  const fees = trader.locator(".acctGas").first();
  await expect(fees).toBeVisible();
  await expect(fees).not.toContainText("paid by your gas account");
  await expect(fees).toContainText(/can.t pay network fees/);
  // Profile's gas card shows the empty credit as it is (not a stale or made-up amount).
  await nav(page, "Profile").click();
  await expect(page.getByRole("region", { name: "Gas account" }).locator(".gasBalance")).toHaveText("$0.00");
  expect(await sheetsShown(page)).toEqual([]);
});

test("nothing can pay the network fee: it says so before any sheet, and sends nothing", async ({ page }) => {
  const form = await openWith(page, "nothing-pays");
  await form.getByRole("combobox", { name: "Token 1" }).selectOption("NVDA");
  await form.getByRole("textbox", { name: "Amount of NVDA to add" }).fill("1");
  await form.getByRole("button", { name: "Add funds", exact: true }).click();
  await expect(form.getByRole("alert")).toContainText("Nothing can pay the network fee: add private USDC or BNB");
  await expect(sheet(page)).toHaveCount(0);
  expect(await sheetsShown(page)).toEqual([]);
  // The rows stay, for after the user adds USDC or BNB.
  await expect(form.getByRole("textbox", { name: "Amount of NVDA to add" })).toHaveValue("1");
});

// A move back is the account's one batch into the relay, then the main account's own withdrawal of each token later,
// in the background. Its sheet says what those withdrawals cost and, with no BNB and an empty gas account, adds the
// gas top-up they need; that top-up then runs on its own (no second sheet).
async function moveBackAster(page: Page, scenario: "no-gas" | "nothing-pays") {
  await page.addInitScript((s) => localStorage.setItem("snap-demo-scenario", s), scenario);
  await openWallet(page);
  await nav(page, "Accounts").click();
  const aster = card(page, "Aster perps");
  await aster.getByRole("button", { name: "Aster perps", exact: true }).click();
  await aster.getByRole("button", { name: "Move to private balance" }).click();
  const form = aster.getByRole("form", { name: "Move to your private balance" });
  await form.getByRole("combobox", { name: "Token 1" }).selectOption("USDC");
  await form.getByRole("button", { name: "Max", exact: true }).click();
  await form.getByRole("button", { name: "Move to private balance" }).click();
  return aster;
}

test("a move back from a wallet with no BNB: the sheet adds the withdrawal's gas top-up, which then runs on its own", async ({ page }) => {
  test.setTimeout(90_000);
  const aster = await moveBackAster(page, "no-gas");
  const s = sheet(page);
  await expect(s.getByRole("heading", { level: 2 })).toHaveText("Move 310 USDC from Aster perps to your private balance");
  // "Then, on its own": the main account's withdrawal, its fee, and the top-up first (with the advance for it).
  await expect(s).toContainText(/Your main account's one withdrawal: network fee about [\d.]+ BNB/);
  await expect(s).toContainText(/Top up your gas account with \d+ USDC from your private balance first/);
  await expect(s).toContainText("advances the BNB for that top-up");
  await confirmSheet(page, "Move 310 USDC from Aster perps to your private balance");
  // Max left only the fee: no dust. The withdrawal paid through the confirmed top-up, asking nothing more.
  await expect(aster.getByRole("status").filter({ hasText: "Back in your private balance: 309.98 USDC" })).toBeVisible({ timeout: 60_000 });
  expect(await sheetsShown(page)).toEqual(["Move 310 USDC from Aster perps to your private balance"]);

  // The gas card says what happened, in plain words, and always shows the BNB at the address.
  await nav(page, "Profile").click();
  const gas = page.getByRole("region", { name: "Gas account" });
  await expect(gas.locator(".gasSources")).toContainText(/BNB at your address: ([\d.]+ BNB|reading…)/);
  await gas.getByText(/^History/).click();
  await expect(gas.getByRole("listitem").filter({ hasText: "Advance for your first top-up" })).toHaveCount(1);
  await expect(gas.getByRole("listitem").filter({ hasText: "Top up" }).filter({ hasText: /\+\$\d+\.\d\d · \$[\d.]+ repaid the advance/ })).toHaveCount(1);
  // The advance brought the BNB for the withdrawal too: no drip after it.
  await expect(gas.getByRole("listitem").filter({ hasText: "Network fee for Main account" })).toHaveCount(0);
  await expect(gas).not.toContainText("your next top-up repays it first");
});

test("a withdrawal nothing can pay is held with the real reason, the funds safe, and Top up and retry (never just slow)", async ({ page }) => {
  test.setTimeout(90_000);
  const aster = await moveBackAster(page, "nothing-pays");
  const s = sheet(page);
  await expect(s).toContainText("Your main account can't pay the network fee of the one withdrawal yet");
  await expect(s).toContainText("the funds wait safely in the relay");
  await confirmSheet(page, "Move 310 USDC from Aster perps to your private balance");
  const moving = aster.getByRole("region", { name: "Moving to your private balance from Aster perps" });
  const held = moving.getByRole("alert", { name: "Withdrawal on hold" });
  await expect(held).toContainText("Nothing can pay the withdrawal's network fee: add private USDC or BNB", { timeout: 60_000 });
  await expect(held).toContainText("309.98 USDC is safe in the relay, locked to your wallet: nothing is lost.");
  await expect(moving).toContainText("Waiting for the network fee");
  await expect(moving).not.toContainText("Slower than usual");
  // The user asks again: still nothing can pay, said before any sheet; nothing is sent.
  await held.getByRole("button", { name: "Top up and retry" }).click();
  await expect(held).toContainText("Nothing can pay the network fee: add private USDC or BNB");
  expect(await sheetsShown(page)).toEqual(["Move 310 USDC from Aster perps to your private balance"]);
  await expect(held.getByRole("button", { name: "Gas account" })).toBeVisible();
});
