// The gas account, on-demand funding and how an app is used (demo mode):
//  - an app asks how to use it: privately (a sub-wallet) or with the main account (public); the choice is
//    remembered, and switchable from the bar at the top of the app; a mainnet-only app only explains;
//  - an in-app platform in main-account mode acts from the main address, and the sheet says so;
//  - the gas account is topped up from Home through one sheet, and Profile shows it with its history;
//  - an action needing more USDC than the sub-wallet holds tops it up privately through the relay, then runs.
import type { Page } from "@playwright/test";

import { confirmSheet, expect, nav, openApp, openWallet, sheet, sheetsShown, test } from "../support/fixtures";

test.beforeEach(async ({ page }) => {
  await openWallet(page);
});

const modeBar = (page: Page, app: string) => page.getByRole("group", { name: `How you use ${app}` });
const choice = (page: Page, app: string) => page.getByRole("region", { name: `How to use ${app}` });

test("A mainnet-only app explains instead of offering a testnet sub-wallet; the main-or-private choice is remembered", async ({ page }) => {
  // Four.meme works only on BNB Chain mainnet: its page says so, links out, and offers nothing to create or fund.
  await openApp(page, "Four.meme");
  const page4 = page.getByRole("region", { name: "Four.meme works only on mainnet" });
  await expect(page4.getByRole("heading", { name: "Four.meme works only on BNB Chain mainnet" })).toBeVisible();
  await expect(page4.getByRole("link", { name: /Look around four\.meme/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /Use privately|Create a sub-wallet|^Fund/ })).toHaveCount(0);
  await expect(choice(page, "Four.meme")).toHaveCount(0);

  // An app used with the main account stays that way: back to the gallery and in again, no question.
  await openApp(page, "Predict Fun");
  await modeBar(page, "Predict Fun").getByRole("button", { name: "Use main account" }).click();
  const ask = choice(page, "Predict Fun");
  const pub = ask.getByRole("button", { name: /^Use with my main account \(public\)/ });
  // The honest warning is on the option itself.
  await expect(pub).toContainText("anyone reading the chain see your main address");
  await pub.click();
  await expect(modeBar(page, "Predict Fun")).toContainText("Main account (public)");
  await nav(page, "Apps").click();
  await openApp(page, "Predict Fun");
  await expect(modeBar(page, "Predict Fun")).toContainText("Main account (public)");
  await expect(choice(page, "Predict Fun")).toHaveCount(0);

  // Switch back to private from the bar: its existing sub-wallet.
  await modeBar(page, "Predict Fun").getByRole("button", { name: "Use privately" }).click();
  await expect(modeBar(page, "Predict Fun")).toContainText(/Private.*Predict\.fun bets/);
  // Nothing was signed.
  expect(await sheetsShown(page)).toEqual([]);
});

test("In-app platform in main-account mode: acts from the main address, and the sheet says (public)", async ({ page }) => {
  await openApp(page, "PancakeSwap");
  // The demo has a sub-wallet for PancakeSwap: straight in, privately.
  await expect(modeBar(page, "PancakeSwap")).toContainText("Private");
  await modeBar(page, "PancakeSwap").getByRole("button", { name: "Use main account" }).click();
  const ask = choice(page, "PancakeSwap");
  await ask.getByRole("button", { name: /^Use with my main account \(public\)/ }).click();
  await expect(modeBar(page, "PancakeSwap")).toContainText("Main account (public)");

  const panel = page.getByRole("tabpanel", { name: "Swap" });
  await expect(panel.getByRole("region", { name: "Main account (public)" })).toBeVisible();
  const swap = panel.getByRole("region", { name: "Swap", exact: true });
  await swap.getByRole("textbox", { name: "Amount of USDC to pay" }).fill("1");
  await expect(swap.getByText("Route", { exact: true })).toBeVisible();
  await swap.getByRole("button", { name: /^(Allow USDC and swap|Swap)$/ }).click();
  const s = sheet(page);
  await expect(s).toContainText("Main account (public)");
  await expect(s).toContainText("anyone reading the chain can tie it to you");
  await confirmSheet(page, "Swap 1 USDC for BNB");
  await expect(page.getByRole("main").locator(".prNotice").filter({ hasText: /Swapped 1 USDC for [\d.]+ BNB/ })).toBeVisible();

  // And back: private again, through the existing sub-wallet.
  await modeBar(page, "PancakeSwap").getByRole("button", { name: "Use privately" }).click();
  await expect(modeBar(page, "PancakeSwap")).toContainText("Private");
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
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(row).toContainText(`$${(before + 5).toFixed(2)}`);
  expect(await sheetsShown(page)).toEqual(["Top up your gas account with 5 USDC"]);

  await nav(page, "Profile").click();
  const card = page.getByRole("region", { name: "Gas account" });
  await expect(card.locator(".gasBalance")).toHaveText(`$${(before + 5).toFixed(2)}`);
  await card.getByText(/^History/).click();
  await expect(card.getByRole("listitem").first()).toContainText(/Top up.*\+\$5\.00/s);

  // "Cover network fees automatically": on by default, kept on this device.
  const auto = card.getByRole("switch", { name: /Cover network fees automatically/ });
  await expect(auto).toHaveAttribute("aria-checked", "true");
  await auto.click();
  await expect(auto).toHaveAttribute("aria-checked", "false");
  expect(await page.evaluate(() => localStorage.getItem("snap-auto-gas"))).toBe("off");
});

test("On-demand funding: buying with more USDC than the sub-wallet holds tops it up privately, then buys", async ({ page }) => {
  await openApp(page, "Flap");
  const panel = page.getByRole("tabpanel", { name: "Trade" });
  const trade = panel.getByRole("region", { name: /^Trade / });
  await expect(trade.getByText(/Balance 40 USDC/)).toBeVisible();
  // The demo sub-wallet "Flap coins" holds 40 USDC: 50 needs a top-up.
  await trade.getByRole("textbox", { name: "Pay of USDC" }).fill("50");
  await expect(trade.getByText("SNAP! can top it up privately through the relay, then buy.")).toBeVisible();
  await trade.getByRole("button", { name: "Top up privately and buy" }).click();

  await confirmSheet(page, /^Top up Flap coins privately with [\d.]+ USDC$/);
  const card = trade.getByRole("region", { name: "Private top-up" });
  await expect(card).toContainText(/Topping up Flap coins privately: [\d.]+ USDC, then buy \w+ with 50 USDC/);
  await expect(card).toContainText("Keep this page open");
  // Once the money is in (the demo relay's batch and random wait, shortened: about 15 s), the buy asks for its own sheet.
  await expect(sheet(page)).toHaveCount(1, { timeout: 40_000 });
  await confirmSheet(page, /^Buy \w+ on Flap$/);
  await expect(trade.locator(".prNotice").filter({ hasText: /Bought [\d,.]+ \w+ for [\d.]+ BNB$/ })).toBeVisible();
  await expect(card).toHaveCount(0);
  const shown = await sheetsShown(page);
  expect(shown).toHaveLength(2);
  expect(shown[0]).toMatch(/^Top up Flap coins privately/);
});
