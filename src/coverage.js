// Recent coverage (v2 brief 2026-09-22): links to recent reporting on
// government actions against journalists, collected hourly by the Worker's
// cron from a curated feed list plus Google News RSS queries (list kept in
// KV under coverage:feeds), scored by Jev (in_scope, tactic), shown when the
// in_scope score is at least SHOW_THRESHOLD. No editorial text: each item is
// the publisher's own headline, date and feed summary, linked out.

import { all, first } from "./db.js";
import { isoNow, normalizeUrl, a, extLink, escapeHtml, proseDate } from "./util.js";
import { ValidationError } from "./records.js";

export const SHOW_THRESHOLD = 0.8;
export const RETENTION_DAYS = 60;
const FEEDS_KV_KEY = "coverage:feeds";
const LAST_RUN_KV_KEY = "coverage:last_run";
const JEV_MODEL = "featherless-ai/Qwen3.6-35B-A3B-classifier";
const JEV_DEMO = "https://simple-jev-demo-api.featherless.ai/v1/classifier";
const JEV_PAID = "https://api.featherless.ai/v1/classifier";
const JEV_STATE_LIMIT = 1800;
// Cloudflare in front of the Jev demo answers 403 (error 1010) to
// non-browser User-Agents (ops/logs/first-run-2026-09-22.md).
const BROWSER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";
const FETCH_UA = "Mozilla/5.0 (compatible; twon-coverage/1.0; +https://thewaronnews.com/coverage)";
// Subrequest budget: about 26 feed fetches plus at most 20 Jev calls keeps
// a run under the 50-subrequest limit of the smallest Workers plan.
const MAX_NEW_PER_RUN = 20;
const MAX_ITEM_AGE_DAYS = 14;

const GN = (q, hl = "en-US", gl = "US", ceid = "US:en") => `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=${hl}&gl=${gl}&ceid=${ceid}`;
const GN_QUERIES = [
  '"press freedom" OR "journalists banned" OR "reporters barred"',
  '"journalist arrested" OR "journalist detained" OR "reporter jailed"',
  '"press pass" revoked OR "press credentials" revoked OR "accreditation revoked" journalist',
];
// Bing News RSS answers Workers more reliably than Google News, which
// often returns 503 to Cloudflare egress (first run, 2026-09-22).
const BING = (q, cc = "us") => `https://www.bing.com/news/search?q=${encodeURIComponent(q)}&format=rss&setlang=en&cc=${cc}`;
const BING_QUERIES = [
  ["press freedom journalists government", "us"],
  ["journalist arrested OR detained OR jailed", "us"],
  ["reporters barred OR banned OR expelled government", "us"],
  ["news outlet licence revoked OR shut down government", "gb"],
  ["journalist arrested press freedom", "in"],
];

// Seed list: ops/desk/feeds.yaml (press-freedom organisations and media
// trade press) plus Google News RSS searches in several editions.
export const DEFAULT_FEEDS = [
  { org: "U.S. Press Freedom Tracker", url: "https://pressfreedomtracker.us/blog/feed/" },
  { org: "Committee to Protect Journalists", url: "https://cpj.org/feed/" },
  { org: "Reporters Without Borders", url: "https://rsf.org/en/rss/am%C3%A9riques/united-states/feed.xml" },
  { org: "Freedom of the Press Foundation", url: "https://freedom.press/rss.xml" },
  { org: "Reporters Committee for Freedom of the Press", url: "https://www.rcfp.org/feed/" },
  { org: "Knight First Amendment Institute", url: "https://knightcolumbia.org/rss/feed.xml" },
  { org: "Nieman Lab", url: "https://www.niemanlab.org/feed/" },
  { org: "Poynter", url: "https://www.poynter.org/feed/" },
  { org: "Columbia Journalism Review", url: "https://www.cjr.org/feed" },
  { org: "PEN America", url: "https://pen.org/feed/" },
  { org: "Democracy Now!", url: "https://www.democracynow.org/democracynow.rss" },
  ...GN_QUERIES.map((q) => ({ org: "Google News", url: GN(q), google: true })),
  { org: "Google News (United Kingdom)", url: GN('"press freedom" OR "journalist arrested" OR "reporters barred"', "en-GB", "GB", "GB:en"), google: true },
  { org: "Google News (India)", url: GN('"press freedom" OR "journalist arrested" OR "journalist booked"', "en-IN", "IN", "IN:en"), google: true },
  ...BING_QUERIES.map(([q, cc]) => ({ org: "Bing News", url: BING(q, cc), bing: true })),
];

export async function getFeeds(env) {
  try {
    const v = env.KV ? await env.KV.get(FEEDS_KV_KEY, "json") : null;
    if (Array.isArray(v) && v.length) return v;
  } catch { /* fall through */ }
  return DEFAULT_FEEDS;
}

export async function setFeeds(env, feeds) {
  if (!Array.isArray(feeds) || !feeds.length) throw new ValidationError({ field: "feeds", error: "required", expected: "[{org, url}]" });
  const clean = [];
  for (const f of feeds) {
    const u = normalizeUrl(f && f.url);
    if (!u || !/^https:\/\//.test(u)) throw new ValidationError({ field: "feeds.url", error: "https_url_required", value: f && f.url });
    clean.push({ org: String(f.org || new URL(u).hostname).slice(0, 120), url: f.url, ...(f.google || /news\.google\.com/.test(u) ? { google: true } : {}), ...(f.bing || /bing\.com\/news/.test(u) ? { bing: true } : {}) });
  }
  await env.KV.put(FEEDS_KV_KEY, JSON.stringify(clean));
  return { count: clean.length, feeds: clean };
}

// ---------- canonical URLs and titles ----------

const TRACKING = /^(utm_|fbclid$|gclid$|mc_cid$|mc_eid$|ocid$|oc$|cmpid$|smid$|taid$|ref$|ref_src$|src$|at_medium$|at_campaign$|guccounter$|rss$|feed$|output$)/i;

export function canonicalUrl(raw) {
  try {
    const u = new URL(String(raw).trim());
    if (!/^https?:$/.test(u.protocol)) return null;
    u.protocol = "https:";
    u.hostname = u.hostname.toLowerCase();
    u.hash = "";
    for (const k of [...u.searchParams.keys()]) if (TRACKING.test(k)) u.searchParams.delete(k);
    u.searchParams.sort();
    let s = u.toString();
    s = s.replace(/\/amp\/?$/, "/").replace(/\?$/, "");
    if (s.endsWith("/") && u.pathname !== "/") s = s.slice(0, -1);
    return s;
  } catch {
    return null;
  }
}

export function titleKey(title) {
  return String(title || "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w)).sort().join(" ").slice(0, 300);
}
const STOP = new Set(["the", "and", "for", "with", "from", "that", "this", "are", "was", "has", "have", "its", "into", "over", "after", "amid", "says", "said", "new", "news"]);

function jaccard(a, b) {
  const A = new Set(a.split(" ").filter(Boolean));
  const B = new Set(b.split(" ").filter(Boolean));
  if (!A.size || !B.size) return 0;
  let n = 0;
  for (const w of A) if (B.has(w)) n++;
  return n / (A.size + B.size - n);
}

// ---------- RSS / Atom parsing (regex based; feeds are small) ----------

// Named entities feeds actually use beyond the XML-predefined five (quot,
// apos, lt, gt, amp handled below): typographic punctuation, mostly.
const NAMED_ENTITIES = {
  quot: '"', apos: "'", lt: "<", gt: ">", amp: "&", nbsp: " ",
  mdash: "—", ndash: "–", minus: "−", hellip: "…",
  lsquo: "‘", rsquo: "’", sbquo: "‚",
  ldquo: "“", rdquo: "”", bdquo: "„",
  copy: "©", reg: "®", trade: "™", middot: "·", bull: "•",
};

function decodeEntitiesOnce(s) {
  return String(s)
    .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(parseInt(n, 10)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-zA-Z]+);/g, (m, name) => {
      const key = name.toLowerCase();
      return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, key) ? NAMED_ENTITIES[key] : m;
    });
}

// Decodes numeric and named HTML entities and strips CDATA wrappers. Two
// passes: some feeds escape their own already-escaped text (e.g. a title
// that reaches us as the literal "&amp;#8217;" or "&amp;mdash;"), which
// only resolves to the real character on a second pass over the entity
// that the first pass's "&amp;" -> "&" step exposes.
function decodeEntities(s) {
  const once = decodeEntitiesOnce(String(s || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1"));
  return decodeEntitiesOnce(once);
}

function stripTags(s) {
  return decodeEntities(String(s || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

function tag(block, name) {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i"));
  return m ? m[1] : null;
}

function attr(block, name, attrName, where = null) {
  const re = new RegExp(`<${name}\\b([^>]*)/?>`, "gi");
  let m;
  while ((m = re.exec(block))) {
    const attrs = m[1];
    if (where && !where.test(attrs)) continue;
    const a = attrs.match(new RegExp(`${attrName}\\s*=\\s*"([^"]*)"`, "i")) || attrs.match(new RegExp(`${attrName}\\s*=\\s*'([^']*)'`, "i"));
    if (a) return decodeEntities(a[1]);
  }
  return null;
}

// The site prints no em dashes; feed headlines and summaries are otherwise
// shown as the publisher wrote them.
function undash(s, joiner) {
  return String(s || "").replace(/\s*[\u2014\u2015]\s*/g, joiner).replace(/\s+\u2013\s+/g, joiner);
}

function words(s, n) {
  const w = String(s || "").split(/\s+/).filter(Boolean);
  return w.length <= n ? w.join(" ") : `${w.slice(0, n).join(" ")}...`;
}

export function parseFeed(xml, feed) {
  const items = [];
  const isAtom = /<feed[\s>]/i.test(xml) && !/<rss[\s>]/i.test(xml);
  const blocks = xml.match(isAtom ? /<entry[\s>][\s\S]*?<\/entry>/gi : /<item[\s>][\s\S]*?<\/item>/gi) || [];
  for (const b of blocks) {
    let title = stripTags(tag(b, "title"));
    let link = isAtom ? (attr(b, "link", "href", /rel\s*=\s*["']alternate["']/i) || attr(b, "link", "href")) : stripTags(tag(b, "link")) || stripTags(tag(b, "guid"));
    const date = stripTags(tag(b, isAtom ? "published" : "pubDate") || tag(b, "updated") || tag(b, "dc:date") || "");
    let publisher = stripTags(tag(b, "source")) || stripTags(tag(b, "News:Source")) || feed.org;
    if (/bing\.com\/news\/apiclick/i.test(link || "")) {
      // Bing wraps the article address in an apiclick redirect (url=...).
      try { const real = new URL(decodeEntities(link.trim())).searchParams.get("url"); if (real) link = real; } catch { /* keep */ }
      publisher = publisher.replace(/\s+on MSN$/, "");
    }
    let summary = stripTags(tag(b, isAtom ? "summary" : "description") || tag(b, "content") || "");
    if (feed.google || /news\.google\.com/.test(feed.url)) {
      // Google News titles end " - Publisher"; the description repeats the
      // headline and publisher, so it is not used as a summary.
      const src = stripTags(tag(b, "source"));
      if (src) {
        publisher = src;
        const suffix = ` - ${src}`;
        if (title.endsWith(suffix)) title = title.slice(0, -suffix.length);
      }
      summary = "";
    }
    if (summary && titleKey(summary).startsWith(titleKey(title))) summary = "";
    const d = new Date(date);
    if (!title || !link) continue;
    if (/ - BingNews$/.test(title)) continue;
    title = undash(title, ": ");
    summary = undash(summary, ", ");
    items.push({
      title: title.slice(0, 300),
      link: link.trim(),
      publisher: publisher.slice(0, 120),
      published_at: Number.isNaN(d.getTime()) ? null : isoNow(d),
      summary: words(summary, 40),
      feed_url: feed.url,
      google: !!(feed.google || /news\.google\.com/.test(feed.url)),
    });
  }
  return items;
}

// ---------- country guess (names in the headline and summary) ----------

let countryCache = null;
const DEMONYMS = {
  US: ["american", "u.s.", "white house", "pentagon", "washington"], GB: ["british", "u.k.", "britain", "england", "scotland"], RU: ["russian", "kremlin"],
  CN: ["chinese", "beijing"], IN: ["indian"], TR: ["turkish", "turkey", "turkiye"], IL: ["israeli"], PS: ["palestinian", "gaza", "west bank"],
  IR: ["iranian", "tehran"], HU: ["hungarian", "budapest"], HK: ["hong kong"], SV: ["salvadoran", "salvadorean"], MX: ["mexican"], BR: ["brazilian"],
  PK: ["pakistani"], BD: ["bangladeshi"], PH: ["filipino", "philippine"], NG: ["nigerian"], EG: ["egyptian"], SA: ["saudi"], UA: ["ukrainian", "kyiv"],
  BY: ["belarusian", "belarus"], AF: ["afghan", "taliban"], VE: ["venezuelan"], NI: ["nicaraguan"], GE: ["georgian", "tbilisi"], AZ: ["azerbaijani", "azerbaijan"],
  CA: ["canadian", "ottawa"], AU: ["australian"], FR: ["french"], DE: ["german"], IT: ["italian"], ES: ["spanish"], SY: ["syrian"], KE: ["kenyan"], ET: ["ethiopian"],
  SD: ["sudanese"], MM: ["myanmar", "burmese"], VN: ["vietnamese"], KR: ["south korean"], KP: ["north korean"], SG: ["singaporean"], SE: ["swedish"], SK: ["slovak"],
  RS: ["serbian"], GR: ["greek"], PL: ["polish"], ZW: ["zimbabwean"], UG: ["ugandan"], TZ: ["tanzanian"], CU: ["cuban"], GT: ["guatemalan"], PE: ["peruvian"],
};

async function countryMatchers(env) {
  if (countryCache) return countryCache;
  const rows = await all(env, "SELECT iso2, name FROM countries");
  const list = [];
  for (const r of rows) {
    if (r.name.length > 3) list.push([r.iso2, r.name.toLowerCase()]);
    for (const d of DEMONYMS[r.iso2] || []) list.push([r.iso2, d]);
  }
  list.push(["US", "united states"], ["GB", "united kingdom"], ["CD", "congo"], ["CZ", "czech"], ["KR", "korea"], ["GB", "bbc"], ["SO", "somaliland"]);
  list.sort((a, b) => b[1].length - a[1].length);
  countryCache = list.map(([iso2, name]) => [iso2, new RegExp(`(^|[^a-z])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^a-z])`, "i")]);
  return countryCache;
}

// The earliest country named in the headline wins (headlines usually lead
// with the country that acted: "Egypt: Sudanese journalist arrested"), then
// the summary; a longer name beats a shorter one at the same place.
export async function guessCountry(env, title, summary = "") {
  const matchers = await countryMatchers(env);
  for (const t of [String(title || ""), String(summary || "")]) {
    let best = null;
    for (const [iso2, re] of matchers) {
      const m = re.exec(t);
      if (m && (!best || m.index < best.index)) best = { iso2, index: m.index };
    }
    if (best) return best.iso2;
  }
  return null;
}

// ---------- Jev ----------

async function jevQuestions(env) {
  const tactics = await all(env, "SELECT slug, name, definition FROM tactics ORDER BY sort");
  const criteria = {};
  for (const t of tactics) criteria[t.slug] = `${t.name}: ${t.definition.split(". ")[0]}`.slice(0, 200);
  return {
    in_scope: {
      type: "noul",
      instructions: "Does the text report a specific action taken or formally announced by a government, a government official or agency, a court acting on a government request, or a legislature, that limits journalists' or news outlets' ability to gather or publish news, in any country?",
      criteria: {
        true: "a concrete government action against reporters or outlets: access, credentials, licences, prosecution, arrest, surveillance, funding, expulsion, blocking or official labels",
        false: "opinion, rhetoric alone, a private company's action, crime by private people with no government role, entertainment, sport or unrelated news",
      },
    },
    tactic: { type: "choice", instructions: "Which tactic best describes the government action?", criteria },
  };
}

export async function jevClassify(env, state) {
  const paid = !!env.JEV_API_KEY;
  const headers = { "Content-Type": "application/json", "User-Agent": BROWSER_UA, Accept: "application/json" };
  if (paid) headers.Authorization = `Bearer ${env.JEV_API_KEY}`;
  const body = { model: JEV_MODEL, state: String(state).slice(0, JEV_STATE_LIMIT), questions: await jevQuestions(env) };
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const r = await fetch(paid ? JEV_PAID : JEV_DEMO, { method: "POST", headers, body: JSON.stringify(body) });
    if (r.ok) {
      const j = await r.json();
      return { answers: j.answers || {}, model: j.model || JEV_MODEL };
    }
    lastErr = `HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`;
    if (r.status !== 429 && r.status < 500) break;
    await new Promise((res) => setTimeout(res, 800 * attempt));
  }
  throw new Error(`jev ${lastErr}`);
}

// ---------- the hourly job ----------

// Plurals and inflections matter: "Subpoenas", "Judges" and "lawsuits" used to
// miss the screen (2026-09-29 fix), as did headlines naming an outlet rather
// than "press" ("CNN barred from ...").
const PRESS_RE = /\b(journalists?|journalism|reporters?|reporting|press|media|newspapers?|broadcasters?|outlets?|correspondents?|editors?|news agenc(y|ies)|news organi[sz]ations?|photojournalists?|photographers?|bloggers?|publishers?|newsrooms?|radio|television|tv|writers?|columnists?|cartoonists?|podcasters?|cnn|politico|ms ?now|msnbc|bbc|al jazeera|reuters|associated press|ap news|new york times|washington post|voice of america|voa|radio free \w+)\b/gi;
const STATE_RE = /\b(governments?|authorities|police|courts?|judges?|judicial|ministry|ministers?|laws?|bills?|acts? amendments?|amendments?|decrees?|arrest(ed|s|ing)?|detain(ed|s|ing)?|detention|jail(ed|s)?|prisons?|imprison(ed|ment)?|sentenc(ed|es|ing)|charged|charges|indict(ed|ment|s)?|prosecut(e|ed|ion|ors?)|ban(s|ned|ning)?|barred|bars|revok(e|ed|es)|revocation|expel(led|s)?|expulsion|deport(ed|ation)?|licen[cs]es?|regulators?|president|prime minister|parliament|congress|senate|legislat(ure|ion|ors?)|sued|sues|suing|lawsuits?|subpoena(s|ed)?|raid(ed|s)?|seiz(e|ed|ure)|block(ed|s|ing)?|shut(down| down)|visas?|accreditation|credentials?|pentagon|white house|kremlin|junta|military|army|security forces|spyware|surveillance|agents?|officials?|politicians?|lawmakers?|crackdown|censor(ed|s|ship)?|sedition|defamation|libel|espionage|cyber ?(crime|security)|regime|ice|fbi|doj|justice department|attorney general|state department|governor|mayor|attacks? on)\b/gi;

export function prefilterScore(text) {
  const t = String(text || "");
  const p = (t.match(PRESS_RE) || []).length;
  const g = (t.match(STATE_RE) || []).length;
  if (!p || !g) return Math.min(p, 1);
  return 1 + Math.min(p, 3) + Math.min(g, 3);
}

async function fetchFeed(feed) {
  const r = await fetch(feed.url, { headers: { "User-Agent": feed.google ? BROWSER_UA : FETCH_UA, Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.5" }, redirect: "follow", cf: { cacheTtl: 300 } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const text = await r.text();
  return parseFeed(text.slice(0, 2_000_000), feed);
}

// Google News item links (news.google.com/rss/articles/...) are kept as
// given: they open the publisher's page in a browser, and resolving them
// would cost a subrequest each. Title similarity catches the same story
// arriving from Google News and from the publisher's own feed.

export async function runCoverage(env, { maxNew = MAX_NEW_PER_RUN, dryRun = false } = {}) {
  const started = Date.now();
  const feeds = await getFeeds(env);
  const out = { started_at: isoNow(), feeds: feeds.length, feed_errors: [], fetched: 0, fresh: 0, duplicates: 0, scored: 0, shown: 0, hidden: 0, jev_errors: 0, pruned: 0, new_items: [] };
  const fetched = await Promise.allSettled(feeds.map((f) => fetchFeed(f)));
  let candidates = [];
  fetched.forEach((r, i) => {
    if (r.status === "fulfilled") candidates.push(...r.value);
    else out.feed_errors.push({ url: feeds[i].url, error: String(r.reason && r.reason.message || r.reason).slice(0, 120) });
  });
  out.fetched = candidates.length;
  const cutoff = isoNow(new Date(Date.now() - MAX_ITEM_AGE_DAYS * 86400000));
  candidates = candidates.filter((c) => !c.published_at || c.published_at >= cutoff);
  candidates.sort((a, b) => String(b.published_at || "").localeCompare(String(a.published_at || "")));
  out.fresh = candidates.length;

  const recent = await all(env, "SELECT url, title_key FROM coverage_items WHERE fetched_at >= ?", isoNow(new Date(Date.now() - RETENTION_DAYS * 86400000)));
  const seenUrls = new Set(recent.map((r) => r.url));
  const seenKeys = recent.map((r) => r.title_key);
  const batchKeys = [];
  const fresh = [];
  for (const c of candidates) {
    const key = titleKey(c.title);
    const url = canonicalUrl(c.link);
    if (!key || !url) continue;
    const dupByTitle = (k) => k === key || jaccard(k, key) >= 0.8;
    if (seenUrls.has(url) || seenKeys.some(dupByTitle) || batchKeys.some(dupByTitle)) { out.duplicates++; continue; }
    seenUrls.add(url);
    batchKeys.push(key);
    fresh.push({ ...c, url, key, pre: prefilterScore(`${c.title} ${c.summary}`) });
  }
  // Cheap keyword screen first: Jev scores only items that mention both
  // the press and a state actor or action, best matches and newest first.
  fresh.sort((x, y) => y.pre - x.pre || String(y.published_at || "").localeCompare(String(x.published_at || "")));
  const toScore = fresh.filter((c) => c.pre >= 2).slice(0, maxNew);
  const scoreSet = new Set(toScore);
  const results = new Map();
  for (let k = 0; k < toScore.length; k += 4) {
    if (Date.now() - started > 90000) break;
    const group = toScore.slice(k, k + 4);
    const settled = await Promise.allSettled(group.map((c) => jevClassify(env, `Headline: ${c.title}\nOutlet: ${c.publisher}\nDate: ${c.published_at || "unknown"}\nText: ${c.summary || c.title}`)));
    settled.forEach((r, i) => {
      if (r.status === "fulfilled") { results.set(group[i], r.value); out.scored++; }
      else { out.jev_errors++; if (out.jev_errors <= 3) out.feed_errors.push({ url: "jev", error: String(r.reason && r.reason.message || r.reason).slice(0, 160) }); }
    });
  }
  const now = isoNow();
  const stmts = [];
  for (const c of fresh) {
    const j = results.get(c);
    // Items not screened in, or not reached this run, are stored only when
    // they failed the keyword screen (so they are not re-read every hour);
    // screened items that were not scored wait for the next run.
    if (!j && scoreSet.has(c)) continue;
    const score = j && j.answers.in_scope && typeof j.answers.in_scope.noul === "number" ? j.answers.in_scope.noul : null;
    const tactic = j && j.answers.tactic ? j.answers.tactic.choice || null : null;
    const tacticConf = j && j.answers.tactic ? j.answers.tactic.confidence ?? null : null;
    const country = await guessCountry(env, c.title, c.summary);
    let state = score !== null && score >= SHOW_THRESHOLD ? "shown" : "hidden";
    let reason = !j ? "keyword screen" : score === null ? "not scored" : state === "shown" ? `in_scope ${score.toFixed(2)}` : `in_scope ${score.toFixed(2)} below ${SHOW_THRESHOLD}`;
    // Article date check before anything is shown (2026-12-22 rule).
    if (state === "shown") {
      const dc = Date.now() - started < 140000 ? await checkArticleDate(c) : null;
      if (dc && dc.stale) { state = "hidden"; reason = `stale: article dated ${dc.date.slice(0, 10)} (${dc.source})`; out.stale = (out.stale || 0) + 1; }
      else if (!dc || !dc.date) { reason += ", date unverified"; out.date_unverified = (out.date_unverified || 0) + 1; }
      else out.date_checked = (out.date_checked || 0) + 1;
    }
    if (state === "shown") out.shown++; else out.hidden++;
    if (j) out.new_items.push({ title: c.title, publisher: c.publisher, url: c.url, score, tactic, country, state });
    stmts.push(env.DB.prepare(`INSERT OR IGNORE INTO coverage_items (url, title, title_key, publisher, published_at, summary, feed_url, jev_in_scope, jev_model, tactic_guess, tactic_confidence, country_guess, state, state_reason, fetched_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(c.url, c.title, c.key, c.publisher, c.published_at, c.summary || null, c.feed_url, score, j ? j.model : null, tactic, tacticConf, country, state, reason, now, now));
  }
  out.screened_out = fresh.filter((c) => c.pre < 2).length;
  out.new_items.sort((x, y) => (y.score || 0) - (x.score || 0));
  if (!dryRun) for (let k = 0; k < stmts.length; k += 50) await env.DB.batch(stmts.slice(k, k + 50));
  if (!dryRun) {
    const pr = await env.DB.prepare("DELETE FROM coverage_items WHERE incident_id IS NULL AND COALESCE(published_at, fetched_at) < ?").bind(isoNow(new Date(Date.now() - RETENTION_DAYS * 86400000))).run();
    out.pruned = (pr.meta && pr.meta.changes) || 0;
    await refreshCoverageSearch(env);
  }
  out.duration_ms = Date.now() - started;
  if (env.KV && !dryRun) {
    try { await env.KV.put(LAST_RUN_KV_KEY, JSON.stringify({ ...out, new_items: out.new_items.slice(0, 20) })); } catch { /* best effort */ }
  }
  return out;
}

// ---------- article date check (2026-12-22 editorial rule) ----------
// "Never present something old as current." A feed's date is not proof of
// an article's date: Google News re-dates old pages when it re-crawls them
// (a 2019 Reuters story arrived dated 2026-12-20). Before an item is shown,
// find the publisher's own address and read the publication date from the
// article page. An item whose article is older than the date the site
// would show for it is hidden as stale. When no date can be read the item stays as scored and
// its reason says "date unverified", so the daily maintenance run can check it.

const DATE_FETCH_MS = 6000;
const DATE_MAX_BYTES = 400000;

function b64urlDecode(s) {
  try {
    let t = String(s).replace(/-/g, "+").replace(/_/g, "/");
    while (t.length % 4) t += "=";
    return atob(t);
  } catch { return ""; }
}

// Older Google News ids carry the article address inside the id itself.
export function decodeGoogleNewsId(url) {
  const m = /news\.google\.com\/(?:rss\/)?articles\/([A-Za-z0-9_-]+)/.exec(String(url || ""));
  if (!m) return null;
  const raw = b64urlDecode(m[1]);
  if (!raw || raw.includes("AU_yqL")) return null;
  const u = /https?:\/\/[\x21-\x7e]+/.exec(raw);
  return u ? u[0].replace(/[\x00-\x1f\x7f-\xff]+.*$/, "") : null;
}

async function fetchText(url, ms = DATE_FETCH_MS, max = DATE_MAX_BYTES) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { headers: { "User-Agent": BROWSER_UA, Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" }, redirect: "follow", signal: ctl.signal });
    if (!r.ok || !r.body) return { status: r.status, text: "", url: r.url || url };
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let text = "";
    while (text.length < max) {
      const { done, value } = await reader.read();
      if (done) break;
      text += dec.decode(value, { stream: true });
    }
    try { await reader.cancel(); } catch { /* done */ }
    return { status: r.status, text, url: r.url || url };
  } catch (e) {
    return { status: 0, text: "", url, error: String(e && e.message || e).slice(0, 80) };
  } finally { clearTimeout(timer); }
}

// The publisher's address for a Google News item: from the id when the id
// carries it, otherwise from a Bing News search for the same headline (Bing
// links name the publisher's own address).
export async function publisherUrl(item) {
  const url = item.url || item.link;
  if (!/news\.google\.com\//.test(String(url || ""))) return { url, via: "feed" };
  const fromId = decodeGoogleNewsId(url);
  if (fromId) return { url: fromId, via: "google-id" };
  const key = titleKey(item.title);
  if (!key) return { url: null, via: "none" };
  // Exact headline first, then the headline words with the publisher name.
  const clean = String(item.title).replace(/["“”]/g, "").slice(0, 150);
  let hits = [];
  let lastErr = "empty";
  for (const q of [`"${clean}"`, `${clean} ${String(item.publisher || "").slice(0, 40)}`]) {
    const res = await fetchText(BING(q), DATE_FETCH_MS, 300000);
    if (!res.text) { lastErr = res.status || res.error || "empty"; continue; }
    hits = parseFeed(res.text, { url: BING(q), org: "" });
    if (hits.some((h) => jaccard(titleKey(h.title), key) >= 0.6)) break;
  }
  if (!hits.length) return { url: null, via: `bing ${lastErr}` };
  const pub = String(item.publisher || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  let best = null;
  for (const h of hits) {
    const k = titleKey(h.title);
    const sim = k === key ? 1 : jaccard(k, key);
    if (sim < 0.6) continue;
    let host = "";
    try { host = new URL(h.link).hostname.replace(/^www\./, "").split(".")[0].replace(/[^a-z0-9]/g, ""); } catch { continue; }
    const p = String(h.publisher || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    const pubMatch = pub && (p === pub || (host.length > 3 && pub.includes(host)) || (p.length > 3 && pub.includes(p)));
    const score = sim + (pubMatch ? 1 : 0);
    if (!best || score > best.score) best = { score, url: h.link, bingDate: h.published_at, pubMatch };
  }
  if (!best) return { url: null, via: "bing no match" };
  return { url: best.url, via: best.pubMatch ? "bing" : "bing title only", bingDate: best.bingDate };
}

const DATE_META = "article:published_time|og:published_time|datepublished|date_published|publishdate|publish-date|publish_date|pubdate|dc\\.date\\.issued|dc\\.date|dcterms\\.created|parsely-pub-date|sailthru\\.date|cxenseparse:recs:publishtime|article\\.published|originalpublicationdate";

function validDate(s) {
  const t = String(s || "").trim();
  if (!/\d{4}/.test(t)) return null;
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) return null;
  const y = d.getUTCFullYear();
  if (y < 1990 || d.getTime() > Date.now() + 2 * 86400000) return null;
  return d;
}

// The article's own publication date, from (in order) structured data,
// meta tags, the address, and the first <time datetime>.
export function articleDate(html, url) {
  const found = [];
  const add = (s, src) => { const d = validDate(s); if (d) found.push({ d, src }); };
  for (const m of String(html).matchAll(/"datePublished"\s*:\s*"([^"]{8,40})"/g)) add(m[1], "json-ld");
  const metaA = new RegExp(`<meta[^>]+(?:property|name|itemprop)\\s*=\\s*["'](?:${DATE_META})["'][^>]*?content\\s*=\\s*["']([^"']{8,40})["']`, "gi");
  const metaB = new RegExp(`<meta[^>]+content\\s*=\\s*["']([^"']{8,40})["'][^>]*?(?:property|name|itemprop)\\s*=\\s*["'](?:${DATE_META})["']`, "gi");
  for (const m of String(html).matchAll(metaA)) add(m[1], "meta");
  for (const m of String(html).matchAll(metaB)) add(m[1], "meta");
  if (found.length) {
    const first = found.reduce((a, b) => (b.d < a.d ? b : a));
    return { date: isoNow(first.d), source: first.src };
  }
  const u = /\/((?:19|20)\d{2})[\/-](0[1-9]|1[0-2])[\/-](0[1-9]|[12]\d|3[01])(?:[\/-]|$)/.exec(String(url || ""));
  if (u) { const d = validDate(`${u[1]}-${u[2]}-${u[3]}T12:00:00Z`); if (d) return { date: isoNow(d), source: "url" }; }
  // Year and month only: take the month's last day, so a story is never
  // called older than it can be.
  const ym = /\/((?:19|20)\d{2})\/(0[1-9]|1[0-2])\//.exec(String(url || ""));
  if (ym) { const d = validDate(new Date(Date.UTC(+ym[1], +ym[2], 0, 12)).toISOString()); if (d) return { date: isoNow(d), source: "url" }; }
  const t = /<time[^>]+datetime\s*=\s*["']([^"']{8,40})["']/i.exec(String(html));
  if (t) { const d = validDate(t[1]); if (d) return { date: isoNow(d), source: "time" }; }
  return { date: null, source: null };
}

// Checks one item. Stale means the article is older than the date the site
// would show for it: by more than STALE_GAP_DAYS when the publisher's own
// page was read, or by more than STALE_GAP_LOOSE_DAYS when only another
// outlet's copy of the same headline could be found. Returns
// { stale, date, source, via, url }.
const STALE_GAP_DAYS = 3;
const STALE_GAP_LOOSE_DAYS = 30;
export async function checkArticleDate(item) {
  const shownAs = item.published_at ? Date.parse(item.published_at) : Date.now();
  const pu = await publisherUrl(item);
  let date = null; let source = null; let finalUrl = pu.url;
  if (pu.url) {
    const page = await fetchText(pu.url);
    finalUrl = page.url || pu.url;
    if (page.text) ({ date, source } = articleDate(page.text, finalUrl));
    if (!date) { const fromUrl = articleDate("", finalUrl); if (fromUrl.date) ({ date, source } = fromUrl); }
  }
  if (!date && pu.bingDate && pu.via === "bing") { date = pu.bingDate; source = "bing"; }
  const gap = pu.via === "bing title only" ? STALE_GAP_LOOSE_DAYS : STALE_GAP_DAYS;
  const stale = !!(date && Date.parse(date) < shownAs - gap * 86400000);
  return { stale, date, source, via: pu.via, url: finalUrl };
}

// Re-checks stored items (admin: POST /admin/coverage/datecheck). Hides
// stale ones unless dryRun. Picks the given ids, or shown items fetched in
// the last `days` days.
export async function recheckCoverageDates(env, { ids = null, days = 3, limit = 25, dryRun = true } = {}) {
  const rows = Array.isArray(ids) && ids.length
    ? await all(env, `SELECT id, url, title, publisher, published_at, state, state_reason FROM coverage_items WHERE id IN (${ids.map(() => "?").join(",")})`, ...ids.map((x) => parseInt(x, 10)))
    : await all(env, "SELECT id, url, title, publisher, published_at, state, state_reason FROM coverage_items WHERE state = 'shown' AND fetched_at >= ? ORDER BY fetched_at DESC LIMIT ?", isoNow(new Date(Date.now() - days * 86400000)), Math.min(limit, 40));
  const results = [];
  for (const r of rows) {
    const c = await checkArticleDate(r);
    let action = "none";
    if (c.stale && r.state === "shown") {
      action = dryRun ? "would hide" : "hidden";
      if (!dryRun) await env.DB.prepare("UPDATE coverage_items SET state = 'hidden', state_reason = ?, updated_at = ? WHERE id = ?").bind(`stale: article dated ${c.date.slice(0, 10)} (${c.source})`, isoNow(), r.id).run();
    }
    results.push({ id: r.id, title: r.title, state: r.state, action, ...c });
  }
  if (!dryRun && results.some((x) => x.action === "hidden")) await refreshCoverageSearch(env);
  return { checked: results.length, dry_run: dryRun, results };
}

// ---------- context for each headline (2026-12-22) ----------
// Every listed headline carries our own note (the editorial blurb when one
// has been written, otherwise one built from the record: publisher, country,
// the category of press restriction and what the record holds on it), a
// link to the category's page, the country's page in the record, a related
// record entry when one matches, and more news of the same kind. The
// headline itself opens the original reporting in a new window.

function sentence1(s) {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  const m = /^(.+?[.!?])(\s|$)/.exec(t);
  return m ? m[1] : t;
}

export async function coverageContext(env, items) {
  if (!items || !items.length) return items || [];
  let tactics = new Map();
  try { tactics = new Map((await all(env, "SELECT slug, name, definition FROM tactics")).map((t) => [t.slug, t])); } catch { /* optional */ }
  const ccs = [...new Set(items.map((i) => i.country_guess).filter(Boolean))];
  let names = new Map();
  let rel = [];
  if (ccs.length) {
    const qs = ccs.map(() => "?").join(",");
    try { names = new Map((await all(env, `SELECT iso2, name FROM countries WHERE iso2 IN (${qs})`, ...ccs)).map((r) => [r.iso2, r.name])); } catch { /* optional */ }
    try { rel = await all(env, `SELECT slug, title, country, tactic_primary, occurred_on FROM incidents WHERE pub_state = 'published' AND country IN (${qs}) ORDER BY occurred_on DESC`, ...ccs); } catch { /* optional */ }
  }
  return items.map((i) => {
    const t = i.tactic_guess ? tactics.get(i.tactic_guess) : null;
    const inCountry = i.country_guess ? rel.filter((r) => r.country === i.country_guess) : [];
    const related = i.incident_slug ? { slug: i.incident_slug, title: i.incident_title } : (t ? inCountry.find((r) => r.tactic_primary === t.slug) || null : null);
    return { ...i, ctx: { tactic: t ? { slug: t.slug, name: t.name, def: sentence1(t.definition) } : null, country: i.country_guess || null, country_name: i.country_guess ? names.get(i.country_guess) || i.country_guess : null, related, country_entries: inCountry.length } };
  });
}

export function coverageNote(i) {
  if (i.blurb) return i.blurb;
  const x = i.ctx || {};
  const pub = i.publisher ? `A ${i.publisher} report` : "A news report";
  const where = x.country_name ? ` on ${x.country_name}` : "";
  let s = `${pub}${where}.`;
  if (x.tactic) s += ` It falls under ${x.tactic.name.toLowerCase()}, which this record defines as: ${x.tactic.def.replace(/^./, (ch) => ch.toLowerCase())}`;
  if (x.country_name && x.country_entries) s += ` The record holds ${x.country_entries} ${x.country_entries === 1 ? "entry" : "entries"} on ${x.country_name}.`;
  return s;
}

export function coverageItemHtml(i, badge) {
  const x = i.ctx || {};
  const links = [];
  if (x.tactic) links.push(`Category: ${a(`/tactics/${x.tactic.slug}`, x.tactic.name)}`);
  if (x.country) links.push(a(`/countries/${x.country.toLowerCase()}`, `${x.country_name} in the record`));
  if (x.related) links.push(`Related entry: ${a(`/incidents/${x.related.slug}`, x.related.title)}`);
  if (x.tactic) links.push(a(`/coverage?tactic=${x.tactic.slug}`, "More news like this"));
  return `<li class="coverage-item">${badge || '<span class="cc-none" aria-hidden="true"></span>'}${extLink({ url: i.url, title: i.title, link_state: "live" })}<span class="coverage-item__meta"><b>${escapeHtml(i.publisher || "")}</b>${i.published_at ? ` · <time datetime="${escapeHtml(i.published_at)}">${escapeHtml(proseDate(i.published_at.slice(0, 10)))}</time>` : ""}${x.country_name ? ` · ${escapeHtml(x.country_name)}` : ""}</span><p class="coverage-item__summary">${escapeHtml(coverageNote(i))}</p>${links.length ? `<p class="coverage-item__links">${links.join('<span aria-hidden="true"> · </span>')}</p>` : ""}</li>`;
}

// Shown items go into the site search index (record_type coverage_item).
export async function refreshCoverageSearch(env) {
  try {
    await env.DB.prepare("DELETE FROM search_fts WHERE record_type = 'coverage_item'").run();
    await env.DB.prepare("INSERT INTO search_fts (record_type, record_id, title, body) SELECT 'coverage_item', id, title, COALESCE(publisher, '') || ' ' || COALESCE(summary, '') FROM coverage_items WHERE state = 'shown'").run();
  } catch { /* search is optional */ }
}

export async function lastCoverageRun(env) {
  try { return env.KV ? await env.KV.get(LAST_RUN_KV_KEY, "json") : null; } catch { return null; }
}

// ---------- reads ----------

export async function listCoverage(env, { state = "shown", limit = 200, offset = 0, country = null, tactic = null, from = null, to = null } = {}) {
  const where = [];
  const binds = [];
  if (state && state !== "all") { where.push("state = ?"); binds.push(state); }
  if (country) { where.push("country_guess = ?"); binds.push(String(country).toUpperCase()); }
  if (tactic) { where.push("tactic_guess = ?"); binds.push(tactic); }
  if (from) { where.push("COALESCE(published_at, fetched_at) >= ?"); binds.push(from); }
  if (to) { where.push("substr(COALESCE(published_at, fetched_at), 1, 10) <= ?"); binds.push(to); }
  binds.push(limit, offset);
  return all(env, `SELECT c.*, i.slug AS incident_slug, i.title AS incident_title FROM coverage_items c LEFT JOIN incidents i ON i.id = c.incident_id
    ${where.length ? `WHERE ${where.map((w) => `c.${w}`).join(" AND ")}` : ""} ORDER BY COALESCE(c.published_at, c.fetched_at) DESC, c.id DESC LIMIT ? OFFSET ?`, ...binds);
}

export async function updateCoverageItem(env, id, body, scope) {
  const item = await first(env, "SELECT * FROM coverage_items WHERE id = ?", id);
  if (!item) throw new ValidationError({ error: "not_found" }, 404);
  const sets = [];
  const binds = [];
  if (body.state !== undefined) {
    if (!["shown", "hidden"].includes(body.state)) throw new ValidationError({ field: "state", error: "enum", allowed: ["shown", "hidden"] });
    if (!body.reason) throw new ValidationError({ field: "reason", error: "required" });
    sets.push("state = ?", "state_reason = ?");
    binds.push(body.state, String(body.reason).slice(0, 300));
  }
  if (body.incident_slug !== undefined) {
    if (scope !== "publish") throw new ValidationError({ error: "forbidden", reason: "attaching coverage to an incident needs the publish scope" }, 403);
    let incId = null;
    if (body.incident_slug) {
      const inc = await first(env, "SELECT id FROM incidents WHERE slug = ?", body.incident_slug);
      if (!inc) throw new ValidationError({ field: "incident_slug", error: "unknown_slug" });
      incId = inc.id;
    }
    sets.push("incident_id = ?");
    binds.push(incId);
  }
  for (const k of ["tactic_guess", "country_guess"]) {
    if (body[k] !== undefined) { sets.push(`${k} = ?`); binds.push(body[k] || null); }
  }
  // Our own note under the headline (2026-12-22): what the report covers and
  // why it matters to this record. Plain text, no em or en dashes.
  if (body.blurb !== undefined) {
    const b = body.blurb === null ? null : String(body.blurb).replace(/\s+/g, " ").trim();
    if (b && /[\u2013\u2014]/.test(b)) throw new ValidationError({ field: "blurb", error: "no_dashes", reason: "em and en dashes are not used on this site" });
    if (b && b.length > 600) throw new ValidationError({ field: "blurb", error: "too_long", max: 600 });
    sets.push("blurb = ?");
    binds.push(b || null);
  }
  if (!sets.length) throw new ValidationError({ error: "nothing_to_update", fields: ["state", "reason", "incident_slug", "tactic_guess", "country_guess", "blurb"] });
  sets.push("updated_at = ?");
  binds.push(isoNow(), id);
  await env.DB.prepare(`UPDATE coverage_items SET ${sets.join(", ")} WHERE id = ?`).bind(...binds).run();
  await refreshCoverageSearch(env);
  return first(env, "SELECT * FROM coverage_items WHERE id = ?", id);
}
