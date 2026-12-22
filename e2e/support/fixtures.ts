// Shared fixtures for the demo journeys: demo mode before the page loads, fixed prices instead of the live quotes
// route, no requests off this machine, and a check that no page error happened during the test.
import { test as base, expect, type Locator, type Page } from "@playwright/test";

/** The Hardhat test phrase: a well-known, empty wallet. Its main address is below. */
export const PHRASE = "test test test test test test test test test test test junk";
export const MAIN_ADDRESS = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
export const PASSCODE = "e2e-passcode-1";
/** A checksummed address to send to (Hardhat account #1), and the same with one letter's case flipped. */
export const RECIPIENT = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
export const RECIPIENT_TYPO = "0x70997970c51812dc3A010C7d01b50e0d17dc79C8";

/** Fixed prices for /api/quotes, which otherwise asks Binance and Yahoo on every poll. */
function quotes() {
  const time = Math.floor(Date.now() / 1000);
  const q = (price: number, change: number, source = "Binance") => ({
    price,
    change,
    time,
    currency: "USD",
    source,
    spark: Array.from({ length: 24 }, (_, i) => price * (1 + (change / 100) * (i / 23))),
    span: 1,
    open: true,
  });
  return {
    ETH: q(3412, -0.6),
    BTC: q(97350, 1.8),
    BNB: q(620.4, 0.9),
    SOL: q(190, 2.1),
    PAXG: q(2650, 0.1),
    PEPE: q(0.00002, -1.2),
    SHIB: q(0.00002, 0.4),
    NVDA: q(141.25, 2.4, "Yahoo Finance"),
    TSLA: q(248.9, -3.1, "Yahoo Finance"),
    USDT: q(1, 0, "Yahoo Finance"),
    USDC: q(1, 0, "Yahoo Finance"),
    UUUU: q(7.5, 1, "Yahoo Finance"),
  };
}

export interface Problems {
  pageErrors: string[];
  /** Requests the page tried to send to another host (demo mode makes none). */
  offHost: string[];
}

interface Options {
  /** "demo" (default) sets localStorage 'snap-core-mode' before the first load; "keep" leaves storage alone. */
  coreMode: "demo" | "keep";
  /** Abort and record requests to other hosts. Off where a test needs them (the reconnect test aborts its own). */
  guardHosts: boolean;
  /** Serve fixed prices for /api/quotes (the live suite turns it off). */
  fakeQuotes: boolean;
}

export const test = base.extend<Options & { problems: Problems }>({
  coreMode: ["demo", { option: true }],
  guardHosts: [true, { option: true }],
  fakeQuotes: [true, { option: true }],
  problems: [
    async ({ page, coreMode, guardHosts, fakeQuotes, baseURL }, use, testInfo) => {
      const problems: Problems = { pageErrors: [], offHost: [] };
      page.on("pageerror", (e) => problems.pageErrors.push(`${e.name}: ${e.message}`));
      if (coreMode === "demo") await page.addInitScript(() => localStorage.setItem("snap-core-mode", "demo"));
      // Every confirmation sheet the page opens, by title, so a test can tell one sheet from two (see sheetsShown).
      await page.addInitScript(() => {
        const shown: string[] = ((window as unknown as { __e2eSheets: string[] }).__e2eSheets = []);
        new MutationObserver((records) => {
          for (const r of records)
            for (const n of r.addedNodes)
              if (n instanceof Element)
                for (const d of [n, ...n.querySelectorAll("dialog.cfSheet")]) if (d.matches("dialog.cfSheet")) shown.push(d.querySelector("h2")?.textContent ?? "");
        }).observe(document, { childList: true, subtree: true });
      });
      if (fakeQuotes) await page.route("**/api/quotes", (route) => route.fulfill({ json: quotes() }));
      if (guardHosts) {
        const own = new URL(baseURL!).host;
        await page.route(
          (url) => /^(https?|wss?):$/.test(url.protocol) && url.host !== own,
          (route) => {
            problems.offHost.push(route.request().url());
            return route.abort("blockedbyclient");
          },
        );
      }
      await use(problems);
      if (problems.offHost.length) await testInfo.attach("off-host requests", { body: problems.offHost.join("\n") });
      expect(problems.pageErrors, "uncaught errors on the page").toEqual([]);
      expect(problems.offHost, "requests to other hosts in demo mode").toEqual([]);
    },
    { auto: true },
  ],
});
export { expect };

/** Wide layout (sidebar) at 1100 px and up; phones get a top bar and bottom tabs. */
export const isWide = (page: Page) => (page.viewportSize()?.width ?? 0) >= 1100;

/** The confirmation sheet the core opens before anything is signed. */
export const sheet = (page: Page) => page.getByRole("dialog").filter({ has: page.getByRole("button", { name: "Confirm", exact: true }) });

/** Confirm the one open sheet (Confirm arms after 0.8 s) and check that no second sheet follows. */
export async function confirmSheet(page: Page, title?: string | RegExp) {
  const s = sheet(page);
  await expect(s).toHaveCount(1);
  if (title) await expect(s.getByRole("heading", { level: 2 })).toHaveText(title);
  const confirm = s.getByRole("button", { name: "Confirm", exact: true });
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(s).toHaveCount(0);
}

/** The titles of the confirmation sheets opened since this page loaded, in order. */
export const sheetsShown = (page: Page) => page.evaluate(() => (window as unknown as { __e2eSheets: string[] }).__e2eSheets);

export async function cancelSheet(page: Page) {
  const s = sheet(page);
  await expect(s).toHaveCount(1);
  await s.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(s).toHaveCount(0);
}

/** Opens the app with the stored demo wallet and unlocks it. */
export async function openWallet(page: Page, path = "/") {
  await page.goto(path);
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await page.getByLabel("Passcode").fill(PASSCODE);
  await page.getByRole("button", { name: "Unlock" }).click();
  await walletLoaded(page);
}

/** Main address shortened the way the header and sidebar show it. */
export const SHORT_MAIN = `${MAIN_ADDRESS.slice(0, 6)}…${MAIN_ADDRESS.slice(-4)}`;

/**
 * Home is up and the core's accounts have replaced the sample ones the demo shows first. Until then the accounts can
 * still change under a page (Send remounts when the active account's address changes), so journeys start after it.
 */
export async function walletLoaded(page: Page) {
  await expect(page.getByText("Total balance")).toBeVisible();
  await expect(page.getByRole("button", { name: SHORT_MAIN }).first()).toBeVisible();
}

/** Alerts and status lines inside the page (Next adds an empty role=alert route announcer outside main). */
export const alertIn = (page: Page) => page.getByRole("main").getByRole("alert");
export const statusIn = (page: Page) => page.getByRole("main").getByRole("status");

/** A tab in the sidebar (desktop) or the bottom bar (phone). */
export function nav(page: Page, name: "Home" | "Accounts" | "Apps" | "Activity" | "Profile"): Locator {
  return page.getByRole("navigation").getByRole("button", { name, exact: true });
}

/** Send's token picker: USDC, once the balances have loaded. */
export async function chooseUsdc(page: Page) {
  const token = page.getByRole("button", { name: /^Token: / });
  await expect(token).not.toHaveAccessibleName("Token: loading. Change");
  if ((await token.getAttribute("aria-label")) !== "Token: USDC. Change") {
    await token.click();
    await page.getByRole("button", { name: /^USDC / }).click();
  }
  await expect(token).toHaveAccessibleName("Token: USDC. Change");
}

/** A shown amount such as "2,450.25" as a number. */
export const amountIn = (text: string) => Number(text.match(/[\d,]+(\.\d+)?/)![0].replace(/,/g, ""));

/** Opens an app from the Apps gallery by its name. */
export async function openApp(page: Page, name: string) {
  await nav(page, "Apps").click();
  await page.getByRole("button", { name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\!]/g, "\\$&")}\\b`) }).click();
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
}
