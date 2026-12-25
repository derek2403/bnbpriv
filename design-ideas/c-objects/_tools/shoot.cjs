const { createRequire } = require("node:module");
const req = createRequire("/Users/derek/Developer/bnbpriv/package.json");
const { chromium } = req("playwright");
const D = "/private/tmp/claude-501/snap-design/c-objects";
const URL = "file://" + D + "/index.html";
const only = process.argv[2] || "all";
(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") console.log("console:", m.text()); });
  page.on("pageerror", (e) => console.log("pageerror:", e.message));
  page.on("request", (r) => { if (!r.url().startsWith("file:") && !r.url().startsWith("data:")) console.log("EXTERNAL:", r.url()); });
  const go = async (q = "") => { await page.goto(URL + q); await page.waitForTimeout(3600); };
  if (only === "all" || only === "full") {
    await go("?theme=light");
    await page.screenshot({ path: D + "/shot-full-light.png", fullPage: true });
    await go("?theme=dark");
    await page.screenshot({ path: D + "/shot-full-dark.png", fullPage: true });
  }
  if (only === "all" || only === "frames") {
    for (const theme of ["light", "dark"]) {
      const ctx2 = await browser.newContext({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 2 });
      const p = await ctx2.newPage();
      p.on("pageerror", (e) => console.log("pageerror:", e.message));
      await p.goto(URL + "?theme=" + theme); await p.waitForTimeout(3600);
      const names = ["home", "send", "confirm", "sending", "accounts", "account-details"];
      const phones = await p.$$(".phone");
      for (let i = 0; i < phones.length; i++) await phones[i].screenshot({ path: `${D}/shot-phone-${theme}-${names[i]}.png` });
      await (await p.$("#desk")).screenshot({ path: `${D}/shot-desktop-${theme}-home.png` });
      if (theme === "light") {
        await (await p.$(".hero")).screenshot({ path: `${D}/shot-hero.png` });
        // Send animation frames
        const sp = await p.$("#sendingPhone");
        await sp.scrollIntoViewIfNeeded();
        await p.evaluate(() => window.playSend(document.querySelector("#sendingPhone")));
        const t0 = Date.now();
        const times = [250, 1300, 2500, 4150, 5700];
        for (let k = 0; k < times.length; k++) {
          const wait = times[k] - (Date.now() - t0);
          if (wait > 0) await p.waitForTimeout(wait);
          await (await p.$("#sendingPhone")).screenshot({ path: `${D}/shot-anim-${k + 1}-${times[k]}ms.png` });
        }
        // Accounts flicked + flipped, and hidden balances
        await p.click("[data-deck-next]"); await p.waitForTimeout(700);
        await p.click("[data-deck-flip]"); await p.waitForTimeout(900);
        await phones[4].screenshot({ path: `${D}/shot-phone-light-accounts-flipped.png` });
        await p.click('#desk [data-hide-toggle]'); await p.waitForTimeout(300);
        await (await p.$("#desk")).screenshot({ path: `${D}/shot-desktop-light-hidden.png` });
        await p.click('#desk [data-hide-toggle]');
        // Page sheet
        await p.click(".compGrid [data-open-page-sheet]"); await p.waitForTimeout(1600);
        await p.screenshot({ path: `${D}/shot-gas-sheet.png` });
      }
      await ctx2.close();
    }
  }
  if (only === "all" || only === "rm") {
    const ctx3 = await browser.newContext({ viewport: { width: 1400, height: 900 }, reducedMotion: "reduce", deviceScaleFactor: 1 });
    const p = await ctx3.newPage();
    await p.goto(URL + "?theme=light"); await p.waitForTimeout(800);
    const phones = await p.$$(".phone");
    await phones[3].screenshot({ path: `${D}/shot-reduced-sending.png` });
    await phones[0].screenshot({ path: `${D}/shot-reduced-home.png` });
    await ctx3.close();
  }
  await browser.close();
})();
