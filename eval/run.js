#!/usr/bin/env node
/**
 * Runs the benchmark tasks in eval/tasks.json through the REAL investigator page
 * and records what each run did, so different designs can be compared on the
 * same work. Score the output with eval/score.js.
 *
 *   node eval/run.js --key sk-ant-... [options]
 *
 *   --key K            Anthropic API key (or ANTHROPIC_API_KEY)
 *   --model M          reasoning model (default claude-sonnet-5, the app's default)
 *   --worker M|none    worker model for mechanical steps (default none, as the app)
 *   --tasks a,b        only these task ids (default: all)
 *   --out FILE         results file (default eval/results/<time>-<label>.json)
 *   --label NAME       free-text name for this design, shown by the scorer
 *   --concurrency N    tasks in parallel (default 1 — see below)
 *   --timeout MIN      per-task wall-clock limit (default 20)
 *   --url URL          use an already-running Aware instead of starting one
 *   --port P           port for the local server (default PORT or 8787)
 *   --live-keys FILE   JSON of the user-side keys (shodan, virustotal, ...) as AI settings holds them
 *   --headed           show the browser
 *   --stub             no API calls: a scripted fake model (see installStub)
 *   --stub-recall F    fraction of expected facts the stub's report states (default 0.5)
 *
 * Why drive the page rather than import agent.js into Node: the agent is browser
 * code — it calls fetch with relative /api paths, reads navigator.onLine, and
 * depends on a dozen globals loaded by index.html in a fixed order. Running it
 * anywhere else would mean shimming all of that, and then the thing measured
 * would be the shims. Driving the page measures exactly what a user gets.
 *
 * Concurrency defaults to 1 because the free upstreams behind the proxy
 * (Overpass, Nominatim, crt.sh, the search scrape) rate-limit per IP. Running
 * tasks in parallel makes them fail each other's lookups, and those failures
 * would be charged to the design under test.
 */

const fs = require("fs");
const path = require("path");
const { spawn, execSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const TASKS_FILE = path.join(__dirname, "tasks.json");

/* ---------- options ---------- */

function parseArgs(argv) {
  const o = {
    key: process.env.ANTHROPIC_API_KEY || "",
    model: "claude-sonnet-5",
    worker: null,
    tasks: null,
    out: null,
    label: "",
    concurrency: 1,
    timeoutMin: 20,
    url: null,
    port: Number(process.env.PORT) || 8787,
    liveKeys: {},
    headed: false,
    stub: false,
    stubRecall: 0.5
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => argv[++i];
    switch (a) {
      case "--key": o.key = next(); break;
      case "--model": o.model = next(); break;
      case "--worker": { const w = next(); o.worker = w && w !== "none" ? w : null; break; }
      case "--tasks": o.tasks = next().split(",").map(s => s.trim()).filter(Boolean); break;
      case "--out": o.out = next(); break;
      case "--label": o.label = next(); break;
      case "--concurrency": o.concurrency = Math.max(1, Number(next()) || 1); break;
      case "--timeout": o.timeoutMin = Number(next()) || o.timeoutMin; break;
      case "--url": o.url = next().replace(/\/+$/, ""); break;
      case "--port": o.port = Number(next()); break;
      case "--live-keys": o.liveKeys = JSON.parse(fs.readFileSync(next(), "utf8")); break;
      case "--headed": o.headed = true; break;
      case "--stub": o.stub = true; break;
      case "--stub-recall": o.stubRecall = Number(next()); break;
      case "-h": case "--help":
        console.log(fs.readFileSync(__filename, "utf8").split("*/")[0]);
        process.exit(0);
      default:
        console.error(`Unknown option ${a} — see --help`);
        process.exit(2);
    }
  }
  return o;
}

/* ---------- the local server ---------- */

async function reachable(base) {
  try {
    const res = await fetch(`${base}/api/sources`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch { return false; }
}

/*
 * Reuse a server that is already up (a developer usually has one running), and
 * only otherwise start one — which this script then owns and must stop. The
 * child is tracked by PID and killed directly; nothing here matches processes by
 * name, which could just as easily hit the shell that launched it.
 */
async function ensureServer(opt) {
  const base = opt.url || `http://localhost:${opt.port}`;
  if (await reachable(base)) {
    console.log(`Using the server already running at ${base}`);
    return { base, stop: () => {} };
  }
  if (opt.url) throw new Error(`${base} is not answering /api/sources`);

  const log = [];
  const child = spawn(process.execPath, ["server.js"], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(opt.port) },
    stdio: ["ignore", "pipe", "pipe"]
  });
  child.stdout.on("data", d => log.push(String(d)));
  child.stderr.on("data", d => log.push(String(d)));

  const stop = () => { if (child.exitCode == null && !child.killed) child.kill("SIGTERM"); };
  for (let i = 0; i < 50; i++) {
    if (child.exitCode != null) break;
    if (await reachable(base)) {
      console.log(`Started server.js (pid ${child.pid}) at ${base}`);
      return { base, stop, pid: child.pid };
    }
    await new Promise(r => setTimeout(r, 200));
  }
  stop();
  throw new Error(`server.js did not come up on ${base}:\n${log.join("")}`);
}

/* ---------- playwright ---------- */

function loadPlaywright() {
  // The preinstalled global copy is tried second so a project-local install,
  // if someone adds one, wins. Nothing here installs browsers.
  for (const p of ["playwright", "/opt/node22/lib/node_modules/playwright"]) {
    try { return require(p); } catch {}
  }
  throw new Error("Playwright not found. Install it globally (npm i -g playwright) — this harness adds no dependencies.");
}

/* ---------- the stub model ---------- */

/*
 * --stub replaces window.callClaude, the one seam between the loop and the API,
 * with a scripted fake. Everything else is the real thing: the loop, the real
 * tool executors hitting the real proxy, the meter, the entity log, the events.
 * That is what lets the harness be verified with no key, and it is also a cheap
 * smoke test that an agent refactor has not broken the event contract the
 * harness depends on.
 *
 * The script: step one calls a couple of real tools chosen from the task (plus
 * search_tool_directory, which is local and always answers). A worker, if one is
 * routed to, asks for the write-up. The report then states a deterministic
 * subset of the task's expected facts, using each fact's "example" phrasing.
 * Selection is by a hash of the fact id against --stub-recall, so a higher recall
 * states a superset of a lower one — two stub runs then give the compare mode a
 * known, explainable difference to show.
 *
 * Usage is invented but shaped like a real cached run (a cache write on the
 * first step, reads after), so the cost summary is exercised with real rates.
 */
function stubPlan(task) {
  const p = task.prompt;
  const domain = (p.match(/\b([a-z0-9-]+\.)+(com|org|net|io)\b/i) || [])[0];
  const ip = (p.match(/\b(\d{1,3}\.){3}\d{1,3}\b/) || [])[0];
  const quoted = (p.match(/"([^"]+)"/) || [])[1];
  const calls = [];
  switch (task.category) {
    case "domain":   calls.push(["dns_lookup", { domain }], ["domain_registration", { domain }]); break;
    case "ip":       calls.push(["ip_info", { ip }], ["network_ownership", { ip }]); break;
    case "username": calls.push(["github_lookup", { username: quoted }]); break;
    case "email":    calls.push(["dns_lookup", { domain: (p.match(/@([\w.-]+\.\w+)/) || [])[1] }]); break;
    case "crypto": {
      const btc = (p.match(/\b[13][a-km-zA-HJ-NP-Z1-9]{25,34}\b/) || [])[0];
      if (btc) calls.push(["btc_address", { address: btc }]);
      else calls.push(["web_search", { query: (p.match(/0x[a-fA-F0-9]{40}/) || [""])[0] }]);
      break;
    }
    case "company":  calls.push(["company_lookup", { name: "Spotify Technology" }]); break;
    case "cve":      calls.push(["cve_lookup", { cve: (p.match(/CVE-\d{4}-\d+/) || [])[0] }]); break;
    case "package":  calls.push(["package_lookup", { name: quoted, ecosystem: /pypi/i.test(p) ? "pypi" : "npm" }]); break;
    case "geolocation": calls.push(["place_search", { query: p.slice(0, 80) }]); break;
    default:         if (domain) calls.push(["dns_lookup", { domain }]); if (ip) calls.push(["ip_info", { ip }]);
  }
  calls.push(["search_tool_directory", { query: task.category, limit: 3 }]);
  return calls.filter(([, input]) => Object.values(input).every(v => v != null && v !== ""));
}

function stubFacts(task, recall) {
  // FNV-1a: stable across runs and machines, which Math.random is not.
  const h = s => { let x = 2166136261; for (const c of s) x = Math.imul(x ^ c.charCodeAt(0), 16777619) >>> 0; return x; };
  return (task.expected || [])
    .filter(f => f.example && (h(`${task.id}/${f.id}`) % 1000) / 1000 < recall)
    .map(f => f.example);
}

async function installStub(page, task, recall) {
  await page.evaluate(({ plan, facts }) => {
    window.callClaude = async (apiKey, body) => {
      await new Promise(r => setTimeout(r, 100));
      const rounds = body.messages.filter(m => m.role === "user" && Array.isArray(m.content) &&
        m.content.some(b => b.type === "tool_result")).length;
      const prefix = Math.round(JSON.stringify(body).length / 4);
      const usage = out => rounds === 0
        ? { input_tokens: 40, cache_creation_input_tokens: prefix, cache_read_input_tokens: 0, output_tokens: out }
        : { input_tokens: 40, cache_creation_input_tokens: 300, cache_read_input_tokens: prefix, output_tokens: out };

      if (rounds === 0) {
        return {
          stop_reason: "tool_use",
          usage: usage(150),
          content: [
            { type: "text", text: "**Plan** — (stub) establish the basics with the tools that fit this target." },
            ...plan.map(([name, input], i) => ({ type: "tool_use", id: `stub_${i}`, name, input }))
          ]
        };
      }
      if (body.tools.some(t => t.name === "ready_to_report")) {
        return { stop_reason: "tool_use", usage: usage(12),
          content: [{ type: "tool_use", id: "stub_ready", name: "ready_to_report", input: {} }] };
      }
      return {
        stop_reason: "end_turn",
        usage: usage(500),
        content: [{ type: "text", text:
          "**Findings** (stub report)\n\n" +
          (facts.length ? facts.map(f => `> ${f}`).join("\n") : "> Nothing established.") +
          "\n\n**Assessment** — scripted output from eval/run.js --stub; not a real investigation." }]
      };
    };
  }, { plan: stubPlan(task), facts: stubFacts(task, recall) });
}

/* ---------- one task ---------- */

/*
 * Runs inside the page. Events are kept in window.__eval rather than streamed
 * out one by one, so a task that hits the timeout still has everything it did up
 * to that point readable afterwards. Tool output is truncated and image payloads
 * dropped: a results file is for comparing runs, and base64 photos would make it
 * hundreds of megabytes without telling the scorer anything.
 */
async function pageRun(args) {
  const clip = (s, n) => typeof s === "string" && s.length > n ? `${s.slice(0, n)}… [${s.length - n} more chars]` : s;
  const ev = window.__eval = { events: [], error: null, finished: false };
  const record = e => {
    const c = { ...e, t: Date.now() };
    if (c.images) { c.imageCount = c.images.length; delete c.images; }
    if (typeof c.text === "string") c.text = clip(c.text, c.type === "text" ? 20000 : 3000);
    ev.events.push(c);
    if (["tool_call", "tool_result", "retry", "refusal"].includes(e.type)) {
      window.__evalProgress?.(`${e.type} ${e.name || ""} ${e.type === "tool_result" ? (e.ok ? "ok" : "ERROR " + clip(String(e.text), 120)) : ""}`.trim());
    }
  };
  try {
    await runInvestigation({
      // The harness measures the Claude path: it is the one with a cost meter
      // and the one --stub replaces (callClaude). The page defaults to ChatGPT.
      engine: "claude",
      apiKey: args.apiKey,
      model: args.model,
      workerModel: args.worker,
      task: args.prompt,
      images: [],
      liveKeys: args.liveKeys,
      history: [],
      onEvent: record,
      // No one is there to paste results, so every hand-off is skipped. The agent
      // is told so and carries on, which is the behaviour being measured.
      onManualRequest: async req => {
        ev.events.push({ type: "manual_request", tool: req.tool_name, url: req.url, t: Date.now() });
        return { skipped: true, note: "automated evaluation run, nobody available to look this up" };
      },
      onVisual: () => true
    });
  } catch (err) {
    ev.error = err.message || String(err);
  }
  ev.finished = true;
  return ev;
}

/*
 * Turns the event stream into the per-task record.
 *
 * "report" is the text of the turns that made no tool calls — the write-up. A
 * turn is everything between two `usage` events (one API response each). The
 * plan and the running commentary sit in turns that also called tools, so they
 * stay out; a visual-watch nudge after a draft report produces a second
 * tool-free turn, and both are kept, since together they are what the user reads.
 * A run that hits the step limit has no tool-free turn and so no report, which
 * is a true description of what the user got.
 */
function buildRecord(task, opt, ev, wallMs, pageErrors) {
  const turns = [];
  let cur = null;
  const toolCalls = [];
  const pending = {};
  let cost = null, entities = null, refusal = null, retries = 0, done = false;
  const manual = [];

  for (const e of ev.events) {
    if (e.type === "usage") { cur = { model: e.model, texts: [], calls: 0 }; turns.push(cur); continue; }
    if (e.type === "text") { if (cur) cur.texts.push(e.text); else turns.push(cur = { model: null, texts: [e.text], calls: 0 }); }
    if (e.type === "tool_call") {
      if (cur) cur.calls++;
      const c = { name: e.name, input: e.input, turn: turns.length - 1, ok: null, ms: null, result: null, t0: e.t };
      toolCalls.push(c);
      (pending[e.name] ||= []).push(c);
    }
    if (e.type === "tool_result") {
      // Calls in one step all start before any returns, so per-name FIFO pairs
      // each result with its call.
      const c = (pending[e.name] || []).shift();
      if (c) { c.ok = e.ok; c.ms = e.t - c.t0; c.result = typeof e.text === "string" ? e.text.slice(0, 400) : null; }
    }
    if (e.type === "retry") retries++;
    if (e.type === "refusal") refusal = e.text;
    if (e.type === "cost") cost = e.summary;
    if (e.type === "entities") entities = e.board;
    if (e.type === "manual_request") manual.push({ tool: e.tool, url: e.url });
    if (e.type === "done") done = true;
  }
  toolCalls.forEach(c => delete c.t0);

  /*
   * The cost event only comes at a clean end. A run that timed out or died on an
   * API error still spent money on every step it took, and showing it as free
   * would flatter whichever design fails more — so rebuild the totals from the
   * per-step usage events, marked partial.
   */
  if (!cost) {
    const steps = ev.events.filter(e => e.type === "usage" && e.usage);
    if (steps.length) {
      const u = k => steps.reduce((s, e) => s + (e.usage[k] || 0), 0);
      cost = {
        steps: steps.length, input: u("input_tokens"), output: u("output_tokens"),
        cacheWrite: u("cache_creation_input_tokens"), cacheRead: u("cache_read_input_tokens"),
        cost: steps[steps.length - 1].running || 0,
        toolCalls: toolCalls.length, partial: true
      };
    }
  }

  const allText = ev.events.filter(e => e.type === "text").map(e => e.text);
  const hitStepLimit = allText.some(t => /^_Stopped after \d+ tool steps/.test(t));

  return {
    id: task.id,
    category: task.category,
    prompt: task.prompt,
    error: ev.error || (ev.timedOut ? `timed out after ${opt.timeoutMin} min` : null),
    done,
    hitStepLimit,
    refusal,
    report: turns.filter(t => t.calls === 0).flatMap(t => t.texts).join("\n\n").trim(),
    transcript: allText.join("\n\n"),
    toolCalls,
    toolErrors: toolCalls.filter(c => c.ok === false).map(c => ({ name: c.name, error: c.result })),
    manualRequests: manual,
    retries,
    turns: turns.length,
    cost,
    wallMs,
    entities: entities
      ? entities.entities.map(e => ({ type: e.type, value: e.value, sources: e.sources }))
      : [],
    pageErrors
  };
}

async function runTask(browser, base, task, opt) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", err => pageErrors.push(String(err.message || err).slice(0, 300)));
  await page.exposeFunction("__evalProgress", line => console.log(`  [${task.id}] ${line}`));

  try {
    await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() =>
      typeof runInvestigation === "function" && typeof makeEntityLog === "function", null, { timeout: 30000 });
    if (opt.stub) await installStub(page, task, opt.stubRecall);

    const started = Date.now();
    const timeoutMs = opt.timeoutMin * 60000;
    let timer;
    const ev = await Promise.race([
      page.evaluate(pageRun, {
        apiKey: opt.stub ? "stub" : opt.key, model: opt.model, worker: opt.worker,
        prompt: task.prompt, liveKeys: opt.liveKeys
      }),
      new Promise(r => { timer = setTimeout(() => r(null), timeoutMs); })
    ]);
    clearTimeout(timer);
    const wallMs = Date.now() - started;

    // On timeout the loop is still running in the page; read what it did so far.
    const final = ev || { ...(await page.evaluate(() => window.__eval)), timedOut: true };
    return buildRecord(task, opt, final, wallMs, pageErrors);
  } catch (err) {
    return { id: task.id, category: task.category, prompt: task.prompt,
      error: `harness: ${err.message || err}`, report: "", transcript: "", toolCalls: [], toolErrors: [],
      cost: null, wallMs: null, entities: [], pageErrors };
  } finally {
    await context.close().catch(() => {});
  }
}

/* ---------- main ---------- */

function gitCommit() {
  try { return execSync("git rev-parse --short HEAD", { cwd: ROOT, stdio: ["ignore", "pipe", "ignore"] }).toString().trim(); }
  catch { return null; }
}

async function main() {
  const opt = parseArgs(process.argv.slice(2));
  if (!opt.stub && !opt.key) {
    console.error("No API key: pass --key or set ANTHROPIC_API_KEY (or use --stub to exercise the harness without one).");
    process.exit(2);
  }

  const all = JSON.parse(fs.readFileSync(TASKS_FILE, "utf8")).tasks;
  const tasks = opt.tasks ? all.filter(t => opt.tasks.includes(t.id)) : all;
  const missing = (opt.tasks || []).filter(id => !all.some(t => t.id === id));
  if (missing.length) { console.error(`Unknown task id(s): ${missing.join(", ")}`); process.exit(2); }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const label = opt.label || (opt.stub ? "stub" : "current");
  const out = opt.out || path.join(__dirname, "results", `${stamp}-${label.replace(/[^\w.-]+/g, "_")}.json`);
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });

  const meta = {
    label, model: opt.model, worker: opt.worker, stub: opt.stub,
    stubRecall: opt.stub ? opt.stubRecall : undefined,
    commit: gitCommit(), startedAt: new Date().toISOString(), finishedAt: null,
    concurrency: opt.concurrency, tasks: tasks.map(t => t.id)
  };
  const results = [];
  // Rewritten after every task, so an interrupted run keeps what it finished.
  const save = () => fs.writeFileSync(out, JSON.stringify({ meta, results }, null, 2));

  const server = await ensureServer(opt);
  let browser;
  const shutdown = async () => {
    await browser?.close().catch(() => {});
    server.stop();
  };
  process.on("SIGINT", () => { shutdown().finally(() => process.exit(130)); });

  try {
    const { chromium } = loadPlaywright();
    browser = await chromium.launch({ headless: !opt.headed });

    const queue = [...tasks];
    const worker = async () => {
      for (let task; (task = queue.shift());) {
        console.log(`▶ ${task.id}`);
        const r = await runTask(browser, server.base, task, opt);
        results.push(r);
        save();
        const c = r.cost;
        console.log(`✓ ${task.id}: ${r.error ? `ERROR ${r.error.slice(0, 100)} · ` : ""}` +
          `${r.toolCalls.length} calls (${r.toolErrors.length} failed) · ` +
          `${c ? `${c.steps} steps · ${c.input + c.cacheWrite + c.cacheRead} in / ${c.output} out tok · $${c.cost.toFixed(4)}` : "no cost"} · ` +
          `${((r.wallMs || 0) / 1000).toFixed(1)}s`);
      }
    };
    await Promise.all(Array.from({ length: Math.min(opt.concurrency, tasks.length) }, worker));
  } finally {
    // Keep the file in task order however the parallel runs finished.
    results.sort((a, b) => tasks.findIndex(t => t.id === a.id) - tasks.findIndex(t => t.id === b.id));
    meta.finishedAt = new Date().toISOString();
    save();
    await shutdown();
  }

  console.log(`\nWrote ${out}\nScore it: node eval/score.js ${path.relative(process.cwd(), out)}`);
}

main().catch(err => { console.error(err); process.exit(1); });
