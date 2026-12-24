// Reconnecting to the mixnet, in the page. There is no test hook for the tunnel's state, so this runs the real live
// core with the Nym mixnet made unreachable: every request to another host is aborted and every WebSocket (the Nym
// gateway) closed. Playwright's routing doesn't reach a SharedWorker, so this tab runs its own tunnel keeper
// (localStorage "snap-nym-host" = "page", the same keeper the site's shared one runs: nym/hostCore.ts, unit-tested in
// utils/test/nym-host.test.ts). The keeper tries 3 times without reloading the page, each time with a new Nym client
// in a new worker, then the bar says it couldn't reach the mixnet, with Try again, which tries 3 more times, still in
// the page. Nothing reaches the network.
import { expect, nav, PASSCODE, test } from "../support/fixtures";

test.use({ coreMode: "keep", guardHosts: false });

test("the mixnet unreachable: 3 tries in the page, then Couldn't reach the mixnet with Try again", async ({ page, context, baseURL }) => {
  test.setTimeout(4 * 60_000);
  const own = new URL(baseURL!).host;
  const blocked: string[] = [];
  await context.route(
    (url) => url.host !== own && /^https?:$/.test(url.protocol),
    (route) => (blocked.push(new URL(route.request().url()).host), route.abort("internetdisconnected")),
  );
  await context.routeWebSocket(/.*/, (ws) => ws.close());
  // Live mode (the stored demo wallet's keys work in either core), in Maximum, where everything waits for the tunnel.
  await page.addInitScript(() => localStorage.setItem("snap-core-mode", "live"));
  await page.addInitScript(() => localStorage.setItem("snap-network-mode", "maximum"));
  await page.addInitScript(() => localStorage.setItem("snap-nym-host", "page"));
  let loads = 0;
  page.on("load", () => loads++);
  let workers = 0;
  page.on("worker", () => workers++);

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await page.getByLabel("Passcode").fill(PASSCODE);
  await page.getByRole("button", { name: "Unlock" }).click();
  await expect(page.getByText("Total balance")).toBeVisible();

  const bar = page.locator(".netBanner");
  await expect(bar.getByRole("alert")).toContainText("Couldn't reach the mixnet.", { timeout: 150_000 });
  await expect(bar.getByRole("button", { name: "Try again" })).toBeVisible();
  // No "Reload to connect through another one", and no countdown to a reload.
  await expect(bar).not.toContainText("Reload");
  await expect(bar).not.toContainText("Reconnecting in");
  expect(loads, "the page never reloaded to reconnect").toBe(1);
  // A new Nym client (in a new worker) for each attempt after the first.
  expect(workers).toBeGreaterThanOrEqual(3);
  // The balance's loading line says the same, with its own Try again (no reload either).
  await expect(page.locator(".lnNote.failed").first()).toContainText("Couldn't reach the mixnet");

  // Try again: 3 more attempts in the page, saying so meanwhile, then the bar again.
  const before = workers;
  await bar.getByRole("button", { name: "Try again" }).click();
  await expect(bar.getByRole("status")).toHaveText(/Reconnecting to the mixnet…/);
  await expect(bar.getByRole("alert")).toContainText("Couldn't reach the mixnet.", { timeout: 150_000 });
  expect(loads, "Try again didn't reload the page either").toBe(1);
  expect(workers - before).toBeGreaterThanOrEqual(3);

  // Not now hides the bar; Profile's network panel keeps a Reconnect button and says why.
  await bar.getByRole("button", { name: "Not now" }).click();
  await expect(bar).toHaveCount(0);
  await nav(page, "Profile").click();
  const panel = page.locator(".nymPanel");
  await expect(panel).toContainText("Couldn't reach the mixnet.");
  await expect(panel.getByRole("button", { name: "Reconnect" })).toBeVisible();
  expect(blocked).toContain("validator.nymtech.net");
});
