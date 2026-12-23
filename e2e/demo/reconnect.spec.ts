// The reconnect bar. There is no test hook for the tunnel's state, so this runs the real live core with the Nym
// mixnet made unreachable: every request to another host is aborted and every WebSocket (the Nym gateway) closed.
// The tunnel fails, the app reloads itself to retry (counted in sessionStorage), and then the bar says it couldn't
// connect privately. Nothing reaches the network.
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
  await page.addInitScript(() => localStorage.setItem("snap-network-mode", "maximum")); // automatic reconnect reloads are Maximum's

  await page.goto("/");
  // The app retries by reloading: twice on its own, then once more because the first connection failed within
  // seconds (nym/tunnel.ts quickRetry). The page loaded after that last reload stops and waits for the user.
  await expect
    .poll(
      () =>
        page
          .evaluate(() => {
            const quick = Number(sessionStorage.getItem("snap-nym-quick-retry")) || 0;
            const attempt = (JSON.parse(sessionStorage.getItem("snap-nym-attempt") ?? "null") as { n?: number } | null)?.n ?? 1;
            return quick > 0 && performance.timeOrigin > quick && attempt >= 3;
          })
          .catch(() => false),
      { timeout: 150_000, intervals: [1000] },
    )
    .toBe(true);
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await page.getByLabel("Passcode").fill(PASSCODE);
  await page.getByRole("button", { name: "Unlock" }).click();
  await expect(page.getByText("Total balance")).toBeVisible();

  const bar = page.locator(".netBanner");
  // Never connected on this page: it couldn't connect, rather than "lost".
  await expect(bar.getByRole("alert")).toHaveText("Couldn't connect privately. Nothing was sent. It needs a new route through the mixnet.", { timeout: 90_000 });
  await expect(bar.getByRole("button", { name: "Try again" })).toBeVisible();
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
