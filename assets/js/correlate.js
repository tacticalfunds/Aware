/**
 * Correlation: noticing when separate findings point at the same thing.
 *
 * The entity log (entities.js) records what each tool returned. On its own it
 * only knows that two things "came back from the same lookup". An investigator
 * also wants to know that the handle on one profile is the local part of an
 * email found somewhere else, or that two accounts share an avatar and a
 * website. This file turns the log into those connections.
 *
 * Everything here is deterministic and offline: string normalisation, a few
 * fixed rules, distances between coordinates already in the log. No network
 * calls and no model. A rule either fires for a stated reason or it does not,
 * so every connection can be explained in one line and checked by hand.
 *
 * Two principles hold throughout:
 *  - A connection is "consistent with" a link, never proof of one. Nothing
 *    merges two entities into one person; the reader and the agent decide.
 *  - Common strings link everything to everything. "admin", "john" or a
 *    three-letter handle match by accident far more often than by identity, so
 *    those are damped to "weak" no matter which rule fired.
 */

const STRENGTHS = ["weak", "possible", "strong", "confirmed"];

/*
 * Combining independent hints. Each step up is worth three of the step below,
 * so three independent "possible" links make a "strong" one and three weak
 * ones make a "possible". Two weak hints never add up to more than weak.
 */
const STRENGTH_POINTS = { weak: 1, possible: 3, strong: 9, confirmed: 27 };

const rankOf = s => STRENGTHS.indexOf(s);
const capStrength = (s, max) => rankOf(s) > rankOf(max) ? max : s;

/*
 * Handles and name parts that collide by chance. Not exhaustive and not meant
 * to be — it catches the worst offenders. Length is the other half of the
 * damping (see isCommonHandle).
 */
const COMMON_PARTS = new Set([
  "admin", "administrator", "root", "test", "tester", "user", "username", "info", "support",
  "contact", "hello", "hi", "mail", "email", "office", "sales", "team", "help", "guest",
  "demo", "webmaster", "dev", "developer", "official", "real", "the", "noreply", "news",
  "john", "jane", "james", "david", "michael", "mike", "chris", "alex", "sam", "anna",
  "maria", "mary", "robert", "bob", "daniel", "dan", "paul", "peter", "mark", "tom",
  "sarah", "laura", "lisa", "emma", "max", "ben", "nick", "kevin", "jason", "ryan",
  "smith", "jones", "brown", "williams", "johnson", "miller", "davis", "wilson", "taylor",
  "lee", "wang", "li", "zhang", "liu", "chen", "kim", "park", "nguyen", "garcia",
  "martin", "rodriguez", "lopez", "muller", "schmidt", "singh", "kumar", "patel", "khan"
]);

/*
 * Free-mail providers. An email at gmail.com says nothing about gmail.com as
 * a domain under investigation, so these never feed the email-domain rule.
 */
const FREEMAIL = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com",
  "yahoo.com", "ymail.com", "icloud.com", "me.com", "mac.com", "aol.com", "proton.me",
  "protonmail.com", "pm.me", "gmx.com", "gmx.de", "gmx.net", "web.de", "mail.ru",
  "yandex.ru", "yandex.com", "qq.com", "163.com", "126.com", "zoho.com", "tutanota.com",
  "fastmail.com", "hey.com", "mail.com", "users.noreply.github.com"
]);

/*
 * Second-level public suffixes, plus the hosting platforms where every
 * subdomain belongs to someone different. Without the latter, alice.github.io
 * and bob.github.io would reduce to the same "registrable domain".
 */
const MULTI_LABEL_SUFFIXES = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "ltd.uk", "plc.uk", "net.uk",
  "com.au", "net.au", "org.au", "edu.au", "gov.au", "co.nz", "org.nz", "net.nz",
  "co.jp", "ne.jp", "or.jp", "ac.jp", "co.za", "org.za", "com.br", "net.br", "com.cn",
  "com.mx", "co.in", "net.in", "org.in", "ac.in", "co.kr", "com.tr", "com.sg", "com.hk",
  "co.il", "com.ar", "com.tw", "com.my", "com.ph", "com.pl", "com.ua", "co.id",
  "github.io", "gitlab.io", "netlify.app", "vercel.app", "pages.dev", "herokuapp.com",
  "blogspot.com", "wordpress.com", "substack.com", "tumblr.com", "bsky.social", "neocities.org"
]);

/*
 * Nameserver operators that host millions of unrelated domains. Two domains
 * sharing their nameservers share a registrar's default, not an owner.
 */
const MASS_NS = /(domaincontrol\.com|registrar-servers\.com|awsdns|googledomains\.com|wixdns\.net|squarespacedns\.com|name-services\.com|hostgator|bluehost\.com|ovh\.net|namecheaphosting|dns\.google|nsone\.net|azure-dns)/i;

/* ---------- normalisation ---------- */

/** Lowercase, accents stripped: "Müller" and "muller" compare equal. */
function foldText(s) {
  return String(s || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

/** Handles compare without case, a leading @, or the separators people swap: . _ - */
function normHandle(h) {
  return foldText(h).trim().replace(/^@/, "").replace(/[._\-\s]/g, "");
}

const stripTrailingDigits = h => h.replace(/\d+$/, "");

/**
 * Emails compare lowercased; Gmail ignores dots and +tags in the local part, so
 * j.doe+news@googlemail.com and jdoe@gmail.com are the same mailbox.
 */
function normEmail(e) {
  const [local, domain] = String(e || "").toLowerCase().split("@");
  if (!local || !domain) return String(e || "").toLowerCase();
  if (domain === "gmail.com" || domain === "googlemail.com") {
    return `${local.replace(/\+.*$/, "").replace(/\./g, "")}@gmail.com`;
  }
  return `${local}@${domain}`;
}

/** The part of an email to compare against handles: +tag dropped, separators ignored. */
function emailLocalHandle(e) {
  return normHandle(String(e || "").split("@")[0].replace(/\+.*$/, ""));
}

/** a.b.example.co.uk -> example.co.uk; alice.github.io stays alice.github.io. */
function registrableDomain(host) {
  const labels = String(host || "").toLowerCase().replace(/\.$/, "").split(".").filter(Boolean);
  if (labels.length <= 2) return labels.join(".");
  const lastTwo = labels.slice(-2).join(".");
  return MULTI_LABEL_SUFFIXES.has(lastTwo) ? labels.slice(-3).join(".") : lastTwo;
}

/**
 * E.164 via the vendored libphonenumber, or null. Without the library (or for an
 * invalid number) there is no phone entity at all: an unvalidated digit run is
 * as likely to be an order number as a phone.
 */
function normPhone(raw) {
  const lib = typeof libphonenumber !== "undefined" ? libphonenumber : null;
  if (!lib || !raw) return null;
  try {
    const p = lib.parsePhoneNumberFromString(String(raw).trim());
    return p && p.isValid() ? p.number : null;
  } catch {
    return null;
  }
}

/** host/path with no scheme, www, query, fragment or trailing slash. */
function normUrl(u) {
  const m = String(u || "").trim().match(/^(?:[a-z]+:\/\/)?([^/?#\s]+)([^?#\s]*)/i);
  if (!m) return "";
  return `${m[1].toLowerCase().replace(/^www\./, "")}${m[2].replace(/\/+$/, "")}`;
}

/** Place text for comparison: folded, punctuation dropped, commas kept as separators. */
function normPlace(s) {
  return foldText(s).replace(/[^a-z0-9,\s]/g, " ").replace(/\s+/g, " ").replace(/\s*,\s*/g, ",").trim();
}

/** "Berlin, Germany" -> "berlin": the most specific part of a place string. */
function firstPlacePart(s) {
  return normPlace(s).split(",")[0].trim();
}

function haversineKm(a, b) {
  const rad = d => d * Math.PI / 180;
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

function levenshtein(a, b) {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

/** Short or stock handles match by accident; any link resting on one is capped at weak. */
function isCommonHandle(n) {
  return !n || n.length < 4 || COMMON_PARTS.has(n) || COMMON_PARTS.has(stripTrailingDigits(n));
}

/*
 * "Rare" is a guess from shape alone: long enough that two people picking it
 * independently is unlikely. Without a frequency table this is the honest
 * limit of what can be said offline.
 */
function isRareHandle(n) {
  return !isCommonHandle(n) && n.length >= 7;
}

/**
 * The handles a person called "Alice Smith" would plausibly pick:
 * alicesmith (also alice.smith, alice_smith), asmith, alices, smithalice.
 * Returns [{ handle, pattern, common }] or [] when the name is not first + last.
 */
function nameHandleVariants(fullName) {
  const titles = /^(mr|mrs|ms|dr|prof|sir|jr|sr|ii|iii|phd|md)$/;
  const tokens = foldText(fullName).replace(/['’\-]/g, "").replace(/[^a-z\s]/g, " ")
    .split(/\s+/).filter(t => t && !titles.test(t));
  if (tokens.length < 2 || tokens.length > 4) return [];
  const first = tokens[0], last = tokens[tokens.length - 1];
  if (first.length < 2 || last.length < 2) return [];
  const lastCommon = COMMON_PARTS.has(last), firstCommon = COMMON_PARTS.has(first);
  return [
    { handle: first + last, pattern: "first+last", common: lastCommon && firstCommon },
    { handle: first[0] + last, pattern: "initial+last", common: lastCommon },
    { handle: first + last[0], pattern: "first+initial", common: firstCommon },
    { handle: last + first, pattern: "last+first", common: lastCommon && firstCommon }
  ].filter(v => v.handle.length >= 5);
}

/* ---------- the rules ---------- */

/*
 * Every rule calls `emit` with two entity keys (b is null for an entity
 * corroborated on its own). `emit` drops pairs that were only ever seen in one
 * and the same tool result — that is co-occurrence, already shown as such, and
 * not a second independent sighting.
 */
function makeEmitter(items) {
  const out = [];
  const onlyTogether = (a, b) => {
    const oa = items.get(a)?.obs, ob = items.get(b)?.obs;
    return oa && ob && oa.size === 1 && ob.size === 1 && [...oa][0] === [...ob][0];
  };
  // `stated` marks a link the source itself asserts (a profile listing another
  // account): that is worth an edge even from a single result.
  const emit = (a, b, kind, reason, strength, sources, stated = false) => {
    if (!a || a === b) return;
    if (b && !stated && onlyTogether(a, b)) return;
    out.push({ a, b: b || null, kind, reason, strength, sources: [...new Set(sources || [])] });
  };
  return { out, emit };
}

const srcOf = (...es) => es.flatMap(e => e ? [...e.sources] : []);
const byType = (items, type) => [...items.values()].filter(e => e.type === type);
const accountsOf = items => byType(items, "username").filter(e => !e.searched);

/*
 * Platforms and infrastructure that turn up in every other result. github.com
 * appearing in two lookups says nothing about anyone.
 */
const UBIQUITOUS_DOMAINS = new Set([
  "github.com", "gitlab.com", "githubusercontent.com", "gravatar.com", "twitter.com", "x.com",
  "google.com", "googleusercontent.com", "youtube.com", "facebook.com", "instagram.com",
  "linkedin.com", "reddit.com", "redd.it", "bsky.app", "bsky.social", "mastodon.social",
  "wikipedia.org", "wikimedia.org", "archive.org", "openstreetmap.org", "ycombinator.com",
  "duckduckgo.com", "bing.com", "mojeek.com", "cloudflare.com", "amazonaws.com", "orcid.org",
  "openalex.org", "doi.org", "crossref.org", "npmjs.com", "pypi.org", "medium.com", "t.me"
]);

/** The same identifier in results from two or more different tools. */
function ruleCorroborated(items, emit) {
  for (const e of items.values()) {
    if (!["email", "phone", "btc", "eth", "domain", "ipv4"].includes(e.type)) continue;
    if (e.reported.size < 2) continue;
    if (e.type === "domain" && UBIQUITOUS_DOMAINS.has(e.norm)) continue;
    emit(e.key, null, "corroborated",
      `${e.value} appears independently in results from ${[...e.reported].join(" and ")}`,
      "confirmed", [...e.reported]);
  }
}

/** Different spellings of one mailbox (Gmail dots / +tags). */
function ruleEmailVariants(items, emit) {
  const emails = byType(items, "email");
  for (let i = 0; i < emails.length; i++) {
    for (let j = i + 1; j < emails.length; j++) {
      const a = emails[i], b = emails[j];
      if (a.norm !== b.norm) continue;
      const tools = new Set(srcOf(a, b));
      emit(a.key, b.key, "same-identifier",
        `the same Gmail mailbox once dots and +tags are ignored (${a.norm})`,
        tools.size >= 2 ? "confirmed" : "strong", [...tools]);
    }
  }
}

/** Email local part against account handles. */
function ruleEmailHandle(items, emit) {
  for (const em of byType(items, "email")) {
    const local = emailLocalHandle(em.value);
    for (const acc of accountsOf(items)) {
      let strength = null, why = "";
      if (local === acc.norm) {
        strength = "strong"; why = `email local part matches the ${acc.platform} handle`;
      } else if (stripTrailingDigits(local) === stripTrailingDigits(acc.norm) &&
                 stripTrailingDigits(local).length >= 4) {
        strength = "possible"; why = `email local part matches the ${acc.platform} handle apart from trailing digits`;
      }
      if (!strength) continue;
      if (isCommonHandle(local) || isCommonHandle(acc.norm)) {
        strength = "weak"; why += " (common or short string, so this often matches by chance)";
      }
      emit(em.key, acc.key, "email-handle", why, strength, srcOf(em, acc));
    }
  }
}

/** Handles on different accounts that are the same or nearly so. */
function ruleHandleHandle(items, emit) {
  const accs = accountsOf(items);
  for (let i = 0; i < accs.length; i++) {
    for (let j = i + 1; j < accs.length; j++) {
      const a = accs[i], b = accs[j];
      if (!a.norm || !b.norm) continue;
      const sa = stripTrailingDigits(a.norm), sb = stripTrailingDigits(b.norm);
      let strength = null, why = "";
      if (a.norm === b.norm) {
        strength = isRareHandle(a.norm) ? "strong" : "possible";
        why = String(a.handle || "").toLowerCase() === String(b.handle || "").toLowerCase()
          ? `same handle on ${a.platform} and ${b.platform}`
          : `handles match once case and . _ - are ignored (${a.handle} / ${b.handle})`;
        // Looked up on both platforms by the same string the agent typed: the
        // match is by construction, so it says only that both accounts exist.
        if (!a.reported.size && !b.reported.size) {
          strength = "weak"; why += " — both were looked up by this handle, so the match is by construction";
        }
      } else if (sa === sb && sa.length >= 4) {
        strength = "possible"; why = `handles match apart from trailing digits (${a.handle} / ${b.handle})`;
      } else if (Math.min(a.norm.length, b.norm.length) >= 6 && levenshtein(a.norm, b.norm) <= 1) {
        strength = "possible"; why = `handles are one character apart (${a.handle} / ${b.handle})`;
      }
      if (!strength) continue;
      if (isCommonHandle(a.norm) || isCommonHandle(b.norm)) {
        strength = "weak"; why += " (common or short handle)";
      }
      emit(a.key, b.key, "handle-variant", why, strength, srcOf(a, b));
    }
  }
}

/** A person's name against handles and email local parts. */
function ruleNameHandle(items, emit) {
  const targets = [
    ...accountsOf(items).map(e => ({ e, h: e.norm, what: `${e.platform} handle` })),
    ...byType(items, "email").map(e => ({ e, h: emailLocalHandle(e.value), what: "email local part" }))
  ];
  for (const person of byType(items, "person")) {
    const variants = nameHandleVariants(person.value);
    for (const { e, h, what } of targets) {
      const v = variants.find(x => x.handle === h || (x.handle === stripTrailingDigits(h) && h !== x.handle));
      if (!v) continue;
      const common = v.common || isCommonHandle(h);
      emit(person.key, e.key, "name-handle",
        `${what} fits the name as ${v.pattern}${common ? " (common name, so this often matches by chance)" : ""}`,
        common ? "weak" : "possible", srcOf(person, e));
    }
  }
}

/** An email at a domain that is itself in the investigation or on a profile. */
function ruleEmailDomain(items, profiles, emit) {
  for (const em of byType(items, "email")) {
    const dom = registrableDomain(em.value.split("@")[1]);
    if (!dom || FREEMAIL.has(dom) || FREEMAIL.has(em.value.split("@")[1])) continue;
    for (const d of byType(items, "domain")) {
      if (d.norm !== dom) continue;
      emit(em.key, d.key, "email-domain", `email is at ${dom}, which is also in this investigation`,
        "strong", srcOf(em, d));
    }
    for (const p of profiles) {
      const hit = p.links.find(l => registrableDomain(l.norm.split("/")[0]) === dom);
      if (hit) {
        emit(em.key, p.account, "email-domain",
          `email is at ${dom}, the website listed on the ${p.platform} profile`, "strong", [p.tool, ...em.sources]);
      }
    }
  }
}

/* Platform roots are not anyone's website; linking to github.com proves nothing. */
const BARE_PLATFORM = /^(github\.com|gitlab\.com|twitter\.com|x\.com|instagram\.com|facebook\.com|linkedin\.com|youtube\.com|reddit\.com|bsky\.app|linktr\.ee|t\.me|medium\.com|tiktok\.com)$/;

/** Profile against profile: shared links, links to each other, avatar, dates, location. */
function ruleProfiles(items, profiles, emit) {
  for (const p of profiles) {
    for (const target of p.linkedAccounts) {
      const t = items.get(target);
      emit(p.account, target, "profile-link",
        `the ${p.platform} profile links to ${t ? t.value : target}`, "strong", [p.tool], true);
    }
  }
  for (let i = 0; i < profiles.length; i++) {
    for (let j = i + 1; j < profiles.length; j++) {
      const a = profiles[i], b = profiles[j];
      if (!a.account || !b.account || a.account === b.account) continue;
      const tools = [a.tool, b.tool];

      const shared = a.links.filter(l => !BARE_PLATFORM.test(l.norm) && b.links.some(m => m.norm === l.norm));
      for (const l of shared) {
        emit(a.account, b.account, "shared-link", `both profiles list ${l.norm}`, "strong", tools);
      }

      // A perceptual hash (the same photo re-encoded or resized by each platform)
      // would catch far more than identical URLs, which only happen with shared
      // hosts such as Gravatar. Hook: compare a.avatarHash / b.avatarHash here once
      // something computes them; until then only an exact URL match counts.
      if (a.avatarNorm && a.avatarNorm === b.avatarNorm) {
        emit(a.account, b.account, "same-avatar", `same avatar image URL (${a.avatarNorm})`, "strong", tools);
      }

      if (a.date && b.date && a.platform !== b.platform) {
        const days = Math.abs(Date.parse(a.date) - Date.parse(b.date)) / 864e5;
        if (days <= 7) {
          emit(a.account, b.account, "created-close",
            `accounts created ${Math.round(days)} day(s) apart (${a.date} ${a.platform}, ${b.date} ${b.platform})`,
            "weak", tools);
        }
      }

      if (a.place && a.place === b.place) {
        emit(a.account, b.account, "same-location", `both profiles give the location "${a.place}"`, "weak", tools);
      }
    }
  }
}

/* Photo tools return points near a location by construction; they corroborate nothing. */
const NEARBY_BY_DESIGN = new Set(["place_photos", "street_imagery"]);

/** Coordinates from different tools that land close together. Nearest two per point. */
function ruleCoordinates(items, emit) {
  const pts = byType(items, "coordinates")
    .filter(e => [...e.sources].some(t => !NEARBY_BY_DESIGN.has(t)));
  const pairs = [];
  for (let i = 0; i < pts.length; i++) {
    for (let j = i + 1; j < pts.length; j++) {
      const a = pts[i], b = pts[j];
      if ([...a.sources].some(t => b.sources.has(t))) continue;
      const km = haversineKm(a, b);
      if (km <= 25) pairs.push({ a, b, km });
    }
  }
  pairs.sort((x, y) => x.km - y.km);
  const used = new Map();
  for (const { a, b, km } of pairs) {
    if ((used.get(a.key) || 0) >= 2 || (used.get(b.key) || 0) >= 2) continue;
    used.set(a.key, (used.get(a.key) || 0) + 1);
    used.set(b.key, (used.get(b.key) || 0) + 1);
    const dist = km < 1 ? `${Math.round(km * 1000)} m` : `${km.toFixed(1)} km`;
    emit(a.key, b.key, "nearby", `points from different tools ${dist} apart`,
      km <= 2 ? "strong" : "possible", srcOf(a, b));
  }
}

/** A profile's free-text location against places a geocoder resolved. */
function ruleLocationPlace(items, emit) {
  const coords = byType(items, "coordinates").filter(c => c.places.length);
  for (const loc of byType(items, "location")) {
    const want = firstPlacePart(loc.value);
    if (want.length < 3) continue;
    for (const c of coords) {
      const hit = c.places.find(p =>
        [p.name, p.where, p.query].some(s => s && firstPlacePart(s) === want));
      if (hit) {
        emit(loc.key, c.key, "location-geocoded",
          `profile location "${loc.value}" matches the geocoded place "${hit.name}"`, "possible", srcOf(loc, c));
      }
    }
  }
}

/** Two different domains on the same IP or the same nameservers. */
function ruleInfrastructure(items, infra, emit) {
  const doms = [...infra.entries()];
  for (let i = 0; i < doms.length; i++) {
    for (let j = i + 1; j < doms.length; j++) {
      const [da, ia] = doms[i], [db, ib] = doms[j];
      if (registrableDomain(da) === registrableDomain(db)) continue;
      const ka = `domain ${da}`, kb = `domain ${db}`;
      const tools = [...ia.sources, ...ib.sources];
      const ips = [...ia.ips].filter(x => ib.ips.has(x));
      if (ips.length) {
        emit(ka, kb, "shared-ip", `both resolve to ${ips.slice(0, 3).join(", ")} (shared hosting and CDNs do this too — check ip_info)`,
          "strong", tools);
      }
      const ns = [...ia.ns].filter(x => ib.ns.has(x));
      if (ns.length) {
        const mass = ns.every(n => MASS_NS.test(n));
        const all = ns.length === ia.ns.size && ns.length === ib.ns.size;
        emit(ka, kb, "shared-ns", `share nameservers ${ns.slice(0, 2).join(", ")}${mass ? " (a mass-hosting default)" : ""}`,
          mass ? "weak" : all ? "strong" : "possible", tools);
      }
    }
  }
}

/**
 * Several links between the same pair add up. The strongest single link sets
 * the floor; independent rules (different kinds) add points on top. Two hits
 * from one rule — two shared URLs, say — count once, since people paste the
 * same set of links everywhere.
 */
function combineLinks(raw) {
  const byPair = new Map();
  for (const l of raw) {
    const pk = l.b ? JSON.stringify([l.a, l.b].sort()) : JSON.stringify([l.a]);
    if (!byPair.has(pk)) byPair.set(pk, []);
    byPair.get(pk).push(l);
  }
  const out = [];
  for (const [pair, links] of byPair) {
    const bestPerKind = new Map();
    for (const l of links) {
      const cur = bestPerKind.get(l.kind);
      if (!cur || rankOf(l.strength) > rankOf(cur.strength)) bestPerKind.set(l.kind, l);
    }
    const parts = [...bestPerKind.values()].sort((x, y) => rankOf(y.strength) - rankOf(x.strength));
    const points = parts.reduce((s, l) => s + STRENGTH_POINTS[l.strength], 0);
    const fromPoints = [...STRENGTHS].reverse().find(s => points >= STRENGTH_POINTS[s]);
    const strength = STRENGTHS[Math.max(rankOf(parts[0].strength), rankOf(fromPoints))];
    out.push({
      pair, a: parts[0].a, b: parts[0].b,
      kind: parts.length > 1 ? "combined" : parts[0].kind,
      kinds: parts.map(l => l.kind),
      reason: parts.map(l => parts.length > 1 ? `${l.reason} [${l.strength}]` : l.reason).join("; "),
      strength,
      sources: [...new Set(parts.flatMap(l => l.sources))]
    });
  }
  return out.sort((x, y) => rankOf(y.strength) - rankOf(x.strength));
}

/**
 * All connections the log currently supports, combined per pair, strongest first.
 * `log` is the object makeEntityLog() returns.
 */
function correlateLog(log) {
  const { out, emit } = makeEmitter(log.items);
  ruleCorroborated(log.items, emit);
  ruleEmailVariants(log.items, emit);
  ruleEmailHandle(log.items, emit);
  ruleHandleHandle(log.items, emit);
  ruleNameHandle(log.items, emit);
  ruleEmailDomain(log.items, log.profiles, emit);
  ruleProfiles(log.items, log.profiles, emit);
  ruleCoordinates(log.items, emit);
  ruleLocationPlace(log.items, emit);
  ruleInfrastructure(log.items, log.infra, emit);
  return combineLinks(out.filter(l => log.items.has(l.a) && (!l.b || log.items.has(l.b))));
}
