// The account picker in the in-app platforms (demo mode): each app acts from the account picked at its top (or the
// main account, in public), remembered per app. Apps never create or fund accounts themselves: a missing token says
// so and "Add funds" opens the Accounts page's form, prefilled. One shared balance read per account, updated at once
// after the app's own transaction.
import type { Page } from "@playwright/test";

import { confirmSheet, expect, nav, openApp, openWallet, sheet, sheetsShown, test } from "../support/fixtures";

test.beforeEach(async ({ page }) => {
  await openWallet(page);
});

/** The picker's bar button: "Account for <App>: <name>". */
const bar = (page: Page, app: string) => page.getByRole("button", { name: new RegExp(`^Account for ${app}: `) });
const menu = (page: Page, app: string) => page.getByRole("listbox", { name: `Account for ${app}` });
const host = (page: Page, app: string) => page.getByRole("region", { name: `${app} in SNAP!` });
const notice = (page: Page, text: string | RegExp) => page.getByRole("main").locator(".prNotice").filter({ hasText: text });

async function pick(page: Page, app: string, name: string | RegExp) {
  await bar(page, app).click();
  await menu(page, app).getByRole("option", { name: typeof name === "string" ? new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`) : name }).click();
}

test("PancakeSwap: pick an account, see all it holds, swap, and the holdings update at once; the choice is remembered", async ({ page }) => {
  await openApp(page, "PancakeSwap");
  // No choice yet: the account tagged for PancakeSwap before accounts existed.
  await expect(bar(page, "PancakeSwap")).toHaveAccessibleName("Account for PancakeSwap: PancakeSwap trades");
  const holdings = host(page, "PancakeSwap").getByRole("region", { name: "Holdings" });
  await expect(holdings.locator(".ppBalances")).toContainText(/USDC\s*150\b/);

  await pick(page, "PancakeSwap", "Aster perps");
  await expect(bar(page, "PancakeSwap")).toHaveAccessibleName("Account for PancakeSwap: Aster perps");
  await expect(holdings.locator(".ppBalances")).toContainText(/USDC\s*310\b/);
  await expect(holdings.locator(".ppBalances")).toContainText("BNB");

  const swap = host(page, "PancakeSwap").getByRole("region", { name: "Swap", exact: true });
  await swap.getByRole("button", { name: "Token to pay" }).click();
  const pay = page.getByRole("listbox", { name: "Token to pay" });
  await expect(pay.getByRole("option", { name: /^USDC\b/ })).toBeVisible();
  await expect(pay.getByRole("option", { name: /^BNB\b/ })).toBeVisible();
  await pay.getByRole("option", { name: /^USDC\b/ }).click();

  await swap.getByRole("textbox", { name: "Amount of USDC to pay" }).fill("10");
  await expect(swap.getByText("Route", { exact: true })).toBeVisible();
  await swap.getByRole("button", { name: /^(Allow USDC and swap|Swap)$/ }).click();
  await confirmSheet(page, "Swap 10 USDC for BNB");
  await expect(notice(page, /Swapped 10 USDC for [\d.]+ BNB$/)).toBeVisible();
  // From the receipt, well before the 20 s refresh.
  await expect(holdings.locator(".ppBalances")).toContainText(/USDC\s*300\b/, { timeout: 5_000 });
  expect(await sheetsShown(page)).toEqual(["Swap 10 USDC for BNB"]);

  await nav(page, "Apps").click();
  await openApp(page, "PancakeSwap");
  await expect(bar(page, "PancakeSwap")).toHaveAccessibleName("Account for PancakeSwap: Aster perps");
});

test("A token the account lacks: it says so, and Add funds opens the Accounts page prefilled", async ({ page }) => {
  await openApp(page, "PancakeSwap");
  await bar(page, "PancakeSwap").click();
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  // The Accounts page, with its create form.
  const name = page.getByRole("textbox", { name: "Account name" });
  await name.fill("Empty");
  await name.press("Enter");
  await page.getByRole("button", { name: "Back to PancakeSwap" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "PancakeSwap" })).toBeVisible();

  await pick(page, "PancakeSwap", "Empty");
  await expect(bar(page, "PancakeSwap")).toHaveAccessibleName("Account for PancakeSwap: Empty");
  const swap = host(page, "PancakeSwap").getByRole("region", { name: "Swap", exact: true });
  await swap.getByRole("textbox", { name: "Amount of USDC to pay" }).fill("5");
  await expect(swap.getByText("Empty holds 0 USDC. This needs 5.")).toBeVisible();
  await expect(swap.getByRole("button", { name: /^(Allow USDC and swap|Swap)$/ })).toBeDisabled();
  await swap.getByRole("button", { name: "Add funds" }).click();

  await expect(page.getByText("Add funds to Empty")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Amount of USDC to add" })).toHaveValue("5");
  expect(await sheetsShown(page)).toEqual([]);
});

test("Main account (public): the hint says it is public, and the sheet signs as the main account", async ({ page }) => {
  await openApp(page, "PancakeSwap");
  await pick(page, "PancakeSwap", "Main account (public)");
  await expect(bar(page, "PancakeSwap")).toHaveAccessibleName("Account for PancakeSwap: Main account (public)");
  await expect(page.getByText("PancakeSwap and anyone reading the chain see your main address and what you do here.")).toBeVisible();

  const swap = host(page, "PancakeSwap").getByRole("region", { name: "Swap", exact: true });
  await swap.getByRole("textbox", { name: "Amount of USDC to pay" }).fill("1");
  await expect(swap.getByText("Route", { exact: true })).toBeVisible();
  await swap.getByRole("button", { name: /^(Allow USDC and swap|Swap)$/ }).click();
  const s = sheet(page);
  await expect(s).toContainText("Main account (public)");
  await confirmSheet(page, "Swap 1 USDC for BNB");
  await expect(notice(page, /Swapped 1 USDC for [\d.]+ BNB/)).toBeVisible();

  // Remembered for PancakeSwap only.
  await nav(page, "Apps").click();
  await openApp(page, "PancakeSwap");
  await expect(bar(page, "PancakeSwap")).toHaveAccessibleName("Account for PancakeSwap: Main account (public)");
});

test("No choice screen, no Sub-wallets tab, no automatic top-ups, and no Low on BNB with the gas station on", async ({ page }) => {
  for (const app of ["PancakeSwap", "Aster", "Venus", "Predict Fun", "Flap"]) {
    await openApp(page, app);
    await expect(bar(page, app)).toBeVisible();
    await expect(host(page, app)).toBeVisible();
    await expect(page.getByText("How do you want to use")).toHaveCount(0);
    await expect(page.getByRole("tab", { name: "Sub-wallets" })).toHaveCount(0);
    await expect(page.getByText(/Low on BNB/)).toHaveCount(0);
  }
  // Flap: buying with more USDC than "Flap coins" holds asks for funds instead of topping up.
  const trade = host(page, "Flap").getByRole("region", { name: /^Trade / });
  await expect(trade.getByText(/Balance 40 USDC/)).toBeVisible();
  await trade.getByRole("textbox", { name: "Pay of USDC" }).fill("50");
  await expect(trade.getByText("Flap coins holds 40 USDC. This needs 50.")).toBeVisible();
  await expect(trade.getByRole("button", { name: "Add funds" })).toBeVisible();
  await expect(page.getByText(/Top up privately/)).toHaveCount(0);
  expect(await sheetsShown(page)).toEqual([]);
});
