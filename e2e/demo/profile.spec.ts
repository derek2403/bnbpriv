// Profile: account settings (read access, approvals, spending limits), creating an account, the address book, and
// Security (auto-lock, lock now, the recovery phrase behind the passcode, removing the wallet).
import { type Page } from "@playwright/test";

import {
  alertIn,
  cancelSheet,
  chooseUsdc,
  confirmSheet,
  expect,
  nav,
  openWallet,
  PASSCODE,
  PHRASE,
  RECIPIENT,
  RECIPIENT_TYPO,
  sheetsShown,
  test,
  walletLoaded,
} from "../support/fixtures";

const settingsDialog = (page: Page) => page.getByRole("dialog", { name: "Account settings" });

async function openSettings(page: Page, account: string) {
  await page.getByRole("button", { name: `Settings for ${account}` }).click();
  await expect(settingsDialog(page)).toBeVisible();
  return settingsDialog(page);
}

test.beforeEach(async ({ page }) => {
  await openWallet(page);
  await nav(page, "Profile").click();
  await expect(page.getByRole("heading", { level: 1, name: "Profile" })).toBeVisible();
});

test.describe("account settings", () => {
  test("read access: give an accountant access, then revoke it", async ({ page }) => {
    const dialog = await openSettings(page, "Main account");
    const give = dialog.getByRole("button", { name: "Give access" });
    await expect(give).toBeDisabled();
    await dialog.getByRole("textbox", { name: "Accountant's address" }).fill(RECIPIENT);
    await dialog.getByRole("combobox", { name: "For how long" }).selectOption({ label: "7 days" });
    await give.click();
    await confirmSheet(page);
    const grant = dialog.locator(".asItem").filter({ hasText: /0x7099.*until/ });
    await expect(grant).toBeVisible();
    await grant.getByRole("button", { name: "Revoke" }).click();
    await confirmSheet(page);
    await expect(dialog.getByText("Access ended.")).toBeVisible();
    await expect(grant).toHaveCount(0);
  });

  test("approvals: an account's approval is revoked", async ({ page }) => {
    const dialog = await openSettings(page, "Aster perps");
    const approval = dialog.locator(".asItem").filter({ hasText: "Aster router" });
    await expect(approval).toContainText("USDC · Unlimited");
    await approval.getByRole("button", { name: "Revoke" }).click();
    await confirmSheet(page);
    await expect(approval).toHaveCount(0);
    const section = dialog.locator("section").filter({ has: page.getByRole("heading", { name: "Approvals", exact: true }) });
    await expect(section.getByText("None.", { exact: true })).toBeVisible();
  });

  test("spending limits: a per-transaction limit stops a bigger send before any sheet", async ({ page }) => {
    const dialog = await openSettings(page, "Main account");
    const toggle = dialog.getByRole("switch", { name: "Per transaction limit" });
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    const amount = dialog.getByRole("textbox", { name: "Per transaction", exact: true });
    await expect(amount).toHaveValue("500");
    await amount.fill("5");
    await amount.press("Enter");
    await dialog.getByRole("button", { name: "Close" }).click();

    await nav(page, "Home").click();
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.getByRole("button", { name: "Select address" }).click();
    await page.getByRole("textbox", { name: "Recipient: a contact's name or an address" }).fill(RECIPIENT);
    await page.getByRole("button", { name: "Use this address" }).click();
    await chooseUsdc(page);
    await page.getByRole("textbox", { name: "Amount" }).fill("10");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(alertIn(page)).toHaveText(/^That's over your limit of \$5(\.00)? per transaction\. Change it in Profile\.$/);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(await sheetsShown(page)).toEqual([]);
    // Under the limit, the send goes on to the sheet as usual.
    await page.getByRole("textbox", { name: "Amount" }).fill("4");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await cancelSheet(page);
    expect(await sheetsShown(page)).toEqual(["Send 4 USDC"]);
  });
});

test("Create account opens the Accounts page, and the new account appears under the main account", async ({ page }) => {
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Accounts" })).toBeVisible();
  await page.getByRole("textbox", { name: "Account name" }).fill("Savings");
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Created Savings. Add funds to start using it." })).toBeVisible();
  await nav(page, "Profile").click();
  await expect(page.getByRole("button", { name: /^S Savings Account · not linked to you/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Settings for Savings" })).toBeVisible();
});

test("address book: add (a typo refused), rename, delete", async ({ page }) => {
  const card = page.locator(".abCard");
  await card.getByRole("button", { name: "Add contact" }).click();
  await card.getByRole("textbox", { name: "Contact name" }).fill("Bob");
  const address = card.getByRole("textbox", { name: "Contact address" });
  const save = card.getByRole("button", { name: "Save" });
  await address.fill(RECIPIENT_TYPO);
  await expect(card.getByText("This address has a typo: its capital letters don't match. Check it and paste it again.")).toBeVisible();
  await expect(save).toBeDisabled();
  await address.fill(RECIPIENT);
  await save.click();
  await expect(card.getByText("Bob", { exact: true })).toBeVisible();

  await card.getByRole("button", { name: "Rename Bob" }).click();
  await card.getByRole("textbox", { name: "New name for Bob" }).fill("Robert");
  await card.getByRole("button", { name: "Save" }).click();
  await expect(card.getByText("Robert", { exact: true })).toBeVisible();
  await expect(card.getByText("Bob", { exact: true })).toHaveCount(0);

  // Kept on this device: still there after a reload.
  await page.reload();
  await walletLoaded(page);
  await nav(page, "Profile").click();
  await expect(card.getByText("Robert", { exact: true })).toBeVisible();

  await card.getByRole("button", { name: "Delete Robert" }).click();
  await card.getByRole("button", { name: "Keep" }).click();
  await expect(card.getByText("Robert", { exact: true })).toBeVisible();
  await card.getByRole("button", { name: "Delete Robert" }).click();
  await card.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(card.getByText("Robert", { exact: true })).toHaveCount(0);
});

test.describe("security", () => {
  test("auto-lock 'Every time': a reload asks for the passcode", async ({ page }) => {
    const choice = page.getByRole("combobox", { name: "Ask for passcode" });
    await expect(choice).toHaveValue("15");
    await choice.selectOption({ label: "Every time" });
    await expect(page.getByText("Every time you open the wallet")).toBeVisible();
    await page.reload();
    await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
    // Back to the default, which keeps the tab unlocked across a reload.
    await page.getByLabel("Passcode").fill(PASSCODE);
    await page.getByRole("button", { name: "Unlock" }).click();
    await walletLoaded(page);
    await nav(page, "Profile").click();
    await page.getByRole("combobox", { name: "Ask for passcode" }).selectOption({ label: "After 15 minutes" });
    await page.reload();
    await walletLoaded(page);
  });

  test("lock now returns to the passcode screen", async ({ page }) => {
    await page.getByRole("button", { name: /^Lock wallet now/ }).click();
    await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  });

  test("the recovery phrase shows only after the passcode", async ({ page }) => {
    await page.getByRole("button", { name: /^Recovery phrase/ }).click();
    const dialog = page.getByRole("dialog", { name: "Recovery phrase" });
    await expect(dialog.getByRole("listitem")).toHaveCount(0);
    await dialog.getByLabel("Passcode").fill("wrong-passcode");
    await dialog.getByRole("button", { name: "Show phrase" }).click();
    await expect(dialog.getByText("That passcode isn't right.")).toBeVisible();
    await expect(dialog.getByRole("listitem")).toHaveCount(0);
    await dialog.getByLabel("Passcode").fill(PASSCODE);
    await dialog.getByRole("button", { name: "Show phrase" }).click();
    await expect(dialog.getByRole("listitem")).toHaveCount(12);
    const words = (await dialog.getByRole("listitem").allInnerTexts()).map((t) => t.replace(/^\d+\s*/, "").trim());
    expect(words.join(" ")).toBe(PHRASE);
  });

  test("remove the wallet from this device", async ({ page }) => {
    await page.getByRole("button", { name: "Remove wallet from this device" }).click();
    const dialog = page.getByRole("dialog", { name: "Remove wallet" });
    const remove = dialog.getByRole("button", { name: "Remove from this device" });
    await expect(remove).toBeDisabled();
    await dialog.getByRole("checkbox", { name: "My recovery phrase is written down" }).check();
    await remove.click();
    await expect(page.getByRole("heading", { name: "A private wallet for BNB Chain" })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("heading", { name: "A private wallet for BNB Chain" })).toBeVisible();
    expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("snap-wallet:")))).toEqual([]);
  });
});
