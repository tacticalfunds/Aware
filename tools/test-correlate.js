#!/usr/bin/env node
/**
 * Fixture tests for entity extraction and correlation.
 *
 * Usage:  node tools/test-correlate.js
 *
 * Loads the browser scripts (libphonenumber, correlate.js, entities.js) into one
 * vm context, exactly as the page's script tags would, then feeds hand-written
 * tool results through makeEntityLog().observe() and checks which connections
 * come out. Every rule has a case that must fire and a case that must not: a
 * correlator is judged as much by the false leads it does not produce.
 *
 * The tool-result strings mirror the line formats the real tools print (see
 * agent.js and assets/js/tools/records.js). If those formats change, these
 * fixtures should change with them.
 */

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const ctx = vm.createContext({ console });
for (const f of ["assets/vendor/libphonenumber-max.js", "assets/js/correlate.js", "assets/js/entities.js"]) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, f), "utf8"), ctx, { filename: f });
}
const api = vm.runInContext("({ makeEntityLog, normEmail, normHandle, registrableDomain, normPhone, nameHandleVariants })", ctx);

let pass = 0, fail = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) pass++;
  else { fail++; failures.push(`${name}${detail ? `\n      ${detail}` : ""}`); }
}

/* Build a log from [tool, input, text] rows, each a separate observation/step. */
function run(rows) {
  const log = api.makeEntityLog();
  rows.forEach(([tool, input, text], i) => log.observe(tool, input, text, i));
  return log;
}
const valueOf = (log, k) => (k && log.items.get(k)?.value) || k;
function find(log, pred) {
  return log.connections().filter(c => pred({ ...c, av: valueOf(log, c.a), bv: c.b ? valueOf(log, c.b) : "" }));
}
const between = (log, x, y) => find(log, c =>
  (c.av.includes(x) && c.bv.includes(y)) || (c.av.includes(y) && c.bv.includes(x)));
const dump = log => log.connections().map(c => `${c.strength} ${valueOf(log, c.a)} <-> ${valueOf(log, c.b)}: ${c.reason}`).join(" | ") || "(none)";

function expectLink(name, log, x, y, strength) {
  const hits = between(log, x, y);
  const ok = hits.length && (!strength || hits.some(h => h.strength === strength));
  check(name, ok, `wanted ${strength || "any"} ${x} <-> ${y}; got: ${dump(log)}`);
}
function expectNoLink(name, log, x, y, atLeast = "possible") {
  const order = ["weak", "possible", "strong", "confirmed"];
  const hits = between(log, x, y).filter(h => order.indexOf(h.strength) >= order.indexOf(atLeast));
  check(name, !hits.length, `unexpected: ${dump(log)}`);
}

/* ---- fixtures: the real tools' line formats ---- */

const github = (login, extra = {}) => [
  `Account: ${login}${extra.name ? ` (${extra.name})` : ""}`,
  extra.bio && `Bio: ${extra.bio}`,
  extra.location && `Location: ${extra.location}`,
  extra.email && `Public email: ${extra.email}`,
  extra.blog && `Link: ${extra.blog}`,
  extra.avatar && `Avatar: ${extra.avatar}`,
  `Joined: ${extra.joined || "2016-04-02"} · 12 repos · 40 followers`
].filter(Boolean).join("\n");

const gitlab = (user, extra = {}) => [
  `GitLab: ${extra.name || user} (@${user}) — id 4242`,
  `   State: active`,
  `   Joined: ${extra.joined || "2019-01-10"}`,
  extra.location && `   Location: ${extra.location}`,
  extra.bio && `   Bio: ${extra.bio}`,
  `   Profile: https://gitlab.com/${user}`,
  extra.avatar && `   Avatar: ${extra.avatar}`
].filter(Boolean).join("\n");

const mastodon = (user, instance, extra = {}) => [
  `@${user}@${instance} — ${extra.name || "(no display name)"}`,
  extra.bio && `   Bio: ${extra.bio}`,
  `   Joined: ${extra.joined || "2022-11-05"}`,
  `   10 posts · 5 followers · 3 following`,
  `   Profile: https://${instance}/@${user}`,
  extra.avatar && `   Avatar: ${extra.avatar}`,
  extra.fields && `   Profile fields: ${extra.fields}`
].filter(Boolean).join("\n") + "\n\nProfile fields often carry a personal site or another handle.";

const reddit = (user, created) => `u/${user}\nCreated: ${created}\nKarma: 10 post / 20 comment`;
const bluesky = (handle, extra = {}) => [
  `@${handle}${extra.name ? ` — ${extra.name}` : ""}`,
  extra.bio && `Bio: ${extra.bio}`,
  `Followers: 1 · Following: 2 · Posts: 3`,
  `Created: ${extra.created || "2023-05-01"}`,
  extra.avatar && `Avatar: ${extra.avatar}`
].filter(Boolean).join("\n");

/* ---- normalisation ---- */

check("gmail dots and +tag", api.normEmail("J.Doe+news@googlemail.com") === "jdoe@gmail.com");
check("non-gmail keeps dots", api.normEmail("J.Doe@example.com") === "j.doe@example.com");
check("handle separators", api.normHandle("@Alice_Dev.99") === "alicedev99");
check("registrable co.uk", api.registrableDomain("mail.shop.example.co.uk") === "example.co.uk");
check("registrable com.au", api.registrableDomain("www.example.com.au") === "example.com.au");
check("registrable plain", api.registrableDomain("a.b.example.com") === "example.com");
check("github.io is per-user", api.registrableDomain("alice.github.io") === "alice.github.io");
check("phone to E.164", api.normPhone("+44 20 7946 0958") === "+442079460958", api.normPhone("+44 20 7946 0958"));
check("invalid phone rejected", api.normPhone("+1 000 000 0000") === null);

/* ---- extraction ---- */
{
  const log = run([["github_lookup", { username: "k4tgrove" }, github("k4tgrove", {
    name: "Katherine Grove", location: "Leeds, UK", blog: "kgrove.dev",
    avatar: "https://avatars.githubusercontent.com/u/123?v=4", email: "kat@kgrove.dev"
  })]]);
  const types = new Set([...log.items.values()].map(e => e.type));
  for (const t of ["username", "person", "location", "created", "avatar", "url", "email", "domain"]) {
    check(`extracts ${t} from a GitHub profile`, types.has(t), [...types].join(","));
  }
  check("blog without scheme becomes a URL", log.items.has("url https://kgrove.dev"));
  check("avatar is not double-counted as a URL", ![...log.items.values()].some(e => e.type === "url" && /avatars/.test(e.value)));
  check("email domain not counted as a domain sighting", !log.items.has("domain kgrove.dev") ||
    log.items.get("domain kgrove.dev").obs.size === 1);
}
{
  const log = run([["github_lookup", { search: "grove" }, "kgrove — https://github.com/kgrove\nk-grove — https://github.com/k-grove"]]);
  check("github search mints no accounts", ![...log.items.values()].some(e => e.type === "username"));
}
{
  const log = run([["web_search", { query: "x" }, "Call +44 20 7946 0958 or 52.123456, 13.123456 or +1 000 000 0000"]]);
  check("international phone extracted", log.items.has("phone +442079460958"));
  check("invalid phone and coordinates not phones",
    [...log.items.values()].filter(e => e.type === "phone").length === 1);
}
{
  const log = run([["web_search", { query: "x" }, "Jane Smith lives in Paris and wrote about it."]]);
  check("no person names from prose", ![...log.items.values()].some(e => e.type === "person" || e.type === "location"));
}

/* ---- rule: same identifier from two different tools ---- */
{
  const log = run([
    ["github_lookup", { username: "zq_harrow" }, github("zq_harrow", { email: "zq.harrow@protonmail.com" })],
    ["web_search", { query: "zq harrow" }, "Contact: zq.harrow@protonmail.com — personal page"]
  ]);
  const c = find(log, c => !c.b && c.av === "zq.harrow@protonmail.com");
  check("email reported by two tools -> confirmed", c.length && c[0].strength === "confirmed", dump(log));
}
{
  const log = run([
    ["web_search", { query: "a" }, "zq.harrow@protonmail.com"],
    ["web_search", { query: "b" }, "zq.harrow@protonmail.com again"]
  ]);
  check("same tool twice is not corroboration", !find(log, c => !c.b).length, dump(log));
}
{
  const log = run([["email_breaches", { email: "zq.harrow@protonmail.com" }, "zq.harrow@protonmail.com: found in 2 breaches"],
                   ["web_search", { query: "x" }, "zq.harrow@protonmail.com"]]);
  check("a result echoing its own query is not a second source", !find(log, c => !c.b).length, dump(log));
}
{
  const log = run([["github_lookup", { username: "zqh" }, github("zqh", { email: "Zq.Harrow+gh@gmail.com" })],
                   ["web_search", { query: "x" }, "mail zqharrow@gmail.com"]]);
  expectLink("gmail variants across tools -> confirmed", log, "zq.harrow+gh@gmail.com", "zqharrow@gmail.com", "confirmed");
}

{
  const log = run([["github_lookup", { username: "aa11bb" }, github("aa11bb", { bio: "mirror at https://github.com/aa11bb-org/x", avatar: "https://secure.gravatar.com/avatar/1" })],
                   ["web_search", { query: "x" }, "see https://github.com/topics/osint"]]);
  check("ubiquitous platform domains are not corroboration", !find(log, c => !c.b).length, dump(log));
  check("avatar host is not recorded as a domain", !log.items.has("domain secure.gravatar.com"));
}

/* ---- rule: email local part vs handle ---- */
{
  const log = run([["web_search", { query: "x" }, "reach me at velvetmoth@fastmail.com"],
                   ["gitlab_lookup", { username: "velvet.moth" }, gitlab("velvet.moth")]]);
  expectLink("email local = handle after normalisation -> strong", log, "velvetmoth@fastmail.com", "velvet.moth (GitLab)", "strong");
}
{
  const log = run([["web_search", { query: "x" }, "velvetmoth@fastmail.com"],
                   ["reddit_lookup", { username: "velvetmoth1987" }, reddit("velvetmoth1987", "2014-01-01")]]);
  expectLink("email local = handle minus digits -> possible", log, "velvetmoth@fastmail.com", "velvetmoth1987 (Reddit)", "possible");
}
{
  const log = run([["web_search", { query: "x" }, "admin@somecorp.com"],
                   ["reddit_lookup", { username: "admin" }, reddit("admin", "2010-01-01")]]);
  expectNoLink("common local part never above weak", log, "admin@somecorp.com", "admin (Reddit)");
}
{
  const log = run([["web_search", { query: "x" }, "olive.tern@fastmail.com"],
                   ["reddit_lookup", { username: "quartzfinch" }, reddit("quartzfinch", "2014-01-01")]]);
  expectNoLink("unrelated email and handle", log, "olive.tern", "quartzfinch", "weak");
}

/* ---- rule: handle variants ---- */
{
  const log = run([["github_lookup", { username: "nightjar_lab" }, github("nightjar_lab", { blog: "https://x.com/nightjarlab" })],
                   ["reddit_lookup", { username: "nightjarlab" }, reddit("nightjarlab", "2015-02-02")]]);
  expectLink("profile links to an account -> strong", log, "nightjar_lab (GitHub)", "nightjarlab (X/Twitter)", "strong");
  expectLink("handles equal after normalisation, independently found -> strong", log, "nightjarlab (X/Twitter)", "nightjarlab (Reddit)", "strong");
}
{
  const log = run([["mastodon_lookup", { username: "corvidae", instance: "mastodon.social" }, mastodon("corvidae", "mastodon.social", { fields: "Code=https://github.com/corvidae7" })],
                   ["github_lookup", { username: "corvidae7" }, github("corvidae7")]]);
  expectLink("trailing digits -> possible (plus stated profile link)", log, "corvidae (Mastodon", "corvidae7 (GitHub)");
  const h = find(log, c => c.kinds.includes("handle-variant"));
  check("trailing-digit variant is listed with its reason", h.length && /trailing digits/.test(h[0].reason), dump(log));
}
{
  const log = run([["github_lookup", { username: "marbletide" }, github("marbletide")],
                   ["gitlab_lookup", { username: "marbletide" }, gitlab("marbletide")]]);
  expectNoLink("same handle looked up on both is by construction (weak only)", log, "marbletide (GitHub)", "marbletide (GitLab)");
  expectLink("…but still drawn as weak", log, "marbletide (GitHub)", "marbletide (GitLab)", "weak");
}
{
  const log = run([["mastodon_lookup", { username: "x", instance: "m.example" }, mastodon("x", "m.example", { fields: "a=https://github.com/marbletides · b=https://gitlab.com/marbletide" })],
                   ["github_lookup", { username: "marbletides" }, github("marbletides")],
                   ["gitlab_lookup", { username: "marbletide" }, gitlab("marbletide")]]);
  expectLink("one character apart, >=6 chars -> possible", log, "marbletides (GitHub)", "marbletide (GitLab)", "possible");
}
{
  const log = run([["mastodon_lookup", { username: "x", instance: "m.example" }, mastodon("x", "m.example", { fields: "a=https://github.com/test1 · b=https://gitlab.com/test" })],
                   ["github_lookup", { username: "test1" }, github("test1")],
                   ["gitlab_lookup", { username: "test" }, gitlab("test")]]);
  expectNoLink("common handle variants capped at weak", log, "test1 (GitHub)", "test (GitLab)");
}
{
  const log = run([["mastodon_lookup", { username: "x", instance: "m.example" }, mastodon("x", "m.example", { fields: "a=https://github.com/jo1 · b=https://gitlab.com/jo2" })],
                   ["github_lookup", { username: "jo1" }, github("jo1")],
                   ["gitlab_lookup", { username: "jo2" }, gitlab("jo2")]]);
  expectNoLink("short handles never above weak", log, "jo1 (GitHub)", "jo2 (GitLab)");
}

/* ---- rule: person name vs handle ---- */
{
  const log = run([["researcher_lookup", { name: "Ottoline Wexford" }, "ORCID — no records."],
                   ["reddit_lookup", { username: "owexford" }, reddit("owexford", "2018-01-01")],
                   ["web_search", { query: "x" }, "ottoline.wexford@fastmail.com"]]);
  expectLink("initial+last -> possible", log, "Ottoline Wexford", "owexford (Reddit)", "possible");
  expectLink("first.last email -> possible", log, "Ottoline Wexford", "ottoline.wexford@fastmail.com", "possible");
}
{
  const log = run([["researcher_lookup", { name: "John Smith" }, "ORCID — 400 records."],
                   ["reddit_lookup", { username: "jsmith" }, reddit("jsmith", "2018-01-01")]]);
  expectNoLink("common name parts capped at weak", log, "John Smith", "jsmith (Reddit)");
}
{
  const log = run([["github_lookup", { username: "owexford" }, github("owexford", { name: "Ottoline Wexford" })]]);
  expectNoLink("name and handle from the same profile are co-occurrence, not a connection", log, "Ottoline Wexford", "owexford", "weak");
}

/* ---- rule: email domain ---- */
{
  const log = run([["dns_lookup", { domain: "brackenfold.io" }, "A: 203.0.113.7"],
                   ["web_search", { query: "x" }, "write to lena@brackenfold.io"]]);
  expectLink("email at a domain under investigation -> strong", log, "lena@brackenfold.io", "brackenfold.io", "strong");
}
{
  const log = run([["github_lookup", { username: "lenab" }, github("lenab", { blog: "https://brackenfold.io/about" })],
                   ["web_search", { query: "x" }, "lena@brackenfold.io"]]);
  expectLink("email at a profile's website -> strong", log, "lena@brackenfold.io", "lenab (GitHub)", "strong");
}
{
  const log = run([["dns_lookup", { domain: "gmail.com" }, "MX: x"], ["web_search", { query: "x" }, "someone@gmail.com"]]);
  expectNoLink("free-mail domains never link", log, "someone@gmail.com", "gmail.com", "weak");
}

/* ---- rule: shared link / avatar / created dates / location ---- */
{
  const av = "https://secure.gravatar.com/avatar/abc123?s=80&d=identicon";
  const log = run([["github_lookup", { username: "fernwhistle" }, github("fernwhistle", { blog: "https://fern.example.org/", avatar: av, joined: "2019-01-08" })],
                   ["gitlab_lookup", { username: "fw_dev" }, gitlab("fw_dev", { bio: "site: fern.example.org", avatar: "https://secure.gravatar.com/avatar/abc123?s=40", joined: "2019-01-12" })]]);
  const c = between(log, "fernwhistle (GitHub)", "fw_dev (GitLab)");
  check("shared link + avatar + close dates combine", c.length && c[0].kind === "combined" &&
    ["shared-link", "same-avatar", "created-close"].every(k => c[0].kinds.includes(k)), dump(log));
  check("…to strong (two strong + one weak)", c.length && c[0].strength === "strong", dump(log));
}
{
  const log = run([["github_lookup", { username: "aaa111x" }, github("aaa111x", { blog: "https://github.com", joined: "2019-01-01" })],
                   ["gitlab_lookup", { username: "bbb222y" }, gitlab("bbb222y", { bio: "https://github.com", joined: "2021-06-01" })]]);
  expectNoLink("a bare platform root is nobody's website; dates far apart", log, "aaa111x", "bbb222y", "weak");
}
{
  const log = run([["mastodon_lookup", { username: "a", instance: "one.example" }, mastodon("aaaa", "one.example", { avatar: "https://one.example/avatars/original/missing.png" })],
                   ["mastodon_lookup", { username: "b", instance: "two.example" }, mastodon("bbbb", "two.example", { avatar: "https://one.example/avatars/original/missing.png", joined: "2017-01-01" })]]);
  expectNoLink("Mastodon's placeholder avatar is not a shared avatar", log, "aaaa", "bbbb", "weak");
}
{
  const log = run([["reddit_lookup", { username: "p1" }, reddit("pelicanrow", "2020-03-01")],
                   ["bluesky_lookup", { handle: "x" }, bluesky("quillfeather.bsky.social", { created: "2020-03-05" })]]);
  expectLink("creation dates within 7 days -> weak", log, "pelicanrow (Reddit)", "quillfeather.bsky.social (Bluesky)", "weak");
  expectNoLink("…and never more than weak alone", log, "pelicanrow", "quillfeather");
}
{
  const log = run([["reddit_lookup", { username: "p1" }, reddit("pelicanrow", "2020-03-01")],
                   ["bluesky_lookup", { handle: "x" }, bluesky("quillfeather.bsky.social", { created: "2020-04-05" })]]);
  expectNoLink("creation dates 35 days apart", log, "pelicanrow", "quillfeather", "weak");
}

/* ---- rule: coordinates ---- */
{
  const log = run([["image_metadata", { image: 1 }, "GPS: 51.507400, -0.127800"],
                   ["geocode", { place: "Trafalgar Square" }, "Trafalgar Square, London — 51.508000, -0.128000"]]);
  expectLink("coordinates < 2 km from different tools -> strong", log, "51.507400", "51.508000", "strong");
}
{
  const log = run([["image_metadata", { image: 1 }, "GPS: 51.507400, -0.127800"],
                   ["ip_info", { ip: "198.51.100.1" }, "Coordinates: 51.6000, -0.3000"]]);
  expectLink("coordinates < 25 km -> possible", log, "51.507400", "51.600000", "possible");
}
{
  const log = run([["image_metadata", { image: 1 }, "GPS: 51.507400, -0.127800"],
                   ["geocode", { place: "Paris" }, "Paris, France — 48.856600, 2.352200"]]);
  expectNoLink("far-apart coordinates", log, "51.507400", "48.856600", "weak");
}
{
  const log = run([["geocode", { place: "Springfield" }, "Springfield, IL — 39.781700, -89.650100\nSpringfield, IL (dup) — 39.790000, -89.640000"],
                   ["geocode", { place: "Springfield centre" }, "Springfield centre — 39.799000, -89.644000"]]);
  check("coordinates from the same tool are not cross-checked", !log.connections().length, dump(log));
}

/* ---- rule: profile location vs geocoded place ---- */
{
  const log = run([["gitlab_lookup", { username: "tidewrack" }, gitlab("tidewrack", { location: "Bergen, Norway" })],
                   ["geocode", { place: "Bergen" }, "Bergen, Vestland, Norge — 60.392900, 5.324100"]]);
  expectLink("profile location matches a geocoded place -> possible", log, "Bergen, Norway", "60.392900", "possible");
}
{
  const log = run([["gitlab_lookup", { username: "tidewrack" }, gitlab("tidewrack", { location: "Earth" })],
                   ["geocode", { place: "Bergen" }, "Bergen, Vestland, Norge — 60.392900, 5.324100"]]);
  check("non-place location text is ignored", ![...log.items.values()].some(e => e.type === "location"));
}

/* ---- rule: shared infrastructure ---- */
{
  const log = run([["dns_lookup", { domain: "alpha-shop.com" }, "A: 203.0.113.50\nMX: mx.alpha-shop.com"],
                   ["dns_lookup", { domain: "beta-deals.net" }, "A: 203.0.113.50, 203.0.113.51"]]);
  expectLink("two domains on one IP -> strong", log, "alpha-shop.com", "beta-deals.net", "strong");
}
{
  const log = run([["domain_registration", { domain: "alpha-shop.com" }, "Domain: alpha-shop.com\nNameservers: ns1.domaincontrol.com, ns2.domaincontrol.com"],
                   ["domain_registration", { domain: "beta-deals.net" }, "Domain: beta-deals.net\nNameservers: ns1.domaincontrol.com, ns2.domaincontrol.com"]]);
  expectNoLink("mass-hosting nameservers are weak only", log, "alpha-shop.com", "beta-deals.net");
}
{
  const log = run([["domain_registration", { domain: "alpha-shop.com" }, "Nameservers: ns1.privatedns-a.org, ns2.privatedns-a.org"],
                   ["domain_registration", { domain: "beta-deals.net" }, "Nameservers: ns1.privatedns-a.org, ns2.privatedns-a.org"]]);
  expectLink("identical uncommon nameservers -> strong", log, "alpha-shop.com", "beta-deals.net", "strong");
}
{
  const log = run([["dns_lookup", { domain: "alpha-shop.com" }, "A: 203.0.113.50"],
                   ["dns_lookup", { domain: "gamma-other.org" }, "A: 198.51.100.9"]]);
  expectNoLink("different IPs", log, "alpha-shop.com", "gamma-other.org", "weak");
}

/* ---- combining weak/possible upward ---- */
{
  // Three independent "possible" hints between the same pair -> strong.
  const log = api.makeEntityLog();
  log.items.set("x a", { key: "x a", value: "a", obs: new Set([1]), sources: new Set(["t1"]) });
  log.items.set("x b", { key: "x b", value: "b", obs: new Set([2]), sources: new Set(["t2"]) });
  const combined = vm.runInContext("combineLinks", ctx)([
    { a: "x a", b: "x b", kind: "k1", reason: "r1", strength: "possible", sources: [] },
    { a: "x a", b: "x b", kind: "k2", reason: "r2", strength: "possible", sources: [] },
    { a: "x b", b: "x a", kind: "k3", reason: "r3", strength: "possible", sources: [] }
  ]);
  check("3 possible -> strong", combined.length === 1 && combined[0].strength === "strong", JSON.stringify(combined));
  check("combined reason lists each", combined[0] && ["r1", "r2", "r3"].every(r => combined[0].reason.includes(r)));
  const two = vm.runInContext("combineLinks", ctx)([
    { a: "x a", b: "x b", kind: "k1", reason: "r1", strength: "weak", sources: [] },
    { a: "x a", b: "x b", kind: "k2", reason: "r2", strength: "weak", sources: [] }
  ]);
  check("2 weak stay weak", two[0].strength === "weak");
  const same = vm.runInContext("combineLinks", ctx)([
    { a: "x a", b: "x b", kind: "k1", reason: "r1", strength: "possible", sources: [] },
    { a: "x a", b: "x b", kind: "k1", reason: "r1b", strength: "possible", sources: [] },
    { a: "x a", b: "x b", kind: "k1", reason: "r1c", strength: "possible", sources: [] }
  ]);
  check("repeats of one rule do not combine", same[0].strength === "possible");
}

/* ---- the agent note ---- */
{
  const log = run([["web_search", { query: "x" }, "velvetmoth@fastmail.com"]]);
  check("no note when nothing is connected", log.connectionNote() === "");
  log.observe("gitlab_lookup", { username: "velvet.moth" }, gitlab("velvet.moth"), 1);
  const note = log.connectionNote();
  check("note lists the new connection", /Connections noticed/.test(note) && /velvet\.moth \(GitLab\)/.test(note), note);
  check("note is not repeated", log.connectionNote() === "");
  log.observe("github_lookup", { username: "zz" }, github("zz", { email: "velvetmoth@fastmail.com" }), 2);
  const again = log.connectionNote();
  check("a strengthened connection is reported again", /confirmed/.test(again), again);
  const snap = log.snapshot();
  check("snapshot carries connections with values", snap.connections.length && snap.connections[0].aValue, JSON.stringify(snap.connections[0]));
}

/* ---- serialisation: a case carries its log across turns and reloads ---- */
{
  const log = run([
    ["github_lookup", { username: "k4tgrove" }, github("k4tgrove", {
      name: "Katherine Grove", location: "Leeds, UK", blog: "kgrove.dev",
      avatar: "https://avatars.githubusercontent.com/u/123?v=4"
    })],
    ["dns_lookup", { domain: "kgrove.dev" }, "A: 192.0.2.10\nNameservers: ns1.example-dns.net"],
    ["geocode", { place: "Leeds" }, "Leeds — West Yorkshire — 53.796330, -1.547160"]
  ]);
  log.connectionNote();   // marks what the agent has been told
  const before = log.snapshot();
  const wire = JSON.parse(JSON.stringify(log));
  const back = api.makeEntityLog().fromJSON(wire);
  const after = back.snapshot();

  check("round-trip keeps every entity", after.total === before.total, `${before.total} -> ${after.total}`);
  check("round-trip keeps Sets as Sets", [...back.items.values()].every(e =>
    e.sources instanceof vm.runInContext("Set", ctx) && e.obs instanceof vm.runInContext("Set", ctx)));
  check("round-trip keeps sources", JSON.stringify(after.entities.map(e => [e.key, e.sources])) ===
    JSON.stringify(before.entities.map(e => [e.key, e.sources])));
  check("round-trip keeps co-occurrence links", after.links.length === before.links.length);
  check("round-trip keeps connections", JSON.stringify(after.connections) === JSON.stringify(before.connections),
    `${before.connections.length} vs ${after.connections.length}`);
  check("round-trip keeps infrastructure", back.infra.get("kgrove.dev")?.ips.has("192.0.2.10"));
  check("round-trip keeps places", back.items.get("coordinates 53.796330, -1.547160")?.places.length === 1);
  check("round-trip keeps coordinates extras", back.items.get("coordinates 53.796330, -1.547160")?.lat === 53.79633);
  // Key order may differ (extras are copied in a fixed order), so compare canonically.
  const canon = v => JSON.stringify(v, (k, x) => x && typeof x === "object" && !Array.isArray(x)
    ? Object.fromEntries(Object.keys(x).sort().map(key => [key, x[key]])) : x);
  check("serialised form is stable", canon(JSON.parse(JSON.stringify(back))) === canon(wire));
  check("told connections are not re-told after restore", back.connectionNote() === "");
  check("counters continue past restored observations", back.obsCount >= log.obsCount && back.order >= log.order);
}
{
  // A correlation that needs one finding from before the reload and one after.
  const log = run([["web_search", { query: "x" }, "velvetmoth@fastmail.com"]]);
  const back = api.makeEntityLog().fromJSON(JSON.parse(JSON.stringify(log)));
  back.observe("gitlab_lookup", { username: "velvet.moth" }, gitlab("velvet.moth"), 0);
  expectLink("correlation spans a restore", back, "velvetmoth@fastmail.com", "velvet.moth");
  check("note fires for a connection found after restore", /velvet\.moth/.test(back.connectionNote()));
  const keys = [...back.items.values()].flatMap(e => [...e.obs]);
  check("new observation gets a fresh obs number", new Set(keys).size >= 2);
}
{
  // Hostile or malformed input: dropped, never thrown on.
  const bad = api.makeEntityLog().fromJSON({
    items: [null, 7, { key: 1 }, { key: "email x@y.com", type: "email", value: "x@y.com", sources: "nope", obs: [1, "2"] }],
    links: [["a", "b"], 5], profiles: [{ account: 3 }], infra: [["d", null]], notified: "x", obsCount: "9"
  });
  check("malformed items are dropped", bad.items.size === 1, String(bad.items.size));
  const e = bad.items.get("email x@y.com");
  check("malformed fields coerce to empty", e && e.sources.size === 0 && e.obs.size === 1);
  check("malformed links/profiles/infra dropped", bad.links.size === 0 && bad.profiles.length === 0 && bad.infra.size === 0);
  check("garbage in -> empty log", api.makeEntityLog().fromJSON("junk").items.size === 0);
  check("restored malformed log still snapshots", bad.snapshot().total === 1);
}
{
  // Accounts without a handle used to reach the correlator with norm "" and
  // crash the handle rule (a.handle.toLowerCase()) on every later run.
  const log = api.makeEntityLog().fromJSON({
    items: [
      { key: "username GitHub:a", type: "username", value: "a", sources: ["github_lookup"], reported: ["github_lookup"] },
      { key: "username GitLab:b", type: "username", value: "b", sources: ["gitlab_lookup"], reported: ["gitlab_lookup"] },
      { key: "username GitHub:velvetmoth", type: "username", value: "velvetmoth (GitHub)", platform: "GitHub",
        handle: "velvetmoth", norm: "something-else", sources: ["github_lookup"], reported: ["github_lookup"], obs: [1] }
    ]
  });
  check("handle-less accounts are dropped on restore", log.items.size === 1, String(log.items.size));
  check("account norm is rebuilt from its handle", log.items.get("username GitHub:velvetmoth")?.norm === "velvetmoth");
  let threw = null;
  try { log.connectionNote(); log.snapshot(); } catch (err) { threw = err; }
  check("correlation survives a malformed restore", !threw, threw && threw.message);
}

console.log(`${pass} passed, ${fail} failed`);
if (fail) {
  console.log("\nFailures:\n" + failures.map(f => `  - ${f}`).join("\n"));
  process.exit(1);
}
