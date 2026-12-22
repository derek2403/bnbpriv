// Home's help for newcomers and the platform positions: the first-run checklist and positions held on the in-app
// platforms.
import { confirmSheet, expect, MAIN_ADDRESS, nav, openApp, openWallet, test, walletLoaded } from "../support/fixtures";

test.beforeEach(async ({ page }) => {
  await openWallet(page);
});

const FIRST_RUN = `snap-first-run-dismissed-${MAIN_ADDRESS.toLowerCase()}`;

test("first-run checklist: not shown to a wallet that has done it all, ticks its steps, and Hide is remembered", async ({ page }) => {
  // The demo wallet already holds tokens, has sent and has accounts used in apps: it isn't new, so no checklist.
  await expect(page.getByRole("button", { name: "Receive", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Get started" })).toHaveCount(0);

  // A wallet that saw the checklist with a step open finishes it: the card says so and offers Hide.
  await page.evaluate((key) => localStorage.setItem(`${key}-seen`, "1"), FIRST_RUN);
  await page.reload();
  await walletLoaded(page);
  const card = page.getByRole("region", { name: "Get started" });
  await expect(card).toBeVisible();
  await expect(card.getByText("You're all set")).toBeVisible();
  for (const step of ["Get test tokens", "Send privately", "Try an app"]) await expect(card.getByLabel(`${step}: done`)).toBeVisible();
  await card.getByRole("button", { name: "Hide", exact: true }).click();
  await expect(card).toHaveCount(0);
  expect(await page.evaluate((key) => localStorage.getItem(key), FIRST_RUN)).toBe("1");

  // Remembered on this device.
  await page.reload();
  await walletLoaded(page);
  await expect(page.getByRole("button", { name: "Receive", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Get started" })).toHaveCount(0);
});

test("Home and Receive don't show the \"What others can see\" card", async ({ page }) => {
  await expect(page.getByRole("button", { name: "Receive", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "What others can see" })).toHaveCount(0);
  await page.getByRole("button", { name: "Receive", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Receive" })).toBeVisible();
  await expect(page.getByRole("region", { name: "What others can see" })).toHaveCount(0);
});

test("platform positions on Home: a Venus supply shows under On platforms and opens Venus", async ({ page }) => {
  await openApp(page, "Venus");
  // The app's panel (no tabs any more: the account picker sits above it).
  const panel = page.getByRole("main");
  await panel.getByRole("region", { name: "Venus test tokens" }).getByRole("button", { name: /^Get 100 USDC/ }).click();
  await confirmSheet(page);
  const act = panel.getByRole("region", { name: "Lend and borrow" });
  await act.getByRole("radiogroup", { name: "Market" }).getByRole("radio", { name: "USDC", exact: true }).click();
  await act.getByRole("textbox", { name: "Supply amount in USDC" }).fill("80");
  await act.getByRole("button", { name: "Supply 80 USDC" }).click();
  await confirmSheet(page);
  await expect(page.getByRole("main").locator(".prNotice").filter({ hasText: /Supplied 80 USDC/ })).toBeVisible();

  // Home reads the platforms again each time it opens (the core keeps a read for a few seconds).
  const row = page.getByRole("region", { name: "On platforms" }).getByRole("button", { name: /Venus · / }).first();
  await expect(async () => {
    await nav(page, "Activity").click();
    await nav(page, "Home").click();
    await expect(row).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 40_000 });
  await row.click();
  await expect(page.getByRole("heading", { level: 1, name: "Venus" })).toBeVisible();
});
