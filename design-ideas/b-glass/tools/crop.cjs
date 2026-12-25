const { createRequire } = require("node:module");
const req = createRequire("/Users/derek/Developer/bnbpriv/package.json");
const { chromium } = req("playwright-core");
const OUT = "/private/tmp/claude-501/snap-design/b-glass/tools/tmp";
require("fs").mkdirSync(OUT,{recursive:true});
const theme = process.argv[2] || "dark";
(async () => {
  const b = await chromium.launch();
  const p = await b.newPage({ viewport: { width: 1400, height: 900 } });
  await p.goto("file:///private/tmp/claude-501/snap-design/b-glass/index.html?theme=" + theme);
  await p.addStyleTag({ content: ".top{position:relative!important}" });
  await p.evaluate(() => document.querySelectorAll(".rise").forEach((e) => e.classList.add("in")));
  await p.waitForTimeout(1200);
  const sels = [["intro", ".intro"], ["colors", "#system > .pane"], ["typemotion", "#system > .grid.g2"], ["depth", "#depthPane"], ["keys", "#keysPane"], ["comps", "#system > .grid.g3"], ["cardsheet", "#system > .grid.g2:last-child"], ["notes", "#notes"]];
  for (const [n, s] of sels) { const el = await p.$(s); if (!el) { console.log("miss", s); continue; } await el.scrollIntoViewIfNeeded(); await p.waitForTimeout(200); await el.screenshot({ path: `${OUT}/${theme}-${n}.png` }); }
  await b.close();
})();
