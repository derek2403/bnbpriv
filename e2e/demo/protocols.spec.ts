// The protocols wrapped inside SNAP! (demo mode): PancakeSwap, Aster, Venus, Predict.fun and Flap, each used from
// one of the demo accounts, picked at the top of the app. Every action goes through exactly one confirmation sheet.
//
// E2E_SHOTS=<dir> also saves a screenshot of each panel (the phone project gives the 390 px ones).
import path from "node:path";
import type { Page } from "@playwright/test";

import { confirmSheet, expect, openApp, openWallet, sheetsShown, test } from "../support/fixtures";

test.beforeEach(async ({ page }) => {
  await openWallet(page);
});

/**
 * The app's panel ("<App> in SNAP!"), under the account picker. With no choice stored, the picker opens on the demo
 * account made for the app before accounts existed (`account`).
 */
async function openPanel(page: Page, app: string, account: string) {
  await openApp(page, app);
  await expect(page.getByRole("button", { name: `Account for ${app}: ${account}` })).toBeVisible();
  const panel = page.getByRole("region", { name: `${app} in SNAP!` });
  await expect(panel).toBeVisible();
  return panel;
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

test("PancakeSwap: swap 10 USDC to BNB from the account", async ({ page }) => {
  const panel = await openPanel(page, "PancakeSwap", "PancakeSwap trades");
  const swap = panel.getByRole("region", { name: "Swap", exact: true });
  await expect(panel.getByRole("region", { name: "Holdings" }).getByText("USDC").first()).toBeVisible();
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
  const panel = await openPanel(page, "Aster", "Aster perps");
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

test("Aster: take-profit and stop-loss, cancel all, settings, perps to spot, spot buy", async ({ page }) => {
  const panel = await openPanel(page, "Aster", "Aster perps");
  await panel.getByRole("button", { name: "Get test margin" }).click();
  await confirmSheet(page);
  await expect(notice(page, "Got 1,000 test USDT and 1,000 test ASTER on Aster")).toBeVisible();

  // A market long with attached exits: entry, take-profit and stop-loss on one sheet.
  const order = panel.getByRole("region", { name: "New order" });
  await order.getByRole("checkbox", { name: /Add take-profit and stop-loss/ }).check();
  await expect(order.getByText("Stop loss", { exact: true })).toBeVisible();
  await order.getByRole("button", { name: /^Long \w+$/ }).click();
  await confirmSheet(page);
  await expect(notice(page, /opened at market, with take profit at .* and stop loss at/)).toBeVisible();
  const book = panel.getByRole("region", { name: "Positions and orders" });
  await expect(book.getByRole("button", { name: "Cancel", exact: true })).toHaveCount(2);
  await book.getByRole("button", { name: /^Cancel all \w+ orders$/ }).click();
  await confirmSheet(page);
  await expect(book.getByRole("button", { name: "Cancel", exact: true })).toHaveCount(0);

  const section = (name: string) => panel.getByRole("radiogroup", { name: "Aster section" }).getByRole("radio", { name });

  // Settings: single-asset margin mode.
  await section("Settings").click();
  const settings = panel.getByRole("region", { name: "Settings" });
  await settings.getByRole("radiogroup", { name: "Margin mode" }).getByRole("radio", { name: "Single-asset" }).click();
  await confirmSheet(page, "Turn off multi-assets mode on Aster");
  await expect(notice(page, "Single-asset mode is on")).toBeVisible();

  // Funds: move 10 test USDT from perps to spot, then buy ASTER on spot with 6 of it.
  await section("Funds").click();
  const move = panel.getByRole("region", { name: "Move between perps and spot" });
  await move.getByRole("button", { name: "Move" }).click();
  await confirmSheet(page, "Move 10 USDT from perps to spot on Aster");
  await expect(notice(page, "Moved 10 USDT to spot")).toBeVisible();
  await section("Spot").click();
  const spot = panel.getByRole("region", { name: "Spot", exact: true });
  await spot.getByRole("button", { name: "Buy ASTER on spot" }).click();
  await confirmSheet(page, /^Buy \$6\.00 of ASTER on Aster spot at market$/);
  await expect(notice(page, "Bought ASTER at market")).toBeVisible();

  expect(await sheetsShown(page)).toHaveLength(6);
});

test("Venus: get test USDC, supply it as collateral, then borrow against it", async ({ page }) => {
  const panel = await openPanel(page, "Venus", "Venus lending");
  await panel.getByRole("region", { name: "Venus test tokens" }).getByRole("button", { name: /^Get 100 USDC/ }).click();
  await confirmSheet(page);
  await expect(notice(page, "Got 100 USDC (Venus test tokens)")).toBeVisible();

  const act = panel.getByRole("region", { name: "Lend and borrow" });
  await act.getByRole("radiogroup", { name: "Market" }).getByRole("radio", { name: "USDC", exact: true }).click();
  await act.getByRole("textbox", { name: "Supply amount in USDC" }).fill("80");
  const collateral = act.getByRole("checkbox");
  if (!(await collateral.isChecked())) await collateral.check();
  await act.getByRole("button", { name: "Supply 80 USDC" }).click();
  await confirmSheet(page, "Supply 80 USDC to Venus as collateral");
  await expect(notice(page, "Supplied 80 USDC as collateral")).toBeVisible();

  await act.getByRole("radiogroup", { name: "Action" }).getByRole("radio", { name: "Borrow" }).click();
  await act.getByRole("radiogroup", { name: "Market" }).getByRole("radio", { name: "USDT", exact: true }).click();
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
  const panel = await openPanel(page, "Predict.fun", "Predict.fun bets");
  await expect(panel.getByRole("region", { name: "Weekly forecasts" }).getByRole("button", { name: /Will the Fed cut rates.*34%.*1W/ })).toBeVisible();
  await shot(page, "predictfun");
  await panel.getByRole("button", { name: /^Yes: Will the Fed cut rates/ }).click();
  const bet = panel.getByRole("region", { name: "Bet", exact: true });
  await bet.getByRole("radiogroup", { name: "Outcome" }).getByRole("radio", { name: /^Yes/ }).click();
  await bet.getByRole("radiogroup", { name: "Order type" }).getByRole("radio", { name: "At market" }).click();
  await bet.getByRole("button", { name: "Get 100 test USDT" }).click();
  await confirmSheet(page);
  await expect(notice(page, "Got 100 test USDT")).toBeVisible();
  await bet.getByRole("textbox", { name: "Spend of USDT" }).fill("5");
  await shot(page, "predictfun-ticket");
  await bet.getByRole("button", { name: "Buy Yes" }).click();
  await confirmSheet(page);
  await expect(notice(page, /filled$/)).toBeVisible();
  await panel.getByRole("button", { name: "Close" }).click();
  await panel.getByRole("button", { name: "Your bets" }).click();
  await expect(panel.getByRole("region", { name: "Your bets" }).getByText(/Will the Fed cut rates/).first()).toBeVisible();
  expect(await sheetsShown(page)).toHaveLength(2);
});

test("Flap: buy a meme coin with 5 USDC, then sell it all for USDC", async ({ page }) => {
  const panel = await openPanel(page, "Flap", "Flap coins");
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

test("Venus: repay all and withdraw all, then E-mode on and off", async ({ page }) => {
  const panel = await openPanel(page, "Venus", "Venus lending");
  await panel.getByRole("region", { name: "Venus test tokens" }).getByRole("button", { name: /^Get 100 USDT/ }).click();
  await confirmSheet(page);
  await expect(notice(page, "Got 100 USDT (Venus test tokens)")).toBeVisible();

  const act = panel.getByRole("region", { name: "Lend and borrow" });
  const market = (name: string) => act.getByRole("radiogroup", { name: "Market" }).getByRole("radio", { name, exact: true });
  const mode = (name: string) => act.getByRole("radiogroup", { name: "Action" }).getByRole("radio", { name });
  await market("USDT").click();
  await act.getByRole("textbox", { name: "Supply amount in USDT" }).fill("60");
  const collateral = act.getByRole("checkbox");
  if (!(await collateral.isChecked())) await collateral.check();
  await act.getByRole("button", { name: "Supply 60 USDT" }).click();
  await confirmSheet(page, "Supply 60 USDT to Venus as collateral");
  await expect(notice(page, "Supplied 60 USDT as collateral")).toBeVisible();

  await mode("Borrow").click();
  await market("USDT").click();
  await act.getByRole("textbox", { name: "Borrow amount in USDT" }).fill("10");
  await act.getByRole("button", { name: "Borrow 10 USDT" }).click();
  await confirmSheet(page, "Borrow 10 USDT from Venus");
  await expect(notice(page, "Borrowed 10 USDT")).toBeVisible();

  // Max on Repay is the whole debt with interest: "all", one sheet.
  await mode("Repay").click();
  await market("USDT").click();
  await act.getByRole("button", { name: "Max" }).click();
  await expect(act.getByText("The whole debt, with interest to the block")).toBeVisible();
  await act.getByRole("button", { name: /^Repay [\d.,]+ USDT$/ }).click();
  await confirmSheet(page, /^Repay all .*USDT/);
  await expect(notice(page, /^\s*Repaid all [\d.,]+ USDT/)).toBeVisible();

  // E-mode: the stablecoin group, then back off (health before and after on the card).
  const emode = panel.getByRole("region", { name: "E-mode" });
  await emode.getByRole("button", { name: "Turn on Stablecoins" }).click();
  await confirmSheet(page, "Turn on Stablecoins E-mode on Venus");
  await expect(notice(page, "Stablecoins E-mode is on")).toBeVisible();
  await emode.getByRole("button", { name: "Leave E-mode" }).click();
  await confirmSheet(page);
  await expect(notice(page, "Left E-mode")).toBeVisible();

  await mode("Withdraw").click();
  await market("USDT").click();
  await act.getByRole("button", { name: "Max" }).click();
  await expect(act.getByText("Everything supplied, with interest")).toBeVisible();
  await act.getByRole("button", { name: /^Withdraw [\d.,]+ USDT$/ }).click();
  await confirmSheet(page);
  await expect(notice(page, /^\s*Withdrew all [\d.,]+ USDT/)).toBeVisible();
  await expect(panel.getByRole("region", { name: "Your Venus position" }).getByText("Nothing supplied or borrowed in this pool yet.")).toBeVisible();
  expect(await sheetsShown(page)).toHaveLength(7);
});

test("Venus: test USDT to VAI at the Peg Stability Module, then stake the VAI in the VAI Vault", async ({ page }) => {
  const panel = await openPanel(page, "Venus", "Venus lending");
  await panel.getByRole("region", { name: "Venus test tokens" }).getByRole("button", { name: /^Get 100 USDT/ }).click();
  await confirmSheet(page);
  await expect(notice(page, "Got 100 USDT (Venus test tokens)")).toBeVisible();

  const vai = panel.getByRole("region", { name: "VAI" });
  await expect(vai.getByRole("radiogroup", { name: "VAI action" }).getByRole("radio", { name: "Get VAI" })).toHaveAttribute("aria-checked", "true");
  await vai.getByRole("textbox", { name: "Swap USDT for VAI amount" }).fill("20");
  await vai.getByRole("button", { name: "Swap USDT for VAI" }).click();
  await confirmSheet(page);
  await expect(notice(page, /^\s*Swapped 20 USDT for [\d.,]+ VAI/)).toBeVisible();

  const vaults = panel.getByRole("region", { name: "Vaults, Prime and voting" });
  await vaults.getByRole("button", { name: "Show" }).click();
  await vaults.getByRole("radiogroup", { name: "Vault" }).getByRole("radio", { name: "VAI Vault" }).click();
  const form = vaults.getByRole("group", { name: "VAI Vault" });
  await form.getByRole("textbox", { name: "Stake amount in VAI" }).fill("5");
  await form.getByRole("button", { name: "Stake", exact: true }).click();
  await confirmSheet(page);
  await expect(notice(page, "Staked 5 VAI in the VAI Vault")).toBeVisible();
  await expect(form.getByText("5 VAI", { exact: true })).toBeVisible();
  // Prime needs 1,000 XVS staked: its countdown stays off.
  await expect(vaults.getByRole("group", { name: "Venus Prime" }).getByRole("button", { name: "Start the countdown" })).toBeDisabled();
  expect(await sheetsShown(page)).toHaveLength(3);
});

test("Predict.fun: a post-only limit buy, cancelled; then split test USDT into Yes and No and merge them back", async ({ page }) => {
  const panel = await openPanel(page, "Predict.fun", "Predict.fun bets");
  await panel.getByRole("button", { name: "Your bets" }).click();
  const bets = panel.getByRole("region", { name: "Your bets" });
  await bets.getByRole("button", { name: "Get 100 test USDT" }).click();
  await confirmSheet(page);
  await expect(notice(page, "Got 100 test USDT")).toBeVisible();
  await panel.getByRole("button", { name: "Close" }).click();

  await panel.getByRole("button", { name: /^Yes: Will the Fed cut rates/ }).click();
  const bet = panel.getByRole("region", { name: "Bet", exact: true });
  await bet.getByRole("radiogroup", { name: "Outcome" }).getByRole("radio", { name: /^Yes/ }).click();
  await bet.getByRole("radiogroup", { name: "Order type" }).getByRole("radio", { name: "Limit" }).click();
  await bet.getByRole("textbox", { name: "Limit price in cents" }).fill("5");
  await bet.getByRole("textbox", { name: "Shares of shares" }).fill("20");
  await bet.getByRole("checkbox", { name: /Post only/ }).check();
  await bet.getByRole("button", { name: "Buy Yes" }).click();
  await confirmSheet(page);
  await expect(notice(page, /order placed$/)).toBeVisible();
  await panel.getByRole("button", { name: "Close" }).click();
  await panel.getByRole("button", { name: "Your bets" }).click();
  await shot(page, "predictfun-bets");
  await bets.getByRole("button", { name: "Cancel", exact: true }).first().click();
  await confirmSheet(page);
  await expect(notice(page, "Order cancelled")).toBeVisible();
  await panel.getByRole("button", { name: "Close" }).click();

  await panel.getByRole("button", { name: /^Yes: Will the Fed cut rates/ }).click();
  await panel.getByText("Split, merge and convert shares").click();

  const shares = panel.getByRole("region", { name: "Shares", exact: true });
  await shares.getByRole("radiogroup", { name: "Share action" }).getByRole("radio", { name: "Split" }).click();
  await shares.getByRole("textbox", { name: "Split of USDT" }).fill("10");
  await shares.getByRole("button", { name: "Split", exact: true }).click();
  await confirmSheet(page);
  await expect(notice(page, /^\s*Split 10(\.00)? test USDT into 10(\.00)? Yes and 10(\.00)? No/)).toBeVisible();
  await shares.getByRole("radiogroup", { name: "Share action" }).getByRole("radio", { name: "Merge" }).click();
  await shares.getByRole("textbox", { name: "Merge of shares" }).fill("10");
  await shares.getByRole("button", { name: "Merge", exact: true }).click();
  await confirmSheet(page);
  await expect(notice(page, /^\s*Merged 10(\.00)? Yes \+ No into 10(\.00)? test USDT/)).toBeVisible();
  expect(await sheetsShown(page)).toHaveLength(5);
});

test("Predict.fun: pause the forecasts, star a market, share its link and open it", async ({ page }) => {
  const panel = await openPanel(page, "Predict.fun", "Predict.fun bets");
  await panel.getByRole("button", { name: "Pause the forecasts" }).click();
  await expect(panel.getByRole("button", { name: "Play the forecasts" })).toBeVisible();

  const cards = panel.getByRole("list", { name: "Predict.fun markets" });
  const lakers = cards.getByRole("listitem", { name: /Lakers vs Celtics/ });
  await lakers.getByRole("button", { name: /^Star/ }).click();
  await panel.getByRole("button", { name: "Starred markets" }).click();
  await expect(cards.locator(".pfCard")).toHaveCount(1);
  await expect(lakers).toBeVisible();

  await lakers.getByRole("button", { name: /^Copy link/ }).click();
  await expect(lakers.getByRole("button", { name: "Link copied" })).toBeVisible();
  const link = await page.evaluate(() => navigator.clipboard.readText());
  expect(link).toMatch(/\/#predict=demo-904$/);
  await panel.getByRole("button", { name: "Starred markets" }).click();
  await page.evaluate((hash) => void (location.hash = hash), new URL(link).hash);
  await expect(page.locator(".pfCard.linked")).toHaveAccessibleName(/Lakers vs Celtics/);
  await expect(page.locator(".pfCard").first()).toHaveClass(/linked/);
  expect(new URL(page.url()).hash).toBe("");
});

test("Flap: launch a tax token with a first buy in USDC, then lock some of it", async ({ page }) => {
  const panel = await openPanel(page, "Flap", "Flap coins");
  const section = (name: string) => panel.getByRole("radiogroup", { name: "Flap section" }).getByRole("radio", { name });
  await section("Launch a token").click();
  const launch = panel.getByRole("region", { name: "Launch a token" });
  await launch.getByRole("textbox", { name: "Name", exact: true }).fill("End To End");
  await launch.getByRole("textbox", { name: "Symbol", exact: true }).fill("ETOE");
  await launch.getByRole("radiogroup", { name: "Token type" }).getByRole("radio", { name: "Tax token" }).click();
  await launch.getByRole("radiogroup", { name: "First buy pays with" }).getByRole("radio", { name: "First buy with USDC" }).click();
  await launch.getByRole("textbox", { name: "First buy (optional) of USDC" }).fill("5");
  await expect(launch.getByText("First buy", { exact: true })).toBeVisible();
  await launch.getByRole("button", { name: "Launch ETOE" }).click();
  await confirmSheet(page);
  await expect(notice(page, /^\s*Launched ETOE at 0x[0-9a-fA-F]+7777 and bought [\d,]+ ETOE/)).toBeVisible();

  await section("Your launches").click();
  await expect(panel.getByRole("list", { name: "Tokens you launched" }).getByText("ETOE · End To End")).toBeVisible();

  await section("Locks").click();
  const lock = panel.getByRole("region", { name: "Lock tokens" });
  await lock.getByRole("radiogroup", { name: "Token to lock" }).getByRole("radio", { name: "ETOE" }).click();
  await lock.getByRole("textbox", { name: "Lock of ETOE" }).fill("1000");
  await lock.getByRole("button", { name: "Lock tokens" }).click();
  await confirmSheet(page);
  await expect(notice(page, /^\s*Locked 1,000(\.00)? ETOE \(lock #\d+\)/)).toBeVisible();
  await expect(panel.getByRole("list", { name: "Your locks" }).getByText(/ETOE/).first()).toBeVisible();
  expect(await sheetsShown(page)).toHaveLength(2);
});
