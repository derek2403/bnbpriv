// The gas account and how an app picks who acts in it (demo mode):
//  - a mainnet-only app only explains; the account picked for an in-app platform is remembered per app, the main
//    account (public) included (the rest of the picker: account-picker.spec.ts);
//  - the gas account is topped up from Home through one sheet; Home's row and Profile's card show the new credit within
//    2 s (one shared store, the station's signed balance), and Profile shows it in the history.
// Apps never top an account up themselves any more: a missing token offers "Add funds" (account-picker.spec.ts).
import type { Page } from "@playwright/test";

import { confirmSheet, expect, nav, openApp, openWallet, sheetsShown, test } from "../support/fixtures";

test.beforeEach(async ({ page }) => {
  await openWallet(page);
});

const bar = (page: Page, app: string) => page.getByRole("button", { name: new RegExp(`^Account for ${app}: `) });

test("A mainnet-only app explains instead of offering a testnet account; the account picked for an app is remembered", async ({ page }) => {
  // Four.meme works only on BNB Chain mainnet: its page says so, links out, and offers nothing to create or fund.
  await openApp(page, "Four.meme");
  const page4 = page.getByRole("region", { name: "Four.meme works only on mainnet" });
  await expect(page4.getByRole("heading", { name: "Four.meme works only on BNB Chain mainnet" })).toBeVisible();
  await expect(page4.getByRole("link", { name: /Look around four\.meme/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /Use privately|Create a sub-wallet|^Fund|Account for/ })).toHaveCount(0);

  // An app used with the main account stays that way: back to the gallery and in again, no question.
  await openApp(page, "Predict.fun");
  await expect(bar(page, "Predict.fun")).toHaveAccessibleName("Account for Predict.fun: Predict.fun bets");
  await bar(page, "Predict.fun").click();
  await page.getByRole("listbox", { name: "Account for Predict.fun" }).getByRole("option", { name: /^Main account \(public\)/ }).click();
  await expect(bar(page, "Predict.fun")).toHaveAccessibleName("Account for Predict.fun: Main account (public)");
  await expect(page.getByText("Predict.fun and anyone reading the chain see your main address")).toBeVisible();
  await nav(page, "Apps").click();
  await openApp(page, "Predict.fun");
  await expect(bar(page, "Predict.fun")).toHaveAccessibleName("Account for Predict.fun: Main account (public)");

  // And back to its account.
  await bar(page, "Predict.fun").click();
  await page.getByRole("listbox", { name: "Account for Predict.fun" }).getByRole("option", { name: /^Predict\.fun bets/ }).click();
  await expect(page.getByText("Predict.fun sees Predict.fun bets's address, not who you are.")).toBeVisible();
  // Nothing was signed.
  expect(await sheetsShown(page)).toEqual([]);
});

test("Gas account: top up 5 USDC from Home through one sheet; Profile shows it in the history", async ({ page }) => {
  const row = page.locator(".gasRow");
  // Both things that pay fees: the BNB at the main address, then the gas account's credit (the only "$" in the row).
  await expect(row).toContainText(/Gas · [\d.]+ BNB.*\$[\d.]+/);
  const before = Number((await row.innerText()).match(/\$([\d,.]+)/)![1]!.replace(/,/g, ""));
  await row.getByRole("button", { name: "Top up" }).click();

  const dialog = page.getByRole("dialog", { name: "Gas for network fees" });
  await dialog.getByRole("textbox", { name: "Amount of USDC for the gas account" }).fill("5");
  await dialog.getByRole("button", { name: "Top up", exact: true }).click();
  await confirmSheet(page, "Top up your gas account with 5 USDC");
  await expect(dialog.getByText("Added 5 USDC to your gas account")).toBeVisible();
  // The credit the station signed shows at once, in the dialog's sources and on Home's row (one store), never "$0.00".
  await expect(dialog.locator(".gasSources")).toContainText(`Gas account credit: $${(before + 5).toFixed(2)}`, { timeout: 2_000 });
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(row).toContainText(`$${(before + 5).toFixed(2)}`, { timeout: 2_000 });
  await expect(row).not.toContainText("$0.00");
  expect(await sheetsShown(page)).toEqual(["Top up your gas account with 5 USDC"]);

  // Profile's card reads the same store: the same credit at once.
  await nav(page, "Profile").click();
  const card = page.getByRole("region", { name: "Gas account" });
  await expect(card.locator(".gasBalance")).toHaveText(`$${(before + 5).toFixed(2)}`, { timeout: 2_000 });
  await card.getByText(/^History/).click();
  await expect(card.getByRole("listitem").first()).toContainText(/Top up.*\+\$5\.00/s);

  // "Cover network fees automatically": on by default, kept on this device.
  const auto = card.getByRole("switch", { name: /Cover network fees automatically/ });
  await expect(auto).toHaveAttribute("aria-checked", "true");
  await auto.click();
  await expect(auto).toHaveAttribute("aria-checked", "false");
  expect(await page.evaluate(() => localStorage.getItem("snap-auto-gas"))).toBe("off");
  // Off, the switch says the main account pays its own fees in BNB and the credit isn't used.
  await expect(auto).toContainText("Off: your main account pays its own fees in BNB");

  // Activity lists the top-up as one (a transfer to the gas station), not as a send to a stranger's address.
  await nav(page, "Activity").click();
  const top = page.locator(".actRow").filter({ hasText: "Gas account top-up" });
  await expect(top.first()).toBeVisible();
  await expect(top.first()).not.toContainText("0x");
});
