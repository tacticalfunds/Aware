const test=require("node:test"),assert=require("node:assert/strict"),vm=require("node:vm"),fs=require("node:fs");
const {review,report}=vm.runInNewContext(fs.readFileSync(require.resolve("../assets/js/tools/review.js"),"utf8")+"\n({review:REVIEW_EXECUTORS.compare_leads, report:archiveReport})");
const history=[
  {role:"assistant",content:[{type:"tool_use",id:"abc",name:"query_dataset"},{type:"tool_use",id:"xyz",name:"web_search"}]},
  {role:"user",content:[{type:"tool_result",tool_use_id:"abc",content:"A public bus lane"},{type:"tool_result",tool_use_id:"xyz",content:"Error",is_error:true}]}
];
const input={question:"Road marking?",alternatives:[
  {claim:"Bus",supports:["abc"],conflicts:[],next:"Check signage"},
  {claim:"Bike",supports:[],conflicts:["abc"],next:"Check width"}
]};
test("references retain supporting and conflicting observations",()=>{
  const output=review(input,{history});
  assert.match(output,/Support · \[1\]/);
  assert.match(output,/Conflict · \[1\]/);
  assert.match(output,/query_dataset · A public bus lane/);
});
test("reject invented or failed references",()=>{
  for(const id of ["fake","xyz"]){
    const copy=structuredClone(input);copy.alternatives[0].supports=[id];
    assert.throws(()=>review(copy,{history}),/Missing evidence/);
  }
});
test("archive sample uses named fields and chronological capture dates",()=>{
  const out=report([["original","statuscode","timestamp"],["https://example.org","200","20260101000000"],["https://example.org","301","20240101000000"]]);
  assert(out.indexOf("2024-01-01 UTC")<out.indexOf("2026-01-01 UTC"));
  assert.match(out,/HTTP 301/);assert.match(out,/not publication/);
});
