// The way in: create (with the recovery-phrase check), restore, unlock, and a wrong passcode.
import { expect, PASSCODE, PHRASE, SHORT_MAIN, test } from "../support/fixtures";

test.describe("new device", () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test("create a wallet: passcode, 12 words, three of them checked", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "A private wallet for BNB Chain" })).toBeVisible();
    await expect(page.getByText("Demo mode: balances shown are sample data.")).toBeVisible();
    await page.getByRole("button", { name: "Create a new wallet" }).click();

    await expect(page.getByRole("heading", { name: "Choose a passcode" })).toBeVisible();
    const create = page.getByRole("button", { name: "Create wallet" });
    await page.getByLabel("Passcode", { exact: true }).fill("short");
    await expect(page.getByText("At least 8 characters.", { exact: true })).toBeVisible();
    await page.getByLabel("Passcode", { exact: true }).fill(PASSCODE);
    await page.getByLabel("Type it again").fill(`${PASSCODE}x`);
    await expect(page.getByText("The two don't match yet.")).toBeVisible();
    await expect(create).toBeDisabled();
    await page.getByLabel("Type it again").fill(PASSCODE);
    await create.click();

    await expect(page.getByRole("heading", { name: "Your recovery phrase" })).toBeVisible();
    const cont = page.getByRole("button", { name: "Continue" });
    await expect(cont).toBeDisabled();
    await page.getByRole("button", { name: /Tap to reveal/ }).click();
    const words = (await page.locator(".obWords li").allInnerTexts()).map((t) => t.replace(/^\d+\s*/, "").trim());
    expect(words).toHaveLength(12);
    for (const w of words) expect(w).toMatch(/^[a-z]{3,8}$/);
    // A new phrase, not the test one the other journeys restore.
    expect(words.join(" ")).not.toBe(PHRASE);
    await page.getByRole("checkbox", { name: /I wrote these 12 words down/ }).check();
    await cont.click();

    await expect(page.getByRole("heading", { name: "Check your phrase" })).toBeVisible();
    const finish = page.getByRole("button", { name: "Finish" });
    const asked = page.getByRole("textbox", { name: /^Word \d+$/ });
    await expect(asked).toHaveCount(3);
    const asks: number[] = [];
    for (let i = 0; i < 3; i++) {
      const label = (await asked.nth(i).getAttribute("aria-label")) ?? (await asked.nth(i).evaluate((el) => el.closest("label")!.textContent!));
      asks.push(Number(label.match(/\d+/)![0]));
    }
    expect(new Set(asks).size).toBe(3);
    // The right words, but one of them wrong (another word of the phrase), keeps Finish off.
    for (let i = 0; i < 3; i++) await asked.nth(i).fill(words[asks[i]! - 1]!);
    await expect(finish).toBeEnabled();
    await asked.nth(1).fill(words.find((w) => w !== words[asks[1]! - 1])!);
    await expect(finish).toBeDisabled();
    await asked.nth(1).fill(words[asks[1]! - 1]!);
    await expect(finish).toBeEnabled();
    await finish.click();
    await expect(page.getByText("Total balance")).toBeVisible();
    // The wallet's address (once the core's accounts replace the samples) is the new phrase's, not the test wallet's.
    const address = page.getByRole("button", { name: /^0x[0-9a-fA-F]{4}…[0-9a-fA-F]{4}$/ }).first();
    await expect(address).toBeVisible();
    expect(await address.innerText()).not.toBe(SHORT_MAIN);
  });

  test("restore from a recovery phrase", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "I already have a wallet" }).click();
    await expect(page.getByRole("heading", { name: "Restore your wallet" })).toBeVisible();
    const phrase = page.getByRole("textbox", { name: "Recovery phrase" });
    await phrase.fill("test test test");
    await expect(page.getByText("3 words")).toBeVisible();
    await page.getByLabel("Passcode", { exact: true }).fill(PASSCODE);
    await page.getByLabel("Type it again").fill(PASSCODE);
    await page.getByRole("button", { name: "Restore wallet" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "A recovery phrase has 12 or 24 words." })).toBeVisible();

    await phrase.fill(PHRASE);
    await expect(page.getByText("12 words")).toBeVisible();
    await page.getByRole("button", { name: "Restore wallet" }).click();
    await expect(page.getByText("Total balance")).toBeVisible();
    // The restored wallet is the phrase's: its main address.
    await expect(page.getByRole("button", { name: SHORT_MAIN }).first()).toBeVisible();
  });
});

test("unlock with the passcode", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  const unlock = page.getByRole("button", { name: "Unlock" });
  await expect(unlock).toBeDisabled();
  await page.getByLabel("Passcode").fill(PASSCODE);
  await unlock.click();
  await expect(page.getByText("Total balance")).toBeVisible();
  // Remembered for this tab (auto-lock after 15 minutes): a reload stays unlocked.
  await page.reload();
  await expect(page.getByText("Total balance")).toBeVisible();
});

test("a wrong passcode is refused", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("Passcode").fill("not-the-passcode");
  await page.getByRole("button", { name: "Unlock" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "That passcode isn't right." })).toBeVisible();
  await expect(page.getByText("Total balance")).toHaveCount(0);
  // "Forgot your passcode?" offers the recovery phrase.
  await page.getByRole("button", { name: "Forgot your passcode?" }).click();
  await expect(page.getByRole("button", { name: "Restore from recovery phrase" })).toBeVisible();
});
