// One fresh wallet, live on BNB testnet: the Nym tunnel comes up, the Network panel's self-test passes (IP comparison
// and the direct-request block), the faucet fills the private balance, and a private send of 1 USDC goes out after
// its confirmation sheet. Opt-in (npm run test:e2e:live): it spends faucet funds (one claim per address per 24 h; a
// new wallet each run) and takes several minutes. Each step may take up to 10 minutes.
//
// SNAP_NETWORK_MODE=balanced|maximum|fast picks the network mode (localStorage "snap-network-mode", set before the
// first load; default balanced). Balanced opens the tunnel in the background after Home's first balance; Fast has no
// tunnel, so its tunnel and self-test steps are skipped. Outside Fast, the panel's counts must show no account
// request sent direct.
import { type Page } from "@playwright/test";

import { chooseUsdc, confirmSheet, expect, nav, PASSCODE, test } from "../support/fixtures";

const TO = "0x000000000000000000000000000000000000dEaD";
const STEP = 10 * 60_000;
const MODE = process.env.SNAP_NETWORK_MODE ?? "balanced";
if (!["balanced", "maximum", "fast"].includes(MODE)) throw new Error(`SNAP_NETWORK_MODE must be balanced, maximum or fast, not ${MODE}`);

test.use({ coreMode: "keep", guardHosts: false, fakeQuotes: false });
test.describe.configure({ mode: "serial", retries: 0 });

async function createWallet(page: Page) {
  await page.getByRole("button", { name: "Create a new wallet" }).click();
  await page.getByLabel("Passcode", { exact: true }).fill(PASSCODE);
  await page.getByLabel("Type it again").fill(PASSCODE);
  await page.getByRole("button", { name: "Create wallet" }).click();
  await page.getByRole("button", { name: /Tap to reveal/ }).click({ timeout: STEP });
  const words = (await page.locator(".obWords li").allInnerTexts()).map((t) => t.replace(/^\d+\s*/, "").trim());
  await page.getByRole("checkbox", { name: /I wrote these 12 words down/ }).check();
  await page.getByRole("button", { name: "Continue" }).click();
  const asked = page.getByRole("textbox", { name: /^Word \d+$/ });
  await expect(asked).toHaveCount(3);
  for (let i = 0; i < 3; i++) {
    const label = await asked.nth(i).evaluate((el) => el.closest("label")!.textContent!);
    await asked.nth(i).fill(words[Number(label.match(/\d+/)![0]) - 1]!);
  }
  await page.getByRole("button", { name: "Finish" }).click();
  await expect(page.getByText("Total balance")).toBeVisible({ timeout: STEP });
}

/** The private USDC amount on Home's assets list (0 until it loads). */
async function privateUsdc(page: Page): Promise<number> {
  const row = page.getByRole("region", { name: "Assets" }).getByRole("button", { name: /^USD Coin [\d,.]+ USDC$/ });
  if (!(await row.count())) return 0;
  const name = (await row.first().getAttribute("aria-label")) ?? (await row.first().innerText());
  return Number(name.replace(/^USD Coin\s+/, "").replace(/\s*USDC$/, "").replace(/,/g, "")) || 0;
}

test("live: tunnel, self-test, faucet and a private send through Nym", async ({ page }, testInfo) => {
  const timed = async (name: string, body: () => Promise<void>) => {
    const t0 = Date.now();
    await test.step(name, body, { timeout: STEP });
    testInfo.annotations.push({ type: "step time", description: `${name}: ${((Date.now() - t0) / 1000).toFixed(1)} s` });
  };

  testInfo.annotations.push({ type: "network mode", description: MODE });
  await page.addInitScript((mode) => localStorage.setItem("snap-network-mode", mode), MODE);

  await timed("create a wallet", async () => {
    await page.goto("/");
    await expect(page.getByText("Runs on BNB testnet. Test tokens only, no real money.")).toBeVisible();
    await createWallet(page);
  });

  if (MODE !== "fast")
    await timed("tunnel ready", async () => {
    // A failed tunnel makes the app reload itself (up to 3 page loads); the wallet stays unlocked, on Home.
    const panel = page.locator(".nymPanel");
    await expect
      .poll(
        async () => {
          if (!(await panel.isVisible())) {
            if (await nav(page, "Profile").isVisible()) await nav(page, "Profile").click();
            return "not on Profile yet";
          }
          return ((await panel.locator(".nymState").textContent().catch(() => null)) ?? "no state").trim();
        },
        { timeout: STEP, intervals: [2000] },
      )
      .toBe("Connected");
    await expect(panel.getByText(/^Ready in [\d.]+ s/)).toBeVisible();
    testInfo.annotations.push({ type: "exit IP", description: await panel.locator(".nymValue").first().innerText() });
  });

  if (MODE !== "fast")
    await timed("network self-test", async () => {
    const panel = page.locator(".nymPanel");
    await panel.getByRole("button", { name: "Run", exact: true }).click();
    const checks = panel.locator(".nymChecks");
    await expect(checks.getByRole("listitem").filter({ hasText: "IP comparison" })).toContainText("Passed", { timeout: STEP });
    await expect(checks.getByRole("listitem").filter({ hasText: "Direct request blocked" })).toContainText("Passed", { timeout: STEP });
    await expect(panel.locator(".nymRow").filter({ hasText: "Without the mixnet" })).toContainText("Blocked");
  });

  await timed("faucet", async () => {
    await nav(page, "Home").click();
    // Live, Home's Buy is the test-token faucet, and says so.
    await page.getByRole("button", { name: "Get test tokens", exact: true }).first().click();
    const dialog = page.getByRole("dialog", { name: "Get test tokens" });
    await dialog.getByRole("button", { name: "Get test tokens" }).click({ timeout: STEP });
    await expect(dialog.getByText("They're in your private balance. Only you can see the amounts.")).toBeVisible({ timeout: STEP });
    await dialog.getByRole("button", { name: "Close" }).click();
    // The private balance shows the tokens once they decrypt (Home refreshes every 45 s).
    await expect.poll(() => privateUsdc(page), { timeout: STEP, intervals: [5000] }).toBeGreaterThanOrEqual(1);
  });

  await timed("private send of 1 USDC", async () => {
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.getByRole("button", { name: "Select address" }).click();
    await page.getByRole("textbox", { name: "Recipient: a contact's name or an address" }).fill(TO);
    await page.getByRole("button", { name: "Use this address" }).click();
    await chooseUsdc(page); // the live project's expect timeout is a whole step
    await page.getByRole("textbox", { name: "Amount" }).fill("1");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await confirmSheet(page, "Send 1 USDC");
    const done = page.getByRole("main").getByRole("status").filter({ has: page.getByRole("heading", { name: "Sent 1 USDC" }) });
    await expect(done).toBeVisible({ timeout: STEP });
    await expect(done.getByText(TO)).toBeVisible();
  });

  await timed("route counts", async () => {
    await nav(page, "Profile").click();
    const counts = page.locator(".nymPanel .netModeCounts");
    testInfo.annotations.push({ type: "route counts", description: await counts.locator("p").first().innerText() });
    // Accounts × Direct: never above 0 outside Fast.
    const accountsDirect = Number(await counts.getByRole("row", { name: /^Accounts/ }).getByRole("cell").nth(1).innerText());
    if (MODE !== "fast") expect(accountsDirect).toBe(0);
  });
});
