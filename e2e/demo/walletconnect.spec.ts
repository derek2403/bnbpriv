import { confirmSheet, expect, nav, openWallet, test } from "../support/fixtures";

test("WalletConnect offline peer: decline, connect, verify a local signature, disconnect, connect with an own account", async ({ page }) => {
  const external: string[] = [];
  page.on("websocket", ws => external.push(new URL(ws.url()).hostname));
  await openWallet(page);
  await nav(page, "Profile").click();
  const card = page.getByRole("region", { name: "WalletConnect" });
  const start = card.getByRole("button", { name: "Try demo" });
  const proposal = page.getByRole("dialog", { name: "Connect to this app?" });
  await start.click();
  await expect(proposal).toContainText("https://demo.example");
  await proposal.getByRole("button", { name: "Reject" }).click();
  await expect(card).toContainText("Request declined.");
  await card.getByRole("button", { name: "Stop" }).click();
  await start.click();
  // A new account for the app by default: it sees only that address, funded on the Accounts page.
  await expect(proposal.getByRole("combobox", { name: "Account" })).toHaveValue("new");
  await expect(proposal).toContainText("never your main account");
  await expect(proposal).toContainText("Accounts page");
  await proposal.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(card).toContainText("Connected with a new account.");
  const address = await card.locator("code").innerText();
  expect(address).toMatch(/^0x[0-9a-f]{40}$/i);
  const message = page.getByRole("dialog", { name: "Review message" });
  await expect(message).toContainText(address);
  await message.getByRole("button", { name: "Continue" }).click();
  await confirmSheet(page);
  await expect(card).toContainText("Sample signature verified locally.");
  await card.getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect(card.locator("code")).toHaveCount(0);
  await card.getByRole("button", { name: "Stop" }).click();
  await expect(start).toBeVisible();

  // Again, with one of the user's own accounts picked instead of a new one: the app sees that account's address.
  await start.click();
  const pick = proposal.getByRole("combobox", { name: "Account" });
  await expect(pick).toHaveValue("new");
  const own = await pick.locator("option").nth(1).getAttribute("value");
  expect(own).toMatch(/^\d+:0x[0-9a-f]{40}$/i);
  await pick.selectOption(own!);
  await expect(proposal).toContainText("links that activity together");
  await proposal.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(card).toContainText("Connected with your account.");
  expect((await card.locator("code").innerText()).toLowerCase()).toBe(own!.split(":")[1]!.toLowerCase());
  expect((await card.locator("code").innerText()).toLowerCase()).not.toBe(address.toLowerCase());
  await page.getByRole("dialog", { name: "Review message" }).getByRole("button", { name: "Reject" }).click();
  await card.getByRole("button", { name: "Stop" }).click();
  await expect(start).toBeVisible();
  expect(external).toEqual([]);
});
