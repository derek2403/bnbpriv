const { createRequire } = require("node:module");
const req = createRequire("/Users/derek/Developer/bnbpriv/package.json");
const { chromium } = req("playwright");
const URL = "file:///private/tmp/claude-501/snap-design/c-objects/index.html";
(async () => {
  const b = await chromium.launch(); const p = await b.newPage({ viewport: { width: 1400, height: 900 } });
  await p.goto(URL); await p.waitForTimeout(1500);
  const r = await p.evaluate(() => {
    const out = [];
    document.querySelectorAll("body *").forEach((e) => { const r = e.getBoundingClientRect(); if (r.right > 1405 && r.width > 0) out.push([e.tagName, e.className.baseVal ?? e.className, Math.round(r.left), Math.round(r.right)]); });
    return { sw: document.documentElement.scrollWidth, out: out.slice(0, 25) };
  });
  console.log(JSON.stringify(r, null, 1));
  await b.close();
})();
