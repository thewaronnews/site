// Public page handlers. Each returns a doc (see render.js), a Response, or
// null (404). The same doc renders as HTML, Markdown and JSON.

import {
  a, escapeHtml, extLink, isoNow, isoDate, sha256Hex, normalizeQuestion, proseDate, mdToPlain, truncate,
  safeJsonParse, updatedMeta,
} from "./util.js";
import {
  all, first, sourceObject, listIncidents, getIncidentFull, listActors, getActorFull, listOutlets, getOutletFull,
  listJournalists, getJournalistFull, listCases, getCaseFull,
  listGlossary, getGlossaryTerm, listExplainers, getExplainer, getClaim, attachSources, getSource, listSourceChecks,
  listChanges, recordPathFor, getLastExport,
} from "./db.js";
import { Footnotes, linkCell } from "./render.js";
import { refData, queryIncidents, countryName, rsfText, rsfData } from "./search.js";
import { homeHtml, incidentHtml, shortTitle } from "./views.js";
import { firstSentence } from "./ladders.js";
import { listCoverage, coverageContext } from "./coverage.js";
import {
  incidentLd, actorLd, outletLd, journalistLd, caseLd, articleLd, definedTermLd, definedTermSetLd, datasetLd, websiteLd,
} from "./jsonld.js";
import {
  SITE_NAME, SITE_ORIGIN, SITE_SUBTITLE, HOME_DEFINITION, HOME_METHOD_LINE, HOME_DATA_LINE,
  INCIDENT_STATUS_LABELS, CASE_STATUS_LABELS, LEVEL_LABELS, COUNTRY_NAMES, SUBDIVISION_NAMES, DATA_LICENSE, LICENSE_URL,
  CONTINENTS, OUTCOME_LABELS, STAGE_LABELS, STAGE_ORDER,
  ATTRIBUTION_TEXT, CONTACT_CORRECTIONS, DATA_REPO_DEFAULT,
} from "./site.js";
import { POLICY_PAGES, POLICY_VERSION, PAGE_NOTES } from "./content.js";
import { FEED_LIST } from "./feeds.js";
import { COUNTS_CAVEAT } from "./v2routes.js";
import { TOOLS, SUPPORTED_PROTOCOL_VERSIONS } from "./mcp.js";
import { hashIp } from "./logger.js";

const LICENSE = { name: DATA_LICENSE, url: LICENSE_URL };
const BODY_TYPE_LABELS = { executive_office: "executive office", agency: "agency", regulator: "regulator", legislature: "legislature", court: "court", law_enforcement: "law enforcement", foreign_government: "national government", other: "body" };
const COURT_LEVEL_LABELS = { trial: "trial court", appellate: "appeals court", supreme: "supreme court", agency: "agency tribunal", foreign: "national court" };

function citeAs(title, path) {
  return `${title}. ${ATTRIBUTION_TEXT}. ${SITE_ORIGIN}${path}. Retrieved ${isoDate()}.`;
}

function placeLabel(jurisdiction, country) {
  const j = String(jurisdiction || "");
  const sub = SUBDIVISION_NAMES[j.split(":")[0]];
  const place = j.includes(":") ? j.split(":")[1].replace(/-/g, " ") : null;
  if (sub) return [place, sub, "United States"].filter(Boolean).join(", ");
  if (j === "US") return "United States";
  return COUNTRY_NAMES[country] || COUNTRY_NAMES[j] || j;
}

function incidentDate(r) {
  return proseDate(r.occurred_on, r.occurred_on_precision);
}

function incidentCard(r) {
  return {
    date: incidentDate(r),
    title: r.title,
    href: `/incidents/${r.slug}`,
    body: truncate(mdToPlain(r.summary), 240),
    meta: [r.country_name, r.tactic_name, r.leader_name ? `head of government ${r.leader_name}` : null].filter(Boolean).join(". "),
  };
}

// 410 for withdrawn records and reverted notes (spec 3.1): title, dates,
// reason, link to /corrections; the withdrawn text is not shown.
async function goneDoc(env, path, title, { publishedAt, withdrawnAt, reason }) {
  return {
    status: 410,
    path,
    title,
    noindex: true,
    blocks: [
      { k: "p", text: `This entry was withdrawn${withdrawnAt ? ` on ${String(withdrawnAt).slice(0, 10)}` : ""}. It was first published ${publishedAt ? String(publishedAt).slice(0, 10) : "on an unrecorded date"}.` },
      ...(reason ? [{ k: "p", text: `Reason: ${reason}` }] : []),
      { k: "html", html: `<p>The corrections policy and log are at ${a("/corrections", "/corrections")}.</p>`, text: `The corrections policy and log are at ${SITE_ORIGIN}/corrections.` },
    ],
    data: { status: "withdrawn", title, published_at: publishedAt || null, withdrawn_at: withdrawnAt || null, reason: reason || null, corrections: `${SITE_ORIGIN}/corrections` },
  };
}

async function withdrawnInfo(env, recordType, id) {
  return first(env, "SELECT changed_at, reason FROM changes WHERE kind = 'record_withdrawn' AND record_type = ? AND record_id = ? ORDER BY id DESC LIMIT 1", recordType, id);
}

export function notFoundDoc(path) {
  return {
    status: 404, path, title: "Not found", noindex: true,
    blocks: [{ k: "html", html: `<p>No page exists at this address. Start from ${a("/incidents", "the incident list")}, ${a("/timeline", "the timeline")} or ${a("/search", "search")}.</p>`, text: `No page exists at this address. Start from ${SITE_ORIGIN}/incidents, ${SITE_ORIGIN}/timeline or ${SITE_ORIGIN}/search.` }],
    data: { error: "not_found", path },
  };
}

export function methodNotAllowedDoc(path, allowed) {
  return { status: 405, path, title: "Method not allowed", noindex: true, blocks: [{ k: "p", text: `This address accepts ${allowed.join(", ")}.` }], data: { error: "method_not_allowed", allow: allowed } };
}

// ---------- home ----------

// The focal case of the home page (Atlas design): the September 2026 White
// House action against CNN, MS NOW and Politico.
const FOCAL_INCIDENT = "2026-white-house-bans-cnn-msnow-politico";

// "New guides" block on the home page (Crank E2 experiment, 2026-12-10):
// only the explainers listed here are linked from the home page, in this
// order. Explainers not listed get no home-page link. Unpublished slugs are
// skipped.
const HOME_NEW_GUIDES = ["what-is-a-white-house-press-pool", "espionage-act-and-journalists"];

async function homeNewGuides(env) {
  if (!HOME_NEW_GUIDES.length) return [];
  const rows = await all(env, `SELECT slug, title, dek, published_at FROM explainers WHERE pub_state = 'published' AND slug IN (${HOME_NEW_GUIDES.map(() => "?").join(", ")})`, ...HOME_NEW_GUIDES);
  const bySlug = new Map(rows.map((r) => [r.slug, r]));
  return HOME_NEW_GUIDES.map((s) => bySlug.get(s)).filter(Boolean);
}

// HTML-only data for the Atlas home page (views.js homeHtml). Nothing here
// reaches the .md or .json twin.
async function homeView(env, ref, res, coverage, contList) {
  const rows = res.all;
  const inRecord = new Set(rows.map((r) => r.country));
  const names = new Map(ref.countryList.map((c) => [c.iso2, c.name]));
  const tname = (t) => (ref.tactics.get(t) || {}).name || t;
  const f = rows.find((r) => r.slug === FOCAL_INCIDENT) || rows.find((r) => r.country === "US") || null;
  let focal = null;
  if (f) {
    const events = await all(env, "SELECT occurred_on, occurred_on_precision, kind, label FROM events WHERE incident_id = ? AND pub_state = 'published' ORDER BY occurred_on, id", f.id);
    const plain = mdToPlain(f.summary);
    const one = firstSentence(plain, 400);
    const rest = plain.slice(one.length).trim();
    focal = {
      ...f, events, rsf: f.rsf || rsfData(ref.countries.get(f.country)),
      tactics: f.tactics.map((t) => ({ slug: t, name: tname(t) })),
      summaryParas: [one, ...(rest ? [truncate(rest, 360)] : [])],
      recentEvents: events.slice(-3).reverse(), eventCount: events.length, updated: updatedMeta(f).updated || null,
    };
  }
  // Latest entries in the record, newest first, the ongoing case excluded
  // (it has its own card).
  const latest = rows.filter((r) => !f || r.slug !== f.slug).sort((x, y) => y.occurred_on.localeCompare(x.occurred_on)).slice(0, 4)
    .map((r) => ({ slug: r.slug, title: r.title, country: r.country, country_name: r.country_name, occurred_on: r.occurred_on, occurred_on_precision: r.occurred_on_precision, updated: updatedMeta(r).updated || null }));
  // Ladder teaser: the focal incident's main tactic, one rung per stage
  // (the United States row first where there is one, then the latest).
  const lt = (f && f.tactic_primary) || "access_ban";
  const ladderRows = rows.filter((r) => r.tactics.includes(lt));
  const byStage = {};
  for (const st of STAGE_ORDER) {
    const list = ladderRows.filter((r) => r.stage === st).sort((x, y) => (y.country === "US") - (x.country === "US") || y.occurred_on.localeCompare(x.occurred_on));
    if (list.length) {
      const r = list[0];
      byStage[st] = { slug: r.slug, country: r.country, country_name: r.country_name, year: r.occurred_on.slice(0, 4), focal: r.country === "US", what: truncate(firstSentence(mdToPlain(r.summary), 400).replace(/^(?:On|In|From|By) [A-Z][^,]{2,28}(?:, \d{4})?, /, "").replace(/^./, (ch) => ch.toUpperCase()), 110) };
    }
  }
  // Era strip: one anchor per decade, the earliest entry in it.
  const nowYear = new Date().getUTCFullYear();
  const decades = [];
  for (let d = 1900; d <= nowYear; d += 10) {
    const list = rows.filter((r) => r.occurred_on.slice(0, 3) === String(d).slice(0, 3)).sort((x, y) => x.occurred_on.localeCompare(y.occurred_on));
    const pick = d >= 2020 ? list.filter((r) => r.country !== "US").pop() || list[list.length - 1] : list[0];
    decades.push({ decade: `${d}s`, anchor: pick ? { year: pick.occurred_on.slice(0, 4), country: pick.country_name, what: shortTitle(pick.title.replace(new RegExp(`^(?:${pick.country_name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})(?:'s)?\\s+`), ""), 48) } : null });
  }
  if (focal) decades[decades.length - 1].anchor = { year: focal.occurred_on.slice(0, 4), country: focal.country_name, what: "three outlets' passes deactivated at the White House" };
  const contCounts = new Map();
  for (const cc of inRecord) {
    const c = ref.countries.get(cc);
    if (c) contCounts.set(c.continent, (contCounts.get(c.continent) || 0) + 1);
  }
  return {
    year: String(nowYear), today: new Date().toISOString().slice(0, 10), inRecord, countryNames: names, caveat: COUNTS_CAVEAT, focal, latest,
    continents: contList.map(([k, v]) => [k, v, contCounts.get(k) || 0]),
    tactics: ref.tacticList.map((t) => ({ slug: t.slug, name: t.name })),
    ladder: { slug: lt, name: tname(lt), byStage },
    stageDefs: Object.fromEntries(STAGE_ORDER.map((st) => [st, firstSentence(((PAGE_NOTES.stages || {})[st] || {}).definition || "", 90).replace(/:.*$/, "")])),
    decades,
    coverage: coverage.map((i) => ({ ...i, country: i.country_guess || null })),
    dataLine: HOME_DATA_LINE,
    tools: [{ label: "Data package", href: "/data" }, { label: "incidents.csv", href: "/incidents.csv" }, { label: "MCP server", href: "/mcp" }, { label: "Feeds", href: "/feeds" }, { label: "llms.txt", href: "/llms.txt" }],
  };
}

export async function homeHandler({ env }) {
  const ref = await refData(env);
  const res = await queryIncidents(env, {}, { paginate: false });
  const latest = res.all.slice(0, 5);
  const coverage = await coverageContext(env, await listCoverage(env, { state: "shown", limit: 8 }));
  const counts = await first(env, `SELECT (SELECT COUNT(*) FROM incidents WHERE pub_state = 'published') AS incidents,
    (SELECT COUNT(*) FROM cases WHERE pub_state = 'published') AS cases,
    (SELECT COUNT(*) FROM claims WHERE status = 'current') AS claims,
    (SELECT COUNT(*) FROM sources) AS sources,
    (SELECT COUNT(DISTINCT country) FROM incidents WHERE pub_state = 'published') AS countries`);
  // v3: continents in map order, without per-place counts (the record is
  // deepest for the United States; a count per place reads as a ranking).
  const contList = Object.entries(CONTINENTS).filter(([k]) => res.all.some((r) => r.continent === k));
  const blocks = [
    { k: "p", text: HOME_DEFINITION },
    { k: "p", text: HOME_METHOD_LINE },
    { k: "h2", text: "The United States" },
    { k: "html", html: `<p>${a("/united-states", "The United States chapter")}: the situation in 2025 and 2026, the record since 1917, and, for each tactic in use now, where the same tactic has led in other countries.</p>`, text: `The United States chapter: ${SITE_ORIGIN}/united-states` },
    { k: "h2", text: "Ladders" },
    { k: "p", text: "Each ladder takes one tactic and sets out, stage by stage, what governments have done with it: restrict, pressure, punish, silence, eliminate." },
    { k: "ul", items: ref.tacticList.map((t) => linkCell(`/ladders/${t.slug}`, t.name)) },
    { k: "html", html: `<p>${a("/ladders", "All ladders")} · ${a("/tactics", "All tactics, defined")}</p>`, text: `Ladders: ${SITE_ORIGIN}/ladders. Tactics: ${SITE_ORIGIN}/tactics` },
    { k: "h2", text: "By place" },
    { k: "ul", items: contList.map(([k, v]) => linkCell(`/continents/${k}`, v)) },
    { k: "html", html: `<p>${a("/countries", "All countries in the record, with RSF ranks")}</p>`, text: `Countries: ${SITE_ORIGIN}/countries` },
    { k: "p", cls: "counts-caveat", text: COUNTS_CAVEAT },
    { k: "h2", text: "By time" },
    { k: "html", html: `<p>${a("/eras", "Decade by decade since 1900")} · ${a("/timeline", "The timeline")}</p>`, text: `Eras: ${SITE_ORIGIN}/eras. Timeline: ${SITE_ORIGIN}/timeline` },
    { k: "h2", text: "Latest incidents" },
    { k: "cards", items: latest.map(incidentCard), empty: "No incidents are published yet." },
    { k: "html", html: `<p>${a("/incidents", `All ${counts.incidents} incidents`)} · ${a("/cases", "Court cases")} · ${a("/search", "Search and filter")}</p>`, text: `All ${counts.incidents} incidents: ${SITE_ORIGIN}/incidents. Cases: ${SITE_ORIGIN}/cases. Search: ${SITE_ORIGIN}/search` },
    { k: "h2", text: "Recent coverage" },
    coverage.length
      ? { k: "html", html: `<ul class="coverage-list">${coverage.map((i) => `<li>${extLink({ url: i.url, title: i.title, link_state: "live" })} <span class="coverage-item__meta">${escapeHtml(i.publisher || "")}${i.published_at ? `, ${escapeHtml(proseDate(i.published_at.slice(0, 10)))}` : ""}</span></li>`).join("")}</ul><p>${a("/coverage", "All recent coverage")}</p>`, text: coverage.map((i) => `- [${i.title}](${i.url}), ${i.publisher || ""}`).join("\n") }
      : { k: "html", html: `<p>${a("/coverage", "Recent coverage")} from news organisations worldwide, collected hourly.</p>`, text: `Recent coverage: ${SITE_ORIGIN}/coverage` },
    { k: "h2", text: "Data and tools" },
    { k: "p", text: HOME_DATA_LINE },
    { k: "feeds", items: [{ label: "datapackage.json", href: "/data/datapackage.json" }, { label: "incidents.csv", href: "/incidents.csv" }, { label: "MCP /mcp", href: "/mcp" }, { label: "llms.txt", href: "/llms.txt" }, { label: "Atom: Incidents", href: "/incidents/atom.xml" }, { label: "Atom: Recent coverage", href: "/coverage/atom.xml" }] },
  ];
  const guides = await homeNewGuides(env);
  if (guides.length) {
    const i = blocks.findIndex((b) => b.k === "h2" && b.text === "Ladders");
    blocks.splice(i, 0, { k: "h2", text: "New guides" }, { k: "ul", items: guides.map((g) => linkCell(`/explainers/${g.slug}`, g.title)) });
  }
  const view = await homeView(env, ref, res, coverage, contList);
  view.guides = guides;
  return {
    path: "/",
    title: SITE_NAME,
    subtitle: SITE_SUBTITLE,
    jsonld: websiteLd(),
    layout: "home",
    htmlBody: () => homeHtml(view),
    blocks,
    updatedAt: res.all.map((r) => r.updated_at).sort().pop() || null,
    data: {
      name: SITE_NAME, subtitle: SITE_SUBTITLE, definition: HOME_DEFINITION, counts,
      continents: contList.map(([k, v]) => ({ slug: k, name: v, url: `${SITE_ORIGIN}/continents/${k}` })),
      tactics: ref.tacticList.map((t) => ({ slug: t.slug, name: t.name, url: `${SITE_ORIGIN}/tactics/${t.slug}`, ladder_url: `${SITE_ORIGIN}/ladders/${t.slug}` })),
      united_states_chapter: `${SITE_ORIGIN}/united-states`, ladders: `${SITE_ORIGIN}/ladders`, counts_caveat: COUNTS_CAVEAT,
      latest_incidents: latest.map((i) => ({ slug: i.slug, title: i.title, occurred_on: i.occurred_on, country: i.country, tactic_primary: i.tactic_primary, outcome: i.outcome, url: i.url })),
      recent_coverage: coverage.map((i) => ({ title: i.title, url: i.url, publisher: i.publisher, published_at: i.published_at })),
      new_guides: guides.map((g) => ({ slug: g.slug, title: g.title, url: `${SITE_ORIGIN}/explainers/${g.slug}` })),
      dataset: `${SITE_ORIGIN}/data`, mcp: `${SITE_ORIGIN}/mcp`, license: LICENSE,
    },
  };
}

// ---------- incidents ----------

// The newest dated event on a record (by date, then insertion order).
function latestPublishedEvent(events) {
  const list = (events || []).filter((e) => e && e.occurred_on && e.label);
  if (!list.length) return null;
  return list.reduce((m, e) => (e.occurred_on >= m.occurred_on ? e : m));
}

function sourcesCount(full) {
  const ids = new Set((full.sources || []).map((s) => s.id));
  for (const c of full.claims || []) ids.add(c.source_id);
  return ids.size;
}

export async function incidentHandler({ env }, slug) {
  const full = await getIncidentFull(env, slug);
  if (!full) return null;
  const r = full.row;
  if (r.pub_state === "withdrawn") {
    const w = await withdrawnInfo(env, "incident", r.id);
    return goneDoc(env, `/incidents/${slug}`, r.title, { publishedAt: r.published_at, withdrawnAt: w && w.changed_at, reason: w && w.reason });
  }
  if (r.pub_state !== "published") return null;
  const fn = new Footnotes(full.claims);
  // Claims of linked records may be cited too.
  const refIds = [...`${r.summary} ${r.what_happened} ${r.stated_justification || ""} ${r.effect_on_reporting || ""}`.matchAll(/\{c:(\d+)\}/g)].map((m) => parseInt(m[1], 10));
  const missing = refIds.filter((id) => !fn.byId.has(id));
  if (missing.length) fn.add(await attachSources(env, await all(env, `SELECT * FROM claims WHERE id IN (${missing.map(() => "?").join(",")})`, ...missing)));

  const ref = await refData(env);
  const tacticRows = await all(env, "SELECT tactic_slug, is_primary FROM incident_tactics WHERE incident_id = ? ORDER BY is_primary DESC, tactic_slug", r.id);
  const tacticSlugs = tacticRows.length ? tacticRows.map((t) => t.tactic_slug) : (r.tactic_primary ? [r.tactic_primary] : []);
  const leader = r.leader_slug ? await first(env, "SELECT slug, name, pub_state FROM actors WHERE slug = ?", r.leader_slug) : null;
  const facts = [
    ["Country", (() => { const c = ref.countries.get(r.country); const t = rsfText(c); const l = linkCell(`/countries/${r.country.toLowerCase()}`, countryName(ref, r.country)); return t ? { html: `${l.html} (${c.press_freedom_source_url ? a(c.press_freedom_source_url, t) : escapeHtml(t)})`, text: `${l.text} (${t})` } : l; })()],
    ["Where", placeLabel(r.jurisdiction, r.country)],
    ["Level of government", LEVEL_LABELS[r.level] || r.level],
  ];
  if (tacticSlugs.length) facts.push([tacticSlugs.length > 1 ? "Tactics" : "Tactic", { html: tacticSlugs.map((t) => a(`/tactics/${t}`, (ref.tactics.get(t) || {}).name || t)).join(", "), text: tacticSlugs.map((t) => (ref.tactics.get(t) || {}).name || t).join(", ") }]);
  if (r.stage) facts.push(["Stage", { html: `${escapeHtml(STAGE_LABELS[r.stage] || r.stage)} (${a(`/ladders/${r.tactic_primary || tacticSlugs[0] || ""}#stage-${r.stage}`, "see the ladder")})`, text: `${STAGE_LABELS[r.stage] || r.stage} (ladder: ${SITE_ORIGIN}/ladders/${r.tactic_primary || tacticSlugs[0] || ""}#stage-${r.stage})` }]);
  if (r.ladder_note) facts.push(["Ladder note", r.ladder_note]);
  if (leader) facts.push(["Head of government at the time", leader.pub_state === "published" ? linkCell(`/leaders/${leader.slug}`, leader.name) : leader.name]);
  if (r.issue_of_the_day) facts.push(["Issue of the day", r.issue_of_the_day]);
  facts.push(["Outcome", `${OUTCOME_LABELS[r.outcome] || "Unknown"}${r.outcome_on ? `, ${proseDate(r.outcome_on)}` : ""}${r.outcome_note ? `. ${r.outcome_note}` : ""}`]);
  facts.push(["Era", { html: a(`/eras/${r.era || `${r.occurred_on.slice(0, 3)}0s`}`, `The ${r.era || `${r.occurred_on.slice(0, 3)}0s`}`), text: `The ${r.era || `${r.occurred_on.slice(0, 3)}0s`}` }]);
  const summaryBlock = { k: "md", md: r.summary };
  const factsBlock = { k: "dl", items: facts };
  const justificationBlock = r.stated_justification ? { k: "md", md: r.stated_justification } : null;
  const blocks = [summaryBlock, factsBlock];
  blocks.push({ k: "h2", text: "What happened" }, { k: "md", md: r.what_happened });
  if (r.stated_justification) blocks.push({ k: "h2", text: "What reason was given" }, justificationBlock);
  if (r.effect_on_reporting) blocks.push({ k: "h2", text: "What changed for reporting" }, { k: "md", md: r.effect_on_reporting });
  const tl = [{ date: r.occurred_on, precision: r.occurred_on_precision, kind: "incident", label: r.title, incident_slug: null, case_slug: null, claim_id: null },
    ...full.events.map((e) => ({ date: e.occurred_on, precision: e.occurred_on_precision, kind: e.kind, label: e.label, incident_slug: null, case_slug: e.case_slug, claim_id: e.claim_id }))];
  blocks.push({ k: "h2", text: "Timeline" }, { k: "timeline", rows: tl });
  if (full.actors.length) {
    blocks.push({ k: "h2", text: "Who acted" }, {
      k: "table", headers: ["Name", "Role in this incident", "Office at the time"],
      rows: full.actors.map((x) => [linkCell(`/actors/${x.slug}`, x.name), x.role.replace(/_/g, " "), x.role_at_time || x.office || x.actor_role]),
    });
  }
  if (full.outlets.length || full.journalists.length) {
    blocks.push({ k: "h2", text: "Outlets and journalists" }, {
      k: "table", headers: ["Name", "Kind", "Relation"],
      rows: [
        ...full.outlets.map((o) => [linkCell(`/outlets/${o.slug}`, o.name), "outlet", o.relation]),
        ...full.journalists.map((j) => [linkCell(`/journalists/${j.slug}`, j.name), `journalist${j.outlet_name ? `, ${j.outlet_name}` : ""}`, j.relation]),
      ],
    });
  }
  if (full.cases.length) {
    blocks.push({ k: "h2", text: "Court cases" }, {
      k: "table", headers: ["Case", "Court", "Docket", "Status", "Relation"],
      rows: full.cases.map((c) => [linkCell(`/cases/${c.slug}`, c.caption), c.court, c.docket || "", CASE_STATUS_LABELS[c.status] || c.status, c.relation.replace(/_/g, " ")]),
    });
  }
  if (full.related.length) {
    blocks.push({ k: "h2", text: "Related incidents" }, { k: "ul", items: full.related.map((x) => linkCell(`/incidents/${x.slug}`, `${x.title} (${proseDate(x.occurred_on, x.occurred_on_precision)}, ${x.relation.replace(/_/g, " ")})`)) });
  }
  blocks.push({ k: "h2", text: "Sources" }, { k: "sources", sources: full.sources });
  const nSources = sourcesCount(full);
  const meta = { published: r.published_at, reviewed: r.reviewed_on, ...updatedMeta(r), sources: nSources, status: r.status, statusAsOf: r.status_updated_on, unknowns: r.unknowns };
  const path = `/incidents/${slug}`;
  const cRow = ref.countries.get(r.country);
  const view = {
    title: r.title, date: r.occurred_on, dateText: incidentDate(r), country: r.country, countryName: countryName(ref, r.country),
    rsf: rsfData(cRow), tactics: tacticSlugs.map((t) => ({ slug: t, name: (ref.tactics.get(t) || {}).name || t })),
    stage: r.stage, ladderTactic: r.tactic_primary || tacticSlugs[0] || "", outcome: r.outcome,
    summary: summaryBlock, facts: factsBlock, justification: justificationBlock, rest: blocks.slice(2),
    meta: { published: meta.published, reviewed: meta.reviewed, ...(meta.updated ? { updated: meta.updated } : {}), sources: meta.sources, status: meta.status, statusAsOf: meta.statusAsOf },
    unknowns: r.unknowns, breadcrumbs: [{ name: "Incidents", path: "/incidents" }],
    updated: meta.updated || null,
    latestEvent: meta.updated ? latestPublishedEvent(full.events) : null,
  };
  return {
    path,
    title: r.title,
    metaDescription: truncate(mdToPlain(r.summary), 160),
    ogType: "article",
    meta,
    footnotes: fn,
    layout: "record",
    htmlBody: (f) => incidentHtml(view, f),
    breadcrumbs: [{ name: "Incidents", path: "/incidents" }],
    jsonld: incidentLd(full),
    blocks,
    updatedAt: r.updated_at,
    data: {
      ...r,
      country_name: countryName(ref, r.country),
      continent: r.continent,
      tactics: tacticSlugs,
      leader: leader ? { slug: leader.slug, name: leader.name, url: `${SITE_ORIGIN}/leaders/${leader.slug}` } : null,
      external_ids: safeJsonParse(r.external_ids, {}),
      url: `${SITE_ORIGIN}${path}`,
      page_meta: meta,
      actors: full.actors.map((x) => ({ slug: x.slug, name: x.name, kind: x.kind, role: x.role, role_at_time: x.role_at_time, url: `${SITE_ORIGIN}/actors/${x.slug}` })),
      outlets: full.outlets.map((o) => ({ slug: o.slug, name: o.name, relation: o.relation, url: `${SITE_ORIGIN}/outlets/${o.slug}` })),
      journalists: full.journalists.map((j) => ({ slug: j.slug, name: j.name, outlet: j.outlet_slug, relation: j.relation, url: `${SITE_ORIGIN}/journalists/${j.slug}` })),
      cases: full.cases.map((c) => ({ slug: c.slug, caption: c.caption, court: c.court, docket: c.docket, status: c.status, relation: c.relation, url: `${SITE_ORIGIN}/cases/${c.slug}` })),
      related: full.related.map((x) => ({ slug: x.slug, title: x.title, relation: x.relation, url: `${SITE_ORIGIN}/incidents/${x.slug}` })),
      events: full.events,
      claims: full.claims.map((c) => ({ ...c, url: `${SITE_ORIGIN}/claims/${c.id}` })),
      sources: full.sources.map(sourceObject),
      revisions_url: `${SITE_ORIGIN}${path}/revisions`,
      license: LICENSE,
      cite_as: citeAs(r.title, path),
    },
  };
}

export async function revisionsHandler({ env }, table, type, slug) {
  const rec = await first(env, `SELECT id, pub_state, ${type === "case" ? "caption" : "title"} AS title FROM ${table} WHERE slug = ?`, slug);
  if (!rec || rec.pub_state !== "published") return null;
  const revs = await all(env, "SELECT revision, reason, is_correction, created_at FROM revisions WHERE record_type = ? AND record_id = ? ORDER BY revision", type, rec.id);
  const base = type === "case" ? "/cases/" : "/incidents/";
  return {
    path: `${base}${slug}/revisions`,
    title: `Revision history: ${rec.title}`,
    noindex: true,
    breadcrumbs: [{ name: type === "case" ? "Cases" : "Incidents", path: base.slice(0, -1) }, { name: rec.title, path: `${base}${slug}` }],
    blocks: [
      { k: "p", text: "Every change to this entry's text is kept as a numbered revision. Changes to individual facts are recorded as superseding claims, linked from each claim." },
      { k: "table", headers: ["Revision", "Date", "Reason", "Correction"], rows: revs.map((v) => [String(v.revision), v.created_at.slice(0, 10), v.reason, v.is_correction ? "yes" : "no"]) },
    ],
    data: { record_type: type, slug, revisions: revs },
  };
}

// ---------- actors / outlets / journalists ----------

export async function actorsIndexHandler({ env }) {
  const rows = await listActors(env);
  return {
    path: "/actors",
    title: "Actors",
    metaDescription: "Officials, offices, agencies, courts and legislatures named in the record, with the incidents in which each is named.",
    blocks: [
      { k: "p", text: "Officials and bodies named in the record. Each entry gives the role or office and the jurisdiction, and lists the incidents in which the actor is named. Entries carry no description or party label." },
      { k: "table", headers: ["Name", "Role or office", "Jurisdiction", "Incidents"], rows: rows.map((r) => [linkCell(`/actors/${r.slug}`, r.name), r.office || r.role, placeLabel(r.jurisdiction, r.country), String(r.incident_count)]) },
    ],
    updatedAt: rows.map((r) => r.updated_at).sort().pop() || null,
    data: { count: rows.length, actors: rows.map((r) => ({ ...r, url: `${SITE_ORIGIN}/actors/${r.slug}` })), license: LICENSE },
  };
}

function incidentsTable(incidents, roleKey, roleHeader) {
  return {
    k: "table", headers: ["Date", "Incident", roleHeader, "Status"],
    rows: incidents.map((i) => [incidentDate(i), linkCell(`/incidents/${i.slug}`, i.title), String(i[roleKey] || "").replace(/_/g, " "), INCIDENT_STATUS_LABELS[i.status] || i.status]),
  };
}

function claimsBlocks(claims) {
  if (!claims.length) return [];
  return [{ k: "h2", text: "Claims" }, { k: "ul", items: claims.map((c) => linkCell(`/claims/${c.id}`, `${c.statement} (checked ${String(c.verified_at).slice(0, 10)})`)) }];
}

export async function actorHandler({ env }, slug) {
  const full = await getActorFull(env, slug);
  if (!full) return null;
  const led = await first(env, "SELECT COUNT(*) AS n FROM incidents WHERE leader_slug = ? AND pub_state = 'published'", slug);
  full.ledCount = led ? led.n : 0;
  const r = full.row;
  if (r.pub_state === "withdrawn") {
    const w = await withdrawnInfo(env, "actor", r.id);
    return goneDoc(env, `/actors/${slug}`, r.name, { publishedAt: r.published_at, withdrawnAt: w && w.changed_at, reason: w && w.reason });
  }
  if (r.pub_state !== "published") return null;
  const items = [["Kind", r.kind === "person" ? "person" : BODY_TYPE_LABELS[r.body_type] || "body"], ["Role", r.role]];
  if (r.office) items.push(["Office", r.office]);
  items.push(["Jurisdiction", placeLabel(r.jurisdiction, r.country)]);
  if (r.term_start || r.term_end) items.push(["Term", `${r.term_start || "?"} to ${r.term_end || "present"}`]);
  if (r.official_url) items.push(["Official site", { html: a(r.official_url, r.official_url), text: r.official_url }]);
  if (r.wikidata_qid) items.push(["Wikidata", { html: a(`https://www.wikidata.org/wiki/${r.wikidata_qid}`, r.wikidata_qid), text: `https://www.wikidata.org/wiki/${r.wikidata_qid}` }]);
  const path = `/actors/${slug}`;
  const meta = { published: r.published_at, reviewed: r.reviewed_on, ...updatedMeta(r), sources: new Set(full.claims.map((c) => c.source_id)).size, unknowns: r.unknowns };
  return {
    path, title: r.name, meta,
    metaDescription: `${r.name}: ${r.office || r.role}. Incidents in The War On News record in which ${r.name} is named.`,
    breadcrumbs: [{ name: "Actors", path: "/actors" }],
    jsonld: actorLd(r),
    blocks: [
      { k: "dl", items },
      { k: "h2", text: "Incidents" },
      full.incidents.length ? incidentsTable(full.incidents, "role", "Role") : { k: "p", text: "No published incident names this actor yet." },
      ...(full.cases.length ? [{ k: "h2", text: "Court cases" }, { k: "table", headers: ["Case", "Court", "Side"], rows: full.cases.map((c) => [linkCell(`/cases/${c.slug}`, c.caption), c.court, c.side]) }] : []),
      { k: "html", html: `<p>${a(`/timeline/actor/${slug}`, `Timeline for ${r.name}`)}${full.ledCount ? ` · ${a(`/leaders/${slug}`, `${full.ledCount} ${full.ledCount === 1 ? "incident" : "incidents"} while head of government`)}` : ""}</p>`, text: `Timeline: ${SITE_ORIGIN}/timeline/actor/${slug}${full.ledCount ? `. As head of government: ${SITE_ORIGIN}/leaders/${slug}` : ""}` },
      ...claimsBlocks(full.claims),
    ],
    updatedAt: r.updated_at,
    data: { ...r, url: `${SITE_ORIGIN}${path}`, page_meta: meta, incidents: full.incidents.map((i) => ({ ...i, url: `${SITE_ORIGIN}/incidents/${i.slug}` })), cases: full.cases, claims: full.claims, license: LICENSE, cite_as: citeAs(r.name, path) },
  };
}

export async function outletsIndexHandler({ env }) {
  const rows = await listOutlets(env);
  return {
    path: "/outlets",
    title: "Outlets",
    metaDescription: "News organizations named in the record, with the incidents that affected each.",
    blocks: [
      { k: "p", text: "News organizations named in the record, with the incidents in which each is named." },
      { k: "table", headers: ["Outlet", "Kind", "Country", "Incidents"], rows: rows.map((r) => [linkCell(`/outlets/${r.slug}`, r.name), r.kind.replace(/_/g, " "), COUNTRY_NAMES[r.country] || r.country, String(r.incident_count)]) },
      { k: "html", html: `<p>${a("/journalists", "Journalists named in the record")}</p>`, text: `Journalists: ${SITE_ORIGIN}/journalists` },
    ],
    updatedAt: rows.map((r) => r.updated_at).sort().pop() || null,
    data: { count: rows.length, outlets: rows.map((r) => ({ ...r, url: `${SITE_ORIGIN}/outlets/${r.slug}` })), license: LICENSE },
  };
}

export async function outletHandler({ env }, slug) {
  const full = await getOutletFull(env, slug);
  if (!full) return null;
  const r = full.row;
  if (r.pub_state === "withdrawn") {
    const w = await withdrawnInfo(env, "outlet", r.id);
    return goneDoc(env, `/outlets/${slug}`, r.name, { publishedAt: r.published_at, withdrawnAt: w && w.changed_at, reason: w && w.reason });
  }
  if (r.pub_state !== "published") return null;
  const items = [["Kind", r.kind.replace(/_/g, " ")], ["Country", COUNTRY_NAMES[r.country] || r.country]];
  if (r.homepage_url) items.push(["Website", { html: a(r.homepage_url, r.homepage_url), text: r.homepage_url }]);
  const path = `/outlets/${slug}`;
  const meta = { published: r.published_at, reviewed: r.reviewed_on, ...updatedMeta(r), sources: new Set(full.claims.map((c) => c.source_id)).size, unknowns: r.unknowns };
  return {
    path, title: slug.endsWith("-historical") ? `${r.name}: historical incidents` : r.name, meta,
    metaDescription: `${r.name}: incidents in The War On News record in which ${r.name} is named.`,
    breadcrumbs: [{ name: "Outlets", path: "/outlets" }],
    jsonld: outletLd(r),
    blocks: [
      { k: "dl", items },
      { k: "h2", text: "Incidents" },
      full.incidents.length ? incidentsTable(full.incidents, "relation", "Relation") : { k: "p", text: "No published incident names this outlet yet." },
      ...(full.journalists.length ? [{ k: "h2", text: "Journalists" }, { k: "ul", items: full.journalists.map((j) => linkCell(`/journalists/${j.slug}`, `${j.name}, ${j.role}`)) }] : []),
      ...claimsBlocks(full.claims),
    ],
    updatedAt: r.updated_at,
    data: { ...r, url: `${SITE_ORIGIN}${path}`, page_meta: meta, incidents: full.incidents, journalists: full.journalists, claims: full.claims, license: LICENSE, cite_as: citeAs(r.name, path) },
  };
}

export async function journalistsIndexHandler({ env }) {
  const rows = await listJournalists(env);
  return {
    path: "/journalists",
    title: "Journalists",
    metaDescription: "Journalists named in the record, with professional facts only.",
    blocks: [
      { k: "p", text: "Journalists named in the record. Entries hold professional facts only: name, outlet, role and the incidents in which each is named." },
      { k: "table", headers: ["Name", "Outlet", "Role"], rows: rows.map((r) => [linkCell(`/journalists/${r.slug}`, r.name), r.outlet_name || "", r.role]) },
    ],
    updatedAt: rows.map((r) => r.updated_at).sort().pop() || null,
    data: { count: rows.length, journalists: rows.map((r) => ({ ...r, url: `${SITE_ORIGIN}/journalists/${r.slug}` })), license: LICENSE },
  };
}

export async function journalistHandler({ env }, slug) {
  const full = await getJournalistFull(env, slug);
  if (!full) return null;
  const r = full.row;
  if (r.pub_state === "withdrawn") {
    const w = await withdrawnInfo(env, "journalist", r.id);
    return goneDoc(env, `/journalists/${slug}`, r.name, { publishedAt: r.published_at, withdrawnAt: w && w.changed_at, reason: w && w.reason });
  }
  if (r.pub_state !== "published") return null;
  const items = [["Role", r.role]];
  if (r.outlet_slug) items.push(["Outlet", linkCell(`/outlets/${r.outlet_slug}`, r.outlet_name)]);
  if (r.profile_url) items.push(["Profile", { html: a(r.profile_url, r.profile_url), text: r.profile_url }]);
  const path = `/journalists/${slug}`;
  const meta = { published: r.published_at, reviewed: r.reviewed_on, ...updatedMeta(r), sources: new Set(full.claims.map((c) => c.source_id)).size };
  return {
    path, title: r.name, meta,
    metaDescription: `${r.name}, ${r.role}: incidents in The War On News record in which ${r.name} is named.`,
    breadcrumbs: [{ name: "Journalists", path: "/journalists" }],
    jsonld: journalistLd(r),
    blocks: [
      { k: "dl", items },
      { k: "h2", text: "Incidents" },
      full.incidents.length ? incidentsTable(full.incidents, "relation", "Relation") : { k: "p", text: "No published incident names this journalist yet." },
      ...claimsBlocks(full.claims),
    ],
    updatedAt: r.updated_at,
    data: { ...r, url: `${SITE_ORIGIN}${path}`, page_meta: meta, incidents: full.incidents, claims: full.claims, license: LICENSE },
  };
}

// ---------- cases ----------

export async function casesIndexHandler({ env }) {
  const rows = await listCases(env);
  return {
    path: "/cases",
    title: "Court cases",
    metaDescription: "Court cases connected to recorded incidents: caption, court, docket, dates and status.",
    blocks: [
      { k: "p", text: "Court cases that arise from recorded incidents or that later cases cite. Each entry gives the caption, court, docket number, dates and status, and quotes the holding where a court has ruled." },
      { k: "table", headers: ["Case", "Court", "Docket", "Filed", "Decided", "Status"], rows: rows.map((r) => [linkCell(`/cases/${r.slug}`, r.caption), r.court, r.docket || "", r.filed_on || "", r.decided_on || "", CASE_STATUS_LABELS[r.status] || r.status]) },
    ],
    updatedAt: rows.map((r) => r.updated_at).sort().pop() || null,
    data: { count: rows.length, cases: rows.map((r) => ({ ...r, url: `${SITE_ORIGIN}/cases/${r.slug}` })), license: LICENSE },
  };
}

export async function caseHandler({ env }, slug) {
  const full = await getCaseFull(env, slug);
  if (!full) return null;
  const r = full.row;
  if (r.pub_state === "withdrawn") {
    const w = await withdrawnInfo(env, "case", r.id);
    return goneDoc(env, `/cases/${slug}`, r.caption, { publishedAt: r.published_at, withdrawnAt: w && w.changed_at, reason: w && w.reason });
  }
  if (r.pub_state !== "published") return null;
  const fn = new Footnotes(full.claims);
  const refIds = [...String(r.holding || "").matchAll(/\{c:(\d+)\}/g)].map((m) => parseInt(m[1], 10)).filter((id) => !fn.byId.has(id));
  if (refIds.length) fn.add(await attachSources(env, await all(env, `SELECT * FROM claims WHERE id IN (${refIds.map(() => "?").join(",")})`, ...refIds)));
  const items = [["Caption", r.caption], ["Court", r.court], ["Court level", COURT_LEVEL_LABELS[r.court_level] || r.court_level]];
  if (r.docket) items.push(["Docket", r.docket]);
  if (r.reporter_citation) items.push(["Citation", r.reporter_citation]);
  if (r.filed_on) items.push(["Filed", r.filed_on]);
  if (r.decided_on) items.push(["Decided", r.decided_on]);
  if (r.judges) items.push(["Judges", r.judges]);
  items.push(["Status", CASE_STATUS_LABELS[r.status] || r.status]);
  if (r.courtlistener_url) items.push(["CourtListener", { html: a(r.courtlistener_url, r.courtlistener_url), text: r.courtlistener_url }]);
  const blocks = [{ k: "dl", items }];
  if (r.holding) blocks.push({ k: "h2", text: "What the court held" }, { k: "md", md: r.holding });
  if (full.parties.length) blocks.push({ k: "h2", text: "Parties" }, { k: "table", headers: ["Party", "Side"], rows: full.parties.map((p) => [p.slug ? linkCell(`/${p.party_type}s/${p.slug}`, p.name) : p.name, p.side]) });
  if (full.events.length) blocks.push({ k: "h2", text: "Timeline" }, { k: "timeline", rows: full.events.map((e) => ({ date: e.occurred_on, precision: e.occurred_on_precision, kind: e.kind, label: e.label, claim_id: e.claim_id })) });
  blocks.push({ k: "h2", text: "Incidents" }, full.incidents.length ? { k: "ul", items: full.incidents.map((i) => linkCell(`/incidents/${i.slug}`, `${i.title} (${i.relation.replace(/_/g, " ")})`)) } : { k: "p", text: "No published incident is linked yet." });
  blocks.push({ k: "h2", text: "Documents and reporting" }, { k: "sources", sources: full.documents });
  const path = `/cases/${slug}`;
  const meta = { published: r.published_at, reviewed: r.reviewed_on, ...updatedMeta(r), sources: new Set([...full.documents.map((d) => d.id), ...full.claims.map((c) => c.source_id)]).size, unknowns: r.unknowns };
  return {
    // Crank audit 2026-12-16: two cases share the caption "Cable News
    // Network, Inc. v. Trump"; the filing year tells them apart in results.
    path, title: (() => { const y = String(r.filed_on || r.decided_on || "").slice(0, 4); return y && !r.caption.includes(y) ? `${r.caption} (${y})` : r.caption; })(), meta, footnotes: fn,
    subtitle: [r.court, r.docket ? `No. ${r.docket}` : null, r.filed_on ? `filed ${proseDate(r.filed_on)}` : r.decided_on ? `decided ${proseDate(r.decided_on)}` : null].filter(Boolean).join(", "),
    metaDescription: truncate(`${r.caption}, ${r.court}${r.docket ? `, No. ${r.docket}` : ""}. Status: ${CASE_STATUS_LABELS[r.status] || r.status}. ${mdToPlain(r.holding || "")}`, 160),
    breadcrumbs: [{ name: "Cases", path: "/cases" }],
    jsonld: caseLd(r),
    blocks,
    updatedAt: r.updated_at,
    data: {
      ...r, url: `${SITE_ORIGIN}${path}`, page_meta: meta, parties: full.parties,
      documents: full.documents.map((d) => ({ ...sourceObject(d), role: d.doc_role })), events: full.events,
      incidents: full.incidents.map((i) => ({ slug: i.slug, title: i.title, relation: i.relation, url: `${SITE_ORIGIN}/incidents/${i.slug}` })),
      claims: full.claims, revisions_url: `${SITE_ORIGIN}${path}/revisions`, license: LICENSE, cite_as: citeAs(r.caption, path),
    },
  };
}

// ---------- glossary / explainers ----------

export async function glossaryIndexHandler({ env }) {
  const rows = await listGlossary(env);
  return {
    path: "/glossary",
    title: "Glossary",
    metaDescription: "Terms used in the record of government actions that limit reporting: credentials, press pools, prior restraint and more.",
    jsonld: definedTermSetLd(rows),
    blocks: [
      { k: "p", text: "Terms used in the record, with a definition and sources for each." },
      { k: "html", html: `<dl class="glossary">${rows.map((t) => `<dt id="${escapeHtml(t.slug)}">${a(`/glossary/${t.slug}`, t.term)}</dt><dd>${escapeHtml(t.definition)}</dd>`).join("")}</dl>`, text: rows.map((t) => `- **${t.term}**: ${t.definition} (${SITE_ORIGIN}/glossary/${t.slug})`).join("\n") },
    ],
    updatedAt: rows.map((r) => r.updated_at).sort().pop() || null,
    data: { count: rows.length, terms: rows.map((t) => ({ ...t, url: `${SITE_ORIGIN}/glossary/${t.slug}` })), license: LICENSE },
  };
}

export async function glossaryTermHandler({ env }, slug) {
  const full = await getGlossaryTerm(env, slug);
  if (!full) return null;
  const r = full.row;
  if (r.pub_state === "withdrawn") return goneDoc(env, `/glossary/${slug}`, r.term, { publishedAt: r.published_at });
  if (r.pub_state !== "published") return null;
  const seeAlso = safeJsonParse(r.see_also, []) || [];
  const path = `/glossary/${slug}`;
  const meta = { published: r.published_at, reviewed: r.reviewed_on, ...updatedMeta(r), sources: full.sources.length };
  return {
    path, title: r.term, meta,
    metaDescription: truncate(r.definition, 160),
    breadcrumbs: [{ name: "Glossary", path: "/glossary" }],
    jsonld: definedTermLd(r),
    blocks: [
      { k: "md", md: r.definition },
      ...(r.body_md ? [{ k: "md", md: r.body_md }] : []),
      ...(seeAlso.length ? [{ k: "h2", text: "See also" }, { k: "ul", items: seeAlso.map((s) => linkCell(`/glossary/${s}`, s.replace(/-/g, " "))) }] : []),
      { k: "h2", text: "Sources" }, { k: "sources", sources: full.sources },
    ],
    updatedAt: r.updated_at,
    data: { ...r, see_also: seeAlso, url: `${SITE_ORIGIN}${path}`, page_meta: meta, sources: full.sources.map(sourceObject), license: LICENSE },
  };
}

export async function explainersIndexHandler({ env }) {
  const rows = await listExplainers(env);
  return {
    path: "/explainers",
    title: "Explainers",
    metaDescription: "Explainers on the rules, institutions and cases behind government actions that limit reporting.",
    blocks: [{ k: "cards", items: rows.map((r) => ({ date: r.published_at ? String(r.published_at).slice(0, 10) : "", title: r.title, href: `/explainers/${r.slug}`, body: r.dek })), empty: "No explainers are published yet." }],
    data: { count: rows.length, explainers: rows },
  };
}

export async function explainerHandler({ env }, slug) {
  const full = await getExplainer(env, slug);
  if (!full) return null;
  const r = full.row;
  if (r.pub_state === "withdrawn") return goneDoc(env, `/explainers/${slug}`, r.title, { publishedAt: r.published_at });
  if (r.pub_state !== "published") return null;
  const path = `/explainers/${slug}`;
  const meta = { published: r.published_at, reviewed: r.reviewed_on, ...updatedMeta(r), sources: full.sources.length, unknowns: r.unknowns };
  return {
    path, title: r.title, subtitle: r.dek, meta, ogType: "article",
    metaDescription: truncate(r.dek, 160),
    breadcrumbs: [{ name: "Explainers", path: "/explainers" }],
    jsonld: articleLd({ title: r.title, path, published: r.published_at, modified: r.updated_at, citations: full.sources }),
    blocks: [{ k: "md", md: r.body_md, skipH1: true }, { k: "h2", text: "Sources" }, { k: "sources", sources: full.sources }],
    updatedAt: r.updated_at,
    data: { ...r, url: `${SITE_ORIGIN}${path}`, page_meta: meta, sources: full.sources.map(sourceObject), license: LICENSE },
  };
}

// ---------- claims / sources ----------

export async function claimHandler({ env }, id) {
  const c = await getClaim(env, id);
  if (!c) return null;
  const subjPath = c.subject_type === "event" ? null : await recordPathFor(env, c.subject_type, c.subject_id);
  const src = await getSource(env, c.source_id);
  const items = [
    ["Statement", c.statement],
    ["Field", c.field],
    ["Value", c.value ?? ""],
    ["About", subjPath ? linkCell(subjPath, `${c.subject_type} ${subjPath.split("/").pop()}`) : `${c.subject_type} ${c.subject_id}`],
  ];
  if (c.attribution) items.push(["Attribution", c.attribution]);
  items.push(["Source", { html: extLink(src), text: `${src.title}. ${src.url}` }], ["Publisher", src.publisher]);
  items.push(["Method", c.method.replace(/_/g, " ")], ["Checked", String(c.verified_at).slice(0, 10)], ["Confidence", c.confidence], ["Status", c.status]);
  if (c.evidence_date) items.push(["Source date", c.evidence_date]);
  if (c.supersedes_id) items.push(["Supersedes", linkCell(`/claims/${c.supersedes_id}`, `Claim ${c.supersedes_id}`)]);
  if (c.superseded_by) items.push(["Superseded by", linkCell(`/claims/${c.superseded_by}`, `Claim ${c.superseded_by}`)]);
  if (c.supersede_reason) items.push(["Reason", c.supersede_reason]);
  const blocks = [{ k: "dl", items }];
  if (c.evidence_quote) blocks.push({ k: "h2", text: "Quotation from the source" }, { k: "html", html: `<blockquote class="claim-quote">${escapeHtml(c.evidence_quote)}</blockquote>`, text: `> ${c.evidence_quote}` });
  if (c.status === "superseded") blocks.unshift({ k: "notice", text: `This claim was superseded by claim ${c.superseded_by} (${c.supersede_reason || "update"}). It stays here so the history can be checked.` });
  return {
    path: `/claims/${id}`,
    title: `Claim ${id}`,
    subtitle: c.statement,
    metaDescription: truncate(c.statement, 160),
    meta: { published: c.created_at, reviewed: String(c.verified_at).slice(0, 10), sources: 1 },
    breadcrumbs: subjPath ? [{ name: subjPath.split("/")[1], path: `/${subjPath.split("/")[1]}` }, { name: subjPath.split("/").pop(), path: subjPath }] : [],
    blocks,
    updatedAt: c.created_at,
    data: { ...c, url: `${SITE_ORIGIN}/claims/${id}`, subject_url: subjPath ? `${SITE_ORIGIN}${subjPath}` : null, source: sourceObject(src), license: LICENSE },
  };
}

export async function sourceHandler({ env }, id) {
  const s = await getSource(env, id);
  if (!s) return null;
  const checks = await listSourceChecks(env, id);
  const claims = await all(env, "SELECT id, statement, status FROM claims WHERE source_id = ? ORDER BY id", id);
  const incidents = await all(env, "SELECT i.slug, i.title FROM incident_sources ins JOIN incidents i ON i.id = ins.incident_id WHERE ins.source_id = ? AND i.pub_state = 'published'", id);
  return {
    path: `/sources/${id}`,
    title: s.title,
    noindex: true,
    subtitle: `${s.publisher}${s.published_on ? `, ${s.published_on}` : ""}`,
    blocks: [
      { k: "dl", items: [["Address", { html: extLink(s, s.url), text: s.url }], ["Kind", s.source_kind.replace(/_/g, " ")], ["Last checked", s.last_checked ? String(s.last_checked).slice(0, 10) : "not yet"], ["Archived copy", s.wayback_url ? { html: a(s.wayback_url, s.wayback_url), text: s.wayback_url } : "none yet"]] },
      { k: "h2", text: "Cited by" },
      { k: "ul", items: [...incidents.map((i) => linkCell(`/incidents/${i.slug}`, i.title)), ...claims.map((c) => linkCell(`/claims/${c.id}`, `Claim ${c.id}: ${c.statement}`))] },
      { k: "p", text: "The link-check history of this source is in the JSON version of this page." },
    ],
    data: { ...sourceObject(s), source_kind: s.source_kind, last_checked: s.last_checked, archive_attempts: s.archive_attempts, checks, claims, incidents },
  };
}

// ---------- changes / corrections ----------

async function changeRows(env, rows) {
  const out = [];
  for (const c of rows) {
    const path = c.claim_id ? `/claims/${c.claim_id}` : await recordPathFor(env, c.record_type, c.record_id);
    out.push({ ...c, path });
  }
  return out;
}

export async function changesHandler({ env }) {
  const rows = await changeRows(env, await listChanges(env, { limit: 300 }));
  // Crank audit 2026-12-16: a withdrawn record answers 410, so the ledger
  // names its path as text instead of linking a dead page.
  const gone = new Set(rows.filter((c) => c.kind === "record_withdrawn" && c.path).map((c) => c.path));
  const pathCell = (c) => (!c.path ? "" : gone.has(c.path) ? `${c.path} (withdrawn)` : linkCell(c.path, c.path));
  return {
    path: "/changes",
    title: "Changes",
    metaDescription: "The public ledger: every new, superseded, disputed and retired claim, publication, revision and withdrawal.",
    blocks: [
      { k: "p", text: "Every change to the record, newest first. Claims are never edited: a change adds a claim that supersedes the old one, and both stay addressable." },
      { k: "feeds", items: [{ label: "Changes (Atom)", href: "/changes.xml" }] },
      { k: "table", headers: ["When", "Change", "Record", "Reason"], rows: rows.map((c) => [c.changed_at.slice(0, 10), `${c.kind.replace(/_/g, " ")}${c.is_correction ? " (correction)" : ""}`, pathCell(c), c.reason || ""]) },
    ],
    updatedAt: rows[0] ? rows[0].changed_at : null,
    data: { count: rows.length, changes: rows.map((c) => ({ ...c, url: c.path ? `${SITE_ORIGIN}${c.path}` : null })) },
  };
}

async function correctionLogBlocks(env) {
  const rows = await changeRows(env, await listChanges(env, { limit: 500, correctionsOnly: true }));
  const reverted = [];
  return {
    rows, reverted,
    blocks: [
      { k: "h2", text: "Correction log", id: "log" },
      rows.length || reverted.length
        ? { k: "table", headers: ["Date", "Change", "Page", "What changed"], rows: [
          ...rows.map((c) => [c.changed_at.slice(0, 10), c.kind.replace(/_/g, " "), c.path ? linkCell(c.path, c.path) : "", c.reason || ""]),
        ] }
        : { k: "p", text: "No corrections have been published." },
    ],
  };
}

function submitFormBlock(kind = "correction") {
  return {
    k: "html",
    html: `<form method="post" action="/submit">
<input type="hidden" name="kind" value="${kind}">
<label for="target">Page address or claim number (optional)</label>
<input type="text" id="target" name="target" maxlength="300">
<label for="body">What is wrong, and what the record shows instead</label>
<textarea id="body" name="body" rows="5" maxlength="2000" required></textarea>
<label for="source_url">Link to a source (optional)</label>
<input type="url" id="source_url" name="source_url" maxlength="500">
<label for="author_claim">Who you are (optional)</label>
<input type="text" id="author_claim" name="author_claim" maxlength="200">
<button type="submit">Send for review</button>
</form>`,
    text: `To request a correction, email ${CONTACT_CORRECTIONS}, POST a form to ${SITE_ORIGIN}/submit (fields: kind, target, body, source_url, author_claim), or call the suggest_correction tool at ${SITE_ORIGIN}/mcp.`,
  };
}

function policyTitle(md) {
  const m = String(md).match(/^#\s+(.+)$/m);
  return m ? m[1].trim() : "";
}

export async function policyHandler(ctx, slug, extraBlocks = []) {
  const md = POLICY_PAGES[slug];
  if (!md) return null;
  const title = policyTitle(md);
  const path = `/${slug}`;
  return {
    path, title,
    layout: "reading",
    eyebrow: slug === "about" || slug === "context" ? SITE_NAME : "Policies and standards",
    metaDescription: truncate(mdToPlain(md.replace(/^#.*$/m, "")), 160),
    blocks: [{ k: "md", md, skipH1: true }, ...extraBlocks],
    data: { slug, title, markdown: md, version: POLICY_VERSION, url: `${SITE_ORIGIN}${path}`, license: LICENSE },
  };
}

export async function correctionsHandler(ctx) {
  const { blocks, rows, reverted } = await correctionLogBlocks(ctx.env);
  const submitted = ctx.url.searchParams.get("submitted") === "1";
  const doc = await policyHandler(ctx, "corrections", [
    ...(submitted ? [{ k: "notice", text: "Thank you. The request is stored as pending and an editor will review it." }] : []),
    ...blocks,
    { k: "h2", text: "Request a correction" },
    submitFormBlock("correction"),
  ]);
  doc.data.log = rows.map((c) => ({ changed_at: c.changed_at, kind: c.kind, url: c.path ? `${SITE_ORIGIN}${c.path}` : null, reason: c.reason }));
  return doc;
}

export async function correctionsLogHandler({ env }) {
  const { blocks, rows, reverted } = await correctionLogBlocks(env);
  return {
    path: "/corrections/log",
    title: "Correction log",
    breadcrumbs: [{ name: "Corrections", path: "/corrections" }],
    blocks: [{ k: "html", html: `<p>Corrections, newest first, under the ${a("/corrections", "corrections policy")}.</p>`, text: `Corrections under the corrections policy (${SITE_ORIGIN}/corrections).` }, ...blocks.slice(1)],
    data: { log: rows },
  };
}

// ---------- data / feeds / mcp docs ----------

export async function dataHandler({ env }) {
  const last = await getLastExport(env);
  const counts = last ? safeJsonParse(last.row_counts, {}) : {};
  const repo = env.DATA_REPO || DATA_REPO_DEFAULT;
  const tables = Object.keys(counts).length ? Object.entries(counts) : [];
  return {
    path: "/data",
    title: "Data",
    metaDescription: "The whole record as a nightly Frictionless Data Package (CSV and JSON with table schemas) under CC BY 4.0.",
    jsonld: datasetLd(last),
    blocks: [
      { k: "p", text: `The whole record is exported every night as a Frictionless Data Package: one CSV and one JSON file per table, with a Table Schema for each (types, allowed values, keys). The licence is ${DATA_LICENSE}; credit "${ATTRIBUTION_TEXT}".` },
      { k: "download", title: "Latest export", meta: last ? `Version ${last.datapackage_version || ""}, generated ${last.ts}.` : "The first export has not run yet.", links: [{ label: "datapackage.json", href: "/data/datapackage.json" }, { label: "incidents.csv", href: "/data/data/incidents.csv" }, { label: "claims.csv", href: "/data/data/claims.csv" }, { label: "incidents.json", href: "/data/json/incidents.json" }, { label: "README", href: "/data/README.md" }] },
      { k: "h2", text: "Tables" },
      tables.length ? { k: "table", headers: ["Table", "Rows", "CSV", "JSON"], rows: tables.map(([t, n]) => [t, String(n), linkCell(`/data/data/${t}.csv`, `${t}.csv`), linkCell(`/data/json/${t}.json`, `${t}.json`)]) } : { k: "p", text: "Row counts appear after the first export." },
      { k: "h2", text: "Other ways in" },
      { k: "ul", items: [
        { html: `Every page as Markdown or JSON: add ${escapeHtml(".md")} or ${escapeHtml(".json")} to its address, or send an Accept header.`, text: "Every page as Markdown or JSON: add .md or .json to its address, or send an Accept header." },
        linkCell("/mcp", "MCP server at /mcp (Streamable HTTP)"),
        linkCell("/feeds", "RSS, Atom and JSON Feed"),
        linkCell(repo, `GitHub repository ${repo.replace("https://github.com/", "")}`),
        { html: `Dated snapshots: /data/YYYY-MM-DD/datapackage.json`, text: `Dated snapshots: ${SITE_ORIGIN}/data/YYYY-MM-DD/datapackage.json` },
      ] },
    ],
    updatedAt: last ? last.ts : null,
    data: { last_export: last ? { ...last, row_counts: counts } : null, datapackage: `${SITE_ORIGIN}/data/datapackage.json`, repository: repo, license: LICENSE, attribution: ATTRIBUTION_TEXT },
  };
}

export async function feedsHandler() {
  return {
    path: "/feeds",
    title: "Feeds",
    metaDescription: "RSS, Atom and JSON Feed for new and revised incidents and for recent coverage, plus the change ledger.",
    blocks: [
      { k: "p", text: "Subscribe to new and revised incident entries or to recent coverage. Each feed carries the latest 50 items." },
      { k: "table", headers: ["Feed", "Address"], rows: FEED_LIST.map((f) => [f.label, linkCell(f.href, `${SITE_ORIGIN}${f.href}`)]) },
    ],
    data: { feeds: FEED_LIST.map((f) => ({ ...f, url: `${SITE_ORIGIN}${f.href}` })) },
  };
}

export async function mcpDocHandler() {
  return {
    path: "/mcp",
    title: "MCP server",
    metaDescription: "A public Model Context Protocol server for searching and fetching incidents, countries, tactics, comparisons, timelines, actors, cases and recent coverage.",
    blocks: [
      { k: "p", text: `The War On News runs a public Model Context Protocol server at ${SITE_ORIGIN}/mcp (Streamable HTTP, JSON-RPC 2.0 over POST, no SSE). Read tools return the Markdown twin as content and the JSON twin as structuredContent. The one write tool, suggest_correction, needs a client token from the publisher and stores a pending request for review.` },
      { k: "dl", items: [["Endpoint", `${SITE_ORIGIN}/mcp`], ["Transport", "Streamable HTTP (POST)"], ["Protocol versions", SUPPORTED_PROTOCOL_VERSIONS.join(", ")], ["Server name", "com.thewaronnews/thewaronnews"], ["Manifest", linkCell("/.well-known/mcp/server.json", `${SITE_ORIGIN}/.well-known/mcp/server.json`)]] },
      { k: "h2", text: "Tools" },
      { k: "table", headers: ["Tool", "What it does", "Arguments"], rows: TOOLS.map((t) => [t.name, t.description, Object.keys(t.inputSchema.properties || {}).join(", ")]) },
      { k: "h2", text: "Example" },
      { k: "html", html: `<pre><code>curl -s ${SITE_ORIGIN}/mcp -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search_incidents","arguments":{"query":"White House"}}}'</code></pre>`, text: `curl -s ${SITE_ORIGIN}/mcp -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search_incidents","arguments":{"query":"White House"}}}'` },
    ],
    data: { endpoint: `${SITE_ORIGIN}/mcp`, transport: "streamable-http", protocol_versions: SUPPORTED_PROTOCOL_VERSIONS, tools: TOOLS },
  };
}

// ---------- submit ----------

const SUBMIT_DAILY_LIMIT = 20;

export async function submitHandler({ env, request }) {
  const ct = request.headers.get("Content-Type") || "";
  let f = {};
  if (ct.includes("application/json")) f = await request.json().catch(() => ({}));
  else {
    const form = await request.formData().catch(() => null);
    if (form) for (const [k, v] of form.entries()) f[k] = String(v);
  }
  const kind = f.kind === "tip" ? "tip" : "correction";
  const body = String(f.body || "").trim().slice(0, 2000);
  const plain = (msg, status) => new Response(msg, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
  if (!body) return plain("body is required.", 400);
  const ua = request.headers.get("User-Agent") || "";
  const dest = `${SITE_ORIGIN}/corrections?submitted=1`;
  if (ua.startsWith("twon-")) return Response.redirect(dest, 303);
  const ip = request.headers.get("CF-Connecting-IP") || "";
  const ipHash = await hashIp(env, ip, isoDate());
  const key = `submit_rl:${ipHash}:${isoDate()}`;
  let n = 0;
  try { n = parseInt((await env.KV.get(key)) || "0", 10) || 0; } catch { n = 0; }
  if (n >= SUBMIT_DAILY_LIMIT) return plain(`Limit is ${SUBMIT_DAILY_LIMIT} submissions per day per address.`, 429);
  try { await env.KV.put(key, String(n + 1), { expirationTtl: 172800 }); } catch { /* best effort */ }
  const target = String(f.target || "").trim().slice(0, 300);
  let targetType = null;
  let targetId = null;
  const m = target.match(/\/(incidents|actors|outlets|journalists|cases|claims|sources|news|explainers|glossary)\/([a-z0-9-]+)/);
  if (m) {
    const map = { incidents: ["incident", "incidents"], actors: ["actor", "actors"], outlets: ["outlet", "outlets"], journalists: ["journalist", "journalists"], cases: ["case", "cases"], claims: ["claim", null], sources: ["source", null], news: ["news_desk_note", "news_desk_notes"], explainers: ["explainer", "explainers"], glossary: ["glossary_term", "glossary_terms"] }[m[1]];
    targetType = map[0];
    if (!map[1]) targetId = parseInt(m[2], 10) || null;
    else {
      const r = await first(env, `SELECT id FROM ${map[1]} WHERE slug = ?`, m[2]);
      targetId = r ? r.id : null;
    }
  } else if (/^\d+$/.test(target)) {
    targetType = "claim";
    targetId = parseInt(target, 10);
  }
  await env.DB.prepare("INSERT INTO submissions (ts, channel, kind, target_type, target_id, body, source_url, author_claim, ua_raw, ip_hash, status) VALUES (?,?,?,?,?,?,?,?,?,?, 'pending')")
    .bind(isoNow(), "web", kind, targetType, targetId, body, String(f.source_url || "").slice(0, 500) || null, String(f.author_claim || "").slice(0, 200) || null, ua.slice(0, 500), ipHash).run();
  if (ct.includes("application/json")) return new Response(JSON.stringify({ status: "pending" }), { status: 202, headers: { "Content-Type": "application/json; charset=utf-8" } });
  return Response.redirect(dest, 303);
}

