import { test, expect, openWallet, PASSCODE } from "../support/fixtures";

test("Dr. SNAP keeps the view lock independent from wallet and provider authorization", async ({ page }) => {
  const calls: string[] = [];
  await page.route("**/api/agent", async (route) => {
    const body = route.request().postDataJSON();
    calls.push(body.provider + " " + body.action);
    await route.fulfill({ json: body.action === "status" ? { ready: true } : { reply: "Test response" } });
  });
  await openWallet(page);
  const mode = page.getByRole("switch", { name: "Agent Mode" });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const input = page.getByLabel("Ask Dr. SNAP");
  await mode.click();
  await expect(input).toBeVisible();
  await expect(button("Get quote")).toBeHidden();
  await expect(button("Home")).toBeHidden();
  await button("Choose agent").click();
  await button("Claude Code").click();
  await button("Use Claude Code").click();
  await expect(page.getByText("Claude Code is ready.")).toBeVisible();
  await input.fill("Explain a market order");
  await button("Send").click();
  await expect(page.getByText("Test response")).toBeVisible();
  await input.fill("quote 5 USDC");
  await button("Send").click();
  await expect(page.getByRole("heading", { name: /Minimum.*BNB/ })).toBeVisible();
  expect(calls).toEqual(["claude status", "claude ask"]);
  await button("Wallet").click();
  await expect(mode).toBeChecked();
  await button("Dr. SNAP").click();
  await button("Lock view").click();
  await expect(button("Wallet")).toBeDisabled();
  // Simulate opening a new tab without a remembered unlock token.
  await page.evaluate(() => sessionStorage.clear());
  await page.reload();
  await page.getByLabel("Passcode").fill(PASSCODE);
  await button("Unlock").click();
  await expect(button("Unlock view")).toBeVisible();
  await expect(page.getByText("How can I help?")).toBeVisible();
  await input.fill("Anything new?");
  await button("Send").click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await button("Close").click();
  expect(calls).toEqual(["claude status", "claude ask"]);
  await mode.click();
  await expect(mode).not.toBeChecked();
  await expect(button("Home")).toBeVisible();
});
