#!/usr/bin/env node
/**
 * Tests for investigations started from Discord (investigate.js), with no
 * network and no API keys.
 *
 * Usage:  node tools/test-investigate.js
 *
 * Starts server.js as a child process with NODE_ENV=test and
 * AWARE_TEST_FAKE_CLAUDE=1, so callClaude inside the agent's vm is replaced by
 * the script in tools/fake-claude.js — everything else (the agent loop, the
 * tool executors, the meter, the Discord edits) is the real code. Discord is a
 * local fake that records every PATCH and POST to its webhook routes, pointed
 * at with DISCORD_API_BASE.
 *
 * Two servers are started, because the time-limit and budget checks need
 * settings (a 2.5-second "13 minutes", a tiny budget) that would break the
 * others. Each is stopped by its own PID.
 */

const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const ROOT = path.join(__dirname, "..");
const SECRET = "test-secret-123";
const OWNER = "111111111111111111";
const APP = "222222222222222222";

let pass = 0, fail = 0;
const failures = [];
function check(name, ok, detail) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
  if (ok) pass++;
  else { fail++; failures.push(`${name}${detail ? `\n      ${String(detail).slice(0, 600)}` : ""}`); }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitFor(pred, ms = 15000, every = 100) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = pred();
    if (v) return v;
    await sleep(every);
  }
  return null;
}

/* ---------- fake Discord ---------- */

const calls = [];   // { method, token, kind: "edit"|"followup", body, at }
let throttleNext = 0;
const discord = http.createServer((req, res) => {
  let raw = "";
  req.on("data", c => (raw += c));
  req.on("end", () => {
    const m = req.url.match(/^\/webhooks\/(\d+)\/([^/?]+)(\/messages\/@original)?/);
    if (!m) { res.writeHead(404).end("{}"); return; }
    // Hands out a 429 now and then, so the server has to honour retry_after.
    if (throttleNext > 0 && req.method === "PATCH") {
      throttleNext--;
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "You are being rate limited.", retry_after: 0.4, global: false }));
      calls.push({ method: req.method, token: m[2], kind: "throttled", body: null, at: Date.now() });
      return;
    }
    let body = null;
    try { body = JSON.parse(raw); } catch {}
    calls.push({ method: req.method, app: m[1], token: m[2], kind: m[3] ? "edit" : "followup", body, at: Date.now() });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: String(calls.length) }));
  });
});

const forToken = t => calls.filter(c => c.token === t);
const isFinal = c => c.kind === "edit" && c.body?.embeds?.[0]?.title && !/Investigating/.test(c.body.embeds[0].title) &&
  !(c.body.components || []).some(r => r.components?.some(b => /^osint_stop:/.test(b.custom_id || "")));
const finalFor = t => forToken(t).find(isFinal);

/* ---------- the server under test ---------- */

function freePort() {
  return new Promise(resolve => {
    const s = http.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function startServer(extraEnv) {
  const port = await freePort();
  const log = [];
  const child = spawn(process.execPath, ["server.js"], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      NODE_ENV: "test",
      AWARE_TEST_FAKE_CLAUDE: "1",
      AWARE_API_SECRET: SECRET,
      AWARE_ALLOWED_DISCORD_IDS: `${OWNER}, 333333333333333333`,
      DISCORD_API_BASE: `http://127.0.0.1:${discord.address().port}/`,
      AWARE_SPEND_FILE: path.join(os.tmpdir(), `aware-test-spend-${process.pid}-${port}.json`),
      ...extraEnv
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  child.stdout.on("data", d => log.push(String(d)));
  child.stderr.on("data", d => log.push(String(d)));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    if (child.exitCode != null) break;
    try { if ((await fetch(`${base}/api/sources`)).ok) return { base, child, log, spendFile: child.spawnargs && extraEnv }; } catch {}
    await sleep(100);
  }
  child.kill("SIGTERM");
  throw new Error(`server.js did not start:\n${log.join("")}`);
}

function stopServer(s) {
  if (s && s.child.exitCode == null) s.child.kill("SIGTERM");   // by PID, never by name
}

async function api(base, route, body, { secret = SECRET, method = "POST" } = {}) {
  const res = await fetch(base + route, {
    method,
    headers: { "content-type": "application/json", ...(secret ? { authorization: `Bearer ${secret}` } : {}) },
    body: method === "POST" ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, text, json };
}

let tokenN = 0;
const newToken = label => `tok-${label}-${++tokenN}-aaaaaaaaaaaaaaaaaaaa`;

function investigate(base, task, { token = newToken("t"), user = OWNER, priv = true } = {}) {
  return api(base, "/api/investigate", {
    task, discord: { application_id: APP, token }, user_id: user, private: priv
  }).then(r => ({ ...r, token }));
}

/* ---------- the tests ---------- */

async function main() {
  await new Promise(r => discord.listen(0, "127.0.0.1", r));
  let A = null, B = null;
  try {
    A = await startServer({ AWARE_DAILY_BUDGET_USD: "50" });

    // --- auth gate: indistinguishable from a missing file ---
    const staticMiss = await fetch(`${A.base}/api/nothing-here`);
    const staticText = await staticMiss.text();
    let r = await api(A.base, "/api/investigate", { task: "x" }, { secret: null });
    check("no secret -> 404", r.status === 404 && r.text === staticText, `${r.status} ${r.text}`);
    r = await api(A.base, "/api/investigate", { task: "x" }, { secret: "wrong" });
    check("wrong secret -> 404", r.status === 404, `${r.status}`);
    r = await api(A.base, "/api/investigate", null, { method: "GET" });
    check("GET with the right secret -> 404", r.status === 404, `${r.status}`);
    r = await api(A.base, "/api/investigate/stop", { run_id: "x" }, { secret: "wrong" });
    check("stop with wrong secret -> 404", r.status === 404, `${r.status}`);
    r = await api(A.base, "/api/investigate", { task: "x", discord: { application_id: APP, token: "bad/../token" }, user_id: OWNER });
    check("malformed token rejected (400)", r.status === 400, `${r.status} ${r.text}`);
    check("nothing was sent to Discord for rejected requests", calls.length === 0, JSON.stringify(calls));

    // --- allowlist ---
    r = await investigate(A.base, "check example.org", { user: "999999999999999999" });
    check("unlisted user is refused", r.status === 200 && r.json?.refused === "not_allowed", r.text);
    const refusal = forToken(r.token)[0];
    check("the refusal is posted to Discord", r.json?.posted === true && refusal?.method === "PATCH" &&
      /allowlist/.test(refusal.body?.embeds?.[0]?.description || ""), JSON.stringify(refusal));

    // --- a full run ---
    throttleNext = 1;   // the very first edit draws a 429 and must be retried
    r = await investigate(A.base, "Investigate the number +1 415 555 2671 and example.org");
    check("start returns 202 with a run_id", r.status === 202 && /^[0-9a-f]{16}$/.test(r.json?.run_id || ""), r.text);
    const fullToken = r.token, fullRun = r.json?.run_id;
    const fullFinal = await waitFor(() => finalFor(fullToken), 20000);
    check("full run produces a final report", !!fullFinal, JSON.stringify(forToken(fullToken).map(c => c.body?.embeds?.[0]?.title)));
    const fullCalls = forToken(fullToken);
    check("a 429 from Discord was waited out", calls.some(c => c.kind === "throttled" && c.token === fullToken));
    const progress = fullCalls.filter(c => c.kind === "edit" && /Investigating/.test(c.body?.embeds?.[0]?.title || ""));
    check("progress edits came before the report", progress.length >= 1 && progress[0].at <= fullFinal.at, `${progress.length} progress edits`);
    const stopBtn = progress[0]?.body?.components?.[0]?.components?.[0];
    check("progress view has a Stop button for the owner",
      stopBtn?.custom_id === `osint_stop:${fullRun}:${OWNER}` && stopBtn.style === 4, JSON.stringify(stopBtn));
    check("progress view carries the OSINT mode label", /🛡️ OSINT mode/.test(progress[0]?.body?.embeds?.[0]?.title || ""));
    check("progress view shows step, elapsed and time left",
      progress.some(c => /Step \d+ · ⏱ \d+:\d\d.*(left)/.test(c.body.embeds[0].description)),
      progress.map(c => c.body.embeds[0].description).join("\n---\n"));
    const fd = fullFinal?.body?.embeds?.[0];
    check("final report is the write-up", /REPORT-MARKER/.test(fd?.description || "") && /complete/.test(fd?.title || ""), JSON.stringify(fd));
    check("final report lists the skipped manual lookup with its link",
      /Needs doing by hand/.test(fd?.description || "") && /example\.org\/search\?q=example\(1%29/.test(fd?.description || ""),
      fd?.description);
    check("final report has a cost/time footer", /step.*lookup.*⏱ \d+:\d\d · ~\$/.test(fd?.footer?.text || ""), fd?.footer?.text);
    check("final report removes the Stop button (private: no buttons)",
      Array.isArray(fullFinal?.body?.components) && fullFinal.body.components.length === 0, JSON.stringify(fullFinal?.body?.components));
    check("no edits land after the final one", fullCalls.filter(c => c.kind === "edit" && c.at > fullFinal.at).length === 0);
    check("mentions are disabled", fullFinal?.body?.allowed_mentions?.parse?.length === 0);
    check("progress edits are throttled (>= ~1s apart)",
      progress.every((c, i) => i === 0 || c.at - progress[i - 1].at >= 900),
      progress.map(c => c.at - progress[0].at).join(","));

    // --- long report, private: follow-ups must stay ephemeral ---
    r = await investigate(A.base, "LONGREPORT check example.org", { priv: true });
    const longPriv = r.token;
    await waitFor(() => finalFor(longPriv), 20000);
    await sleep(1500);
    let lc = forToken(longPriv);
    let fin = lc.find(isFinal), fups = lc.filter(c => c.kind === "followup");
    const allDesc = [fin, ...fups].map(c => c?.body?.embeds?.[0]?.description || "");
    check("long private report is split into follow-ups", fups.length >= 1, `${fups.length} follow-ups`);
    check("every piece fits an embed (<= 4096) and a message (<= 6000)",
      allDesc.every(d => d.length <= 4096) &&
      [fin, ...fups].every(c => JSON.stringify(c.body.embeds).length < 6000),
      allDesc.map(d => d.length).join(","));
    check("private follow-ups carry the ephemeral flag (64)", fups.every(c => c.body.flags === 64), JSON.stringify(fups.map(c => c.body.flags)));
    check("nothing of the report is lost", /LAST-LINE-MARKER/.test(allDesc.join("")) && /Finding 30:/.test(allDesc.join("")));
    check("the first message says more follows", /continued below/.test(fin?.body?.embeds?.[0]?.footer?.text || ""));

    // --- long report, public: no ephemeral flag, Delete buttons ---
    r = await investigate(A.base, "LONGREPORT again", { priv: false });
    const longPub = r.token;
    await waitFor(() => finalFor(longPub), 20000);
    await sleep(1500);
    lc = forToken(longPub);
    fin = lc.find(isFinal); fups = lc.filter(c => c.kind === "followup");
    check("public follow-ups are not ephemeral", fups.length >= 1 && fups.every(c => c.body.flags === undefined), JSON.stringify(fups.map(c => c.body.flags)));
    check("public messages carry a Delete button",
      [fin, ...fups].every(c => c.body.components?.[0]?.components?.[0]?.custom_id === "del:msg:x"));

    // --- stop mid-run, and the busy limit ---
    const s1 = await investigate(A.base, "SLOW investigation one");
    const s2 = await investigate(A.base, "SLOW investigation two");
    check("two runs can go at once", s1.status === 202 && s2.status === 202, `${s1.text} ${s2.text}`);
    const s3 = await investigate(A.base, "SLOW investigation three");
    check("a third is refused as busy", s3.json?.refused === "busy" &&
      /already running 2/.test(forToken(s3.token)[0]?.body?.embeds?.[0]?.description || ""), s3.text);
    await waitFor(() => forToken(s1.token).filter(c => c.kind === "edit").length >= 2, 10000);
    r = await api(A.base, "/api/investigate/stop", { run_id: s1.json.run_id, user_id: "333333333333333333" });
    check("someone else cannot stop the run (403)", r.status === 403, r.text);
    const stopAt = Date.now();
    r = await api(A.base, "/api/investigate/stop", { run_id: s1.json.run_id, user_id: OWNER });
    check("the owner can stop it", r.status === 200 && r.json?.ok, r.text);
    const stopped = await waitFor(() => finalFor(s1.token), 10000);
    check("a stopped run posts a Stopped message promptly",
      !!stopped && /Stopped/.test(stopped.body.embeds[0].title) && stopped.at - stopAt < 5000,
      JSON.stringify(stopped?.body?.embeds?.[0]?.title));
    check("the stopped message keeps the working notes", /Working notes so far|Plan/.test(stopped?.body?.embeds?.[0]?.description || ""),
      stopped?.body?.embeds?.[0]?.description);
    r = await api(A.base, "/api/investigate/stop", { run_id: s1.json.run_id, user_id: OWNER });
    check("stopping a finished run -> 410", r.status === 410, `${r.status}`);
    await api(A.base, "/api/investigate/stop", { run_id: s2.json.run_id, user_id: OWNER });
    await waitFor(() => finalFor(s2.token), 10000);
    await sleep(300);
    const s4 = await investigate(A.base, "check example.org once the queue is free");
    check("after stopping, a new run is accepted", s4.status === 202, s4.text);
    await waitFor(() => finalFor(s4.token), 20000);

    stopServer(A); A = null;

    // --- time limit and budget, on a server with tiny limits ---
    B = await startServer({ AWARE_DAILY_BUDGET_USD: "3", AWARE_TEST_WRAP_MS: "2500", AWARE_TEST_HARD_MS: "9000" });
    r = await investigate(B.base, "SLOW investigation that runs out of time");
    const timed = await waitFor(() => finalFor(r.token), 20000);
    check("a run at the time limit wraps up with a report",
      !!timed && /time limit/.test(timed.body.embeds[0].title) && /WRAPUP-MARKER/.test(timed.body.embeds[0].description),
      JSON.stringify(timed?.body?.embeds?.[0]));
    check("…and finishes inside the hard limit", timed && timed.at - forToken(r.token)[0].at < 9000 + 3000);

    r = await investigate(B.base, "EXPENSIVE investigation");
    check("an expensive run starts while under budget", r.status === 202, r.text);
    const broke = await waitFor(() => finalFor(r.token), 20000);
    check("a run that crosses the budget is stopped with a clear message",
      !!broke && /budget/.test(broke.body.embeds[0].title) && /\$3\.00/.test(broke.body.embeds[0].description),
      JSON.stringify(broke?.body?.embeds?.[0]));
    r = await investigate(B.base, "check example.org");
    check("new runs are refused once the budget is spent", r.json?.refused === "budget" &&
      /budget/.test(forToken(r.token)[0]?.body?.embeds?.[0]?.description || ""), r.text);
    await sleep(800);
    const spendFiles = fs.readdirSync(os.tmpdir()).filter(f => f.startsWith(`aware-test-spend-${process.pid}-`));
    const spent = spendFiles.map(f => JSON.parse(fs.readFileSync(path.join(os.tmpdir(), f), "utf8")));
    check("spend is persisted per UTC day", spent.some(s => s.day === new Date().toISOString().slice(0, 10) && s.usd >= 3),
      JSON.stringify(spent));
    spendFiles.forEach(f => fs.unlinkSync(path.join(os.tmpdir(), f)));

    // The fake model must be unreachable outside NODE_ENV=test.
    const src = fs.readFileSync(path.join(ROOT, "investigate.js"), "utf8");
    check("the fake model is gated on NODE_ENV=test", /testing && env\.AWARE_TEST_FAKE_CLAUDE === "1"/.test(src));
  } finally {
    stopServer(A);
    stopServer(B);
    discord.close();
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  if (failures.length) console.log("\nFailures:\n- " + failures.join("\n- "));
  process.exit(fail ? 1 : 0);
}

main().catch(err => { console.error(err); process.exit(1); });
