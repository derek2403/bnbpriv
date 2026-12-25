const { createRequire } = require("node:module");
const req = createRequire("/Users/derek/Developer/bnbpriv/package.json");
const { chromium } = req("playwright-core");
const D = "/private/tmp/claude-501/snap-design";
(async () => {
  const b = await chromium.launch();
  for (const s of ["a-tactile","b-glass","c-objects"]) for (const [w,h] of [[1400,900],[390,844],[1024,800]]) for (const rm of ["no-preference","reduce"]) {
    const ctx = await b.newContext({ viewport:{width:w,height:h}, reducedMotion: rm });
    const errs=[];
    await ctx.route(u=>!u.protocol.startsWith("file")&&!u.protocol.startsWith("data"), r=>{errs.push("NET "+r.request().url()); r.abort();});
    const p = await ctx.newPage();
    p.on("console",m=>{if(m.type()==="error"||m.type()==="warning")errs.push(m.type()+": "+m.text());});
    p.on("pageerror",e=>errs.push("PAGEERR "+e));
    p.on("requestfailed",r=>errs.push("FAIL "+r.url()));
    await p.goto("file://"+D+"/"+s+"/index.html"); await p.waitForTimeout(1500);
    const info = await p.evaluate(()=>{
      const sw=document.documentElement.scrollWidth, cw=document.documentElement.clientWidth;
      const broken=[...document.images].filter(i=>i.complete&&i.naturalWidth===0).map(i=>i.getAttribute("src"));
      const wide=[...document.querySelectorAll("body *")].filter(e=>{const r=e.getBoundingClientRect();return r.right>cw+2&&r.width>0&&getComputedStyle(e).position!=="fixed"}).slice(0,5).map(e=>e.tagName+"."+[...e.classList].join(".")+" r="+Math.round(e.getBoundingClientRect().right));
      return {sw,cw,broken,wide,h:document.documentElement.scrollHeight};
    });
    console.log(s,w,rm,JSON.stringify(info),errs.slice(0,5).join(" | "));
    await ctx.close();
  }
  await b.close();
})();
