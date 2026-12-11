// Stores what the collector sends and reports on its health. The collector runs
// on GitHub Actions because the free Workers plan allows only 10 ms of CPU and
// 50 outside requests per scheduled run.

const TABLES = {
  people: { verb: "REPLACE", cols: ["id", "name", "party", "data"] },
  obs: { verb: "REPLACE", cols: ["person", "source", "ts", "value", "volume"] },
  polls: { verb: "REPLACE", cols: ["id", "source", "subject", "pollster", "start_date", "end_date", "population", "sample_size", "url", "partisan", "internal", "created", "answers", "state"] },
  items: { verb: "IGNORE", cols: ["id", "kind", "source", "title", "url", "published", "seen", "people", "text"] },
  filings: { verb: "REPLACE", cols: ["id", "name", "party", "first_file", "has_funds", "person", "seen"] },
  runs: { verb: "REPLACE", cols: ["ts", "source", "ok", "rows_sent", "note"] },
  backfill: { verb: "REPLACE", cols: ["key", "rows_sent", "done_at"] },
  snapshots: { verb: "REPLACE", cols: ["key", "json", "updated"] },
};

const MAX_ROWS = 100;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// The site's data changes hourly, so browsers can hold it briefly.
const site = (text, maxAge = 120) =>
  new Response(text, { headers: { "content-type": "application/json", "cache-control": `public, max-age=${maxAge}` } });

// A short memory per Worker instance, so a burst of visits doesn't repeat the same reads.
const memory = new Map();
async function remembered(key, seconds, make) {
  const hit = memory.get(key);
  if (hit && hit.until > Date.now()) return hit.value;
  const value = await make();
  if (memory.size > 300) memory.clear();
  memory.set(key, { value, until: Date.now() + seconds * 1000 });
  return value;
}

const STORY_COLUMNS = "i.title, i.url, i.source, i.published, i.kind";

async function feed(env, scope, who) {
  const now = new Date().toISOString();
  const text = await remembered(`feed|${scope}|${who}`, 120, async () => {
    if (who) {
      const { results } = await env.DB
        .prepare("SELECT i.title, i.url, i.source, i.published, i.kind, i.people, substr(i.text, 1, 200) AS text FROM item_people p JOIN items i ON i.id = p.id WHERE p.person = ? AND p.published <= ? AND p.kind IN ('feed', 'gnews') ORDER BY p.published DESC LIMIT 200")
        .bind(who, now).all();
      return JSON.stringify(results);
    }
    const where = scope === "all"
      ? "kind IN ('feed', 'gnews')"
      : "(kind = 'gnews' OR (kind = 'feed' AND (title LIKE '%2028%' OR text LIKE '%2028%')))";
    const { results } = await env.DB
      .prepare(`SELECT title, url, source, published, kind, people, substr(text, 1, 200) AS text FROM items WHERE published <= ? AND ${where} ORDER BY published DESC LIMIT 400`)
      .bind(now).all();
    return JSON.stringify(results);
  });
  return site(text);
}

const snapshot = async (env, key) => remembered(`snap|${key}`, 60, async () => {
  const row = await env.DB.prepare("SELECT json FROM snapshots WHERE key = ?").bind(key).first();
  return row?.json ?? null;
});

async function person(env, id) {
  const snap = await env.DB.prepare("SELECT json FROM snapshots WHERE key = ?").bind(`person:${id}`).first();
  if (!snap) return json({ error: "not found" }, 404);
  const now = new Date().toISOString();
  const query = (kinds) => env.DB
    .prepare(`SELECT ${STORY_COLUMNS} FROM item_people p JOIN items i ON i.id = p.id WHERE p.person = ? AND p.published <= ? AND p.kind IN (${kinds}) ORDER BY p.published DESC LIMIT 150`)
    .bind(id, now);
  // Stories about running get their own search, or a busy name's newest news would crowd them out.
  const about = env.DB
    .prepare(`SELECT ${STORY_COLUMNS} FROM item_people p JOIN items i ON i.id = p.id WHERE p.person = ? AND p.published <= ? AND p.kind IN ('feed', 'gnews') AND (i.title LIKE '%2028%' OR i.title LIKE '%president%' OR i.title LIKE '%white house%') ORDER BY p.published DESC LIMIT 150`)
    .bind(id, now);
  const [stories, posts, running] = await env.DB.batch([query("'feed','gnews'"), query("'bluesky','youtube'"), about]);
  // Whether they're followed now; someone dropped keeps their page, marked with the day.
  const bank = await snapshot(env, "bank");
  const entry = bank ? JSON.parse(bank).members?.[id] : null;
  const followed = entry ? { active: Boolean(entry.active), left: entry.left ?? null } : null;
  return site(`{"person":${snap.json},"followed":${JSON.stringify(followed)},"stories":${JSON.stringify(stories.results)},"posts":${JSON.stringify(posts.results)},"running":${JSON.stringify(running.results)}}`);
}

async function exported(env, path) {
  const [what, arg] = path.split("/").map(decodeURIComponent);
  if (what === "person") {
    const [obs, news] = await env.DB.batch([
      env.DB.prepare("SELECT source, substr(ts, 1, 10) AS d, avg(value) AS v FROM obs WHERE person = ? GROUP BY source, d").bind(arg),
      // One wire story on fifty local sites is one story.
      env.DB.prepare("SELECT substr(p.published, 1, 10) AS d, count(DISTINCT substr(i.title, 1, 60)) AS n FROM item_people p JOIN items i ON i.id = p.id WHERE p.person = ? AND p.kind IN ('feed', 'gnews') GROUP BY d").bind(arg),
    ]);
    return json({ obs: obs.results, news: news.results });
  }
  if (what === "items") {
    // Headlines in pages of 2,000, for re-tagging: /export/items/<last id of the previous page>
    return json((await env.DB.prepare("SELECT id, title, substr(text, 1, 400) AS text, people FROM items WHERE kind IN ('feed', 'gnews') AND id > ? ORDER BY id LIMIT 2000").bind(arg ?? "").all()).results);
  }
  if (what === "people") return json((await env.DB.prepare("SELECT data FROM people").all()).results.map((r) => JSON.parse(r.data)));
  if (what === "polls") return json((await env.DB.prepare("SELECT * FROM polls").all()).results);
  if (what === "filings") return json((await env.DB.prepare("SELECT id, name, party, first_file, has_funds, person FROM filings WHERE person IS NOT NULL").all()).results);
  if (what === "snapshot") {
    const row = await env.DB.prepare("SELECT json FROM snapshots WHERE key = ?").bind(arg).first();
    return new Response(row?.json ?? "null", { headers: { "content-type": "application/json" } });
  }
  return json({ error: "unknown export" }, 404);
}

async function ingest(env, table, rows) {
  const def = TABLES[table];
  if (!def) return json({ error: "unknown table" }, 404);
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > MAX_ROWS) {
    return json({ error: `send 1-${MAX_ROWS} rows` }, 400);
  }
  const marks = def.cols.map(() => "?").join(",");
  const stmt = env.DB.prepare(`INSERT OR ${def.verb} INTO ${table}(${def.cols.join(",")}) VALUES(${marks})`);
  const results = await env.DB.batch(rows.map((r) => stmt.bind(...def.cols.map((c) => r[c] ?? null))));
  return json({ written: results.reduce((n, x) => n + (x.meta?.rows_written ?? 0), 0) });
}

// New people tags for stored headlines: [{ id, old, people }], old and people as JSON arrays.
// Removes the old tags by their key, sets the new list, and adds the new tags.
async function retag(env, rows) {
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > MAX_ROWS) return json({ error: `send 1-${MAX_ROWS} rows` }, 400);
  const drop = env.DB.prepare("DELETE FROM item_people WHERE id = ?1 AND person IN (SELECT value FROM json_each(?2)) AND published = (SELECT coalesce(published, seen) FROM items WHERE id = ?1)");
  const set = env.DB.prepare("UPDATE items SET people = ?2 WHERE id = ?1");
  const add = env.DB.prepare("INSERT OR IGNORE INTO item_people(person, published, id, kind) SELECT je.value, coalesce(i.published, i.seen), i.id, i.kind FROM items i, json_each(i.people) je WHERE i.id = ?1");
  await env.DB.batch(rows.flatMap((r) => [drop.bind(r.id, r.old), set.bind(r.id, r.people), add.bind(r.id)]));
  return json({ written: rows.length });
}

// Keeps the price table small: old hourly prices become one row a day.
async function compact(env, { before, runsBefore }) {
  const [merged] = await env.DB.batch([
    env.DB.prepare("INSERT OR REPLACE INTO obs(person, source, ts, value, volume) SELECT person, source, substr(ts, 1, 10), avg(value), max(volume) FROM obs WHERE length(ts) = 13 AND ts < ? GROUP BY person, source, substr(ts, 1, 10)").bind(before),
    env.DB.prepare("DELETE FROM obs WHERE length(ts) = 13 AND ts < ?").bind(before),
    env.DB.prepare("DELETE FROM runs WHERE ts < ?").bind(runsBefore),
  ]);
  return json({ merged: merged.meta?.rows_written ?? 0 });
}

async function status(env, deep) {
  const runs = await env.DB.prepare("SELECT ts, source, ok, rows_sent, note FROM runs ORDER BY ts DESC LIMIT 60").all();
  const backfill = await env.DB.prepare("SELECT count(*) AS jobs, coalesce(sum(rows_sent), 0) AS rows_sent FROM backfill").first();
  const out = { runs: runs.results, backfill };
  if (deep) {
    // Full scans cost reads, so these counts sit behind the key.
    const obs = await env.DB.prepare("SELECT source, count(*) AS n, count(DISTINCT person) AS people, min(ts) AS first, max(ts) AS last FROM obs GROUP BY source").all();
    const items = await env.DB.prepare("SELECT kind, count(*) AS n, max(published) AS last FROM items GROUP BY kind").all();
    const polls = await env.DB.prepare("SELECT subject, count(*) AS n, max(end_date) AS last FROM polls GROUP BY subject").all();
    const filings = await env.DB.prepare("SELECT count(*) AS n, sum(has_funds) AS with_funds, count(person) AS matched FROM filings").first();
    const people = await env.DB.prepare("SELECT count(*) AS n FROM people").first();
    Object.assign(out, { obs: obs.results, items: items.results, polls: polls.results, filings, people: people.n });
  }
  return json(out);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const authed = Boolean(env.INGEST_KEY) && request.headers.get("authorization") === `Bearer ${env.INGEST_KEY}`;

    if (request.method === "POST" && url.pathname === "/compact") {
      if (!authed) return json({ error: "unauthorized" }, 401);
      return compact(env, await request.json());
    }

    if (request.method === "POST" && url.pathname.startsWith("/ingest/")) {
      if (!authed) return json({ error: "unauthorized" }, 401);
      const { rows } = await request.json();
      const table = url.pathname.slice("/ingest/".length);
      return table === "retag" ? retag(env, rows) : ingest(env, table, rows);
    }
    if (request.method === "GET" && url.pathname.startsWith("/export/")) {
      if (!authed) return json({ error: "unauthorized" }, 401);
      return exported(env, url.pathname.slice("/export/".length));
    }
    const named = { "/api/board": "board", "/api/states": "states", "/api/model": "model" }[url.pathname];
    if (request.method === "GET" && named) {
      const text = await snapshot(env, named);
      return text ? site(text) : json({ error: "not ready" }, 503);
    }
    if (request.method === "GET" && url.pathname === "/api/feed") return feed(env, url.searchParams.get("scope"), url.searchParams.get("person"));
    if (request.method === "GET" && url.pathname.startsWith("/api/person/")) {
      return person(env, decodeURIComponent(url.pathname.slice("/api/person/".length)));
    }
    if (request.method === "GET" && url.pathname === "/backfill") {
      if (!authed) return json({ error: "unauthorized" }, 401);
      const { results } = await env.DB.prepare("SELECT key FROM backfill").all();
      return json(results.map((r) => r.key));
    }
    if (request.method === "GET" && url.pathname === "/status") {
      const deep = url.searchParams.has("deep");
      if (deep && !authed) return json({ error: "unauthorized" }, 401);
      return status(env, deep);
    }
    return json({ error: "not found" }, 404);
  },
};
