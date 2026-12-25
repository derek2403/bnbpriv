// Screenshots of the SNAP! wallet in demo mode. Usage: node capture.cjs <only-filter?>
const { createRequire } = require("node:module");
const req = createRequire("/private/tmp/claude-501/snap-design/clone/package.json");
const { chromium, expect } = req("@playwright/test");
const fs = require("node:fs");
const path = require("node:path");

const OUT = "/private/tmp/claude-501/snap-design/current";
const PHRASE = "test test test test test test test test test test test junk";
const PASSCODE = "e2e-passcode-1";
const RECIPIENT = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const SHORT_MAIN = "0xf39F…2266";
const STATE_DIR = "/private/tmp/claude-501/snap-design/state";
fs.mkdirSync(STATE_DIR, { recursive: true });
const only = process.argv[2];

function quotes() {
  const time = Math.floor(Date.now() / 1000);
  const q = (price, change, source = "Binance") => ({ price, change, time, currency: "USD", source, spark: Array.from({ length: 24 }, (_, i) => price * (1 + (change / 100) * (i / 23)) * (1 + 0.004 * Math.sin(i))), span: 1, open: true });
  return { ETH: q(3412, -0.6), BTC: q(97350, 1.8), BNB: q(620.4, 0.9), SOL: q(190, 2.1), PAXG: q(2650, 0.1), PEPE: q(0.00002, -1.2), SHIB: q(0.00002, 0.4), NVDA: q(141.25, 2.4, "Yahoo Finance"), TSLA: q(248.9, -3.1, "Yahoo Finance"), USDT: q(1, 0, "Yahoo Finance"), USDC: q(1, 0, "Yahoo Finance"), UUUU: q(7.5, 1, "Yahoo Finance") };
}

const VARIANTS = [
  { name: "desktop", url: "http://localhost:3482", viewport: { width: 1400, height: 900 }, hasTouch: false },
  { name: "phone", url: "http://localhost:3483", viewport: { width: 390, height: 844 }, hasTouch: true },
];

async function newContext(browser, v, theme, storageState) {
  const ctx = await browser.newContext({ viewport: v.viewport, hasTouch: v.hasTouch, deviceScaleFactor: 2, storageState, permissions: ["clipboard-read", "clipboard-write"] });
  await ctx.addInitScript((t) => {
    localStorage.setItem("snap-core-mode", "demo");
    if (t === "dark") localStorage.setItem("snap-theme", "dark"); else localStorage.setItem("snap-theme", "light");
  }, theme);
  await ctx.route("**/api/quotes", (r) => r.fulfill({ json: quotes() }));
  const own = new URL(v.url).host;
  await ctx.route((u) => /^(https?|wss?):$/.test(u.protocol) && u.host !== own, (r) => r.abort("blockedbyclient"));
  return ctx;
}

async function restore(browser, v) {
  const file = path.join(STATE_DIR, `${v.name}.json`);
  if (fs.existsSync(file)) return file;
  const ctx = await newContext(browser, v, "light");
  const page = await ctx.newPage();
  await page.goto(v.url + "/");
  await page.getByRole("button", { name: "I already have a wallet" }).click();
  await page.getByRole("textbox", { name: "Recovery phrase" }).fill(PHRASE);
  await page.getByLabel("Passcode", { exact: true }).fill(PASSCODE);
  await page.getByLabel("Type it again").fill(PASSCODE);
  await page.getByRole("button", { name: "Restore wallet" }).click();
  await expect(page.getByText("Total balance")).toBeVisible({ timeout: 30000 });
  await ctx.storageState({ path: file });
  await ctx.close();
  return file;
}

async function unlock(page, v) {
  await page.goto(v.url + "/");
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible({ timeout: 20000 });
  await page.getByLabel("Passcode").fill(PASSCODE);
  await page.getByRole("button", { name: "Unlock" }).click();
  await expect(page.getByText("Total balance")).toBeVisible({ timeout: 20000 });
  await expect(page.getByRole("button", { name: SHORT_MAIN }).first()).toBeVisible({ timeout: 20000 });
  await page.waitForTimeout(1500);
}

const nav = (page, name) => page.getByRole("navigation").getByRole("button", { name, exact: true });

async function shot(page, file, opts = {}) {
  await page.waitForTimeout(opts.wait ?? 600);
  await page.screenshot({ path: path.join(OUT, file + ".png"), fullPage: false, animations: opts.animations ?? "allow" });
  console.log("saved", file);
}

async function chooseUsdc(page) {
  const token = page.getByRole("button", { name: /^Token: / });
  await expect(token).not.toHaveAccessibleName("Token: loading. Change", { timeout: 20000 });
  if ((await token.getAttribute("aria-label")) !== "Token: USDC. Change") {
    await token.click();
    await page.getByRole("button", { name: /^USDC / }).click();
  }
  await expect(token).toHaveAccessibleName("Token: USDC. Change");
}

async function openApp(page, name) {
  await nav(page, "Apps").click();
  await page.getByRole("button", { name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\!]/g, "\\$&")}\\b`) }).click();
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
}

const step = async (label, fn) => {
  try { await fn(); } catch (e) { console.log("FAILED", label, String(e).split("\n")[0]); }
};

(async () => {
  const browser = await chromium.launch();
  for (const v of VARIANTS) {
    const state = await restore(browser, v);
    for (const theme of ["light", "dark"]) {
      const tag = `${v.name}-${theme}`;
      if (only && !tag.includes(only)) continue;
      const ctx = await newContext(browser, v, theme, state);
      const page = await ctx.newPage();
      page.on("pageerror", (e) => console.log("pageerror", tag, e.message));
      await unlock(page, v);
      const p = (n) => `${tag}-${n}`;

      await step("home", async () => {
        await shot(page, p("01-home"), { wait: 1500 });
        if (v.name === "phone") {
          await page.getByRole("main").evaluate((m) => m.scrollTo(0, m.scrollHeight / 2)).catch(() => {});
          await page.mouse.wheel(0, 700);
          await shot(page, p("01b-home-scrolled"));
          await page.mouse.wheel(0, -3000);
          await page.getByRole("main").evaluate((m) => m.scrollTo(0, 0)).catch(() => {});
        }
      });

      await step("gas", async () => {
        const row = page.locator(".gasRow").first();
        await row.scrollIntoViewIfNeeded();
        await row.screenshot({ path: path.join(OUT, p("09a-gas-row") + ".png") });
        await row.getByRole("button", { name: "Top up" }).click();
        const dialog = page.getByRole("dialog", { name: "Gas for network fees" });
        await expect(dialog).toBeVisible();
        await shot(page, p("09b-gas-topup-sheet"), { wait: 800 });
        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
      });

      await step("send", async () => {
        await nav(page, "Home").click().catch(() => {});
        await page.getByRole("button", { name: "Send", exact: true }).first().click();
        await expect(page.getByRole("heading", { level: 1, name: "Send" })).toBeVisible();
        await shot(page, p("02a-send-empty"));
        await page.getByRole("button", { name: "Select address" }).click();
        await shot(page, p("02b-send-select-address"));
        await page.getByRole("textbox", { name: "Recipient: a contact's name or an address" }).fill(RECIPIENT);
        await page.getByRole("button", { name: "Use this address" }).click();
        await chooseUsdc(page);
        await page.getByRole("textbox", { name: "Amount" }).fill("25");
        await shot(page, p("02c-send-filled"));
        await page.getByRole("button", { name: "Send", exact: true }).click();
        const confirm = page.getByRole("dialog").getByRole("button", { name: "Confirm", exact: true });
        await expect(confirm).toBeEnabled();
        await shot(page, p("03-confirm-sheet"), { wait: 500 });
        await confirm.click();
        const t0 = Date.now();
        const times = [150, 500, 1000, 1700, 3200, 4800];
        for (const [i, t] of times.entries()) {
          const wait = t - (Date.now() - t0);
          if (wait > 0) await page.waitForTimeout(wait);
          const sent = await page.locator(".snmSent").count();
          if (sent) break;
          await page.screenshot({ path: path.join(OUT, `${p("04-send-anim")}-${i + 1}-${t}ms.png`) });
          console.log("frame", i + 1, Date.now() - t0, "ms");
        }
        // approved state (terminal turns green)
        await page.locator(".snmSending.approved").waitFor({ timeout: 30000 }).then(async () => {
          await page.waitForTimeout(350);
          await page.screenshot({ path: path.join(OUT, `${p("04-send-anim")}-7-approved.png`) });
          console.log("approved at", Date.now() - t0);
        }).catch(() => console.log("no approved frame"));
        await page.locator(".snmSent").waitFor({ timeout: 30000 });
        const ts = Date.now();
        console.log("ticket at", ts - t0);
        await page.waitForTimeout(120);
        await page.screenshot({ path: path.join(OUT, `${p("05-sent-ticket")}-1-entering.png`) });
        await page.waitForTimeout(900);
        await page.screenshot({ path: path.join(OUT, `${p("05-sent-ticket")}-2-settled.png`) });
        await page.getByRole("button", { name: "Done" }).click();
      });

      await step("accounts", async () => {
        await nav(page, "Accounts").click();
        await expect(page.getByRole("heading", { level: 1, name: "Accounts" })).toBeVisible();
        await shot(page, p("06-accounts"), { wait: 1500 });
        const list = page.getByRole("list", { name: "Your accounts" });
        const card = list.getByRole("listitem").filter({ has: page.getByRole("heading", { level: 2, name: "PancakeSwap trades", exact: true }) });
        await card.getByRole("button", { name: "PancakeSwap trades", exact: true }).click();
        await page.waitForTimeout(800);
        await card.scrollIntoViewIfNeeded();
        await shot(page, p("07-account-details"), { wait: 800 });
      });

      await step("apps", async () => {
        await nav(page, "Apps").click();
        await shot(page, p("10-apps"), { wait: 1500 });
        await openApp(page, "PancakeSwap");
        await shot(page, p("11-app-pancakeswap"), { wait: 2000 });
        await openApp(page, "Private swap");
        await shot(page, p("12-app-private-swap"), { wait: 1500 });
      });

      await step("profile", async () => {
        await nav(page, "Profile").click();
        await expect(page.getByRole("heading", { level: 1, name: "Profile" })).toBeVisible();
        await shot(page, p("13-profile"), { wait: 1200 });
        await page.getByRole("button", { name: /^Network privacy/ }).click();
        await expect(page.getByRole("radiogroup", { name: "Network privacy" })).toBeVisible();
        await shot(page, p("14-network-privacy"), { wait: 800 });
      });

      await step("activity", async () => {
        await page.keyboard.press("Escape").catch(() => {});
        await nav(page, "Activity").click();
        await shot(page, p("15-activity"), { wait: 1200 });
      });
      await ctx.close();
    }
  }
  await browser.close();
})();
