// The unpacked extension in a fresh Chromium profile, with the demo wallet. The wallet page runs in a tab: it is the
// same page as the side panel, which Playwright can't drive, and the background treats both alike.
import { existsSync } from "node:fs";
import path from "node:path";
import { chromium, test as base, expect, type BrowserContext, type Page, type Worker } from "@playwright/test";

import { PASSCODE, PHRASE } from "./fixtures";

const EXTENSION = path.join(__dirname, "../../apps/ext/.output/chrome-mv3");
/** The RainbowKit test site on two ports: two origins, so two websites to the wallet. */
export const SITE_A = `http://localhost:${process.env.E2E_SITE_A_PORT ?? 3210}`;
export const SITE_B = `http://localhost:${process.env.E2E_SITE_B_PORT ?? 3211}`;
/** Written out, not imported: changing the wallet's public identity must fail these tests. */
export const NAME = "SNAP! Wallet";
export const RDNS = "xyz.snapwallet";

/** The parts of the extension API the tests ask the service worker about. */
declare const chrome: {
  action: { getBadgeText(o: object): Promise<string>; getTitle(o: object): Promise<string> };
  runtime: { getContexts(o: { contextTypes: string[] }): Promise<unknown[]> };
};

export interface Extension {
  context: BrowserContext;
  worker: Worker;
  /** Opens the wallet page: "Welcome back" once there is a wallet (a new tab is always locked). */
  openLocked(): Promise<Page>;
  unlock(wallet: Page): Promise<void>;
  /** What the toolbar icon shows. */
  icon(): Promise<{ badge: string; title: string }>;
  /** Side panels Chrome has open. */
  sidePanels(): Promise<number>;
}

export const test = base.extend<{ ext: Extension; wallet: Page }>({
  // eslint-disable-next-line no-empty-pattern
  ext: async ({}, use, testInfo) => {
    if (!existsSync(path.join(EXTENSION, "manifest.json"))) throw new Error("No extension build: run npm run build -w @snap/ext");
    const context = await chromium.launchPersistentContext(testInfo.outputPath("profile"), {
      // The full Chromium: the headless shell has no extensions.
      channel: "chromium",
      headless: !process.env.E2E_HEADED,
      viewport: { width: 1280, height: 900 },
      args: [`--disable-extensions-except=${EXTENSION}`, `--load-extension=${EXTENSION}`],
    });
    const pageErrors: string[] = [];
    context.on("weberror", (e) => pageErrors.push(String(e.error())));
    // Nothing leaves this machine: the wallet's demo prices would ask Binance and Yahoo.
    await context.route(
      (url) => /^https?:$/.test(url.protocol) && url.hostname !== "localhost",
      (route) => route.abort("blockedbyclient"),
    );
    await context.addInitScript(() => {
      if (location.protocol === "chrome-extension:") localStorage.setItem("snap-core-mode", "demo");
    });
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
    const url = `chrome-extension://${new URL(worker.url()).host}/sidepanel.html`;
    await use({
      context,
      worker,
      async openLocked() {
        const page = await context.newPage();
        await page.goto(url);
        return page;
      },
      async unlock(page) {
        await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
        await page.getByLabel("Passcode").fill(PASSCODE);
        await page.getByRole("button", { name: "Unlock" }).click();
      },
      icon: () => worker.evaluate(async () => ({ badge: await chrome.action.getBadgeText({}), title: await chrome.action.getTitle({}) })),
      sidePanels: () => worker.evaluate(async () => (await chrome.runtime.getContexts({ contextTypes: ["SIDE_PANEL"] })).length),
    });
    await context.close();
    expect(pageErrors, "uncaught errors on a page").toEqual([]);
  },
  /** The wallet, restored from the test phrase and unlocked. */
  wallet: async ({ ext }, use) => {
    const page = await ext.openLocked();
    await page.getByRole("button", { name: "I already have a wallet" }).click();
    await page.getByRole("textbox", { name: "Recovery phrase" }).fill(PHRASE);
    await page.getByLabel("Passcode", { exact: true }).fill(PASSCODE);
    await page.getByLabel("Type it again").fill(PASSCODE);
    await page.getByRole("button", { name: "Restore wallet" }).click();
    await expect(page.getByText("Total balance")).toBeVisible();
    await use(page);
  },
});
export { expect };

/** RainbowKit's row for the wallet, found by the identifier it announced. */
export const row = (site: Page) => site.getByTestId(`rk-wallet-option-${RDNS}`);

/** Clicks Connect Wallet and SNAP! Wallet in RainbowKit's list. */
export async function pickWallet(site: Page) {
  await site.getByTestId("rk-connect-button").click();
  await row(site).click();
}

/** The wallet's sheet for one website request. */
export const askSheet = (wallet: Page, title: string) => wallet.getByRole("dialog", { name: title });
export const CONNECT = "Connect to this site?";

export async function answer(wallet: Page, title: string, button: "Connect" | "Sign" | "Reject") {
  await wallet.bringToFront();
  await askSheet(wallet, title).getByRole("button", { name: button, exact: true }).click();
  await expect(askSheet(wallet, title)).toHaveCount(0);
}

/** Connects a test site and returns the address it got. */
export async function connect(site: Page, wallet: Page): Promise<string> {
  await site.bringToFront();
  await pickWallet(site);
  await answer(wallet, CONNECT, "Connect");
  await site.bringToFront();
  await expect(site.getByTestId("status")).toHaveText("connected");
  return (await site.getByTestId("address").textContent())!;
}

/** What the wallet itself answers the site, past wagmi's own memory. */
export const accountsOf = (site: Page) =>
  site.evaluate(() => (window as unknown as { ethereum: { request(a: object): Promise<string[]> } }).ethereum.request({ method: "eth_accounts" }));

/** Sends a request from the site; an error comes back as its code. */
export const request = (site: Page, method: string, params: unknown[] = []) =>
  site.evaluate(
    (args) =>
      (window as unknown as { ethereum: { request(a: object): Promise<unknown> } }).ethereum.request(args).then(
        (result) => ({ result, code: undefined as number | undefined }),
        (e: { code?: number }) => ({ result: undefined as unknown, code: e.code }),
      ),
    { method, params },
  );
