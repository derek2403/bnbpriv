const { createRequire } = require("node:module");
const req = createRequire("/Users/derek/Developer/bnbpriv/package.json");
const { chromium } = req("playwright-core");
const D = "/private/tmp/claude-501/snap-design";
(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport:{width:1400,height:900} });
  const errs=[];
  await ctx.route(u=>!u.protocol.startsWith("file")&&!u.protocol.startsWith("data"), r=>{errs.push("NET "+r.request().url()); r.abort();});
  const p = await ctx.newPage();
  p.on("console",m=>{if(m.type()==="error")errs.push(m.text());});
  p.on("requestfailed",r=>errs.push("FAIL "+r.url()));
  await p.goto("file://"+D+"/index.html");
  await p.evaluate(()=>Promise.all([...document.images].map(i=>i.complete?1:new Promise(r=>{i.onload=i.onerror=r}))));
  await p.evaluate(()=>document.fonts.ready);
  const info = await p.evaluate(()=>({sw:document.documentElement.scrollWidth,h:document.documentElement.scrollHeight,broken:[...document.images].filter(i=>i.naturalWidth===0).map(i=>i.src)}));
  await p.screenshot({path:D+"/gallery.png", fullPage:true});
  await p.screenshot({path:"/private/tmp/claude-501/gallery-top.png", clip:{x:0,y:0,width:1400,height:1500}});
  console.log(JSON.stringify(info), errs);
  // B accounts check
  const q = await ctx.newPage();
  await q.goto("file://"+D+"/b-glass/index.html"); await q.waitForTimeout(800);
  await q.evaluate(()=>document.querySelectorAll(".rise").forEach(e=>e.classList.add("in")));
  const row = q.locator(".acrow.active").first();
  await row.scrollIntoViewIfNeeded(); await q.waitForTimeout(1500);
  await row.screenshot({path:"/private/tmp/claude-501/b-acrow.png"});
  await b.close();
})();
