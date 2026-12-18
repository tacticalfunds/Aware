const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const vm=require("node:vm");

function provider(fetch,state={}){
  const ctx=vm.createContext({fetch,AbortSignal,location:{hostname:"127.0.0.1"},state,Proxy:{localChat:true}});
  for(const file of ["agent","models"])vm.runInContext(fs.readFileSync(require.resolve("../assets/js/"+file+".js"),"utf8"),ctx);
  return ctx;
}

test("a review sends only the chosen excerpt and requests no tools",async()=>{
  const ctx=provider(async (url,options)=>{
    assert.equal(url,"/api/chatgpt");
    assert(!options.body.includes("sentinel"));
    const body=JSON.parse(options.body);
    assert.deepEqual(body.messages,[{role:"user",content:"Selected"}]);
    assert.deepEqual(body.tools,[]);
    return new Response(JSON.stringify({text:"Reviewed",calls:[]}));
  },{apiKey:"sentinel"});
  assert.equal(await ctx.secondOpinion("chatgpt","Selected"),"Reviewed");
});

test("Ollama rejects remote models and images on text-only models before sending case data",async()=>{
  const ctx=provider(async(url,options)=>{
    assert(!options.body?.includes("secret"));
    if(url.endsWith("/tags"))return new Response(JSON.stringify({models:[{name:"test"},{name:"remote",remote_host:"example.test"},{name:"hosted:cloud"}]}));
    if(url.endsWith("/show"))return new Response(JSON.stringify({capabilities:["completion"]}));
    assert.fail("Unexpected generation");
  });
  assert.deepEqual([...await ctx.installedModels()],["test"]);
  await assert.rejects(ctx.checkModel("remote",false),/installed/);
  await assert.rejects(ctx.ollamaStep("test",[{role:"user",content:[{type:"image",source:{type:"base64",data:"secret"}}]}],[],1),/vision/);
});

test("Claude review does not retry billing or fall back after failure",async()=>{
  let n=0;
  const ctx=provider(async(url,options)=>{
    assert.equal(url,"https://api.anthropic.com/v1/messages");
    assert.equal(options.headers["x-api-key"],"test");
    n++;
    return new Response("",{status:503});
  },{apiKey:"test",model:"test"});
  await assert.rejects(ctx.secondOpinion("claude","Example"),/503/);
  assert.equal(n,1);
});
