// The reconnect bar. There is no test hook for the tunnel's state, so this runs the real live core with the Nym
// mixnet made unreachable: every request to another host is aborted and every WebSocket (the Nym gateway) closed.
// The tunnel fails, the app reloads itself to retry (3 page loads in all, counted in sessionStorage), and then the
// bar says the private connection is lost. Nothing reaches the network.
import { expect, nav, PASSCODE, test } from "../support/fixtures";

test.use({ coreMode: "keep", guardHosts: false });

test("the reconnect bar shows when the mixnet can't be reached", async ({ page, context, baseURL }) => {
  test.setTimeout(3 * 60_000);
  const own = new URL(baseURL!).host;
  const blocked: string[] = [];
  await context.route(
    (url) => url.host !== own && /^https?:$/.test(url.protocol),
    (route) => (blocked.push(new URL(route.request().url()).host), route.abort("internetdisconnected")),
  );
  await context.routeWebSocket(/.*/, (ws) => ws.close());
  // Live mode on every load (the stored demo wallet's keys work in either core).
  await page.addInitScript(() => localStorage.setItem("snap-core-mode", "live"));

  await page.goto("/");
  // The app retries by reloading; on the third page load it stops and waits for the user.
  await expect
    .poll(() => page.evaluate(() => sessionStorage.getItem("snap-nym-attempt")).catch(() => null), { timeout: 150_000, intervals: [1000] })
    .toBe("3");
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await page.getByLabel("Passcode").fill(PASSCODE);
  await page.getByRole("button", { name: "Unlock" }).click();
  await expect(page.getByText("Total balance")).toBeVisible();

  const bar = page.locator(".netBanner");
  await expect(bar.getByRole("alert")).toHaveText("Private network connection lost. Nothing goes out until it reconnects.", { timeout: 90_000 });
  await expect(bar.getByRole("button", { name: "Reconnect" })).toBeVisible();
  // Out of automatic retries, so no countdown.
  await expect(bar).not.toContainText("Reconnecting in");
  // Profile's network panel says the same, with its own Reconnect.
  await bar.getByRole("button", { name: "Not now" }).click();
  await expect(bar).toHaveCount(0);
  await nav(page, "Profile").click();
  const panel = page.locator(".nymPanel");
  await expect(panel.getByRole("button", { name: "Reconnect" })).toBeVisible();
  expect(blocked).toContain("validator.nymtech.net");
});
