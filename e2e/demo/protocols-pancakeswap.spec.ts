// PancakeSwap inside SNAP! (demo mode), beyond the plain swap in protocols.spec.ts: a PancakeSwap testnet token,
// v2 liquidity in and out, a v3 position staked in the farm, approvals and "Swap all to USDC". Every action is
// exactly one confirmation sheet.
import type { Page } from "@playwright/test";

import { confirmSheet, expect, openApp, openWallet, sheetsShown, test } from "../support/fixtures";

test.beforeEach(async ({ page }) => {
  await openWallet(page);
});

/** PancakeSwap's panel, from the demo account made for it ("PancakeSwap trades"). */
async function openPancake(page: Page) {
  await openApp(page, "PancakeSwap");
  await expect(page.getByRole("button", { name: "Account for PancakeSwap: PancakeSwap trades" })).toBeVisible();
  return page.getByRole("region", { name: "PancakeSwap in SNAP!" });
}

const notice = (page: Page, text: string | RegExp) => page.getByRole("main").locator(".prNotice").filter({ hasText: text });

/** A token in the picker: its symbol, then its balance or "test". */
const opt = (symbol: string) => new RegExp(`^${symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}( |$)`);

/** One swap through the Swap section. */
async function swap(page: Page, from: string, to: string, amount: string) {
  const panel = page.getByRole("region", { name: "PancakeSwap in SNAP!" });
  await panel.getByRole("radio", { name: "Swap", exact: true }).click();
  const card = panel.getByRole("region", { name: "Swap", exact: true });
  await card.getByRole("button", { name: "Token to pay" }).click();
  await page.getByRole("option", { name: opt(from) }).click();
  await card.getByRole("button", { name: "Token to receive" }).click();
  await page.getByRole("option", { name: opt(to) }).click();
  await card.getByRole("textbox", { name: `Amount of ${from} to pay` }).fill(amount);
  await expect(card.getByText("Route", { exact: true })).toBeVisible();
  await card.getByRole("button", { name: new RegExp(`^(Allow ${from} and swap|Swap)$`) }).click();
  await confirmSheet(page, `Swap ${amount} ${from} for ${to}`);
  await expect(notice(page, new RegExp(`^\\s*Swapped ${amount} ${from} for [\\d.,]+ ${to}`))).toBeVisible();
}

test("PancakeSwap: buy CAKE through WBNB, add CAKE-BNB liquidity, then remove it", async ({ page }) => {
  const panel = await openPancake(page);
  await swap(page, "USDC", "CAKE", "5");
  await panel.getByRole("radio", { name: "Liquidity" }).click();
  const liq = panel.getByRole("region", { name: "Liquidity" });
  await expect(liq.getByText("CAKE needed").or(liq.getByText("BNB needed"))).toHaveCount(0);
  await liq.getByRole("textbox", { name: "Amount of CAKE to deposit" }).fill("0.5");
  await expect(liq.getByText("BNB needed")).toBeVisible();
  await liq.getByRole("button", { name: "Add liquidity" }).click();
  await confirmSheet(page, "Add CAKE and BNB liquidity on PancakeSwap");
  await expect(notice(page, /Added 0.5 CAKE and [\d.]+ BNB to the pool/)).toBeVisible();
  await expect(liq.getByText("CAKE-WBNB v2")).toBeVisible();
  await liq.getByRole("button", { name: "Remove 100% of CAKE-BNB liquidity" }).click();
  await confirmSheet(page, "Remove 100% of your CAKE-BNB liquidity");
  await expect(notice(page, /Removed 100% of your CAKE-BNB liquidity/)).toBeVisible();
  expect(await sheetsShown(page)).toEqual(["Swap 5 USDC for CAKE", "Add CAKE and BNB liquidity on PancakeSwap", "Remove 100% of your CAKE-BNB liquidity"]);
});

test("PancakeSwap: a CAKE-BNB v3 position, staked in the farm, harvested and unstaked", async ({ page }) => {
  const panel = await openPancake(page);
  await swap(page, "USDC", "CAKE", "5");
  await swap(page, "USDC", "BNB", "5");
  await panel.getByRole("radio", { name: "Liquidity" }).click();
  const liq = panel.getByRole("region", { name: "Liquidity" });
  await liq.getByRole("radio", { name: "Add v3" }).click();
  await expect(liq.getByRole("radio", { name: "0.25% · farm" })).toHaveAttribute("aria-checked", "true");
  await liq.getByRole("radio", { name: "±20%" }).click();
  await liq.getByRole("textbox", { name: "Amount of CAKE to deposit" }).fill("1");
  await expect(liq.getByText("This pool's positions can be staked for CAKE")).toBeVisible();
  await liq.getByRole("button", { name: "Add v3 position" }).click();
  await confirmSheet(page, "Add a CAKE-BNB v3 position");
  await expect(notice(page, /to a v3 position/)).toBeVisible();

  await panel.getByRole("radio", { name: "Farms" }).click();
  const farms = panel.getByRole("region", { name: "Farms" });
  const position = farms.locator(".ppPosition").filter({ hasText: /#\d+/ });
  await position.getByRole("button", { name: "Stake", exact: true }).click();
  await confirmSheet(page, /^Stake v3 position #\d+ in the farm$/);
  await expect(notice(page, /Staked position #\d+ in the farm/)).toBeVisible();
  await position.getByRole("button", { name: "Harvest" }).click();
  await confirmSheet(page, /^Harvest the CAKE of position #\d+$/);
  await expect(notice(page, /^\s*Harvested /)).toBeVisible();
  await position.getByRole("button", { name: "Unstake" }).click();
  await confirmSheet(page, /^Unstake v3 position #\d+$/);
  await expect(notice(page, /Unstaked position #\d+/)).toBeVisible();
  expect((await sheetsShown(page)).length).toBe(6);
});

test("PancakeSwap: an unlimited approval shows in Approvals and is revoked; then everything goes back to USDC", async ({ page }) => {
  const panel = await openPancake(page);
  const card = panel.getByRole("region", { name: "Swap", exact: true });
  await card.getByRole("button", { name: "Token to receive" }).click();
  await page.getByRole("option", { name: opt("CAKE") }).click();
  await card.getByRole("textbox", { name: "Amount of USDC to pay" }).fill("3");
  await card.getByRole("checkbox").check();
  await card.getByRole("button", { name: "Allow USDC and swap" }).click();
  await confirmSheet(page, "Swap 3 USDC for CAKE");
  await expect(notice(page, /Swapped 3 USDC for/)).toBeVisible();

  await panel.getByRole("radio", { name: "Approvals" }).click();
  const approvals = panel.getByRole("region", { name: "Approvals" });
  await expect(approvals.getByText("USDC → PancakeSwap v2 router")).toBeVisible();
  await expect(approvals.getByText("Unlimited", { exact: true })).toBeVisible();
  await approvals.getByRole("button", { name: "Revoke" }).click();
  await confirmSheet(page, "Remove PancakeSwap v2 router's USDC allowance");
  await expect(approvals.getByText(/No allowances left/)).toBeVisible();

  const wallet = panel.getByRole("region", { name: "Holdings" });
  await wallet.getByRole("button", { name: "Swap all to USDC" }).click();
  await confirmSheet(page, "Swap 1 token to USDC");
  await expect(notice(page, /Swapped CAKE for about [\d.,]+ USDC/)).toBeVisible();
});
