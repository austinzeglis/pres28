// Reads the poll tables on Wikipedia's nationwide 2028 primary polling pages
// (CC BY-SA 4.0). The tables also name long shots in footnotes under "Other",
// which are kept because they tell us who was offered and how they did.
import { slug } from "./names.mjs";

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

function stripTemplates(s) {
  let out = "";
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.startsWith("{{", i)) { depth++; i++; continue; }
    if (s.startsWith("}}", i) && depth) { depth--; i++; continue; }
    if (!depth) out += s[i];
  }
  return out;
}

const plain = (s) =>
  stripTemplates(s)
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, "$1")
    .replace(/'{2,}/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();

// A cell can open with attributes or a shading template before a pipe.
function cellBody(raw) {
  let s = raw.replace(/^\s*\{\{\s*party shading[^}]*\}\}\s*\|?/i, "").trim();
  const attr = s.match(/^((?:\s*(?:style|rowspan|colspan|class|data-sort-value|align|nowrap)\b(?:="[^"]*"|=\S+)?)+)\s*\|(?!\|)/i);
  if (attr) s = s.slice(attr[0].length);
  return s.trim();
}

const rowspanOf = (raw) => +(raw.match(/rowspan="?(\d+)"?/i)?.[1] ?? 1);

function parseDates(text) {
  const t = text.replace(/[–—]/g, "-").replace(/\s+/g, " ").trim();
  const year = (s) => s.match(/\b(20\d\d)\b/)?.[1];
  const month = (s) => {
    const m = s.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?/i);
    return m ? MONTHS[m[1].toLowerCase()] : null;
  };
  const dayOf = (s) => s.replace(/\b20\d\d\b/, "").match(/\b(\d{1,2})\b/)?.[1];
  const [left, right = left] = t.split(/\s*-\s*/);
  const endYear = year(right) ?? year(left);
  const endMonth = month(right) ?? month(left);
  const endDay = dayOf(right);
  if (!endYear || !endMonth || !endDay) return null;
  const startMonth = month(left) ?? endMonth;
  const startDay = dayOf(left) ?? endDay;
  const startYear = year(left) ?? (startMonth > endMonth ? String(+endYear - 1) : endYear);
  const iso = (y, m, d) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  return { start: iso(startYear, startMonth, startDay), end: iso(endYear, endMonth, endDay) };
}

function parseSample(text) {
  const t = plain(text);
  return {
    n: +(t.match(/([\d,]{2,})/)?.[1]?.replaceAll(",", "") ?? 0) || null,
    population: t.match(/\((A|RV|LV|V)\)/i)?.[1]?.toLowerCase() ?? t.match(/\b(A|RV|LV)\b/)?.[1]?.toLowerCase() ?? null,
  };
}

// Returns a number, or null when the person wasn't offered. "<1%" counts as half a point;
// ">" is read as written.
function parsePct(text) {
  const t = plain(text);
  if (!t || /^[–—\-]+$/.test(t)) return null;
  const m = t.match(/([<>≤]?)\s*(\d+(?:\.\d+)?)\s*%?/);
  if (!m) return null;
  return m[1] === "<" || m[1] === "≤" ? +m[2] / 2 : +m[2];
}

// "Name 1.1%, 2% Name, A, B & C with 1%; D with >0.5%" -> [{ choice, pct }]
export function parseFootnote(text) {
  const out = [];
  const add = (name, pct) => {
    const clean = name.replace(/["“”]/g, "").replace(/^(and|&|for)\s+/i, "").replace(/\s+/g, " ").trim();
    if (clean && /^[\p{L}][\p{L} .'’-]+$/u.test(clean) && clean.split(" ").length <= 5) out.push({ choice: clean, pct });
  };
  const value = (s) => {
    const m = s.match(/([<>≤]?)\s*(\d+(?:\.\d+)?)\s*%/);
    return m ? (m[1] === "<" || m[1] === "≤" ? +m[2] / 2 : +m[2]) : null;
  };
  for (const seg of text.split(/;/)) {
    const w = seg.match(/^(.*?)\s+(?:with|at)\s+([<>≤]?\s*\d+(?:\.\d+)?\s*%)/i);
    if (w) {
      for (const name of w[1].split(/,|&|\band\b/)) add(name, value(w[2]));
      continue;
    }
    for (const part of seg.split(/,/)) {
      const after = part.match(/^\s*(.+?)\s+([<>≤]?\s*\d+(?:\.\d+)?\s*%)\s*$/);
      const before = part.match(/^\s*([<>≤]?\s*\d+(?:\.\d+)?\s*%)\s+(.+?)\s*$/);
      if (after) add(after[1], value(after[2]));
      else if (before) add(before[2], value(before[1]));
    }
  }
  return out;
}

function footnotes(raw) {
  const found = [];
  const re = /\{\{\s*efn\s*\|/gi;
  let m;
  while ((m = re.exec(raw))) {
    let depth = 1;
    let i = m.index + m[0].length;
    const start = i;
    while (i < raw.length && depth) {
      if (raw.startsWith("{{", i)) { depth++; i += 2; continue; }
      if (raw.startsWith("}}", i)) { depth--; i += 2; continue; }
      i++;
    }
    const body = raw.slice(start, i - 2).replace(/^name\s*=\s*"?[^|"]*"?\s*\|?/i, "");
    found.push(plain(body));
  }
  return found;
}

const STATE_CODES = {
  Alabama: "AL", Alaska: "AK", Arizona: "AZ", Arkansas: "AR", California: "CA", Colorado: "CO", Connecticut: "CT", Delaware: "DE", Florida: "FL",
  Georgia: "GA", Hawaii: "HI", Idaho: "ID", Illinois: "IL", Indiana: "IN", Iowa: "IA", Kansas: "KS", Kentucky: "KY", Louisiana: "LA", Maine: "ME",
  Maryland: "MD", Massachusetts: "MA", Michigan: "MI", Minnesota: "MN", Mississippi: "MS", Missouri: "MO", Montana: "MT", Nebraska: "NE", Nevada: "NV",
  "New Hampshire": "NH", "New Jersey": "NJ", "New Mexico": "NM", "New York": "NY", "North Carolina": "NC", "North Dakota": "ND", Ohio: "OH",
  Oklahoma: "OK", Oregon: "OR", Pennsylvania: "PA", "Rhode Island": "RI", "South Carolina": "SC", "South Dakota": "SD", Tennessee: "TN", Texas: "TX",
  Utah: "UT", Vermont: "VT", Virginia: "VA", Washington: "WA", "West Virginia": "WV", Wisconsin: "WI", Wyoming: "WY",
};

// The statewide page has one "== Iowa caucus ==" style section per state.
export function parseStatePolls(wikitext, party) {
  const parts = wikitext.split(/^==[ ]*([^=\n]+?)[ ]*==[ ]*$/m);
  const polls = [];
  let skipped = 0;
  for (let i = 1; i < parts.length; i += 2) {
    const name = parts[i].replace(/\s+(primary|primaries|caucus|caucuses)$/i, "");
    const code = STATE_CODES[name];
    if (!code) continue;
    const found = parseWikiPolls(parts[i + 1], party, code);
    polls.push(...found.polls);
    skipped += found.skipped;
  }
  return { polls, skipped };
}

export function parseWikiPolls(wikitext, party, state = null) {
  const subject = `2028 ${party === "D" ? "Democratic" : "Republican"}`;
  const text = wikitext.replace(/<ref[^>]*\/>/g, "").replace(/<ref[\s\S]*?<\/ref>/g, "");
  const tables = text.match(/\{\|[\s\S]*?\n\|\}/g) ?? [];
  const polls = [];
  let skipped = 0;

  for (const table of tables) {
    const rows = table.split(/\n\|-[^\n]*/);
    const headRow = rows.find((r) => /!\s*Poll source/i.test(r));
    if (!headRow) continue;
    const heads = headRow.split(/\n\s*!/).slice(1).map((h) => plain(h));
    const otherAt = heads.findIndex((h) => /^other/i.test(h));
    const undecidedAt = heads.findIndex((h) => /^undecided/i.test(h));
    const lastName = otherAt > 0 ? otherAt : undecidedAt > 0 ? undecidedAt : heads.length;
    const carry = Array(heads.length).fill(null);

    for (const row of rows) {
      if (row === headRow || !/\n\s*\|/.test(`\n${row}`)) continue;
      if (/colspan/i.test(row)) continue; // the "elections held" divider rows
      const raw = `\n${row}`.split(/\n\s*\|(?![-}])/).slice(1);
      const cells = [];
      let r = 0;
      for (let col = 0; col < heads.length; col++) {
        if (carry[col]?.left > 0) {
          cells[col] = carry[col].value;
          carry[col].left--;
          continue;
        }
        const cell = raw[r++];
        if (cell == null) break;
        cells[col] = cell;
        const span = rowspanOf(cell.split("|")[0]);
        if (span > 1) carry[col] = { left: span - 1, value: cell };
      }
      if (cells.length < heads.length || cells.some((c) => c == null)) {
        skipped++;
        continue;
      }
      const source = cellBody(cells[0]);
      const link = source.match(/\[(https?:\/\/\S+)\s+([^\]]+)\]/);
      const pollster = plain(link ? link[2] : source);
      const dates = parseDates(plain(cellBody(cells[1])));
      if (!pollster || !dates) {
        skipped++;
        continue;
      }
      const { n, population } = parseSample(cellBody(cells[2]));
      const answers = [];
      for (let col = 3; col < lastName; col++) {
        const pct = parsePct(cellBody(cells[col]));
        if (pct != null) answers.push({ choice: heads[col], pct });
      }
      if (otherAt > 0) {
        for (const note of footnotes(cells[otherAt])) answers.push(...parseFootnote(note));
      }
      if (answers.length < 3) {
        skipped++;
        continue;
      }
      const partisan = source.match(/\((R|D)\)/)?.[1] ?? null;
      polls.push({
        id: `wikipedia:${party}:${state ? `${state}:` : ""}${dates.end}:${slug(pollster)}:${n ?? "x"}:${answers.length}`,
        source: "wikipedia",
        state,
        subject,
        pollster,
        start_date: dates.start,
        end_date: dates.end,
        population,
        sample_size: n,
        url: link?.[1] ?? null,
        partisan,
        internal: 0,
        answers,
      });
    }
  }
  return { polls, skipped };
}

// Every head-to-head table on a page, found by what the table holds, not where it sits: a
// "Poll source" column and candidate columns that link to a person. Who is the Democrat and
// who the Republican comes from partyOf (the collector's own records), so a renamed heading,
// a moved section or a split page changes nothing. A state heading above a table (a section
// named for the state) marks its polls as that state's; otherwise they are national.
// A third candidate column marks the poll as a three-way race.
export function parseMatchups(wikitext, partyOf) {
  const text = wikitext.replace(/<!--[\s\S]*?-->/g, "").replace(/<ref[^>]*\/>/g, "").replace(/<ref[\s\S]*?<\/ref>/g, "");
  const headings = [...text.matchAll(/^(=+)[ ]*([^=\n]+?)[ ]*\1[ ]*$/gm)].map((m) => ({ at: m.index, level: m[1].length, title: plain(m[2]) }));
  // The nearest state heading above, unless a top-level section starts in between.
  const stateAt = (at) => {
    for (let i = headings.length - 1; i >= 0; i--) {
      if (headings[i].at > at) continue;
      if (STATE_CODES[headings[i].title]) return STATE_CODES[headings[i].title];
      if (headings[i].level <= 2) return null;
    }
    return null;
  };
  const rows = [];
  for (const m of text.matchAll(/\{\|[\s\S]*?\n\|\}/g)) {
    const table = m[0];
    const blocks = table.split(/\n\|-[^\n]*/);
    const head = blocks.find((b) => /Poll source/i.test(b));
    if (!head) continue;
    const rawHeads = head.split(/\n\s*!/).slice(1);
    // Candidate columns: a header linking to a person the collector can place in a party.
    const cands = [];
    rawHeads.forEach((h, col) => {
      const target = h.match(/\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/)?.[1];
      if (!target || /party|poll|sample|margin|undecided|other/i.test(target)) return;
      const id = slug(target.replace(/\s*\([^)]*\)\s*$/, ""));
      const party = partyOf(id);
      if (party === "D" || party === "R") cands.push({ col, id, party });
      else if (/\((?:I|L|G|independent)\)|independent/i.test(h)) cands.push({ col, id, party: "other" });
    });
    const dem = cands.find((c) => c.party === "D");
    const rep = cands.find((c) => c.party === "R");
    if (!dem || !rep || cands.length < 2) continue;
    const third = cands.find((c) => c !== dem && c !== rep);
    const state = stateAt(m.index);
    for (const row of blocks) {
      if (row === head || /colspan/i.test(row) || /^\s*!/.test(row.trim())) continue;
      const cells = `\n${row}`.split(/\n\s*\|(?![-}])/).slice(1);
      if (cells.length < Math.max(dem.col, rep.col) + 1) continue;
      const source = cellBody(cells[0]);
      const link = source.match(/\[(https?:\/\/\S+)\s+([^\]]+)\]/);
      const dates = parseDates(plain(cellBody(cells[1])));
      const pollster = plain(link ? link[2] : source);
      const demPct = parsePct(cellBody(cells[dem.col]));
      const repPct = parsePct(cellBody(cells[rep.col]));
      if (!pollster || !dates || demPct == null || repPct == null) continue;
      const { n, population } = parseSample(cellBody(cells[2]));
      const partisan = source.match(/\((R|D)\)/)?.[1] ?? null;
      rows.push({ dem: dem.id, rep: rep.id, third: third ? third.id : null, state, pollster, url: link?.[1] ?? null, end: dates.end, n, population, demPct, repPct, partisan });
    }
  }
  // The same poll can sit on two pages; keep one.
  const seen = new Set();
  return rows
    .filter((r) => {
      const k = `${r.dem}|${r.rep}|${r.third}|${r.state}|${r.pollster}|${r.end}`;
      return !seen.has(k) && seen.add(k);
    })
    .sort((a, b) => (a.end < b.end ? 1 : -1));
}
