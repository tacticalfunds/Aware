/**
 * Entity collection with provenance.
 *
 * As an investigation runs it turns up coordinates, domains, addresses, wallets,
 * handles and place names, and until now those existed only inside prose. That
 * makes the write-up unauditable: "Larimer Street" read exactly the same whether a
 * lookup returned it or the model inferred it from architecture.
 *
 * So every entity is recorded with the tool that produced it and the step it
 * appeared at. Two entities seen in the same tool result are linked — "these came
 * back together" — and correlate.js adds the second kind of edge: separate
 * findings that point at the same thing (a handle that is an email's local part,
 * two profiles sharing an avatar). Those are leads with a stated reason, never a
 * merge into "the same person".
 *
 * Extraction is deliberately conservative: well-formed patterns only, and the
 * richer fields (names, locations, join dates, avatars) only from the known line
 * formats of the profile tools — never from free prose. A missed entity is a gap;
 * a wrong one is a false lead in an evidence log.
 */

const TYPE_LABELS = {
  coordinates: "Coordinates", ipv4: "IP addresses", email: "Email addresses",
  domain: "Domains", btc: "Bitcoin addresses", eth: "Ethereum addresses", url: "URLs",
  name: "Names searched", username: "Accounts and handles", person: "Person names",
  phone: "Phone numbers", location: "Profile locations", created: "Accounts created",
  avatar: "Avatars"
};

// Anchored on a known TLD shape; a bare "photo.jpg" must not qualify.
const DOMAIN_RE_SRC = "(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+(?:com|org|net|io|co|uk|de|fr|es|nl|ru|cn|jp|gov|edu|info|biz|dev|app|xyz|me|tv|us|ca|au|it|se|no|fi|pl|br|in|za|social)";
const FILE_SUFFIX = /\.(jpe?g|png|gif|webp|svg|css|js|json|html?|txt|pdf)$/i;

const ENTITY_PATTERNS = [
  {
    type: "coordinates",
    // Four decimal places minimum — fewer is a rounded figure, not a fix.
    re: /(-?\d{1,2}\.\d{4,})\s*,\s*(-?\d{1,3}\.\d{4,})/g,
    take: m => coordValue(m[1], m[2]),
    valid: m => Math.abs(+m[1]) <= 90 && Math.abs(+m[2]) <= 180
  },
  {
    type: "ipv4",
    re: /\b((?:\d{1,3}\.){3}\d{1,3})\b/g,
    take: m => m[1],
    valid: m => m[1].split(".").every(o => +o <= 255) && !/^0\./.test(m[1])
  },
  {
    type: "email",
    re: /\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g,
    take: m => m[1].toLowerCase()
  },
  {
    type: "domain",
    re: new RegExp(`\\b(${DOMAIN_RE_SRC})\\b`, "gi"),
    take: m => m[1].toLowerCase(),
    valid: m => !FILE_SUFFIX.test(m[1])
  },
  {
    type: "btc",
    re: /\b(bc1[a-z0-9]{25,62}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})\b/g,
    take: m => m[1]
  },
  {
    type: "eth",
    re: /\b(0x[a-fA-F0-9]{40})\b/g,
    take: m => m[1].toLowerCase()
  },
  {
    type: "url",
    re: /\bhttps?:\/\/[^\s<>"')\]]+/g,
    take: m => m[0].replace(/[.,;:]+$/, "")
  }
];

const coordValue = (lat, lon) => `${Number(lat).toFixed(6)}, ${Number(lon).toFixed(6)}`;
const isDomain = s => new RegExp(`^${DOMAIN_RE_SRC}$`, "i").test(s) && !FILE_SUFFIX.test(s);

/*
 * Names the agent asked about. A place name cannot be regexed out of prose
 * reliably, but the tool inputs say exactly which names were searched — better
 * evidence than any pattern match, and it captures the ones that did NOT resolve
 * too, which matter just as much.
 */
const NAME_INPUTS = {
  osm_find_named: i => i.name,
  geocode: i => i.place,
  place_search: i => i.query,
  place_photos: i => i.query
};

/*
 * Identifiers the agent put into a tool. They are recorded as searched, not as
 * reported: a result echoing its own query back is not a second source.
 */
const INPUT_IDS = {
  dns_lookup: i => [["domain", i.domain]],
  cert_subdomains: i => [["domain", i.domain]],
  urlscan_history: i => [["domain", i.domain]],
  domain_registration: i => [["domain", i.domain]],
  malware_url_check: i => [["domain", i.host]],
  ip_info: i => [["ipv4", i.ip]],
  shodan_host: i => [["ipv4", i.ip]],
  abuseipdb_check: i => [["ipv4", i.ip]],
  network_ownership: i => [["ipv4", i.ip]],
  virustotal_report: i => [[isDomain(String(i.target || "")) ? "domain" : "ipv4", i.target]],
  btc_address: i => [["btc", i.address]],
  eth_balance: i => [["eth", i.address]],
  email_breaches: i => [["email", i.email]],
  phone_lookup: i => [["phone", i.number]],
  researcher_lookup: i => [["person", i.name]],
  username_enumeration: i => [["handle", i.username]],
  github_lookup: i => i.search ? [] : [["handle", i.username]],
  gitlab_lookup: i => [["handle", i.username]],
  reddit_lookup: i => i.search ? [] : [["handle", i.username]],
  bluesky_lookup: i => [["handle", i.handle]],
  mastodon_lookup: i => [["handle", i.username]]
};

/* ---------- profile tools ---------- */

/*
 * Each profile tool prints a fixed line format (see agent.js and tools/records.js).
 * Parsing those lines — and only those — is what makes a display name or a
 * location trustworthy enough to record: the same words in a web search snippet
 * could belong to anyone. Search modes return other people, so they parse to null.
 */
const line = (text, label) => {
  const m = text.match(new RegExp(`^\\s*${label}:\\s*(.+)$`, "m"));
  return m ? m[1].trim() : null;
};
const dateOf = s => (String(s || "").match(/\d{4}-\d{2}-\d{2}/) || [null])[0];

const PROFILE_PARSERS = {
  github_lookup(input, text) {
    const m = !input.search && text.match(/^Account: (\S+)(?: \((.+)\))?$/m);
    if (!m) return null;
    return {
      platform: "GitHub", handle: m[1], name: m[2], location: line(text, "Location"),
      created: dateOf(line(text, "Joined")), avatar: line(text, "Avatar"),
      linkText: [line(text, "Link"), line(text, "Bio")]
    };
  },
  gitlab_lookup(input, text) {
    const m = text.match(/^GitLab: (.+) \(@([^)\s]+)\) — id/m);
    if (!m) return null;
    return {
      platform: "GitLab", handle: m[2], name: m[1], location: line(text, "Location"),
      created: dateOf(line(text, "Joined")), avatar: line(text, "Avatar"),
      linkText: [line(text, "Bio")], self: line(text, "Profile")
    };
  },
  reddit_lookup(input, text) {
    const m = !input.search && text.match(/^u\/(\S+)$/m);
    if (!m) return null;
    return { platform: "Reddit", handle: m[1], created: dateOf(line(text, "Created")), linkText: [] };
  },
  bluesky_lookup(input, text) {
    const m = text.match(/^@(\S+?)(?: — (.+))?$/m);
    if (!m) return null;
    return {
      platform: "Bluesky", handle: m[1], name: m[2], created: dateOf(line(text, "Created")),
      avatar: line(text, "Avatar"), linkText: [line(text, "Bio")]
    };
  },
  mastodon_lookup(input, text) {
    const m = text.match(/^@([^@\s]+)@(\S+) — (.+)$/m);
    if (!m) return null;
    return {
      platform: `Mastodon (${m[2]})`, handle: m[1], name: m[3] === "(no display name)" ? null : m[3],
      created: dateOf(line(text, "Joined")), avatar: line(text, "Avatar"),
      linkText: [line(text, "Bio"), line(text, "Profile fields")], self: line(text, "Profile")
    };
  }
};

/** The comparable core of a handle: Bluesky's .bsky.social suffix is not part of it. */
function handleCore(handle, platform) {
  let h = String(handle || "").replace(/^@/, "");
  if (platform === "Bluesky") {
    h = /\.bsky\.social$/i.test(h) ? h.replace(/\.bsky\.social$/i, "") : registrableDomain(h).split(".")[0];
  }
  return normHandle(h);
}

/*
 * Account URLs whose path is just a handle. Restricted to profile tool output
 * (see observe) so a search result listing strangers' profiles never mints them.
 */
const ACCOUNT_HOSTS = [
  [/^github\.com$/, /^\/([A-Za-z0-9-]{1,39})$/, "GitHub"],
  [/^gitlab\.com$/, /^\/([A-Za-z0-9_.-]{2,})$/, "GitLab"],
  [/^(twitter|x)\.com$/, /^\/([A-Za-z0-9_]{1,15})$/, "X/Twitter"],
  [/^instagram\.com$/, /^\/([A-Za-z0-9_.]{1,30})$/, "Instagram"],
  [/^reddit\.com$/, /^\/u(?:ser)?\/([A-Za-z0-9_-]{3,20})$/, "Reddit"],
  [/^bsky\.app$/, /^\/profile\/([A-Za-z0-9.-]+)$/, "Bluesky"],
  [/^t\.me$/, /^\/([A-Za-z0-9_]{5,32})$/, "Telegram"],
  [/^keybase\.io$/, /^\/([A-Za-z0-9_]{2,16})$/, "Keybase"],
  [/^linkedin\.com$/, /^\/in\/([A-Za-z0-9_-]{3,100})$/, "LinkedIn"],
  [/^youtube\.com$/, /^\/@([A-Za-z0-9_.-]{3,30})$/, "YouTube"],
  [/^tiktok\.com$/, /^\/@([A-Za-z0-9_.]{2,24})$/, "TikTok"],
  [/^medium\.com$/, /^\/@([A-Za-z0-9_.-]{1,30})$/, "Medium"]
];
const RESERVED_PATHS = /^(about|login|signup|search|explore|settings|home|orgs|features|pricing|topics|help|share|intent|i|p|in|user|profile)$/i;

function accountFromUrl(norm) {
  const slash = norm.indexOf("/");
  if (slash < 0) return null;
  const host = norm.slice(0, slash), path = norm.slice(slash);
  for (const [h, p, platform] of ACCOUNT_HOSTS) {
    if (!h.test(host)) continue;
    const m = path.match(p);
    if (m && !RESERVED_PATHS.test(m[1])) return { platform, handle: m[1] };
  }
  return null;
}

/** Links in a profile's bio/website/fields lines: full URLs, or bare domains with a path. */
function profileLinks(texts) {
  const out = [];
  const re = new RegExp(`https?:\\/\\/[^\\s<>"'),·]+|\\b${DOMAIN_RE_SRC}(?![a-z0-9-])(?:\\/[^\\s<>"'),·]*)?`, "gi");
  for (const t of texts.filter(Boolean)) {
    for (const m of t.matchAll(re)) {
      const raw = m[0].replace(/[.,;:]+$/, "");
      if (FILE_SUFFIX.test(raw.split("/")[0])) continue;
      // An email's domain also matches the bare-domain pattern; skip it when the
      // character before is '@'.
      if (m.index > 0 && t[m.index - 1] === "@") continue;
      out.push(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    }
  }
  return [...new Set(out)];
}

// Free-text locations that place nobody.
const NON_PLACES = /^(earth|the internet|internet|worldwide|world|everywhere|anywhere|online|remote|nowhere|here|home|planet earth|the moon|cyberspace|localhost)$/i;

/** First+last name shape: 2–4 words of letters, no digits, not just the handle again. */
function looksLikeName(name, handle) {
  if (!name) return false;
  const words = name.trim().split(/\s+/);
  if (words.length < 2 || words.length > 4) return false;
  if (!words.every(w => /^[\p{L}][\p{L}'’.\-]*$/u.test(w))) return false;
  return normHandle(name) !== normHandle(handle);
}

/* ---------- the log ---------- */

function makeEntityLog() {
  return {
    items: new Map(),   // key -> entity (see add)
    // JSON-encoded [keyA, keyB] -> count. Entity keys contain spaces, so a
    // plain string separator cannot be split back apart reliably.
    links: new Map(),
    profiles: [],       // one record per profile result, for profile-to-profile rules
    infra: new Map(),   // domain -> { ips, ns, sources } from DNS and RDAP results
    notified: new Map(),// connection pair -> strength already told to the agent
    order: 0,
    obsCount: 0,

    /**
     * Record one sighting. `reported` is false when the value only came from the
     * tool's own input (or the result echoed that input back) — searched, not found.
     */
    add(type, value, tool, step, obs, opts = {}) {
      const v = String(value || "").trim();
      if (!v || v.length > 200) return null;
      const key = opts.key || `${type} ${v}`;
      let e = this.items.get(key);
      if (!e) {
        e = {
          key, type, label: TYPE_LABELS[type] || type, value: opts.display || v,
          norm: opts.norm ?? v.toLowerCase(), sources: new Set(), reported: new Set(),
          steps: new Set(), obs: new Set(), first: this.order++, places: []
        };
        Object.assign(e, opts.extra || {});
        this.items.set(key, e);
      }
      e.sources.add(tool);
      if (opts.reported !== false) e.reported.add(tool);
      e.steps.add(step);
      e.obs.add(obs);
      return key;
    },

    addAccount(platform, handle, ctx, reported) {
      const h = String(handle || "").replace(/^@/, "").trim();
      if (!h) return null;
      const searched = platform === "searched";
      return this.add("username", h, ctx.tool, ctx.step, ctx.obs, {
        key: `username ${platform}:${h.toLowerCase()}`,
        display: searched ? h : `${h} (${platform})`,
        norm: handleCore(h, platform),
        reported,
        extra: { platform, handle: h, searched }
      });
    },

    addTyped(type, raw, ctx, reported) {
      const v = String(raw || "").trim();
      if (!v) return null;
      switch (type) {
        case "domain": return isDomain(v) ? this.add("domain", v.toLowerCase(), ctx.tool, ctx.step, ctx.obs,
          { norm: registrableDomain(v), reported }) : null;
        case "email": return /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(v) ? this.add("email", v.toLowerCase(), ctx.tool, ctx.step, ctx.obs,
          { norm: normEmail(v), reported }) : null;
        case "phone": {
          const e164 = normPhone(v);
          return e164 ? this.add("phone", e164, ctx.tool, ctx.step, ctx.obs, { norm: e164, reported }) : null;
        }
        case "ipv4": return /^(\d{1,3}\.){3}\d{1,3}$/.test(v) ? this.add("ipv4", v, ctx.tool, ctx.step, ctx.obs, { reported }) : null;
        case "btc": return this.add("btc", v, ctx.tool, ctx.step, ctx.obs, { norm: v, reported });
        case "eth": return /^0x[a-f0-9]{40}$/i.test(v) ? this.add("eth", v.toLowerCase(), ctx.tool, ctx.step, ctx.obs, { reported }) : null;
        case "person": return this.add("person", v, ctx.tool, ctx.step, ctx.obs, { norm: foldText(v), reported });
        case "handle": return this.addAccount("searched", v, ctx, false);
        default: return null;
      }
    },

    /** Scan one tool result. Everything found here is linked to everything else. */
    observe(tool, input, text, step) {
      input = input || {};
      const ctx = { tool, step, obs: ++this.obsCount };
      const body = typeof text === "string" ? text : "";
      const echo = JSON.stringify(input).toLowerCase();
      const isEcho = v => echo.includes(String(v).toLowerCase());
      const found = [];
      const skipUrls = new Set();

      const asked = NAME_INPUTS[tool];
      if (asked) {
        const name = asked(input);
        if (name) found.push(this.add("name", name, tool, step, ctx.obs, { reported: false }));
      }

      const profile = PROFILE_PARSERS[tool] ? PROFILE_PARSERS[tool](input, body) : null;
      for (const [type, raw] of (INPUT_IDS[tool] ? INPUT_IDS[tool](input) : [])) {
        // A profile that came back supersedes the bare "searched" handle.
        if (type === "handle" && profile) continue;
        found.push(this.addTyped(type, raw, ctx, false));
      }
      if (profile) found.push(...this.observeProfile(profile, ctx, isEcho, skipUrls));

      found.push(...this.scanPatterns(body, ctx, isEcho, skipUrls));
      found.push(...this.scanPhones(body, input, ctx));
      this.notePlaces(tool, input, body);
      this.noteInfrastructure(tool, input, body, ctx);

      const keys = [...new Set(found.filter(Boolean))];
      for (let i = 0; i < keys.length; i++) {
        for (let j = i + 1; j < keys.length; j++) {
          const pair = JSON.stringify([keys[i], keys[j]].sort());
          this.links.set(pair, (this.links.get(pair) || 0) + 1);
        }
      }
    },

    observeProfile(p, ctx, isEcho, skipUrls) {
      const found = [];
      const account = this.addAccount(p.platform, p.handle, ctx, !isEcho(p.handle));
      found.push(account);
      const rec = { obs: ctx.obs, tool: ctx.tool, platform: p.platform, account, links: [], linkedAccounts: [] };

      if (looksLikeName(p.name, p.handle)) found.push(this.addTyped("person", p.name, ctx, true));

      if (p.location && !NON_PLACES.test(p.location.trim()) && /\p{L}{2,}/u.test(p.location)) {
        rec.place = normPlace(p.location);
        found.push(this.add("location", p.location, ctx.tool, ctx.step, ctx.obs, { norm: rec.place }));
      }
      if (p.created) {
        rec.date = p.created;
        found.push(this.add("created", `${p.created} (${p.platform})`, ctx.tool, ctx.step, ctx.obs,
          { norm: p.created, extra: { date: p.created, platform: p.platform } }));
      }
      // Mastodon serves one shared placeholder to every account without a picture.
      if (p.avatar && /^https?:\/\//.test(p.avatar) && !/\/missing\.png/.test(p.avatar)) {
        rec.avatarNorm = normUrl(p.avatar);
        skipUrls.add(p.avatar);
        found.push(this.add("avatar", p.avatar, ctx.tool, ctx.step, ctx.obs, { norm: rec.avatarNorm }));
      }

      const selfNorm = p.self ? normUrl(p.self) : null;
      for (const url of profileLinks(p.linkText || [])) {
        const norm = normUrl(url);
        if (norm === selfNorm) continue;
        const key = this.add("url", url, ctx.tool, ctx.step, ctx.obs, { norm });
        found.push(key);
        rec.links.push({ key, norm });
        const acc = accountFromUrl(norm);
        if (acc && !(acc.platform === p.platform && normHandle(acc.handle) === normHandle(p.handle))) {
          const k = this.addAccount(acc.platform, acc.handle, ctx, true);
          found.push(k);
          rec.linkedAccounts.push(k);
        }
      }
      this.profiles.push(rec);
      return found;
    },

    scanPatterns(body, ctx, isEcho, skipUrls) {
      const found = [];
      // Emails are masked before the domain pass: "alice@example.com" must not
      // also count as a sighting of example.com, or the email-domain rule would
      // fire on every address against itself.
      // Avatar URLs are masked the same way: their image host (gravatar.com,
      // a CDN) is not a domain anyone is investigating.
      let masked = body.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, m => " ".repeat(m.length));
      for (const u of skipUrls) masked = masked.split(u).join(" ".repeat(u.length));
      for (const pat of ENTITY_PATTERNS) {
        const src = pat.type === "domain" ? masked : body;
        pat.re.lastIndex = 0;
        let m, guard = 0;
        while ((m = pat.re.exec(src)) && guard++ < 400) {
          if (pat.valid && !pat.valid(m)) continue;
          const v = pat.take(m);
          if (pat.type === "url" && skipUrls.has(v)) continue;
          const reported = !isEcho(v);
          if (pat.type === "coordinates") {
            const [lat, lon] = v.split(", ").map(Number);
            found.push(this.add("coordinates", v, ctx.tool, ctx.step, ctx.obs, { reported, extra: { lat, lon } }));
          } else if (pat.type === "email" || pat.type === "domain") {
            found.push(this.addTyped(pat.type, v, ctx, reported));
          } else {
            found.push(this.add(pat.type, v, ctx.tool, ctx.step, ctx.obs,
              { reported, norm: pat.type === "url" ? normUrl(v) : undefined }));
          }
        }
      }
      return found;
    },

    /*
     * Phones only in international form (+CC…) or on an "E.164:" line, and only
     * when libphonenumber says the number is valid. A national-format digit run
     * cannot be told apart from an order number without knowing the country.
     */
    scanPhones(body, input, ctx) {
      const found = [];
      const asked = normPhone(input.number);
      const re = /(?<![\w+])\+\d[\d\s\-().]{6,18}\d/g;
      for (const m of body.matchAll(re)) {
        if (/\.\d{4,}/.test(m[0])) continue; // a coordinate, not a number
        const e164 = normPhone(m[0].replace(/[\s\-().]/g, ""));
        if (e164) found.push(this.add("phone", e164, ctx.tool, ctx.step, ctx.obs, { norm: e164, reported: e164 !== asked }));
      }
      return found;
    },

    /** Geocoder lines "Name — [where —] lat, lon": remember which place each point is. */
    notePlaces(tool, input, body) {
      if (tool !== "geocode" && tool !== "place_search") return;
      const query = input.place || input.query || null;
      for (const ln of body.split("\n")) {
        const m = ln.match(/^(.+?) — (?:(.*?) — )?(-?\d{1,2}\.\d{4,}),\s*(-?\d{1,3}\.\d{4,})\s*$/);
        if (!m) continue;
        const e = this.items.get(`coordinates ${coordValue(m[3], m[4])}`);
        if (e) e.places.push({ name: m[1].replace(/\s*\[[^\]]*\]$/, ""), where: m[2] || null, query });
      }
    },

    /** A-records and nameservers per queried domain, for the shared-infrastructure rule. */
    noteInfrastructure(tool, input, body, ctx) {
      const dom = String(input.domain || "").toLowerCase();
      if (!isDomain(dom) || (tool !== "dns_lookup" && tool !== "domain_registration")) return;
      if (!this.infra.has(dom)) this.infra.set(dom, { ips: new Set(), ns: new Set(), sources: new Set() });
      const rec = this.infra.get(dom);
      rec.sources.add(tool);
      const a = line(body, "A");
      if (a) a.split(/,\s*/).filter(x => /^(\d{1,3}\.){3}\d{1,3}$/.test(x)).forEach(x => rec.ips.add(x));
      const ns = line(body, "Nameservers");
      if (ns) ns.split(/,\s*/).forEach(x => x && rec.ns.add(x.toLowerCase().replace(/\.$/, "")));
    },

    connections() {
      return typeof correlateLog === "function" ? correlateLog(this) : [];
    },

    /**
     * Connections the agent has not been told about yet (or that got stronger),
     * possible or better. Marks them told, so each is mentioned once.
     */
    newConnections() {
      const fresh = [];
      for (const c of this.connections()) {
        const r = rankOf(c.strength);
        if (r < rankOf("possible")) continue;
        if (this.notified.has(c.pair) && this.notified.get(c.pair) >= r) continue;
        this.notified.set(c.pair, r);
        fresh.push(c);
      }
      return fresh;
    },

    /** One compact text block for the agent, or "" when there is nothing new. */
    connectionNote(max = 8) {
      const fresh = this.newConnections();
      if (!fresh.length) return "";
      const val = k => this.items.get(k)?.value || k;
      const lines = fresh.slice(0, max).map(c =>
        `- [${c.strength}] ${val(c.a)}${c.b ? ` ↔ ${val(c.b)}` : ""}: ${c.reason} (from ${c.sources.join(", ")})`);
      if (fresh.length > max) lines.push(`- …and ${fresh.length - max} more on the evidence board.`);
      return "Connections noticed (automatic, verify before relying on them — consistent with a link, not proof of one):\n" +
        lines.join("\n");
    },

    /*
     * Serialisation, so a case can carry its evidence across follow-up turns and
     * page reloads. Sets and Maps do not survive JSON.stringify — they come out
     * as {} — so each is spelled out as an array here and rebuilt in fromJSON.
     * JSON.stringify calls toJSON on its own, so a log nested anywhere in a
     * case record serialises correctly without the caller knowing it is special.
     */
    toJSON() {
      return {
        v: 1,
        items: [...this.items.values()].map(e => ({
          ...e,
          sources: [...e.sources], reported: [...e.reported], steps: [...e.steps], obs: [...e.obs],
          places: e.places.map(p => ({ ...p }))
        })),
        links: [...this.links.entries()],
        profiles: this.profiles.map(p => ({ ...p, links: p.links.map(l => ({ ...l })), linkedAccounts: [...p.linkedAccounts] })),
        infra: [...this.infra.entries()].map(([d, r]) => [d, { ips: [...r.ips], ns: [...r.ns], sources: [...r.sources] }]),
        notified: [...this.notified.entries()],
        order: this.order,
        obsCount: this.obsCount
      };
    },

    /**
     * Replaces this log's contents with a serialised one and returns the log.
     * The input may come from a case file someone else wrote, so nothing in it is
     * trusted: every field is type-checked, strings are capped, and only the
     * fields the log and correlate.js actually read are copied over. Anything
     * malformed is dropped rather than repaired — a missing entity is a gap, an
     * invented one is a false lead.
     */
    fromJSON(data) {
      const arr = v => Array.isArray(v) ? v : [];
      const str = (v, n = 500) => typeof v === "string" ? v.slice(0, n) : null;
      const num = v => typeof v === "number" && Number.isFinite(v) ? v : null;
      const strs = v => arr(v).filter(x => typeof x === "string").map(x => x.slice(0, 200));
      const nums = v => arr(v).filter(x => num(x) !== null);

      this.items = new Map();
      this.links = new Map();
      this.profiles = [];
      this.infra = new Map();
      this.notified = new Map();
      if (!data || typeof data !== "object") { this.order = this.obsCount = 0; return this; }

      for (const raw of arr(data.items).slice(0, 5000)) {
        const key = str(raw?.key, 400), type = str(raw?.type, 40);
        if (!key || !type) continue;
        const e = {
          key, type, label: TYPE_LABELS[type] || type,
          value: str(raw.value) ?? "", norm: str(raw.norm) ?? "",
          sources: new Set(strs(raw.sources)), reported: new Set(strs(raw.reported)),
          steps: new Set(nums(raw.steps)), obs: new Set(nums(raw.obs)),
          first: num(raw.first) ?? 0,
          places: arr(raw.places).filter(p => p && typeof p === "object").slice(0, 50)
            .map(p => ({ name: str(p.name) ?? "", where: str(p.where), query: str(p.query) }))
        };
        // The extras that add()'s callers attach (see addAccount, scanPatterns,
        // observeProfile). A new one has to be listed here or it is lost on restore.
        if (num(raw.lat) !== null) e.lat = raw.lat;
        if (num(raw.lon) !== null) e.lon = raw.lon;
        if (str(raw.platform)) e.platform = str(raw.platform, 100);
        if (str(raw.handle)) e.handle = str(raw.handle, 200);
        // An account is only comparable through its handle, and the correlator
        // reads `handle` and `norm` directly. A file that omits the handle (or
        // carries a norm that does not match it) would otherwise make every later
        // correlation pass throw, so the account is dropped and its norm rebuilt.
        if (type === "username") {
          if (!e.handle || !e.platform) continue;
          e.norm = handleCore(e.handle, e.platform);
          if (!e.norm) continue;
        }
        if (typeof raw.searched === "boolean") e.searched = raw.searched;
        if (str(raw.date)) e.date = str(raw.date, 40);
        this.items.set(key, e);
      }
      for (const pair of arr(data.links).slice(0, 50000)) {
        if (Array.isArray(pair) && typeof pair[0] === "string" && num(pair[1]) !== null) this.links.set(pair[0], pair[1]);
      }
      for (const p of arr(data.profiles).slice(0, 1000)) {
        if (!p || typeof p !== "object" || typeof p.account !== "string") continue;
        const rec = {
          obs: num(p.obs) ?? 0, tool: str(p.tool, 100) ?? "", platform: str(p.platform, 100) ?? "",
          account: p.account.slice(0, 400),
          links: arr(p.links).filter(l => l && typeof l.key === "string" && typeof l.norm === "string")
            .map(l => ({ key: l.key.slice(0, 400), norm: l.norm.slice(0, 500) })),
          linkedAccounts: strs(p.linkedAccounts)
        };
        if (str(p.place)) rec.place = str(p.place);
        if (str(p.date)) rec.date = str(p.date, 40);
        if (str(p.avatarNorm)) rec.avatarNorm = str(p.avatarNorm);
        this.profiles.push(rec);
      }
      for (const pair of arr(data.infra).slice(0, 2000)) {
        if (!Array.isArray(pair) || typeof pair[0] !== "string" || !pair[1] || typeof pair[1] !== "object") continue;
        const r = pair[1];
        this.infra.set(pair[0].slice(0, 300), { ips: new Set(strs(r.ips)), ns: new Set(strs(r.ns)), sources: new Set(strs(r.sources)) });
      }
      for (const pair of arr(data.notified).slice(0, 50000)) {
        if (Array.isArray(pair) && typeof pair[0] === "string" && num(pair[1]) !== null) this.notified.set(pair[0], pair[1]);
      }
      // Counters continue past every restored value, so a new observation can
      // never reuse an obs number and be mistaken for part of an old lookup.
      let maxObs = 0;
      for (const e of this.items.values()) for (const o of e.obs) maxObs = Math.max(maxObs, o);
      for (const p of this.profiles) maxObs = Math.max(maxObs, p.obs);
      this.obsCount = Math.max(num(data.obsCount) ?? 0, maxObs);
      const maxFirst = [...this.items.values()].reduce((m, e) => Math.max(m, e.first + 1), 0);
      this.order = Math.max(num(data.order) ?? 0, maxFirst);
      return this;
    },

    /** Grouped for display, most-corroborated first within each type. */
    snapshot(limit = 60) {
      const connections = this.connections();
      const linked = new Set(connections.flatMap(c => [c.a, c.b]).filter(Boolean));
      const all = [...this.items.entries()]
        .map(([key, e]) => ({
          key, type: e.type, label: e.label, value: e.value, platform: e.platform || null,
          sources: [...e.sources], corroborated: e.reported.size >= 2,
          steps: [...e.steps].sort((a, b) => a - b), first: e.first, connected: linked.has(key)
        }))
        // Entities in a connection are kept even when the board is full: a
        // connection whose endpoint was cut would be unreadable.
        .sort((a, b) => (b.connected - a.connected) || b.sources.length - a.sources.length || a.first - b.first)
        .slice(0, limit);

      const keep = new Set(all.map(e => e.key));
      const links = [...this.links.entries()]
        .map(([pair, count]) => {
          const [a, b] = JSON.parse(pair);
          return { a, b, count, kind: "co-occurrence" };
        })
        .filter(l => keep.has(l.a) && keep.has(l.b));

      const val = k => this.items.get(k)?.value || k;
      const conns = connections
        .filter(c => keep.has(c.a) && (!c.b || keep.has(c.b)))
        .map(c => ({ ...c, aValue: val(c.a), bValue: c.b ? val(c.b) : null }));

      all.sort((a, b) => b.sources.length - a.sources.length || a.first - b.first);
      const groups = [];
      for (const e of all) {
        let g = groups.find(x => x.type === e.type);
        if (!g) groups.push(g = { type: e.type, label: e.label, items: [] });
        g.items.push(e);
      }
      return { total: this.items.size, shown: all.length, groups, entities: all, links, connections: conns };
    }
  };
}
