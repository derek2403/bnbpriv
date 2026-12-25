const { createRequire } = require("node:module");
const req = createRequire("/Users/derek/Developer/bnbpriv/package.json");
const { chromium } = req("playwright");
const D = "/private/tmp/claude-501/snap-design/c-objects";
(async () => {
  const b = await chromium.launch(); const p = await b.newPage({ viewport: { width: 1400, height: 900 } });
  const theme = process.argv[2] || "light";
  await p.goto("file://" + D + "/index.html?theme=" + theme); await p.waitForTimeout(3500);
  const secs = await p.$$(".sec");
  for (let i = 0; i < secs.length; i++) await secs[i].screenshot({ path: `${D}/_tools/crops/sec${i}-${theme}.png` });
  await b.close();
})();
