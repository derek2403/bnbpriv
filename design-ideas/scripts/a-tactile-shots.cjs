const { createRequire } = require("node:module");
const req = createRequire("/Users/derek/Developer/bnbpriv/package.json");
const { chromium } = req("playwright");
const DIR = "/private/tmp/claude-501/snap-design/a-tactile";
const URL = "file://" + DIR + "/index.html";
const only = process.argv[2] || "all";
(async () => {
  const browser = await chromium.launch();
  const errors = [];
  async function page(theme, opts = {}) {
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: opts.dpr || 1, reducedMotion: opts.reduced ? "reduce" : "no-preference" });
    await ctx.route(/^https?:/, (r) => { errors.push("NET " + r.request().url()); r.abort(); });
    const p = await ctx.newPage();
    p.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
    p.on("pageerror", (e) => errors.push(String(e)));
    await p.goto(URL + "?theme=" + theme);
    await p.waitForTimeout(2200);
    return p;
  }
  if (only === "all" || only === "full") {
    for (const t of ["light", "dark"]) {
      const p = await page(t);
      await p.screenshot({ path: `${DIR}/shot-full-${t}.png`, fullPage: true });
      await p.context().close();
    }
  }
  if (only === "all" || only === "phones") {
    for (const t of ["light", "dark"]) {
      const p = await page(t, { dpr: 2 });
      for (const id of ["ph-home", "ph-send", "ph-sending", "ph-confirm", "ph-accounts", "ph-account"]) {
        if (t === "dark" && !["ph-home", "ph-confirm", "ph-sending"].includes(id)) continue;
        await p.locator("#" + id).scrollIntoViewIfNeeded();
        await p.waitForTimeout(300);
        await p.locator("#" + id).screenshot({ path: `${DIR}/shot-phone-${t}-${id.slice(3)}.png` });
      }
      await p.locator("#desk-home").screenshot({ path: `${DIR}/shot-desktop-${t}-home.png` });
      await p.context().close();
    }
  }
  if (only === "all" || only === "anim") {
    const p = await page("light", { dpr: 2 });
    const el = p.locator("#ph-sending");
    await el.scrollIntoViewIfNeeded();
    await p.evaluate(() => window.snapSend.play());
    const t0 = Date.now();
    for (const [ms, name] of [[700, "1-insert"], [2000, "2-seal"], [3400, "3-nym"], [5200, "4-approved"], [6900, "5-ticket"]]) {
      const wait = ms - (Date.now() - t0); if (wait > 0) await p.waitForTimeout(wait);
      await el.screenshot({ path: `${DIR}/shot-anim-${name}.png` });
    }
    await p.context().close();
  }
  if (only === "all" || only === "reduced") {
    const p = await page("light", { reduced: true });
    await p.screenshot({ path: `${DIR}/shot-reduced-motion.png`, fullPage: false });
    await p.context().close();
  }
  console.log(errors.length ? errors.join("\n") : "no errors");
  await browser.close();
})();
