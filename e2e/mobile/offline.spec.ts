// The mobile PWA's service worker: with no network, a page load shows the offline page instead of the browser's
// error; back online, the wallet loads again.
import { expect, test } from "../support/fixtures";

test("offline page when the network is gone, the wallet again when it's back", async ({ page, context }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "A private wallet for BNB Chain" })).toBeVisible();
  // Wait for the worker to install (it caches the offline page) and to take control of this page.
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller)
      await new Promise<void>((resolve) => navigator.serviceWorker.addEventListener("controllerchange", () => resolve(), { once: true }));
  });

  await context.setOffline(true);
  await page.reload();
  await expect(page).toHaveTitle("Snap Wallet - Offline");
  await expect(page.getByRole("heading", { name: "You're offline." })).toBeVisible();
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
  // The cached logo shows offline too.
  await expect(page.getByRole("img", { name: "SNAP!" })).toHaveJSProperty("complete", true);
  expect(await page.getByRole("img", { name: "SNAP!" }).evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);

  await context.setOffline(false);
  // The offline page reloads itself when the browser says it's back online.
  await expect(page.getByRole("heading", { name: "A private wallet for BNB Chain" })).toBeVisible();
  await expect(page).toHaveTitle("Snap Wallet");
});
