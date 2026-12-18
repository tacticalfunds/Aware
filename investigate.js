/**
 * Investigations started from Discord, run on this server.
 *
 * Tactility (a Discord user-installed app on Cloudflare Workers) has an OSINT
 * mode in which /ask runs an Aware investigation instead of answering. A Worker
 * cannot keep working for minutes after it has replied to Discord, and an
 * investigation takes minutes, so the Worker only acknowledges the interaction
 * and hands it here: POST /api/investigate with the interaction's webhook token.
 * From then on this server runs the investigation and edits the Discord message
 * itself — progress while it works, the report at the end. Interaction webhooks
 * authenticate with the token alone, so no bot token is involved.
 *
 * The agent is NOT reimplemented here. The browser's own scripts are loaded
 * into a Node `vm` context with a handful of shims (window, navigator.onLine,
 * a no-op localStorage, fetch), so a Discord run uses exactly the loop, tools,
 * prompts, cost meter and correlator a visitor to the site gets. A second copy
 * would drift from the first within a week.
 *
 * Limits that shape the design:
 * - Discord's interaction token expires 15 minutes after the command. A run is
 *   asked for its write-up at about 10.5 minutes and cut off at 13, leaving time
 *   to post the report while the token still works.
 * - The server pays for these runs (ANTHROPIC_API_KEY), so there is a daily
 *   budget, an allowlist of Discord users, and at most two runs at once.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");
const crypto = require("crypto");

/* ---------- configuration ---------- */

// The site's default model (main.js) and its routing worker (agent.js).
const DEFAULT_MODEL = "claude-sonnet-5";
const DEFAULT_WORKER_MODEL = "claude-haiku-4-5";

const MAX_CONCURRENT = 2;

/*
 * The interaction token lasts 15 minutes from the command. Two minutes of
 * margin covers posting a long report as several messages, and the write-up
 * itself gets the 2.5 minutes before that.
 */
const HARD_LIMIT_MS = 13 * 60 * 1000;
const WRAP_UP_AT_MS = 10.5 * 60 * 1000;

/*
 * Discord rate-limits webhook edits per token. One edit every three seconds
 * keeps a progress view feeling live without drawing 429s; a phase change is
 * worth showing sooner, but still not more than once a second.
 */
const EDIT_GAP_MS = 3000;
const PHASE_EDIT_GAP_MS = 1000;
const HEARTBEAT_MS = 10000;   // elapsed time and the estimate move even when nothing else does

// Discord: an embed description holds 4096 characters, a whole message's
// embeds 6000. Chunks stay under the first with room for a title and footer.
const CHUNK_LIMIT = 4000;
const MAX_FOLLOWUPS = 9;

// Mirrors the site's progress strip (main.js).
const TYPICAL_STEPS = 8;
const TYPICAL_STEP_MS = 12000;
const PHASE_LABEL = {
  planning: "Planning",
  thinking: "Reading results",
  lookups: "Running lookups",
  writing: "Writing the report"
};

const COLORS = { working: 0x5865f2, done: 0x2ecc71, stopped: 0x95a5a6, warn: 0xe67e22, error: 0xe74c3c };
const LABEL = "🛡️ OSINT mode";

/*
 * The scripts index.html loads, in its order, minus the UI (main.js) and exifr
 * (no images reach a Discord run). Everything the agent calls lives in these.
 */
const AGENT_SCRIPTS = [
  "assets/vendor/libphonenumber-max.js",
  "assets/vendor/suncalc-global.js",
  "assets/js/area-codes.js",
  "assets/js/tools-data.js",
  "assets/js/chatbot.js",
  "assets/js/correlate.js",
  "assets/js/entities.js",
  "assets/js/proxy.js",
  "assets/js/tools/geo.js",
  "assets/js/tools/datasets.js",
  "assets/js/tools/review.js",
  "assets/js/tools/scene.js",
  "assets/js/tools/image.js",
  "assets/js/tools/metadata.js",
  "assets/js/tools/visual.js",
  "assets/js/tools/photos.js",
  "assets/js/tools/records.js",
  "assets/js/live-lookup.js",
  "assets/js/agent.js"
];

// The keys a visitor would paste into AI settings, taken from the server's env
// instead, since the server is the one running these lookups.
const LIVE_KEY_ENV = {
  shodan: "SHODAN_KEY",
  virustotal: "VIRUSTOTAL_KEY",
  abuseipdb: "ABUSEIPDB_KEY",
  etherscan: "ETHERSCAN_KEY",
  hibp: "HIBP_KEY",
  veriphone: "VERIPHONE_KEY",
  ipqs: "IPQS_KEY"
};

const WRAP_UP_TASK =
  "Time is nearly up: this run answers a Discord message, and Discord only allows that message to be " +
  "edited for 15 minutes. Do not call any more tools. Write the **Findings** and **Assessment** now from " +
  "what has already been established, and say plainly what was left unchecked.";

function frameTask(task) {
  return `${task}\n\n` +
    "[How this run works — it was started from Discord and runs unattended on the server:\n" +
    "- Nobody can answer a manual hand-off. request_manual_lookup and reverse_image_search are skipped " +
    "automatically and listed at the end of the report for the user to do by hand, so still use " +
    "request_manual_lookup for a lookup that matters: that records its exact URL.\n" +
    "- No diagram can be displayed. Do not call annotate_image or plot_triangulation; give coordinates " +
    "and bearings in the text.\n" +
    "- The report is read in Discord. Keep Findings and Assessment tight — under about 4,000 characters " +
    "where the evidence allows.\n" +
    "- The run is capped at about 13 minutes.]";
}

/* ---------- small helpers ---------- */

const sleep = ms => new Promise(r => setTimeout(r, ms));
const today = () => new Date().toISOString().slice(0, 10);   // UTC day
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function fmtClock(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function fmtRemaining(ms) {
  const lo = ms * 0.7, hi = ms * 1.4;
  if (hi < 60000) return "under a minute left";
  const m = x => Math.max(1, Math.round(x / 60000));
  return m(lo) === m(hi) ? `~${m(hi)} min left` : `~${m(lo)}–${m(hi)} min left`;
}

const fmtMoney = d => (d < 0.01 ? `$${d.toFixed(4)}` : `$${d.toFixed(2)}`);

/** Constant-time compare of a presented bearer secret, by digest so lengths can't leak. */
function secretMatches(given, expected) {
  if (!expected || !given) return false;
  const a = crypto.createHash("sha256").update(given).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function readJson(req, limit) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", c => {
      raw += c;
      if (raw.length > limit) { reject(Object.assign(new Error("Body too large"), { status: 413 })); req.destroy(); }
    });
    req.on("end", () => {
      try { resolve(JSON.parse(raw || "{}")); }
      catch { reject(Object.assign(new Error("Body is not JSON"), { status: 400 })); }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

/**
 * Splits text into pieces of at most `limit`, preferring paragraph breaks, then
 * line breaks, so a blockquote or a list item is not cut in half where it can
 * be helped.
 */
function splitText(text, limit) {
  const out = [];
  let rest = text.trim();
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n\n", limit);
    if (cut < limit * 0.5) cut = rest.lastIndexOf("\n", limit);
    if (cut < limit * 0.5) cut = rest.lastIndexOf(" ", limit);
    if (cut <= 0) cut = limit;
    out.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}

/* ---------- the agent, loaded from the browser scripts ---------- */

let compiled = null;

function agentScripts(root) {
  if (!compiled) {
    compiled = AGENT_SCRIPTS.map(f =>
      new vm.Script(fs.readFileSync(path.join(root, f), "utf8"), { filename: f }));
  }
  return compiled;
}

/**
 * A fresh context per run: the scripts keep module-level state (the proxy's
 * source table, the image metadata list), and two runs sharing one would see
 * each other's. Compiling once and running per context keeps this cheap.
 */
async function makeAgentContext(root, base) {
  // Paths the page would resolve against its own origin resolve against this
  // server instead. Proxy.base covers the proxy; this catches anything else.
  const localFetch = (input, init) =>
    fetch(typeof input === "string" && input.startsWith("/") ? base + input : input, init);

  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask, structuredClone,
    AbortController, AbortSignal, URL, URLSearchParams, TextEncoder, TextDecoder,
    Headers, Request, Response, FormData, Blob, atob, btoa,
    crypto: globalThis.crypto,
    fetch: localFetch,
    // A server is always "online"; the agent only uses this to wait out a phone
    // losing signal, which cannot happen here.
    navigator: { onLine: true, userAgent: "Aware server" },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {}, clear() {} },
    addEventListener() {}, removeEventListener() {}
  };
  const ctx = vm.createContext(sandbox, { name: "aware-agent" });
  vm.runInContext("var window = globalThis, self = globalThis;", ctx);
  for (const script of agentScripts(root)) script.runInContext(ctx);
  vm.runInContext(`Proxy.base = ${JSON.stringify(base)};`, ctx);
  // The same probe the page makes, so source availability matches the site's.
  await vm.runInContext("Proxy.detect()", ctx);
  return ctx;
}

/* ---------- the investigator ---------- */

function createInvestigator({ root, port, env = process.env }) {
  const secret = env.AWARE_API_SECRET || "";
  const allowed = new Set(String(env.AWARE_ALLOWED_DISCORD_IDS || "").split(",").map(s => s.trim()).filter(Boolean));
  const budgetRaw = Number(env.AWARE_DAILY_BUDGET_USD);
  const budget = env.AWARE_DAILY_BUDGET_USD != null && env.AWARE_DAILY_BUDGET_USD !== "" && Number.isFinite(budgetRaw)
    ? budgetRaw : 5;
  const model = env.AWARE_MODEL || DEFAULT_MODEL;
  // Off by default, as on the site. "on" routes mechanical steps to the worker.
  const workerModel = /^(on|1|true)$/i.test(env.AWARE_ROUTING || "")
    ? (env.AWARE_WORKER_MODEL || DEFAULT_WORKER_MODEL) : null;
  const discordBase = (env.DISCORD_API_BASE || "https://discord.com/api/v10").replace(/\/+$/, "");
  const spendFile = env.AWARE_SPEND_FILE || path.join(os.tmpdir(), "aware-discord-spend.json");
  const base = `http://127.0.0.1:${port}`;

  const liveKeys = {};
  for (const [name, envName] of Object.entries(LIVE_KEY_ENV)) if (env[envName]) liveKeys[name] = env[envName];

  /*
   * Test hooks. Only ever honoured under NODE_ENV=test, so a stray variable on
   * a real deployment cannot swap the model for a script or shorten the limits.
   */
  const testing = env.NODE_ENV === "test";
  const makeFakeClaude = testing && env.AWARE_TEST_FAKE_CLAUDE === "1" ? require("./tools/fake-claude.js") : null;
  const hardLimitMs = testing && Number(env.AWARE_TEST_HARD_MS) > 0 ? Number(env.AWARE_TEST_HARD_MS) : HARD_LIMIT_MS;
  const wrapUpAtMs = testing && Number(env.AWARE_TEST_WRAP_MS) > 0 ? Number(env.AWARE_TEST_WRAP_MS) : WRAP_UP_AT_MS;

  const runs = new Map();   // run_id -> run

  /* ----- spend, per UTC day ----- */

  /*
   * Kept in memory and mirrored to a small JSON file, so a restart on the same
   * machine does not reset the day's count. On a host whose disk does not
   * survive a redeploy that only resets it at a deploy, which is acceptable for
   * a guard rail; the file sits outside the served folder by default.
   */
  let spend = { day: today(), usd: 0 };
  try {
    const saved = JSON.parse(fs.readFileSync(spendFile, "utf8"));
    if (saved && saved.day === today() && Number.isFinite(saved.usd)) spend = saved;
  } catch { /* no file yet */ }

  let saveTimer = null;
  const saveSpend = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      fs.writeFile(spendFile, JSON.stringify(spend), err => {
        if (err) console.error(`Could not save Discord spend to ${spendFile}: ${err.message}`);
      });
    }, 500);
  };
  const spentToday = () => {
    if (spend.day !== today()) spend = { day: today(), usd: 0 };
    return spend.usd;
  };
  const charge = usd => {
    spentToday();
    spend.usd += usd;
    saveSpend();
  };

  /* ----- Discord ----- */

  /**
   * One call to the interaction webhook. 429s are waited out (Discord says how
   * long); a 404 straight after the hand-off is retried briefly, because the
   * Worker's deferred reply may not have landed at Discord when the first edit
   * arrives.
   */
  async function discord(method, route, body, { retries = 3, early = false } = {}) {
    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      let res;
      try {
        res = await fetch(discordBase + route, {
          method,
          headers: { "content-type": "application/json", "user-agent": "DiscordBot (https://github.com/tacticalfunds/Aware, 1.0)" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(15000)
        });
      } catch (err) {
        lastErr = err;
        if (attempt < retries) await sleep(1000 * 2 ** attempt);
        continue;
      }
      if (res.status === 429) {
        const j = await res.json().catch(() => ({}));
        const after = Number(j.retry_after ?? res.headers.get("retry-after")) || 1;
        if (attempt >= retries) return { ok: false, status: 429, retryAfter: after };
        await sleep(Math.min(after, 30) * 1000);
        continue;
      }
      if (res.ok) { await res.arrayBuffer().catch(() => {}); return { ok: true, status: res.status }; }
      const detail = (await res.text().catch(() => "")).slice(0, 300);
      if (early && res.status === 404 && attempt < retries) { await sleep(1000); continue; }
      return { ok: false, status: res.status, detail };
    }
    return { ok: false, status: 0, detail: lastErr ? lastErr.message : "network error" };
  }

  const originalRoute = r => `/webhooks/${r.appId}/${r.token}/messages/@original`;
  const followupRoute = r => `/webhooks/${r.appId}/${r.token}`;
  const NO_PINGS = { parse: [] };   // a report quoting "@everyone" must not ping anyone

  /** A plain notice in place of the deferred reply: refusals and setup problems. */
  function notice(appId, token, title, text, color = COLORS.warn) {
    return discord("PATCH", `/webhooks/${appId}/${token}/messages/@original`, {
      content: "",
      embeds: [{ title: `${LABEL} · ${title}`, description: text, color }],
      components: [],
      allowed_mentions: NO_PINGS
    }, { early: true });
  }

  /* ----- the progress view ----- */

  function stopRow(run) {
    return {
      type: 1,
      components: [{ type: 2, style: 4, label: "Stop", emoji: { name: "⏹️" }, custom_id: `osint_stop:${run.id}:${run.userId}` }]
    };
  }

  function progressView(run) {
    const now = Date.now();
    const active = now - run.started;
    if (run.step >= run.expected - 1 && run.phase !== "writing") run.expected = run.step + 2;
    const perStep = run.step > 0 ? active / run.step : TYPICAL_STEP_MS;
    let left = run.phase === "writing" ? perStep : Math.max(1, run.expected - run.step) * perStep;
    left = Math.min(left, Math.max(0, hardLimitMs - active));

    const label = PHASE_LABEL[run.phase] || run.phase;
    const lines = [
      `🔎 **${label}**${run.detail ? `: ${run.detail}` : ""}`,
      `Step ${run.step + 1} · ⏱ ${fmtClock(active)}` +
        (run.cost ? ` · ~${fmtMoney(run.cost)} so far` : "") + ` · ${fmtRemaining(left)}`,
      "",
      `> ${clip(run.task.replace(/\s+/g, " "), 300)}`
    ];
    return {
      content: "",
      embeds: [{
        title: `${LABEL} · Investigating`,
        description: lines.join("\n"),
        color: COLORS.working,
        footer: { text: `Aware · wraps up by ${Math.round(hardLimitMs / 60000)} min — Discord replies can only be edited for 15` }
      }],
      components: [stopRow(run)],
      allowed_mentions: NO_PINGS
    };
  }

  function editProgress(run) {
    if (run.finalizing || run.editing) return;
    const now = Date.now();
    if (now < run.nextEditAt) return;
    const gap = now - run.lastEditAt;
    const due = (run.urgent && gap >= PHASE_EDIT_GAP_MS) || (run.dirty && gap >= EDIT_GAP_MS) || gap >= HEARTBEAT_MS;
    if (!due) return;
    run.urgent = run.dirty = false;
    run.lastEditAt = now;
    run.editing = discord("PATCH", originalRoute(run), progressView(run), { retries: 0 })
      .then(r => { if (r.status === 429) run.nextEditAt = Date.now() + r.retryAfter * 1000; })
      .catch(() => {})
      .finally(() => { run.editing = null; });
  }

  /* ----- the final message ----- */

  function reportText(run) {
    return run.turns.filter(t => t.calls === 0).map(t => t.texts.join("\n\n")).join("\n\n").trim();
  }

  function workingNotes(run) {
    return run.turns.map(t => t.texts.join("\n\n")).filter(Boolean).join("\n\n").trim();
  }

  function connectionsText(run) {
    const conns = (run.board?.connections || []).filter(c => c.strength !== "weak").slice(0, 6);
    if (!conns.length) return "";
    return "**Connections noticed** (automatic — leads, not conclusions)\n" + conns.map(c =>
      `- [${c.strength}] ${c.aValue}${c.bValue ? ` ↔ ${c.bValue}` : ""}: ${clip(c.reason, 160)}`).join("\n");
  }

  function manualText(run) {
    if (!run.manual.length) return "";
    const link = u => `[open](${String(u).replace(/\)/g, "%29")})`;
    return "**Needs doing by hand** (this run was unattended, so these were skipped)\n" + run.manual.slice(0, 10).map(m => {
      const where = m.url ? link(m.url) : (m.links || []).slice(0, 5).map(l => `[${l.name}](${String(l.url).replace(/\)/g, "%29")})`).join(" · ");
      return `- **${m.tool_name}** — ${where}${m.what_to_copy ? ` — look for: ${clip(m.what_to_copy, 160)}` : ""}`;
    }).join("\n");
  }

  const OUTCOMES = {
    done:    { title: "✅ Investigation complete", color: COLORS.done },
    time:    { title: "⏱ Wrapped up at the time limit", color: COLORS.warn,
               note: "_Discord only lets this reply be edited for 15 minutes, so the run was asked for its write-up early._" },
    timeout: { title: "⏱ Stopped at the time limit — findings so far", color: COLORS.warn,
               note: "_Discord only lets this reply be edited for 15 minutes, so the run was cut off before it finished._" },
    stopped: { title: "⏹ Stopped — findings so far", color: COLORS.stopped },
    budget:  { title: "💸 Stopped — daily budget reached", color: COLORS.warn },
    refused: { title: "🚫 Declined", color: COLORS.stopped },
    error:   { title: "⚠️ Ended with an error — findings so far", color: COLORS.error }
  };

  async function postFinal(run, outcome) {
    const o = OUTCOMES[outcome];
    const parts = [];
    if (o.note) parts.push(o.note);
    if (outcome === "budget") {
      parts.push(`_The Discord investigations budget for today (${fmtMoney(budget)}, UTC) has been spent. ` +
        `What was found before that is below._`);
    }
    if (outcome === "error") parts.push(`**Error:** ${clip(run.error, 500)}`);
    if (outcome === "refused") parts.push(run.refusal);

    const report = reportText(run);
    if (report) parts.push(report);
    else if (outcome !== "refused") {
      const notes = workingNotes(run);
      parts.push(notes ? `**Working notes so far**\n\n${notes}` : "_Nothing was established before the run ended._");
    }
    const conns = connectionsText(run);
    if (conns) parts.push(conns);
    const manual = manualText(run);
    if (manual) parts.push(manual);

    let chunks = splitText(parts.join("\n\n"), CHUNK_LIMIT);
    if (chunks.length > MAX_FOLLOWUPS + 1) {
      chunks = chunks.slice(0, MAX_FOLLOWUPS + 1);
      chunks[chunks.length - 1] += "\n\n_…the report ran past what Discord will take in one reply and was cut here._";
    }

    const elapsed = Date.now() - run.started;
    const footer = `${run.apiSteps} step${run.apiSteps === 1 ? "" : "s"} · ${run.toolCalls} lookup${run.toolCalls === 1 ? "" : "s"} · ` +
      `⏱ ${fmtClock(elapsed)} · ~${fmtMoney(run.cost)}`;
    // Public messages carry Tactility's Delete button, as its own posts do: in a
    // DM nobody but the app can remove them. Ephemeral ones can be dismissed.
    const deleteRow = run.private ? [] : [{ type: 1, components: [{ type: 2, style: 2, label: "Delete", custom_id: "del:msg:x" }] }];

    const first = await discord("PATCH", originalRoute(run), {
      content: "",
      embeds: [{
        title: `${LABEL} · ${o.title}`,
        description: chunks[0] || "_No report._",
        color: o.color,
        footer: { text: footer + (chunks.length > 1 ? ` · continued below (${chunks.length - 1} more)` : "") }
      }],
      components: deleteRow,
      allowed_mentions: NO_PINGS
    });
    if (!first.ok) console.error(`Discord run ${run.id}: final edit failed (${first.status} ${first.detail || ""})`);

    for (let i = 1; i < chunks.length; i++) {
      const r = await discord("POST", followupRoute(run), {
        embeds: [{ description: chunks[i], color: o.color, footer: { text: `Part ${i + 1} of ${chunks.length}` } }],
        components: deleteRow,
        allowed_mentions: NO_PINGS,
        // A followup is public unless it says otherwise, even after an
        // ephemeral reply, so a private report has to keep saying so.
        ...(run.private ? { flags: 64 } : {})
      });
      if (!r.ok) { console.error(`Discord run ${run.id}: follow-up ${i} failed (${r.status})`); break; }
    }
  }

  /* ----- one run ----- */

  function onEvent(run, ctx, ev) {
    switch (ev.type) {
      case "progress": {
        const detail = ev.phase === "lookups" && ev.tools?.length
          ? `${ev.tools.length} — ${[...new Set(ev.tools)].slice(0, 3).join(", ")}${ev.tools.length > 3 ? "…" : ""}`
          : "";
        // The wrap-up is a fresh loop, so it opens on "planning"; it is writing.
        const phase = run.wrapped && ev.phase === "planning" ? "writing" : ev.phase;
        if (phase !== run.phase) run.urgent = true;
        run.step = run.stepOffset + ev.step;
        run.phase = phase;
        run.detail = detail;
        run.dirty = true;
        break;
      }
      case "usage": {
        run.cur = { texts: [], calls: 0 };
        run.turns.push(run.cur);
        run.apiSteps++;
        // An unpriced model is charged at the dearest known rate rather than
        // nothing, so the budget still holds if AWARE_MODEL names a new one.
        const cost = ev.stepCost != null ? ev.stepCost : (ctx.estimateCost("claude-opus-5", ev.usage) || 0);
        run.cost += cost;
        charge(cost);
        run.dirty = true;
        if (spentToday() >= budget) stopRun(run, "budget");
        break;
      }
      case "text":
        // The loop's own step-limit note tells the user to say "continue",
        // which a Discord reply cannot do; the wrap-up takes its place.
        if (/^_Stopped after \d+ tool steps/.test(ev.text)) break;
        if (!run.cur) run.turns.push(run.cur = { texts: [], calls: 0 });
        run.cur.texts.push(ev.text);
        break;
      case "tool_call":
        if (run.cur) run.cur.calls++;
        run.toolCalls++;
        break;
      case "entities":
        run.board = ev.board;
        break;
      case "refusal":
        run.refusal = ev.text;
        break;
    }
  }

  function stopRun(run, reason) {
    // A person pressing Stop outranks the clock; the budget outranks both.
    if (!run.reason || reason === "budget" || (reason === "user" && run.reason === "time")) run.reason = reason;
    run.controller.abort();
  }

  async function execute(run) {
    const elapsed = () => Date.now() - run.started;
    let ctx;
    try {
      ctx = await makeAgentContext(root, base);
      // callClaude is the one seam between the loop and the API — the same
      // one eval/run.js --stub replaces in the page.
      if (makeFakeClaude) ctx.callClaude = makeFakeClaude();
    } catch (err) {
      run.error = `Could not start the investigator: ${err.message}`;
      return "error";
    }

    const history = [];
    const common = {
      // The page now defaults to ChatGPT through a local Codex; a server run is
      // paid for with the server's own Claude key, so it always names Claude.
      engine: "claude",
      // Scene mode narrows the tools for an attached photo; Discord runs carry none.
      autoScene: false,
      apiKey: env.ANTHROPIC_API_KEY || "test",
      model,
      workerModel: workerModel && workerModel !== model ? workerModel : null,
      liveKeys,
      history,
      images: [],
      requireVisuals: false,
      onEvent: ev => onEvent(run, ctx, ev),
      onVisual: () => false,
      onManualRequest: async req => {
        if (!run.manual.some(m => m.tool_name === req.tool_name && m.url === req.url)) run.manual.push(req);
        return { skipped: true, note: "this run is unattended (started from Discord), so it has been listed in the report for the user to do by hand" };
      }
    };

    const ticker = setInterval(() => editProgress(run), 250);
    const wrapTimer = setTimeout(() => stopRun(run, "time"), Math.max(0, wrapUpAtMs - elapsed()));
    try {
      await ctx.runInvestigation({ ...common, task: frameTask(run.task), signal: run.controller.signal });
    } catch (err) {
      if (!run.reason) run.error = err.message || String(err);
    }
    clearTimeout(wrapTimer);

    /*
     * The write-up, when the run has none: it was asked to wrap up at the time
     * limit, or it spent its step budget gathering evidence. On the site the
     * user would say "continue"; here the same history is handed back with an
     * instruction to report, under the hard limit.
     */
    const left = hardLimitMs - elapsed();
    const wantsWrapUp = !run.error && !run.refusal && !reportText(run) &&
      (run.reason === "time" || run.reason === null) && spentToday() < budget &&
      left > Math.min(15000, hardLimitMs / 4);   // the 15 s floor scales down with a test's short limit
    if (wantsWrapUp) {
      run.wrapped = true;
      run.controller = new AbortController();
      run.stepOffset = run.step + 1;
      run.phase = "writing"; run.detail = ""; run.urgent = true;
      const hardTimer = setTimeout(() => stopRun(run, "time"), left);
      try {
        await ctx.runInvestigation({ ...common, task: WRAP_UP_TASK, signal: run.controller.signal });
      } catch (err) {
        if (run.reason !== "user" && run.reason !== "budget" && !run.controller.signal.aborted) run.error = err.message || String(err);
      }
      clearTimeout(hardTimer);
    }
    clearInterval(ticker);

    if (run.error) return "error";
    if (run.refusal) return "refused";
    if (run.reason === "user") return "stopped";
    if (run.reason === "budget") return "budget";
    if (run.reason === "time") return reportText(run) ? "time" : "timeout";
    return "done";
  }

  async function start(run) {
    // The first edit doubles as a check that the token works: if Discord will
    // not take it, nobody will ever see this run, so it is not started at all.
    const first = await discord("PATCH", originalRoute(run), progressView(run), { early: true });
    run.lastEditAt = Date.now();
    if (!first.ok && first.status !== 429) {
      console.error(`Discord run ${run.id}: Discord refused the first edit (${first.status}); not running it`);
      runs.delete(run.id);
      return;
    }
    let outcome;
    try {
      outcome = await execute(run);
    } catch (err) {
      run.error = err.message || String(err);
      outcome = "error";
    }
    run.finalizing = true;
    if (run.editing) await run.editing;   // never let a late progress edit land on top of the report
    try {
      await postFinal(run, outcome);
    } catch (err) {
      console.error(`Discord run ${run.id}: posting the report failed — ${err.message}`);
    }
    console.log(`Discord run ${run.id} ${outcome} · ${run.apiSteps} steps · ${fmtMoney(run.cost)} · ` +
      `today ${fmtMoney(spentToday())} of ${fmtMoney(budget)}`);
    runs.delete(run.id);
  }

  /* ----- HTTP ----- */

  // Same answer as a missing file, so the route does not confirm it exists to
  // anyone without the secret — the convention Tactility's relay and /register use.
  const notFound = res => res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");

  const DISCORD_ID = /^\d{5,25}$/;
  const TOKEN = /^[A-Za-z0-9._-]{10,1000}$/;   // goes into a URL path, so nothing else gets through

  async function handleStart(req, res) {
    let body;
    try { body = await readJson(req, 32 * 1024); }
    catch (err) { return sendJson(res, err.status || 400, { error: err.message }); }

    const task = typeof body.task === "string" ? body.task.trim().slice(0, 6000) : "";
    const appId = String(body.discord?.application_id || "");
    const token = String(body.discord?.token || "");
    const userId = String(body.user_id || "");
    if (!task || !DISCORD_ID.test(appId) || !TOKEN.test(token) || !DISCORD_ID.test(userId)) {
      return sendJson(res, 400, { error: "Expected { task, discord: { application_id, token }, user_id, private }" });
    }

    // Refusals are posted to Discord here, since the Worker has already handed
    // the message over. `posted` tells it whether that worked.
    const refuse = async (code, title, text, status = 200) => {
      const r = await notice(appId, token, title, text);
      sendJson(res, status, { refused: code, message: text, posted: r.ok });
    };

    if (!allowed.has(userId)) {
      return refuse("not_allowed", "Not available",
        "OSINT investigations on this Aware server are limited to its owner. Your Discord account is not on its allowlist " +
        "(`AWARE_ALLOWED_DISCORD_IDS`), so nothing was run.");
    }
    if (!env.ANTHROPIC_API_KEY && !makeFakeClaude) {
      return refuse("unconfigured", "Not set up",
        "The Aware server has no `ANTHROPIC_API_KEY`, so it cannot run investigations yet.");
    }
    if (spentToday() >= budget) {
      return refuse("budget", "Daily budget reached",
        `Today's budget for Discord investigations (${fmtMoney(budget)}, resetting at 00:00 UTC) has been spent ` +
        `(${fmtMoney(spentToday())}). Try again tomorrow, or raise \`AWARE_DAILY_BUDGET_USD\`.`);
    }
    if (runs.size >= MAX_CONCURRENT) {
      return refuse("busy", "Busy",
        `Aware is already running ${runs.size} investigations, which is as many as it runs at once. Try again in a few minutes.`);
    }

    const run = {
      id: crypto.randomBytes(8).toString("hex"),
      appId, token, userId, task,
      private: body.private !== false,
      started: Date.now(),
      controller: new AbortController(),
      reason: null, error: null, refusal: null, wrapped: false,
      phase: "planning", detail: "", step: 0, stepOffset: 0, expected: TYPICAL_STEPS,
      cost: 0, apiSteps: 0, toolCalls: 0,
      turns: [], cur: null, board: null, manual: [],
      lastEditAt: 0, nextEditAt: 0, dirty: false, urgent: false, editing: null, finalizing: false
    };
    runs.set(run.id, run);
    sendJson(res, 202, { run_id: run.id });
    console.log(`Discord run ${run.id} started for ${userId}${run.private ? " (private)" : ""}`);
    start(run).catch(err => {
      console.error(`Discord run ${run.id} failed: ${err && err.stack || err}`);
      runs.delete(run.id);
    });
  }

  async function handleStop(req, res) {
    let body;
    try { body = await readJson(req, 4096); }
    catch (err) { return sendJson(res, err.status || 400, { error: err.message }); }
    const run = runs.get(String(body.run_id || ""));
    // 410 rather than 404: 404 is reserved for "no such endpoint" (bad secret).
    if (!run) return sendJson(res, 410, { error: "No such run — it has already finished." });
    if (body.user_id != null && String(body.user_id) !== run.userId) {
      return sendJson(res, 403, { error: "Only the person who started this investigation can stop it." });
    }
    stopRun(run, "user");
    sendJson(res, 200, { ok: true });
  }

  return {
    /** Handles the two routes; anything not authorised gets the generic 404. */
    async handle(req, res, pathname) {
      const auth = String(req.headers.authorization || "");
      const given = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      if (req.method !== "POST" || !secretMatches(given, secret)) return notFound(res);
      if (pathname === "/api/investigate") return handleStart(req, res);
      if (pathname === "/api/investigate/stop") return handleStop(req, res);
      return notFound(res);
    }
  };
}

module.exports = { createInvestigator, splitText };
