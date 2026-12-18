// Run with playwright-core on NODE_PATH and a local Aware server. Never call live models.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");

async function test() {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  const origin = "http://127.0.0.1:3000";
  const errors = [], requests = [];
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    page.on("pageerror", e => errors.push(e.message));
    page.on("dialog", d => d.accept());
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname.startsWith("/api/tile/") || url.pathname === "/api/lookup") {
        errors.push("Unexpected lookup during replay");
        return route.abort();
      }
      if (url.pathname === "/api/chatgpt") {
        requests.push(route.request().postDataJSON());
        return route.fulfill({ json: { text: "Fixture report", calls: [] } });
      }
      if (route.request().method() !== "GET") return route.abort();
      return route.continue();
    });
    const click = selector => page.locator(selector).first().click();
    const ready = () => page.waitForSelector("#modeBadge.ai-on");
    await page.goto(origin);
    await ready();
    await click("#dock");
    for (const height of [768, 600, 520, 440, 360, 640]) {
      await page.setViewportSize({width: 1000, height});
      await page.waitForFunction(()=>document.body.classList.contains("below")===(innerHeight>=600));
      const metrics = await page.evaluate(() => {
        const rect = selector => document.querySelector(selector).getBoundingClientRect();
        const clearance=document.body.classList.contains("below")
          ? rect("#monitor").top-rect("#chatForm").bottom
          : rect("#monitor").left-rect("#chatForm").right;
        return [rect("#feed").height,rect("#chatMessages").height,clearance];
      });
      console.log("height, feed, chat, clearance",height,...metrics);
      if (metrics[0] < 60 || metrics[1] < 55 || metrics[2] < 0) errors.push("Dock overlap at " + height);
    }
    await page.setViewportSize({width:1200,height:780});
    await page.reload();
    await ready();
    assert(await page.evaluate(() => document.body.classList.contains("below")));
    await click("#dock");
    const png = await page.evaluate(() => document.createElement("canvas").toDataURL().split(",")[1]);
    await page.setInputFiles("#attachInput", {name:"fixture.png", mimeType:"image/png",buffer:Buffer.from(png,"base64")});
    await page.fill("#chatInput","Example first case");
    await page.press("#chatInput","Enter");
    await page.waitForSelector(".trace-text");
    await page.evaluate(()=>Workspace.record({type:"visual",spec:{
      type:"triangulation",anchors:[{name:"Fixture",lat:0.01,lon:0.02}],caption:"Example map"
    }}));
    await click("#casesView");
    await page.fill("#caseName","Example");
    await click("#saveCase button");
    await page.waitForSelector(".case-row");
    await page.evaluate(() => localStorage.setItem("aware_engine","local"));
    await page.reload();
    await click("#casesView");
    await click(".case-row button");
    await page.waitForSelector(".msg-image");
    await page.waitForSelector(".plan-svg");
    assert.match(await page.innerText(".plan-wrap"),/Saved geometry/);
    assert.equal(requests.length,1);
    assert.equal(await page.evaluate(()=>state.agentHistory.length),0);
    if(await page.evaluate(()=>state.sentImages.length || INVESTIGATION_METADATA.length))errors.push("Cross-engine attachment carried over");
    await click("#casesView");
    assert(await page.isDisabled("#saveCase button"));
    await click("#closeCases");
    await page.evaluate(() => localStorage.setItem("aware_engine","chatgpt"));
    await page.reload();
    await ready();
    await click("#casesView");
    await click(".case-row button");
    await page.waitForSelector(".msg-image");
    assert.equal(requests.length,1);
    assert.equal(await page.evaluate(()=>state.sentImages.length),1);
    assert.equal(await page.evaluate(()=>state.agentHistory.length),2);
    await click("#casesView");
    await page.evaluate(()=>{ IDBObjectStore.prototype.put=()=>{throw new DOMException("Quota exceeded","QuotaExceededError")} });
    await click("#saveCase button");
    await page.waitForFunction(()=>/quota|space/i.test(document.querySelector("#caseNotice").textContent));
    assert.equal(await page.locator(".case-row").count(),1);
    await page.addInitScript(()=>{
      Object.defineProperty(window,"localStorage",{get(){throw new DOMException("Storage blocked","SecurityError")}});
      Object.defineProperty(window,"indexedDB",{get(){throw new DOMException("Database blocked","SecurityError")}});
    });
    await page.reload();
    if(await page.evaluate(()=>document.getElementById("terrain").children.length>0)){
      await click("#casesView");
      await page.waitForFunction(()=>document.querySelector("#caseNotice").textContent.length>0);
    } else errors.push("Blocked storage broke initialization");
    assert.deepEqual(errors,[]);
    console.log("Workspace regression checks passed");
  } finally {await browser.close()}
}
test().catch(e=>{console.error(e);process.exitCode=1});
