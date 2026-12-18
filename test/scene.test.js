const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");

function load(fetch) {
  const ctx = vm.createContext({ fetch, AbortSignal, URLSearchParams, crypto: require("node:crypto") });
  for (const path of ["vendor/suncalc-global", "js/tools/scene", "js/tools/geo",
      "js/tools/metadata", "js/tools/visual", "js/tools/photos", "js/tools/image", "js/agent"]) {
    vm.runInContext(fs.readFileSync(require.resolve("../assets/" + path + ".js"), "utf8"), ctx);
  }
  return ctx;
}

test("crop bounds and robust colour ignore transparent pixels", () => {
  const ctx = load();
  assert.deepEqual([...ctx.sceneBox({x:.5,y:.5,w:.5,h:.5},100,60)], [50,30,50,30]);
  assert.throws(() => ctx.sceneBox({x:0,y:0,w:2,h:1},100,60));
  assert.match(ctx.sceneColour([1,2,3,255, 1,2,3,255, 255,255,255,255, 0,0,0,0]), /#010203.*3 pixels/);
  assert.throws(() => ctx.sceneColour([0,0,0,0]));
});

test("solar sampling covers multiple seasons, excludes night and validates UTC dates", () => {
  const ctx = load();
  const data = { year:2026, lat:40.7, lon:-74, ratioMin:.3, ratioMax:.35, utc:"17:00", basis:"calibrated reference" };
  const matches = ctx.shadowWindows(data);
  assert.match(matches,/2026-06/);
  assert.match(matches,/2026-07/);
  assert.doesNotMatch(matches,/2026-12/);
  assert.match(ctx.shadowWindows({...data,utc:"05:00"}),/No matching/);
  assert.match(ctx.shadowWindows({...data,bearing:180,tolerance:15}),/No matching/);
  assert.match(ctx.shadowWindows({...data,bearing:359,tolerance:15}),/2026-06/);
  assert.throws(()=>ctx.shadowWindows({...data,date:"2026-02-29"}));
  assert.throws(()=>ctx.shadowWindows({...data,ratioMin:0}));
  assert.throws(()=>ctx.shadowWindows({...data,utc:"24:01"}));
});

test("ambiguous taxa do not lead to occurrence lookups", async () => {
  let n = 0;
  const ctx = load(async () => {
    n++;
    return {ok:true,json:async()=>({matchType:"FUZZY",usageKey:42,rank:"SPECIES"})};
  });
  assert.match(await ctx.wildlifeRecords({taxon:"Corvus", country:"US"}),/No exact/);
  assert.equal(n,1);
});

test("photo tools and follow-ups use the attached image without pausing for manual input", async () => {
  const history = [], events = [];
  let turn = 0;
  const ctx = load(async (_,init) => {
    const body = JSON.parse(init.body);
    assert(!body.tools.some(t => ["request_manual_lookup","reverse_image_search"].includes(t.name)));
    assert(body.tools.some(t => t.name === "shadow_windows"));
    const note = {image:1,clues:[{label:"Road",observation:"grey",interpretation:"unknown",check:"check joints"}]};
    const calls = turn++ === 1 ? [] : [{name:"log_scene_clues",arguments:JSON.stringify(note)}];
    return {ok:true,json:async()=>({text:"Sample", calls:turn > 3 ? [] : calls})};
  });
  const opts = {history, model:"chatgpt", task:"Examine the surface",
    onManualRequest:()=>assert.fail("manual request"), onVisual:s=>events.push(s)};
  await ctx.runInvestigation({...opts, images:[{media_type:"image/png",data:"AA=="}]});
  await ctx.runInvestigation(opts);
  assert.equal(events.length,2);
  assert.equal(events[1].rows[0].label,"Road");
  assert.equal(turn,4);
});
