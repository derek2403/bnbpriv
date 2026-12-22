// Receive (address QR, private one-time address, payment request with QR and link) and paying a request link, both
// opened in the address bar and pasted into Send's recipient field.
import { type Page } from "@playwright/test";

import { alertIn, confirmSheet, expect, MAIN_ADDRESS, openWallet, sheetsShown, statusIn, test } from "../support/fixtures";

async function openReceive(page: Page) {
  await page.getByRole("button", { name: "Receive", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Receive" })).toBeVisible();
}

/** Makes a payment request on Receive > Request and returns its link. */
async function createRequest(page: Page, amount: string, note: string, privately = true) {
  await page.getByRole("tab", { name: "Request" }).click();
  await page.getByRole("textbox", { name: "Amount" }).fill(amount);
  await page.getByRole("textbox", { name: "Note (optional)" }).fill(note);
  const priv = page.getByRole("switch", { name: /^Private receive/ });
  if ((await priv.getAttribute("aria-checked")) !== String(privately)) await priv.click();
  await page.getByRole("button", { name: "Create request" }).click();
  // A normal request is an on-chain transaction, so it goes through the sheet; a private one is off-chain.
  if (!privately) await confirmSheet(page, `Request ${amount} USDC`);
  const result = statusIn(page).filter({ has: page.getByRole("heading", { name: `${amount} USDC` }) });
  await expect(result).toBeVisible();
  await expect(result.getByRole("img", { name: "QR code of the payment link" })).toBeVisible();
  const link = await result.locator(".reqLinkText").innerText();
  expect(link).toMatch(new RegExp(`^${new URL(page.url()).origin}/#snap`));
  return link;
}

test.beforeEach(async ({ page }) => {
  await openWallet(page);
  await openReceive(page);
});

test("address tab: the main address with its QR code and Copy", async ({ page }) => {
  await expect(page.getByRole("tab", { name: "Address" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("img", { name: "QR code of your address" })).toBeVisible();
  await expect(page.getByText(MAIN_ADDRESS, { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Copy address" }).click();
  await expect(page.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(MAIN_ADDRESS);
});

test("private tab: a new one-time address, with its QR code", async ({ page }) => {
  await page.getByRole("tab", { name: "Private" }).click();
  await page.getByRole("textbox", { name: /^Label for the new address/ }).fill("From Bob");
  await page.getByRole("button", { name: "New one-time address" }).click();
  const item = page.getByRole("listitem").filter({ has: page.getByRole("button", { name: /^From Bob 0x/ }) });
  await expect(item).toBeVisible();
  await expect(item.getByRole("button", { name: /^From Bob/ })).toContainText("Waiting");
  await expect(item.getByRole("img", { name: "QR code of the one-time address" })).toBeVisible();
  const address = await item.getByText(/^0x[0-9a-fA-F]{40}$/).innerText();
  // A fresh address, never the main one.
  expect(address.toLowerCase()).not.toBe(MAIN_ADDRESS.toLowerCase());
});

test("request tab: a private request with a QR code and a link, listed under Your requests", async ({ page }) => {
  await createRequest(page, "12.5", "Dinner");
  const result = statusIn(page).filter({ has: page.getByRole("heading", { name: "12.5 USDC" }) });
  await expect(result.getByText("“Dinner”")).toBeVisible();
  await expect(result.getByText("Pays a one-time address, so the payer never learns your main address.")).toBeVisible();
  await expect(page.getByRole("region", { name: "Your requests" }).getByRole("listitem")).toHaveCount(1);
});

test("pay a request link opened in the address bar", async ({ page }) => {
  const link = await createRequest(page, "7", "Lunch");
  // Same document: the demo keeps requests in memory, so the link only opens until a reload.
  await page.goto(link);
  await expect(page.getByRole("heading", { level: 1, name: "Pay request" })).toBeVisible();
  // The link is taken out of the address bar, so a reload can't pay twice.
  await expect(page).not.toHaveURL(/#snap/);
  await expect(page.getByText("7 USDC", { exact: true })).toBeVisible();
  await expect(page.getByText("“Lunch”")).toBeVisible();
  await page.getByRole("button", { name: "Pay 7 USDC" }).click();
  await confirmSheet(page);
  await expect(statusIn(page).getByRole("heading", { level: 1, name: "Paid 7 USDC" })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // A private request is off-chain, so paying it was the only sheet.
  expect(await sheetsShown(page)).toHaveLength(1);
});

test("pay a request link pasted into Send's recipient field", async ({ page }) => {
  const link = await createRequest(page, "3", "Coffee", false);
  await page.getByRole("button", { name: "Back" }).click();
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.getByRole("button", { name: "Select address" }).click();
  await page.getByRole("textbox", { name: "Recipient: a contact's name or an address" }).fill(link);
  await expect(page.getByText("A payment request. Open it to see what it asks for before you pay.")).toBeVisible();
  await expect(alertIn(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Open payment request" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Pay request" })).toBeVisible();
  await expect(page.getByText("“Coffee”")).toBeVisible();
  await page.getByRole("button", { name: "Pay 3 USDC" }).click();
  await confirmSheet(page);
  await expect(statusIn(page).getByRole("heading", { level: 1, name: "Paid 3 USDC" })).toBeVisible();
  // One sheet to create the on-chain request, one to pay it.
  expect(await sheetsShown(page)).toEqual(["Request 3 USDC", expect.any(String)]);
});
