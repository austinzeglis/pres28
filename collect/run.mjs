// The collector. GitHub Actions runs this hourly; everything goes to the Worker.
// TASKS=markets,feeds overrides the schedule, TASKS=all runs everything.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { buildMatcher, fold, recordMatches, slug } from "./names.mjs";
import { fetchResults2026 } from "./results2026.mjs";
import { parseMatchups, parseStatePolls, parseWikiPolls } from "./wikipolls.mjs";
import { INELIGIBLE, REGION_BONUS, buildPeople, genericNominee, pollEdges } from "./candidates.mjs";
import { pollsterRating } from "./pollsters.mjs";
import { BANK_RULES, parseCandidateSections, updateBank } from "./bank.mjs";
import { STRAY, buildMap, finishParams } from "./states_model.mjs";
import { blendMood, fundamentals } from "./mood.mjs";
import { buildMatchup, simulate } from "../public/sim.js";
import { POOL, attentionShares, cleanPolls, marketShares, nominationChance, pollShares, rankParty } from "./score.mjs";

const { INGEST_URL, INGEST_KEY } = process.env;
if (!INGEST_URL || !INGEST_KEY) throw new Error("INGEST_URL and INGEST_KEY are required");

const feeds = JSON.parse(readFileSync("data/feeds.json", "utf8")).feeds;

// Everyone the collector has a record for, as stored. Who is followed now is decided by the
// bank (collect/bank.mjs) from sources; each record's facts come from Wikidata.
const people = new Map();
const LEGACY_FIELDS = ["keys", "match", "guard", "list", "on_list", "discovered"];
const loadStored = async (path) => {
  const res = await fetch(`${INGEST_URL}/export/${path}`, { headers: { authorization: `Bearer ${INGEST_KEY}` } }).catch(() => null);
  return res?.ok ? res.json() : null;
};
for (const p of (await loadStored("people")) ?? []) {
  for (const f of LEGACY_FIELDS) delete p[f];
  people.set(p.id, p);
}
let bank = (await loadStored("snapshot/bank"))?.members ?? null;
let roster = [];
let matchPeople = () => [];
// Surnames of people who can't be followed but fill the news, so a lone surname isn't pinned
// on someone who shares it.
const SHARED_SURNAMES = Object.keys(INELIGIBLE).map((id) => id.split("-").at(-1));
function useBank(members) {
  bank = members;
  roster = [...people.values()].filter((p) => (members ? members[p.id]?.active : p.party)).map((p) => ({ ...p, party: members?.[p.id]?.party ?? p.party }));
  matchPeople = buildMatcher(roster, SHARED_SURNAMES);
}
useBank(bank);

const now = new Date();
const stamp = now.toISOString();
const today = stamp.slice(0, 10);
const hourKey = stamp.slice(0, 13);

const BACKFILL_ROWS = +(process.env.BACKFILL_ROWS ?? 35000); // two runs a day stay well under D1's 100,000 writes
const HISTORY_START = "2024-11-06"; // the day after the last presidential election
// Wikimedia allows 200 requests a minute only with a contactable User-Agent, and about 10 without.
const UA = { "user-agent": "pres28-collector/1.0 (https://github.com/austinzeglis/pres28)" };
const WIKI_PACE_MS = 400; // 150 a minute

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- plumbing ----------

async function get(url, { timeout = 15000, headers = UA, tries = 2 } = {}) {
  for (let attempt = 1; ; attempt++) {
    let wait = 1500 * attempt;
    let res;
    try {
      res = await fetch(url, { headers, signal: AbortSignal.timeout(timeout), redirect: "follow" });
    } catch (err) {
      if (attempt >= tries) throw err;
    }
    if (res?.ok) return res;
    if (res) {
      // A refusal won't change on retry, unlike being rate-limited or a server hiccup.
      if (attempt >= tries || (res.status !== 429 && res.status < 500)) throw new Error(`HTTP ${res.status}`);
      const after = +res.headers.get("retry-after");
      if (after > 0) wait = Math.min(after, 65) * 1000;
    }
    await sleep(wait);
  }
}
const getJson = async (url, opts) => (await get(url, opts)).json();
const getText = async (url, opts) => (await get(url, opts)).text();

async function pool(items, size, work) {
  const queue = items.entries();
  const worker = async () => {
    for (const [i, item] of queue) await work(item, i);
  };
  await Promise.all(Array.from({ length: size }, worker));
}

// DRY_RUN=<folder> writes everything there instead of sending it, and later tasks in the
// same run read the snapshots written that way. Nothing reaches the Worker.
const DRY = process.env.DRY_RUN;
const dryStore = new Map();

async function send(table, rows, size = 100) {
  if (DRY) {
    const { appendFileSync, mkdirSync } = await import("node:fs");
    mkdirSync(DRY, { recursive: true });
    appendFileSync(`${DRY}/${table}.jsonl`, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    if (table === "snapshots") for (const r of rows) dryStore.set(r.key, r.json);
    return;
  }
  const batches = [];
  for (let i = 0; i < rows.length; i += size) batches.push(rows.slice(i, i + size));
  await pool(batches, 4, async (batch) => {
    for (let attempt = 1; ; attempt++) {
      const res = await fetch(`${INGEST_URL}/ingest/${table}`, {
        method: "POST",
        headers: { authorization: `Bearer ${INGEST_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ rows: batch }),
        signal: AbortSignal.timeout(30000),
      }).catch((err) => ({ ok: false, status: err.message }));
      if (res.ok) return;
      if (attempt >= 4) throw new Error(`ingest ${table}: ${res.status}`);
      await sleep(2000 * attempt);
    }
  });
}

const report = [];
async function task(source, work) {
  const started = Date.now();
  let row;
  try {
    const { rows = 0, note = "" } = (await work()) ?? {};
    row = { ts: stamp, source, ok: 1, rows_sent: rows, note: `${note} ${Math.round((Date.now() - started) / 1000)}s`.trim() };
  } catch (err) {
    row = { ts: stamp, source, ok: 0, rows_sent: 0, note: String(err.message ?? err).slice(0, 300) };
  }
  report.push(row);
  console.log(`${row.ok ? "ok  " : "FAIL"} ${source}: ${row.rows_sent} rows; ${row.note}`);
  await send("runs", [row]).catch((err) => console.log(`could not record run: ${err.message}`));
}

// ---------- markets ----------

const POLY = [
  { source: "poly_nom_D", slug: "democratic-presidential-nominee-2028" },
  { source: "poly_nom_R", slug: "republican-presidential-nominee-2028" },
  { source: "poly_win", slug: "presidential-election-winner-2028" },
];
const KALSHI = [
  { source: "kalshi_nom_D", series: "KXPRESNOMD" },
  { source: "kalshi_nom_R", series: "KXPRESNOMR" },
  { source: "kalshi_win", series: "KXPRESPERSON" },
];
const markets = { poly: [], kalshi: [] };

// A new or dead market can show any price at all. One opened with $2.57 traded, a
// 1-cent bid and a 51-cent ask, and read as 26%. A price has to earn its way in.
const MIN_TRADED = 1000;
const MAX_SPREAD = 0.1;
const priceIsReal = (traded, bid, ask) =>
  traded >= MIN_TRADED && !(bid > 0 && ask > 0 && ask - bid > MAX_SPREAD);

async function loadPoly() {
  for (const m of POLY) {
    const [event] = await getJson(`https://gamma-api.polymarket.com/events?slug=${m.slug}`);
    if (!event) throw new Error(`no Polymarket event ${m.slug}`);
    for (const x of event.markets) {
      const name = x.groupItemTitle ?? "";
      const volume = +(x.volume ?? 0);
      // Unused slots are named "Person X", and dead markets can show stale prices.
      if (/^Person\b/.test(name) || !name || !x.outcomePrices || x.active === false || x.closed) continue;
      if (!priceIsReal(volume, +(x.bestBid ?? 0), +(x.bestAsk ?? 0))) continue;
      markets.poly.push({
        source: m.source,
        person: slug(name),
        name,
        value: +JSON.parse(x.outcomePrices)[0],
        volume,
        token: JSON.parse(x.clobTokenIds)[0],
      });
    }
  }
}

async function loadKalshi() {
  for (const m of KALSHI) {
    const data = await getJson(`https://api.elections.kalshi.com/trade-api/v2/events?series_ticker=${m.series}&with_nested_markets=true&limit=20`);
    const event = data.events?.find((e) => e.event_ticker.endsWith("-28"));
    if (!event) throw new Error(`no Kalshi event for ${m.series}`);
    for (const x of event.markets) {
      const name = x.yes_sub_title ?? "";
      const bid = +(x.yes_bid_dollars ?? 0);
      const ask = +(x.yes_ask_dollars ?? 0);
      const last = +(x.last_price_dollars ?? 0);
      const volume = +(x.volume_fp ?? 0);
      const value = bid > 0 && ask > 0 && ask < 1 ? (bid + ask) / 2 : last;
      if (!name || value <= 0 || !priceIsReal(volume, bid, ask)) continue;
      markets.kalshi.push({ source: m.source, series: m.series, ticker: x.ticker, person: slug(name), name, value, volume });
    }
  }
}

const marketRow = (m) => ({ person: m.person, source: m.source, ts: hourKey, value: m.value, volume: m.volume });

async function taskPolymarket() {
  await loadPoly();
  const rows = markets.poly.map(marketRow);
  await send("obs", rows);
  return { rows: rows.length };
}

async function taskKalshi() {
  await loadKalshi();
  const rows = markets.kalshi.map(marketRow);
  await send("obs", rows);
  return { rows: rows.length };
}

// ---------- headlines ----------

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const decode = (s) =>
  s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (all, e) => {
      if (e[0] !== "#") return ENTITIES[e.toLowerCase()] ?? all;
      const code = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : all;
    });
const clean = (s) => decode(decode(s ?? "")).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const tag = (block, name) => block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i"))?.[1];

function parseFeed(xml) {
  return (xml.match(/<(item|entry)[\s>][\s\S]*?<\/\1>/g) ?? []).map((b) => {
    const guid = tag(b, "guid");
    const link =
      clean(tag(b, "link")) ||
      b.match(/<link[^>]*rel="alternate"[^>]*href="([^"]+)"/i)?.[1] ||
      b.match(/<link[^>]*href="([^"]+)"/i)?.[1] ||
      (guid && /^https?:/.test(clean(guid)) ? clean(guid) : "");
    const date = clean(tag(b, "pubDate") ?? tag(b, "published") ?? tag(b, "updated") ?? tag(b, "dc:date"));
    const parsed = date ? new Date(date) : null;
    return {
      title: clean(tag(b, "title")),
      url: decode(link),
      published: parsed && !isNaN(parsed) ? parsed.toISOString() : null,
      text: clean(tag(b, "description") ?? tag(b, "summary") ?? tag(b, "media:description")).slice(0, 400),
      source: clean(tag(b, "source")),
    };
  });
}

const itemId = (url) => createHash("sha1").update(url).digest("hex").slice(0, 20);
const TOPIC = /\b2028\b/;
const TOPIC_WORDS = /presiden|primar|nomin|candidate|contender|hopeful|white house|campaign|caucus|ticket|\bbid\b|\brun\b|running/i;

function toItem(raw, kind, source, forced = []) {
  if (!raw.title || !raw.url) return null;
  const people = [...new Set([...forced, ...matchPeople(raw.title, raw.text)])];
  const all = fold(`${raw.title} ${raw.text}`);
  if (!people.length && !(TOPIC.test(all) && TOPIC_WORDS.test(all))) return null;
  return {
    id: itemId(raw.url),
    kind,
    source: raw.source || source,
    title: raw.title.slice(0, 400),
    url: raw.url.slice(0, 1000),
    published: raw.published,
    seen: stamp,
    people: JSON.stringify(people),
    text: raw.text,
  };
}

const recent = (raw, days) => !raw.published || now - new Date(raw.published) < days * 864e5;

async function taskFeeds() {
  const items = new Map();
  const failed = [];
  await pool(feeds, 30, async (feed) => {
    try {
      const xml = await getText(feed.url, { timeout: 8000, tries: 1 });
      for (const raw of parseFeed(xml)) {
        if (!recent(raw, 3)) continue;
        const it = toItem(raw, "feed", feed.name);
        if (it) items.set(it.id, it);
      }
    } catch {
      failed.push(feed.name);
    }
  });
  const rows = [...items.values()];
  await send("items", rows);
  if (failed.length > feeds.length / 2) throw new Error(`${failed.length}/${feeds.length} feeds failed`);
  return { rows: rows.length, note: `${feeds.length - failed.length}/${feeds.length} feeds ok` };
}

const GENERAL_QUERIES = ['"2028" presidential run', '"2028" Democratic primary', '"2028" Republican primary', '"exploratory committee" 2028'];

async function googleNews(query) {
  const u = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-US&gl=US&ceid=US:en`;
  return parseFeed(await getText(u, { timeout: 12000, tries: 2 }));
}

// Each run searches the people searched longest ago, the higher chance first among equals,
// so everyone comes round every couple of days however often the collector runs.
const GNEWS_PEOPLE_PER_RUN = 12;

// Stored headlines re-read with today's name rule, so a fix to the rule (or a person's new
// alias) reaches past stories too. Only items whose tags change are sent.
async function taskRetag() {
  // Tags for people not followed now stay as they were; the rule only knows who is followed.
  const followed = new Set(roster.map((p) => p.id));
  const changed = [];
  let after = "";
  let read = 0;
  for (;;) {
    const page = await exportJson(`items/${encodeURIComponent(after)}`);
    read += page.length;
    for (const it of page) {
      const kept = JSON.parse(it.people ?? "[]").filter((id) => !followed.has(id));
      const people = JSON.stringify([...kept, ...matchPeople(it.title, it.text ?? "")]);
      if (people !== (it.people ?? "[]")) changed.push({ id: it.id, old: it.people ?? "[]", people });
    }
    if (page.length < 2000) break;
    after = page.at(-1).id;
  }
  if (changed.length) await send("retag", changed);
  return { rows: changed.length, note: `${changed.length} of ${read} headlines re-tagged` };
}

async function taskGoogleNews() {
  const searched = (await exportJson("snapshot/gnews").catch(() => null)) ?? {};
  const board = await exportJson("snapshot/board").catch(() => null);
  const chance = new Map(["D", "R"].flatMap((p) => board?.[p]?.rows ?? []).map((r) => [r.id, r.chance ?? 0]));
  const slice = [...roster]
    .sort((a, b) => (searched[a.id] ?? "").localeCompare(searched[b.id] ?? "") || (chance.get(b.id) ?? 0) - (chance.get(a.id) ?? 0) || a.id.localeCompare(b.id))
    .slice(0, GNEWS_PEOPLE_PER_RUN);
  const items = new Map();
  let failures = 0;
  const queries = [
    ...GENERAL_QUERIES.map((q) => ({ q: `${q} when:2d`, forced: [] })),
    // A search brings articles in; who they are about comes from the headline, as for every
    // other source (Google matches article bodies, so a result may not be about the person).
    ...slice.map((p) => ({ q: `"${p.name}" 2028 when:2d`, forced: [p.id] })),
  ];
  for (const { q, forced } of queries) {
    try {
      for (const raw of await googleNews(q)) {
        const it = toItem(raw, "gnews", "Google News");
        if (it) items.set(it.id, it);
      }
      if (forced.length) searched[forced[0]] = stamp;
    } catch {
      failures++;
    }
    await sleep(800);
  }
  if (failures === queries.length) throw new Error(`all ${failures} Google News searches failed`);
  const rows = [...items.values()];
  await send("items", rows);
  await send("snapshots", [{ key: "gnews", json: JSON.stringify(searched), updated: stamp }], 1);
  return { rows: rows.length, note: `${queries.length - failures}/${queries.length} searches ok` };
}

// ---------- candidates' own posts ----------

async function taskBluesky() {
  const people = roster.filter((p) => p.bluesky);
  const rows = [];
  let failures = 0;
  await pool(people, 8, async (p) => {
    try {
      const u = `https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?actor=${encodeURIComponent(p.bluesky)}&limit=20&filter=posts_no_replies`;
      const { feed } = await getJson(u, { tries: 1 });
      for (const { post, reason } of feed ?? []) {
        if (reason) continue; // reposts
        const created = post.record?.createdAt;
        if (created && now - new Date(created) > 3 * 864e5) continue;
        const rkey = post.uri.split("/").pop();
        const url = `https://bsky.app/profile/${p.bluesky}/post/${rkey}`;
        const text = (post.record?.text ?? "").slice(0, 400);
        rows.push({ id: itemId(url), kind: "bluesky", source: p.bluesky, title: text.slice(0, 160) || "(post)", url, published: created ?? null, seen: stamp, people: JSON.stringify([p.id]), text });
      }
    } catch {
      failures++;
    }
  });
  await send("items", rows);
  return { rows: rows.length, note: `${people.length - failures}/${people.length} accounts ok` };
}

async function taskYouTube() {
  const people = roster.filter((p) => p.youtube);
  const rows = [];
  let failures = 0;
  await pool(people, 8, async (p) => {
    try {
      const xml = await getText(`https://www.youtube.com/feeds/videos.xml?channel_id=${p.youtube}`, { tries: 1 });
      for (const raw of parseFeed(xml)) {
        if (!recent(raw, 3) || !raw.title || !raw.url) continue;
        rows.push({ id: itemId(raw.url), kind: "youtube", source: p.name, title: raw.title.slice(0, 400), url: raw.url, published: raw.published, seen: stamp, people: JSON.stringify([p.id]), text: raw.text });
      }
    } catch {
      failures++;
    }
  });
  await send("items", rows);
  return { rows: rows.length, note: `${people.length - failures}/${people.length} channels ok` };
}

// ---------- daily ----------

async function taskPolls() {
  const all = await getJson("https://api.votehub.com/polls", { timeout: 40000 });
  const rows = all
    .filter((p) => p.poll_type === "presidential-primary" && /^2028 /.test(p.subject ?? ""))
    .map((p) => ({
      id: `votehub:${p.id}`, source: "votehub", subject: p.subject, pollster: p.pollster, start_date: p.start_date, end_date: p.end_date,
      population: p.population, sample_size: p.sample_size, url: p.url, partisan: p.partisan, internal: p.internal ? 1 : 0,
      created: p.created_at, answers: JSON.stringify(p.answers),
    }));
  if (!rows.length) throw new Error("no 2028 primary polls in the VoteHub response");
  await send("polls", rows);
  return { rows: rows.length };
}

// How many Wikipedia polls of one kind the last good read stamped. A read with under half
// that many (a half-blanked table) sends nothing, so no row is stamped and none ages out.
async function lastWikiCount(isState) {
  const rows = (await exportJson("polls")).filter((r) => r.source === "wikipedia" && Boolean(r.state) === isState);
  const newest = rows.reduce((m, r) => (r.created > m ? r.created : m), "");
  const count = { D: 0, R: 0 };
  for (const r of rows) if (r.created === newest) count[/republican/i.test(r.subject) ? "R" : "D"]++;
  return count;
}

async function taskWikiPolls() {
  const last = await lastWikiCount(false);
  const rows = [];
  let skipped = 0;
  for (const [page, party] of [["Democratic", "D"], ["Republican", "R"]]) {
    const u = `https://en.wikipedia.org/w/api.php?action=parse&format=json&prop=wikitext&redirects=1&page=Nationwide_opinion_polling_for_the_2028_${page}_Party_presidential_primaries`;
    const data = await getJson(u, { timeout: 30000, tries: 3 });
    const parsed = parseWikiPolls(data.parse.wikitext["*"], party);
    // A format change would show up here, before bad rows reach the score.
    if (parsed.polls.length < Math.max(50, last[party] / 2)) throw new Error(`only ${parsed.polls.length} ${page} polls parsed (last good ${last[party]}); none sent`);
    skipped += parsed.skipped;
    rows.push(...parsed.polls.map((p) => ({ ...p, created: today, answers: JSON.stringify(p.answers) })));
  }
  await send("polls", rows);
  return { rows: rows.length, note: `newest ${rows.map((r) => r.end_date).sort().at(-1)}, ${skipped} rows skipped` };
}

async function taskStatePolls() {
  const last = await lastWikiCount(true);
  const rows = [];
  let skipped = 0;
  for (const [page, party] of [["Democratic", "D"], ["Republican", "R"]]) {
    const u = `https://en.wikipedia.org/w/api.php?action=parse&format=json&prop=wikitext&redirects=1&page=Statewide_opinion_polling_for_the_2028_${page}_Party_presidential_primaries`;
    const data = await getJson(u, { timeout: 30000, tries: 3 });
    const parsed = parseStatePolls(data.parse.wikitext["*"], party);
    if (parsed.polls.length < Math.max(10, last[party] / 2)) throw new Error(`only ${parsed.polls.length} ${page} state polls parsed (last good ${last[party]}); none sent`);
    skipped += parsed.skipped;
    rows.push(...parsed.polls.map((p) => ({ ...p, created: today, answers: JSON.stringify(p.answers) })));
  }
  await send("polls", rows);
  return { rows: rows.length, note: `${new Set(rows.map((r) => r.state)).size} states, newest ${rows.map((r) => r.end_date).sort().at(-1)}, ${skipped} rows skipped` };
}

const compact = (iso) => iso.slice(0, 10).replaceAll("-", "");
const pageviewsUrl = (title, from, to) =>
  `https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/en.wikipedia/all-access/user/${encodeURIComponent(title.replaceAll(" ", "_"))}/daily/${compact(from)}00/${compact(to)}00`;

async function pageviewRows(person, from, to) {
  const { items } = await getJson(pageviewsUrl(person.wiki, from, to), { tries: 3 });
  return (items ?? []).map((x) => ({
    person: person.id, source: "wiki_views",
    ts: `${x.timestamp.slice(0, 4)}-${x.timestamp.slice(4, 6)}-${x.timestamp.slice(6, 8)}`,
    value: x.views, volume: null,
  }));
}

async function taskWikipedia() {
  const from = new Date(now - 7 * 864e5).toISOString();
  const people = roster.filter((p) => p.wiki);
  const rows = [];
  let failures = 0;
  let firstError = "";
  for (const p of people) {
    try {
      rows.push(...(await pageviewRows(p, from, stamp)));
    } catch (err) {
      failures++;
      firstError ||= err.message;
    }
    await sleep(WIKI_PACE_MS);
  }
  if (rows.length) await send("obs", rows);
  if (failures > people.length / 2) throw new Error(`${failures}/${people.length} people failed: ${firstError}`);
  return { rows: rows.length, note: `${people.length - failures}/${people.length} people ok` };
}

async function taskFec() {
  const rows = [];
  for (let page = 1; page <= 30; page++) {
    const u = `https://api.open.fec.gov/v1/candidates/?election_year=2028&office=P&per_page=100&page=${page}&api_key=${process.env.FEC_KEY ?? "DEMO_KEY"}`;
    const data = await getJson(u, { timeout: 25000, tries: 3 });
    for (const c of data.results ?? []) {
      // Legal names differ from common ones, and a shared name isn't proof, so this only
      // marks a possible match on the person's page. It never changes their status.
      rows.push({
        id: c.candidate_id, name: c.name, party: c.party, first_file: c.first_file_date,
        has_funds: c.has_raised_funds ? 1 : 0, person: roster.find((p) => recordMatches(p.name, c.name))?.id ?? null, seen: stamp,
      });
    }
    if (page >= (data.pagination?.pages ?? 0)) break;
  }
  if (!rows.length) throw new Error("no FEC filers returned");
  await send("filings", rows);
  const hits = rows.filter((r) => r.person);
  return { rows: rows.length, note: `${hits.length} possible roster matches: ${hits.map((r) => r.name).join("; ").slice(0, 200)}` };
}

// ---------- history ----------

// A thin market's early prices can be anything. Drop a day far above the days around it.
function withoutSpikes(rows) {
  return rows.filter((r, i) => {
    const near = rows.slice(Math.max(0, i - 3), i + 4).filter((_, j, a) => a[j] !== r).map((x) => x.value).sort((a, b) => a - b);
    if (near.length < 2) return r.value < 0.1;
    return !(r.value >= 0.1 && r.value > 3 * near[near.length >> 1]);
  });
}

async function polyHistory(m) {
  const { history } = await getJson(`https://clob.polymarket.com/prices-history?market=${m.token}&interval=max&fidelity=1440`);
  const byDay = new Map((history ?? []).map((h) => [new Date(h.t * 1000).toISOString().slice(0, 10), h.p]));
  return withoutSpikes([...byDay].map(([ts, value]) => ({ person: m.person, source: m.source, ts, value, volume: null })));
}

async function kalshiHistory(m) {
  const end = Math.floor(now / 1000);
  const start = end - 760 * 86400;
  const u = `https://api.elections.kalshi.com/trade-api/v2/series/${m.series}/markets/${m.ticker}/candlesticks?start_ts=${start}&end_ts=${end}&period_interval=1440`;
  const { candlesticks } = await getJson(u, { tries: 3 });
  const rows = [];
  for (const c of candlesticks ?? []) {
    const bid = +(c.yes_bid?.close_dollars ?? 0);
    const ask = +(c.yes_ask?.close_dollars ?? 0);
    const value = c.price?.close_dollars != null ? +c.price.close_dollars : bid > 0 && ask > 0 ? (bid + ask) / 2 : null;
    if (value == null) continue;
    rows.push({ person: m.person, source: m.source, ts: new Date((c.end_period_ts - 1) * 1000).toISOString().slice(0, 10), value, volume: +(c.volume_fp ?? 0) });
  }
  return withoutSpikes(rows);
}

async function taskBackfill() {
  if (!markets.poly.length) await loadPoly();
  if (!markets.kalshi.length) await loadKalshi();
  const res = await get(`${INGEST_URL}/backfill`, { headers: { authorization: `Bearer ${INGEST_KEY}` } });
  const done = new Set(await res.json());

  const nominee = (m) => m.source.includes("_nom_");
  const jobs = [
    ...markets.poly.filter(nominee).map((m) => ({ key: `poly:${m.source}:${m.person}`, load: () => polyHistory(m), table: "obs" })),
    ...markets.kalshi.filter(nominee).map((m) => ({ key: `kalshi:${m.source}:${m.person}`, load: () => kalshiHistory(m), table: "obs" })),
    ...roster.filter((p) => p.wiki).map((p) => ({
      key: `wiki:${p.id}`,
      table: "obs",
      load: async () => {
        await sleep(WIKI_PACE_MS);
        return pageviewRows(p, HISTORY_START, stamp);
      },
    })),
    // Google returns its best matches for each name, the nearest thing to old chatter.
    ...roster.map((p) => ({
      key: `gnews:${p.id}`,
      table: "items",
      load: async () => {
        await sleep(800);
        return (await googleNews(`"${p.name}" 2028`)).map((raw) => toItem(raw, "gnews", "Google News")).filter(Boolean);
      },
    })),
  ].filter((j) => !done.has(j.key) && (!process.env.BACKFILL_ONLY || j.key.startsWith(process.env.BACKFILL_ONLY)));

  let sent = 0;
  let finished = 0;
  let failed = 0;
  for (const job of jobs) {
    if (sent >= BACKFILL_ROWS) break;
    try {
      const rows = await job.load();
      if (rows.length) await send(job.table, rows);
      await send("backfill", [{ key: job.key, rows_sent: rows.length, done_at: stamp }]);
      sent += rows.length;
      finished++;
    } catch (err) {
      failed++;
      console.log(`backfill ${job.key}: ${err.message}`);
    }
  }
  return { rows: sent, note: `${finished} jobs done, ${failed} failed, ${jobs.length - finished - failed} left` };
}

// ---------- the bank ----------

// Names come from three places: nomination markets, national primary polls, and
// Wikipedia's 2028 primaries pages (declared, exploring, interested, speculated, declined;
// each entry needs two reliable sources). The rules are in collect/bank.mjs.
const STATE_IDS = new Map(JSON.parse(readFileSync("data/states.json", "utf8")).contests.filter((c) => !c.district).map((c) => [c.name, c.id]));
const STATE_NAME_RE = new RegExp(`\\b(${[...STATE_IDS.keys()].sort((a, b) => b.length - a.length).join("|")})\\b(?! City|,? D\\.?C)`);

async function taskBank() {
  if (!markets.poly.length) await loadPoly();
  if (!markets.kalshi.length) await loadKalshi();
  const R = BANK_RULES;
  const byTitle = new Map([...people.values()].filter((p) => p.wiki).map((p) => [p.wiki, p.id]));
  const names = new Map();
  const signals = {};
  const sig = (id, party, name) => {
    if (name && !names.has(id)) names.set(id, name);
    return (signals[id] ??= { party });
  };

  for (const m of [...markets.poly, ...markets.kalshi]) {
    const party = m.source.match(/_nom_([DR])$/)?.[1];
    if (!party || !m.person.includes("-")) continue;
    const s = sig(m.person, party, m.name);
    s.price = Math.max(s.price ?? 0, m.value);
  }

  const pollRows = currentPolls(await exportJson("polls"));
  for (const r of pollRows) for (const a of JSON.parse(r.answers)) if (!names.has(slug(a.choice))) names.set(slug(a.choice), a.choice);
  const pollsters = new Map();
  for (const p of cleanPolls(pollRows.filter((r) => !r.state))) {
    const age = (now - new Date(p.end)) / 864e5;
    if (age > R.stayPollDays) continue;
    for (const id of Object.keys(p.raw)) {
      const s = sig(id, p.party);
      s.stayPolls = (s.stayPolls ?? 0) + 1;
      if (age > R.joinPollDays) continue;
      s.joinPolls = (s.joinPolls ?? 0) + 1;
      (pollsters.get(id) ?? pollsters.set(id, new Set()).get(id)).add(p.pollster);
    }
  }
  for (const [id, set] of pollsters) signals[id].joinPollsters = set.size;

  // Wikipedia's lists are open to anyone's edits, so they are read with two guards. A read
  // with under half the names of the last good one (a blanked page, a new layout) is set
  // aside and the last good read stands in. And a name's status, joining or leaving counts
  // only once two reads in a row agree, so one edit, reverted, changes nothing here.
  const lists = (await exportJson("snapshot/wikilists").catch(() => null)) ?? null;
  const reads = {};
  const setAside = [];
  for (const [page, party] of [["Democratic", "D"], ["Republican", "R"]]) {
    let rows = null;
    try {
      const data = await getJson(`https://en.wikipedia.org/w/api.php?action=parse&format=json&prop=wikitext&redirects=1&page=2028_${page}_Party_presidential_primaries`, { timeout: 30000, tries: 3 });
      rows = parseCandidateSections(data.parse.wikitext["*"]);
    } catch (err) {
      console.log(`${page} list: ${err.message}`);
    }
    const last = lists?.reads?.[party] ?? null;
    if (!rows || rows.length < Math.max(10, (last?.length ?? 0) / 2)) {
      setAside.push(`${page} ${rows?.length ?? "unread"}`);
      rows = last ?? [];
    }
    reads[party] = rows;
  }
  const entryOf = new Map();
  const statusIn = (rowsByParty) => {
    const out = new Map();
    for (const party of ["D", "R"]) for (const r of rowsByParty?.[party] ?? []) {
      const id = byTitle.get(r.title) ?? slug(r.name);
      out.set(id, r.status);
      if (rowsByParty === reads) entryOf.set(id, { ...r, party });
      else if (!entryOf.has(id)) entryOf.set(id, { ...r, party });
    }
    return out;
  };
  const nowRead = statusIn(reads);
  const lastRead = lists ? statusIn(lists.reads) : nowRead;
  const confirmed = {};
  for (const id of new Set([...nowRead.keys(), ...lastRead.keys(), ...Object.keys(lists?.confirmed ?? {})])) {
    const value = nowRead.get(id) === lastRead.get(id) ? nowRead.get(id) ?? null : lists?.confirmed?.[id] ?? null;
    if (value) confirmed[id] = value;
  }
  const listed = new Map();
  for (const [id, status] of Object.entries(confirmed)) {
    const r = entryOf.get(id);
    if (!r) continue;
    listed.set(id, r);
    const s = sig(id, r.party, r.name);
    s.party = r.party;
    s.wiki = status;
    s.wikiDate = r.status === status ? r.date : null;
  }
  await send("snapshots", [{ key: "wikilists", json: JSON.stringify({ updated: stamp, reads, confirmed }), updated: stamp }], 1);

  const next = updateBank(bank ?? {}, signals, today, new Set(Object.keys(INELIGIBLE)));
  for (const [id, e] of Object.entries(next)) e.name = people.get(id)?.name ?? names.get(id) ?? bank?.[id]?.name ?? id;

  // Wikidata facts for anyone followed who is new, whose record lacks a field, or whose facts
  // are a month old (offices change).
  const active = Object.keys(next).filter((id) => next[id].active);
  const stale = (p) => !p.looked || addDays(p.looked, LOOKUP_EVERY_DAYS) <= today;
  const needs = active.filter((id) => !people.has(id) || people.get(id).short === undefined || stale(people.get(id)));
  const lookupName = (id) => listed.get(id)?.title ?? people.get(id)?.wiki ?? next[id].name;
  const details = needs.length ? await lookupPeople(needs.map(lookupName)) : null;
  const changed = [];
  for (const id of active) {
    const was = people.get(id);
    const p = { ...was, id, name: was?.name ?? next[id].name, party: next[id].party };
    if (needs.includes(id)) Object.assign(p, Object.fromEntries(Object.entries(details(lookupName(id))).filter(([k, v]) => v != null || p[k] === undefined)), { looked: today });
    const home = homeOf(p, listed.get(id)?.homes);
    if (!was || needs.includes(id) || home !== p.home) {
      p.home = home;
      changed.push(p);
    }
    people.set(id, p);
  }
  if (changed.length) await send("people", changed.map((p) => ({ id: p.id, name: p.name, party: p.party, data: JSON.stringify(p) })));
  await send("snapshots", [{ key: "bank", json: JSON.stringify({ updated: stamp, rules: R, members: next }), updated: stamp }], 1);
  const before = new Set(Object.keys(bank ?? {}).filter((id) => bank[id].active));
  const joined = active.filter((id) => !before.has(id));
  const left = [...before].filter((id) => !next[id]?.active);
  useBank(next);
  const count = (party) => active.filter((id) => next[id].party === party).length;
  return { rows: changed.length, note: `${setAside.length ? `Wikipedia read set aside (${setAside.join(", ")}), last good used; ` : ""}D ${count("D")}, R ${count("R")}; joined ${joined.length}${joined.length < 12 ? ` (${joined.join(", ")})` : ""}; left ${left.length}${left.length && left.length < 12 ? ` (${left.join(", ")})` : ""}` };
}

// Finds a person's page, following redirects ("Greg Bovino" lives at "Gregory Bovino").
async function lookupPeople(names) {
  const titleOf = new Map();
  const photos = new Map();
  for (let i = 0; i < names.length; i += 50) {
    const q = new URLSearchParams({ action: "query", prop: "pageimages", piprop: "thumbnail", pithumbsize: "240", pilimit: "50", redirects: "1", titles: names.slice(i, i + 50).join("|"), format: "json" });
    const data = await getJson(`https://en.wikipedia.org/w/api.php?${q}`);
    const hop = new Map([...(data.query?.normalized ?? []), ...(data.query?.redirects ?? [])].map((x) => [x.from, x.to]));
    for (const name of names.slice(i, i + 50)) {
      let t = name;
      for (let n = 0; n < 3 && hop.has(t); n++) t = hop.get(t);
      titleOf.set(name, t);
    }
    for (const page of Object.values(data.query?.pages ?? {})) {
      if (page.missing !== undefined) for (const [name, t] of titleOf) if (t === page.title) titleOf.delete(name);
      if (page.thumbnail) photos.set(page.title, page.thumbnail.source);
    }
  }
  const found = new Map();
  const titles = [...new Set(titleOf.values())];
  for (let i = 0; i < titles.length; i += 50) {
    const q = new URLSearchParams({ action: "wbgetentities", sites: "enwiki", titles: titles.slice(i, i + 50).join("|"), props: "claims|descriptions|sitelinks|aliases", sitefilter: "enwiki", languages: "en", format: "json" });
    const data = await getJson(`https://www.wikidata.org/w/api.php?${q}`);
    for (const e of Object.values(data.entities ?? {})) {
      const title = e.sitelinks?.enwiki?.title;
      if (title && !/disambiguation/i.test(e.descriptions?.en?.value ?? "")) found.set(title, e);
    }
  }
  const claim = (e, prop) => {
    const v = e?.claims?.[prop]?.find((c) => c.rank !== "deprecated")?.mainsnak?.datavalue?.value;
    return typeof v === "string" ? v : v?.time ?? null;
  };
  const day = (t) => t?.slice(1, 11) ?? null;
  const itemOf = (snak) => snak?.datavalue?.value?.id ?? null;
  // Offices held (P39), with the seat's district where there is one (P768), newest first.
  const officesOf = (e) => (e?.claims?.P39 ?? [])
    .filter((c) => c.rank !== "deprecated" && itemOf(c.mainsnak))
    .map((c) => ({ q: itemOf(c.mainsnak), where: itemOf(c.qualifiers?.P768?.[0]), start: day(c.qualifiers?.P580?.[0]?.datavalue?.value?.time), end: day(c.qualifiers?.P582?.[0]?.datavalue?.value?.time) }))
    .sort((a, b) => (b.start ?? "").localeCompare(a.start ?? ""));
  const labels = new Map();
  const places = new Map(); // a place's name and description ("city in Maine, United States")
  const placeOf = (e, prop) => itemOf(e?.claims?.[prop]?.find((c) => c.rank !== "deprecated")?.mainsnak);
  const wanted = [...new Set([...found.values()].flatMap((e) => [...officesOf(e).flatMap((o) => [o.q, o.where]), ...(e.claims?.P102 ?? []).map((c) => itemOf(c.mainsnak)), placeOf(e, "P551"), placeOf(e, "P19")]).filter(Boolean))];
  // A place whose name and description name no state ("New York City; most populous city in
  // the United States") takes on what its "located in" (P131) item says, up to 3 steps up.
  const parentOf = new Map();
  const fetchPlaces = async (ids) => {
    for (let i = 0; i < ids.length; i += 50) {
      const q = new URLSearchParams({ action: "wbgetentities", ids: ids.slice(i, i + 50).join("|"), props: "labels|descriptions|claims", languages: "en", format: "json" });
      const data = await getJson(`https://www.wikidata.org/w/api.php?${q}`);
      for (const e of Object.values(data.entities ?? {})) {
        if (e.labels?.en) labels.set(e.id, e.labels.en.value);
        places.set(e.id, `${e.labels?.en?.value ?? ""}; ${e.descriptions?.en?.value ?? ""}`);
        const up = placeOf(e, "P131");
        if (up) parentOf.set(e.id, up);
      }
    }
  };
  await fetchPlaces(wanted);
  const homePlaces = [...new Set([...found.values()].flatMap((e) => [placeOf(e, "P551"), placeOf(e, "P19")]).filter(Boolean))];
  for (let step = 0; step < 3; step++) {
    const open = homePlaces.filter((id) => !stateIn(places.get(id)));
    const ups = [...new Set(open.map((id) => parentOf.get(id)).filter((up) => up && !places.has(up)))];
    if (ups.length) await fetchPlaces(ups);
    for (const id of open) {
      const up = parentOf.get(id);
      if (!up) continue;
      places.set(id, `${places.get(id)}; ${places.get(up) ?? ""}`);
      if (parentOf.has(up)) parentOf.set(id, parentOf.get(up));
      else parentOf.delete(id);
    }
  }
  // Initials as a name ("AOC"): one letter per part of the name, Jr. dropped, three or more
  // letters, and only when Wikipedia redirects those letters to the person's article. Both
  // must hold, so an edited redirect alone can't pin a short form on anyone.
  const initialsOf = (name) => fold(name).replace(/,?\s+(Jr\.?|Sr\.?|II|III)$/, "").split(/[\s-]+/).map((w) => w.replace(/[^A-Za-z]/g, "")[0] ?? "").join("").toUpperCase();
  const shortOf = new Map();
  const asked = [...titleOf.entries()].filter(([name, title]) => found.has(title) && initialsOf(name).length >= 3);
  for (let i = 0; i < asked.length; i += 50) {
    const chunk = asked.slice(i, i + 50);
    try {
      const q = new URLSearchParams({ action: "query", redirects: "1", format: "json", titles: [...new Set(chunk.map(([name]) => initialsOf(name)))].join("|") });
      const data = await getJson(`https://en.wikipedia.org/w/api.php?${q}`);
      const to = new Map((data.query?.redirects ?? []).map((r) => [r.from, r.to]));
      for (const [name, title] of chunk) if (to.get(initialsOf(name)) === title) shortOf.set(name, [initialsOf(name)]);
    } catch (err) {
      console.log(`initials lookup: ${err.message}`);
    }
  }
  return (name) => {
    const title = titleOf.get(name);
    const e = found.get(title);
    const party = (e?.claims?.P102 ?? []).filter((c) => !c.qualifiers?.P582).map((c) => labels.get(itemOf(c.mainsnak)) ?? "").join(" ");
    return {
      wikidata: e?.id ?? null, wiki: e ? title : null, desc: e?.descriptions?.en?.value ?? null, photo: e ? photos.get(title) ?? null : null,
      dob: claim(e, "P569")?.slice(1, 11) ?? null, bluesky: claim(e, "P12361"), youtube: claim(e, "P2397"), x: claim(e, "P2002"), site: claim(e, "P856"),
      // Wikidata lists "politician" (Q82955) among their occupations.
      politician: e ? (e.claims?.P106 ?? []).some((c) => c.mainsnak?.datavalue?.value?.id === "Q82955") : null,
      aliases: e ? (e.aliases?.en ?? []).map((a) => a.value) : [],
      short: shortOf.get(name) ?? [],
      offices: e ? officesOf(e).map((o) => ({ office: labels.get(o.q) ?? null, where: labels.get(o.where) ?? null, start: o.start, end: o.end })).filter((o) => o.office) : [],
      wikidataParty: /democrat/i.test(party) ? "D" : /republican/i.test(party) ? "R" : null,
      residence: places.get(placeOf(e, "P551")) ?? null,
      birthplace: places.get(placeOf(e, "P19")) ?? null,
    };
  };
}

// A state named in a label, not a city that shares its name.
const stateIn = (text) => (/Washington, D\.?C\.?|District of Columbia/.test(text ?? "") ? "DC" : STATE_IDS.get(text?.match(STATE_NAME_RE)?.[1]) ?? null);

// Job and home state from Wikidata's offices, by one rule for everyone. Their newest office is
// the one with the latest start date (offices with no dates are often stale, so they only
// count when nothing is dated). Job: that office, "-elect" before it starts, "Former" once it
// has ended; with no office, Wikidata's one-line description. Home, the first of: that
// office's state; the state Wikipedia's candidate list gives; the state of the latest office
// that had one; the state they live in; the state they were born in.
const newestOffice = (p) => (p.offices ?? []).find((o) => o.start) ?? p.offices?.[0] ?? null;
function officeText(o) {
  const st = !stateIn(o.office) && o.where ? [...STATE_IDS].find(([, id]) => id === stateIn(o.where))?.[0] : null;
  return st ? `${o.office}, ${st}` : o.office;
}
function jobOf(p) {
  const o = newestOffice(p);
  if (!o) return p.desc ?? null;
  if (o.start && o.start > today) return `${officeText(o)}-elect`;
  return !o.end || o.end > today ? officeText(o) : `Former ${officeText(o)}`;
}
const officeState = (o) => (o ? stateIn(o.office) ?? stateIn(o.where) : null);
function homeOf(p, listedPlaces) {
  const dated = (p.offices ?? []).filter((o) => o.start);
  return officeState(newestOffice(p))
    ?? (listedPlaces ?? []).map((h) => STATE_IDS.get(h)).find(Boolean)
    ?? dated.map(officeState).find(Boolean)
    ?? stateIn(p.residence)
    ?? stateIn(p.birthplace)
    ?? null;
}

// ---------- scoring ----------

const LOOKUP_EVERY_DAYS = 30;
const HISTORY_FIRST_DAY = "2025-07-20"; // both markets are open from here
const RECOMPUTE_POLLS_EVERY = 7; // days, or when a new poll arrives

const pct = (x) => (x == null ? null : Math.round(x * 1e4) / 100);
const addDays = (day, n) => new Date(new Date(`${day}T00:00:00Z`).getTime() + n * 864e5).toISOString().slice(0, 10);

async function exportJson(path) {
  if (DRY && path.startsWith("snapshot/") && dryStore.has(path.slice(9))) return JSON.parse(dryStore.get(path.slice(9)));
  const res = await get(`${INGEST_URL}/export/${path}`, { timeout: 30000, tries: 3, headers: { authorization: `Bearer ${INGEST_KEY}` } });
  return res.json();
}

// Every successful read of Wikipedia's poll tables re-stamps the rows it finds. A row not
// re-stamped within 3 days of the newest one is no longer on the page (an edit that added a
// poll was reverted, say), so it stops counting. Other sources' rows always count.
const STALE_WIKI_DAYS = 3;
function currentPolls(rows) {
  const newest = {};
  const group = (r) => (r.state ? "state" : "national");
  for (const r of rows) if (r.source === "wikipedia" && r.created > (newest[group(r)] ?? "")) newest[group(r)] = r.created;
  return rows.filter((r) => r.source !== "wikipedia" || r.created >= addDays(newest[group(r)], -STALE_WIKI_DAYS));
}

// Status comes from Wikipedia's candidate lists through the bank; anyone not listed there
// is "mentioned" (followed because markets or polls carry them).
const statusOf = (id) => {
  const e = bank?.[id];
  return { status: e?.status ?? "mentioned", since: e?.statusSince ?? null, dated: Boolean(e?.statusDated), listed: Boolean(e?.why?.wiki) };
};

function cleanStates(rows) {
  const out = [];
  const states = new Set(rows.map((r) => r.state).filter(Boolean));
  for (const state of states) out.push(...cleanPolls(rows.filter((r) => r.state === state)));
  return out;
}

const STATE_NAMES = JSON.parse(readFileSync("data/calendar.json", "utf8"));

function statesSnapshot(statePolls) {
  const nameOf = new Map(roster.map((p) => [p.id, p.name]));
  const pretty = (id) => nameOf.get(id) ?? id.split("-").map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");
  const out = { updated: stamp, early: STATE_NAMES.early, names: STATE_NAMES.names };
  for (const party of ["D", "R"]) {
    out[party] = {};
    for (const state of new Set(statePolls.filter((x) => x.party === party).map((x) => x.state))) {
      const list = statePolls.filter((x) => x.party === party && x.state === state);
      const fit = pollShares(list, party, today);
      const shares = Object.keys(fit).length ? fit : list.at(-1).shares;
      out[party][state] = {
        count: list.length,
        latest: list.at(-1).end,
        top: Object.entries(shares).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([id, v]) => ({ id, name: pretty(id), onRoster: nameOf.has(id), share: pct(v) })),
        polls: [...list].reverse().slice(0, 12).map((x) => ({
          end: x.end, pollster: x.pollster, url: x.url, n: x.n,
          top: Object.entries(x.raw).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([id, v]) => ({ name: pretty(id), pct: v })),
        })),
      };
    }
  }
  return out;
}

async function taskRescore() {
  if (!markets.poly.length) await loadPoly();
  if (!markets.kalshi.length) await loadKalshi();
  const pollRows = currentPolls(await exportJson("polls"));
  // State polls are kept out of the national score: each state is its own small race.
  const polls = cleanPolls(pollRows.filter((r) => !r.state));
  const statePolls = cleanStates(pollRows);
  const filings = await exportJson("filings");

  // Everyone with a price counts toward market shares, followed or not.
  const ids = new Set(roster.map((p) => p.id));
  for (const m of [...markets.poly, ...markets.kalshi]) if (m.source.includes("_nom_")) ids.add(m.person);
  const raw = new Map();
  await pool([...ids], 6, async (id) => raw.set(id, await exportJson(`person/${encodeURIComponent(id)}`)));

  const lookup = new Map(); // person -> source -> day -> value
  const newsBy = new Map();
  for (const [id, data] of raw) {
    const bySource = new Map();
    for (const o of data.obs) {
      if (!bySource.has(o.source)) bySource.set(o.source, new Map());
      bySource.get(o.source).set(o.d, o.v);
    }
    lookup.set(id, bySource);
    newsBy.set(id, new Map(data.news.map((n) => [n.d, n.n])));
  }

  const carried = (series, day) => {
    for (let back = 0; back <= 5; back++) {
      const v = series?.get(addDays(day, -back));
      if (v != null) return v;
    }
    return null;
  };
  const sum7 = (series, day) => {
    let total = 0;
    for (let back = 0; back < 7; back++) total += series?.get(addDays(day, -back)) ?? 0;
    return total;
  };

  // Each day's chance, recomputed from that day's inputs, for whoever is followed now.
  const inputs = { day: today };
  const series = new Map();
  for (const party of ["D", "R"]) {
    const members = roster.filter((p) => p.party === party).map((p) => p.id);
    const sources = [`poly_nom_${party}`, `kalshi_nom_${party}`];
    let polled = {};
    let pollsAt = null;
    let pollCount = -1;
    let latest = null;
    for (let day = HISTORY_FIRST_DAY; day <= today; day = addDays(day, 1)) {
      const rows = [];
      for (const [id, bySource] of lookup) {
        for (const source of sources) {
          const value = carried(bySource.get(source), day);
          if (value != null) rows.push({ person: id, source, value });
        }
      }
      const mkt = marketShares(rows);

      const count = polls.filter((p) => p.party === party && p.end <= day).length;
      if (count !== pollCount || !pollsAt || day === today || addDays(pollsAt, RECOMPUTE_POLLS_EVERY) <= day) {
        polled = pollShares(polls, party, day);
        pollsAt = day;
        pollCount = count;
      }

      const wiki = {};
      const news = {};
      for (const id of members) {
        wiki[id] = sum7(lookup.get(id)?.get("wiki_views"), day);
        news[id] = sum7(newsBy.get(id), day);
      }
      const attn = attentionShares(members, wiki, news);
      const chance = nominationChance(mkt, polled, attn);
      for (const r of rankParty(members, chance, attn)) {
        if (!series.has(r.id)) series.set(r.id, { days: [], chance: [], rank: [], m: [], p: [], a: [] });
        const x = series.get(r.id);
        x.days.push(day);
        x.chance.push(pct(r.chance));
        x.rank.push(r.rank);
        x.m.push(pct(mkt[r.id]));
        x.p.push(pct(polled[r.id]));
        x.a.push(pct(attn[r.id]));
      }
      latest = { polled, attn };
    }

    inputs[party] = {
      members: Object.fromEntries(members.map((id) => {
        const x = series.get(id);
        const at = x.days.length - 8;
        return [id, { p: latest.polled[id] ?? null, a: latest.attn[id] ?? 0, chance7: at >= 0 ? x.chance[at] : null }];
      })),
    };
  }

  const snapshots = [
    { key: "inputs", json: JSON.stringify(inputs), updated: stamp },
    { key: "states", json: JSON.stringify(statesSnapshot(statePolls)), updated: stamp },
  ];
  const pairs = (m) => (m ? [...m].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([d, v]) => [d, Math.round(v * 1e4) / 1e4]) : []);
  for (const p of roster) {
    const by = lookup.get(p.id);
    const src = (name) => pairs(by?.get(name));
    snapshots.push({
      key: `person:${p.id}`,
      updated: stamp,
      json: JSON.stringify({
        id: p.id, name: p.name, party: p.party, currently: jobOf(p), dob: p.dob, home: p.home ?? null, wiki: p.wiki, desc: p.desc, photo: p.photo,
        bluesky: p.bluesky, youtube: p.youtube, x: p.x, site: p.site,
        status: statusOf(p.id),
        bank: bank?.[p.id] ? { since: bank[p.id].since, why: bank[p.id].why } : null,
        filings: filings.filter((f) => f.person === p.id),
        series: series.get(p.id),
        sources: {
          poly: src(`poly_nom_${p.party}`),
          kalshi: src(`kalshi_nom_${p.party}`),
          wiki: src("wiki_views"),
          news: pairs(newsBy.get(p.id)),
        },
        polls: polls
          .filter((x) => x.party === p.party)
          .map((x) => ({ pollster: x.pollster, end: x.end, pct: x.raw[p.id] ?? null, n: x.n, url: x.url, source: x.source, discounted: x.discounted, grade: x.grade, field: Object.keys(x.raw).length }))
          .reverse(),
        statePolls: statePolls
          .filter((x) => x.party === p.party && x.raw[p.id] != null)
          .map((x) => ({ state: x.state, pollster: x.pollster, end: x.end, pct: x.raw[p.id], n: x.n, url: x.url, grade: x.grade, field: Object.keys(x.raw).length }))
          .sort((a, b) => (a.end < b.end ? 1 : -1)),
      }),
    });
  }
  await send("snapshots", snapshots, 1);
  return { rows: snapshots.length, note: `${polls.length} polls after merging repeats` };
}

// Runs hourly: fresh market prices over the polls and attention from the daily rescore.
async function taskBoard() {
  if (!markets.poly.length) await loadPoly();
  if (!markets.kalshi.length) await loadKalshi();
  const inputs = await exportJson("snapshot/inputs");
  if (!inputs?.D) throw new Error("no inputs yet: rescore has not run");
  const ageOf = (p) => {
    if (!p?.dob) return null;
    const born = new Date(`${p.dob}T00:00:00Z`);
    let age = now.getUTCFullYear() - born.getUTCFullYear();
    if (now < new Date(Date.UTC(now.getUTCFullYear(), born.getUTCMonth(), born.getUTCDate()))) age--;
    return Number.isFinite(age) ? age : null;
  };
  const board = { updated: stamp, inputsDay: inputs.day, pool: POOL };
  const winPrice = (id, kind) => [...markets.poly, ...markets.kalshi].find((m) => m.person === id && m.source === `${kind}_win`)?.value ?? null;
  for (const party of ["D", "R"]) {
    const live = [...markets.poly, ...markets.kalshi].filter((m) => m.source.endsWith(`_nom_${party}`));
    const mkt = marketShares(live);
    // Only people followed when the inputs were built, and still followed now.
    const members = Object.keys(inputs[party].members).filter((id) => bank?.[id]?.active && people.has(id));
    const polled = Object.fromEntries(members.filter((id) => inputs[party].members[id].p != null).map((id) => [id, inputs[party].members[id].p]));
    const attn = Object.fromEntries(members.map((id) => [id, inputs[party].members[id].a]));
    const chance = nominationChance(mkt, polled, attn);
    board[party] = {
      rows: rankParty(members, chance, attn).map((r) => {
        const x = inputs[party].members[r.id];
        const p = people.get(r.id);
        const c = chance[r.id];
        const st = statusOf(r.id);
        const priceOf = (kind) => live.find((m) => m.person === r.id && m.source.startsWith(kind))?.value ?? null;
        return {
          id: r.id, name: p.name, rank: r.rank, chance: pct(r.chance),
          age: ageOf(p), state: p.home ?? null,
          m: pct(mkt[r.id]), p: pct(x.p), a: pct(x.a),
          pollFactor: c ? Math.round(c.pollFactor * 1000) / 1000 : null,
          attentionFactor: c ? Math.round(c.attentionFactor * 1000) / 1000 : null,
          poly: pct(priceOf("poly")), kalshi: pct(priceOf("kalshi")),
          d7: x.chance7 == null || r.chance == null ? null : Math.round((pct(r.chance) - x.chance7) * 10) / 10,
          status: st.status, statusSince: st.since, statusDated: st.dated, since: bank[r.id].since,
          winPoly: pct(winPrice(r.id, "poly")), winKalshi: pct(winPrice(r.id, "kalshi")),
        };
      }),
    };
    // Everyone priced but not followed, so the column adds up to 100%.
    const shown = board[party].rows.reduce((a, r) => a + (r.chance ?? 0), 0);
    board[party].others = { chance: Math.max(0, Math.round((100 - shown) * 100) / 100) };
  }
  presidentChances(board, await exportJson("snapshot/model").catch(() => null));
  await send("snapshots", [{ key: "board", json: JSON.stringify(board), updated: stamp }], 1);
  const presSum = ["D", "R"].reduce((a, p) => a + board[p].rows.reduce((b, r) => b + (r.pres ?? 0), 0) + (board[p].others.pres ?? 0), 0);
  return { rows: 1, note: `leaders ${board.D.rows[0]?.name} ${board.D.rows[0]?.chance}%, ${board.R.rows[0]?.name} ${board.R.rows[0]?.chance}%; president column sums to ${presSum.toFixed(1)}%` };
}

// Chance of becoming president = chance of nomination x chance of winning if nominated.
// Winning if nominated averages the simulated result against each possible opponent,
// weighted by that opponent's chance of nomination; "Others" is the generic opponent.
// Someone newer than the last model run is treated as the generic nominee until the next.
// Both boards' columns, Others included, add to 100%.
function presidentChances(board, model) {
  const pairs = model?.pairs;
  if (!pairs) return;
  const at = { D: new Map(pairs.D.map((id, i) => [id, i])), R: new Map(pairs.R.map((id, i) => [id, i])) };
  const idx = (party, id) => at[party].get(id) ?? at[party].get(`others_${party}`);
  const demWins = (d, r) => pairs.win[idx("D", d)][idx("R", r)];
  const field = (party) => [
    ...board[party].rows.filter((r) => r.chance != null).map((r) => ({ id: r.id, nom: r.chance / 100 })),
    { id: `others_${party}`, nom: board[party].others.chance / 100 },
  ];
  const D = field("D");
  const R = field("R");
  const ifNominated = (party, id) => party === "D"
    ? R.reduce((a, r) => a + r.nom * demWins(id, r.id), 0)
    : D.reduce((a, d) => a + d.nom * (1 - demWins(d.id, id)), 0);
  for (const party of ["D", "R"]) {
    for (const r of board[party].rows) {
      if (r.chance == null) continue;
      r.ifNominated = Math.round(ifNominated(party, r.id) * 1000) / 10;
      r.pres = Math.round(r.chance * ifNominated(party, r.id) * 100) / 100;
    }
    const o = board[party].others;
    o.ifNominated = Math.round(ifNominated(party, `others_${party}`) * 1000) / 10;
    o.pres = Math.round(o.chance * ifNominated(party, `others_${party}`) * 100) / 100;
  }
  board.presidentFrom = model.updated;
}

// ---------- the matchup model ----------

const ELECTION_DAY = "2028-11-07";
const ALL_YEARS = [2008, 2012, 2016, 2020, 2024];
// National spread two years out and in the final weeks. Results since 2000 have run from
// R+2.4 to D+7.3 (spread about 3.5 around their average); final national polls have missed
// the margin by about 2.5 points on average lately.
const MOOD_SD = { far: 3.5, near: 2.5 };
const MOOD_DF = 6;
const STATE_2026_PULL = 0.1;
const PAIR_DRAWS = 10000;
const PAIR_SEED = 7;

async function recentAverage(all, type, read, days) {
  const rows = all.filter((p) => p.poll_type === type && (now - new Date(p.end_date)) / 864e5 <= days).map(read).filter((x) => x != null);
  return rows.length ? rows.reduce((a, b) => a + b, 0) / rows.length : null;
}

async function partyMarkets() {
  const out = {};
  try {
    const [event] = await getJson("https://gamma-api.polymarket.com/events?slug=which-party-wins-2028-us-presidential-election");
    for (const m of event.markets) {
      const name = m.groupItemTitle ?? m.question ?? "";
      if (!m.outcomePrices) continue;
      if (/democrat/i.test(name)) out.polyD = +JSON.parse(m.outcomePrices)[0];
      if (/republican/i.test(name)) out.polyR = +JSON.parse(m.outcomePrices)[0];
    }
  } catch (err) {
    console.log(`polymarket party: ${err.message}`);
  }
  try {
    const data = await getJson("https://api.elections.kalshi.com/trade-api/v2/events?series_ticker=KXPRESPARTY&with_nested_markets=true&limit=5");
    const event = data.events?.find((e) => e.event_ticker.endsWith("2028"));
    for (const m of event?.markets ?? []) {
      if (/democrat/i.test(m.yes_sub_title)) out.kalshiD = +m.last_price_dollars;
      if (/republican/i.test(m.yes_sub_title)) out.kalshiR = +m.last_price_dollars;
    }
  } catch (err) {
    console.log(`kalshi party: ${err.message}`);
  }
  const shares = [];
  if (out.polyD && out.polyR) shares.push(out.polyD / (out.polyD + out.polyR));
  if (out.kalshiD && out.kalshiR) shares.push(out.kalshiD / (out.kalshiD + out.kalshiR));
  out.demShare = shares.length ? shares.reduce((a, b) => a + b, 0) / shares.length : null;
  return out;
}

// Where Wikipedia keeps head-to-head polls: the pages it has used, plus any page its search
// finds titled as 2028 presidential polling, so a renamed or split page is still read.
const MATCHUP_PAGES = [
  "2028 United States presidential election",
  "Nationwide opinion polling for the 2028 United States presidential election",
  "Statewide opinion polling for the 2028 United States presidential election",
];
async function matchupPages() {
  const titles = new Set(MATCHUP_PAGES);
  try {
    const q = new URLSearchParams({ action: "query", list: "search", srsearch: 'intitle:"2028 United States presidential election" polling', srnamespace: "0", srlimit: "20", format: "json" });
    const data = await getJson(`https://en.wikipedia.org/w/api.php?${q}`);
    for (const r of data.query?.search ?? []) if (/opinion polling for the 2028 United States presidential election/i.test(r.title)) titles.add(r.title);
  } catch (err) {
    console.log(`matchup page search: ${err.message}`);
  }
  return [...titles];
}

async function taskModel() {
  if (!markets.poly.length) await loadPoly();
  if (!markets.kalshi.length) await loadKalshi();
  const stateData = JSON.parse(readFileSync("data/states.json", "utf8"));
  const fit = JSON.parse(readFileSync("data/state_fit.json", "utf8"));
  const { national, contests: allContests } = stateData;
  const contestById = new Map(allContests.map((c) => [c.id, c]));

  // The file holds the count from when it was built. The latest count wins.
  const live = await exportJson("snapshot/results2026");
  const house2026 = live?.houseMargin ?? stateData.house2026;
  for (const c of allContests) {
    if (c.district) continue;
    c.senate26 = live?.senate?.[c.id] ?? c.senate26;
    c.governor26 = live?.governor?.[c.id] ?? c.governor26;
  }

  // The map, with a small pull from how each state just voted in 2026.
  const map = finishParams(buildMap(allContests, national, ALL_YEARS, fit.cfg), { ...STRAY, sharedShare: fit.sharedShare ?? STRAY.sharedShare });
  for (const c of map.contests) {
    const src = contestById.get(c.id);
    const races = [src.senate26?.margin, src.governor26?.margin].filter((x) => x != null);
    if (!races.length) continue;
    const seen = races.reduce((a, b) => a + b, 0) / races.length;
    const expected = src.results[2024] - national[2024] + house2026;
    c.base += STATE_2026_PULL * Math.max(-10, Math.min(10, seen - expected));
  }

  // Polls of pairings.
  // Anyone the collector has ever seen (followed now or not) can be placed in a pairing.
  const partyOf = (id) => bank?.[id]?.party ?? people.get(id)?.party ?? people.get(id)?.wikidataParty;
  const read = [];
  for (const title of await matchupPages()) {
    try {
      const page = await getJson(`https://en.wikipedia.org/w/api.php?action=parse&format=json&prop=wikitext&redirects=1&page=${encodeURIComponent(title)}`, { timeout: 30000, tries: 3 });
      read.push(...parseMatchups(page.parse.wikitext["*"], partyOf));
    } catch (err) {
      console.log(`matchup page ${title}: ${err.message}`);
    }
  }
  const seenPoll = new Set();
  const fresh = read.filter((r) => {
    const k = `${r.dem}|${r.rep}|${r.third}|${r.state}|${r.pollster}|${r.end}`;
    return !seenPoll.has(k) && seenPoll.add(k);
  });
  // A read with under half the polls of the last good one is set aside for the last good.
  const lastGood = await exportJson("snapshot/matchups").catch(() => null);
  const useFresh = fresh.length >= Math.max(10, (lastGood?.rows?.length ?? 0) / 2);
  const matchups = useFresh ? fresh : lastGood?.rows ?? fresh;
  if (useFresh) await send("snapshots", [{ key: "matchups", json: JSON.stringify({ updated: stamp, rows: fresh }), updated: stamp }], 1);
  // How much each poll counts besides its age: the pollster's grade, halved if sponsored.
  for (const m of matchups) {
    const r = pollsterRating(m.pollster);
    m.grade = r.rated ? r.grade : null;
    m.quality = Math.round(r.weight * (m.partisan ? 0.5 : 1) * 1000) / 1000;
  }

  // The mood from polling and approval.
  const votehub = await getJson("https://api.votehub.com/polls", { timeout: 40000 });
  const pctOf = (p, re) => p.answers.find((a) => re.test(a.choice))?.pct ?? null;
  const generic = await recentAverage(votehub, "generic-ballot", (p) => {
    const d = pctOf(p, /^dem/i);
    const r = pctOf(p, /^rep/i);
    return d != null && r != null ? d - r : null;
  }, 60);
  const netApproval = await recentAverage(votehub.filter((p) => /trump/i.test(p.subject ?? "")), "approval", (p) => {
    const a = pctOf(p, /^(approve|yes)/i);
    const b = pctOf(p, /^(disapprove|no)/i);
    return a != null && b != null ? a - b : null;
  }, 45);

  const daysLeft = Math.round((new Date(ELECTION_DAY) - now) / 864e5);
  const nominees = buildPeople({ roster, matchups, quotes: [...markets.poly, ...markets.kalshi], today, daysLeft });

  const fade = Math.min(1, daysLeft / 730);
  const moodSd = MOOD_SD.near + (MOOD_SD.far - MOOD_SD.near) * fade;
  const fund = fundamentals(national, ALL_YEARS, { midterm: house2026, generic, netApproval, daysLeft, inPartyTerms: 1, inParty: "R" });
  const pollLevel = pollEdges(matchups, today).level;
  const party = await partyMarkets();

  const lightContests = map.contests.map((c) => ({
    id: c.id, ev: c.ev, name: c.name, division: c.division, district: c.district, parentId: c.parentId, parent: c.parent,
    base: Math.round(c.base * 100) / 100, sigma: Math.round(c.sigma * 100) / 100,
    load: c.load.map((x) => Math.round(x * 1000) / 1000), weight: c.weight,
  }));
  const model = {
    updated: stamp, election: ELECTION_DAY, daysLeft,
    map: { nRef: map.nRef, factorSd: map.factorSd, districtShare: map.districtShare, realign: map.realign, regionBonus: REGION_BONUS, contests: lightContests },
    mood: { center: fund, sd: moodSd, df: MOOD_DF, fundamentals: fund, market: null, pollLevel, marketShare: party.demShare, modelShare: null, party, generic, netApproval, house2026, pieces: [] },
    people: nominees,
    matchups,
  };

  // What national mood makes a typical nomination-weighted pairing match the party markets?
  if (party.demShare) {
    const top = (side) => {
      const list = [...markets.poly, ...markets.kalshi].filter((m) => m.source.endsWith(`_nom_${side}`) && nominees[m.person]);
      const totals = new Map();
      for (const m of list) totals.set(m.person, (totals.get(m.person) ?? 0) + m.value);
      const sum = [...totals.values()].reduce((a, b) => a + b, 0);
      return [...totals].map(([id, v]) => ({ id, w: v / sum })).sort((a, b) => b.w - a.w).slice(0, 5);
    };
    const dems = top("D");
    const reps = top("R");
    const chance = (center) => {
      let total = 0;
      let weight = 0;
      model.mood.center = center;
      for (const d of dems) {
        for (const r of reps) {
          const w = d.w * r.w;
          const { params } = buildMatchup(model, d.id, r.id);
          total += w * simulate(params, 3000, 11).demWin;
          weight += w;
        }
      }
      return total / weight;
    };
    let low = -12;
    let high = 14;
    for (let i = 0; i < 9; i++) {
      const mid = (low + high) / 2;
      if (chance(mid) < party.demShare) low = mid;
      else high = mid;
    }
    model.mood.market = (low + high) / 2;
    const LABELS = { fundamentals: "Past results, midterm, approval", markets: "Party markets", polls: "Matchup polls" };
    const blended = blendMood({ fundamentals: fund, markets: model.mood.market, polls: pollLevel });
    model.mood.pieces = blended.pieces.map((p) => ({ label: `${LABELS[p.key]} (${Math.round(p.weight * 100)}%)`, value: Math.round(p.value * 100) / 100 }));
    model.mood.modelShare = chance(blended.center);
    model.mood.center = blended.center;
  }
  model.mood.center = Math.round(model.mood.center * 100) / 100;

  // Every pairing of followed people, plus each party's field as one generic opponent: the
  // share of simulations the Democrat wins (a 269-269 tie counts half). Every pairing uses
  // the same random draws, so gaps between candidates come from the candidates. The board
  // turns this into each person's chance of becoming president.
  const sides = { D: [], R: [] };
  for (const [id, p] of Object.entries(nominees)) sides[p.party]?.push(id);
  const field = { ...nominees, others_D: genericNominee("D", daysLeft), others_R: genericNominee("R", daysLeft) };
  sides.D.push("others_D");
  sides.R.push("others_R");
  const forPairs = { ...model, people: field };
  const win = sides.D.map((d) => sides.R.map((r) => {
    const res = simulate(buildMatchup(forPairs, d, r).params, PAIR_DRAWS, PAIR_SEED);
    return Math.round((res.demWin + res.tie / 2) * 1e4) / 1e4;
  }));
  model.pairs = { draws: PAIR_DRAWS, D: sides.D, R: sides.R, win };

  await send("snapshots", [{ key: "model", json: JSON.stringify(model), updated: stamp }], 1);
  const m = model.mood;
  return { rows: 1, note: `mood D${m.center >= 0 ? "+" : ""}${m.center} (fundamentals ${m.fundamentals.toFixed(1)}, markets ${m.market?.toFixed(1)}, polls ${m.pollLevel?.toFixed(1)}); likely pairings D ${(100 * (m.modelShare ?? 0)).toFixed(1)}% vs markets ${(100 * (m.marketShare ?? 0)).toFixed(1)}%; ${matchups.length} matchup polls${useFresh ? "" : " (last good: fresh read had " + fresh.length + ")"}; ${win.length}x${win[0].length} pairings` };
}

// ---------- upkeep ----------

async function taskResults2026() {
  if (today > RESULTS_FINAL_BY) return { note: "counts final" };
  const results = await fetchResults2026((u) => getJson(u, { timeout: 40000, tries: 3 }));
  await send("snapshots", [{ key: "results2026", json: JSON.stringify(results), updated: stamp }], 1);
  return { rows: Object.keys(results.senate).length + Object.keys(results.governor).length, note: `House D${results.houseMargin >= 0 ? "+" : ""}${results.houseMargin}` };
}

async function taskCompact() {
  const before = new Date(now - KEEP_HOURLY_DAYS * 864e5).toISOString().slice(0, 13);
  const res = await fetch(`${INGEST_URL}/compact`, {
    method: "POST",
    headers: { authorization: `Bearer ${INGEST_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ before, runsBefore: new Date(now - 60 * 864e5).toISOString() }),
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`compact: ${res.status}`);
  const { merged } = await res.json();
  return { rows: merged, note: `hourly prices before ${before} now daily` };
}

// ---------- schedule ----------

const RESULTS_FINAL_BY = "2027-02-01";
const KEEP_HOURLY_DAYS = 14;

// Each task's job, in the order they must run. A task with a gap runs when it's due, so a
// late or dropped run catches up on the next one instead of depending on a particular hour.
const TASKS = [
  ["polymarket", taskPolymarket, 0],
  ["kalshi", taskKalshi, 0],
  ["feeds", taskFeeds, 0],
  ["gnews", taskGoogleNews, 0],
  ["bluesky", taskBluesky, 0],
  ["youtube", taskYouTube, 0],
  ["wikipedia", taskWikipedia, 23],
  ["fec", taskFec, 23],
  ["results2026", taskResults2026, 11],
  ["polls", taskPolls, 11],
  ["wikipolls", taskWikiPolls, 11],
  ["statepolls", taskStatePolls, 11],
  ["bank", taskBank, 11],
  ["backfill", taskBackfill, 11],
  ["retag", taskRetag, 23],
  ["compact", taskCompact, 23],
  ["rescore", taskRescore, 11],
  ["model", taskModel, 11],
  ["board", taskBoard, 0],
];

const lastDone = (await exportJson("snapshot/schedule").catch(() => null)) ?? {};
const hoursSince = (iso) => (iso ? (now - new Date(iso)) / 36e5 : Infinity);
const asked = process.env.TASKS?.trim();
const wanted = new Set(asked === "all" ? TASKS.map((t) => t[0]) : asked ? asked.split(",").map((s) => s.trim()) : []);
for (const name of wanted) if (!TASKS.some((t) => t[0] === name)) throw new Error(`unknown task ${name}`);

for (const [name, work, everyHours] of TASKS) {
  const due = asked ? wanted.has(name) : hoursSince(lastDone[name]) >= everyHours;
  if (!due) continue;
  await task(name, work);
  if (report.at(-1).ok) lastDone[name] = stamp;
}
await send("snapshots", [{ key: "schedule", json: JSON.stringify(lastDone), updated: stamp }], 1);

// Only a total failure fails the job, which is what makes GitHub send an email.
if (report.every((r) => !r.ok)) process.exit(1);
