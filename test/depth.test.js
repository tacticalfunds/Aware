const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");

test("exact directory titles outrank add-ons in chat and Tools",()=>{
  const ctx=vm.createContext({document:{addEventListener(){}},localStorage:{getItem(){return null}}});
  for(const name of ["tools-data","chatbot","agent","main"]){
    vm.runInContext(fs.readFileSync(require.resolve("../assets/js/"+name+".js"),"utf8"),ctx);
  }
  for(const search of [ctx.searchFilteredTools,ctx.searchTools]){
    assert.equal(search("OpenStreetMap")[0].name,"OpenStreetMap");
    assert.equal(search("google earth")[0].name,"Google Earth");
  }
});

function exercise(reply) {
  const requests=[], executed=[], events=[];
  const ctx=vm.createContext({
    crypto:require("node:crypto"),
    fetch:async (_,init)=>{
      const body=JSON.parse(init.body);
      requests.push(body);
      return {ok:true,json:async()=>reply(body, requests.length)};
    }
  });
  vm.runInContext(fs.readFileSync(require.resolve("../assets/js/agent.js"),"utf8"),ctx);
  ctx.executeAgentTool=async (name,args)=>{
    executed.push(args);
    return "SOURCE https://example.org " + "a".repeat(280);
  };
  return {ctx,requests,executed,events,run:depth=>ctx.runInvestigation({depth,model:"chatgpt",task:"test",onEvent:e=>events.push(e)})};
}
const search=query=>({name:"search_tool_directory",arguments:JSON.stringify({query,limit:1})});
const report={text:"Final report",calls:[]};

test("all supported caps reserve the last request for a tool-free report",async ()=>{
  for(const depth of [2,3,8,16,26]){
    const t=exercise((b,i)=>b.tools.length?{text:"",calls:[search("term"+i)]}:report);
    await t.run(depth);
    assert.equal(t.requests.length,depth);
    assert.equal(t.executed.length,depth-1);
    assert.equal(t.requests.at(-1).tools.length,0);
    assert.equal(t.events.filter(e=>e.type==="budget").length,depth);
    assert.equal(t.events.at(-2).text,report.text);
  }
});

test("finishes early and validates saved preferences",async()=>{
  const t=exercise(()=>report);
  await t.run(26);
  assert.equal(t.requests.length,1);
  for(const invalid of [-1,0,1,2.4,27,Infinity,NaN,null])assert.equal(t.ctx.depthLimit(invalid),16);
  assert.equal(t.ctx.depthLimit(19),19);
});

test("one round batches distinct work, suppresses duplicate requests and preserves evidence",async()=>{
  const t=exercise((_,i)=>i===1?{text:"",calls:[search("A"),{name:"search_tool_directory",arguments:'{"limit":1,"query":"A"}'},search("B")]}:report);
  await t.run(2);
  assert.equal(t.executed.length,2);
  const results=t.requests[1].messages.at(-1).content;
  assert.match(results[0].content,/https:\/\/example.org/);
  assert.match(results[1].content,/Exact duplicate/);
  assert(results[1].content.includes(results[0].tool_use_id));
  assert.equal(t.events.filter(e=>e.type==="tool_result" && e.text.includes("SOURCE")).length,2);
});

test("no extra tools execute if the final call ignores the report constraint",async()=>{
  const t=exercise(()=>({text:"",calls:[search("A")]}));
  await assert.rejects(t.run(2),/call limit/);
  assert.equal(t.executed.length,1);
  assert.equal(t.requests.length,2);
});

test("duplicate image bytes are sent once without changing original attachments or tool results",async()=>{
  const {ctx}=exercise(()=>report);
  const image={type:"image",source:{type:"base64",media_type:"image/png",data:"AA=="}};
  const history=[{role:"user",content:[image]},
    {role:"user",content:[{type:"tool_result",tool_use_id:"x",content:[image,{type:"text",text:"source"}]}]}];
  const wire=await ctx.chatPayload(history);
  assert.equal(wire[0].content[0].type,"image");
  assert.match(wire[1].content[0].content[0].text,/image 1/);
  assert.equal(wire[1].content[0].content[1].text,"source");
  assert.equal(history[1].content[0].content[0].source.data,"AA==");
});
