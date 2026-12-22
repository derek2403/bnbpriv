// SNAP! stocks: the list holds every deployed stock (NVDA and TSLA plus the ten of utils/src/generated/stocks-97.json),
// search finds one by company name, and buying it joins a private batch through exactly one confirmation sheet.
import { confirmSheet, expect, openApp, openWallet, sheetsShown, statusIn, test } from "../support/fixtures";

test.beforeEach(async ({ page }) => {
  await openWallet(page);
});

test("SNAP! stocks: find Apple by name, buy 10 USDC of AAPL privately", async ({ page }) => {
  await openApp(page, "SNAP! stocks");
  const list = page.getByRole("region", { name: "Stocks" });
  // NVDA, TSLA and the ten newer stocks, each tradable.
  await expect(list.getByRole("button", { name: /^All \d+$/ })).toHaveText("All 12");
  for (const ticker of ["NVDA", "TSLA", "AAPL", "MSFT", "GOOGL", "AMZN", "META", "NFLX", "AMD", "PLTR", "COIN", "MSTR"])
    await expect(list.getByRole("listitem").getByRole("button", { name: new RegExp(`\\s${ticker}(\\s|$)`) })).toHaveCount(1);
  await expect(list.getByText("not tradable yet")).toHaveCount(0);

  await list.getByRole("searchbox", { name: "Search stocks" }).fill("apple");
  const rows = list.getByRole("listitem");
  await expect(rows).toHaveCount(1);
  await rows.getByRole("button", { name: /^Apple AAPL/ }).click();

  const form = page.getByRole("region", { name: "Buy AAPL" });
  await expect(form.getByText(/^1 AAPL = [\d.,]+ USDC$/)).toBeVisible();
  await form.getByRole("textbox", { name: "Amount of USDC to swap" }).fill("10");
  await form.getByRole("button", { name: "Buy AAPL privately" }).click();
  await confirmSheet(page, /^Swap 10 USDC for (about [\d.,]+ )?AAPL$/);
  await expect(statusIn(page).filter({ hasText: /You joined batch #\d+\. It trades in about a minute/ })).toBeVisible();
  const swaps = page.getByRole("region", { name: "Your swaps" });
  await expect(swaps.getByText(/^10 USDC\s*AAPL$/)).not.toHaveCount(0);
  expect(await sheetsShown(page)).toHaveLength(1);
});
