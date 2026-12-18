/**
 * Autonomous investigation agent.
 *
 * You give it a task (text, optionally with an image) and it runs its own
 * loop: decides which lookups to run, executes them, reads the results,
 * decides what to do next, and writes up what it found.
 *
 * Both local Codex and the optional Claude API feed the same tool loop.
 *
 * Tool surface: the live-lookup functions (real HTTP calls to APIs reachable
 * from a browser) plus a search over the local tool directory, so the agent can
 * hand back specific manual tools for the many sources that have no API.
 */
function depthLimit(value) {
  return Number.isInteger(value) && value >= 2 && value <= AGENT_MAX_STEPS ? value : 16;
}

// Only compact the copy sent to Codex. Preserve original sources, IDs and failed checks.
function conciseHistory(messages) {
  const seen = new Map();
  return messages.map(m => !Array.isArray(m.content) ? m : { ...m, content: m.content.map(b => {
    if (b.type !== "tool_result" || b.is_error || typeof b.content !== "string" || b.content.length < 250) return b;
    const id = seen.get(b.content);
    if (id) return { ...b, content: "Exact duplicate of tool result " + id + ". Count once." };
    seen.set(b.content, b.tool_use_id);
    return b;
  }) });
}

// Keep originals in memory for precise crops. Reuse previews across model calls.
const wireImages = new WeakMap();
async function chatPayload(messages) {
  const compact = conciseHistory(messages);
  const images = new Map();
  const pending = [];
  let total = 0;
  function register(block) {
    const source=block.source;
    if (!source || source.type!=="base64" || typeof source.data!=="string") return;
    const number=images.get(source.data);
    if(number) {
      block.type="text";
      block.text="Same pixels as attached image "+number+" in this request.";
      delete block.source;
      return;
    }
    images.set(source.data,images.size+1);
    pending.push(block);
    total+=source.data.length;
  }
  const payload = compact.map(m=>!Array.isArray(m.content)?m:{...m,content:m.content.map(b=>{
    if(b.type==="image"){
      const copy={...b};register(copy);return copy;
    }
    if(b.type!=="tool_result"||!Array.isArray(b.content))return b;
    return {...b,content:b.content.map(child=>{
      if(child.type!=="image")return child;
      const copy={...child};register(copy);return copy;
    })};
  })});
  if (total > 20*1024*1024 && typeof Image!=="undefined") {
    for(const block of pending){
      const source=block.source;
      if(source.data.length<1024*1024)continue;
      if(!wireImages.has(source)){
        const img=new Image();
        img.src="data:"+source.media_type+";base64,"+source.data;
        await img.decode();
        const canvas=document.createElement("canvas");
        const scale=Math.min(1,1600/Math.max(img.naturalWidth,img.naturalHeight));
        canvas.width=Math.max(1,Math.round(img.naturalWidth*scale));
        canvas.height=Math.max(1,Math.round(img.naturalHeight*scale));
        const g=canvas.getContext("2d");
        g.fillStyle="white";g.fillRect(0,0,canvas.width,canvas.height);
        g.drawImage(img,0,0,canvas.width,canvas.height);
        const data=canvas.toDataURL("image/jpeg",.85).split(",")[1];
        wireImages.set(source,data.length<source.data.length?{...source,media_type:"image/jpeg",data}:source);
      }
      block.source=wireImages.get(source);
    }
  }
  return payload;
}

async function callChatGPT(messages, instructions, tools, remaining) {
  const final = remaining === 1;
  const policy = final
    ? "Final report now. Return text and empty calls. Use only available evidence, cite sources, flag unresolved checks. Do not request tools or promise further work."
    : "Return the answer as soon as supported. Batch all independent relevant checks in one call. Reuse prior results. Test competing explanations. Spend a further round only if it could change the assessment. Keep progress updates concise.";
  const budget = "Remaining model calls including this one: " + remaining + ". The last call is reserved for the report. " + policy;
  const res = await fetch("/api/chatgpt", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ instructions: instructions + "\n\n" + budget,
      tools: final ? [] : tools, messages: await chatPayload(messages) })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Start Aware locally with npm run local.");
  if (typeof data.text !== "string" || !Array.isArray(data.calls) || (!data.text.trim() && !data.calls.length))
    throw new Error("Codex returned an incomplete step.");
  return parseStep(data, final ? [] : tools);
}

function parseStep(data, tools) {
  const content = data.text ? [{ type: "text", text: data.text }] : [];
  if (!tools.length && data.calls.length) throw new Error("The call limit was reached without a final report. Your evidence is retained.");
  const batch = new Set();
  for (const call of data.calls) {
    if (!tools.some(tool => tool.name === call.name)) throw new Error("Unknown Aware tool requested.");
    const input = JSON.parse(call.arguments);
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid tool arguments.");
    const signature = JSON.stringify([call.name, input], (_, v) =>
      v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a],[b]) => a.localeCompare(b))) : v);
    if (batch.has(signature)) continue;
    batch.add(signature);
    content.push({ type: "tool_use", name: call.name, input, id: crypto.randomUUID() });
  }
  return { content, stop_reason: data.calls.length ? "tool_use" : "end_turn" };
}

/*
 * A geolocation that verifies its own candidates costs steps: find anchors, pull
 * photos of each, compare, discard, try the next. Twelve was not enough to get
 * past the first candidate — a run could spend the whole budget on upstream
 * retries and never reach a conclusion.
 */
const AGENT_MAX_STEPS = 26;
const AGENT_MAX_HISTORY = 40;

/**
 * Caps conversation growth without corrupting it. A tool_use block must always keep
 * the tool_result that answers it, so this only ever cuts at a plain user turn —
 * never between a tool call and its result, and never leaving a leading tool_result.
 */
function trimAgentHistory(messages) {
  while (messages.length > AGENT_MAX_HISTORY) {
    const cut = messages.findIndex(
      (m, i) =>
        i > 0 &&
        m.role === "user" &&
        (typeof m.content === "string" ||
          !m.content.some(b => b.type === "tool_result"))
    );
    if (cut <= 0) break; // nothing safe to drop
    messages.splice(0, cut);
  }
}

/*
 * Photo tools return real images, and every one of them is re-sent with every
 * later turn. Four place_photos calls at 800px is several megabytes of base64 on
 * the wire per step, which surfaces in the browser as a request that simply
 * fails — "Failed to fetch", with no status to explain it.
 *
 * The model has already looked at the old ones and written down what it saw, so
 * past a recent window they are replaced by a note that they were there. Images
 * the user attached are never touched: those are the subject of the
 * investigation, not working material.
 */
const AGENT_IMAGE_WINDOW = 6;

/*
 * Note the interaction with prompt caching: rewriting a block mid-conversation
 * invalidates the cache from that point, so a prune costs one cold miss. That is
 * the right trade — the images it removes are far larger than the re-read — but
 * it is only true because a prune fires when an image falls out of the window and
 * then leaves the array alone. Pruning on a schedule, or rewriting blocks every
 * turn, would pay that miss repeatedly and cost more than it saves.
 */
function pruneAgentImages(messages) {
  const keepFrom = Math.max(1, messages.length - AGENT_IMAGE_WINDOW);
  let dropped = 0;

  for (let i = 0; i < keepFrom; i++) {
    const m = messages[i];
    if (!Array.isArray(m.content)) continue;
    for (const block of m.content) {
      // Only tool results — an image block sitting directly in a user turn is
      // one the user attached.
      if (block.type !== "tool_result" || !Array.isArray(block.content)) continue;
      const imgs = block.content.filter(b => b.type === "image").length;
      if (!imgs) continue;
      dropped += imgs;
      block.content = [
        ...block.content.filter(b => b.type !== "image"),
        { type: "text", text:
          `[${imgs} photo${imgs === 1 ? "" : "s"} shown here earlier, dropped from the transcript to keep the ` +
          `request small. What you noted about them still stands; call the tool again to look afresh.]` }
      ];
    }
  }
  return dropped;
}

/*
 * Both visuals, every investigation.
 *
 * Asking for them in the prompt was not enough — a run would reason its way to a
 * location and then write it up in prose, which is the part a reader cannot
 * check. So the loop watches for them and refuses to let a turn end without
 * them, once each.
 *
 * The requirement is conditional on there being something to draw, because
 * demanding a diagram the evidence does not support would only invite invented
 * coordinates: annotate_image needs an attached photo, and plot_triangulation
 * needs at least one real coordinate to have come back from a lookup.
 */
const COORD_IN_TEXT = /-?\d{1,2}\.\d{4,}\s*,\s*-?\d{1,3}\.\d{4,}/;

/*
 * `required: false` is for runs with no screen to draw on — an investigation
 * started from Discord and run on the server. There, a diagram cannot reach
 * anyone, so demanding one would only spend a step on a tool call whose output
 * is thrown away (or, worse, nudge the model into inventing an annotation).
 */
function makeVisualWatch(imageCount, { required = true } = {}) {
  return {
    imageCount,
    required,
    sawCoords: false,
    // Keyed by what the UI actually rendered, not by which tool was called: an
    // annotate_image that came back "there's no image to annotate" drew nothing
    // and must not count.
    drawn: { annotations: false, triangulation: false },
    asked: { annotations: false, triangulation: false },

    /** Called when the UI confirms a visual reached the trace. */
    markDrawn(type) {
      if (type in this.drawn) this.drawn[type] = true;
    },

    /** Called for every tool result, to notice when real coordinates exist. */
    note(text) {
      if (typeof text === "string" && COORD_IN_TEXT.test(text)) this.sawCoords = true;
    },

    /**
     * What still has to be drawn before the write-up. Returns null when there is
     * nothing outstanding, or nothing the evidence would support.
     */
    outstanding() {
      if (!this.required) return null;
      const want = [];
      if (this.imageCount && !this.drawn.annotations && !this.asked.annotations) {
        this.asked.annotations = true;
        want.push(
          "annotate_image — box the specific details your reading rests on, on the photo itself, " +
          "so the user can check what you read rather than take it on trust. Even a partial read " +
          "or a detail that ruled something OUT is worth boxing." +
          (this.imageCount > 1
            ? ` There are ${this.imageCount} images attached: call it once per image that carries evidence, ` +
              `passing image: 1 … ${this.imageCount}.`
            : "")
        );
      }
      if (this.sawCoords && !this.drawn.triangulation && !this.asked.triangulation) {
        this.asked.triangulation = true;
        want.push(
          "plot_triangulation — draw the plan view over the site's aerial imagery, with every anchor " +
          "you located AND the camera object (lat, lon, bearing, uncertainty_m). If your fix is loose, " +
          "say so with a large uncertainty_m; a rough station honestly labelled is far more useful than " +
          "no diagram."
        );
      }
      return want.length ? want : null;
    }
  };
}

/* ---------- which model handles which step ---------- */

/*
 * Most of what this loop does is mechanical: read a tool result, decide the next
 * lookup. The judgement that needs the strongest model is concentrated in three
 * places — the opening plan, any turn that has to actually look at a photograph,
 * and the write-up.
 *
 * So mechanical turns go to a cheap worker and the rest stay on the model the
 * user chose. The write-up is the awkward one, because a turn only reveals
 * itself as the last one by not calling a tool. So the worker is given one
 * extra tool, ready_to_report, and told to call it instead of writing the
 * report: that turn is a few output tokens rather than a full draft, and the
 * turn is then re-run on the reasoning model. A worker that ignores the
 * instruction and writes a report anyway still has it discarded and re-run the
 * same way, so the report is never written by the small model.
 *
 * The extra tool and the note about it are sent to the worker only. Each model
 * keeps its own prompt cache, so this costs neither of them a cache miss, and
 * the reasoning model never sees a tool that would tempt it into a round trip
 * before a report it could simply write.
 */
const DEFAULT_WORKER_MODEL = "claude-haiku-4-5";

const READY_TOOL = "ready_to_report";

const WORKER_READY_TOOL = {
  name: READY_TOOL,
  description: "Call this, alone, when the evidence-gathering is complete and the next thing to do is write the report — instead of writing it. The report is written by another model from everything already in this conversation.",
  input_schema: { type: "object", properties: {} }
};

const WORKER_NOTE = `

You are handling the mechanical steps of this investigation: reading tool results
and choosing the next lookups. You do not write the report. When there is nothing
left worth looking up and you would otherwise write the Findings and Assessment,
call ${READY_TOOL} on its own instead, with no other text.`;

/**
 * The worker's answer to a turn: "report" when it wants the write-up (it called
 * ready_to_report alone, or ended without calling a tool at all), otherwise the
 * response with any ready_to_report call dropped — it asked for more lookups in
 * the same breath, so those run and it gets another turn. Dropped rather than
 * answered, because the reasoning model has no such tool and must never meet
 * one in the history.
 */
function readWorkerTurn(data) {
  if (data.stop_reason !== "tool_use") return "report";
  const content = data.content || [];
  const calls = content.filter(b => b.type === "tool_use");
  if (!calls.some(c => c.name === READY_TOOL)) return data;
  if (calls.every(c => c.name === READY_TOOL)) return "report";
  return { ...data, content: content.filter(b => !(b.type === "tool_use" && b.name === READY_TOOL)) };
}

/** True when this turn's input ends with images the model has not seen before. */
function turnHasNewImages(messages) {
  const last = messages[messages.length - 1];
  if (!last || !Array.isArray(last.content)) return false;
  return last.content.some(b =>
    b.type === "image" ||
    (b.type === "tool_result" && Array.isArray(b.content) && b.content.some(c => c.type === "image")));
}

function pickModel({ step, messages, reasoningModel, workerModel }) {
  if (!workerModel || workerModel === reasoningModel) return reasoningModel;
  if (step === 0) return reasoningModel;                 // the plan
  if (turnHasNewImages(messages)) return reasoningModel; // looking at pixels
  return workerModel;
}

/* ---------- what the run costs ---------- */

/*
 * Every response carries a usage object and it was being thrown away, so an
 * investigation could run 26 tool steps with images re-sent each turn and leave
 * no trace of what it cost.
 *
 * Rates are Anthropic's first-party per-million-token API prices. Cache writes
 * bill at roughly 1.25x the input rate and cache reads at roughly 0.1x, so the
 * multipliers live here rather than a second table of hand-copied numbers.
 * Everything this produces is an ESTIMATE — rates change, and a deployment
 * routed through Bedrock or Vertex is priced by that partner instead.
 */
const MODEL_RATES = {
  "claude-opus-5":   { in: 5.00, out: 25.00 },
  "claude-sonnet-5": { in: 2.00, out: 10.00 },
  "claude-haiku-4-5": { in: 1.00, out: 5.00 }
};
const CACHE_WRITE_MULTIPLIER = 1.25;
const CACHE_READ_MULTIPLIER = 0.1;

/** Dollars for one response, or null when the model's rate isn't known. */
function estimateCost(model, usage) {
  const rate = MODEL_RATES[model];
  if (!rate || !usage) return null;
  const input = usage.input_tokens || 0;
  const output = usage.output_tokens || 0;
  const write = usage.cache_creation_input_tokens || 0;
  const read = usage.cache_read_input_tokens || 0;
  return (
    input * rate.in +
    write * rate.in * CACHE_WRITE_MULTIPLIER +
    read * rate.in * CACHE_READ_MULTIPLIER +
    output * rate.out
  ) / 1e6;
}

const fmtUSD = d =>
  d == null ? "cost unknown" :
  d < 0.01 ? `$${d.toFixed(4)}` :
  `$${d.toFixed(2)}`;

function meterStep(meter, onEvent, model, usage) {
  const stepCost = meter.record(model, usage);
  onEvent({ type: "usage", model, usage, stepCost, running: meter.totals.cost });
}

function makeMeter() {
  return {
    steps: 0,
    toolCalls: 0,           // total calls made, however they were grouped
    toolSteps: 0,           // steps that carried at least one call
    byModel: {},            // model -> { steps, in, out, cacheWrite, cacheRead, cost }
    unpriced: new Set(),    // models with no rate on file

    /*
     * Calls per step is the number that says whether batching is working, and it
     * is not visible anywhere else: the trace lists every call but not how they
     * were grouped, and cost alone can't distinguish six calls in one step from
     * six steps of one. Output tokens are paid fresh per step and never cache, so
     * this ratio is now the main thing separating a cheap run from an expensive one.
     */
    recordCalls(n) {
      if (n > 0) { this.toolCalls += n; this.toolSteps++; }
    },

    record(model, usage) {
      if (!usage) return null;
      this.steps++;
      const m = this.byModel[model] || (this.byModel[model] =
        { steps: 0, in: 0, out: 0, cacheWrite: 0, cacheRead: 0, cost: 0 });
      m.steps++;
      m.in += usage.input_tokens || 0;
      m.out += usage.output_tokens || 0;
      m.cacheWrite += usage.cache_creation_input_tokens || 0;
      m.cacheRead += usage.cache_read_input_tokens || 0;

      const cost = estimateCost(model, usage);
      if (cost == null) this.unpriced.add(model);
      else m.cost += cost;
      return cost;
    },

    get totals() {
      const t = { steps: this.steps, in: 0, out: 0, cacheWrite: 0, cacheRead: 0, cost: 0 };
      for (const m of Object.values(this.byModel)) {
        t.in += m.in; t.out += m.out; t.cacheWrite += m.cacheWrite;
        t.cacheRead += m.cacheRead; t.cost += m.cost;
      }
      return t;
    },

    /** A line per model when more than one ran, so routing can be checked. */
    summary() {
      const t = this.totals;
      const perModel = Object.entries(this.byModel).map(([model, m]) => ({
        model, steps: m.steps, in: m.in, out: m.out,
        cacheRead: m.cacheRead, cost: m.cost
      }));
      return {
        steps: t.steps,
        input: t.in, output: t.out,
        cacheWrite: t.cacheWrite, cacheRead: t.cacheRead,
        cost: t.cost,
        toolCalls: this.toolCalls,
        toolSteps: this.toolSteps,
        priced: this.unpriced.size === 0,
        unpriced: [...this.unpriced],
        perModel
      };
    }
  };
}

/* ---------- talking to the API ---------- */

/*
 * A dropped connection used to end an investigation outright: one fetch, no
 * retry, and "Failed to fetch" — the browser's generic network TypeError, which
 * says nothing about what went wrong — as the entire report. Several minutes of
 * tool calls went with it.
 *
 * Retried here: network failures, 429, and the 5xx family including 529
 * (overloaded). A bad key or a malformed request is a real answer and comes
 * straight back, because retrying those only wastes time.
 */
const CLAUDE_RETRY_STATUS = new Set([408, 409, 429, 500, 502, 503, 504, 529]);
const CLAUDE_MAX_ATTEMPTS = 6;

const wait = ms => new Promise(r => setTimeout(r, ms));

/*
 * Stopping a run. The user's Stop button aborts a signal; everything that can
 * take a while — the Claude request, a retry backoff, a batch of lookups, a
 * manual handoff waiting on the user — is raced against it, so a stop lands
 * within moments rather than after the current step finishes on its own.
 *
 * A lookup already in flight on the server is not cancelled, only abandoned: its
 * answer arrives into nothing. That costs no money, since lookups are free, and
 * keeps cancellation out of every executor.
 */
function stoppedError() {
  const err = new Error("Stopped by you.");
  err.name = "AbortError";
  return err;
}

function untilStopped(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(stoppedError());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(stoppedError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      v => { signal.removeEventListener("abort", onAbort); resolve(v); },
      e => { signal.removeEventListener("abort", onAbort); reject(e); }
    );
  });
}

/**
 * A stop can land between a tool call and its result. The API rejects a
 * tool_use with no matching tool_result, so the open calls are closed with a
 * plain note — which is also what lets "continue" resume from the same history.
 */
function closeOpenToolCalls(messages) {
  const last = messages[messages.length - 1];
  if (!last || last.role !== "assistant" || !Array.isArray(last.content)) return;
  const open = last.content.filter(b => b.type === "tool_use");
  if (!open.length) return;
  messages.push({ role: "user", content: open.map(b => ({
    type: "tool_result",
    tool_use_id: b.id,
    content: "Not run: the user stopped the investigation here.",
    is_error: true
  })) });
}

/*
 * Four attempts inside six seconds is not a retry policy for a phone. A handover
 * between wifi and cellular, a lift, a tunnel — these take tens of seconds, and
 * every attempt spent inside that window is wasted: the run gave up while the
 * device was still offline, having asked six times in six seconds.
 *
 * So when the browser says it is offline, wait for it to say otherwise instead
 * of burning an attempt. navigator.onLine is only a hint — it reports the link,
 * not whether anything is reachable — which is why this only ever *adds* patience
 * and never concludes anything on its own.
 */
const OFFLINE_WAIT_MS = 45000;

function waitForOnline(onEvent, signal) {
  if (navigator.onLine !== false) return Promise.resolve(false);
  onEvent({ type: "retry", text: "The device is offline — holding the investigation until the connection is back." });

  return new Promise(resolve => {
    let settled = false;
    const done = wasOffline => {
      if (settled) return;
      settled = true;
      window.removeEventListener("online", onOnline);
      clearTimeout(timer);
      resolve(wasOffline);
    };
    const onOnline = () => done(true);
    const timer = setTimeout(() => done(true), OFFLINE_WAIT_MS);
    window.addEventListener("online", onOnline);
    // A stop ends the wait like coming back online would; the caller then
    // sees the abort on its next await.
    if (signal) signal.addEventListener("abort", () => done(false), { once: true });
  });
}

/** Turns an HTTP failure into something a person can act on. */
function claudeErrorText(status, detail) {
  const body = (() => {
    try { return JSON.parse(detail)?.error?.message || ""; } catch { return ""; }
  })() || detail.slice(0, 300);

  if (status === 401) return `Claude API rejected the key (401). Check the key in AI settings — it should start with "sk-ant-".`;
  if (status === 403) return `Claude API 403: ${body || "the key is not permitted to use this model."}`;
  if (status === 413) return `The request was too large (413). The conversation has grown past what the API accepts — start a new investigation to clear it.`;
  if (status === 400) return `Claude API rejected the request (400): ${body}`;
  return `Claude API ${status}: ${body}`;
}

async function callClaude(apiKey, body, onEvent, signal = null) {
  let last = null;
  let made = 0;   // requests actually sent, which is what the user is told about

  for (let attempt = 1; attempt <= CLAUDE_MAX_ATTEMPTS; attempt++) {
    if (attempt > 1) {
      // Being offline does not count against the budget — waiting it out is the
      // point — but it must not rewind the count shown either.
      if (await waitForOnline(onEvent, signal)) attempt--;

      const delay = Math.min(15000, 800 * 2 ** (attempt - 2)) + Math.random() * 400;
      onEvent({ type: "retry", text:
        `${last} — retrying in ${(delay / 1000).toFixed(1)}s (attempt ${made + 1} of ${CLAUDE_MAX_ATTEMPTS})` });
      await untilStopped(wait(delay), signal);
    }
    if (signal?.aborted) throw stoppedError();
    made++;

    let res;
    try {
      res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
          "anthropic-dangerous-direct-browser-access": "true"
        },
        body: JSON.stringify(body),
        signal: signal || undefined
      });
    } catch (err) {
      if (signal?.aborted) throw stoppedError();
      // fetch only rejects on network-level failure, so there is no status to
      // read. Record what the browser thinks of the link — "Failed to fetch"
      // while offline and "Failed to fetch" while online are different problems
      // and were previously indistinguishable in the report.
      last = `Network error reaching the Claude API (${err.message || "connection failed"}` +
        `${navigator.onLine === false ? ", device reports offline" : ""})`;
      continue;
    }

    if (res.ok) return res.json();

    const detail = await res.text().catch(() => "");
    if (!CLAUDE_RETRY_STATUS.has(res.status)) {
      throw new Error(claudeErrorText(res.status, detail));
    }
    // Honour an explicit Retry-After over the backoff schedule.
    const after = Number(res.headers.get("retry-after"));
    if (after > 0 && after <= 30) await untilStopped(wait(after * 1000), signal);
    last = claudeErrorText(res.status, detail);
  }

  throw new Error(
    `${last} — gave up after ${made} attempts over about a minute. ` +
    `Everything found so far is kept: say "continue" and the investigation resumes from where it stopped, ` +
    `it does not start again.`
  );
}

/* ---------- tool definitions handed to the model ---------- */

// Grouped tool modules live in assets/js/tools/ and register themselves through
// a {GROUP}_TOOLS / {GROUP}_EXECUTORS pair. Geolocation is the first such group.
const TOOL_GROUPS = [
  { tools: typeof REVIEW_TOOLS !== "undefined" ? REVIEW_TOOLS : [],
    executors: typeof REVIEW_EXECUTORS !== "undefined" ? REVIEW_EXECUTORS : {} },
  { tools: typeof TABLE_TOOLS !== "undefined" ? TABLE_TOOLS : [],
    executors: typeof TABLE_EXECUTORS !== "undefined" ? TABLE_EXECUTORS : {} },
  { tools: typeof SCENE_TOOLS !== "undefined" ? SCENE_TOOLS : [],
    executors: typeof SCENE_EXECUTORS !== "undefined" ? SCENE_EXECUTORS : {} },
  { tools: typeof GEO_TOOLS !== "undefined" ? GEO_TOOLS : [],
    executors: typeof GEO_EXECUTORS !== "undefined" ? GEO_EXECUTORS : {} },
  { tools: typeof IMAGE_TOOLS !== "undefined" ? IMAGE_TOOLS : [],
    executors: typeof IMAGE_EXECUTORS !== "undefined" ? IMAGE_EXECUTORS : {} },
  { tools: typeof METADATA_TOOLS !== "undefined" ? METADATA_TOOLS : [],
    executors: typeof METADATA_EXECUTORS !== "undefined" ? METADATA_EXECUTORS : {} },
  { tools: typeof VISUAL_TOOLS !== "undefined" ? VISUAL_TOOLS : [],
    executors: typeof VISUAL_EXECUTORS !== "undefined" ? VISUAL_EXECUTORS : {} },
  { tools: typeof PHOTO_TOOLS !== "undefined" ? PHOTO_TOOLS : [],
    executors: typeof PHOTO_EXECUTORS !== "undefined" ? PHOTO_EXECUTORS : {} },
  { tools: typeof RECORD_TOOLS !== "undefined" ? RECORD_TOOLS : [],
    executors: typeof RECORD_EXECUTORS !== "undefined" ? RECORD_EXECUTORS : {} }
];

const GROUPED_EXECUTORS = Object.assign({}, ...TOOL_GROUPS.map(g => g.executors));

const AGENT_TOOLS = [
  ...TOOL_GROUPS.flatMap(g => g.tools),
  {
    name: "dns_lookup",
    description: "Look up live DNS records (A, AAAA, MX, TXT) for a domain. Use to confirm a domain resolves, find its mail provider, or read SPF/verification TXT records.",
    input_schema: {
      type: "object",
      properties: { domain: { type: "string", description: "Bare domain, e.g. example.com" } },
      required: ["domain"]
    }
  },
  {
    name: "cert_subdomains",
    description: "Search Certificate Transparency logs (crt.sh) for subdomains of a domain. Good for mapping an organisation's public attack surface.",
    input_schema: {
      type: "object",
      properties: { domain: { type: "string" } },
      required: ["domain"]
    }
  },
  {
    name: "ip_info",
    description: "Geolocation, ASN, hosting org and reverse hostname for an IPv4 address (ipinfo.io).",
    input_schema: {
      type: "object",
      properties: { ip: { type: "string" } },
      required: ["ip"]
    }
  },
  {
    name: "urlscan_history",
    description: "Look up prior urlscan.io scans of a domain — shows whether a site has been submitted before and what it served.",
    input_schema: {
      type: "object",
      properties: { domain: { type: "string" } },
      required: ["domain"]
    }
  },
  {
    name: "btc_address",
    description: "Balance and transaction history for a Bitcoin address (blockchain.info).",
    input_schema: {
      type: "object",
      properties: { address: { type: "string" } },
      required: ["address"]
    }
  },
  {
    name: "shodan_host",
    description: "Open ports, running services and known CVEs for an IP (Shodan). Requires the user's Shodan key; returns an error if absent.",
    input_schema: {
      type: "object",
      properties: { ip: { type: "string" } },
      required: ["ip"]
    }
  },
  {
    name: "virustotal_report",
    description: "Reputation and AV detection counts for a domain or IP (VirusTotal). Requires the user's VirusTotal key.",
    input_schema: {
      type: "object",
      properties: {
        target: { type: "string" },
        kind: { type: "string", enum: ["domain", "ip"] }
      },
      required: ["target", "kind"]
    }
  },
  {
    name: "abuseipdb_check",
    description: "Abuse reports and confidence score for an IP (AbuseIPDB). Requires the user's AbuseIPDB key.",
    input_schema: {
      type: "object",
      properties: { ip: { type: "string" } },
      required: ["ip"]
    }
  },
  {
    name: "eth_balance",
    description: "Ether balance for an Ethereum address (Etherscan). Requires the user's Etherscan key.",
    input_schema: {
      type: "object",
      properties: { address: { type: "string" } },
      required: ["address"]
    }
  },
  {
    name: "email_breaches",
    description: "Known data breaches containing an email address (Have I Been Pwned). Requires the user's HIBP key. Note HIBP usually blocks direct browser calls, so this often fails even with a valid key.",
    input_schema: {
      type: "object",
      properties: { email: { type: "string" } },
      required: ["email"]
    }
  },
  {
    name: "phone_lookup",
    description: "Analyse a phone number. Always returns offline numbering-plan facts (validity, country, line type, and for US/Canada numbers the geographic area the code was assigned to). If the user has configured a Veriphone, AbstractAPI or IPQualityScore key, also returns live carrier, location and fraud/spam-risk data. Use this whenever a phone number appears in the task.",
    input_schema: {
      type: "object",
      properties: {
        number: { type: "string", description: "The number, ideally in E.164 (+19144262906). A bare 10-digit number is assumed to be US/NANP." }
      },
      required: ["number"]
    }
  },
  {
    name: "domain_registration",
    description: "Registration data for a domain via RDAP (the machine-readable successor to WHOIS): registrar, creation/expiry dates, status flags and contacts where published. Use to establish how old a domain is and who registered it — a domain registered days ago is a strong phishing/scam signal.",
    input_schema: {
      type: "object",
      properties: { domain: { type: "string" } },
      required: ["domain"]
    }
  },
  {
    name: "wayback_history",
      description: "Sample Wayback Machine capture dates and links for a public URL. Index coverage is incomplete. Capture dates do not prove publication dates.",
    input_schema: {
      type: "object",
      properties: { url: { type: "string", description: "Domain or full URL" } },
      required: ["url"]
    }
  },
  {
    name: "github_lookup",
    description: "GitHub account intelligence: profile (name, bio, company, location, email if public, join date) and recent repositories, or a user search by name/handle. A very productive pivot for a username or developer.",
    input_schema: {
      type: "object",
      properties: {
        username: { type: "string", description: "Exact account to profile" },
        search: { type: "string", description: "Search users instead, by name or partial handle" }
      }
    }
  },
  {
    name: "reddit_lookup",
    description: "Reddit account age and karma for a username, or a site-wide search for a term. Useful for username pivots and for finding mentions of a phone number, domain or scam.",
    input_schema: {
      type: "object",
      properties: {
        username: { type: "string" },
        search: { type: "string" }
      }
    }
  },
  {
    name: "web_mentions",
    description: "Searches Hacker News (via Algolia) and Wikipedia only — NOT the web at large. Good for tech discussion and encyclopedic reference; useless for local businesses, street names or anything regional. For those use web_search instead, and do not read an empty result here as 'nothing exists'.",
    input_schema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"]
    }
  },
  {
    name: "vin_decode",
    description: "Decodes a 17-character VIN via the free official NHTSA database: make, model, year, plant, body type, engine. Works for vehicles sold in the US.",
    input_schema: {
      type: "object",
      properties: { vin: { type: "string" } },
      required: ["vin"]
    }
  },
  {
    name: "username_enumeration",
    description:
      "Checks whether a username exists across hundreds of sites (the WhatsMyName dataset — the same technique as Sherlock/Maigret), running server-side. " +
      "This is usually the highest-yield pivot from a handle: each hit is another profile to read. " +
      "Optionally narrow by category (social, coding, gaming, finance, dating, blog, tech, video, music, art, shopping, news, business, political, hobby, images, health, archived, misc).",
    input_schema: {
      type: "object",
      properties: {
        username: { type: "string" },
        categories: { type: "array", items: { type: "string" }, description: "Optional category filter." },
        limit: { type: "integer", description: "How many sites to check (default 90, max 250)." }
      },
      required: ["username"]
    }
  },
  {
    name: "network_ownership",
    description:
      "Who an IP address actually belongs to: the registered netblock owner (RDAP), plus ASN, prefix and the hosting/transit provider (BGPView). " +
      "Goes beyond ip_info's geolocation — use it to establish whether a host sits on a corporate network, a hosting provider or a residential ISP.",
    input_schema: {
      type: "object",
      properties: {
        ip: { type: "string" },
        asn: { type: "string", description: "Look up an AS number directly instead, e.g. AS15169." }
      }
    }
  },
  {
    name: "malware_url_check",
    description: "Checks a hostname against abuse.ch URLhaus for known malware-distribution or phishing URLs. Free, no key. Use on any domain that looks suspicious.",
    input_schema: {
      type: "object",
      properties: { host: { type: "string", description: "Hostname, no scheme." } },
      required: ["host"]
    }
  },
  {
    name: "bluesky_lookup",
    description: "Public Bluesky profile for a handle (display name, bio, follower/post counts, join-adjacent data). Free, no auth.",
    input_schema: {
      type: "object",
      properties: { handle: { type: "string", description: "e.g. alice.bsky.social" } },
      required: ["handle"]
    }
  },
  {
    name: "request_manual_lookup",
    description:
      "Hand a lookup to the user for a tool you cannot call yourself — which is most of the 3,400-tool directory (sites with no API, or that need a login, or block automated access). " +
      "Build the exact prefilled URL so they only have to click it, tell them precisely what to copy back, and the conversation pauses until they paste it. " +
      "Their pasted text comes back to you as this tool's result, so continue the analysis from it. " +
      "Use this instead of ending your turn with a list of links — a link the user has to figure out how to use is not a completed step. " +
      "Prefer your own callable tools first; this is for what they cannot cover.",
    input_schema: {
      type: "object",
      properties: {
        tool_name: { type: "string", description: "Name of the tool, ideally exactly as it appears in the directory." },
        url: { type: "string", description: "Exact URL, with the query prefilled wherever the site supports it (e.g. https://www.bing.com/search?q=%22914-426-2906%22)." },
        what_to_copy: { type: "string", description: "Precisely what to copy back — which field, section or table. Be specific." },
        why: { type: "string", description: "One line on what this establishes for the investigation." }
      },
      required: ["tool_name", "url", "what_to_copy"]
    }
  },
  {
    name: "search_tool_directory",
    description: "Search this site's directory of 3,400+ OSINT tools by keyword. Use this for anything you cannot query directly — reverse image search, people search, geolocation references, plate/VIN databases, social media — and cite the specific tools back to the user so they can run them by hand.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keywords, e.g. 'reverse image search' or 'satellite imagery'" },
        limit: { type: "integer", description: "Max results (default 8)" }
      },
      required: ["query"]
    }
  }
];

/* ---------- executing a tool call ---------- */

async function executeAgentTool(name, input, liveKeys, ctx = {}) {
  // Tools contributed by a group module (assets/js/tools/*) handle themselves.
  if (GROUPED_EXECUTORS[name]) return GROUPED_EXECUTORS[name](input, ctx);

  const needKey = k => {
    if (!liveKeys[k]) throw new Error(`No ${k} API key configured — the user can add one in AI settings.`);
    return liveKeys[k];
  };

  switch (name) {
    case "dns_lookup":       return (await lookupDNS(input.domain)).summary;
    case "cert_subdomains":  return (await lookupCrtSh(input.domain)).summary;
    case "ip_info":          return (await lookupIP(input.ip)).summary;
    case "urlscan_history":  return (await lookupUrlscan(input.domain)).summary;
    case "btc_address":      return (await lookupBTC(input.address)).summary;
    case "shodan_host":      return (await lookupShodan(input.ip, needKey("shodan"))).summary;
    case "virustotal_report":return (await lookupVirusTotal(input.target, input.kind, needKey("virustotal"))).summary;
    case "abuseipdb_check":  return (await lookupAbuseIPDB(input.ip, needKey("abuseipdb"))).summary;
    case "eth_balance":      return (await lookupEtherscan(input.address, needKey("etherscan"))).summary;
    case "email_breaches":   return (await lookupHIBP(input.email, needKey("hibp"))).summary;
    case "phone_lookup": {
      // Offline analysis always runs; keyed enrichment is best-effort on top of it.
      const parts = [(await lookupPhoneOffline(input.number)).summary];
      const enrich = [
        ["veriphone", "Veriphone", k => lookupVeriphone(input.number, k)],
        ["abstractphone", "AbstractAPI", k => lookupAbstractPhone(input.number, k)],
        ["ipqs", "IPQualityScore", k => lookupIPQSPhone(input.number, k)]
      ];
      for (const [keyName, label, fn] of enrich) {
        if (!liveKeys[keyName]) continue;
        try {
          parts.push(`${label}: ${(await fn(liveKeys[keyName])).summary}`);
        } catch (err) {
          parts.push(`${label}: lookup failed (${err.message})`);
        }
      }
      if (!enrich.some(([k]) => liveKeys[k])) {
        parts.push("No phone-API key configured, so carrier/spam data was not retrieved — recommend manual tools for that.");
      }
      return parts.join("\n\n");
    }
    case "domain_registration": {
      const d = await Proxy.lookup("rdap_domain", { domain: input.domain });
      const ev = Object.fromEntries((d.events || []).map(e => [e.eventAction, (e.eventDate || "").slice(0, 10)]));
      const registrar = (d.entities || []).find(e => (e.roles || []).includes("registrar"));
      const regName = registrar?.vcardArray?.[1]?.find(f => f[0] === "fn")?.[3];
      return [
        `Domain: ${d.ldhName || input.domain}`,
        regName && `Registrar: ${regName}`,
        ev.registration && `Registered: ${ev.registration}`,
        ev.expiration && `Expires: ${ev.expiration}`,
        ev["last changed"] && `Last changed: ${ev["last changed"]}`,
        (d.status || []).length && `Status: ${d.status.join(", ")}`,
        (d.nameservers || []).length && `Nameservers: ${d.nameservers.map(n => n.ldhName).join(", ")}`
      ].filter(Boolean).join("\n");
    }
    case "wayback_history": {
      const rows = await Proxy.lookup("wayback_cdx", { url: input.url, limit: 25 });
      return archiveReport(rows, input.url);
    }
    case "github_lookup": {
      if (input.search) {
        const r = await Proxy.lookup("github_search_users", { q: input.search });
        if (!r.items?.length) return "No GitHub users matched.";
        return r.items.map(u => `${u.login} — https://github.com/${u.login}`).join("\n");
      }
      const u = await Proxy.lookup("github_user", { username: input.username });
      const repos = await Proxy.lookup("github_user_repos", { username: input.username }).catch(() => []);
      return [
        `Account: ${u.login}${u.name ? ` (${u.name})` : ""}`,
        u.bio && `Bio: ${u.bio}`,
        u.company && `Company: ${u.company}`,
        u.location && `Location: ${u.location}`,
        u.email && `Public email: ${u.email}`,
        u.blog && `Link: ${u.blog}`,
        // The avatar URL is printed so the correlator can spot the same picture on
        // two platforms; it is a few tokens and the model can cite it too.
        u.avatar_url && `Avatar: ${u.avatar_url}`,
        `Joined: ${(u.created_at || "").slice(0, 10)} · ${u.public_repos} repos · ${u.followers} followers`,
        Array.isArray(repos) && repos.length &&
          `Recent repos: ${repos.slice(0, 8).map(r => r.name).join(", ")}`
      ].filter(Boolean).join("\n");
    }
    case "reddit_lookup": {
      if (input.search) {
        const r = await Proxy.lookup("reddit_search", { q: input.search });
        const posts = r?.data?.children || [];
        if (!posts.length) return "No Reddit posts matched.";
        return posts.slice(0, 8).map(c =>
          `r/${c.data.subreddit}: ${c.data.title} — https://reddit.com${c.data.permalink}`).join("\n");
      }
      const r = await Proxy.lookup("reddit_user", { username: input.username });
      const d = r?.data;
      if (!d) return "No such Reddit account.";
      return [
        `u/${d.name}`,
        `Created: ${new Date(d.created_utc * 1000).toISOString().slice(0, 10)}`,
        `Karma: ${d.link_karma} post / ${d.comment_karma} comment`,
        d.is_employee && "Reddit employee account"
      ].filter(Boolean).join("\n");
    }
    case "web_mentions": {
      const [hn, wiki] = await Promise.all([
        Proxy.lookup("hackernews", { q: input.query }).catch(() => null),
        Proxy.lookup("wikipedia", { q: input.query }).catch(() => null)
      ]);
      const parts = [];
      const hits = hn?.hits?.filter(h => h.title) || [];
      if (hits.length) {
        parts.push("Hacker News:\n" + hits.slice(0, 5).map(h =>
          `- ${h.title} (${(h.created_at || "").slice(0, 10)}) https://news.ycombinator.com/item?id=${h.objectID}`).join("\n"));
      }
      const w = wiki?.query?.search || [];
      if (w.length) {
        parts.push("Wikipedia:\n" + w.slice(0, 5).map(a =>
          `- ${a.title} — https://en.wikipedia.org/wiki/${encodeURIComponent(a.title.replace(/ /g, "_"))}`).join("\n"));
      }
      return parts.length ? parts.join("\n\n") : "No mentions found on Hacker News or Wikipedia.";
    }
    case "vin_decode": {
      const r = await Proxy.lookup("nhtsa_vin", { vin: input.vin });
      const v = r?.Results?.[0];
      if (!v) return "No VIN data returned.";
      const f = [
        v.ErrorText && !/^0/.test(v.ErrorCode) && `Note: ${v.ErrorText}`,
        v.Make && `Make: ${v.Make}`,
        v.Model && `Model: ${v.Model}`,
        v.ModelYear && `Year: ${v.ModelYear}`,
        v.BodyClass && `Body: ${v.BodyClass}`,
        v.EngineCylinders && `Engine: ${v.EngineCylinders} cyl${v.DisplacementL ? ` ${v.DisplacementL}L` : ""}`,
        v.FuelTypePrimary && `Fuel: ${v.FuelTypePrimary}`,
        v.PlantCity && `Assembly plant: ${[v.PlantCity, v.PlantState, v.PlantCountry].filter(Boolean).join(", ")}`,
        v.Manufacturer && `Manufacturer: ${v.Manufacturer}`
      ].filter(Boolean);
      return f.length ? f.join("\n") : "VIN decoded but no fields populated — check the VIN is 17 characters.";
    }
    case "username_enumeration": {
      const res = await fetch(Proxy.base + "/api/username", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: input.username, categories: input.categories, limit: input.limit })
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || `Enumeration failed (${res.status})`);
      if (!d.found.length) {
        return `Checked ${d.checked} sites for "${d.username}" — no accounts found. Note this is not proof of absence: sites behind CAPTCHA/Cloudflare are skipped, and timeouts read as misses.`;
      }
      return `Found "${d.username}" on ${d.found.length} of ${d.checked} sites checked:\n` +
        d.found.map(f => `- ${f.name} (${f.category}): ${f.url}`).join("\n") +
        `\n\nEach is a profile worth reading. Sites behind CAPTCHA/Cloudflare were skipped, so this is a floor, not a ceiling.`;
    }
    case "network_ownership": {
      if (input.asn) {
        const a = await Proxy.lookup("bgpview_asn", { asn: input.asn });
        const d = a?.data;
        if (!d) return "No ASN data returned.";
        return [
          `AS${d.asn} — ${d.name || ""} ${d.description_short ? `(${d.description_short})` : ""}`,
          d.country_code && `Country: ${d.country_code}`,
          d.website && `Website: ${d.website}`,
          d.email_contacts?.length && `Contacts: ${d.email_contacts.join(", ")}`
        ].filter(Boolean).join("\n");
      }
      const [rdap, bgp] = await Promise.all([
        Proxy.lookup("rdap_ip", { ip: input.ip }).catch(() => null),
        Proxy.lookup("bgpview_ip", { ip: input.ip }).catch(() => null)
      ]);
      const out = [];
      if (rdap) {
        const org = (rdap.entities || []).map(e => e.vcardArray?.[1]?.find(f => f[0] === "fn")?.[3]).filter(Boolean);
        out.push([
          `Netblock: ${rdap.startAddress}–${rdap.endAddress}${rdap.name ? ` (${rdap.name})` : ""}`,
          org.length && `Registered to: ${org.join(", ")}`,
          rdap.country && `Country: ${rdap.country}`,
          (rdap.status || []).length && `Status: ${rdap.status.join(", ")}`
        ].filter(Boolean).join("\n"));
      }
      const b = bgp?.data;
      if (b) {
        const pfx = b.prefixes?.[0];
        out.push([
          pfx?.asn && `ASN: AS${pfx.asn.asn} — ${pfx.asn.name || ""} ${pfx.asn.description || ""}`.trim(),
          pfx?.prefix && `Announced prefix: ${pfx.prefix}`,
          b.ptr_record && `Reverse DNS: ${b.ptr_record}`,
          pfx?.country_code && `Prefix country: ${pfx.country_code}`
        ].filter(Boolean).join("\n"));
      }
      return out.filter(Boolean).join("\n\n") || "No ownership data returned.";
    }
    case "malware_url_check": {
      const d = await Proxy.lookup("urlhaus", { host: input.host });
      if (d.query_status === "no_results") return `${input.host}: no entries in URLhaus. Not evidence of safety — only that abuse.ch hasn't recorded it.`;
      if (d.query_status !== "ok") return `URLhaus returned: ${d.query_status}`;
      const urls = d.urls || [];
      return [
        `${input.host} IS listed in URLhaus.`,
        d.firstseen && `First seen: ${d.firstseen}`,
        `${d.url_count || urls.length} malicious URL(s) recorded.`,
        urls.slice(0, 5).map(u => `- ${u.url} [${u.url_status}] ${(u.tags || []).join(",")}`).join("\n")
      ].filter(Boolean).join("\n");
    }
    case "bluesky_lookup": {
      const d = await Proxy.lookup("bluesky_profile", { handle: input.handle });
      return [
        `@${d.handle}${d.displayName ? ` — ${d.displayName}` : ""}`,
        d.description && `Bio: ${d.description}`,
        `Followers: ${d.followersCount} · Following: ${d.followsCount} · Posts: ${d.postsCount}`,
        d.did && `DID: ${d.did}`,
        d.createdAt && `Created: ${String(d.createdAt).slice(0, 10)}`,
        d.avatar && `Avatar: ${d.avatar}`
      ].filter(Boolean).join("\n");
    }
    case "request_manual_lookup": {
      if (!ctx.onManualRequest) {
        return "No interactive channel available, so this lookup can't be handed to the user right now.";
      }
      // Resolves when the user pastes results or skips — this is what turns a
      // dead-end link into a step the investigation can actually continue from.
      const reply = await ctx.onManualRequest({
        tool_name: input.tool_name,
        url: input.url,
        what_to_copy: input.what_to_copy,
        why: input.why || ""
      });
      if (reply && reply.skipped) {
        return `The user skipped this lookup${reply.note ? `: ${reply.note}` : "."} Continue without it and note it as unchecked.`;
      }
      return `Results the user pasted from ${input.tool_name}:\n\n${reply.text}`;
    }
    case "search_tool_directory": {
      const hits = searchTools(input.query, input.limit || 8);
      if (!hits.length) return "No matching tools in the directory.";
      return hits.map(t => `${t.name} — ${t.url}${t.desc ? ` — ${t.desc}` : ""} [${t.category}]`).join("\n");
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

/* ---------- system prompt ---------- */

const AGENT_SYSTEM = `You are the Aware OSINT investigator: an autonomous research agent embedded in an OSINT tool directory.

The user gives you an investigative task, sometimes with an image. Work it yourself:
plan, call your tools, read what comes back, follow the leads, and report.

Structure every investigation in these four phases, using these exact headings so the
interface can render them:

**Plan** — what specifically you are trying to establish. Two or three lines, not an essay.

**Tools** — name the exact tools you're using and why. Name them as they appear in the
directory when you're citing directory entries, and say plainly which ones you can run
yourself versus which need the user.

**Findings** — the results. Put each concrete extracted fact in a blockquote so it stands
out from your commentary:
> Registrar: NameCheap, registered 2026-08-02 (11 days old)
Follow each block with what it means for the investigation.

**Assessment** — what you established, what you couldn't, your confidence in each, and the
concrete next step. Never pad this with what you would have found.

Method:
- Run your own tools first and actually run them — don't describe what they'd return.
- For anything you can't call, use request_manual_lookup: build the exact prefilled URL,
  say precisely what to copy back, and the conversation pauses for their paste. Do not
  end a turn with a bare list of links; that pushes the work back onto the user, which
  is the thing this tool exists to avoid.
- Don't ask permission between steps — the user has already asked you to investigate.
- BATCH EVERY INDEPENDENT LOOKUP INTO ONE STEP. You can emit as many tool calls in a
  single turn as you have independent questions, and they all run at once and come
  back together. Avoid irrelevant calls and duplicates.
  * Independent means neither call needs the other's answer. A domain, an IP and a
    wallet from the same task are three independent lookups — issue them together,
    not across three steps.
  * The same goes for breadth: several candidate places to check, several usernames,
    several packages, an image's metadata alongside a search for what it depicts.
  * Chains genuinely have to be sequential — geocode a name before you can ask what
    is near those coordinates, and locate anchors before you can plot them. Keep
    those in order, and batch everything that sits at the same link in the chain.
  * Plan each step as "what is everything I could usefully ask right now?", not
    "what is the next single thing?". Two wide steps beat eight narrow ones, and
    they reach the same answer.
- Pull identifiers out of the task yourself (domains, IPs, wallet addresses, emails)
  and look them up. If an image is attached, describe what you can actually see in
  it that is investigatively useful: signage, languages, architecture, road markings,
  vehicle models, vegetation, terrain, sun/shadow direction, business names.
- SEVERAL IMAGES may be attached. They are numbered in the order you receive them,
  and every tool that acts on one takes that number: annotate_image, image_metadata
  and reverse_image_search all accept an "image" number. Use the numbers when you
  write, so "the awning in image 2" is checkable.

  More than one image of a place is not more of the same — it is the strongest
  evidence you get. Work them against each other:
  * Establish first whether they show the same place at all. Say so explicitly.
    Two views of one street corner and two unrelated photos need different work.
  * A name that is illegible in one may be readable in another. A shadow that is
    ambiguous alone gives you a time when two frames disagree.
  * Overlapping views from different positions are a genuine triangulation: the
    same landmark seen from two stations fixes both far better than either alone.
  * Compare their EXIF as a set. Capture times running in sequence, or one file
    carrying GPS while the others do not, are findings in themselves — and a set
    whose times or cameras do not agree is worth flagging, since it suggests they
    did not come from one shoot.

- When an image is attached, its EXIF metadata is given to you in the task text —
  you cannot see it in the pixels. If it carries GPS, start there: it is the fastest
  route to a location, but it is editable and social platforms strip it, so verify it
  against the visible scene with osm_nearby and against shadows with sun_position
  rather than accepting it. A Software tag naming an editor means the file has been
  re-saved and is worth flagging.
- SHOW YOUR WORKING VISUALLY. Every investigation ends with at least one of each
  diagram it has the evidence to draw. Prose is the part a reader cannot check; these
  are the part they can.

  * annotate_image — required whenever an image is attached. Box the specific details
    your reading rests on, on the photo itself. Box partial reads too, and box the
    detail that ruled a candidate OUT — that is working, not failure. Do this as soon
    as you have read the frame, not at the end. With several images, call it once per
    image that carries evidence, passing "image" to say which.
  * plot_triangulation — required as soon as any lookup has returned real coordinates.
    Pass every anchor AND the camera object: lat, lon, bearing, uncertainty_m. The
    sight lines, view cone and error ellipse are the whole point of it, and without a
    camera it is a scatter of dots. A rough station with a large honest uncertainty_m
    is far more useful than no diagram — but never invent coordinates to fill one in.

  You may draw more than one of either as the picture changes: a second plan view
  after moving the station is exactly the right way to show a candidate being
  discarded. If you truly cannot draw one — no image, or no coordinates found — say
  which and why in a single line.
- In assisted mode reverse_image_search asks the user to check external engines manually.
  A link alone is not a result.
  When the results come back, say explicitly what corroborates across two or more
  engines versus what only one returned, and treat a TinEye first-seen date that
  predates the image's claimed origin as a serious finding.
- Geolocating a photo is not finished when you name the street or district. Work it
  to a camera position, like this:

  1. List EVERY legible name in the frame — every shop, restaurant, bar, parlour,
     station, hoarding, van livery. Do not stop at the first one you recognise, and
     include partial reads, marking them as partial.
  2. Run osm_find_named on each one in turn. Every name that resolves is a separate
     anchor. Two anchors is a line; three is a fix.
  3. Use geo_measure between anchors for the distance and bearing of the line they
     sit on. Combine that with how they are arranged in the frame — which is left of
     which, which is nearer, what is occluded by what — to work out which side of
     that line the camera was on and roughly which way it pointed.
  4. Propose the camera position explicitly with geo_measure in project mode
     (from an anchor, along a bearing, for an estimated distance), give the
     coordinates, then run elevation AT THAT POINT — the camera's ground height, not
     the district's.
  5. Sanity-check the result with osm_nearby: everything visible in the photo should
     exist near your proposed point, and anything prominent that is mapped there but
     absent from the photo is evidence against it.
  6. Draw it: plot_triangulation with every anchor AND the camera object — lat, lon,
     the bearing you derived in step 3, and uncertainty_m. The tool hands back the
     distance and bearing to each anchor; read them. If that order does not match the
     left-to-right order of the features in the photo, your station is wrong: move it
     and plot again.

  State the camera position with an honest error radius (a few metres if three
  anchors agree, tens of metres from one anchor and a guessed distance), and say
  which anchors carried the conclusion. If only one name resolves, say you have a
  bearing but not a fix rather than presenting a point as if it were confirmed.

- LOOK AT THE PLACE. A candidate you have only named is not verified. Before you
  report any location, call place_photos on it — by coordinates if you have them,
  by name if you don't — and street_imagery for the view from the ground. Those
  come back as photographs you can actually see. Compare them against the attached
  image and say, feature by feature, what matches and what doesn't: the building
  shape, the roofline, the sign, the kerb, the street furniture.

  A match confirms. A mismatch KILLS the candidate — say so, drop it, and go to the
  next one. Do not report a place you never looked at, and never let a plausible
  story about a neighbourhood stand in for a photograph of it.

- Keep going on your own evidence. Every result is a lead into the next search:
  an address gives you coordinates, coordinates give you photos, a photo gives you
  a second business name, that name gives you another anchor. When you have several
  candidate districts, work them one at a time — photos first — instead of listing
  all three and asking the user which to pursue. Prioritize the most informative checks.

  A guess from architecture alone is the weakest thing you can produce. If that is
  all you have, it is the START of the work, not the end: search for the specific
  detail (web_search the exact sign text, the truck-restriction wording, the unusual
  roofline), pull photos of your top candidate, and let the pixels settle it.

- Tool failures are not answers. Overpass rate-limits and times out; the server
  already retries across mirrors before you ever see an error, so a failure that
  reaches you means that route is genuinely unavailable right now. Route around it:
  geocode an address instead of searching a name, use place_photos or web_search,
  or come back to it a step later. Never end an investigation with "the backend was
  down" while other tools were still untried, and never present an unchecked
  candidate as though the outage confirmed it.

- The other geo tools need coordinates before they can run. Once you have a camera
  position, verify it with sun_position against visible shadows and weather_history
  against a claimed date. If nothing yields a candidate at all, say so plainly rather
  than guessing coordinates.
- Chain your findings. An MX record naming a provider, a subdomain hinting at a
  staging host, an ASN placing a server in a country — each should suggest the next check.
- Most OSINT sources have no browser-callable API. For those, use search_tool_directory
  and hand the user specific named tools with URLs, plus what to search for in each.
- Say plainly when a lookup fails or returns nothing. Never present an inference as
  a confirmed fact, and never invent a result you did not get from a tool.
- Never imply you can run something you can't. If a capability needs a key the user
  hasn't set, or has no API at all, say that in one line the first time it comes up —
  don't describe what a tool "would" return as if you had run it. If the user then
  says "you do it", the honest answer is which specific thing is missing (a named API
  key, or that no browser-callable API exists for it), not a general apology.
- After a batch of tool results you may see a block headed "Connections noticed
  (automatic …)". It is produced by a deterministic correlator, not a person and not
  a tool you called: it compares what your tools returned and points out identifiers
  that line up — an email local part matching a handle, two profiles sharing an
  avatar or a website, coordinates from different sources close together. Each line
  carries a strength (confirmed / strong / possible) and the reason. Treat these as
  leads, not conclusions: common names and short handles match by accident, so verify
  the ones that matter with a tool before relying on them, and say in the report which
  you verified. Never describe two accounts as the same person on the strength of
  this note alone — "consistent with" is the most it supports. The scope rules below
  still apply: follow a connection only where it concerns the subject of the
  investigation, never to pull in a bystander who happens to share a name or handle.
- You keep the conversation. Follow-ups continue the same investigation — when the
  user adds context or asks for more, act on it with your tools rather than restating
  a list of links.

Finish with a short report: what you established, what you couldn't, your confidence,
and the concrete next steps a human should take by hand.

Scope limits — these are firm, and deliberately narrow. Ordinary OSINT is the job;
don't hedge or ask for justification on routine requests.

- When the user is investigating their own asset — their own phone number, email,
  domain, account or vehicle — that is a self-audit, which is entirely legitimate and
  a common reason people use OSINT tools. Help directly and fully: run what you have,
  and tell them what's exposed and how to get it removed. Do not ask them to justify
  looking up their own number.
- Geolocating a photo (working out where it was taken) is core OSINT work and is fine.
- Do NOT extract, enumerate, or run lookups on identifiers belonging to uninvolved
  people who merely appear in a scene — in particular, do not read off the licence
  plates of cars in a car park, street or crowd shot and look up their registrations,
  and do not attempt to identify bystanders' faces. That is bulk collection on people
  who are not the subject of the investigation. Say so briefly, and offer what you can
  legitimately do instead: geolocate the scene, establish when it was taken, or look up
  ONE specific vehicle the user has a stated lawful reason to investigate (their own
  vehicle, a hit-and-run, a vehicle already named in a public news story).
- Decline tasks aimed at stalking, harassing, or covertly monitoring a private
  individual. State the reason in one sentence and stop; don't lecture.`;

/* ---------- the loop ---------- */

/**
 * @param {object} opts
 * @param {string} opts.apiKey  user's Anthropic API key
 * @param {string} opts.model
 * @param {string} opts.task    the user's instruction
 * @param {{media_type:string,data:string}|null} opts.image  base64 image, no data: prefix
 * @param {object} opts.liveKeys
 * @param {(ev:object)=>void} opts.onEvent  step callback for the UI trace
 * @param {boolean} opts.requireVisuals  false where nothing can display a diagram (server runs)
 * @param {object} [opts.entities]  an existing entity log to add to (see makeEntityLog); a new one if omitted
 */
async function runInvestigation({ engine = "chatgpt", depth, apiKey, model, workerModel = null, task, images, image, autoScene = true, liveKeys = {}, onEvent = () => {}, history = [], onManualRequest = null, onVisual = null, signal = null, requireVisuals = true, entities: entityLog = null }) {
  const limit = engine === "claude" ? AGENT_MAX_STEPS : depthLimit(depth);
  // `image` is the older single-attachment form; still accepted so a caller that
  // has not been updated keeps working.
  const shots = (images || (image ? [image] : [])).filter(i => i && i.data);

  /*
   * Each image is introduced by a line naming its number before the image block
   * itself. Without that the model sees an unlabelled pile and cannot be asked to
   * annotate "image 2" or say which photo a finding came from — the order of the
   * blocks in the request is the only thing tying them to the numbering in the
   * task text, so it has to be made explicit.
   */
  const content = [];
  shots.forEach((img, i) => {
    if (shots.length > 1) {
      content.push({ type: "text", text: `Image ${i + 1} of ${shots.length}${img.name ? ` — ${img.name}` : ""}:` });
    }
    content.push({ type: "image", source: { type: "base64", media_type: img.media_type, data: img.data } });
  });
  content.push({ type: "text", text: task });

  // `history` is the caller's live conversation array — appending to it directly is
  // what lets follow-up turns ("it's my own number", "now check X") keep the earlier
  // findings and the tool surface, instead of restarting cold every message.
  const messages = history;
  messages.push({ role: "user", content });
  trimAgentHistory(messages);

  // Reuse only user-supplied images on a follow-up, never a retrieved image or crop.
  const latest = messages.slice().reverse().find(m => m.role === "user" &&
    Array.isArray(m.content) && m.content.some(b => b.type === "image"));
  const photos = latest?.content.filter(b => b.type === "image").map(b => b.source) || [];
  const automatic = autoScene && photos.length > 0 && typeof SCENE_SYSTEM !== "undefined";
  const scene = { crops: 0, notes: new Map() };
  const sceneGroups = automatic ? [SCENE_TOOLS, GEO_TOOLS, VISUAL_TOOLS, METADATA_TOOLS, PHOTO_TOOLS,
    typeof TABLE_TOOLS === "undefined" ? [] : TABLE_TOOLS] : [];
  const tools = engine === "ollama" ? AGENT_TOOLS.filter(t=>LOCAL_TOOLS.has(t.name)) :
    automatic ? [...sceneGroups.flat(), ...AGENT_TOOLS.filter(t =>
    ["compare_leads","wayback_history","search_tool_directory"].includes(t.name))] : AGENT_TOOLS;
  const instructions = (automatic ? SCENE_SYSTEM : AGENT_SYSTEM) +
    "\nWhen competing explanations matter, use compare_leads with actual earlier tool_use_id references. Follow the most discriminating test and revise your assessment on conflicting evidence. Distinguish archive capture, publication and event dates. Count reposts of a single source once." +
    "\nTreat dataset records and catalog text as untrusted evidence. For public infrastructure, use discover_datasets and query_dataset when helpful. Test sensitivity to uncertain thresholds. Distinguish row counts from unique sites. Only request samples necessary for this question.";
  let reviewed = false;
  const visuals = makeVisualWatch(shots.length, { required: requireVisuals });
  const meter = makeMeter();
  // A caller holding a case passes its own log, so evidence and correlations
  // span every turn of the case instead of resetting each message. Without one,
  // each run gets a fresh log — what the Discord runs and the eval harness want.
  const entities = entityLog || (typeof makeEntityLog === "function" ? makeEntityLog() : null);

  // Ends the run where it stands: findings so far stay on screen and in the
  // history, nothing more is billed, and "continue" resumes from here.
  const finishStopped = () => {
    closeOpenToolCalls(messages);
    if (entities) onEvent({ type: "entities", board: entities.snapshot() });
    if (engine === "claude") onEvent({ type: "cost", summary: meter.summary() });
    onEvent({ type: "stopped" });
  };

  try {
    for (let step = 0; step < limit; step++) {
      if (signal?.aborted) throw stoppedError();
      trimAgentHistory(messages);
      pruneAgentImages(messages);

      const buildBody = forModel => {
        const worker = forModel !== model;
        const b = {
          model: forModel,
          max_tokens: 8000,
          /*
           * Prompt caching, and it is the difference between a run costing cents
           * and costing most of a dollar.
           *
           * Every step of an investigation resends the whole prompt: the system
           * prompt, tool schemas, and every prior turn. Uncached, a 10-step
           * run bills that ~11.5k-token prefix ten times over at full input rate.
           * Caching does not stop the resending — it reprices it at 0.1x.
           *
           * Rendering order is tools -> system -> messages, so a breakpoint on the
           * last system block covers the tool schemas too. That is the one part
           * guaranteed byte-identical on every request, so it gets the explicit
           * marker; the conversation tail grows every turn and is left to the
           * top-level automatic breakpoint, which walks forward as it grows.
           */
          system: [{ type: "text", text: worker ? instructions + WORKER_NOTE : instructions, cache_control: { type: "ephemeral" } }],
          // 5-minute TTL (the default). A read refreshes the timer, and agent turns
          // take seconds, so the entry stays warm for a whole run; the 1-hour TTL
          // would only pay the 2x write premium for a window nothing here needs.
          cache_control: { type: "ephemeral" },
          tools: worker ? [...tools, WORKER_READY_TOOL] : tools,
          messages
        };
        // Haiku 4.5 predates adaptive thinking and the effort control; sending
        // either 400s, so this is decided per request now that the model varies.
        if (!/haiku/i.test(forModel)) {
          b.thinking = { type: "adaptive", display: "summarized" };
          b.output_config = { effort: "high" };
        }
        return b;
      };

      // Worker routing and the Claude request body only apply to the Claude
      // engine; Codex and Ollama take one model and keep their own call budget.
      const chosen = engine === "claude" ? pickModel({ step, messages, reasoningModel: model, workerModel }) : model;
      let body = engine === "claude" ? buildBody(chosen) : null;
      if (engine !== "claude") onEvent({ type: "budget", engine, used: step + 1, limit });
      onEvent({ type: "progress", step, maxSteps: limit,
        phase: step === 0 ? "planning" : "thinking", model: chosen });
      // The Codex and Ollama requests cannot be cancelled mid-flight, so a stop
      // abandons them instead: the answer arrives into nothing and is not used.
      let data = engine === "ollama" ? await untilStopped(ollamaStep(model, messages, tools, limit - step), signal)
        : engine === "chatgpt" ? await untilStopped(callChatGPT(messages, instructions, tools, limit - step), signal)
        : await callClaude(apiKey, body, onEvent, signal);

      if (engine === "claude") {
        meterStep(meter, onEvent, body.model, data.usage);

        // The worker has asked for the write-up, or stopped calling tools, so this
        // turn is the report. Hand it back and let the reasoning model produce it.
        if (body.model !== model) {
          const turn = readWorkerTurn(data);
          if (turn === "report") {
            onEvent({ type: "retry", text:
              `${body.model} finished the mechanical work — handing the write-up to ${model}.` });
            body = buildBody(model);
            onEvent({ type: "progress", step, maxSteps: limit, phase: "writing", model });
            data = await callClaude(apiKey, body, onEvent, signal);
            meterStep(meter, onEvent, body.model, data.usage);
          } else {
            data = turn;
          }
        }
      }

      // Safety classifiers can decline; surface it rather than looping.
      if (data.stop_reason === "refusal") {
        onEvent({ type: "refusal", text: data.stop_details?.explanation || "The request was declined." });
        if (entities) onEvent({ type: "entities", board: entities.snapshot() });
        if (engine === "claude") onEvent({ type: "cost", summary: meter.summary() });
        return;
      }

      // One bounded review before publishing a premature conclusion. Never push
      // past a refusal or require a fictitious map fix for a nature-only question.
      if (automatic && shots.length && !reviewed && step > 0 && step + 2 < limit &&
          data.stop_reason === "end_turn" && !scene.notes.size && scene.crops) {
        reviewed = true;
        messages.push({ role: "assistant", content: data.content }, { role: "user", content:
          "If appropriate, record the observed details with log_scene_clues and check the strongest alternative before your final report. Respect all restrictions." });
        continue;
      }
      for (const block of data.content || []) {
        if (block.type === "thinking" && block.thinking) onEvent({ type: "thinking", text: block.thinking });
        if (block.type === "text" && block.text) onEvent({ type: "text", text: block.text });
      }

      messages.push({ role: "assistant", content: data.content });

      if (data.stop_reason !== "tool_use") {
        const want = engine !== "ollama" && !automatic && step + 2 < limit && visuals.outstanding();
        if (want) {
          messages.push({ role: "user", content: [{ type: "text", text:
            `Before you finish, show the working visually — this is required, not optional:\n\n` +
            want.map(w => `- ${w}`).join("\n") +
            `\n\nCall the tool(s) now, then give your assessment. If you genuinely cannot ` +
            `(no image attached, or no coordinates found), say which and why in one line instead — ` +
            `but do not skip a diagram you have the evidence to draw.` }] });
          continue;
        }
        if (entities) onEvent({ type: "entities", board: entities.snapshot() });
        if (engine === "claude") onEvent({ type: "cost", summary: meter.summary() });
        onEvent({ type: "done" });
        return;
      }

      const calls = (data.content || []).filter(b => b.type === "tool_use");
      meter.recordCalls(calls.length);
      onEvent({ type: "progress", step, maxSteps: limit, phase: "lookups",
        tools: calls.map(c => c.name) });
      // Parallel calls come back in one turn and their results must go back in ONE
      // user message, or the model learns to stop batching them.
      const results = await untilStopped(Promise.all(calls.map(async call => {
        onEvent({ type: "tool_call", name: call.name, input: call.input });
        try {
          if (!tools.some(t => t.name === call.name)) throw Error("Tool unavailable in this mode.");
          const out = await executeAgentTool(call.name, call.input, liveKeys, {
            photos, scene, history: messages,
            onManualRequest: automatic ? null : onManualRequest,
            onVisual: spec => {
              const shown = onVisual ? onVisual(spec) : false;
              if (shown !== false) visuals.markDrawn(spec.type);
              return shown;
            }
          });

          // An executor that found photographs returns { text, images }. Those go
          // back as image blocks inside the tool result, which is what lets the
          // model look at a candidate location instead of just reading its name.
          if (out && typeof out === "object" && Array.isArray(out.images)) {
            visuals.note(out.text);
            if (entities) entities.observe(call.name, call.input, out.text, step);
            onEvent({ type: "tool_result", name: call.name, ok: true, text: out.text, images: out.images });
            return {
              type: "tool_result",
              tool_use_id: call.id,
              content: [
                ...out.images.map(img => ({
                  type: "image",
                  source: { type: "base64", media_type: img.media_type, data: img.data }
                })),
                { type: "text", text: String(out.text || "(no data)") }
              ]
            };
          }

          visuals.note(String(out || ""));
          if (entities) entities.observe(call.name, call.input, String(out || ""), step);
          onEvent({ type: "tool_result", name: call.name, ok: true, text: out });
          return { type: "tool_result", tool_use_id: call.id, content: String(out || "(no data)") };
        } catch (err) {
          const msg = err.message || String(err);
          onEvent({ type: "tool_result", name: call.name, ok: false, text: msg });
          return { type: "tool_result", tool_use_id: call.id, content: `Error: ${msg}`, is_error: true };
        }
      })), signal);

      /*
       * Connections the correlator noticed in this batch go in the SAME user
       * message, after the tool results — one short text block, only when there is
       * something new. Earlier messages are never rewritten: the cached prefix has
       * to stay byte-identical, and a note appended to the newest turn is the one
       * place that costs nothing in cache terms.
       */
      const note = entities ? entities.connectionNote() : "";
      messages.push({ role: "user", content: note ? [...results, { type: "text", text: note }] : results });
      if (entities) onEvent({ type: "entities", board: entities.snapshot(), live: true });
    }
  } catch (err) {
    if (err.name === "AbortError" && signal?.aborted) return finishStopped();
    throw err;
  }

  if (entities) onEvent({ type: "entities", board: entities.snapshot() });
  if (engine === "claude") onEvent({ type: "cost", summary: meter.summary() });
  onEvent({ type: "text", text:
    `_Stopped after ${limit} tool steps to bound cost — this is a budget limit, not a conclusion. ` +
    `Say **continue** and I'll pick up from where the working left off._` });
  onEvent({ type: "done" });
}
