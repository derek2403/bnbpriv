// Send: the recipient list (contacts, a checksum typo refused), the amount, and the confirmation sheet: Cancel sends
// nothing and says so, Confirm sends, and only one sheet is ever shown for one send.
import { type Page } from "@playwright/test";

import {
  alertIn,
  amountIn,
  cancelSheet,
  chooseUsdc,
  confirmSheet,
  expect,
  nav,
  openWallet,
  PASSCODE,
  RECIPIENT,
  RECIPIENT_TYPO,
  sheet,
  sheetsShown,
  statusIn,
  test,
} from "../support/fixtures";

const recipientField = (page: Page) => page.getByRole("textbox", { name: "Recipient: a contact's name or an address" });
/** The USDC balance shown on the form, e.g. "2,450.25". */
const usdcBalance = (page: Page) => page.getByRole("button", { name: /^Balance .* USDC\. Use all of it$/ });

async function openSend(page: Page) {
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Send" })).toBeVisible();
}

/** Activity's rows for a 1 USDC send to RECIPIENT, once the list has loaded from the core (it has sample rows). */
async function sendsInActivity(page: Page) {
  await nav(page, "Activity").click();
  const rows = page.locator(".actRow");
  await expect(rows.first()).toBeVisible();
  return rows.filter({ hasText: "Sent 1 USDC" }).filter({ hasText: "0x7099…79C8" });
}

async function fillSend(page: Page, amount: string) {
  await page.getByRole("button", { name: "Select address" }).click();
  await recipientField(page).fill(RECIPIENT);
  await page.getByRole("button", { name: "Use this address" }).click();
  await chooseUsdc(page);
  await page.getByRole("textbox", { name: "Amount" }).fill(amount);
}

test.beforeEach(async ({ page }, testInfo) => {
  if (testInfo.tags.includes("@unlock")) return;
  await openWallet(page);
  await openSend(page);
});

// Right after unlocking, the sample accounts the demo shows first are replaced by the core's. The page's clock is
// held between the two, so the form is filled in before the core's accounts arrive, every time.
test("what's typed right after unlocking survives the accounts loading", { tag: "@unlock" }, async ({ page }) => {
  await page.clock.install();
  await page.goto("/");
  await page.getByLabel("Passcode").fill(PASSCODE);
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000);
  await page.getByRole("button", { name: "Unlock" }).click();
  await expect(page.getByText("Total balance")).toBeVisible();
  await openSend(page);
  await page.getByRole("button", { name: "Select address" }).click();
  await recipientField(page).fill(RECIPIENT);
  await page.getByRole("button", { name: "Use this address" }).click();
  await page.getByRole("textbox", { name: "Amount" }).fill("1");
  // The core's accounts haven't loaded yet: a sample account has no balances to send from.
  const token = page.getByRole("button", { name: /^Token: / });
  await expect(token).toHaveAccessibleName("Token: loading. Change");

  await page.clock.resume();
  await expect(token).not.toHaveAccessibleName("Token: loading. Change");
  await expect(page.getByRole("button", { name: RECIPIENT })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Amount" })).toHaveValue("1");
});

test("a checksum typo is refused; a good address can be saved as a contact and picked by name", async ({ page }) => {
  await page.getByRole("button", { name: "Select address" }).click();
  await expect(page.getByRole("heading", { name: "Select address" })).toBeVisible();
  const field = recipientField(page);
  const use = page.getByRole("button", { name: "Use this address" });

  await field.fill(RECIPIENT_TYPO);
  await expect(alertIn(page)).toHaveText("This address has a typo: its capital letters don't match. Check it and paste it again.");
  await expect(field).toHaveAttribute("aria-invalid", "true");
  await expect(use).toBeDisabled();

  await field.fill("0x1234");
  await expect(alertIn(page)).toContainText("Enter a full address (0x and 40 characters)");

  await field.fill(RECIPIENT);
  await expect(alertIn(page)).toHaveCount(0);
  await expect(use).toBeEnabled();
  await page.getByRole("button", { name: "Save as contact" }).click();
  await page.getByRole("textbox", { name: "Contact name" }).fill("Alice");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved as Alice")).toBeVisible();

  // The contact is found by name in the same list.
  await field.fill("ali");
  await expect(page.getByRole("heading", { name: "Contacts" })).toBeVisible();
  await page.getByRole("button", { name: /^Alice 0x7099/ }).click();
  // Back on the form (the list is gone), the recipient shows by name.
  await expect(field).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1, name: "Send" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Alice 0x7099…79C8" })).toBeVisible();
});

test("Cancel in the confirmation sheet sends nothing and says so", async ({ page }) => {
  await fillSend(page, "1");
  const before = await usdcBalance(page).innerText();
  await page.getByRole("button", { name: "Send", exact: true }).click();

  const s = sheet(page);
  await expect(s.getByRole("heading", { level: 2 })).toHaveText("Send 1 USDC");
  await expect(s.getByRole("definition").filter({ hasText: RECIPIENT }).first()).toBeVisible();
  await expect(s.getByText("The amount: only you and the recipient can read it")).toBeVisible();
  await cancelSheet(page);

  await expect(statusIn(page)).toHaveText("Cancelled. Nothing was sent.");
  await expect(page.getByRole("heading", { name: /^Sent / })).toHaveCount(0);
  // The form is ready to try again.
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
  await expect(page.getByRole("textbox", { name: "Amount" })).toHaveValue("1");
  await expect(usdcBalance(page)).toHaveText(before);
  // Nothing reached the core: no send in Activity (the Confirm test shows one appears after a send).
  await page.getByRole("button", { name: "Back" }).click();
  await expect(await sendsInActivity(page)).toHaveCount(0);
});

test("Confirm sends, through exactly one sheet", async ({ page }) => {
  await fillSend(page, "1");
  const before = amountIn(await usdcBalance(page).innerText());
  await page.getByRole("button", { name: "Send", exact: true }).click();

  // Confirm only works after a moment, so a double tap on Send can't confirm unseen.
  await expect(sheet(page).getByRole("button", { name: "Confirm", exact: true })).toBeDisabled();
  await expect(page.getByRole("heading", { name: "Sending 1 USDC" })).toHaveCount(0);
  await confirmSheet(page, "Send 1 USDC");

  // While it sends, the terminal shows the end of the address it goes to; then the ticket does.
  await expect(page.getByRole("heading", { name: "Sending 1 USDC" })).toBeVisible();
  await expect(page.locator(".snmEnd")).toHaveText("…dc79C8");
  const done = statusIn(page).filter({ has: page.getByRole("heading", { name: "Sent 1 USDC" }) });
  await expect(done).toBeVisible();
  await expect(done.getByText(RECIPIENT)).toBeVisible();
  await expect(done.getByText("…dc79C8")).toBeVisible();
  await expect(done.getByText("This is the demo wallet, so no real funds moved.")).toBeVisible();
  // The send has finished, and only one sheet came up for it.
  expect(await sheetsShown(page)).toEqual(["Send 1 USDC"]);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await done.getByRole("button", { name: "Done" }).click();
  await expect(await sendsInActivity(page)).toHaveCount(1);
  // The amount left the private balance (a new form shows the last balance Home loaded, then the core's).
  await nav(page, "Home").click();
  await openSend(page);
  await chooseUsdc(page);
  await expect.poll(async () => amountIn(await usdcBalance(page).innerText())).toBeCloseTo(before - 1, 6);
});

test("more than the balance is refused before any sheet", async ({ page }) => {
  await fillSend(page, "999999");
  await expect(alertIn(page)).toHaveText("Not enough USDC in this account");
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
  await page.getByRole("textbox", { name: "Amount" }).fill("1");
  await expect(alertIn(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
});
