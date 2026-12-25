const { createRequire } = require("node:module");
const req = createRequire("/Users/derek/Developer/bnbpriv/package.json");
const { chromium } = req("playwright-core");
const OUT = "/private/tmp/claude-501/snap-design/b-glass";
const URL = "file://" + OUT + "/index.html";
const only = process.argv[2] || "";
(async () => {
  const browser = await chromium.launch();
  const errors = [];
  async function page(theme, w = 1400, h = 900, extra = "") {
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1 });
    await ctx.route((u) => !u.protocol.startsWith("file") && !u.protocol.startsWith("data"), (r) => { errors.push("NET " + r.request().url()); r.abort(); });
    const p = await ctx.newPage();
    p.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
    p.on("pageerror", (e) => errors.push(String(e)));
    await p.goto(URL + "?theme=" + theme + extra);
    await p.evaluate(() => document.fonts.ready);
    await p.evaluate(() => document.querySelectorAll(".rise").forEach((e) => e.classList.add("in")));
    await p.addStyleTag({ content: ".top{position:relative!important}" }); await p.waitForTimeout(1300);
    return p;
  }
  if (!only || only === "full") {
    for (const theme of ["dark", "light"]) {
      const p = await page(theme);
      await p.evaluate(() => window.__snap.playSend());
      await p.waitForTimeout(2600);
      await p.screenshot({ path: `${OUT}/shot-full-${theme}.png`, fullPage: true });
      await p.context().close();
    }
  }
  if (!only || only === "phones") {
    for (const theme of ["dark", "light"]) {
      const p = await page(theme);
      await p.evaluate(() => window.__snap.resetSend());
      for (const [id, name] of [["phHome", "home"], ["phSend", "send"], ["phConfirm", "confirm"], ["phAcc", "accounts"], ["phAccD", "account-details"]]) {
        const el = await p.$("#" + id);
        await el.scrollIntoViewIfNeeded();
        await p.waitForTimeout(250);
        await el.screenshot({ path: `${OUT}/shot-phone-${theme}-${name}.png` });
      }
      const d = await p.$(".desk");
      await d.scrollIntoViewIfNeeded(); await p.waitForTimeout(300);
      await d.screenshot({ path: `${OUT}/shot-desktop-${theme}-home.png` });
      await p.context().close();
    }
  }
  if (!only || only === "anim") {
    const p = await page("dark");
    const el = await p.$("#phSending");
    await el.scrollIntoViewIfNeeded();
    await p.waitForTimeout(300);
    await p.evaluate(() => window.__snap.playSend());
    const t0 = Date.now();
    for (const [ms, n] of [[350, "1-land"], [1150, "2-seal"], [2500, "3-nym"], [4300, "4-chain"], [5750, "5-approved"], [7600, "6-ticket"]]) {
      const wait = ms - (Date.now() - t0); if (wait > 0) await p.waitForTimeout(wait);
      await el.screenshot({ path: `${OUT}/shot-anim-${n}.png` });
    }
    await p.context().close();
  }
  if (!only || only === "rm") {
    const p = await page("dark", 1400, 900, "&rm=1");
    const el = await p.$("#phSending");
    await el.scrollIntoViewIfNeeded();
    await p.evaluate(() => window.__snap.playSend());
    await p.waitForTimeout(2500);
    await el.screenshot({ path: `${OUT}/shot-reduced-motion-sending.png` });
    await p.context().close();
  }
  await browser.close();
  console.log(errors.length ? errors.join("\n") : "no errors");
})();
