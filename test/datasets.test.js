const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const load = fetch => vm.runInNewContext(fs.readFileSync(require.resolve("../assets/js/tools/datasets.js"),"utf8")+"\nTables", { fetch, AbortSignal, URLSearchParams, TextDecoder });

test("CSV preserves quoted fields, leading zeros, newlines and missing numbers",()=>{
  const tables=load();
  const rows=tables.parse("a.csv",'\uFEFFname,width,id\r\n"Elm, ""West""",40,001\r\n"Green\nRd",45,001\r\nMain,,013');
  assert.equal(rows[0].name,'Elm, "West"');
  assert.equal(rows[1].name,"Green\nRd");
  assert.equal(rows[1].id,"001");
  const result=tables.analyze(rows,{filters:[{field:"width",op:"lte",value:"45"},{field:"width",op:"gte",value:"40"}],groupBy:"id"});
  assert.match(result,/lte 45 → 2/);
  assert.match(result,/1 distinct nonempty id/);
  assert.throws(()=>tables.parse("bad.csv","id,id\n1,2"));
  assert.throws(()=>tables.parse("bad.csv",'street\n"foo'));
  assert.throws(()=>tables.analyze(rows,{filters:[{field:"length",op:"gte",value:0}]}));
});

test("JSON and GeoJSON preserve fields and filter geometry envelopes",()=>{
  const tables=load();
  const rows=tables.parse("a.geojson",JSON.stringify({type:"FeatureCollection",features:[
    {properties:{road:"North"},geometry:{type:"LineString",coordinates:[[-74,40],[-73,41]]}},
    {properties:{road:"South"},geometry:{type:"Point",coordinates:[-74,36]}}
  ]}));
  const result=tables.analyze(rows,{bbox:[-74,39,-73,42],groupBy:"road"});
  assert.match(result,/North \(1\)/);assert.doesNotMatch(result,/South/);
  assert.throws(()=>tables.parse("a.json",'{"key":3}'));
  assert.equal(tables.parse("a.json",'[{"value":4}]')[0].value,4);
});

test("catalog access is restricted, repeated filters reuse the table and partial counts are flagged",async()=>{
  let requests=0;
  const tables=load(async url=>{
    assert.equal(url,"https://data.cityofnewyork.us/resource/ycrg-ses3.json?$limit=10001");
    requests++;
    return new Response(JSON.stringify(Array(10001).fill({x:1})));
  });
  const options={portal:"data.cityofnewyork.us",id:"ycrg-ses3"};
  await assert.rejects(tables.query({...options,portal:"localhost"}));
  await assert.rejects(tables.query({...options,id:"../anything"}));
  const results=await Promise.all([tables.query(options),tables.query(options)]);
  assert.equal(requests,1);
  assert.match(results[0],/Partial table/);
  assert.match(results[0],/10000 input records/);
});
