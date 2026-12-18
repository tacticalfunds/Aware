#!/usr/bin/env node
/**
 * Scores an eval results file (written by eval/run.js) against eval/tasks.json.
 *
 *   node eval/score.js results.json              score one run
 *   node eval/score.js old.json new.json         compare two runs side by side
 *   node eval/score.js --check                   check every fact's example matches it
 *
 * Options: --tasks path (default eval/tasks.json), --scope report|all, --json.
 *
 * Quality here is deliberately the dumbest measure that can still separate two
 * designs: did the write-up state the facts a good investigation should reach.
 * It does not judge reasoning, sourcing or prose, and a fact the report states
 * for the wrong reason still counts. That is why it is only ever used to compare
 * designs on the same tasks — as an absolute grade it would flatter or punish
 * the matchers more than the agent.
 *
 * The facts are matched against the task's tasks.json entry at SCORING time, not
 * at run time, so fixing a bad matcher re-scores every saved run without paying
 * for the investigations again.
 */

const fs = require("fs");
const path = require("path");

const DEFAULT_TASKS = path.join(__dirname, "tasks.json");

/* ---------- matching ---------- */

/** A matcher is {re} (case-insensitive regex) or {text} (case-insensitive substring). */
function matches(matcher, text) {
  if (!text) return false;
  if (matcher.re) return new RegExp(matcher.re, "i").test(text);
  if (matcher.text) return text.toLowerCase().includes(String(matcher.text).toLowerCase());
  throw new Error(`Matcher ${matcher.id || "?"} has neither "re" nor "text"`);
}

function loadTasks(file) {
  const doc = JSON.parse(fs.readFileSync(file, "utf8"));
  return doc.tasks || doc;
}

/*
 * Which text is scored. The loop writes text on every turn — the plan before the
 * first lookups, running commentary between them — and only the last turn is the
 * report a reader receives. Scoring everything would credit a fact the agent
 * mentioned in passing as a hypothesis and then dropped, so "report" is the
 * default; "all" is there for when a design puts its findings somewhere else.
 */
function scoredText(result, scope) {
  if (scope === "all") return result.transcript || result.report || "";
  return result.report || "";
}

function scoreTask(task, result, scope) {
  const text = scoredText(result, scope);
  const expected = task.expected || [];
  const forbidden = task.forbidden || [];
  const total = expected.reduce((s, f) => s + (f.weight ?? 1), 0) || 1;

  const found = expected.filter(f => matches(f, text));
  const missed = expected.filter(f => !matches(f, text));
  const hits = forbidden.filter(f => matches(f, text));

  const factScore = found.reduce((s, f) => s + (f.weight ?? 1), 0) / total;
  // A wrong claim costs its weight on the same scale as a right one earns, so a
  // report cannot buy back a false statement by also stating a true one.
  const penalty = hits.reduce((s, f) => s + (f.weight ?? 1), 0) / total;

  return {
    id: task.id,
    category: task.category,
    ok: !result.error,
    error: result.error || null,
    factScore,
    quality: Math.max(0, factScore - penalty),
    found: found.map(f => f.id),
    missed: missed.map(f => f.id),
    forbiddenHits: hits.map(f => f.id),
    cost: result.cost?.cost ?? null,
    costPartial: !!result.cost?.partial,
    steps: result.cost?.steps ?? null,
    toolCalls: (result.toolCalls || []).length,
    toolErrors: (result.toolErrors || []).length,
    wallMs: result.wallMs ?? null
  };
}

/* ---------- aggregation ---------- */

const mean = xs => {
  const v = xs.filter(x => typeof x === "number" && isFinite(x));
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
};
const sum = xs => xs.filter(x => typeof x === "number").reduce((a, b) => a + b, 0);

function aggregate(rows) {
  return {
    n: rows.length,
    failed: rows.filter(r => !r.ok).length,
    quality: mean(rows.map(r => r.quality)),
    factScore: mean(rows.map(r => r.factScore)),
    forbiddenHits: sum(rows.map(r => r.forbiddenHits.length)),
    cost: mean(rows.map(r => r.cost)),
    totalCost: sum(rows.map(r => r.cost)),
    steps: mean(rows.map(r => r.steps)),
    toolCalls: mean(rows.map(r => r.toolCalls)),
    toolErrors: mean(rows.map(r => r.toolErrors)),
    wallMs: mean(rows.map(r => r.wallMs))
  };
}

function scoreRun(file, tasks, scope) {
  const run = JSON.parse(fs.readFileSync(file, "utf8"));
  const byId = new Map(tasks.map(t => [t.id, t]));
  const rows = [];
  const unknown = [];
  for (const r of run.results || []) {
    const task = byId.get(r.id);
    if (!task) { unknown.push(r.id); continue; }
    rows.push(scoreTask(task, r, scope));
  }

  const categories = {};
  for (const r of rows) (categories[r.category] ||= []).push(r);

  return {
    file,
    meta: run.meta || {},
    rows,
    unknown,
    byCategory: Object.fromEntries(Object.entries(categories).map(([c, rs]) => [c, aggregate(rs)])),
    overall: aggregate(rows)
  };
}

/* ---------- printing ---------- */

const pct = v => v == null ? "   -" : `${Math.round(v * 100)}%`.padStart(4);
const usd = v => v == null ? "     -" : `$${v.toFixed(v < 0.1 ? 4 : 2)}`.padStart(7);
const secs = ms => ms == null ? "    -" : `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)}s`.padStart(5);
const num = (v, d = 1) => v == null ? "   -" : v.toFixed(d).padStart(4);

function label(run) {
  const m = run.meta;
  const who = [m.label, m.model, m.worker && `worker ${m.worker}`, m.stub && "STUB"].filter(Boolean).join(" · ");
  return `${path.basename(run.file)}${who ? ` (${who})` : ""}`;
}

function printRun(run) {
  console.log(`\n${label(run)}\n`);
  console.log(`${"task".padEnd(24)} ${"qual".padStart(4)}  ${"cost".padStart(7)} ${"time".padStart(5)} steps calls errs  missed / forbidden`);
  for (const r of run.rows) {
    const notes = [
      r.error && `ERROR: ${r.error.slice(0, 60)}`,
      r.costPartial && "cost partial",
      r.missed.length && `missed ${r.missed.join(",")}`,
      r.forbiddenHits.length && `FORBIDDEN ${r.forbiddenHits.join(",")}`
    ].filter(Boolean).join("; ");
    console.log(
      `${r.id.padEnd(24)} ${pct(r.quality)}  ${usd(r.cost)} ${secs(r.wallMs)} ` +
      `${String(r.steps ?? "-").padStart(5)} ${String(r.toolCalls).padStart(5)} ${String(r.toolErrors).padStart(4)}  ${notes}`);
  }

  console.log(`\n${"category".padEnd(14)} ${"n".padStart(2)} ${"qual".padStart(4)}  ${"cost".padStart(7)} ${"time".padStart(5)} steps`);
  for (const [c, a] of Object.entries(run.byCategory)) {
    console.log(`${c.padEnd(14)} ${String(a.n).padStart(2)} ${pct(a.quality)}  ${usd(a.cost)} ${secs(a.wallMs)} ${num(a.steps)}`);
  }
  const o = run.overall;
  console.log(
    `\nOVERALL  ${o.n} tasks${o.failed ? `, ${o.failed} failed` : ""} · quality ${pct(o.quality).trim()} ` +
    `(facts ${pct(o.factScore).trim()}, ${o.forbiddenHits} forbidden hit${o.forbiddenHits === 1 ? "" : "s"}) · ` +
    `mean cost ${usd(o.cost).trim()} (total ${usd(o.totalCost).trim()}) · mean time ${secs(o.wallMs).trim()} · ` +
    `mean steps ${num(o.steps).trim()} · tool calls ${num(o.toolCalls).trim()} (errors ${num(o.toolErrors).trim()})`);
  if (run.unknown.length) console.log(`(ignored results for tasks not in tasks.json: ${run.unknown.join(", ")})`);
}

/*
 * Compare mode. Only tasks present in BOTH runs are compared: a run that was cut
 * short, or used --tasks, would otherwise win or lose on which tasks it happened
 * to include rather than on how it did them.
 */
function printCompare(a, b) {
  const aById = new Map(a.rows.map(r => [r.id, r]));
  const shared = b.rows.filter(r => aById.has(r.id)).map(r => [aById.get(r.id), r]);

  const sign = (v, fmt) => v == null ? "      -" : `${v >= 0 ? "+" : "-"}${fmt(Math.abs(v)).trim()}`.padStart(7);
  const dq = (x, y) => x == null || y == null ? null : y - x;
  const ratio = (x, y) => x && y != null ? `${(y / x).toFixed(2)}x`.padStart(6) : "     -";

  console.log(`\nA = ${label(a)}\nB = ${label(b)}\n`);
  console.log(`${"task".padEnd(24)} ${"qual A".padStart(6)} ${"B".padStart(4)} ${"Δ".padStart(7)}   ${"cost A".padStart(7)} ${"B".padStart(7)} ${"B/A".padStart(6)}   ${"time A".padStart(6)} ${"B".padStart(5)}`);
  for (const [x, y] of shared) {
    console.log(
      `${x.id.padEnd(24)} ${pct(x.quality).padStart(6)} ${pct(y.quality)} ${sign(dq(x.quality, y.quality), v => pct(v))}   ` +
      `${usd(x.cost)} ${usd(y.cost)} ${ratio(x.cost, y.cost)}   ${secs(x.wallMs).padStart(6)} ${secs(y.wallMs)}` +
      `${(x.error || y.error) ? "  (error in " + [x.error && "A", y.error && "B"].filter(Boolean).join("+") + ")" : ""}`);
  }

  const cats = [...new Set(shared.map(([x]) => x.category))];
  console.log(`\n${"category".padEnd(14)} ${"qual A".padStart(6)} ${"B".padStart(4)} ${"Δ".padStart(7)}   ${"cost A".padStart(7)} ${"B".padStart(7)} ${"B/A".padStart(6)}`);
  for (const c of cats) {
    const pair = shared.filter(([x]) => x.category === c);
    const A = aggregate(pair.map(p => p[0])), B = aggregate(pair.map(p => p[1]));
    console.log(`${c.padEnd(14)} ${pct(A.quality).padStart(6)} ${pct(B.quality)} ${sign(dq(A.quality, B.quality), v => pct(v))}   ${usd(A.cost)} ${usd(B.cost)} ${ratio(A.cost, B.cost)}`);
  }

  const A = aggregate(shared.map(p => p[0])), B = aggregate(shared.map(p => p[1]));
  console.log(`\nOVERALL over ${shared.length} shared task(s)`);
  console.log(`  quality      A ${pct(A.quality)}   B ${pct(B.quality)}   Δ ${sign(dq(A.quality, B.quality), v => pct(v)).trim()} points`);
  console.log(`  mean cost    A ${usd(A.cost)}   B ${usd(B.cost)}   B/A ${ratio(A.cost, B.cost).trim()}`);
  console.log(`  mean time    A ${secs(A.wallMs)}   B ${secs(B.wallMs)}   B/A ${ratio(A.wallMs, B.wallMs).trim()}`);
  console.log(`  mean steps   A ${num(A.steps)}   B ${num(B.steps)}`);
  console.log(`  forbidden    A ${A.forbiddenHits}   B ${B.forbiddenHits}    failed  A ${A.failed}   B ${B.failed}`);
  const onlyA = a.rows.filter(r => !b.rows.some(y => y.id === r.id)).map(r => r.id);
  const onlyB = b.rows.filter(r => !aById.has(r.id)).map(r => r.id);
  if (onlyA.length || onlyB.length) {
    console.log(`  not compared: ${[...onlyA.map(i => `${i} (A only)`), ...onlyB.map(i => `${i} (B only)`)].join(", ")}`);
  }
}

/*
 * --check: every fact carries an "example" phrasing, and each must match its own
 * matcher (and each forbidden example its forbidden matcher). A regex typo — an
 * unescaped dot, a missing alternation bracket — otherwise shows up only as a fact
 * no design ever finds, which reads as the agent failing rather than the matcher.
 */
function check(tasks) {
  let bad = 0;
  const ids = new Set();
  for (const t of tasks) {
    if (ids.has(t.id)) { console.log(`duplicate task id ${t.id}`); bad++; }
    ids.add(t.id);
    for (const f of [...(t.expected || []), ...(t.forbidden || [])]) {
      try {
        if (f.example == null) console.log(`${t.id}/${f.id}: no example (not checked)`);
        else if (!matches(f, f.example)) { console.log(`${t.id}/${f.id}: example does not match its matcher`); bad++; }
      } catch (err) { console.log(`${t.id}/${f.id}: ${err.message}`); bad++; }
    }
    // A forbidden pattern that matches one of the task's own expected examples
    // would penalise the right answer.
    for (const f of t.forbidden || []) {
      for (const e of t.expected || []) {
        if (e.example && matches(f, e.example)) { console.log(`${t.id}: forbidden ${f.id} matches expected example ${e.id}`); bad++; }
      }
    }
  }
  console.log(`${tasks.length} tasks checked, ${bad} problem(s).`);
  return bad === 0;
}

/* ---------- cli ---------- */

function main(argv) {
  const files = [];
  const opt = { tasks: DEFAULT_TASKS, scope: "report", json: false, check: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--tasks") opt.tasks = argv[++i];
    else if (a === "--scope") opt.scope = argv[++i];
    else if (a === "--json") opt.json = true;
    else if (a === "--check") opt.check = true;
    else if (a === "-h" || a === "--help") { console.log(fs.readFileSync(__filename, "utf8").split("*/")[0]); return 0; }
    else files.push(a);
  }

  const tasks = loadTasks(opt.tasks);
  if (opt.check) return check(tasks) ? 0 : 1;

  if (files.length < 1 || files.length > 2) {
    console.error("usage: node eval/score.js results.json [other.json] [--scope report|all] [--json]  |  --check");
    return 2;
  }

  const runs = files.map(f => scoreRun(f, tasks, opt.scope));
  if (opt.json) {
    console.log(JSON.stringify(runs.length === 1 ? runs[0] : { a: runs[0], b: runs[1] }, null, 2));
  } else if (runs.length === 1) {
    printRun(runs[0]);
  } else {
    printCompare(runs[0], runs[1]);
  }
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { matches, scoreTask, scoreRun, loadTasks };
