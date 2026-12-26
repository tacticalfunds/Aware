/** UI wiring: directory grid, search/filter, chat panel, settings modal. */

// Denied browser storage must not disable chat or trap the settings dialog.
const awarePrefs = {
  warn() {
    const warning = document.getElementById?.("prefsWarning");
    if (warning) warning.hidden = false;
  },
  getItem(key) {
    try { return localStorage.getItem(key); } catch { this.warn(); return null; }
  },
  setItem(key,value) {
    try { localStorage.setItem(key,value); } catch { this.warn(); }
  },
  removeItem(key) {
    try { localStorage.removeItem(key); } catch { this.warn(); }
  },
  keys() {
    try {
      const keys = JSON.parse(this.getItem("aware_live_keys") || "{}");
      if (keys && typeof keys === "object" && !Array.isArray(keys)) return keys;
    } catch { /* Recover a damaged preference without losing other settings. */ }
    this.warn();
    return {};
  }
};

const state = {
  activeCategory: "all",
  searchTerm: "",
  engine: awarePrefs.getItem("aware_engine") || "chatgpt",
  ollama: awarePrefs.getItem("aware_ollama") || "",
  autoScene: awarePrefs.getItem("aware_auto_scene") !== "off",
  // Never pause for the user: manual hand-offs are skipped and listed instead.
  autonomous: awarePrefs.getItem("aware_autonomous") === "on",
  apiKey: awarePrefs.getItem("aware_api_key") || "",
  model: awarePrefs.getItem("aware_model") || "claude-sonnet-5",
  routing: awarePrefs.getItem("aware_routing") === "on" ? "on" : "off",
  // Claude-format conversation the agent appends to, so follow-up turns continue the
  // same investigation with the same findings and tool surface.
  agentHistory: [],
  liveKeys: awarePrefs.keys(),
  // Each: { media_type, data, name, url, metadata } — data is bare base64, url is
  // the data: URL kept for rendering annotations back over the right photo.
  attachedImages: [],
  sentImages: [],   // the set handed to the agent on the last turn
  // The user's own case notes, and the last version of them the agent was sent
  // (see withCaseNotes). The case itself is Workspace's journal.
  case: { notes: "", notesSent: "" },
  // One log for the whole case, so evidence and connections span follow-ups.
  entityLog: null,
  fontStep: Math.min(5, Math.max(0, parseInt(awarePrefs.getItem("aware_font_step") ?? "1", 10) || 0)),
  depth: depthLimit(Number(awarePrefs.getItem("aware_depth")))
};

const els = {};

document.addEventListener("DOMContentLoaded", () => {
  cacheEls();
  // Probe for the server-side proxy; when present it removes the CORS ceiling and
  // may supply API keys, so the agent gets a much larger set of runnable tools.
  state.ready = Proxy.detect().then(() => { fitEngineToHost(); updateModeBadge(); renderSentinelTicker(); });
  renderStats();
  renderCategoryPills();
  renderToolsGrid();
  wireDirectory();
  wireChat();
  wireSettings();
  wireChatPrefs();
  Workspace.init();
  Tables.wire();
  wireMediaReview();
  wireModels();
  updateModeBadge();
  wireCase();
  // Restoring is asynchronous (IndexedDB); sends wait on this so a fast first
  // message cannot land before the restored conversation it follows.
  state.caseLoaded = initCase();
});

function cacheEls() {
  els.toolsGrid = document.getElementById("toolsGrid");
  els.categoryPills = document.getElementById("categoryPills");
  els.dirSearch = document.getElementById("dirSearch");
  els.statTools = document.getElementById("statTools");
  els.statCategories = document.getElementById("statCategories");
  els.chatMessages = document.getElementById("chatMessages");
  els.chatForm = document.getElementById("chatForm");
  els.chatInput = document.getElementById("chatInput");
  els.sendBtn = document.getElementById("sendBtn");
  els.stopBtn = document.getElementById("stopBtn");
  els.modeBadge = document.getElementById("modeBadge");
  els.settingsBtn = document.getElementById("settingsBtn");
  els.settingsModal = document.getElementById("settingsModal");
  els.closeSettings = document.getElementById("closeSettings");
  els.apiKeyInput = document.getElementById("apiKeyInput");
  els.modelSelect = document.getElementById("modelSelect");
  els.routingSelect = document.getElementById("routingSelect");
  els.saveSettings = document.getElementById("saveSettings");
  els.clearSettings = document.getElementById("clearSettings");
  els.suggestions = document.getElementById("chatSuggestions");
  els.attachBtn = document.getElementById("attachBtn");
  els.attachInput = document.getElementById("attachInput");
  els.attachPreview = document.getElementById("attachPreview");
  els.attachStrip = document.getElementById("attachStrip");
  els.attachName = document.getElementById("attachName");
  els.attachRemove = document.getElementById("attachRemove");
  els.fontDown = document.getElementById("fontDown");
  els.fontUp = document.getElementById("fontUp");
  els.widenChat = document.getElementById("widenChat");
  els.caseSaveState = document.getElementById("caseSaveState");
  els.caseFileInput = document.getElementById("caseFileInput");
  els.notesBtn = document.getElementById("notesBtn");
  els.caseNotes = document.getElementById("caseNotes");
  els.caseNotesInput = document.getElementById("caseNotesInput");
  els.liveKeyInputs = {
    shodan: document.getElementById("shodanKeyInput"),
    virustotal: document.getElementById("virustotalKeyInput"),
    abuseipdb: document.getElementById("abuseipdbKeyInput"),
    etherscan: document.getElementById("etherscanKeyInput"),
    hibp: document.getElementById("hibpKeyInput"),
    veriphone: document.getElementById("veriphoneKeyInput"),
    abstractphone: document.getElementById("abstractphoneKeyInput"),
    ipqs: document.getElementById("ipqsKeyInput")
  };
}

function renderStats() {
  els.statTools.textContent = OSINT_TOOLS_FLAT.length;
  els.statCategories.textContent = OSINT_CATEGORIES.length;
}

function renderCategoryPills() {
  const allPill = makePill("all", "All", "🗂️");
  els.categoryPills.appendChild(allPill);
  for (const cat of OSINT_CATEGORIES) {
    els.categoryPills.appendChild(makePill(cat.id, cat.name, cat.icon));
  }
}

function makePill(id, label, icon) {
  const btn = document.createElement("button");
  btn.className = "pill" + (id === state.activeCategory ? " active" : "");
  btn.dataset.id = id;
  btn.innerHTML = `<span>${icon}</span> ${label}`;
  btn.addEventListener("click", () => {
    setActivePill(id);
    if (state.searchTerm) {
      // Jumping to a category should drop any active search so the full section is visible.
      state.searchTerm = "";
      els.dirSearch.value = "";
      renderToolsGrid();
    }
    if (id === "all") {
      els.toolsGrid.scrollIntoView({ behavior: "smooth", block: "start" });
    } else {
      document.getElementById(`cat-${id}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  });
  return btn;
}

function setActivePill(id) {
  state.activeCategory = id;
  [...els.categoryPills.children].forEach(p => p.classList.toggle("active", p.dataset.id === id));
}

function searchFilteredTools(term) {
  return searchTools(term, OSINT_TOOLS_FLAT.length);
}

// With ~3.5k tools, rendering every card up front would put tens of thousands of
// nodes in the DOM and stall the page on mobile. Each category shows a preview and
// reveals the rest in batches on demand.
const CATEGORY_PREVIEW = 12;
const SEARCH_PAGE = 60;

/**
 * Grid that renders `initial` cards, plus a button that appends the rest in
 * batches of the same size.
 */
function buildCappedGrid(tools, initial) {
  const wrap = document.createElement("div");
  const grid = document.createElement("div");
  grid.className = "tools-grid-inner";
  wrap.appendChild(grid);

  let shown = 0;
  const appendBatch = n => {
    const frag = document.createDocumentFragment();
    const end = Math.min(shown + n, tools.length);
    for (let i = shown; i < end; i++) frag.appendChild(renderToolCard(tools[i]));
    grid.appendChild(frag);
    shown = end;
  };

  appendBatch(initial);
  if (tools.length <= initial) return wrap;

  const more = document.createElement("button");
  more.type = "button";
  more.className = "show-more-btn";
  const sync = () => {
    const left = tools.length - shown;
    if (left <= 0) { more.remove(); return; }
    more.textContent = `Show ${Math.min(left, initial)} more (${left} remaining)`;
  };
  more.addEventListener("click", () => { appendBatch(initial); sync(); });
  sync();
  wrap.appendChild(more);
  return wrap;
}

// Category pills act as a jump-menu over always-visible, categorized sections.
// Typing a search term switches to a flat, ranked results view instead.
function renderToolsGrid() {
  els.toolsGrid.innerHTML = "";
  disconnectSectionObserver();

  if (state.searchTerm) {
    const matches = searchFilteredTools(state.searchTerm);
    setActivePill("all");
    if (matches.length === 0) {
      // A dead end is unhelpful — hand the query to the concierge, which knows
      // workflows and (with a key) can reason beyond literal keyword matches.
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.innerHTML = `
        <p>No tools in the directory match "${escapeHtml(state.searchTerm)}".</p>
        <p class="empty-state-sub">Ask the concierge instead — it can suggest an approach
           even when no tool name matches.</p>`;
      const askBtn = document.createElement("button");
      askBtn.type = "button";
      askBtn.className = "empty-state-btn";
      askBtn.textContent = `Ask the concierge about "${state.searchTerm}"`;
      askBtn.addEventListener("click", () => {
        const q = state.searchTerm;
        pushUserMessage(q);
        handleUserQuery(q);
        els.chatMessages.scrollIntoView({ behavior: "smooth", block: "nearest" });
      });
      empty.appendChild(askBtn);
      els.toolsGrid.appendChild(empty);
      return;
    }
    const label = document.createElement("p");
    label.className = "results-label";
    label.textContent = `${matches.length} result${matches.length === 1 ? "" : "s"} for "${state.searchTerm}"`;
    els.toolsGrid.appendChild(label);
    els.toolsGrid.appendChild(buildCappedGrid(matches, SEARCH_PAGE));
    return;
  }

  for (const cat of OSINT_CATEGORIES) {
    const section = document.createElement("section");
    section.className = "category-section";
    section.id = `cat-${cat.id}`;

    const header = document.createElement("div");
    header.className = "category-section-header";
    header.innerHTML = `<span class="icon">${cat.icon}</span><h3>${escapeHtml(cat.name)}</h3><span class="count">${cat.tools.length} tools</span>`;
    section.appendChild(header);

    const tools = cat.tools.map(t => ({ ...t, category: cat.name, categoryId: cat.id, categoryIcon: cat.icon }));
    section.appendChild(buildCappedGrid(tools, CATEGORY_PREVIEW));
    els.toolsGrid.appendChild(section);
  }

  setupSectionObserver();
}

let sectionObserver = null;
let sectionBottomHandler = null;
let toolbarH = 190;

/**
 * The sticky toolbar's height depends on how many category pills wrap, which changes
 * with the category count and viewport. Measure it and drive both the CSS scroll
 * offset and the scroll-spy band off the real value instead of a magic number.
 */
function syncToolbarOffset() {
  const tb = document.querySelector(".directory-toolbar");
  const panel = document.querySelector(".directory-panel");
  if (!tb || !panel) return;

  // What matters is where the toolbar's *bottom* comes to rest once stuck, measured
  // from the top of whichever element is actually scrolling:
  //  - desktop: .directory-panel scrolls, and a sticky top:0 child stops at the
  //    panel's padding edge (not its border edge), so add the panel's padding-top.
  //  - mobile breakpoint: the panel is static and the document scrolls, with the
  //    toolbar pinned below the fixed topbar by its own CSS `top`.
  const panelScrolls = panel.scrollHeight > panel.clientHeight + 1;
  const stickyTop = panelScrolls
    ? parseFloat(getComputedStyle(panel).paddingTop) || 0
    : parseFloat(getComputedStyle(tb).top) || 0;

  toolbarH = Math.round(stickyTop + tb.getBoundingClientRect().height);
  document.documentElement.style.setProperty("--toolbar-h", `${toolbarH}px`);
}

function setupSectionObserver() {
  syncToolbarOffset();
  const sections = [...document.querySelectorAll(".category-section")];
  sectionObserver = new IntersectionObserver(
    entries => {
      const visible = entries.filter(e => e.isIntersecting);
      if (visible.length === 0) return;
      // Multiple sections can intersect the active band at once (a tall one ending, a short
      // one starting) — the current section is whichever has scrolled closest to the top edge
      // without going past it, i.e. the largest (least negative) top.
      visible.sort((a, b) => b.boundingClientRect.top - a.boundingClientRect.top);
      const id = visible[0].target.id.replace("cat-", "");
      setActivePill(id);
    },
    { rootMargin: `-${toolbarH + 12}px 0px -70% 0px`, threshold: 0 }
  );
  sections.forEach(s => sectionObserver.observe(s));

  // A short last section can never scroll its header up to the active band (there's no more
  // page below it to scroll through), so the observer alone would never highlight it. Force it
  // active once the user has scrolled to the bottom, on whichever container actually scrolls
  // (the bounded .directory-panel on desktop, or the document itself on the mobile breakpoint).
  const dirPanel = document.querySelector(".directory-panel");
  const lastId = OSINT_CATEGORIES[OSINT_CATEGORIES.length - 1].id;
  sectionBottomHandler = () => {
    const doc = document.documentElement;
    const atBottomPanel = dirPanel.scrollHeight - dirPanel.scrollTop - dirPanel.clientHeight < 4;
    const atBottomDoc = doc.scrollHeight - window.scrollY - doc.clientHeight < 4;
    if (atBottomPanel || atBottomDoc) setActivePill(lastId);
  };
  dirPanel.addEventListener("scroll", sectionBottomHandler);
  window.addEventListener("scroll", sectionBottomHandler);
}

function disconnectSectionObserver() {
  if (sectionObserver) {
    sectionObserver.disconnect();
    sectionObserver = null;
  }
  if (sectionBottomHandler) {
    document.querySelector(".directory-panel")?.removeEventListener("scroll", sectionBottomHandler);
    window.removeEventListener("scroll", sectionBottomHandler);
    sectionBottomHandler = null;
  }
}

function renderToolCard(tool) {
  const card = document.createElement("a");
  card.className = "tool-card";
  card.href = tool.url;
  card.target = "_blank";
  card.rel = "noopener noreferrer";
  // Imported entries carry their upstream heading; show it when there's no
  // description so the card still says something about what the tool is for.
  const sub = tool.desc
    ? `<p>${escapeHtml(tool.desc)}</p>`
    : tool.section
      ? `<p class="tool-section-hint">${escapeHtml(tool.section)}</p>`
      : "";
  card.innerHTML = `
    <div class="tool-card-top">
      <span class="tool-icon">${tool.categoryIcon || "🔗"}</span>
      <span class="tool-category">${escapeHtml(tool.category)}</span>
    </div>
    <h3>${escapeHtml(tool.name)}</h3>
    ${sub}
  `;
  return card;
}

function wireDirectory() {
  let debounce;
  els.dirSearch.addEventListener("input", e => {
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      state.searchTerm = e.target.value.trim();
      renderToolsGrid();
    }, 120);
  });

  // Pill wrapping — and so the sticky toolbar's height — changes with viewport width.
  let resizeDebounce;
  window.addEventListener("resize", () => {
    clearTimeout(resizeDebounce);
    resizeDebounce = setTimeout(() => {
      syncToolbarOffset();
      if (!state.searchTerm) {
        // Rebuild the observer so its band matches the new toolbar height.
        disconnectSectionObserver();
        setupSectionObserver();
      }
    }, 150);
  });
}

/* ---------------- Case board ---------------- */

const ENTITY_INK = {
  coordinates: "#22d3ee", name: "#ff3ea5", domain: "#4fd1c5", ipv4: "#a78bfa",
  email: "#f5a524", url: "#60a5fa", btc: "#fbbf24", eth: "#4ade80",
  username: "#f472b6", person: "#fb923c", phone: "#34d399", location: "#38bdf8",
  created: "#cbd5e1", avatar: "#e879f9"
};

/*
 * Connection strengths as line styles. Solid means the rule rests on an exact
 * shared identifier; dashed means a resemblance worth checking. Colour repeats
 * the distinction for anyone who cannot make out a dash pattern at this size.
 */
const LINK_STYLE = {
  confirmed: { ink: "#4ade80", width: 2.4, dash: "" },
  strong:    { ink: "#4fd1c5", width: 1.8, dash: "" },
  possible:  { ink: "#f5a524", width: 1.4, dash: "5 3" },
  weak:      { ink: "#94a3b8", width: 1, dash: "2 3" }
};

/**
 * Everything the run turned up, grouped by kind, each entry naming the tools
 * that produced it. The chart draws two kinds of edge: faint grey lines for
 * "came back from the same lookup", and coloured lines for connections the
 * correlator found between separate lookups, each with a stated reason. The
 * same connections are listed as text underneath, because a chord diagram is
 * unreadable on a phone and the reasons are the part that matters.
 */
function renderEntityBoard(board) {
  if (!board || !board.entities.length) return null;

  const el = document.createElement("div");
  el.className = "board-wrap";

  const conns = board.connections || [];
  // Endpoints of connections first, so a connection is never drawn to nowhere.
  const nodes = [...board.entities].sort((a, b) => (b.connected ? 1 : 0) - (a.connected ? 1 : 0)).slice(0, 24);
  const index = new Map(nodes.map((e, i) => [e.key, i]));
  const links = board.links.filter(l => index.has(l.a) && index.has(l.b));
  const drawn = conns.filter(c => c.b && index.has(c.a) && index.has(c.b));
  const ringed = new Set(conns.filter(c => !c.b).map(c => c.a));

  // Nodes on a circle, links as chords. At this scale that stays readable;
  // a force layout would only add motion and no information. The frame is wider
  // than it is tall so the labels either side have somewhere to go — at equal
  // width the longest ones ran off the edge.
  const W = 420, H = 300, R = 96, cx = W / 2, cy = H / 2;
  const at = i => {
    const a = (i / nodes.length) * Math.PI * 2 - Math.PI / 2;
    return { x: cx + Math.cos(a) * R, y: cy + Math.sin(a) * R, a };
  };
  const chord = (l, attrs) => {
    const p = at(index.get(l.a)), q = at(index.get(l.b));
    return `<line data-a="${index.get(l.a)}" data-b="${index.get(l.b)}" x1="${p.x.toFixed(1)}" y1="${p.y.toFixed(1)}" x2="${q.x.toFixed(1)}" y2="${q.y.toFixed(1)}" ${attrs}/>`;
  };

  const edgeSvg = links.map(l => chord(l,
    `stroke="var(--border)" stroke-width="${Math.min(2, 0.6 + l.count * 0.3).toFixed(1)}" opacity="0.6"`)).join("");
  const connSvg = drawn.map(c => {
    const st = LINK_STYLE[c.strength] || LINK_STYLE.weak;
    return `<g>${chord(c, `stroke="${st.ink}" stroke-width="${st.width}" stroke-dasharray="${st.dash}" opacity="0.95"`)}` +
      `<title>${escapeHtml(`${c.strength}: ${c.reason}`)}</title></g>`;
  }).join("");

  const nodeSvg = nodes.map((e, i) => {
    const p = at(i);
    const ink = ENTITY_INK[e.type] || "#94a3b8";
    const right = p.x >= cx;
    const label = truncate(e.value, 16);
    const r = 3 + Math.min(e.sources.length, 3);
    return `<g data-node="${i}" tabindex="0" role="button" aria-label="${escapeHtml(e.value)}">
      ${ringed.has(e.key) ? `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${(r + 2.5).toFixed(1)}"
        fill="none" stroke="${LINK_STYLE.confirmed.ink}" stroke-width="1.2"/>` : ""}
      <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${r.toFixed(1)}"
        fill="${ink}"><title>${escapeHtml(e.value)} — ${escapeHtml(e.sources.join(", "))}</title></circle>
      <text x="${(p.x + (right ? 8 : -8)).toFixed(1)}" y="${(p.y + 3).toFixed(1)}"
        text-anchor="${right ? "start" : "end"}" font-size="8" fill="var(--text-dim)"
        >${escapeHtml(label)}</text>
    </g>`;
  }).join("");

  const legend = `
    <div class="board-legend">
      <span><svg width="22" height="6"><line x1="0" y1="3" x2="22" y2="3" stroke="var(--border)" stroke-width="1.5"/></svg>same lookup</span>
      ${["confirmed", "strong", "possible", "weak"].map(s => `
        <span><svg width="22" height="6"><line x1="0" y1="3" x2="22" y2="3" stroke="${LINK_STYLE[s].ink}"
          stroke-width="${LINK_STYLE[s].width}" stroke-dasharray="${LINK_STYLE[s].dash}"/></svg>${s}</span>`).join("")}
    </div>`;

  const connList = conns.length ? `
    <div class="board-conns">
      <h4>Connections <span>${conns.length} — automatic, consistent with a link, not proof of one</span></h4>
      <ul>${conns.slice(0, 40).map(c => `
        <li>
          <span class="conn-strength conn-${escapeHtml(c.strength)}">${escapeHtml(c.strength)}</span>
          <span class="board-value">${escapeHtml(c.aValue)}${c.b ? ` ↔ ${escapeHtml(c.bValue)}` : ""}</span>
          <span class="board-src">${escapeHtml(c.reason)} · ${escapeHtml(c.sources.join(", "))}</span>
        </li>`).join("")}</ul>
    </div>` : "";

  const groups = (board.groups || groupBoardEntities(board.entities)).map(g => `
    <div class="board-group">
      <h4 style="color:${ENTITY_INK[g.type] || "#94a3b8"}">${escapeHtml(g.label)} <span>${g.items.length}</span></h4>
      <ul>${g.items.map(e => `
        <li>
          <span class="board-value">${escapeHtml(e.value)}</span>
          <span class="board-src">${escapeHtml(e.sources.join(", "))}</span>
        </li>`).join("")}</ul>
    </div>`).join("");

  el.innerHTML = `
    <div class="visual-title">🗂️ Case board — ${board.total} entit${board.total === 1 ? "y" : "ies"} found${conns.length ? `, ${conns.length} connection${conns.length === 1 ? "" : "s"}` : ""}</div>
    <div class="board-scroll">
      <svg class="board-svg" viewBox="0 0 ${W} ${H}" role="img"
        aria-label="Entities found, linked where they came back from the same lookup or where the correlator found a connection">
        ${edgeSvg}${connSvg}${nodeSvg}
      </svg>
    </div>
    ${legend}
    ${connList}
    <div class="graph-detail" aria-live="polite">Select a node to inspect its sources and shared results.</div>
    <div class="board-groups">${groups}</div>
    <p class="board-note">Each entry names the tool that produced it. Grey lines link entities that came
      back from the same lookup. Coloured lines are connections between separate lookups — an email
      matching a handle, a shared avatar or website, nearby coordinates — found by fixed rules, with the
      reason listed above. Common names and short handles match by chance, so treat every connection as a
      lead to verify. A ring marks an identifier reported independently by two or more tools.
      ${board.shown < board.total ? `Showing the ${board.shown} best-corroborated of ${board.total}.` : ""}</p>`;
  return el;
}

/* ---------------- Chat ---------------- */

/*
 * Runs one send, refusing a second while the first is anywhere in flight.
 * `state.run` alone is not enough: it is only set once the agent starts, and a
 * send first waits for the case to load and for attached images to be read, so
 * a second Enter or a suggestion click in that gap would start a second run on
 * the same history. The flag is taken synchronously, before any await.
 */
async function sendOnce(fn) {
  if (state.run || state.running || state.sending) return;
  state.sending = true;
  try {
    await fn();
  } finally {
    state.sending = false;
  }
}

function wireChat() {
  els.chatForm.addEventListener("submit", async e => {
    e.preventDefault();
    // One investigation at a time: a second send would interleave two runs in
    // one history. The text stays in the box for when this one finishes.
    await sendOnce(async () => {
      await state.caseLoaded;
      const text = els.chatInput.value.trim();
      if (!text && !state.attachedImages.length) return;
      els.chatInput.value = "";
      // Send can land before the file reads finish; wait, or the turn goes out
      // with the images shown in the transcript but absent from the request.
      await attachmentsReady();
      pushUserMessage(
        text || (state.attachedImages.length > 1 ? "(investigate these images)" : "(investigate this image)"),
        state.attachedImages
      );
      await handleUserQuery(text);
    });
  });

  els.stopBtn.addEventListener("click", () => {
    if (!state.run) return;
    els.stopBtn.disabled = true;
    els.stopBtn.textContent = "Stopping…";
    state.run.abort();
  });

  wireAttach();

  const reset = document.createElement("button");
  reset.type = "button";
  reset.className = "suggestion-chip";
  reset.textContent = "New case";
  reset.title = "Keep the visible transcript and start with fresh model context";
  reset.addEventListener("click", () => {
    if (state.running || state.sending) return;
    if ((state.attachedImages.length || els.chatInput.value.trim()) && !confirm("Clear the current draft and start a new case?")) return;
    clearAttachment();
    els.chatInput.value = "";
    state.agentHistory = [];
    state.sentImages = [];
    setInvestigationMetadata([]);
    Workspace.reset();
    resetCaseExtras();
    pushBotMessage("**New case** · Earlier messages and photos will stay on screen and won't be sent with this case.", []);
  });
  els.newCase = reset;
  document.getElementById("newCaseSlot").append(reset);
}

/* ---------------- Image attachment ---------------- */

function wireAttach() {
  els.attachBtn.addEventListener("click", () => els.attachInput.click());
  els.attachInput.addEventListener("change", e => {
    loadAttachments([...(e.target.files || [])]);
    els.attachInput.value = "";
  });
  els.attachRemove.addEventListener("click", clearAttachment);

  // Pasting a screenshot straight into the chat is the fastest path for image
  // tasks, and a paste can carry several at once.
  els.chatInput.addEventListener("paste", e => {
    const files = [...(e.clipboardData?.items || [])]
      .filter(i => i.type.startsWith("image/"))
      .map(i => i.getAsFile())
      .filter(Boolean);
    if (files.length) { e.preventDefault(); loadAttachments(files); }
  });

  // Dropping a set of photos onto the chat is the other natural way to do this.
  const panel = els.chatMessages.closest(".chat-panel") || els.chatMessages;
  panel.addEventListener("dragover", e => { e.preventDefault(); panel.classList.add("drag-over"); });
  panel.addEventListener("dragleave", () => panel.classList.remove("drag-over"));
  panel.addEventListener("drop", e => {
    e.preventDefault();
    panel.classList.remove("drag-over");
    const files = [...(e.dataTransfer?.files || [])].filter(f => f.type.startsWith("image/"));
    if (files.length) loadAttachments(files);
  });
}

/*
 * The Claude API refuses an image whose base64 is over 5 MB, and phone photos
 * often are. A larger photo is shrunk in the browser to fit rather than turned
 * away (see shrinkImage). Past MAX_SOURCE_BYTES a file is refused outright: a
 * browser decoding a photo that size can run out of memory on a phone.
 */
const API_IMAGE_B64 = 5 * 1024 * 1024;
const MAX_SOURCE_BYTES = 60 * 1024 * 1024;
/*
 * Attached images are re-sent with every turn of the investigation — unlike the
 * photos tools fetch, they are the subject and are never pruned away. Six at
 * roughly 1.5k tokens each is the point where that stops being free.
 */
const MAX_ATTACHMENTS = 6;

function loadAttachments(files) {
  const room = MAX_ATTACHMENTS - state.attachedImages.length;
  if (room <= 0) {
    pushBotMessage(`That's already ${MAX_ATTACHMENTS} images, which is the limit — every one is re-sent on ` +
      `every turn of the investigation. Remove one first, or send these and attach the rest after.`, []);
    return;
  }
  const accepted = [];
  for (const file of files.slice(0, room)) {
    if (!file.type.startsWith("image/")) continue;
    if (file.size > MAX_SOURCE_BYTES) {
      pushBotMessage(`**${escapeHtml(file.name || "That image")}** is ${(file.size / 1048576).toFixed(1)} MB — ` +
        `too large to open here. Export a smaller copy (under ${MAX_SOURCE_BYTES / 1048576} MB) and attach that.`, []);
      continue;
    }
    accepted.push(file);
  }
  if (files.length > room) {
    pushBotMessage(`Only took the first ${room} — the limit is ${MAX_ATTACHMENTS} images at a time.`, []);
  }
  accepted.forEach(loadAttachment);
}

function loadAttachment(file) {
  const entry = {
    media_type: file.type,
    data: null,
    name: file.name || "pasted image",
    url: null,
    metadata: null,
    ready: null      // resolves once the base64 is in `data`
  };
  state.attachedImages.push(entry);

  // EXIF must be read from the file itself — the vision API only sees pixels, so
  // without this the embedded GPS and capture time would be silently discarded.
  const metadataReady = extractImageMetadata(file).then(md => {
    entry.metadata = md;
    if (!state.attachedImages.includes(entry)) return;
    if (md) {
      const which = state.attachedImages.length > 1 ? ` in **${entry.name}**` : " in this image";
      pushBotMessage(`📷 **Metadata found${which}:**\n` + formatImageMetadata(md), []);
    }
  }).catch(() => { entry.metadata = null; });

  /*
   * Reading a file is asynchronous, and Send does not wait for the DOM — hitting
   * it straight after attaching used to send the turn with `data` still null on
   * every image. They were filtered out silently, so the user's own bubble showed
   * the photos while the agent was handed none and investigated the text alone.
   */
  const pixelsReady = new Promise(resolve => {
    const reader = new FileReader();
    reader.onload = async () => {
      let url = String(reader.result);
      if (url.length > API_IMAGE_B64) {
        const shrunk = await shrinkImage(url).catch(() => null);
        if (!shrunk) {
          pushBotMessage(`**${escapeHtml(entry.name)}** is ${(file.size / 1048576).toFixed(1)} MB and could not be ` +
            `shrunk to fit the 5 MB limit, so it wasn't attached. Export a smaller copy and attach that.`, []);
          const i = state.attachedImages.indexOf(entry);
          if (i >= 0) state.attachedImages.splice(i, 1);
          renderAttachments();
          resolve();
          return;
        }
        url = shrunk.url;
        entry.media_type = "image/jpeg";
        pushBotMessage(`Shrunk **${escapeHtml(entry.name)}** from ${(file.size / 1048576).toFixed(1)} MB to ` +
          `${(shrunk.bytes / 1048576).toFixed(1)} MB (${shrunk.width}×${shrunk.height}) to fit the 5 MB limit. ` +
          `Its embedded metadata was read from the original.`, []);
      }
      entry.url = url;
      entry.data = url.split(",")[1];   // strip the data: prefix; the API wants bare base64
      renderAttachments();
      resolve();
    };
    reader.onerror = () => {
      pushBotMessage(`**${escapeHtml(entry.name)}** could not be read, so it wasn't attached.`, []);
      const i = state.attachedImages.indexOf(entry);
      if (i >= 0) state.attachedImages.splice(i, 1);
      renderAttachments();
      resolve();
    };
    reader.readAsDataURL(file);
  });
  entry.ready = Promise.all([metadataReady, pixelsReady]);
}

/*
 * Re-encodes a photo as JPEG small enough for the API. It starts at a long edge
 * of 3000 px — past what the model's vision uses, so a shop sign or a plate of
 * text stays as legible as the original to it — and steps quality, then size,
 * down only until it fits. EXIF does not survive a canvas, which is why the
 * metadata is read from the original file first (loadAttachment).
 */
async function shrinkImage(dataUrl) {
  const img = new Image();
  img.src = dataUrl;
  await img.decode();
  const longEdge = Math.max(img.naturalWidth, img.naturalHeight);
  for (const edge of [3000, 2400, 2000, 1600]) {
    const k = Math.min(1, edge / longEdge);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * k));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * k));
    const g = canvas.getContext("2d");
    g.fillStyle = "white";   // a transparent PNG would otherwise turn black in JPEG
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.drawImage(img, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.92, 0.85, 0.75]) {
      const url = canvas.toDataURL("image/jpeg", quality);
      if (url.length <= API_IMAGE_B64) {
        return { url, width: canvas.width, height: canvas.height, bytes: Math.round(url.split(",")[1].length * 3 / 4) };
      }
    }
  }
  return null;
}

/** Waits for every in-flight file read, so a fast Send still carries the images. */
function attachmentsReady() {
  return Promise.all(state.attachedImages.map(i => i.ready).filter(Boolean));
}

/** The thumbnail strip, rebuilt from state so removal cannot desync it. */
function renderAttachments() {
  const imgs = state.attachedImages;
  els.attachPreview.hidden = imgs.length === 0;
  els.attachName.textContent = imgs.length === 1
    ? imgs[0].name
    : `${imgs.length} images — the agent sees them numbered 1–${imgs.length}`;

  els.attachStrip.innerHTML = "";
  imgs.forEach((img, i) => {
    const cell = document.createElement("div");
    cell.className = "attach-cell";
    cell.innerHTML =
      `<img class="attach-thumb" src="${img.url || ""}" alt="${escapeHtml(img.name)}" />` +
      `<span class="attach-idx">${i + 1}</span>` +
      `<button type="button" class="attach-drop" aria-label="Remove ${escapeHtml(img.name)}">✕</button>`;
    cell.querySelector(".attach-drop").addEventListener("click", () => {
      state.attachedImages.splice(i, 1);
      renderAttachments();
    });
    els.attachStrip.appendChild(cell);
  });
}

function clearAttachment() {
  state.attachedImages = [];
  renderAttachments();
}

async function handleUserQuery(text) {
  const images = state.attachedImages.filter(i => i.data);

  // In AI mode every turn goes to the agent. Routing only "investigate"-shaped
  // messages there used to drop follow-ups into a chat path that had no tools at
  // all, so "it's my own number" or "you do it" got a toolless answer that claimed
  // it couldn't run anything — while the tools sat right there unused.
  await state.ready;
  if (state.engine === "chatgpt" && !Proxy.localChat) {
    pushBotMessage("ChatGPT needs the local Aware server. Run **npm run local** and open **http://127.0.0.1:3000**. " +
      "You can also select Claude or local lookups in **AI settings**. No message was sent to an AI provider.", []);
    if (images.length) return;
  }
  if (aiEnabled()) {
    if (state.running) {
      pushBotMessage("An investigation is still running. Please resend that message when it finishes.", []);
      return;
    }
    // Keep a copy: the composer is cleared on send, but annotate_image draws over
    // these later in the run.
    if (images.length) state.sentImages = images;
    clearAttachment();
    state.running = els.newCase.disabled = true;
    Workspace.busy(true);
    try {
      await runAgentTask(text, images);
    } finally {
      state.running = els.newCase.disabled = false;
      Workspace.busy(false);
    }
    return;
  }

  if (images.length || looksLikeInvestigation(text)) {
    clearAttachment();
    pushBotMessage(
      "For AI investigations, choose ChatGPT on your computer or Claude with an API key in **AI settings**. " +
      "Here are the available directory and lookup results:",
      []
    );
    // Fall through — direct lookups and tool matching still work and are worth having.
  }

  const targets = extractTargets(text);
  if (targets.length > 0) {
    const loadingId = pushBotMessage(
      `⚡ Running live lookups on ${targets.map(t => t.value).join(", ")}…`,
      [],
      true
    );
    try {
      const results = await runLiveLookups(text, state.liveKeys);
      replaceMessageRaw(loadingId, renderLiveBubble(results));
    } catch (err) {
      replaceMessage(loadingId, `Live lookup failed unexpectedly (${err.message}).`, []);
    }
  }

  const local = buildLocalResponse(text);
  pushBotMessage(local.text, local.toolCards);
}

// Deliberately narrow: verbs that mean "go and do this for me". Generic words like
// "trace" or "profile" are left out — they collide with the built-in workflows
// ("Trace a username"), which are the better answer when there's no key.
const INVESTIGATE_RE = /\b(investigate|look into|dig into|find out (about|who|where)|run a (check|report) on|recon)\b/i;

function looksLikeInvestigation(text) {
  return INVESTIGATE_RE.test(text || "");
}

/**
 * EXIF is fact the model cannot see for itself — vision gets pixels, not headers.
 * Stating it in the task keeps the agent from having to guess at what it already
 * has, while the wording keeps it treating the values as evidence, not proof.
 */
function buildAgentTask(text, images) {
  const n = images.length;
  const base = text || (n
    ? (n > 1
      ? `Investigate these ${n} images: work out where they were taken and anything else verifiable. ` +
        `Say whether they show the same place, and use each one to check the others.`
      : "Investigate this image: work out where it was taken and anything else verifiable.")
    : "");
  if (!n) return base;

  const roll = images.map((img, i) => `Image ${i + 1}: ${img.name}`).join("\n");
  // Metadata is per file, so it has to be labelled per image or the agent cannot
  // tell which photo a GPS fix belongs to.
  const meta = images
    .map((img, i) => img.metadata
      ? `--- EXIF read from Image ${i + 1} (${img.name}) — the file itself; you cannot see this in the pixels ---\n` +
        `${formatImageMetadata(img.metadata)}`
      : `--- Image ${i + 1} (${img.name}): no EXIF metadata present ---`)
    .join("\n\n");

  return `${base}\n\nAttached, in order:\n${roll}\n\n${meta}\n--- end metadata ---`;
}

async function runAgentTask(text, images) {
  // The image_metadata tool reads from here, so its numbering matches the
  // numbering the agent is given in the task text.
  if (typeof setInvestigationMetadata === "function") setInvestigationMetadata(state.sentImages);

  const kind = images.length ? "image" : "lookup";
  const trace = createTraceBubble(kind);
  const run = new AbortController();
  setRunning(run);
  try {
    await runInvestigation({
      engine: state.engine,
      depth: state.depth,
      autoScene: state.autoScene,
      apiKey: state.engine === "claude" ? state.apiKey : "",
      model: state.engine === "ollama" ? state.ollama : state.engine === "claude" ? state.model : "chatgpt",
      // Routing to a worker only makes sense when the chosen model is bigger
      // than the worker; picking Haiku and then "routing" to Haiku is a no-op.
      workerModel: state.engine === "claude" && state.routing === "on" && state.model !== WORKER_MODEL ? WORKER_MODEL : null,
      task: withCaseNotes(buildAgentTask(text, images) + (Tables.description() ? "\nAttached dataset: " + Tables.description() : "") +
        (state.autonomous ? AUTONOMOUS_NOTE : "")),
      images: images.map(i => ({ media_type: i.media_type, data: i.data, name: i.name })),
      liveKeys: state.liveKeys,
      onEvent: ev => trace.push(ev),
      history: state.agentHistory,
      entities: caseEntityLog(),
      onManualRequest: req => state.autonomous ? trace.skipManual(req) : trace.requestManual(req),
      onVisual: spec => trace.showVisual(spec),
      signal: run.signal
    });
  } catch (err) {
    trace.push({ type: "error", text: err.message || String(err) });
    setRunning(null);
    trace.finish(false);
    return;
  }
  setRunning(null);
  trace.finish();
}

/*
 * Autonomous mode: the user has asked not to be stopped for anything. A manual
 * hand-off (a site with no API, reverse image search) is answered at once as
 * skipped rather than waiting on a card, and the model is told up front, so it
 * plans around what it can run and lists the skipped checks for later.
 */
const AUTONOMOUS_NOTE = "\n\n[Autonomous mode: the user will not answer during this run. Work only with what you " +
  "can look up yourself and do not wait on them. request_manual_lookup and reverse_image_search are skipped " +
  "automatically — still use request_manual_lookup for a check that matters, so its exact link is recorded. End the " +
  "report with a short \"Needs checking by hand\" list of those checks and their links, if any.]";

/** Swaps Send for Stop while a run is going. */
function setRunning(run) {
  state.run = run;
  els.sendBtn.hidden = !!run;
  els.stopBtn.hidden = !run;
  els.stopBtn.disabled = false;
  els.stopBtn.textContent = "■ Stop";
}

/* ---------------- Run progress and time estimate ---------------- */

/*
 * How long a run will take is mostly how many steps it needs times how long a
 * step takes. Step time is measured live from this run. Step count cannot be
 * known in advance, so it starts from a typical figure for the kind of task —
 * photo geolocations verify candidates and run long, lookups do not — and is
 * replaced by the median of this browser's own recent runs once there are a
 * few. Shown as a range, because lookups vary by tens of seconds and a precise
 * countdown would be a promise the run cannot keep.
 */
const RUN_STEPS_KEY = "aware_run_steps";
const TYPICAL_STEPS = { image: 18, lookup: 8 };
const TYPICAL_STEP_MS = 12000;

function pastRunSteps() {
  try { return JSON.parse(localStorage.getItem(RUN_STEPS_KEY) || "{}"); } catch { return {}; }
}

function expectedSteps(kind) {
  const seen = (pastRunSteps()[kind] || []).slice().sort((a, b) => a - b);
  return seen.length >= 3 ? seen[Math.floor(seen.length / 2)] : TYPICAL_STEPS[kind];
}

function recordRunSteps(kind, steps) {
  try {
    const all = pastRunSteps();
    all[kind] = [...(all[kind] || []), steps].slice(-10);
    localStorage.setItem(RUN_STEPS_KEY, JSON.stringify(all));
  } catch { /* private mode: the estimate just stays on the typical figure */ }
}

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

const PHASE_LABEL = {
  planning: "Planning",
  thinking: "Reading results",
  lookups: "Running lookups",
  writing: "Writing the report",
  waiting: "Waiting for you"
};

/** The status strip at the top of a trace: phase, step, elapsed, cost, time left. */
function createProgress(root, kind) {
  root.innerHTML =
    `<div class="progress-line"><span class="progress-phase">🔎 Starting…</span></div>` +
    `<div class="progress-meta"></div>` +
    `<div class="progress-bar"><span></span></div>`;
  const phaseEl = root.querySelector(".progress-phase");
  const metaEl = root.querySelector(".progress-meta");
  const barEl = root.querySelector(".progress-bar span");

  const started = Date.now();
  let step = 0, phase = "planning", detail = "", cost = 0;
  let expected = expectedSteps(kind);
  // Time spent waiting on the user is not step time, or one slow paste would
  // inflate every later estimate.
  let pausedMs = 0, pausedAt = null, ended = null;

  const activeMs = () => (ended || Date.now()) - started - pausedMs -
    (pausedAt ? (ended || Date.now()) - pausedAt : 0);

  const render = () => {
    const label = PHASE_LABEL[phase] || phase;
    phaseEl.textContent = `${phase === "waiting" ? "⏸" : "🔎"} ${label}${detail ? `: ${detail}` : ""}`;
    if (ended) return;
    if (step >= expected - 1 && phase !== "writing") expected = step + 2;
    const perStep = step > 0 ? activeMs() / step : TYPICAL_STEP_MS;
    const left = phase === "writing" ? perStep : Math.max(1, expected - step) * perStep;
    const eta = phase === "waiting" ? "paused" : fmtRemaining(left);
    metaEl.textContent =
      `Step ${step + 1} · ⏱ ${fmtClock(Date.now() - started)}` +
      (cost ? ` · ~${fmtMoney(cost)} so far` : "") + ` · ${eta}`;
    barEl.style.width = `${Math.min(95, ((step + (phase === "writing" ? 0.8 : 0.3)) / expected) * 100)}%`;
  };
  const ticker = setInterval(render, 1000);
  render();

  return {
    update(ev) {
      if (ev.type === "progress") {
        step = ev.step;
        phase = ev.phase;
        detail = ev.phase === "lookups" && ev.tools?.length
          ? `${ev.tools.length} — ${[...new Set(ev.tools)].slice(0, 3).join(", ")}${ev.tools.length > 3 ? "…" : ""}`
          : "";
      } else if (ev.type === "usage" && ev.running != null) {
        cost = ev.running;
      }
      render();
    },
    waiting(on) {
      if (on && !pausedAt) { pausedAt = Date.now(); phase = "waiting"; detail = ""; }
      if (!on && pausedAt) { pausedMs += Date.now() - pausedAt; pausedAt = null; phase = "lookups"; }
      render();
    },
    finish(outcome) {
      if (pausedAt) this.waiting(false);
      ended = Date.now();
      clearInterval(ticker);
      if (outcome === "done") recordRunSteps(kind, step + 1);
      const sum = progressSummary(outcome, step + 1, ended - started, cost);
      phaseEl.textContent = sum.word;
      metaEl.textContent = sum.meta;
      barEl.style.width = outcome === "done" ? "100%" : barEl.style.width;
      root.classList.add(`progress-${outcome}`);
    }
  };
}

const OUTCOME_WORD = {
  done: "✅ Investigation complete",
  stopped: "⏹ Stopped",
  error: "⚠️ Ended with an error",
  interrupted: "⚠️ Interrupted by a page reload — say continue to resume"
};

/** The final status line of a run, shared by a live finish and a restored trace. */
function progressSummary(outcome, steps, ms, cost) {
  return {
    word: OUTCOME_WORD[outcome] || OUTCOME_WORD.done,
    meta: `${steps} step${steps === 1 ? "" : "s"}` + (ms != null && ms >= 0 ? ` · ⏱ ${fmtClock(ms)}` : "") +
      (cost ? ` · ~${fmtMoney(cost)}` : "")
  };
}

/*
 * A trace redrawn from a saved case shows only the status line it finished
 * with. It has no ticker: a run replayed from storage is not running, and a
 * clock counting up from its start would say otherwise.
 */
function replayProgress(root) {
  root.innerHTML =
    `<div class="progress-line"><span class="progress-phase">🔎 Investigation</span></div>` +
    `<div class="progress-bar"><span style="width:100%"></span></div>`;
  return {
    update() {}, waiting() {},
    finish(outcome) {
      root.querySelector(".progress-phase").textContent = OUTCOME_WORD[outcome] || OUTCOME_WORD.done;
      if (outcome !== "done") root.querySelector(".progress-bar span").style.width = "60%";
      root.classList.add(`progress-${outcome}`);
    }
  };
}

/**
 * A live-updating bubble showing each step the agent takes. Every event is
 * also written to the Workspace journal, which is what a saved case replays;
 * a bubble created during that replay draws without a running clock.
 */
function createTraceBubble(kind = "lookup") {
  Workspace.record({type:"start"});
  const id = `msg-${++msgCounter}`;
  const wrap = document.createElement("div");
  wrap.className = "msg msg-bot msg-trace";
  wrap.id = id;
  wrap.innerHTML = `<div class="trace-status"></div><div class="trace-steps"></div>`;
  els.chatMessages.appendChild(wrap);
  scrollChatToBottom();

  const steps = wrap.querySelector(".trace-steps");
  const clueTables = new Map();
  const status = wrap.querySelector(".trace-status");
  const progress = Workspace.replaying() ? replayProgress(status) : createProgress(status, kind);
  const meter = document.createElement("span");
  meter.className = "call-count";
  status.after(meter);
  let boardNode = null;
  let outcome = "done";
  const openCards = new Set();

  const add = html => {
    const d = document.createElement("div");
    d.className = "trace-step";
    d.innerHTML = html;
    steps.appendChild(d);
    scrollChatToBottom();
  };

  return {
    push(ev) {
      progress.update(ev);
      if (ev.type === "thinking") return;
      Workspace.record(ev);
      switch (ev.type) {
        case "budget":
          meter.textContent = ev.used + " / " + ev.limit + " calls";
          break;
        case "stopped":
          outcome = "stopped";
          // A handoff card left open would invite a paste that goes nowhere.
          for (const close of openCards) close();
          add(`<div class="trace-retry">⏹ Stopped by you. Everything found so far is kept above and ` +
            `nothing more is billed. Say <strong>continue</strong> to resume from here.</div>`);
          break;
        case "interrupted":
          outcome = "interrupted";
          add(`<div class="trace-retry">⚠️ Interrupted by a page reload. Everything found up to the last save is ` +
            `kept above. Say <strong>continue</strong> to resume from here.</div>`);
          break;
          break;
        case "tool_call":
          // The handoff renders its own card right below with the same details —
          // dumping the raw JSON too is just noise.
          if (ev.name === "request_manual_lookup") break;
          add(`<div class="trace-tool">⚙️ <strong>${escapeHtml(ev.name)}</strong> <code>${escapeHtml(truncate(JSON.stringify(ev.input), 140))}</code></div>`);
          break;
        case "tool_result": {
          // A restored result carries only the count of its photos, not the photos.
          const nImg = ev.images?.length || ev.imageCount || 0;
          add(`<div class="trace-result ${ev.ok ? "ok" : "err"}">${ev.ok ? "✓" : "✗"} ` +
            (nImg
              ? `<span class="trace-imgs">🖼️ ${nImg} photo${nImg === 1 ? "" : "s"} shown to the model</span> `
              : "") +
            `${mdLiteToHtml(truncate(ev.text, 400))}</div>`);
          break;
        }
        case "text":
          add(`<div class="trace-text">${mdLiteToHtml(ev.text)}</div>`);
          break;
        case "refusal":
          add(`<div class="trace-result err">Declined: ${escapeHtml(ev.text)}</div>`);
          break;
        case "usage": {
          // Per-step, folded away by default — the total is what matters, but the
          // breakdown is what shows whether a step was cheap because it was routed
          // to a smaller model or because the cache was warm.
          const u = ev.usage || {};
          const bits = [
            `${(u.input_tokens || 0).toLocaleString()} in`,
            `${(u.output_tokens || 0).toLocaleString()} out`,
            u.cache_read_input_tokens ? `${u.cache_read_input_tokens.toLocaleString()} cached` : null,
            ev.stepCost != null ? fmtMoney(ev.stepCost) : null
          ].filter(Boolean).join(" · ");
          add(`<div class="trace-usage">▪ ${escapeHtml(ev.model)} — ${bits}</div>`);
          break;
        }
        case "entities": {
          // The board is re-sent after every batch. Replace the previous one and
          // move it to the end of the trace, so there is only ever one board and
          // it sits under the latest step.
          const node = renderEntityBoard(ev.board);
          if (node) {
            // The board is re-sent after every batch; keep one, under the latest step.
            if (boardNode) boardNode.remove();
            boardNode = node;
            steps.appendChild(node);
            Workspace.diagram(node, "Evidence graph");
            scrollChatToBottom();
          }
          break;
        }
        case "cost": {
          const c = ev.summary;
          const rows = c.perModel.length > 1
            ? `<ul class="cost-models">${c.perModel.map(m =>
                `<li><strong>${escapeHtml(m.model)}</strong> — ${m.steps} step${m.steps === 1 ? "" : "s"}, ` +
                `${(m.in + m.out).toLocaleString()} tokens, ${fmtMoney(m.cost)}</li>`).join("")}</ul>`
            : "";
          add(
            `<div class="trace-cost">` +
            `<div class="cost-head">${c.steps} model call${c.steps === 1 ? "" : "s"} · ` +
            `<strong>${c.priced ? `~${fmtMoney(c.cost)}` : "cost unknown"}</strong></div>` +
            `<div class="cost-detail">` +
            `${c.input.toLocaleString()} input · ${c.output.toLocaleString()} output` +
            (c.cacheRead ? ` · ${c.cacheRead.toLocaleString()} read from cache` : "") +
            (c.cacheWrite ? ` · ${c.cacheWrite.toLocaleString()} written to cache` : "") +
            `</div>` +
            // Output tokens are paid fresh every step and never cache, so how many
            // lookups rode along per step is what separates a cheap run from a dear
            // one. A ratio near 1 means the agent asked one question at a time.
            (c.toolSteps
              ? `<div class="cost-detail">${c.toolCalls} tool call${c.toolCalls === 1 ? "" : "s"} over ` +
                `${c.toolSteps} step${c.toolSteps === 1 ? "" : "s"} — ` +
                `<strong>${(c.toolCalls / c.toolSteps).toFixed(1)} per step</strong>` +
                (c.toolCalls / c.toolSteps < 1.5 && c.toolCalls > 2
                  ? ` (low — independent lookups are not being batched)` : "") +
                `</div>`
              : "") +
            `${rows}` +
            (c.priced
              ? `<div class="cost-note">Estimate at Anthropic's list API rates — your actual bill is authoritative.</div>`
              : `<div class="cost-note">No rate on file for ${c.unpriced.map(escapeHtml).join(", ")}, so this run is unpriced.</div>`) +
            `</div>`
          );
          break;
        }
        case "retry":
          add(`<div class="trace-retry">↻ ${escapeHtml(ev.text)}</div>`);
          break;
        case "error":
          outcome = "error";
          add(`<div class="trace-result err">Error: ${escapeHtml(ev.text)}</div>`);
          break;
      }
    },
    /** Renders an agent-produced visual into the trace. Returns false if it can't. */
    showVisual(spec, replay = false) {
      let node = null;
      if (spec.type === "clues") {
        node = clueTables.get(spec.image) || document.createElement("section");
        node.className = "scene-evidence";
        const title = document.createElement("strong");
        title.textContent = "Image " + spec.image + " · Evidence";
        node.replaceChildren(title);
        for (const row of spec.rows) {
          const item = document.createElement("details");
          const summary = document.createElement("summary");
          summary.textContent = row.label + " — " + row.observation;
          item.append(summary);
          for (const [label, value] of [["Interpretation", row.interpretation], ["Check", row.check]]) {
            const p = document.createElement("p");
            const b = document.createElement("b");
            b.textContent = label + " · ";
            p.append(b, value);
            item.append(p);
          }
          node.append(item);
        }
        clueTables.set(spec.image, node);
      }
      if (spec.type === "crop") {
        node = document.createElement("details");
        node.className = "scene-crop";
        node.open = true;
        const summary = document.createElement("summary");
        summary.textContent = spec.title;
        const img = document.createElement("img");
        img.alt = spec.title;
        img.src = "data:image/jpeg;base64," + spec.data;
        node.append(summary, img);
      }
      if (spec.type === "annotations") node = renderAnnotations(spec.regions, spec.image || 1);
      else if (spec.type === "triangulation") node = renderTriangulation(spec, replay);
      if (!node) return false;
      if (!node.isConnected) steps.appendChild(node);
      Workspace.record({type:"visual", spec});
      Workspace.diagram(node, spec.title || ({annotations:"Annotated photo", clues:"Scene evidence", triangulation:"Location diagram"})[spec.type]);
      scrollChatToBottom();
      return true;
    },

    /**
     * Approach A, the human-in-the-loop handoff: for tools the agent can't call,
     * it hands over a prefilled link and waits. Resolves with what the user pastes
     * (or {skipped:true}), which the agent receives as the tool's result.
     */
    /** Autonomous mode: shows the hand-off as skipped and answers it at once. */
    skipManual(req) {
      Workspace.record({type:"manual", text:"Skipped (autonomous): " + (req.why || req.tool_name || "")});
      const card = document.createElement("div");
      card.className = "manual-request resolved";
      card.innerHTML = manualCardHead(req).replace("🙋 Your turn — I can't query", "⏭ Skipped (autonomous mode) — can't query") +
        `<div class="manual-why">Not waiting on you: listed in the report to check by hand later.</div>`;
      steps.appendChild(card);
      scrollChatToBottom();
      return Promise.resolve({ skipped: true,
        note: "autonomous mode is on — the user asked not to be interrupted, so list it under \"Needs checking by hand\"" });
    },

    requestManual(req) {
      progress.waiting(true);
      Workspace.record({type:"manual", text:req.why});
      return new Promise(resolve => {
        const card = document.createElement("div");
        card.className = "manual-request";
        card.innerHTML = manualCardHead(req);
        const ta = document.createElement("textarea");
        ta.className = "manual-input";
        ta.rows = 4;
        ta.placeholder = "Paste what you found here, then Submit…";

        const actions = document.createElement("div");
        actions.className = "manual-actions";
        const submit = document.createElement("button");
        submit.type = "button";
        submit.className = "btn-primary";
        submit.textContent = "Submit results";
        const skip = document.createElement("button");
        skip.type = "button";
        skip.className = "btn-secondary";
        skip.textContent = "Skip this";

        const done = value => {
          openCards.delete(close);
          ta.disabled = submit.disabled = skip.disabled = true;
          card.classList.add("resolved");
          progress.waiting(false);
          resolve(value);
        };
        const close = () => done({ skipped: true });
        openCards.add(close);
        submit.addEventListener("click", () => {
          const text = ta.value.trim();
          if (!text) { ta.focus(); return; }
          done({ text });
        });
        skip.addEventListener("click", () => done({ skipped: true }));
        // Ctrl/Cmd+Enter submits, since pasted results are often multi-line.
        ta.addEventListener("keydown", e => {
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") submit.click();
        });

        actions.append(skip, submit);
        card.append(ta, actions);
        steps.appendChild(card);
        scrollChatToBottom();
        ta.focus();
      });
    },
    finish(ok = true) {
      if (!ok && outcome === "done") outcome = "error";
      Workspace.record({type:"finish", ok, outcome});
      progress.finish(outcome);
      scrollChatToBottom();
    }
  };
}

/** The head of a handoff card: what to open and what to copy back. */
function manualCardHead(req) {
  // A multi-engine handoff (reverse image search) opens several tools in one
  // card; the single-link form stays as it was.
  const linkBlock = req.multi && req.links?.length
    ? `<div class="manual-links">${req.links.map(l => `
        <a class="manual-open manual-open-multi" href="${escapeHtml(l.url)}" target="_blank" rel="noopener noreferrer">
          ${escapeHtml(l.name)} ↗
        </a>${l.note ? `<span class="manual-link-note">${escapeHtml(l.note)}</span>` : ""}`).join("")}</div>`
    : req.url
      ? `<a class="manual-open" href="${escapeHtml(req.url)}" target="_blank" rel="noopener noreferrer">
          Open ${escapeHtml(req.tool_name)} ↗
        </a>`
      : "";
  return `
    <div class="manual-head">🙋 Your turn — I can't query ${req.multi ? "these" : "this one"} directly</div>
    <div class="manual-tool">${escapeHtml(req.tool_name)}${
      req.subject ? ` <span class="manual-subject">${escapeHtml(req.subject)}</span>` : ""}</div>
    ${req.why ? `<div class="manual-why">${escapeHtml(req.why)}</div>` : ""}
    ${linkBlock}
    <div class="manual-copy"><strong>Copy back:</strong> ${escapeHtml(req.what_to_copy)}</div>
  `;
}

/* ---------------- Agent visual output ---------------- */

const ANNO_COLORS = {
  sign: "#f5a524", landmark: "#4fd1c5", vehicle: "#a78bfa",
  shadow: "#fbbf24", terrain: "#4ade80", person: "#94a3b8", other: "#60a5fa"
};

/**
 * One attached photo with the agent's labelled boxes drawn over it. `index` is
 * 1-based, matching the numbering the agent is given in the task text, and the
 * images are the ones sent with the turn — they are cleared from the composer on
 * send, so the copy kept for this render is the one that matters.
 */
function renderAnnotations(regions, index = 1) {
  const shot = (state.sentImages || [])[Math.max(0, Math.min(index - 1, (state.sentImages || []).length - 1))];
  if (!shot || !shot.url) return null;
  const many = (state.sentImages || []).length > 1;
  const el = document.createElement("div");
  el.className = "anno-wrap";
  el.innerHTML = `
    <div class="visual-title">🖼️ Details this rests on${many ? ` — Image ${index}: ${escapeHtml(shot.name)}` : ""}</div>
    <div class="anno-frame">
      <img class="anno-img" src="${shot.url}" alt="Annotated evidence" />
      <svg class="anno-svg" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        ${regions.map((r, i) => {
          const c = ANNO_COLORS[r.category] || ANNO_COLORS.other;
          return `<rect x="${r.x * 100}" y="${r.y * 100}" width="${r.w * 100}" height="${r.h * 100}"
                    fill="${c}22" stroke="${c}" stroke-width="0.5" vector-effect="non-scaling-stroke" rx="0.5"/>
                  <circle cx="${r.x * 100 + 2.2}" cy="${r.y * 100 + 2.6}" r="2.2" fill="${c}"/>
                  <text x="${r.x * 100 + 2.2}" y="${r.y * 100 + 3.4}" font-size="3" font-weight="700"
                    text-anchor="middle" fill="#0b0f14">${i + 1}</text>`;
        }).join("")}
      </svg>
    </div>
    <ol class="anno-legend">
      ${regions.map(r => {
        const c = ANNO_COLORS[r.category] || ANNO_COLORS.other;
        return `<li><span class="anno-dot" style="background:${c}"></span>
          <strong>${escapeHtml(r.label)}</strong>${r.note ? ` — ${escapeHtml(r.note)}` : ""}</li>`;
      }).join("")}
    </ol>`;
  return el;
}

/* ---------------- Plan view: annotated aerial imagery ---------------- */

/*
 * Web Mercator, the projection every slippy-map tile is cut to. World pixel
 * coordinates at zoom z run 0..256*2^z; a tile is the 256px square at
 * (floor(x/256), floor(y/256)), which is what /api/tile serves.
 */
const TILE_PX = 256;
const PLAN_W = 680, PLAN_H = 460;
const PLAN_MAX_Z = 18;      // ~0.5 m/px — tighter than this and a single point fills the frame
const PLAN_MAX_TILES = 30;

const lonToWorldX = (lon, z) => (lon + 180) / 360 * TILE_PX * 2 ** z;
const latToWorldY = (lat, z) => {
  const s = Math.sin(Math.max(-85.05, Math.min(85.05, lat)) * Math.PI / 180);
  return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * TILE_PX * 2 ** z;
};
const worldXToLon = (x, z) => x / (TILE_PX * 2 ** z) * 360 - 180;
const worldYToLat = (y, z) => {
  const n = Math.PI - 2 * Math.PI * y / (TILE_PX * 2 ** z);
  return 180 / Math.PI * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
};

const D2R = Math.PI / 180, R2D = 180 / Math.PI, EARTH_R = 6371000;

function planDistance(a, b) {
  const φ1 = a.lat * D2R, φ2 = b.lat * D2R;
  const Δφ = (b.lat - a.lat) * D2R, Δλ = (b.lon - a.lon) * D2R;
  const h = Math.sin(Δφ / 2) ** 2 + Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) ** 2;
  return 2 * EARTH_R * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}
function planBearing(a, b) {
  const φ1 = a.lat * D2R, φ2 = b.lat * D2R, Δλ = (b.lon - a.lon) * D2R;
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  return (Math.atan2(y, x) * R2D + 360) % 360;
}
function planDestination(lat, lon, brgDeg, distM) {
  const φ1 = lat * D2R, λ1 = lon * D2R, θ = brgDeg * D2R, δ = distM / EARTH_R;
  const φ2 = Math.asin(Math.sin(φ1) * Math.cos(δ) + Math.cos(φ1) * Math.sin(δ) * Math.cos(θ));
  const λ2 = λ1 + Math.atan2(Math.sin(θ) * Math.sin(δ) * Math.cos(φ1),
                             Math.cos(δ) - Math.sin(φ1) * Math.sin(φ2));
  return { lat: φ2 * R2D, lon: ((λ2 * R2D + 540) % 360) - 180 };
}
const fmtMetres = m => m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(2)} km`;
const fmtDeg = d => `${d.toFixed(0)}°`;
/** Decimal degrees with a hemisphere letter, the way a map margin writes them. */
const fmtLat = v => `${Math.abs(v).toFixed(5)}° ${v >= 0 ? "N" : "S"}`;
const fmtLon = v => `${Math.abs(v).toFixed(5)}° ${v >= 0 ? "E" : "W"}`;

/** Largest zoom at which every point still sits inside the frame with a margin. */
function chooseZoom(pts) {
  const lats = pts.map(p => p.lat), lons = pts.map(p => p.lon);
  const [minLat, maxLat] = [Math.min(...lats), Math.max(...lats)];
  const [minLon, maxLon] = [Math.min(...lons), Math.max(...lons)];
  for (let z = PLAN_MAX_Z; z >= 1; z--) {
    const w = lonToWorldX(maxLon, z) - lonToWorldX(minLon, z);
    const h = latToWorldY(minLat, z) - latToWorldY(maxLat, z);
    if (w <= PLAN_W * 0.74 && h <= PLAN_H * 0.74) return z;
  }
  return 1;
}

/*
 * Text over aerial imagery is unreadable without a halo — the backdrop is
 * arbitrary. paint-order:stroke draws the outline *under* the glyph, so a fat
 * dark stroke becomes a contour rather than eating the letterforms.
 */
const HALO = `paint-order="stroke" stroke="#04070c" stroke-width="2.6" stroke-linejoin="round"`;

const PLAN_INK = {
  anchor: "#ff3ea5",   // magenta — located features and the lines between them
  camera: "#22d3ee",   // cyan    — the derived camera station
  building: "#ffd54a", // amber   — OSM building footprints
  road: "#3ddc84",     // green   — OSM ways
  margin: "#dce6f2"
};

/**
 * Plan view of the geolocation working, drawn over real aerial imagery: the
 * located anchors as numbered control points, OSM building and road vectors
 * traced over the photography, and — when the agent supplies one — the camera
 * station with its sight lines, view cone and error ellipse.
 *
 * Returns the node synchronously (the trace renders it straight away); imagery
 * tiles load as ordinary <image> requests and the OSM vector overlay is fetched
 * afterwards and injected. Either can fail without breaking the diagram — the
 * abstract grid underneath is the fallback, which is what a static deployment
 * with no /api/tile gets.
 */
function renderTriangulation({ anchors, camera, caption, basemap }, replay = false) {
  const layer = basemap === "street" ? "street" : "satellite";
  const cam = camera && typeof camera.lat === "number" ? { ...camera, name: "Camera station" } : null;

  // The cone is sized to sit inside the evidence rather than reach past it — a
  // cone longer than the anchors drags the bounding box out and zooms the whole
  // map away from the thing being shown. Its tips still join the bounding box,
  // so a bearing pointing away from every anchor can't be drawn off-frame.
  const bboxPts = [...anchors];
  let coneLen = 0;
  if (cam) {
    bboxPts.push(cam);
    if (typeof cam.bearing === "number") {
      coneLen = Math.max(40, 0.8 * Math.max(...anchors.map(a => planDistance(cam, a)), 50));
      const fov = cam.fov || 65;
      bboxPts.push(
        planDestination(cam.lat, cam.lon, cam.bearing - fov / 2, coneLen),
        planDestination(cam.lat, cam.lon, cam.bearing, coneLen),
        planDestination(cam.lat, cam.lon, cam.bearing + fov / 2, coneLen)
      );
    }
  }

  /*
   * Tiles only exist at integer zooms, and stepping between them doubles the
   * scale — so fitting to the nearest integer alone leaves the scene filling
   * anywhere from a third of the frame to all of it. Take the zoom one step
   * tighter than fits, then scale the whole map down by k to land it exactly:
   * the imagery is downsampled rather than stretched, which stays sharp.
   */
  const z = Math.min(chooseZoom(bboxPts) + 1, PLAN_MAX_Z + 1);
  const wx = bboxPts.map(p => lonToWorldX(p.lon, z));
  const wy = bboxPts.map(p => latToWorldY(p.lat, z));
  const spanX = Math.max(...wx) - Math.min(...wx), spanY = Math.max(...wy) - Math.min(...wy);
  const k = Math.min(1, Math.max(0.5,
    Math.min(spanX > 1 ? PLAN_W * 0.74 / spanX : 1, spanY > 1 ? PLAN_H * 0.74 / spanY : 1)));

  const cxW = (Math.min(...wx) + Math.max(...wx)) / 2;
  const cyW = (Math.min(...wy) + Math.max(...wy)) / 2;
  // World-pixel window the frame covers once scaled by k.
  const halfW = PLAN_W / 2 / k, halfH = PLAN_H / 2 / k;
  const x0 = cxW - halfW, y0 = cyW - halfH;

  const sx = p => (lonToWorldX(p.lon, z) - x0) * k;
  const sy = p => (latToWorldY(p.lat, z) - y0) * k;

  const centreLat = worldYToLat(cyW, z);
  const mPerPx = 156543.03392804097 * Math.cos(centreLat * D2R) / 2 ** z / k;
  const bounds = {
    north: worldYToLat(y0, z), south: worldYToLat(y0 + halfH * 2, z),
    west: worldXToLon(x0, z), east: worldXToLon(x0 + halfW * 2, z)
  };

  /* --- imagery mosaic --- */
  const tilesAvailable = !replay && typeof Proxy?.hasBasemap === "function" && Proxy.hasBasemap(layer);
  let tiles = "";
  if (tilesAvailable) {
    const tx0 = Math.floor(x0 / TILE_PX), tx1 = Math.floor((x0 + halfW * 2) / TILE_PX);
    const ty0 = Math.floor(y0 / TILE_PX), ty1 = Math.floor((y0 + halfH * 2) / TILE_PX);
    const n = 2 ** z, count = (tx1 - tx0 + 1) * (ty1 - ty0 + 1);
    if (count <= PLAN_MAX_TILES) {
      const size = (TILE_PX * k + 0.6).toFixed(2);  // hairline overlap hides seams
      for (let tx = tx0; tx <= tx1; tx++) {
        for (let ty = ty0; ty <= ty1; ty++) {
          // Wrap in x at the antimeridian; y has no wrap, it just runs out.
          const col = ((tx % n) + n) % n;
          if (ty < 0 || ty >= n) continue;
          tiles += `<image class="plan-tile" href="/api/tile/${layer}/${z}/${col}/${ty}"
            x="${((tx * TILE_PX - x0) * k).toFixed(2)}" y="${((ty * TILE_PX - y0) * k).toFixed(2)}"
            width="${size}" height="${size}" preserveAspectRatio="none"/>`;
        }
      }
    }
  }

  /* --- sight lines, camera to each anchor --- */
  let sightlines = "", sightLabels = "";
  if (cam) {
    anchors.forEach((a, i) => {
      const d = planDistance(cam, a), brg = planBearing(cam, a);
      const [ax, ay, bx, by] = [sx(cam), sy(cam), sx(a), sy(a)];
      sightlines +=
        `<line x1="${ax}" y1="${ay}" x2="${bx}" y2="${by}" stroke="#04070c" stroke-width="3.4" opacity="0.55"/>
         <line x1="${ax}" y1="${ay}" x2="${bx}" y2="${by}" stroke="${PLAN_INK.anchor}" stroke-width="1.5"/>`;
      // Label rides along its line, flipped where it would otherwise read upside down.
      let ang = Math.atan2(by - ay, bx - ax) * R2D;
      if (ang > 90 || ang < -90) ang += 180;
      // Set back toward the camera end. At 0.58 the caption sat right where the
      // anchor's own name label hangs, and on a tight cluster the two collided
      // into an unreadable pile; the camera half of the line is always clear
      // because every sight line starts from the same point.
      const mx = ax + (bx - ax) * 0.40, my = ay + (by - ay) * 0.40;
      // A short line has no room for the full caption without running over the
      // markers at either end, so it gets the distance alone, set further off
      // the line. The bearing is still in the tool's text output either way.
      const lineLen = Math.hypot(bx - ax, by - ay);
      const tight = lineLen < 150;
      sightLabels +=
        `<text x="${mx}" y="${my - (tight ? 11 : 5)}" transform="rotate(${ang.toFixed(1)} ${mx} ${my})"
           text-anchor="middle" font-size="13" font-weight="600" fill="${PLAN_INK.anchor}" ${HALO}
           >${tight ? fmtMetres(d) : `${i + 1} · ${fmtMetres(d)} @ ${fmtDeg(brg)}`}</text>`;
    });
  }

  /* --- view cone and error ellipse --- */
  let cone = "", ring = "", coneLabel = "";
  if (cam && typeof cam.bearing === "number") {
    const fov = cam.fov || 65;
    const p1 = planDestination(cam.lat, cam.lon, cam.bearing - fov / 2, coneLen);
    const p2 = planDestination(cam.lat, cam.lon, cam.bearing + fov / 2, coneLen);
    const rPx = coneLen / mPerPx;
    cone =
      `<path d="M ${sx(cam)} ${sy(cam)} L ${sx(p1)} ${sy(p1)}
         A ${rPx.toFixed(1)} ${rPx.toFixed(1)} 0 ${fov > 180 ? 1 : 0} 1 ${sx(p2)} ${sy(p2)} Z"
         fill="${PLAN_INK.camera}" fill-opacity="0.07"
         stroke="${PLAN_INK.camera}" stroke-width="1.1" stroke-dasharray="5 4"/>`;
    const axis = planDestination(cam.lat, cam.lon, cam.bearing, coneLen);
    cone +=
      `<line x1="${sx(cam)}" y1="${sy(cam)}" x2="${sx(axis)}" y2="${sy(axis)}"
         stroke="${PLAN_INK.camera}" stroke-width="1" stroke-dasharray="2 5" opacity="0.8"/>`;
    coneLabel = `view ${fmtDeg(cam.bearing)} · ${Math.round(fov)}° FOV`;
  }
  if (cam && cam.uncertainty_m) {
    const rPx = Math.max(4, cam.uncertainty_m / mPerPx);
    ring = `<circle cx="${sx(cam)}" cy="${sy(cam)}" r="${rPx.toFixed(1)}" fill="none"
              stroke="${PLAN_INK.camera}" stroke-width="1.2" stroke-dasharray="3 4" opacity="0.9"/>`;
  }

  /* --- control points --- */
  const markers = anchors.map((a, i) => {
    const x = sx(a), y = sy(a);
    // An X in a ring: reads as a surveyed point rather than a map pin, and stays
    // legible against busy imagery.
    return `<g>
      <circle cx="${x}" cy="${y}" r="9" fill="none" stroke="#04070c" stroke-width="3.5" opacity="0.6"/>
      <circle cx="${x}" cy="${y}" r="9" fill="none" stroke="${PLAN_INK.anchor}" stroke-width="1.6"/>
      <path d="M ${x - 5.5} ${y - 5.5} L ${x + 5.5} ${y + 5.5} M ${x + 5.5} ${y - 5.5} L ${x - 5.5} ${y + 5.5}"
        stroke="${PLAN_INK.anchor}" stroke-width="1.8"/>
      <text x="${x}" y="${y - 13}" text-anchor="middle" font-size="14.2" font-weight="700"
        fill="${PLAN_INK.anchor}" ${HALO}>${i + 1}</text>
    </g>`;
  }).join("");

  let camMarker = "";
  if (cam) {
    const x = sx(cam), y = sy(cam);
    camMarker = `<g>
      <circle cx="${x}" cy="${y}" r="11" fill="none" stroke="#04070c" stroke-width="3.5" opacity="0.6"/>
      <circle cx="${x}" cy="${y}" r="11" fill="none" stroke="${PLAN_INK.camera}" stroke-width="1.6"/>
      <circle cx="${x}" cy="${y}" r="4" fill="${PLAN_INK.camera}" stroke="#04070c" stroke-width="1.2"/>
      <line x1="${x - 15}" y1="${y}" x2="${x - 11}" y2="${y}" stroke="${PLAN_INK.camera}" stroke-width="1.6"/>
      <line x1="${x + 11}" y1="${y}" x2="${x + 15}" y2="${y}" stroke="${PLAN_INK.camera}" stroke-width="1.6"/>
      <line x1="${x}" y1="${y - 15}" x2="${x}" y2="${y - 11}" stroke="${PLAN_INK.camera}" stroke-width="1.6"/>
      <line x1="${x}" y1="${y + 11}" x2="${x}" y2="${y + 15}" stroke="${PLAN_INK.camera}" stroke-width="1.6"/>
    </g>`;
  }

  /*
   * Name labels with leader lines, hung off the side of the marker that faces
   * into the frame so they don't run off the edge, and stepped vertically so
   * two nearby anchors don't stack their text on top of each other.
   */
  let camDir = null;
  if (cam && anchors.length) {
    let ux = 0, uy = 0;
    for (const a of anchors) {
      const dx = sx(a) - sx(cam), dy = sy(a) - sy(cam), m = Math.hypot(dx, dy) || 1;
      ux += dx / m; uy += dy / m;
    }
    const m = Math.hypot(ux, uy) || 1;
    camDir = { x: -ux / m, y: -uy / m };
  }

  const labelled = [...anchors.map((a, i) => ({ ...a, n: `${i + 1}. ${a.name}`, ink: PLAN_INK.anchor })),
                    ...(cam ? [{ ...cam, n: "Camera station", ink: PLAN_INK.camera, dir: camDir }] : [])];
  /*
   * The margin furniture is drawn last and always wins, so a name label that
   * lands under it is simply lost: "Camera station" was printing straight over
   * the scale bar. These are the two strips it must stay out of.
   */
  // Bands measured from what the furniture actually occupies, not from where it
  // is anchored: the scale bar's caption sits 18px above its group origin, and a
  // name label's own glyphs rise ~12px above its baseline.
  const inScaleBar = (x, y) => y > PLAN_H - 46 && x < 240;
  const inAttribution = (x, y) => y > PLAN_H - 30 && x > PLAN_W - 330;
  // The longitude labels sit on baseline 38, so their glyphs run to ~y=42; a name
  // label's own ascender reaches ~12 above its baseline. 58 is the first baseline
  // that clears both.
  const GRATICULE_SAFE_Y = 58;

  const labels = labelled.map((p, i) => {
    const x = sx(p), y = sy(p);
    // Anchors step their labels vertically so two near neighbours don't stack.
    let dx = p.dir ? p.dir.x * 22 : (x < PLAN_W / 2 ? 16 : -16);
    let dy = p.dir ? p.dir.y * 22 : ((i % 3) - 1) * 15 - 2;
    const wide = p.n.length * 7.4;            // ~14px type, close enough to flip on
    if (dx >= 0 && x + dx + 6 + wide > PLAN_W - 6) dx = -Math.abs(dx);
    else if (dx < 0 && x + dx - 6 - wide < 6) dx = Math.abs(dx);
    // Push the label clear of the furniture rather than let it print underneath:
    // the margin is drawn last, so a label that lands there is simply lost.
    if (inScaleBar(x + dx, y + dy) || inAttribution(x + dx, y + dy)) dy = -Math.abs(dy) - 14;
    else if (y + dy < GRATICULE_SAFE_Y) dy = GRATICULE_SAFE_Y - y;
    const right = dx >= 0;
    const len = Math.hypot(dx, dy) || 1;
    const tx = x + dx + (right ? 6 : -6), ty = y + dy;
    return `<g>
      <path d="M ${(x + dx / len * 11).toFixed(1)} ${(y + dy / len * 11).toFixed(1)} L ${x + dx} ${y + dy} L ${tx} ${ty}"
        fill="none" stroke="${p.ink}" stroke-width="1" opacity="0.85"/>
      <text x="${tx}" y="${ty + 4}" text-anchor="${right ? "start" : "end"}" font-size="14.2"
        font-weight="600" fill="#ffffff" ${HALO}>${escapeHtml(p.n)}</text>
    </g>`;
  }).join("");

  /* --- map margin: graticule, north arrow, scale bar, attribution --- */
  const gratX = [0.25, 0.5, 0.75].map(f => {
    const px = PLAN_W * f;
    return `<line x1="${px}" y1="0" x2="${px}" y2="${PLAN_H}" stroke="#ffffff" stroke-width="0.5" opacity="0.18"/>
            <text x="${px + 3}" y="${38}" font-size="11.2" fill="${PLAN_INK.margin}" opacity="0.85" ${HALO}
              >${fmtLon(worldXToLon(x0 + px / k, z))}</text>`;
  }).join("");
  const gratY = [0.25, 0.5, 0.75].map(f => {
    const py = PLAN_H * f;
    return `<line x1="0" y1="${py}" x2="${PLAN_W}" y2="${py}" stroke="#ffffff" stroke-width="0.5" opacity="0.18"/>
            <text x="4" y="${py - 4}" font-size="11.2" fill="${PLAN_INK.margin}" opacity="0.85" ${HALO}
              >${fmtLat(worldYToLat(y0 + py / k, z))}</text>`;
  }).join("");

  // Scale bar: a round number of metres closest to a quarter of the frame.
  const target = PLAN_W * 0.25 * mPerPx;
  const nice = [5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000]
    .reduce((b, v) => Math.abs(v - target) < Math.abs(b - target) ? v : b, 5);
  const barPx = nice / mPerPx;

  const attribution = layer === "satellite"
    ? "Imagery: Esri, Maxar, Earthstar Geographics"
    : "© OpenStreetMap contributors";

  const el = document.createElement("div");
  el.className = "plan-wrap";
  el.innerHTML = `
    <div class="visual-title">🛰️ Plan view — how the position was fixed
      <button type="button" class="plan-zoom" aria-pressed="false">⤢ Enlarge</button>
    </div>
    <div class="plan-scroll">
    <svg class="plan-svg" viewBox="0 0 ${PLAN_W} ${PLAN_H}" role="img"
      aria-label="Aerial plan view of the located features and the derived camera position">
      <rect width="${PLAN_W}" height="${PLAN_H}" fill="#0b0f14"/>
      ${[1,2,3,4,5,6,7].map(i => `
        <line x1="${i*PLAN_W/8}" y1="0" x2="${i*PLAN_W/8}" y2="${PLAN_H}" stroke="#1c2432" stroke-width="0.5"/>
        <line x1="0" y1="${i*PLAN_H/8}" x2="${PLAN_W}" y2="${i*PLAN_H/8}" stroke="#1c2432" stroke-width="0.5"/>`).join("")}
      <g class="plan-tiles">${tiles}</g>
      <g class="plan-vectors"></g>
      ${gratX}${gratY}
      ${cone}${sightlines}${ring}
      ${markers}${camMarker}
      ${sightLabels}${labels}
      <g transform="translate(${PLAN_W - 34},22)">
        <line x1="0" y1="18" x2="0" y2="-2" stroke="#ffffff" stroke-width="2" ${HALO}/>
        <polygon points="0,-8 -4.5,0 4.5,0" fill="#ffffff" ${HALO}/>
        <text x="0" y="31" font-size="13" font-weight="700" text-anchor="middle" fill="#ffffff" ${HALO}>N</text>
      </g>
      <g transform="translate(14,${PLAN_H - 22})">
        <line x1="0" y1="0" x2="${barPx.toFixed(1)}" y2="0" stroke="#ffffff" stroke-width="2.5" ${HALO}/>
        <line x1="0" y1="-4" x2="0" y2="4" stroke="#ffffff" stroke-width="2.5" ${HALO}/>
        <line x1="${barPx.toFixed(1)}" y1="-4" x2="${barPx.toFixed(1)}" y2="4" stroke="#ffffff" stroke-width="2.5" ${HALO}/>
        <text x="${(barPx / 2).toFixed(1)}" y="-7" font-size="13" font-weight="600" text-anchor="middle"
          fill="#ffffff" ${HALO}>${nice >= 1000 ? `${nice / 1000} km` : `${nice} m`}</text>
      </g>
      <text x="14" y="20" font-size="12.4" font-weight="600" fill="${PLAN_INK.margin}" ${HALO}
        >WGS 84 / Web Mercator · z${z} · ${mPerPx.toFixed(2)} m per pixel</text>
      <text class="plan-attrib" x="${PLAN_W - 8}" y="${PLAN_H - 7}" font-size="11.2" text-anchor="end"
        fill="${PLAN_INK.margin}" opacity="0.8" ${HALO}>${escapeHtml(attribution)}</text>
    </svg>
    </div>
    <div class="plan-legend">
      <span><span class="plan-key plan-key-anchor"></span>control point (located feature)</span>
      ${cam ? `<span><span class="plan-key plan-key-cam"></span>camera station${cam.uncertainty_m ? ` ±${Math.round(cam.uncertainty_m)} m` : ""}</span>` : ""}
      ${coneLabel ? `<span><span class="plan-key plan-key-cone"></span>${coneLabel}</span>` : ""}
      <span><span class="plan-key plan-key-bldg"></span>OSM building</span>
      <span><span class="plan-key plan-key-road"></span>OSM way</span>
    </div>
    ${caption ? `<div class="plan-caption">${escapeHtml(caption)}</div>` : ""}
    ${cam ? `<div class="plan-coords">Camera station: ${cam.lat.toFixed(6)}, ${cam.lon.toFixed(6)}${
        typeof cam.bearing === "number" ? ` · looking ${fmtDeg(cam.bearing)}` : ""}</div>`
      : `<div class="plan-coords plan-coords-warn">No camera station supplied — the plan shows located features only.</div>`}`;

  hydratePlan(el, { bounds, z, k, x0, y0, mPerPx, tilesAvailable, replay });
  return el;
}

/**
 * Everything that can't be drawn synchronously: notice when the imagery fails
 * to load, and trace the OSM footprints over it once Overpass answers.
 */
function hydratePlan(el, { bounds, z, k, x0, y0, mPerPx, tilesAvailable, replay }) {
  const svg = el.querySelector(".plan-svg");

  el.querySelector(".plan-zoom").addEventListener("click", () =>
    el.classList.contains("plan-big") ? closePlanLightbox(el) : openPlanLightbox(el));

  if (replay) {
    notePlan(el, "Saved geometry. Map tiles and street overlays stay offline when reopening a case.");
    return;
  }

  if (tilesAvailable) {
    const imgs = [...el.querySelectorAll(".plan-tile")];
    let failed = 0;
    imgs.forEach(img => img.addEventListener("error", () => {
      img.remove();
      // One missing tile at the edge of coverage is normal; all of them means the
      // basemap is unreachable, and the user should be told what they're looking at.
      if (++failed === imgs.length) notePlan(el, "Aerial imagery unavailable — showing the survey geometry only.");
    }));
  } else {
    notePlan(el, "Aerial imagery needs the server (npm start) — showing the survey geometry only.");
  }

  const groundWidth = PLAN_W * mPerPx;
  if (typeof Proxy?.lookup !== "function" || !Proxy.available || groundWidth > 1500) return;

  const bbox = `${bounds.south.toFixed(6)},${bounds.west.toFixed(6)},${bounds.north.toFixed(6)},${bounds.east.toFixed(6)}`;
  const query =
    `[out:json][timeout:25];(way["building"](${bbox});way["highway"](${bbox}););out geom 600;`;

  Proxy.lookup("overpass", { query }).then(data => {
    const ways = (data && data.elements || []).filter(e => Array.isArray(e.geometry) && e.geometry.length > 1);
    if (!ways.length) return;
    const g = svg.querySelector(".plan-vectors");
    if (!g) return;

    const pt = n => `${((lonToWorldX(n.lon, z) - x0) * k).toFixed(1)},${((latToWorldY(n.lat, z) - y0) * k).toFixed(1)}`;
    g.innerHTML = ways.map(w => {
      const pts = w.geometry.filter(n => n && typeof n.lat === "number").map(pt).join(" ");
      if (!pts) return "";
      return w.tags && w.tags.building
        ? `<polygon points="${pts}" fill="${PLAN_INK.building}" fill-opacity="0.10"
             stroke="${PLAN_INK.building}" stroke-width="1" stroke-opacity="0.9"/>`
        : `<polyline points="${pts}" fill="none" stroke="${PLAN_INK.road}"
             stroke-width="1.2" stroke-opacity="0.5" stroke-linejoin="round"/>`;
    }).join("");
  }).catch(() => { /* vectors are a bonus; the imagery and geometry stand alone */ });
}

/*
 * The chat column is ~430px wide; a 680-unit map scaled into it is a thumbnail.
 * Enlarging moves the diagram bodily out to a full-viewport overlay rather than
 * cloning it — the tiles stay loaded and the Overpass overlay keeps landing in
 * the same node — and a placeholder holds its place in the trace until it is
 * put back.
 */
function openPlanLightbox(el) {
  const holder = document.createElement("div");
  el.after(holder);
  const box = document.createElement("div");
  box.className = "plan-lightbox";
  box.appendChild(el);
  document.body.appendChild(box);
  el.classList.add("plan-big");

  const esc = e => { if (e.key === "Escape") closePlanLightbox(el); };
  box.addEventListener("click", e => { if (e.target === box) closePlanLightbox(el); });
  document.addEventListener("keydown", esc);
  el._plan = { holder, box, esc };

  const btn = el.querySelector(".plan-zoom");
  btn.textContent = "⤡ Close";
  btn.setAttribute("aria-pressed", "true");
}

function closePlanLightbox(el) {
  if (!el._plan) return;
  const { holder, box, esc } = el._plan;
  holder.replaceWith(el);
  box.remove();
  document.removeEventListener("keydown", esc);
  el.classList.remove("plan-big");
  el._plan = null;

  const btn = el.querySelector(".plan-zoom");
  btn.textContent = "⤢ Enlarge";
  btn.setAttribute("aria-pressed", "false");
}

function notePlan(el, text) {
  const note = document.createElement("div");
  note.className = "plan-note";
  note.textContent = text;
  el.querySelector(".plan-legend").before(note);
}

/** Sub-cent costs need four places or they all read as $0.00. */
function fmtMoney(d) {
  if (d == null) return "—";
  return d < 0.01 ? `$${d.toFixed(4)}` : `$${d.toFixed(2)}`;
}

function truncate(s, n) {
  s = String(s || "");
  return s.length > n ? s.slice(0, n) + "…" : s;
}

let msgCounter = 0;
function pushUserMessage(text, images = []) {
  Workspace.chat();
  Workspace.record({type:"user", text, images:images.map(({data,media_type,name,metadata})=>({data,media_type,name,metadata}))});
  const div = document.createElement("div");
  div.className = "msg msg-user";
  const list = Array.isArray(images) ? images : [images];
  if (list.length) {
    const grid = document.createElement("div");
    grid.className = "msg-images" + (list.length > 1 ? " multi" : "");
    list.forEach((image, i) => {
      // A restored message has only its thumbnail (url), not the full data.
      if (!image || !(image.data || image.url)) return;
      const img = document.createElement("img");
      img.className = "msg-image";
      img.src = image.url || `data:${image.media_type};base64,${image.data}`;
      img.alt = list.length > 1 ? `Attached image ${i + 1}` : "Attached image";
      img.title = image.name || "";
      grid.appendChild(img);
    });
    div.appendChild(grid);
  }
  const p = document.createElement("div");
  p.textContent = text;
  div.appendChild(p);
  els.chatMessages.appendChild(div);
  scrollChatToBottom();
}

function pushBotMessage(text, toolCards = [], loading = false) {
  if (!loading) Workspace.record({type:"bot",text});
  const id = `msg-${++msgCounter}`;
  const wrap = document.createElement("div");
  wrap.className = "msg msg-bot" + (loading ? " loading" : "");
  wrap.id = id;
  wrap.innerHTML = renderBotBubble(text, toolCards);
  els.chatMessages.appendChild(wrap);
  scrollChatToBottom();
  return id;
}

function replaceMessage(id, text, toolCards = []) {
  Workspace.record({type:"bot", text});
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.remove("loading");
  el.innerHTML = renderBotBubble(text, toolCards);
  scrollChatToBottom();
}

function renderBotBubble(text, toolCards) {
  const html = mdLiteToHtml(text);
  const cards = toolCards.length
    ? `<div class="msg-tools">${toolCards.map(t => `
        <a class="msg-tool-chip" href="${escapeHtml(t.url)}" target="_blank" rel="noopener noreferrer">
          <span>${escapeHtml(t.categoryIcon || "🔗")}</span> ${escapeHtml(t.name)}
        </a>`).join("")}</div>`
    : "";
  return `<div class="msg-text">${html}</div>${cards}`;
}

function replaceMessageRaw(id, html) {
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.remove("loading");
  el.innerHTML = html;
  Workspace.record({type:"bot", text:el.innerText});
  scrollChatToBottom();
}

function renderLiveBubble(results) {
  if (results.length === 0) {
    return `<div class="msg-text">Couldn't find a lookup target in that message.</div>`;
  }

  const byTarget = new Map();
  for (const r of results) {
    const key = `${r.target.type}:${r.target.value}`;
    if (!byTarget.has(key)) byTarget.set(key, { target: r.target, items: [] });
    byTarget.get(key).items.push(r);
  }

  let html = `<div class="live-lookup">`;
  const skippedSources = new Set();

  for (const { target, items } of byTarget.values()) {
    html += `<div class="live-target"><span class="live-target-type">${escapeHtml(target.type)}</span> ${escapeHtml(target.value)}</div>`;
    for (const item of items) {
      if (item.status === "skipped") {
        skippedSources.add(item.source);
        continue;
      }
      const cls = item.status === "ok" ? "live-ok" : item.status === "empty" ? "live-empty" : "live-error";
      const body =
        item.status === "error"
          ? `Couldn't reach it directly — likely blocked by CORS, a missing/invalid key, or a rate limit. (${escapeHtml(item.error)})`
          : escapeHtml(item.summary || "");
      html += `
        <div class="live-source ${cls}">
          <div class="live-source-name">${escapeHtml(item.source)}</div>
          <div class="live-source-body">${body.replace(/\n/g, "<br>")}</div>
        </div>`;
    }
  }
  if (skippedSources.size > 0) {
    html += `<div class="live-skip-hint">Add a key for ${[...skippedSources].map(escapeHtml).join(", ")} in AI settings to unlock deeper lookups on this target.</div>`;
  }
  html += `</div>`;
  return html;
}

function mdLiteToHtml(text) {
  // Blockquote lines first, and merge runs of them into one block, so the agent's
  // "> extracted fact" lines render as the boxed-out details they're meant to be.
  const withQuotes = escapeHtml(text)
    .split("\n")
    .map(line => {
      const m = line.match(/^&gt;\s?(.*)$/);
      return m ? { quote: true, text: m[1] } : { quote: false, text: line };
    })
    .reduce((acc, cur) => {
      const prev = acc[acc.length - 1];
      if (cur.quote && prev?.quote) prev.text += "\n" + cur.text;
      else acc.push({ ...cur });
      return acc;
    }, [])
    .map(part =>
      part.quote
        ? `<blockquote>${part.text.replace(/\n/g, "<br>")}</blockquote>`
        : part.text
    )
    .join("\n");

  return withQuotes
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/\n(?!<blockquote|<\/blockquote)/g, "<br>")
    .replace(/<br>(<blockquote)/g, "$1")
    .replace(/(<\/blockquote>)<br>/g, "$1")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
}

function scrollChatToBottom() {
  els.chatMessages.scrollTop = els.chatMessages.scrollHeight;
}

/*
 * Quotes are escaped as well as <, > and &: the result is interpolated into
 * attributes (href, alt, title) as often as into text, and a case file opened
 * from elsewhere can put any string at all into those places.
 */
const HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, c => HTML_ESCAPES[c]);
}

/* ---------------- Case: notes, evidence, autosave and case files ---------------- */

/*
 * Workspace (workspace.js) owns the case: its journal of everything shown, the
 * replay that redraws it, and the library of named copies under Cases. This
 * section adds what that does not do on its own:
 *  - the open case survives a reload (autosaved to IndexedDB, see CaseStore);
 *  - it can travel as a .json case file, which is validated as untrusted input;
 *  - the user's notes reach the agent, and go into the report;
 *  - one entity log spans the whole case, so connections reach across turns.
 */

function caseEntityLog() {
  if (!state.entityLog && typeof makeEntityLog === "function") state.entityLog = makeEntityLog();
  return state.entityLog;
}

/** Clears what this section keeps for a case; called with Workspace's New case. */
function resetCaseExtras() {
  state.entityLog = null;
  state.case = { notes: "", notesSent: "" };
  if (els.caseNotesInput) els.caseNotesInput.value = "";
  renderNotesBtn();
  scheduleCaseSave();
}

/** Board groups, rebuilt from the entity list the way snapshot() builds them (a saved board keeps none). */
function groupBoardEntities(entities) {
  const groups = [];
  const sorted = [...(entities || [])].sort((a, b) => b.sources.length - a.sources.length || a.first - b.first);
  for (const e of sorted) {
    let g = groups.find(x => x.type === e.type);
    if (!g) groups.push(g = { type: e.type, label: e.label, items: [] });
    g.items.push(e);
  }
  return groups;
}

/* ---- notes in the agent's context ---- */

const NOTES_LABEL = "Case notes from the user (their own details, treat as leads to verify)";

/*
 * The notes ride at the top of the turn's own user message, never as an edit
 * to an earlier one: the cached prompt prefix has to stay byte-identical. And
 * they are only sent when they changed since the last time — or when the turn
 * that carried them has been trimmed out of the history — so an unchanged page
 * of notes is not paid for again on every follow-up.
 */
function withCaseNotes(task) {
  const notes = (state.case?.notes || "").trim();
  if (!notes) return task;
  const inHistory = state.agentHistory.some(m => m.role === "user" && Array.isArray(m.content) &&
    m.content.some(b => b.type === "text" && typeof b.text === "string" && b.text.startsWith(NOTES_LABEL)));
  if (notes === state.case.notesSent && inHistory) return task;
  const updated = state.case.notesSent && inHistory ? " — updated" : "";
  state.case.notesSent = notes;
  return `${NOTES_LABEL}${updated}:\n${notes}\n--- end of case notes ---\n\n${task}`;
}

function renderNotesBtn() {
  if (els.notesBtn) els.notesBtn.classList.toggle("has-notes", !!state.case?.notes.trim());
}

/* ---- the open case as data ---- */

function serializeCase() {
  return {
    kind: CASE_KIND, version: CASE_VERSION,
    ...Workspace.snapshot(),
    build: (typeof Proxy !== "undefined" && Proxy.build) || null,
    notes: state.case.notes, notesSent: state.case.notesSent,
    // Explicitly, not via JSON: IndexedDB stores by structured clone, which
    // would choke on the log's methods and never calls toJSON.
    entities: state.entityLog ? state.entityLog.toJSON() : null
  };
}

const caseIsEmpty = () => Workspace.isEmpty() && !state.case.notes.trim() && !state.agentHistory.length;

/** Makes a validated case the open one: replays its journal and restores notes and evidence. */
function applyCase(c) {
  Workspace.restore({ title: c.title, engine: c.engine, history: c.history, rows: c.rows });
  state.case = { notes: c.notes, notesSent: c.notesSent };
  state.entityLog = c.entities && typeof makeEntityLog === "function" ? makeEntityLog().fromJSON(c.entities) : null;
  els.caseNotesInput.value = c.notes;
  renderNotesBtn();
}

/* ---- autosave ---- */

let caseSaveTimer = null, caseSaving = null, caseDirty = false;

/** Debounced: a run emits events in bursts, and one write per second is plenty. */
function scheduleCaseSave() {
  if (!state.caseReady) return;
  if (CaseStore.available !== false) setSaveState("saving");
  clearTimeout(caseSaveTimer);
  caseSaveTimer = setTimeout(saveCaseNow, 1000);
}

async function saveCaseNow() {
  clearTimeout(caseSaveTimer);
  caseSaveTimer = null;
  if (!state.caseReady) return;
  if (CaseStore.available === false) { setSaveState("off"); return; }
  // One write at a time; a request during a write runs once it lands.
  if (caseSaving) { caseDirty = true; return caseSaving; }
  caseSaving = (async () => {
    let ok = false;
    try { ok = caseIsEmpty() ? await CaseStore.clear() : await CaseStore.save(serializeCase()); } catch { ok = false; }
    setSaveState(ok ? "saved" : CaseStore.available === false ? "off" : "error");
  })();
  await caseSaving;
  caseSaving = null;
  if (caseDirty) { caseDirty = false; return saveCaseNow(); }
}

function setSaveState(st) {
  if (!els.caseSaveState) return;
  const map = {
    saved: ["Saved ✓", "Kept in this browser — the open case will be here after a reload."],
    saving: ["Saving…", "Saving to this browser…"],
    error: ["Not saved", "The last save to this browser failed (storage full?). Save a case file under Cases to keep a copy."],
    off: ["Not saved", "This browser is not allowing storage (private window or blocked site data), so the case " +
      "lasts only until the page is closed or reloaded. Save a case file under Cases to keep it."]
  };
  const [text, title] = map[st] || map.saved;
  els.caseSaveState.textContent = caseIsEmpty() && st === "saved" ? "" : text;
  els.caseSaveState.title = title;
  els.caseSaveState.dataset.state = st;
}

async function initCase() {
  let stored = null;
  try { stored = await CaseStore.load(); } catch { stored = null; }
  if (stored) {
    try {
      await state.ready;   // the engine and the proxy probe decide whether it resumes or opens for viewing
      applyCase(sanitizeCase(stored));
    } catch (err) {
      pushBotMessage(`The case saved in this browser could not be restored (${err.message}). Starting a new one.`, []);
      Workspace.reset();
    }
  }
  state.caseReady = true;
  setSaveState(CaseStore.available === false ? "off" : "saved");
  // Store the restored case again, so a run marked interrupted on the way in is
  // not found "running" by the next reload.
  if (stored) saveCaseNow();
}

/* ---- case files ---- */

function refuseWhileRunning() {
  if (!state.run && !state.running && !state.sending) return false;
  window.alert("An investigation is running. Stop it (or let it finish) before opening a case.");
  return true;
}

function saveCaseFile() {
  const c = serializeCase();
  downloadText(caseFileName(c.title || "case", "json"), JSON.stringify(c), "application/json");
}

async function openCaseFile(file) {
  if (refuseWhileRunning()) return;
  const fail = msg => window.alert(`Couldn't open ${file.name}: ${msg}`);
  if (file.size > CASE_LIMITS.fileBytes) return fail(`it is ${(file.size / 1048576).toFixed(0)} MB, over the limit for a case file.`);
  let c;
  try { c = parseCaseFile(await file.text()); } catch (err) { return fail(err.message); }
  const d = describeCase(c, file.size);
  if (!window.confirm(
    `Open the case "${d.title}"?\n\n${d.runs} run${d.runs === 1 ? "" : "s"} · ${d.size}\n\n` +
    `This replaces the open case on this page. Only open case files you trust — what is in them is sent ` +
    `to the model with your next message.`)) return;
  applyCase(c);
  await saveCaseNow();
}

function wireCase() {
  els.notesBtn = document.getElementById("notesBtn");
  els.caseNotes = document.getElementById("caseNotes");
  els.caseNotesInput = document.getElementById("caseNotesInput");
  els.caseSaveState = document.getElementById("caseSaveState");
  els.caseFileInput = document.getElementById("caseFileInput");

  els.notesBtn.addEventListener("click", () => {
    const show = els.caseNotes.hidden;
    els.caseNotes.hidden = !show;
    els.notesBtn.setAttribute("aria-expanded", String(show));
    if (show) els.caseNotesInput.focus();
  });
  els.caseNotesInput.addEventListener("input", () => {
    state.case.notes = els.caseNotesInput.value.slice(0, CASE_LIMITS.notes);
    renderNotesBtn();
    scheduleCaseSave();
  });
  document.getElementById("saveCaseFile").addEventListener("click", saveCaseFile);
  document.getElementById("openCaseFile").addEventListener("click", () => {
    if (!refuseWhileRunning()) els.caseFileInput.click();
  });
  els.caseFileInput.addEventListener("change", () => {
    const file = els.caseFileInput.files?.[0];
    els.caseFileInput.value = "";
    if (file) openCaseFile(file);
  });

  Workspace.onChange(scheduleCaseSave);
  Workspace.reportExtras(() => caseReportSections(state.case.notes,
    state.entityLog ? state.entityLog.snapshot(500) : null));

  // The debounce can leave the last second of a run unsaved; a page being
  // hidden or closed is the last chance to write it.
  const flush = () => { if (caseSaveTimer) saveCaseNow(); };
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flush(); });
  window.addEventListener("pagehide", flush);
}

/* ---------------- Settings / AI mode ---------------- */

/*
 * ChatGPT runs through a Codex sign-in on the user's own computer, and Ollama
 * through a model on it, so neither can work on a hosted copy of the site (the
 * server only offers ChatGPT when started with npm run local). Defaulting to
 * ChatGPT there sent every first message into a dead end. On such a host the
 * session falls back to lookups only. It does NOT fall back to Claude: that is
 * paid per call, and a stored key alone must never start billing — the user
 * picks Claude in AI settings. The stored preference is left as it is, so the
 * same browser still gets ChatGPT on the local app.
 */
const onLocalHost = () => ["127.0.0.1", "localhost"].includes(location.hostname);

function fitEngineToHost() {
  if ((state.engine === "chatgpt" && !Proxy.localChat) || (state.engine === "ollama" && !onLocalHost())) {
    state.engine = "local";
  }
}

/** The line under the welcome that says what this copy of the site can run. */
function renderEngineHint() {
  const hint = document.getElementById("engineHint");
  if (!hint) return;
  const hosted = !Proxy.localChat && !onLocalHost();
  hint.hidden = aiEnabled() || !hosted;
  hint.textContent = "Lookups only for now. For full investigations, open AI settings, choose Claude and add " +
    "your Anthropic API key. ChatGPT and Ollama work when Aware runs on your own computer.";
}

function aiEnabled() {
  if (state.engine === "ollama") return !!state.ollama;
  return state.engine === "chatgpt" ? Proxy.localChat : state.engine === "claude" && !!state.apiKey;
}

function wireSettings() {
  const engine = document.getElementById("engineSelect");
  function showEngine() {
    document.getElementById("ollamaFields").hidden = engine.value !== "ollama";
    document.getElementById("chatgptNote").hidden = engine.value !== "chatgpt";
    document.getElementById("claudeFields").hidden = engine.value !== "claude";
  }
  engine.addEventListener("change", showEngine);
  els.settingsBtn.addEventListener("click", () => {
    for (const [value, ok, note] of [["chatgpt", Proxy.localChat, "ChatGPT · Subscription (on your computer only)"],
                                     ["ollama", onLocalHost(), "Ollama · On-device model (on your computer only)"]]) {
      const opt = engine.querySelector(`option[value="${value}"]`);
      if (!opt) continue;
      opt.disabled = !ok;
      if (!ok) opt.textContent = note;
    }
    engine.value = state.engine;
    document.getElementById("ollamaName").value = state.ollama;
    document.getElementById("autoScene").checked = state.autoScene;
    document.getElementById("autonomous").checked = state.autonomous;
    showEngine();
    els.apiKeyInput.value = state.apiKey;
    els.modelSelect.value = state.model;
    els.routingSelect.value = state.routing;
    for (const [name, input] of Object.entries(els.liveKeyInputs)) {
      input.value = state.liveKeys[name] || "";
    }
    els.settingsModal.classList.add("open");
  });
  els.closeSettings.addEventListener("click", () => els.settingsModal.classList.remove("open"));
  els.settingsModal.addEventListener("click", e => {
    if (e.target === els.settingsModal) els.settingsModal.classList.remove("open");
  });
  els.saveSettings.addEventListener("click", () => {
    const ollama = document.getElementById("ollamaName").value.trim();
    if (engine.value === "ollama" && !ollama) {
      document.getElementById("ollamaInfo").textContent = "Choose an installed local model first.";
      return;
    }
    state.ollama = ollama;
    awarePrefs.setItem("aware_ollama", ollama);
    if (engine.value !== state.engine) {
      Tables.clear();
      state.agentHistory = [];
      state.sentImages = [];
      setInvestigationMetadata([]);
      Workspace.detachCase();
    }
    state.autoScene = document.getElementById("autoScene").checked;
    awarePrefs.setItem("aware_auto_scene", state.autoScene ? "on" : "off");
    state.autonomous = document.getElementById("autonomous").checked;
    awarePrefs.setItem("aware_autonomous", state.autonomous ? "on" : "off");
    state.engine = engine.value;
    awarePrefs.setItem("aware_engine", state.engine);
    state.apiKey = els.apiKeyInput.value.trim();
    state.model = els.modelSelect.value;
    state.routing = els.routingSelect.value === "on" ? "on" : "off";
    awarePrefs.setItem("aware_api_key", state.apiKey);
    awarePrefs.setItem("aware_model", state.model);
    awarePrefs.setItem("aware_routing", state.routing);

    const liveKeys = {};
    for (const [name, input] of Object.entries(els.liveKeyInputs)) {
      const val = input.value.trim();
      if (val) liveKeys[name] = val;
    }
    state.liveKeys = liveKeys;
    awarePrefs.setItem("aware_live_keys", JSON.stringify(liveKeys));

    els.settingsModal.classList.remove("open");
    updateModeBadge();
    const addedLive = Object.keys(liveKeys).length;
    pushBotMessage(
      (state.engine === "chatgpt"
        ? (Proxy.localChat ? "Using **ChatGPT** through local Codex." : "ChatGPT selected. Start Aware with **npm run local** on your computer.")
        : state.engine === "ollama" ? "Using Ollama on this computer."
        : aiEnabled() ? `Using Claude with **${state.model}**.` : "Using local directory and lookups.") +
        (addedLive > 0 ? ` ${addedLive} live-lookup key(s) saved.` : ""),
      []
    );
  });
  els.clearSettings.addEventListener("click", () => {
    state.apiKey = "";
    state.liveKeys = {};
    awarePrefs.removeItem("aware_api_key");
    awarePrefs.removeItem("aware_live_keys");
    els.apiKeyInput.value = "";
    for (const input of Object.values(els.liveKeyInputs)) input.value = "";
    updateModeBadge();
  });
}

/* ---------------- Chat readability ---------------- */

const WORKER_MODEL = "claude-haiku-4-5";

const FONT_STEPS = [13, 14, 16, 18, 20, 22];


/**
 * Text size and chat width, persisted per browser. Both drive CSS variables so
 * every chat element scales from one place rather than each needing its own rule.
 */
function applyChatPrefs() {
  const root = document.documentElement;
  root.style.setProperty("--chat-fs", `${FONT_STEPS[state.fontStep]}px`);

  if (els.fontDown) els.fontDown.disabled = state.fontStep === 0;
  if (els.fontUp) els.fontUp.disabled = state.fontStep === FONT_STEPS.length - 1;

}

function wireChatPrefs() {
  const step = delta => {
    state.fontStep = Math.min(FONT_STEPS.length - 1, Math.max(0, state.fontStep + delta));
    awarePrefs.setItem("aware_font_step", String(state.fontStep));
    applyChatPrefs();
  };
  els.fontDown.addEventListener("click", () => step(-1));
  els.fontUp.addEventListener("click", () => step(1));
  applyChatPrefs();
}

function updateModeBadge() {
  renderEngineHint();
  document.getElementById("depthBar").hidden = !["chatgpt","ollama"].includes(state.engine);
  const base = state.engine === "chatgpt"
    ? (Proxy.localChat ? "ChatGPT · Subscription" : "ChatGPT · Local server required")
    : state.engine === "ollama" ? "Ollama · Local" : aiEnabled() ? `AI mode · ${state.model}` : "Local mode";
  els.modeBadge.textContent = state.autonomous && aiEnabled() ? `${base} · Autonomous` : base;
  els.modeBadge.dataset.short = base.split(" · ")[0];
  els.modeBadge.classList.toggle("ai-on", aiEnabled());
  els.modeBadge.title = (Proxy.available
    ? "Served by server.js — lookups run server-side, so CORS-blocked sources work"
    : "Static hosting — only CORS-friendly sources can be queried from the browser")
    + (Proxy.build ? `\nBuild ${Proxy.build}` : "");
}

/* Sentinel theme's header status line: real facts only (connection, build,
   proxy sources), plus a UTC clock. Hidden by CSS in every other theme. */
function renderSentinelTicker() {
  const $ = id => document.getElementById(id);
  if (!$("sentinelTicker")) return;
  const secure = location.protocol === "https:" || ["localhost", "127.0.0.1"].includes(location.hostname);
  $("stLink").textContent = secure ? "LINK SECURE" : "LINK OPEN";
  $("stLink").classList.toggle("ok", secure);
  $("stBuild").textContent = Proxy.build ? String(Proxy.build).slice(0, 7).toUpperCase() : "STATIC";
  const vals = Object.values(Proxy.sources || {});
  $("stSources").textContent = Proxy.available ? `${vals.filter(Boolean).length}/${vals.length}` : "DIRECT";
  if (!renderSentinelTicker.timer) {
    const tick = () => { $("stClock").textContent = new Date().toISOString().slice(11, 19); };
    tick(); renderSentinelTicker.timer = setInterval(tick, 1000);
  }
}
