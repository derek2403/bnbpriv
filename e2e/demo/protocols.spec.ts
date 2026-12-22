// The protocols wrapped inside SNAP! (demo mode): PancakeSwap, Aster, Venus, Predict.fun and Flap, each used from its
// own tab for one of the demo sub-wallets. Every action goes through exactly one confirmation sheet.
//
// E2E_SHOTS=<dir> also saves a screenshot of each panel (the phone project gives the 390 px ones).
import path from "node:path";
import type { Page } from "@playwright/test";

import { confirmSheet, expect, openApp, openWallet, sheetsShown, test } from "../support/fixtures";

test.beforeEach(async ({ page }) => {
  await openWallet(page);
});

/** The app's own tab (the first of "<App> in SNAP!"), where its panel runs. */
async function openPanel(page: Page, app: string, tab: string) {
  await openApp(page, app);
  const tabs = page.getByRole("tablist", { name: `${app} in SNAP!` });
  await expect(tabs.getByRole("tab", { name: tab })).toHaveAttribute("aria-selected", "true");
  return page.getByRole("tabpanel", { name: tab });
}

/** A done notice from the panel (not the quote spinner's status line). Its text starts after an icon and a space. */
const notice = (page: Page, text: string | RegExp) => page.getByRole("main").locator(".prNotice").filter({ hasText: text });

/** The page as seen, and once more in a window tall enough for the whole panel. */
async function shot(page: Page, name: string) {
  const dir = process.env.E2E_SHOTS;
  if (!dir) return;
  const file = (suffix: string) => path.join(dir, `${name}-${test.info().project.name}${suffix}.png`);
  await page.screenshot({ path: file("") });
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: size.width, height: 3200 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: file("-full") });
  await page.setViewportSize(size);
}

test("PancakeSwap: swap 10 USDC to BNB from the sub-wallet", async ({ page }) => {
  const panel = await openPanel(page, "PancakeSwap", "Swap");
  const swap = panel.getByRole("region", { name: "Swap", exact: true });
  await expect(panel.getByRole("region", { name: "This sub-wallet" }).getByText("USDC").first()).toBeVisible();
  await swap.getByRole("textbox", { name: "Amount of USDC to pay" }).fill("10");
  await expect(swap.getByText("Route", { exact: true })).toBeVisible();
  await expect(swap.getByText("USDC → BNB")).toBeVisible();
  await shot(page, "pancakeswap");
  await swap.getByRole("button", { name: /^(Allow USDC and swap|Swap)$/ }).click();
  await confirmSheet(page, "Swap 10 USDC for BNB");
  await expect(notice(page, /Swapped 10 USDC for [\d.]+ BNB$/)).toBeVisible();
  expect(await sheetsShown(page)).toEqual(["Swap 10 USDC for BNB"]);
});

test("Aster: get test margin, open a long, then close it", async ({ page }) => {
  const panel = await openPanel(page, "Aster", "Trade");
  await panel.getByRole("button", { name: "Get test margin" }).click();
  await confirmSheet(page);
  await expect(notice(page, "Got 1,000 test USDT and 1,000 test ASTER on Aster")).toBeVisible();

  const order = panel.getByRole("region", { name: "New order" });
  await order.getByRole("radio", { name: "Long" }).click();
  await order.getByRole("textbox", { name: "Order value of USDT" }).fill("100");
  await expect(order.getByText("Size", { exact: true })).toBeVisible();
  await shot(page, "aster");
  await order.getByRole("button", { name: /^Long \w+$/ }).click();
  await confirmSheet(page);
  await expect(notice(page, /opened at market$/)).toBeVisible();

  const book = panel.getByRole("region", { name: "Positions and orders" });
  await book.getByRole("button", { name: "Close at market" }).first().click();
  await confirmSheet(page);
  await expect(notice(page, /Closed the \w+ long/)).toBeVisible();
  await expect(book.getByRole("button", { name: "Close at market" })).toHaveCount(0);
  // Margin (approve + claim share one sheet), open, close.
  expect(await sheetsShown(page)).toHaveLength(3);
});

test("Venus: get test USDC, supply it as collateral, then borrow against it", async ({ page }) => {
  const panel = await openPanel(page, "Venus", "Lend");
  await panel.getByRole("region", { name: "Venus test tokens" }).getByRole("button", { name: /^Get 100 USDC/ }).click();
  await confirmSheet(page);
  await expect(notice(page, "Got 100 USDC (Venus test tokens)")).toBeVisible();

  const act = panel.getByRole("region", { name: "Lend and borrow" });
  await act.getByRole("radiogroup", { name: "Market" }).getByRole("radio", { name: "USDC" }).click();
  await act.getByRole("textbox", { name: "Supply amount in USDC" }).fill("80");
  const collateral = act.getByRole("checkbox");
  if (!(await collateral.isChecked())) await collateral.check();
  await act.getByRole("button", { name: "Supply 80 USDC" }).click();
  await confirmSheet(page, "Supply 80 USDC to Venus as collateral");
  await expect(notice(page, "Supplied 80 USDC as collateral")).toBeVisible();

  await act.getByRole("radiogroup", { name: "Action" }).getByRole("radio", { name: "Borrow" }).click();
  await act.getByRole("radiogroup", { name: "Market" }).getByRole("radio", { name: "USDT" }).click();
  // More than the health floor allows is refused before any sheet.
  await act.getByRole("textbox", { name: "Borrow amount in USDT" }).fill("79");
  await expect(act.getByRole("alert")).toContainText(/health factor|borrow limit/i);
  await expect(act.getByRole("button", { name: /^Borrow 79/ })).toBeDisabled();
  await act.getByRole("textbox", { name: "Borrow amount in USDT" }).fill("20");
  await expect(act.getByText("Health factor", { exact: true })).toBeVisible();
  await shot(page, "venus");
  await act.getByRole("button", { name: "Borrow 20 USDT" }).click();
  await confirmSheet(page, "Borrow 20 USDT from Venus");
  await expect(notice(page, "Borrowed 20 USDT")).toBeVisible();
  await expect(panel.getByRole("region", { name: "Your Venus position" }).getByLabel(/^Health factor [\d.]+$/)).toBeVisible();
  expect(await sheetsShown(page)).toHaveLength(3);
});

test("Predict.fun: get test USDT, then buy Yes at market (login, approval and order on one sheet)", async ({ page }) => {
  const panel = await openPanel(page, "Predict Fun", "Bet");
  const markets = panel.getByRole("list", { name: "Predict.fun markets" });
  await markets.getByRole("button", { name: /Will the Fed cut rates/ }).click();
  const bets = panel.getByRole("region", { name: "Your bets" });
  await bets.getByRole("button", { name: "Get 100 test USDT" }).click();
  await confirmSheet(page);
  await expect(notice(page, "Got 100 test USDT")).toBeVisible();

  const bet = panel.getByRole("region", { name: "Bet", exact: true });
  await bet.getByRole("radiogroup", { name: "Outcome" }).getByRole("radio", { name: /^Yes/ }).click();
  await bet.getByRole("radiogroup", { name: "Order type" }).getByRole("radio", { name: "At market" }).click();
  await bet.getByRole("textbox", { name: "Spend of USDT" }).fill("5");
  await shot(page, "predictfun");
  await bet.getByRole("button", { name: "Buy Yes" }).click();
  await confirmSheet(page);
  await expect(notice(page, /filled$/)).toBeVisible();
  await expect(bets.getByText(/Will the Fed cut rates/).first()).toBeVisible();
  expect(await sheetsShown(page)).toHaveLength(2);
});

test("Flap: buy a meme coin with 5 USDC, then sell it all for USDC", async ({ page }) => {
  const panel = await openPanel(page, "Flap", "Trade");
  const list = panel.getByRole("list", { name: "Flap tokens" });
  await list.getByRole("button").first().click();
  const trade = panel.getByRole("region", { name: /^Trade / });
  const symbol = ((await trade.getAttribute("aria-label")) ?? "").replace(/^Trade /, "");
  await trade.getByRole("radiogroup", { name: "Pay with" }).getByRole("radio", { name: "Pay with USDC" }).click();
  await trade.getByRole("textbox", { name: "Pay of USDC" }).fill("5");
  await shot(page, "flap");
  await trade.getByRole("button", { name: `Buy ${symbol}` }).click();
  await confirmSheet(page);
  await expect(notice(page, new RegExp(`Bought [\\d,.]+ ${symbol} for`))).toBeVisible();

  const holdings = panel.getByRole("region", { name: "Your meme coins" });
  await holdings.getByRole("button", { name: "Sell", exact: true }).first().click();
  await expect(trade.getByRole("radiogroup", { name: "Buy or sell" }).getByRole("radio", { name: "Sell" })).toHaveAttribute("aria-checked", "true");
  await trade.getByRole("radiogroup", { name: "Receive" }).getByRole("radio", { name: "Get USDC" }).click();
  await trade.getByRole("button", { name: "Max" }).click();
  await trade.getByRole("button", { name: `Sell ${symbol}` }).click();
  await confirmSheet(page);
  await expect(notice(page, new RegExp(`Sold [\\d,.]+ ${symbol} for .* USDC$`))).toBeVisible();
  expect(await sheetsShown(page)).toHaveLength(2);
});
