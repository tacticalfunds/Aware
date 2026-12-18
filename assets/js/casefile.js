/**
 * Case files: everything about one investigation, kept across reloads and
 * portable as a single file.
 *
 * A case is the agent's conversation (what the model has been told and has
 * said, attached images included), the visible transcript (enough to redraw
 * every bubble and trace without re-running anything), the cumulative entity
 * log, and the user's own notes. main.js records into it as things happen; this
 * file owns the format, the browser store, validation, and the readable report.
 *
 * The same validation runs on every load — from IndexedDB as well as from a
 * file — because both are just bytes that this code did not write in this page
 * session. A case file from someone else is untrusted: nothing in it is ever
 * rendered as HTML, only re-shaped into the fields the renderers expect, with
 * strings capped and numbers checked, so the existing escaping does the rest.
 */

const CASE_KIND = "aware-case";
/*
 * Version 2 holds the Workspace journal (workspace.js), which replays a case
 * through the same renderers a live run uses. Version 1 was a transcript format
 * used only before the two case systems were merged, and is not read.
 */
const CASE_VERSION = 2;

/*
 * Caps. A file over the byte cap is refused before it is parsed; the others
 * bound what one malformed or hostile file can make the page hold or draw.
 * The byte cap is generous because attached images travel as base64 in the
 * history — six 5 MB photos are already ~40 MB of text.
 */
const CASE_LIMITS = {
  fileBytes: 80 * 1024 * 1024,
  messages: 400,
  transcript: 600,
  events: 3000,
  text: 60000,
  short: 300,
  notes: 100000,
  imageData: 8 * 1024 * 1024,
  thumbData: 1024 * 1024
};

const CASE_DB = "aware";
const CASE_STORE = "cases";
const CASE_KEY = "current";

/* ---------------- Browser store (IndexedDB) ---------------- */

/*
 * IndexedDB rather than localStorage: localStorage is capped at ~5 MB per site
 * and holds strings only, and a case with a few photos is past that on its
 * first turn. IndexedDB stores structured objects with a quota in the hundreds
 * of megabytes. It can still be missing or throw — private windows, disabled
 * site data, some in-app browsers — so every call resolves rather than rejects,
 * and the page runs without persistence when it is not there.
 */
const CaseStore = {
  available: null,   // null until probed, then true/false
  _db: null,

  open() {
    if (this._db) return Promise.resolve(this._db);
    return new Promise(resolve => {
      try {
        if (typeof indexedDB === "undefined") { this.available = false; return resolve(null); }
        const req = indexedDB.open(CASE_DB, 1);
        req.onupgradeneeded = () => {
          if (!req.result.objectStoreNames.contains(CASE_STORE)) req.result.createObjectStore(CASE_STORE);
        };
        req.onsuccess = () => { this._db = req.result; this.available = true; resolve(this._db); };
        req.onerror = () => { this.available = false; resolve(null); };
        req.onblocked = () => { this.available = false; resolve(null); };
      } catch {
        this.available = false;
        resolve(null);
      }
    });
  },

  async _tx(mode, fn) {
    const db = await this.open();
    if (!db) return { ok: false };
    return new Promise(resolve => {
      try {
        const tx = db.transaction(CASE_STORE, mode);
        const store = tx.objectStore(CASE_STORE);
        const req = fn(store);
        tx.oncomplete = () => resolve({ ok: true, value: req ? req.result : undefined });
        tx.onerror = tx.onabort = () => resolve({ ok: false, error: tx.error });
      } catch (err) {
        resolve({ ok: false, error: err });
      }
    });
  },

  async load() {
    const r = await this._tx("readonly", s => s.get(CASE_KEY));
    return r.ok ? r.value || null : null;
  },
  async save(record) {
    return (await this._tx("readwrite", s => s.put(record, CASE_KEY))).ok;
  },
  async clear() {
    return (await this._tx("readwrite", s => s.delete(CASE_KEY))).ok;
  }
};

/* ---------------- Validation ---------------- */

const cStr = (v, n = CASE_LIMITS.short) => typeof v === "string" ? v.slice(0, n) : "";
const cNum = (v, d = null) => typeof v === "number" && Number.isFinite(v) ? v : d;
const cArr = (v, n) => Array.isArray(v) ? v.slice(0, n) : [];
const cObj = v => v && typeof v === "object" && !Array.isArray(v);
const cBool = v => v === true;

// Only links a person could follow safely. javascript:, data: and the rest
// would otherwise ride into an href on a handoff card or a tool chip.
const safeUrl = v => {
  const s = cStr(v, 2000);
  return /^https?:\/\/[^\s"'<>]+$/i.test(s) ? s : "";
};
const IMAGE_MEDIA = /^image\/(jpeg|png|gif|webp)$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
// Thumbnails are drawn as <img src>; only a raster data: URL of a known type.
const safeThumb = v => {
  const s = cStr(v, CASE_LIMITS.thumbData);
  return /^data:image\/(jpeg|png|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(s) ? s : "";
};

/** Any JSON-shaped value, depth- and size-bounded, with prototypes stripped. */
function cleanJson(v, depth = 0) {
  if (depth > 8) return null;
  if (typeof v === "string") return v.slice(0, CASE_LIMITS.text);
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "boolean" || v === null) return v;
  if (Array.isArray(v)) return v.slice(0, 200).map(x => cleanJson(x, depth + 1));
  if (cObj(v)) {
    const out = {};
    for (const k of Object.keys(v).slice(0, 100)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
      out[k.slice(0, 100)] = cleanJson(v[k], depth + 1);
    }
    return out;
  }
  return null;
}

/* ---- the agent conversation ---- */

function cleanImageBlock(b) {
  const src = b.source;
  if (!cObj(src) || src.type !== "base64" || !IMAGE_MEDIA.test(src.media_type)) return null;
  const data = typeof src.data === "string" ? src.data : "";
  if (!data || data.length > CASE_LIMITS.imageData || !BASE64.test(data)) return null;
  return { type: "image", source: { type: "base64", media_type: src.media_type, data } };
}

function cleanBlock(b, role) {
  if (!cObj(b)) return null;
  switch (b.type) {
    case "text": return { type: "text", text: cStr(b.text, CASE_LIMITS.text * 4) || "(empty)" };
    case "image": return role === "user" ? cleanImageBlock(b) : null;
    case "thinking":
      return role === "assistant" && typeof b.signature === "string"
        ? { type: "thinking", thinking: cStr(b.thinking, CASE_LIMITS.text * 4), signature: b.signature.slice(0, 20000) } : null;
    case "redacted_thinking":
      return role === "assistant" && typeof b.data === "string" ? { type: "redacted_thinking", data: b.data.slice(0, 100000) } : null;
    case "tool_use":
      return role === "assistant" && typeof b.id === "string" && typeof b.name === "string"
        ? { type: "tool_use", id: b.id.slice(0, 200), name: b.name.slice(0, 100), input: cObj(b.input) ? cleanJson(b.input) : {} } : null;
    case "tool_result": {
      if (role !== "user" || typeof b.tool_use_id !== "string") return null;
      const content = typeof b.content === "string"
        ? b.content.slice(0, CASE_LIMITS.text * 4)
        : cArr(b.content, 40).map(x => x?.type === "image" ? cleanImageBlock(x)
            : x?.type === "text" ? { type: "text", text: cStr(x.text, CASE_LIMITS.text * 4) || "(empty)" } : null).filter(Boolean);
      const out = { type: "tool_result", tool_use_id: b.tool_use_id.slice(0, 200), content };
      if (b.is_error === true) out.is_error = true;
      return out;
    }
    default: return null;
  }
}

/**
 * The Messages API rejects a conversation where a tool_use is not answered by
 * a tool_result in the very next user turn, or where a tool_result answers
 * nothing. A run interrupted by a reload leaves exactly that, and a hand-edited
 * file can leave it anywhere, so this repairs the whole array in place: missing
 * results are filled with a plain note (as closeOpenToolCalls does for a stop),
 * orphaned results are dropped, and the conversation starts on a user turn.
 */
function repairAgentHistory(messages, note = "Not run: the page was reloaded before this lookup finished.") {
  while (messages.length && messages[0].role !== "user") messages.shift();
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const prev = messages[i - 1];
    if (m.role === "user" && Array.isArray(m.content)) {
      const asked = new Set(prev && prev.role === "assistant" && Array.isArray(prev.content)
        ? prev.content.filter(b => b.type === "tool_use").map(b => b.id) : []);
      m.content = m.content.filter(b => b.type !== "tool_result" || asked.has(b.tool_use_id));
    }
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    const ids = m.content.filter(b => b.type === "tool_use").map(b => b.id);
    if (!ids.length) continue;
    let next = messages[i + 1];
    if (!next || next.role !== "user") {
      next = { role: "user", content: [] };
      messages.splice(i + 1, 0, next);
    }
    if (typeof next.content === "string") next.content = [{ type: "text", text: next.content }];
    const answered = new Set(next.content.filter(b => b.type === "tool_result").map(b => b.tool_use_id));
    const missing = ids.filter(id => !answered.has(id))
      .map(id => ({ type: "tool_result", tool_use_id: id, content: note, is_error: true }));
    // Tool results have to lead the user turn, ahead of any text.
    if (missing.length) next.content = [...missing, ...next.content];
  }
  // A turn emptied by the filtering above would be rejected too.
  for (let i = messages.length - 1; i >= 0; i--) {
    const c = messages[i].content;
    if (Array.isArray(c) ? !c.length : !c) messages.splice(i, 1);
  }
  return messages;
}

function cleanHistory(raw) {
  const out = [];
  for (const m of cArr(raw, CASE_LIMITS.messages)) {
    if (!cObj(m) || (m.role !== "user" && m.role !== "assistant")) continue;
    const content = typeof m.content === "string"
      ? cStr(m.content, CASE_LIMITS.text * 4)
      : cArr(m.content, 200).map(b => cleanBlock(b, m.role)).filter(Boolean);
    if (content && content.length) out.push({ role: m.role, content });
  }
  return repairAgentHistory(out);
}

/* ---- the transcript ---- */

const STRENGTH_NAMES = ["weak", "possible", "strong", "confirmed"];
const strs = (v, n = 50) => cArr(v, n).filter(x => typeof x === "string").map(x => x.slice(0, CASE_LIMITS.short));

/** An evidence-board snapshot, as entities.js snapshot() shapes it (groups are rebuilt on render). */
function cleanBoard(b) {
  if (!cObj(b)) return null;
  const entities = cArr(b.entities, 200).filter(cObj).map(e => ({
    key: cStr(e.key, 400), type: cStr(e.type, 40), label: cStr(e.label, 80), value: cStr(e.value, 400),
    platform: cStr(e.platform, 100) || null, sources: strs(e.sources), corroborated: cBool(e.corroborated),
    steps: cArr(e.steps, 50).filter(x => cNum(x) !== null), first: cNum(e.first, 0), connected: cBool(e.connected)
  })).filter(e => e.key && e.type);
  return {
    total: Math.round(cNum(b.total, entities.length)), shown: Math.round(cNum(b.shown, entities.length)),
    entities,
    links: cArr(b.links, 2000).filter(cObj).map(l => ({ a: cStr(l.a, 400), b: cStr(l.b, 400), count: cNum(l.count, 1), kind: "co-occurrence" })),
    connections: cArr(b.connections, 400).filter(cObj).map(c => ({
      a: cStr(c.a, 400), b: cStr(c.b, 400) || null, kind: cStr(c.kind, 60), reason: cStr(c.reason, 1000),
      strength: STRENGTH_NAMES.includes(c.strength) ? c.strength : "weak", sources: strs(c.sources),
      aValue: cStr(c.aValue, 400), bValue: cStr(c.bValue, 400) || null
    })).filter(c => c.a)
  };
}

function cleanCost(c) {
  if (!cObj(c)) return null;
  const n = k => cNum(c[k], 0);
  return {
    steps: n("steps"), cost: n("cost"), priced: cBool(c.priced), input: n("input"), output: n("output"),
    cacheRead: n("cacheRead"), cacheWrite: n("cacheWrite"), toolCalls: n("toolCalls"), toolSteps: n("toolSteps"),
    perModel: cArr(c.perModel, 10).filter(cObj).map(m => ({
      model: cStr(m.model, 100), steps: cNum(m.steps, 0), in: cNum(m.in, 0), out: cNum(m.out, 0), cost: cNum(m.cost, 0)
    })),
    unpriced: strs(c.unpriced, 10)
  };
}

function cleanVisual(s) {
  if (!cObj(s)) return null;
  const title = cStr(s.title, 200);
  if (s.type === "annotations") {
    const regions = cArr(s.regions, 12).filter(cObj).map(r => ({
      label: cStr(r.label, 200), note: cStr(r.note, 500), category: cStr(r.category, 20) || "other",
      x: cNum(r.x, 0), y: cNum(r.y, 0), w: cNum(r.w, 0.01), h: cNum(r.h, 0.01)
    }));
    return regions.length ? { type: "annotations", regions, image: Math.round(cNum(s.image, 1)), title } : null;
  }
  if (s.type === "triangulation") {
    const anchors = cArr(s.anchors, 8).filter(a => cObj(a) && cNum(a.lat) !== null && cNum(a.lon) !== null)
      .map(a => ({ name: cStr(a.name, 200), lat: a.lat, lon: a.lon }));
    if (!anchors.length) return null;
    const c = s.camera;
    const camera = cObj(c) && cNum(c.lat) !== null && cNum(c.lon) !== null ? {
      lat: c.lat, lon: c.lon,
      ...(cNum(c.bearing) !== null ? { bearing: c.bearing } : {}),
      ...(cNum(c.fov) !== null ? { fov: c.fov } : {}),
      ...(cNum(c.uncertainty_m) !== null ? { uncertainty_m: c.uncertainty_m } : {})
    } : null;
    return { type: "triangulation", anchors, camera, caption: cStr(s.caption, 500),
      basemap: s.basemap === "street" ? "street" : "satellite", title };
  }
  if (s.type === "clues") {
    const rows = cArr(s.rows, 60).filter(cObj).map(r => ({
      label: cStr(r.label, 200), observation: cStr(r.observation, 1000),
      interpretation: cStr(r.interpretation, 1000), check: cStr(r.check, 1000)
    }));
    return rows.length ? { type: "clues", image: Math.round(cNum(s.image, 1)), rows, title } : null;
  }
  if (s.type === "crop") {
    // Drawn as an <img src="data:image/jpeg;base64,…">, so only base64 gets through.
    const data = typeof s.data === "string" && s.data.length <= CASE_LIMITS.imageData && BASE64.test(s.data) ? s.data : "";
    return data ? { type: "crop", title: title || "Crop", data } : null;
  }
  return null;
}

/** One trace event, reduced to the fields the trace renderers read for its type. */
function cleanTraceEvent(ev) {
  if (!cObj(ev)) return null;
  switch (ev.type) {
    case "thinking": case "text": case "refusal": case "retry": case "error":
      return { type: ev.type, text: cStr(ev.text, CASE_LIMITS.text) };
    case "stopped": case "interrupted":
      return { type: ev.type };
    case "tool_call":
      return { type: "tool_call", name: cStr(ev.name, 100), input: cObj(ev.input) ? cleanJson(ev.input) : {} };
    case "tool_result":
      return { type: "tool_result", name: cStr(ev.name, 100), ok: cBool(ev.ok), text: cStr(ev.text, 4000) };
    case "usage": {
      const u = cObj(ev.usage) ? ev.usage : {};
      return { type: "usage", model: cStr(ev.model, 100), stepCost: cNum(ev.stepCost), running: cNum(ev.running),
        usage: { input_tokens: cNum(u.input_tokens, 0), output_tokens: cNum(u.output_tokens, 0),
          cache_read_input_tokens: cNum(u.cache_read_input_tokens, 0), cache_creation_input_tokens: cNum(u.cache_creation_input_tokens, 0) } };
    }
    case "entities": { const board = cleanBoard(ev.board); return board ? { type: "entities", board } : null; }
    case "cost": { const summary = cleanCost(ev.summary); return summary ? { type: "cost", summary } : null; }
    default: return null;
  }
}

const RUN_OUTCOMES = ["done", "stopped", "error", "interrupted"];

/**
 * One Workspace journal row. Rows are replayed through pushUserMessage,
 * pushBotMessage and the trace bubble, so each is rebuilt from the fields those
 * read, with strings capped and images restricted to base64 rasters.
 */
function cleanRow(r) {
  if (!cObj(r)) return null;
  const base = { time: cNum(r.time, 0) };
  switch (r.type) {
    case "user":
      return { ...base, type: "user", text: cStr(r.text, CASE_LIMITS.text),
        images: cArr(r.images, 6).filter(cObj).map(i => {
          const ok = typeof i.data === "string" && i.data.length <= CASE_LIMITS.imageData && BASE64.test(i.data) &&
            IMAGE_MEDIA.test(i.media_type);
          return ok ? { data: i.data, media_type: i.media_type, name: cStr(i.name, 200), metadata: cObj(i.metadata) ? cleanJson(i.metadata) : null } : null;
        }).filter(Boolean) };
    case "bot": case "manual": case "review":
      return { ...base, type: r.type, text: cStr(r.text, CASE_LIMITS.text) };
    case "start":
      return { ...base, type: "start" };
    case "finish":
      return { ...base, type: "finish", ok: r.ok !== false, outcome: RUN_OUTCOMES.includes(r.outcome) ? r.outcome : (r.ok === false ? "error" : "done") };
    case "budget":
      return { ...base, type: "budget", engine: cStr(r.engine, 20), used: Math.round(cNum(r.used, 0)), limit: Math.round(cNum(r.limit, 0)) };
    case "visual": { const spec = cleanVisual(r.spec); return spec ? { ...base, type: "visual", spec } : null; }
    default: {
      const ev = cleanTraceEvent(r);
      return ev ? { ...base, ...ev } : null;
    }
  }
}

/*
 * A run cut off by a reload has a "start" with no "finish". Marking it here
 * makes the replay say so, and keeps a second reload from seeing it "running".
 */
function closeOpenRun(rows) {
  let open = false;
  for (const r of rows) {
    if (r.type === "start") open = true;
    if (r.type === "finish") open = false;
  }
  if (open) rows.push({ type: "interrupted", time: Date.now() }, { type: "finish", ok: false, outcome: "interrupted", time: Date.now() });
  return rows;
}

/**
 * Validates and re-shapes a case read from storage or a file. Throws an Error
 * with a reason a person can act on; on success returns a fresh object holding
 * only known fields. The entity log is passed through for entities.js fromJSON,
 * which does its own field-by-field checking.
 */
function sanitizeCase(raw) {
  if (!cObj(raw)) throw new Error("This is not an Aware case file (it is not a JSON object).");
  if (raw.kind !== CASE_KIND) throw new Error("This is not an Aware case file (missing its \"aware-case\" marker).");
  const v = raw.version;
  if (!Number.isInteger(v) || v < 1) throw new Error("This case file has no valid version number.");
  if (v < CASE_VERSION) throw new Error(`This case file is version ${v}, from a build before case files and saved cases were combined. It can't be opened here.`);
  if (v > CASE_VERSION) throw new Error(`This case file is version ${v}, newer than this build understands (${CASE_VERSION}). Update the page and try again.`);
  return {
    kind: CASE_KIND,
    version: CASE_VERSION,
    title: cStr(raw.title, 90),
    engine: ["chatgpt", "claude", "ollama", "local"].includes(raw.engine) ? raw.engine : "chatgpt",
    build: cStr(raw.build, 100) || null,
    notes: cStr(raw.notes, CASE_LIMITS.notes),
    notesSent: cStr(raw.notesSent, CASE_LIMITS.notes),
    history: cleanHistory(raw.history),
    rows: closeOpenRun(cArr(raw.rows, CASE_LIMITS.events).map(cleanRow).filter(Boolean)),
    entities: cObj(raw.entities) ? raw.entities : null
  };
}

/** Parses file text into a sanitised case, refusing oversize input before parsing. */
function parseCaseFile(text) {
  if (typeof text !== "string") throw new Error("The file could not be read as text.");
  if (text.length > CASE_LIMITS.fileBytes) {
    throw new Error(`The file is ${(text.length / 1048576).toFixed(0)} MB — over the ${CASE_LIMITS.fileBytes / 1048576} MB limit for a case file.`);
  }
  let raw;
  try { raw = JSON.parse(text); } catch { throw new Error("The file is not valid JSON, so it is not a case file."); }
  return sanitizeCase(raw);
}

/** A one-line description of a case, for the confirmation before opening it. */
function describeCase(c, bytes) {
  const runs = c.rows.filter(r => r.type === "start").length;
  const size = bytes == null ? "" : bytes > 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return { title: c.title || "Untitled case", runs, size };
}

function caseSlug(title) {
  const s = String(title || "").toLowerCase().normalize("NFKD").replace(/[^\w\s-]/g, "")
    .replace(/[\s_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
  return s || "untitled";
}

function caseFileName(title, ext, date = new Date()) {
  return `aware-case-${caseSlug(title)}-${date.toISOString().slice(0, 10)}.${ext}`;
}

// A pasted value could contain a line that starts a heading or a fence; quoting
// each line keeps the user's text from restructuring the report around it.
const mdQuote = s => String(s || "").split("\n").map(l => `> ${l}`).join("\n");

/**
 * What the case report adds to Workspace's journal export: the user's notes and
 * the connections the correlator found across the whole case.
 */
function caseReportSections(notes, board) {
  const out = [];
  if (String(notes || "").trim()) out.push("## Case notes", mdQuote(notes.trim()));
  const conns = board?.connections || [];
  if (conns.length) {
    const val = k => board.entities.find(e => e.key === k)?.value || k;
    out.push("## Connections noticed", "_Automatic: consistent with a link, not proof of one._",
      conns.map(c => `- **${c.strength}** · ${val(c.a)}${c.b ? ` ↔ ${val(c.b)}` : ""} — ${c.reason}`).join("\n"));
  }
  return out;
}

function downloadText(name, text, type) {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Revoked after the click has had a chance to start the download.
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
