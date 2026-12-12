# Aware — OSINT Tool Concierge

A single-page website that puts an OSINT (open-source intelligence) toolkit behind
one AI chatbot. Inspired by curated toolkit pages like
[start.me/p/L1rEYQ/osint4all](https://start.me/p/L1rEYQ/osint4all), it bundles
**3,469 tools across 44 investigation categories** into one searchable directory
with a chat concierge on top.

## Where the tools come from

Two provenance tiers, both marked in `assets/js/tools-data.js`:

- **165 hand-written entries** (`curated: true`) — description and tags written by
  hand, URL checked when added.
- **~3,300 imported entries** — merged and deduplicated from four public
  awesome-OSINT collections:
  [edwardtay/awesome-OSINT](https://github.com/edwardtay/awesome-OSINT),
  [cipher387/osint_stuff_tool_collection](https://github.com/cipher387/osint_stuff_tool_collection),
  [jivoi/awesome-osint](https://github.com/jivoi/awesome-osint) and
  [Ph055a/OSINT_Collection](https://github.com/Ph055a/OSINT_Collection).

**Caveat worth knowing:** imported links are inherited from those upstream lists
and are *not* individually verified — link rot is normal in collections this size,
so expect some dead links. About 1,300 imported entries have no upstream
description; those cards fall back to showing their original section heading.

Regenerate the merged dataset with the scripts described in
[`tools/README.md`](tools/README.md).

## Structure

```
index.html               Page shell: chat panel + directory panel + settings modal
assets/css/styles.css    Base styling (dark theme, two-column layout)
assets/css/compact.css   Phone layout — see "Phones that lie about their width"
assets/css/narrow.css    Extra stacking under ~560px
server.js                Static host + lookup/tile/image proxy (see Deploying)
investigate.js           Investigations started from Discord, run server-side (see below)
assets/js/tools-data.js  Tool database: categories -> tools (name, url, desc, tags)
assets/js/chatbot.js     Chat brain: keyword matcher, workflow library, Claude API call
assets/js/live-lookup.js Target extraction + real API calls for the live-lookup feature
assets/js/agent.js       Autonomous investigation agent (Claude tool-use loop + vision)
assets/js/tools/         Agent tool groups: geo, image, metadata, visual, photos, records
assets/js/main.js        UI wiring: rendering, search/filter, chat, settings
assets/js/casefile.js    Case files: browser storage, validation, report export
tools/                   Scripts that regenerate tools-data.js from upstream lists
```

### Phones that lie about their width

The phone layout lives in its own stylesheet loaded with a `media` attribute,
rather than inside an `@media` block, because some browsers do not lay the page
out at the width the device actually is.

Safari's **Request Desktop Website** and many in-app WebViews ignore the viewport
meta tag and lay the page out at ~980px, then scale the result down to fit. Every
`max-width` media query resolves to the desktop layout, so a 390px phone renders
two columns side by side — which is the correct rendering *for a 980px viewport*,
and no CSS can tell the two cases apart.

`screen.width` and the pointer type still describe the real device, so a short
script in `index.html` uses them: when they say phone and the layout viewport says
desktop, it flips `compact.css` to `media="all"`. Keeping the rules in one file
means there is still only one copy of them, and the media attributes stay in place
so ordinary desktop resizing is untouched.

A browser doing this also scales the text down with everything else. The layout
proportions come out right, but type ends up around 40% size — the real fix for
that is turning the browser setting off, or opening the site in Safari/Chrome
proper rather than an in-app browser.

No build step, no dependencies for local use — open `index.html` directly or serve
the folder with any static file server (e.g. `python3 -m http.server`).

## Deploying

- **GitHub Pages** — Settings → Pages → Deploy from a branch → pick this branch,
  `/ (root)`. No build step needed.
- **Netlify / Vercel** — drag the folder onto app.netlify.com/drop for an instant
  URL, or connect the GitHub repo for auto-deploy on push.
- **Railway (recommended)** — `npm start` runs `server.js`, which serves the site
  *and* the lookup proxy, so the agent gets its full tool surface. No dependencies;
  Node 18+ only. In Railway: New Project → Deploy from GitHub repo → select this
  repo/branch → Settings → Networking → Generate Domain.

  Optionally set any of these as Railway environment variables to enable the
  credentialed sources for everyone using your deployment, without anyone pasting
  keys into a browser. **[KEYS.md](KEYS.md)** covers what each one is worth, in the
  order they change what the agent can actually do — `BRAVE_KEY` and
  `MAPILLARY_TOKEN` first, since without them web search is a scrape that gets
  rate-limited and street-level imagery is a manual handoff. The server also names
  the ones you have not set on every startup.
  `GET /api/sources` reports which are configured, along with the basemap layers
  available to the plan view.

Overpass — the OSM query backend behind `osm_nearby` and `osm_find_named` — rate
limits hard (429) and sheds load (504). `server.js` retries across four public
mirrors with a growing backoff and caches successful queries for ten minutes, so
a transient outage costs the agent nothing; only a genuine dead end reaches it,
and the error says how many attempts were spent.

Retrying without a deadline turned out to be its own failure. Eight attempts at a
30-second timeout is four minutes on one lookup, holding a connection open the
whole time without sending a byte — which nothing survives: the edge proxy or the
browser drops it, and the page reports the generic `Failed to fetch`. Every lookup
now has a **total budget of 22 seconds**, retries included, with the clock starting
when the request arrives rather than when it reaches the front of a queue. An
attempt that cannot finish inside the budget is never started, and the error says
so.

Sources marked `serial` — Overpass is the only one — are queued one at a time. The
agent fires tool calls in parallel by design, which is right for independent
lookups and wrong for a rate-limited one: the public instances allocate a couple of
slots per IP, so two simultaneous queries from a single turn mostly buy two 429s.

On the client, every proxy call carries a 35-second deadline and translates a
network failure into something the agent can act on. `fetch` rejects with a bare
`TypeError` for every network-level problem, carrying no status and no explanation;
handed to the model verbatim it reads as though the lookup returned nothing, when
in fact it never ran.

Static hosting (GitHub Pages, Netlify drop) still works, but without `server.js`
there's no proxy — the agent falls back to the handful of CORS-friendly sources plus
the manual handoff, the mode badge drops the "· proxy" suffix, and the plan view
draws its geometry on a plain grid instead of aerial imagery.

## How the chatbot works

Two modes, switchable from the "AI settings" button in the header:

- **Local mode (default)** — no account or key needed. A keyword matcher scores
  every tool against your message, and a small library of hand-written
  investigation workflows (e.g. "investigating a person", "verifying an image",
  "tracing a crypto wallet") chains several categories together with guidance text.
- **AI mode (optional)** — paste your own [Anthropic API key](https://console.anthropic.com/)
  and pick a model. The browser calls the Claude API directly
  (`api.anthropic.com/v1/messages` with `anthropic-dangerous-direct-browser-access`),
  grounding answers on the closest-matching tools from the same directory. The key
  is stored only in `localStorage` and is never sent anywhere but Anthropic's API.

### Knowing which build is running

`server.js` used to send no cache validators at all — no `Cache-Control`, no
`ETag`, no `Last-Modified` — which leaves a browser free to apply heuristic
caching and keep serving whatever copy of the scripts it already has. A deployed
fix could simply not reach the page, and a bug that had been fixed kept happening.

Static files now carry `Cache-Control: no-cache` and a content-hash `ETag`.
"no-cache" means revalidate before use, not "do not store": each file costs one
304 per load and a deploy takes effect on the next reload, which is the right
trade for a site with no cache-busted filenames.

Alongside that, the running build is identified — from Railway's commit SHA, or
git, or a hash of the source as a last resort. It appears in the startup log, in
`GET /api/sources`, in the browser console at load, and in the mode badge's
tooltip. "It still does that after the fix" is otherwise unanswerable.

### Several images at once

Up to six images per turn — file picker, paste, or dropped onto the chat panel.
They are numbered in the order they were attached, and that numbering is the same
everywhere: in the composer strip, in the line preceding each image block in the
API request, in the task text, and in the `image` parameter that `annotate_image`,
`image_metadata` and `reverse_image_search` all accept. So "the awning in image 2"
means one thing, and an annotation lands on the photo the agent named.

Six is the cap because attached images are the subject of the investigation and
are never pruned from the transcript the way tool-fetched photos are — they are
re-sent on every turn, and six at roughly 1.5k tokens each is where that stops
being free.

EXIF is read per file and labelled per image, which makes the set itself evidence:
capture times running in sequence, or one file carrying GPS while the others do
not, are findings in their own right, and a set whose cameras or times disagree is
worth flagging. The prompt tells the agent to establish first whether the images
even show the same place, then to work them against each other — a name illegible
in one may be readable in another, and the same landmark seen from two positions
is a real triangulation rather than a guess.

### Both diagrams, every investigation

Asking for the visuals in the system prompt was not enough — a run would reason
its way to a location and then write it up in prose, which is the part a reader
cannot check.

The loop now watches what the UI actually rendered (`showVisual` reports whether a
visual reached the trace, so an `annotate_image` that came back "there's no image
to annotate" does not count) and refuses to let a turn end without them. It asks
once per diagram, so a model that declines is not put in a loop.

The requirement is conditional on there being something to draw, because
demanding a diagram the evidence does not support would only invite invented
coordinates: `annotate_image` is required when an image is attached, and
`plot_triangulation` once any lookup has returned real coordinates. With neither —
a domain lookup, say — nothing is demanded.

### Progress, time left, and stopping

While a run is going, a strip pinned to the top of its trace shows the current
phase (planning, running lookups and which ones, reading results, writing the
report, or waiting for you), the step, elapsed time, the cost so far and an
estimate of the time left.

The estimate is a range, not a countdown. It is the average step time measured
in this run multiplied by the steps likely to remain, which starts from a typical
figure for the kind of task — about 8 steps for a lookup, 18 for a photo — and
is replaced by the median of this browser's own last few runs once there are
three. Time spent waiting on a manual handoff is left out of the step average,
and the estimate pauses while it waits.

**Stop** replaces Send while a run is going. It aborts the request to Claude and
abandons any lookups in flight, so it lands in well under a second rather than
at the end of the step. Everything found so far stays on screen, nothing more is
billed, and any tool calls left open are closed in the history with a note, so
saying **continue** resumes from the same point.

### Surviving a bad connection

A single dropped request used to end an investigation outright: one `fetch` to the
Claude API, no retry, and `Failed to fetch` — the browser's generic network
`TypeError`, which carries no status and explains nothing — as the whole report.
Minutes of tool calls went with it.

The call now retries network failures, 429 and the 5xx family including 529
(overloaded), backing off between attempts and honouring `Retry-After`. A bad key
or a malformed request is a real answer and comes straight back rather than being
retried six times. Every retry shows in the trace, and the message on a genuine
outage says how many attempts were spent and that saying "continue" resumes.

The first version of that policy — four attempts inside six seconds — was not a
policy for a phone. A wifi-to-cellular handover, a lift, a tunnel: these last tens
of seconds, and every attempt spent inside the window is wasted. The budget is now
six attempts over roughly half a minute, and when `navigator.onLine` says the
device is offline the run **holds** for up to 45 seconds waiting for the `online`
event rather than spending an attempt. `navigator.onLine` reports the link and not
whether anything is reachable, so it is only ever used to add patience, never to
conclude anything. Proxy calls get the same treatment on a smaller scale: one
retry for a network-level failure, none for a timeout, since the server has its
own budget and a slow answer will not become a fast one.

Both failure messages now record what the browser thought of the connection.
"Failed to fetch" while offline and "Failed to fetch" while online are different
problems and were previously indistinguishable in the report.

Photo tools make the other half of this problem: every image they return is
re-sent with every later turn, and a few `place_photos` calls at 800px is
megabytes of base64 per step — which is what a browser reports as a request that
simply fails. Images older than a short window are replaced with a note that they
were there; images the user attached are never touched.

## Case files

Everything about the current investigation is a **case**, and it survives a
reload: the agent's conversation (attached images included), every bubble and trace
in the chat — tool calls and results, handoffs with what you pasted or skipped,
visuals, the evidence board, cost — the cumulative evidence log, and your own notes.
`assets/js/casefile.js` owns the format; `main.js` records into it as things are
drawn.

**Where it is kept.** In this browser's **IndexedDB**, on this device only — saved
about a second after each message or batch of trace events, and at the end of every
run. Nothing goes to a server. Reloading redraws the chat from it (finished runs
show their final status line; nothing re-runs), and *continue* or a follow-up picks
up the same history and evidence. A run that was going when the page closed comes
back as "⚠️ Interrupted by a page reload — say continue to resume", with any
unanswered tool call closed off so the history stays valid for the API. If the
browser refuses storage (some private windows, blocked site data), everything still
works for the session and the strip says **Not saved**.

**The case strip** under the chat header has the case title (taken from the first
task; click to rename), the save state (**Saved ✓ / Saving… / Not saved**),
**📝 Notes** and the **🗂️ Case** menu:

- **Save case file** downloads `aware-case-<title>-<date>.json` — the whole case.
- **Export report** downloads a readable `.md`: notes, each task with its write-up,
  handoffs (links and what you pasted), steps/time/cost per run, the evidence board
  with sources and the connections noticed. Images are listed by name, not embedded.
- **Open case file…** loads a `.json` case after showing its title, run count and
  size and asking first (and offering to save the current case to a file).
- **New case** clears the conversation, evidence and notes from the page *and* from
  this browser's storage, after asking (and offering to save first).

**Case notes** are your own details — known identifiers, background, what you are
trying to establish. They are saved with the case and go into the file and the
report. The agent gets them at the top of your next message, labelled as your own
leads to verify, only when they have changed since they were last sent (earlier
messages are never rewritten, so prompt caching is unaffected).

Worth knowing:

- **A case file from someone else is untrusted.** Opening one is safe for the page —
  every field is type-checked, capped and re-shaped, unknown fields are dropped, and
  nothing in it is rendered as HTML — but its conversation and notes *are sent to the
  model* with your next message. A crafted file can carry prompt-injection text that
  tries to steer the agent. Only open case files you trust.
- **Privacy on shared computers.** The case — photos, identifiers, notes — sits in
  this browser until you press **New case** or clear the site's data (which deletes
  it with no undo). On a shared or borrowed machine, save a file and start a new case
  before you leave. The API key is stored separately and is not in case files.
- **Size.** Attached images travel in full inside the case (the chat keeps small
  thumbnails for display); photos returned by tools are kept only as far as the
  agent's own history keeps them. A case file is capped at 80 MB; browser storage
  quotas are usually far larger, and a failed save shows **Not saved**.
- **One case per browser.** Two tabs share the same stored case, and the last one to
  save wins.

## Autonomous investigation

Give the concierge a task and it runs the investigation itself: plans, calls tools,
reads the results, follows the leads, and writes up what it found. Attach an image
(button or paste) and it analyses that too. Every step is shown live in the chat —
reasoning, each tool call and its result — so nothing is a black box.

**With an API key set, the agent handles every turn** — there is deliberately no
second, tool-less chat mode to fall into. Follow-ups continue the same investigation
with the same findings and the same tools, so "it's my own number", "now check the
domain too" or "you do it" all act rather than restating links. Without a key it says
so plainly and falls back to direct lookups plus tool recommendations.

Every investigation is structured in four phases the agent is instructed to follow —
**Plan**, **Tools** (naming which it runs itself vs. which need you), **Findings**
(each extracted fact in a blockquote, rendered as a boxed callout), and
**Assessment** (what's established, what isn't, confidence, next step).

### How it covers 3,469 tools with 48 callable ones

Two mechanisms, because no single one covers the whole directory:

**1. Server-side proxy — for anything with an API.** Most OSINT APIs send no CORS
headers, so a browser physically cannot call them. `server.js` proxies a fixed list of
55 sources, 45 of which need no API key at all. It is **not** an open proxy: the client sends a source *name* and
parameters, and the server builds the upstream URL itself from its own table — passing
a raw URL through would be an SSRF hole. API keys can live in server env vars instead
of every visitor's browser.

#### Image metadata — `assets/js/tools/metadata.js`

EXIF is parsed **in the browser** the moment you attach an image, and handed to the
agent as stated fact. This matters because Claude's vision reads pixels, not file
headers — without it, a photo's embedded GPS coordinates and capture time are
silently discarded, and those are usually the most direct answer to "where and when".

Reported with the caveats that matter: EXIF is trivially editable, every major social
platform strips it on upload, and a `Software` tag naming an editor means the file has
been re-saved. Exposure values are read as a rough daylight/low-light cross-check
against a claimed time.

#### Visual output — `assets/js/tools/visual.js`

Two tools that let the agent *show* its reasoning rather than assert it:

- **`annotate_image`** — colour-coded numbered boxes over the photo marking the exact
  details the conclusion rests on (amber signs, teal landmarks, violet vehicles,
  yellow shadows, green terrain), with a matching legend. Coordinates are normalised
  0–1 and clamped into frame.
- **`plot_triangulation`** — a survey-style plan view drawn **over real aerial imagery
  of the site**: numbered magenta control points for each located anchor, the camera
  station, a sight line to every anchor labelled with its distance and bearing, the
  view cone, the error ellipse, a lat/lon graticule, scale bar, north arrow and
  imagery attribution. OpenStreetMap building footprints (amber) and ways (green) are
  fetched from Overpass and traced over the photography, so the fix can be checked
  against the actual ground.

  It also returns every pairwise distance and bearing to the agent, so it doubles as a
  check on its own geometry — the bearings have to match the left-to-right order of
  the features in the photo, and the agent is told to move the station and re-plot if
  they don't.

  Imagery comes through `GET /api/tile/{layer}/{z}/{x}/{y}` (`satellite` = Esri World
  Imagery, `street` = OpenStreetMap), proxied and cached by `server.js` for the same
  reason as the lookup proxy: the client names a layer and tile, never a URL. Zoom is
  chosen one integer step tighter than fits and then scaled down to land the scene
  exactly in frame, so the diagram fills itself without stretching the imagery.
  Without `server.js` — or if the imagery is unreachable — the diagram degrades to the
  geometry on a plain grid and says so. Inline it renders at chat width; **⤢ Enlarge**
  lifts it into a full-viewport overlay (Escape or a click outside puts it back).

#### Photographs of places — `assets/js/tools/photos.js`

The difference between naming a location and verifying one. These return **actual
pixels the model looks at**: images ride back inside the tool result as image
blocks, so on its next turn the agent is comparing a photo of the candidate place
against the photo in hand, rather than handing the user a list of links.

- **`place_photos`** — every geotagged Wikimedia Commons photo within a radius of a
  point, or a name search when there are no coordinates yet, falling back to
  Openverse (Flickr and friends) where Commons is thin. Thumbnails are fetched
  server-side and attached as images; everything found is also listed as text, so
  nothing is silently dropped.
- **`street_imagery`** — Mapillary frames around a point, each carrying the compass
  angle it was shot at, sorted by how close that heading is to the camera bearing
  the agent derived. Without `MAPILLARY_TOKEN` it falls back to handing the user
  prefilled Street View / Mapillary / KartaView links.
- **`web_search`** — Brave when `BRAVE_KEY` is set, otherwise the no-JavaScript
  endpoints of DuckDuckGo, DuckDuckGo Lite and Mojeek in turn, taking the first
  that answers. DuckDuckGo alone starts serving a bot challenge after two or three
  queries from a hosted server, and an agent firing parallel searches trips that
  immediately — so `POST /api/search` caches results for fifteen minutes,
  serialises outbound requests with a minimum gap between them, and falls through
  to the next engine when one is challenged. If every engine is blocked the tool
  says so explicitly: "could not check" and "nothing found" are different findings
  and the agent is told not to confuse them.

Images cost roughly 1.1k tokens each at 800px, so the defaults are low (3, max 6)
and the model is told to raise them only when it is comparing closely.

Fetching runs through `POST /api/image`, which is **strictly allowlisted by host**
— the image CDNs behind those sources and nothing else, HTTPS only, `image/*` only,
5 MB cap. It cannot be used to reach an arbitrary URL.

#### Geolocation tools — `assets/js/tools/geo.js`

All nine geo capabilities the agent can run automatically live in one module,
definitions and executors together. None need an API key:

| Tool | Source | What it's for |
|---|---|---|
| `geocode` | Nominatim | Place/address ⇄ coordinates |
| `place_search` | Photon | Fuzzy/partial names — a half-read shop sign |
| `osm_nearby` | Overpass | What features should be visible at a candidate spot |
| `osm_find_named` | Overpass | Where a *specific* read-off name sits within a radius |
| `geo_measure` | offline | Distance and bearing between two fixes |
| `elevation` | OpenTopoData | Rule candidates in/out by terrain; line-of-sight checks |
| `weather_history` | Open-Meteo | What the weather **actually** was, back to 1940 |
| `sun_position` | offline | Sun altitude/azimuth, shadow bearing and length |
| `moon_position` | offline | Moon altitude/azimuth, phase, rise/set — night photos |

Together these run the full verification loop: read visual clues → geocode → check
terrain → check what's nearby → verify sun/moon geometry → verify weather.
`weather_history` is the sharpest of them for breaking a false claim — an image
showing dry ground on a day the record says had 12mm of rain is a hard contradiction.

#### Public records — `assets/js/tools/records.js`

The directory's whole problem is that it can mostly only hand you a link. These are
the entries that turned out to have a genuinely key-free API, so the agent runs them
itself instead of telling you where to go:

| Tool | Source | What it's for |
|---|---|---|
| `academic_search` | OpenAlex, Crossref | Place a person in a field, date a paper, resolve a DOI |
| `researcher_lookup` | ORCID + OpenAlex | Name → persistent iD, institutions, publication record |
| `company_lookup` | GLEIF LEI index | Registered legal name, jurisdiction, address, status |
| `cve_lookup` | NIST NVD | What a CVE named in a banner or advisory actually is |
| `package_lookup` | npm, PyPI | Maintainers, repo, release dates behind a piece of software |
| `gitlab_lookup` | GitLab | The counterpart to `github_lookup` — a GitHub miss is not an absence |
| `mastodon_lookup` | any instance | Fediverse account: join date, counts, profile fields |
| `book_search` | Open Library | Date an edition seen in a photo; place an author in time |
| `country_facts` | REST Countries | Driving side, calling code, languages, timezones — fast checks against an image |

Two of these are stronger evidence than a search engine rather than merely more
convenient. An LEI is issued against verified registration documents, so `company_lookup`
gives a corporate identity that an about page can't contradict; an ORCID iD is
persistent and self-registered, so `researcher_lookup` ties a *body of work* to a
person rather than a name to a string. Both are told to say which record they relied
on, because several people share most names.

`mastodon_lookup` is the one tool where the caller names the upstream host — a
fediverse account only exists on its own instance. That host is validated server-side
to a public hostname before anything is fetched (no `localhost`, no link-local, no
port, no path), since a caller-supplied host is otherwise an SSRF hole.

Tool groups register through a `{GROUP}_TOOLS` / `{GROUP}_EXECUTORS` pair that
`agent.js` merges; add a new group by dropping a file in `assets/js/tools/` and
listing it in `TOOL_GROUPS`.

Two other tools deserve specific mention:

- **`username_enumeration`** — checks a handle against hundreds of sites using the
  [WhatsMyName](https://github.com/WebBreacher/WhatsMyName) dataset (`data/wmn-data.json`,
  refresh with `tools/refresh-wmn.sh`), the same technique as Sherlock/Maigret. It only
  works server-side, since the browser can't read cross-origin responses. Requests are
  throttled (12 concurrent, 7s timeout, 90 sites by default) because this fans out to
  hundreds of third parties. Sites behind CAPTCHA/Cloudflare are **skipped rather than
  reported as misses** — their challenge page would otherwise read as "no account", and
  a false negative is worse than a gap you know about. Results are a floor, not a ceiling.
- **`sun_position`** — sun altitude/azimuth and shadow direction for a place and time,
  computed offline. The workhorse for dating an outdoor photo: shadows fall opposite the
  sun's azimuth, and shadow length is `1/tan(altitude)` × object height.
  (Note for anyone editing this: suncalc v2 returns **degrees measured from north**, not
  v1's radians-from-south — the `* 180/Math.PI` conversion in most tutorials produces
  garbage here. Verified against sunrise-NE / noon-due-south / sunset-NW.)

**2. Human-in-the-loop handoff — for everything else.** The great majority of the
directory is sites with no API, or that need a login, or that block automation. For
those the agent calls `request_manual_lookup`: it builds the **exact prefilled URL**,
states precisely what to copy back, and **the run pauses**. You click through, paste
what you found, and that text returns to the agent as the tool's result so it continues
the analysis. Skip is always available and gets recorded as unchecked.

This is deliberately chosen over headless-browser scraping. Automating those sites is
fragile (breaks on any layout change), gets blocked quickly, needs ~500MB RAM per
Chromium instance on your host, and for many of them violates their terms of service —
liability that lands on whoever runs the deployment. If you want it anyway, a commercial
scraping API (Apify, ScrapingBee) is the saner route: add it as a source in `server.js`
rather than driving a browser yourself.

Implementation in `assets/js/agent.js` (Claude tool-use loop, capped at 12 steps to
bound cost) and `assets/js/proxy.js`.

**Scope limits, enforced in the agent's system prompt:** it will geolocate a photo —
standard OSINT work — but it will not read the licence plates of uninvolved cars in a
car park or street scene and run their registrations, nor try to identify bystanders'
faces. That's bulk collection against people who aren't the subject of the
investigation. It will look up a specific vehicle you have a stated lawful reason to
investigate. It declines tasks aimed at stalking or covertly monitoring a private
individual.

### Connecting the findings — `assets/js/entities.js`, `assets/js/correlate.js`

Every tool result is scanned into an evidence log: coordinates, IPs, emails,
domains, wallets, URLs and phone numbers (international form only, validated and
normalised to E.164 by libphonenumber), plus — from the fixed line formats of the
profile tools (GitHub, GitLab, Reddit, Bluesky, Mastodon), never from free prose —
handles with their platform, display names, profile locations, account creation
dates, avatar URLs and website/bio links. Each entry records which tool produced it
and whether it was *reported* by that tool or merely echoed the agent's own query.

A deterministic correlator (no model, no network) then looks for findings from
separate lookups that point at the same thing. Values are normalised before
comparison: Gmail dots and +tags dropped, handles compared without case or `. _ -`,
domains reduced to their registrable part (`co.uk`, `com.au` and per-user hosts like
`github.io` handled), coordinates compared by distance.

| Connection | Strength |
|---|---|
| Same email/phone/wallet/IP/domain in results from two different tools | confirmed |
| Gmail address variants (dots, +tags) across tools | confirmed |
| A profile lists another account (`github.com/x` in its links) | strong |
| Email local part equals a handle | strong (possible if only trailing digits differ) |
| Handles equal after normalisation, on different accounts | strong if long and uncommon, else possible |
| Handles differing by trailing digits, or one edit apart (≥6 chars) | possible |
| Name fits a handle or email (first+last, initial+last, first+initial, last+first) | possible |
| Email at a domain under investigation, or at a profile's website | strong |
| Two profiles listing the same website, or the same avatar URL | strong |
| Coordinates from different tools within 2 km / 25 km | strong / possible |
| Profile location matching a place a geocoder resolved | possible |
| Two domains on the same IP, or the same non-mass-hosting nameservers | strong |
| Accounts created within 7 days of each other | weak |

Short handles (under 4 characters) and stock strings — `admin`, `test`, `john`,
`smith` and the like — cap any rule at **weak**. Several rules agreeing on the same
pair add up: three independent "possible" links make a "strong" one, and the
combined reason lists each. The board draws these as coloured lines (solid for
confirmed/strong, dashed for possible/weak) next to the grey "same lookup" lines,
with the connections also listed as text so they read on a phone, and it refreshes
after every batch of tool calls.

The log belongs to the whole case, not to one message: `runInvestigation` takes the
case's log as its `entities` option, so a follow-up's findings connect to the
earlier ones, and the log is saved with the case (`toJSON()` / `fromJSON()` spell
its Sets and Maps out as arrays and back). Called without one — the Discord runs and
the eval harness — it starts a fresh log per run, as before.

After each batch the agent is also handed the *new* connections, possible or
stronger, as one short note appended to that turn's tool results ("Connections
noticed (automatic, verify before relying on them)…"). Earlier messages are never
rewritten, so prompt caching is unaffected, and nothing is added when nothing new
was found.

Limits worth knowing:

- **These are leads, not conclusions.** "Consistent with" is the most any rule
  supports; nothing merges two accounts into one person. The agent is told to verify
  the connections it relies on and to say which it verified.
- **Common names produce false links.** The commonness list is short and English-
  leaning, and "rare" is judged from a handle's length alone. A distinctive-looking
  handle can still belong to two people.
- **Same avatar means same URL only.** A re-uploaded copy of the same photo is not
  caught; there is a marked hook in `correlate.js` for a perceptual hash.
- **Shared IPs include CDNs and shared hosting.** The note says so; check `ip_info`.
- **Scope still applies.** Following a connection is fine only when it concerns the
  subject of the investigation — never to pull in a bystander who happens to share
  a name or handle.

`node tools/test-correlate.js` runs fixture tests for each rule, with a negative case
for each (common names, short handles, unrelated emails, far-apart points, one tool
reporting twice).

## Investigations from Discord — `investigate.js`

[Tactility](https://github.com/tacticalfunds/discordapps), a Discord user-installed
app, has an OSINT mode: after `/mode offensive`, its `/ask` and **Apps → Ask about
this** run an Aware investigation instead of answering. Tactility runs on
Cloudflare Workers, which cannot keep working for minutes after replying to
Discord, so it only acknowledges the command and hands it here. **This server runs
the investigation and edits the Discord message itself**, using the interaction's
webhook token — no bot token is involved.

**The same agent, not a second copy.** `investigate.js` loads the browser scripts
the agent needs (`agent.js`, the tool groups, the correlator, libphonenumber,
suncalc…) into a Node `vm` context with a few shims: `window`/`self`,
`navigator.onLine = true`, a no-op `localStorage`, and `fetch` with relative paths
resolved against the server itself. `Proxy.base` is set to the server's loopback
address so every lookup takes the same proxy route it takes in the page; in the
page it stays empty and nothing changes. Each run gets a fresh context, compiled
once and reused, so two runs never share the proxy's state.

What differs from the site, because nobody is watching a Discord run:

- **No diagrams.** There is nothing to draw on, so the visual requirement is
  switched off for these runs (`requireVisuals: false`) and the model is told not
  to call `annotate_image` or `plot_triangulation`.
- **No manual hand-offs.** `request_manual_lookup` is skipped automatically and
  listed at the end of the report under *Needs doing by hand*, with its link.
- **No images**, for now.
- **Keys from the server.** The keys a visitor would paste into AI settings
  (Shodan, VirusTotal, HIBP…) come from the same env vars the proxy uses.

**The 15-minute limit.** Discord lets an interaction's reply be edited for 15
minutes. At about 10½ minutes the run is stopped and handed back its own history
with an instruction to write the Findings and Assessment from what it has (what
"continue" does on the site); at 13 minutes it is cut off whatever happens, which
leaves time to post the report. A run that uses all its steps without reporting
gets the same write-up turn.

**What Discord sees.** A progress view mirroring the site's strip — phase and
tools, step, elapsed, cost so far, a time-left range — edited at most every three
seconds (sooner, but not more than once a second, on a phase change), honouring
Discord's `retry_after` on a 429, with a **Stop** button. The final message
replaces it: the report, a short *Connections noticed* list from the evidence
board, the hand-offs to do by hand, and a steps/lookups/time/cost line. A report
longer than one embed (4,096 characters) continues in follow-up messages, which
carry the ephemeral flag when the run is private — a follow-up is public unless it
says otherwise. Stopped, timed-out, over-budget and failed runs say so and keep
whatever was found.

### The contract with Tactility

| | |
|---|---|
| `POST /api/investigate` | Header `authorization: Bearer <AWARE_API_SECRET>`. Body `{ task, discord: { application_id, token }, user_id, private }`. Returns `202 { run_id }` and runs in the background. Refusals (`not_allowed`, `busy`, `budget`, `unconfigured`) return `200 { refused, message, posted }` — the server has already posted the message to Discord when `posted` is true. |
| `POST /api/investigate/stop` | Same header. Body `{ run_id, user_id }`. `200 { ok }`; `403` when `user_id` is not the run's owner; `410` when the run has already finished. |
| Stop button | `custom_id` `osint_stop:<run_id>:<owner user id>`. Tactility handles the click and calls the stop endpoint. |

A missing or wrong secret gets a plain `404 Not found`, identical to a missing
file, so the routes do not confirm they exist — the convention Tactility's relay
uses.

### Configuration (Railway variables)

| Variable | |
|---|---|
| `ANTHROPIC_API_KEY` | The server's own key. **The server pays for Discord runs.** |
| `AWARE_API_SECRET` | Long random string; the same value goes into Tactility as `AWARE_API_SECRET`. Unset, the routes do not exist. |
| `AWARE_ALLOWED_DISCORD_IDS` | Comma-separated Discord user IDs allowed to run investigations. Unset means nobody; anyone else gets a refusal posted to Discord. |
| `AWARE_DAILY_BUDGET_USD` | Default `5`. Spend is estimated per UTC day; a new run is refused once it is spent and a running one is stopped when it crosses it. Kept in memory and in a small JSON file (`AWARE_SPEND_FILE`, default in the OS temp dir), so a restart does not reset it — a redeploy on a fresh disk does. |
| `AWARE_MODEL` | Default `claude-sonnet-5`, the site's default. |
| `AWARE_ROUTING` | `on` routes mechanical steps to a cheaper worker, as the site's routing setting does (`AWARE_WORKER_MODEL` to override which). |

At most two runs go at once; a third is told the server is busy.

`node tools/test-investigate.js` tests all of it with no network and no keys: it
starts `server.js` with `NODE_ENV=test AWARE_TEST_FAKE_CLAUDE=1` (honoured only
under `NODE_ENV=test`), which swaps `callClaude` inside the vm for the script in
`tools/fake-claude.js`, and points `DISCORD_API_BASE` at a local fake Discord
that records every edit and follow-up. It checks the auth gate, the allowlist,
a full run from progress edits to report, a 429 being waited out, long-report
splitting (private and public), Stop, the busy limit, the time-limit wrap-up and
the budget.

## Live lookup — actually running tools, not just linking to them

Drop an IP, domain, Bitcoin address, or email into the chat and the concierge
detects it and queries real APIs itself, reporting results back inline instead
of just suggesting a link. This is intentionally scoped to sources that expose
a genuine public API — most of the 116 directory tools (people search, reverse
phone lookup, social media, reverse image search...) are consumer websites
with no API, and scraping them would break their terms of service, so those
stay link-only.

**No key required** (works for every visitor, out of the box):
- DNS records — Google DNS-over-HTTPS
- Certificate/subdomain history — crt.sh
- IP geolocation/ASN — ipinfo.io
- Bitcoin address balance/history — blockchain.info
- Domain/URL scan history — urlscan.io
- **Phone numbers — analysed entirely offline**, no network call: validity, country,
  line type from the numbering plan (via a vendored
  [libphonenumber-js](https://github.com/catamphetamine/libphonenumber-js) bundle),
  plus the geographic region and cities for US/Canada area codes. Numbers port
  between carriers, so this establishes geography and line type — never the current
  carrier or the subscriber.

**Optional key** (added per-user in AI settings → "Live lookup API keys",
stored only in `localStorage`, same bring-your-own-key pattern as the Claude
integration):
- Shodan (IP → exposed services/ports)
- VirusTotal (domain/IP reputation)
- AbuseIPDB (IP abuse reports)
- Etherscan (ETH address balance)
- Have I Been Pwned (email breach check — note: HIBP's API does not reliably
  support direct browser calls due to CORS, so this one may fall back to its
  error message even with a valid key; a small server-side proxy would be the
  fix if that matters to you)
- Veriphone / AbstractAPI (phone carrier and line type)
- IPQualityScore (phone fraud and spam-risk score)

The three phone providers are the answer to "which carrier is this, and is it
reported as spam" — questions the offline analysis genuinely cannot answer. Their
browser-CORS behaviour is unverified (this repo was built in a sandbox that can't
reach them), so treat a CORS failure there as possible rather than surprising.

Each lookup fails gracefully — a blocked/erroring source shows a clear "couldn't
reach it directly" note plus the reason, rather than breaking silently or
looking like a real negative result. The logic lives in `assets/js/live-lookup.js`;
add a new source by writing a `lookupX()` function and registering it under the
appropriate target type in `LIVE_SOURCES`.

## Extending the directory

Add or edit entries in `assets/js/tools-data.js`. Each category is:

```js
{ id: "category-id", name: "Display Name", icon: "🔍", tools: [
  { name: "Tool Name", url: "https://...", desc: "One-line description.", tags: ["keyword", ...] }
]}
```

Tags drive both the directory search and the local chatbot matcher, so add a few
relevant keywords per tool.

## Responsible use

This directory is meant for lawful research, journalism, security work, and
personal-safety investigations. Respect each tool's terms of service and local
law — don't use it to stalk, harass, or target private individuals without a
lawful basis. The AI concierge is instructed to decline requests along those lines.
