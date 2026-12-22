// The apps: a private swap, SNAP! perps (open, then close), a SNAP! markets stake, and a shielded sub-wallet for a
// public protocol (create, then fund through the relay). Each action goes through exactly one confirmation sheet.
import { cancelSheet, confirmSheet, expect, openApp, openWallet, sheetsShown, statusIn, test } from "../support/fixtures";

test.beforeEach(async ({ page }) => {
  await openWallet(page);
});

test("private swap: 10 USDC to BNB joins a batch", async ({ page }) => {
  await openApp(page, "Private swap");
  const form = page.getByRole("region", { name: "Swap form" });
  const go = form.getByRole("button", { name: "Enter an amount" });
  await expect(go).toBeDisabled();
  await form.getByRole("textbox", { name: "Amount of USDC to swap" }).fill("10");
  await form.getByRole("button", { name: "Swap privately" }).click();
  await confirmSheet(page, "Swap 10 USDC for BNB");
  await expect(statusIn(page).filter({ hasText: /You joined batch #\d+\. It trades in about a minute/ })).toBeVisible();
  const swaps = page.getByRole("region", { name: "Your swaps" });
  await expect(swaps.getByText(/^10 USDC\s*BNB$/).or(swaps.getByText("Waiting for batch"))).not.toHaveCount(0);
  await expect(swaps.getByText("No swaps yet")).toHaveCount(0);
  expect(await sheetsShown(page)).toEqual(["Swap 10 USDC for BNB"]);
});

test("private swap: Cancel in the sheet joins nothing", async ({ page }) => {
  await openApp(page, "Private swap");
  const form = page.getByRole("region", { name: "Swap form" });
  await form.getByRole("textbox", { name: "Amount of USDC to swap" }).fill("10");
  await form.getByRole("button", { name: "Swap privately" }).click();
  await cancelSheet(page);
  await expect(statusIn(page).filter({ hasText: "Cancelled. Nothing was sent." })).toBeVisible();
  await expect(page.getByRole("region", { name: "Your swaps" }).getByText("No swaps yet")).toBeVisible();
});

test("perps: open a 50 USDC long on ETH, then close it", async ({ page }) => {
  await openApp(page, "SNAP! perps");
  await page.getByRole("region", { name: "Markets" }).getByRole("button", { name: /^ETH / }).click();
  const ticket = page.getByRole("region", { name: "Order ticket" });
  await expect(ticket.getByRole("heading", { name: "ETH-PERP" })).toBeVisible();
  await ticket.getByRole("radio", { name: "Long" }).click();
  await ticket.getByRole("textbox", { name: "Margin" }).fill("50");
  await ticket.getByRole("button", { name: "2x", exact: true }).click();
  await ticket.getByRole("button", { name: "Open long ETH · 2x" }).click();
  await confirmSheet(page, "Open ETH long 2x");
  await expect(ticket.getByRole("status").filter({ hasText: "Long ETH 2x is open. It's in your positions below." })).toBeVisible();

  const positions = page.getByRole("region", { name: "Positions" });
  const row = positions.getByRole("row", { name: /^ETH Long 2x/ });
  await expect(row).toHaveCount(1);
  await row.getByRole("button", { name: "Close", exact: true }).click();
  await row.getByRole("button", { name: "Confirm close" }).click();
  await confirmSheet(page);
  await expect(positions.getByRole("status").or(page.getByRole("main").getByRole("status")).filter({ hasText: "Closed long ETH" }).first()).toBeVisible();
  await expect(row).toHaveCount(0);
  // One sheet to open, one to close.
  expect(await sheetsShown(page)).toHaveLength(2);
});

test("markets: stake 25 USDC on Yes, privately", async ({ page }) => {
  await openApp(page, "SNAP! markets");
  const stake = page.getByRole("region", { name: "Stake" });
  await expect(stake.getByRole("button", { name: "Pick an outcome" })).toBeDisabled();
  await stake.getByRole("radio", { name: /^Yes/ }).click();
  await stake.getByRole("button", { name: "25", exact: true }).click();
  await stake.getByRole("button", { name: /^Stake privately on Yes/ }).click();
  await confirmSheet(page, /^Stake 25(\.00)? USDC on Yes$/);
  await expect(stake.getByRole("status").filter({ hasText: /Staked 25(\.00)? USDC on Yes\. Only you can see it\./ })).toBeVisible();
  expect(await sheetsShown(page)).toHaveLength(1);
});

test("sub-wallet for a public protocol: create one, then fund it through the relay", async ({ page }) => {
  await openApp(page, "Aster");
  // Aster runs inside SNAP!: its own tab comes first, the sub-wallets and the relay in the next one.
  await page.getByRole("tablist", { name: "Aster in SNAP!" }).getByRole("tab", { name: "Sub-wallets" }).click();
  const list = page.getByRole("listbox", { name: "Sub-wallets for Aster" });
  // The demo already has one sub-wallet for Aster ("Aster perps").
  await expect(list.getByRole("option").first()).toBeVisible();
  const before = await list.getByRole("option").count();
  await page.getByRole("button", { name: "New", exact: true }).click();
  await expect(page.getByRole("main").getByRole("status").filter({ hasText: /Created Aster \d+\. Nothing is on-chain until you fund it\./ })).toBeVisible();
  await expect(list.getByRole("option")).toHaveCount(before + 1);
  const created = list.getByRole("option", { selected: true });
  await expect(created).toContainText(/Aster \d+/);
  const name = (await created.innerText()).match(/Aster \d+/)![0];

  await page.getByRole("textbox", { name: "Amount of USDC" }).fill("20");
  await page.getByRole("button", { name: `Fund ${name}` }).click();
  await confirmSheet(page);
  // The notice says what arrives (the demo relay takes no fee) and when.
  await expect(page.getByRole("main").getByRole("status").filter({ hasText: new RegExp(`Sent into the relay\\. ${name} receives 20(\\.00)? USDC, usually in`) })).toBeVisible();
  // The transfer is tracked under Relay transfers, stage by stage.
  const transfer = page.locator(".prTransfer").filter({ hasText: `To ${name}` });
  await expect(transfer).toHaveCount(1);
  await expect(transfer).toContainText(/20(\.00)? USDC/);
  await expect(transfer.getByRole("list", { name: "Relay progress" }).getByRole("listitem")).not.toHaveCount(0);
  expect(await sheetsShown(page)).toHaveLength(1);
});

test("any token with a relay: fund a sub-wallet with BNB through its relay", async ({ page }) => {
  await openApp(page, "Aster");
  await page.getByRole("tablist", { name: "Aster in SNAP!" }).getByRole("tab", { name: "Sub-wallets" }).click();
  const list = page.getByRole("listbox", { name: "Sub-wallets for Aster" });
  await expect(list.getByRole("option").first()).toBeVisible();
  const name = (await list.getByRole("option", { selected: true }).innerText()).match(/Aster perps/)![0];

  // Each token has its own relay: pick BNB, and the amount and its private balance follow.
  await page.getByRole("button", { name: "Token to fund with" }).click();
  await page.getByRole("listbox", { name: "Token to fund with" }).getByRole("option", { name: /^BNB/ }).click();
  await page.getByRole("textbox", { name: "Amount of BNB" }).fill("0.5");
  await page.getByRole("button", { name: `Fund ${name}` }).click();
  await confirmSheet(page, "Fund Aster perps with 0.5 BNB");
  await expect(page.getByRole("main").getByRole("status").filter({ hasText: `Sent into the relay. ${name} receives 0.5 BNB, usually in` })).toBeVisible();
  const transfer = page.locator(".prTransfer").filter({ hasText: `To ${name}` });
  await expect(transfer).toHaveCount(1);
  await expect(transfer).toContainText("0.5 BNB");
});
