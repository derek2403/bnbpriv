// Restores the demo wallet once and saves this browser's storage, so each journey starts from "Welcome back".
import { DEMO_STATE } from "../support/paths";
import { expect, PASSCODE, PHRASE, test } from "../support/fixtures";

test("restore the demo wallet", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "I already have a wallet" }).click();
  await page.getByRole("textbox", { name: "Recovery phrase" }).fill(PHRASE);
  await page.getByLabel("Passcode", { exact: true }).fill(PASSCODE);
  await page.getByLabel("Type it again").fill(PASSCODE);
  await page.getByRole("button", { name: "Restore wallet" }).click();
  await expect(page.getByText("Total balance")).toBeVisible();
  // Only localStorage is saved: the unlock token lives in sessionStorage, so every journey starts locked.
  await page.context().storageState({ path: DEMO_STATE });
});
