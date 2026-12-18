const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { handle } = require("../chatgpt");

function browser(storage, fetch) {
  const ctx = vm.createContext({
    localStorage: { getItem: key => storage[key] },
    document: { addEventListener() {} },
    Proxy: { localChat: true }, fetch, crypto: require("node:crypto")
  });
  for (const name of ["agent", "main"]) {
    vm.runInContext(fs.readFileSync(require.resolve("../assets/js/" + name + ".js"), "utf8"), ctx);
  }
  return ctx;
}

test("a stored Claude key alone never selects API billing", async () => {
  const calls = [];
  const ctx = browser({ aware_api_key: "sentinel-key" }, async (url, init) => {
    calls.push(url);
    assert.ok(!init.body.includes("sentinel-key"));
    return { ok: false, json: async () => ({ error: "Sign in required" }) };
  });
  assert.equal(vm.runInContext("state.engine", ctx), "chatgpt");
  await assert.rejects(vm.runInContext("runInvestigation({task:'hello',engine:state.engine,model:'chatgpt'})", ctx), /Sign in required/);
  assert.deepEqual(calls, ["/api/chatgpt"]);
});

test("explicit selections persist", () => {
  for (const engine of ["local", "claude", "chatgpt"]) {
    const ctx = browser({ aware_engine: engine, aware_api_key: "sample" });
    assert.equal(vm.runInContext("state.engine", ctx), engine);
    assert.equal(ctx.aiEnabled(), engine !== "local");
  }
});

test("ChatGPT can request directory tools and receive results", async () => {
  let turn = 0;
  const ctx = browser({}, async (_, init) => {
    const body = JSON.parse(init.body);
    const call = { name: "search_tool_directory", arguments: '{"query":"example"}' };
    if (turn++) {
      assert.equal(body.messages.at(-1).content[0].content, "matched");
      return { ok: true, json: async () => ({ text: "Done", calls: [] }) };
    }
    return { ok: true, json: async () => ({ text: "", calls: [call] }) };
  });
  ctx.executeAgentTool = async () => "matched";
  await ctx.runInvestigation({ task: "find example", model: "chatgpt" });
  assert.equal(turn, 2);
});

test("reject cross-origin and non-loopback requests before invoking Codex", async () => {
  for (const [host, origin, remoteAddress] of [
    ["localhost:3000", "https://example.org", "127.0.0.1"],
    ["example.org", "http://example.org", "127.0.0.1"],
    ["localhost:3000", "http://localhost:3000", "192.0.2.1"]
  ]) {
    let status;
    await handle({ method: "POST", socket: { remoteAddress },
      headers: { host, origin, "content-type": "application/json" } },
      { writeHead(code) { status = code; return this; }, end() {} });
    assert.equal(status, 403);
  }
});
