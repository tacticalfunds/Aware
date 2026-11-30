# Investigator eval

A fixed set of tasks run through the real investigator page, so two designs of
the agent can be compared on the same work: how much of what a good
investigation should establish each one reaches, what it costs, and how long it
takes.

## What it measures

Per task, `run.js` records the final report, every tool call (input, ok/error,
latency), tool errors, skipped manual hand-offs, steps, tokens and estimated cost
(from the agent's own `cost` event), wall time, and the evidence board's
entities. `score.js` then gives each task:

- **quality** — the weighted share of the task's `expected` facts found in the
  report, minus the weight of any `forbidden` matches;
- cost, time, steps, tool calls and tool errors.

and averages them per category and overall. "Report" means the text of the
turns that made no tool calls — the write-up the user reads. `--scope all` scores
every line the agent wrote instead.

Facts live in `tasks.json` and are matched at scoring time, so fixing a matcher
re-scores old runs for free.

## Running it

Needs Node 18+ and Playwright with Chromium (the harness uses an installed copy;
it adds no dependencies). It starts `server.js` on port 8787 unless a server is
already answering there, and stops it afterwards.

```sh
# Baseline for the current design (≈19 investigations; real money and ~an hour)
ANTHROPIC_API_KEY=sk-ant-... npm run eval -- --label baseline

# The same with Haiku on the mechanical steps
npm run eval -- --key sk-ant-... --worker claude-haiku-4-5 --label routed

# A subset, or another model
node eval/run.js --tasks ip-google-dns,cve-log4shell --model claude-opus-5

# Score one run, or compare two (A = first, B = second)
node eval/score.js eval/results/<file>.json
node eval/score.js eval/results/baseline.json eval/results/new-design.json

# Check every fact's example phrase matches its own matcher (after editing tasks.json)
node eval/score.js --check
```

Results go to `eval/results/` (git-ignored) unless `--out` says otherwise. The
file is rewritten after each task, so an interrupted run keeps what it finished.

`--stub` runs the whole pipeline without an API key: `window.callClaude` is
replaced by a scripted fake that calls one or two real tools, then writes a
report stating a deterministic share (`--stub-recall`, default 0.5) of each
task's expected facts. Use it to check the harness still works after the agent
changes; its numbers mean nothing.

## Reading the scores

- Compare designs **on the same task file, same day, same network**. The
  absolute percentage depends as much on the matchers as on the agent.
- A quality delta of a few points on 19 tasks is noise — model output varies run
  to run. Run each design two or three times before believing a small gap.
- Cost is an estimate from the rates in `agent.js` (`MODEL_RATES`). A run that
  errored or timed out shows the cost of the steps it did take, marked partial.
- Look at `missed` per task before concluding anything: a fact that every design
  misses is more often a bad fact than a bad agent.

## Limits

- **Substring/regex matching is crude.** It credits a fact stated for the wrong
  reason or in passing, and misses one phrased differently ("Mountain View
  search company" for Google). Forbidden patterns are kept narrow because a
  negation ("not operated by Cloudflare") can trip them.
- **The facts were written from general knowledge** and have not all been
  verified against live data. Spot-check them, and delete any you can't confirm.
- **Free upstreams rate-limit.** Overpass, Nominatim, crt.sh and the search
  scrape throttle per IP, so a tool failure can be the network's fault rather than
  the design's. Keep `--concurrency 1` (the default) for comparisons, compare
  `tool errors` between runs, and set the optional keys in KEYS.md the same way
  for both designs.
- `request_manual_lookup` is always skipped (nobody is there to paste results),
  and drawn visuals are acknowledged but not checked. Tasks are text only — no
  attached images — so photo geolocation is not covered.
