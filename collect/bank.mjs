// The candidate bank: who the site follows. Membership comes only from outside sources,
// by fixed rules, so names join and fall off as those sources change. Pure functions.

// Join on any one signal; stay while a weaker one holds; leave after a grace period.
export const BANK_RULES = {
  joinPrice: 0.01, // a real nomination-market price, either market
  stayPrice: 0.005,
  joinPolls: 2, // national primary polls that offered the name...
  joinPollsters: 2, // ...from at least this many pollsters...
  joinPollDays: 120, // ...ending within this many days
  stayPollDays: 180, // one poll offering the name within this many days keeps it
  graceDays: 30, // with no signal for this long, a name falls off
};

// Wikipedia's primaries pages sort people by what they have said and done, each entry
// backed by at least two reliable sources. Their section names map onto the status ladder.
const SECTION_STATUS = [
  [/ineligible/i, "ineligible"],
  [/withdr/i, "out"],
  [/^declared|^major candidates|^other candidates/i, "declared"],
  [/exploratory/i, "exploring"],
  [/expressed interest/i, "interested"],
  [/speculat|potential/i, "mentioned"],
  [/declin/i, "said_no"],
];
export const LISTED = new Set(["declared", "exploring", "interested", "mentioned"]);

const linkParts = (inner) => {
  const [target, shown] = inner.split("|");
  return { title: target.trim(), name: (shown ?? target).replace(/\s*\([^)]*\)\s*$/, "").trim() };
};
const stateName = (inner) => linkParts(inner).title.replace(/\s*\((U\.S\. )?state\)\s*$/i, "").trim();

const MONTH = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
// A citation's date= field, as "October 13, 2026", "13 October 2026", "May 2026" or "2026-10-13".
function citeDate(ref) {
  const raw = ref.match(/\|\s*date\s*=\s*([^|}]+)/i)?.[1]?.trim();
  if (!raw) return null;
  const iso = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const year = raw.match(/\b(20\d\d)\b/)?.[1];
  const month = MONTH[raw.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/i)?.[1]?.toLowerCase()];
  if (!year || !month) return null;
  const day = raw.replace(year, "").match(/\b(\d{1,2})\b/)?.[1] ?? "1";
  return `${year}-${String(month).padStart(2, "0")}-${day.padStart(2, "0")}`;
}

// The newest date among the sources a piece of the page cites. A source defined elsewhere on
// the page and reused by name (<ref name=X/>) counts with its date.
function newestCite(text, named) {
  let best = null;
  const take = (d) => { if (d && (!best || d > best)) best = d; };
  for (const m of text.matchAll(/<ref(?:\s[^>]*[^/])?>([\s\S]*?)<\/ref>/g)) take(citeDate(m[1]));
  for (const m of text.matchAll(/<ref\s+name\s*=\s*"?([^"/>]+?)"?\s*\/>/g)) take(named.get(m[1].trim()));
  return best;
}

// People listed under the page's "Candidates" section, with their section's status, the
// place names their entry gives (the first that is a state is their home), and the newest date among the sources cited
// for them (in their entry, or else under their own sub-heading).
export function parseCandidateSections(wikitext) {
  const text = wikitext.replace(/<!--[\s\S]*?-->/g, "");
  const named = new Map();
  for (const m of text.matchAll(/<ref\s+name\s*=\s*"?([^">/]+?)"?\s*>([\s\S]*?)<\/ref>/g)) named.set(m[1].trim(), citeDate(m[2]));
  const start = text.search(/^==\s*Candidates\s*==\s*$/m);
  if (start < 0) return [];
  const rest = text.slice(start + 1);
  const end = rest.search(/^==[^=]/m);
  const body = end < 0 ? rest : rest.slice(0, end);
  // "==== Name ====" sub-headings hold the sources for gallery entries.
  const detail = new Map();
  const subs = body.split(/^====\s*([^=\n]+?)\s*====\s*$/m);
  for (let i = 1; i < subs.length; i += 2) detail.set(subs[i].trim(), newestCite(subs[i + 1].split(/^===[^=]/m)[0], named));
  const out = [];
  let status = null;
  for (const block of body.split(/^(?====[^=])/m)) {
    const heading = block.match(/^===\s*([^=]+?)\s*===/)?.[1];
    if (!heading) continue;
    status = SECTION_STATUS.find(([re]) => re.test(heading))?.[1] ?? null;
    if (!status) continue;
    // Each entry is one gallery item, one table row or one bullet. Sub-headings are prose.
    const entries = block.split(/\n(?=\|File:|\|[^|\n]*\.(?:jpg|jpeg|png|svg)\||\|-|\* )/i);
    for (const entry of entries) {
      const prose = entry.split(/\n====/)[0];
      const bold = prose.match(/'''\s*\[\[([^\]]+)\]\]\s*'''/);
      const bullet = prose.match(/^\* \[\[([^\]]+)\]\]/);
      const hit = bold ?? bullet;
      if (!hit) continue;
      const { title, name } = linkParts(hit[1]);
      const after = prose.slice(prose.indexOf(hit[0]) + hit[0].length);
      const flag = prose.match(/\{\{flag\|([^}|]+)/i)?.[1];
      // Places the entry names before its sources: a flag, or "from/of [[Place]]".
      const line = after.split(/<ref|\n/)[0];
      const places = [flag?.trim(), ...[...line.matchAll(/(?:from|of)\s+\[\[([^\]]+)\]\]/gi)].map((m) => stateName(m[1]))].filter(Boolean);
      const date = newestCite(entry, named) ?? detail.get(name) ?? detail.get(title) ?? null;
      out.push({ title, name, status, homes: places, date });
    }
  }
  // Someone listed twice keeps the furthest-along status.
  const order = ["ineligible", "out", "declared", "exploring", "interested", "mentioned", "said_no"];
  const best = new Map();
  for (const x of out) {
    const held = best.get(x.title);
    if (!held || order.indexOf(x.status) < order.indexOf(held.status)) best.set(x.title, { ...x, homes: [...x.homes, ...(held?.homes ?? [])] });
  }
  return [...best.values()];
}

const daysBetween = (a, b) => (new Date(`${b}T00:00:00Z`) - new Date(`${a}T00:00:00Z`)) / 864e5;

// One day's update. prev: { id: entry } from the last run. signals: { id: { party, price,
// joinPolls, joinPollsters, stayPolls, wiki, wikiDate } }. Returns the new { id: entry }.
// statusSince is the newest date among Wikipedia's sources for the status when there is one,
// otherwise the first day the status was seen here.
export function updateBank(prev, signals, today, ineligible) {
  const R = BANK_RULES;
  const next = {};
  for (const id of new Set([...Object.keys(prev), ...Object.keys(signals)])) {
    const was = prev[id] ?? { active: false };
    const s = signals[id] ?? {};
    const wikiListed = LISTED.has(s.wiki);
    const why = {
      price: s.price ?? null,
      polls: s.stayPolls ?? 0,
      wiki: s.wiki ?? null,
    };
    const joins = (s.price ?? 0) >= R.joinPrice || ((s.joinPolls ?? 0) >= R.joinPolls && (s.joinPollsters ?? 0) >= R.joinPollsters) || wikiListed;
    const stays = (s.price ?? 0) >= R.stayPrice || (s.stayPolls ?? 0) >= 1 || wikiListed;
    const barred = ineligible.has(id) || s.wiki === "ineligible";
    const status = s.wiki && s.wiki !== "ineligible" ? s.wiki : "mentioned";
    const e = {
      party: s.party ?? was.party,
      active: was.active,
      since: was.since ?? null,
      left: was.left ?? null,
      lastSignal: was.lastSignal ?? null,
      why,
      status,
      statusSince: (s.wiki && s.wiki !== "ineligible" ? s.wikiDate : null) ?? (was.status === status && !was.statusDated ? was.statusSince ?? today : today),
      statusDated: Boolean(s.wiki && s.wiki !== "ineligible" && s.wikiDate) || undefined,
      barred: barred || undefined,
    };
    if (stays) e.lastSignal = today;
    if (barred) {
      if (e.active) e.left = today;
      e.active = false;
    } else if (!e.active && joins) {
      e.active = true;
      e.since = today;
      e.left = null;
      e.lastSignal = today;
    } else if (e.active && !stays && (!e.lastSignal || daysBetween(e.lastSignal, today) > R.graceDays)) {
      e.active = false;
      e.left = today;
    }
    if (!e.party) continue;
    next[id] = e;
  }
  return next;
}
