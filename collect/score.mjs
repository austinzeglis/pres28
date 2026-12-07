// Nomination chance from markets, polls and attention. Pure functions: no network, no storage.
import { slug } from "./names.mjs";
import { pollsterRating } from "./pollsters.mjs";

const DAY = 864e5;
const days = (a, b) => (new Date(b) - new Date(a)) / DAY;
const ZERO_READS_AS = 0.25;
const HOUSE_SHRINK = 1; // about one fresh poll's worth of doubt
const MIN_POLLSTERS_FOR_HOUSE = 5;
const RARELY_POLLED_DOUBT = 1; // one fresh poll's worth
const NOT_A_PERSON = /^(others?|someone|somebody|some other|another|undecided|unsure|not sure|none|no one|nobody|neither|(i )?don.?t know|dk|refused|prefer not|would not|wouldn.?t|i would|no answer|skipped|write.?in)\b/i;
// Two names run together by a table that lost a line break.
const TWO_PEOPLE = /^([A-Z][a-z]+ ){2,}[A-Z][a-z]+ [A-Z][a-z]+ [A-Z]/;

// ---------- polls ----------

// One poll can appear several times (subgroups, or versions with different names
// offered). Keep the widest field, then the largest sample.
export function cleanPolls(rows) {
  const best = new Map();
  for (const r of rows) {
    const answers = (typeof r.answers === "string" ? JSON.parse(r.answers) : r.answers)
      // A lone surname can't be pinned on anyone unless it's a known alias, which has a hyphen by then.
      .filter((a) => !NOT_A_PERSON.test(a.choice) && !TWO_PEOPLE.test(a.choice) && a.pct >= 0 && slug(a.choice).includes("-"));
    if (answers.length < 2) continue;
    // Offered and at 0% is real information, and it needs a value above zero to fit.
    const floored = (a) => Math.max(a.pct, ZERO_READS_AS);
    const total = answers.reduce((n, a) => n + floored(a), 0);
    const poll = {
      pollster: r.pollster,
      end: r.end_date,
      party: r.subject.includes("Democratic") ? "D" : "R",
      n: r.sample_size ?? 0,
      population: r.population,
      // Sponsored by a party or campaign, or released by one: counts half.
      discounted: Boolean(r.partisan || r.internal),
      grade: pollsterRating(r.pollster).rated ? pollsterRating(r.pollster).grade : null, // null: 538 never graded them
      url: r.url,
      source: r.source ?? "votehub",
      state: r.state ?? null,
      raw: Object.fromEntries(answers.map((a) => [slug(a.choice), a.pct])),
      shares: Object.fromEntries(answers.map((a) => [slug(a.choice), floored(a) / total])),
    };
    const key = `${poll.party}|${poll.pollster}|${poll.end}`;
    const held = best.get(key);
    if (!held || widerThan(poll, held)) best.set(key, poll);
  }
  return mergeAcrossSources([...best.values()]).sort((a, b) => (a.end < b.end ? -1 : 1));
}

const widerThan = (a, b) =>
  Object.keys(a.shares).length * 1e6 + a.n > Object.keys(b.shares).length * 1e6 + b.n;

const firstWord = (name) => name.toLowerCase().replace(/^the\s+/, "").split(/[^a-z0-9]+/)[0];

// Two sources write the same poll differently ("Harvard Harris", "Harvard CAPS/Harris",
// or a sponsor's name). It's the same poll only if it ended within a day and the shared
// names read about the same: firms like YouGov run several different polls at once.
function samePoll(a, b) {
  if (a.party !== b.party || Math.abs(days(a.end, b.end)) > 1) return false;
  const shared = Object.keys(a.raw).filter((i) => i in b.raw);
  const close = (limit) => shared.every((i) => Math.abs(a.raw[i] - b.raw[i]) <= limit);
  if (firstWord(a.pollster) === firstWord(b.pollster)) return shared.length >= 2 && close(2);
  return shared.length >= 4 && close(1);
}

function mergeAcrossSources(polls) {
  const kept = [];
  for (const poll of polls) {
    const at = kept.findIndex((k) => samePoll(k, poll));
    if (at < 0) {
      kept.push(poll);
    } else {
      const flagged = poll.discounted || kept[at].discounted;
      if (widerThan(poll, kept[at])) kept[at] = poll;
      kept[at] = { ...kept[at], discounted: flagged };
    }
  }
  return kept;
}

// Recency, sample size, the pollster's grade (collect/pollsters.mjs), sponsorship, population.
function pollWeight(p, day) {
  const recency = 2 ** (-days(p.end, day) / 60);
  const sample = Math.sqrt(Math.min(p.n || 600, 2000) / 800);
  return recency * sample * pollsterRating(p.pollster).weight * (p.discounted ? 0.5 : 1) * (p.population === "a" ? 0.8 : 1);
}

// Fits one strength per person where a poll's share is a person's strength over
// the total strength of whoever that poll offered. So someone left out of a poll
// counts as missing, and a short list doesn't inflate the people on it.
function fitStrengths(polls) {
  const ids = [...new Set(polls.flatMap((p) => Object.keys(p.shares)))];
  let s = Object.fromEntries(ids.map((i) => [i, 1 / ids.length]));
  // Scaled down where there's little polling at all, as in most states.
  const doubt = Math.min(RARELY_POLLED_DOUBT, polls.reduce((n, p) => n + p.w, 0) / 5);
  for (let iter = 0; iter < 60; iter++) {
    const num = Object.fromEntries(ids.map((i) => [i, 0]));
    // The starting value stands in for polls nobody has run yet, so someone rarely
    // offered can't hold a large share on the strength of one or two readings.
    const den = Object.fromEntries(ids.map((i) => [i, doubt]));
    for (const p of polls) {
      const field = Object.keys(p.shares);
      const sum = field.reduce((n, i) => n + s[i], 0);
      for (const i of field) {
        num[i] += p.w * p.shares[i];
        den[i] += p.w / sum;
      }
    }
    const next = Object.fromEntries(ids.map((i) => [i, num[i] / den[i]]));
    const total = Object.values(next).reduce((a, b) => a + b, 0);
    for (const i of ids) next[i] /= total;
    s = next;
  }
  return s;
}

// How far each pollster reads above or below the fit for each person, counting
// recent polls most: an old poll differs from today's fit because the race moved,
// not because the pollster leans. Pulled toward zero when there's little to go on.
function withoutHouseEffects(polls, s) {
  const seen = new Map();
  for (const p of polls) {
    const field = Object.keys(p.shares);
    const sum = field.reduce((n, i) => n + s[i], 0);
    for (const i of field) {
      const key = `${p.pollster}|${i}`;
      const e = seen.get(key) ?? { total: 0, weight: 0 };
      e.total += p.w * Math.log(p.shares[i] / (s[i] / sum));
      e.weight += p.w;
      seen.set(key, e);
    }
  }
  return polls.map((p) => {
    const adjusted = {};
    for (const [i, v] of Object.entries(p.shares)) {
      const e = seen.get(`${p.pollster}|${i}`);
      adjusted[i] = v / Math.exp(e.total / (e.weight + HOUSE_SHRINK));
    }
    const total = Object.values(adjusted).reduce((a, b) => a + b, 0);
    for (const i of Object.keys(adjusted)) adjusted[i] /= total;
    return { ...p, shares: adjusted };
  });
}

// Each person's share of the poll race as of a day. Polls older than 18 months don't
// count. Pollster leans can only be told apart with several pollsters polling recently.
export function pollShares(polls, party, day, { house = true } = {}) {
  const active = polls
    .filter((p) => p.party === party && p.end <= day && days(p.end, day) <= 540)
    .map((p) => ({ ...p, w: pollWeight(p, day) }));
  if (active.length < 2) return {};
  const first = fitStrengths(active);
  const recentPollsters = new Set(active.filter((p) => days(p.end, day) <= 120).map((p) => p.pollster));
  if (!house || recentPollsters.size < MIN_POLLSTERS_FOR_HOUSE) return first;
  return fitStrengths(withoutHouseEffects(active, first));
}

// ---------- nomination chance ----------

// Fixed weights for a logarithmic pool: chance is proportional to
//   market^(1 - polls - attention) * pollShare^polls * attentionShare^attention.
// Markets already price polls and news, so they carry most of the weight. The other two
// can only nudge, and the weights never change from run to run.
export const POOL = { polls: 0.15, attention: 0.05 };
const FLOOR = 1e-4; // a share of zero would make any pool zero

// Each market's prices become shares, which removes the extra that prices add up to.
export function marketShares(rows) {
  const bySource = new Map();
  for (const r of rows) {
    if (!(r.value > 0)) continue;
    const m = bySource.get(r.source) ?? new Map();
    m.set(r.person, r.value);
    bySource.set(r.source, m);
  }
  const out = {};
  for (const m of bySource.values()) {
    const total = [...m.values()].reduce((a, b) => a + b, 0);
    for (const [person, value] of m) (out[person] ??= []).push(value / total);
  }
  return Object.fromEntries(Object.entries(out).map(([p, v]) => [p, v.reduce((a, b) => a + b, 0) / v.length]));
}

// Attention: square roots, so one enormous name doesn't flatten everyone else.
export function attentionShares(people, wiki, news) {
  const shares = (values) => {
    const roots = people.map((id) => Math.sqrt(values[id] ?? 0));
    const total = roots.reduce((a, b) => a + b, 0);
    return total > 0 ? Object.fromEntries(people.map((id, i) => [id, roots[i] / total])) : null;
  };
  const w = shares(wiki);
  const n = shares(news);
  return Object.fromEntries(people.map((id) => {
    const parts = [w?.[id], n?.[id]].filter((x) => x != null);
    return [id, parts.length ? parts.reduce((a, b) => a + b, 0) / parts.length : 0];
  }));
}

// A share measured over some people, put on the market's scale for those same people,
// so it can only move market share around within that group.
function onMarketScale(shares, market) {
  const ids = Object.keys(shares).filter((id) => market[id] > 0);
  const own = ids.reduce((s, id) => s + shares[id], 0);
  const mkt = ids.reduce((s, id) => s + market[id], 0);
  if (!(own > 0)) return {};
  return Object.fromEntries(ids.map((id) => [id, (shares[id] * mkt) / own]));
}

// Chance of being the nominee, for everyone with a market price. market, polls and
// attention map id -> share. Anyone without a poll or attention reading keeps their
// market share for that part. Returns id -> { chance, pollFactor, attentionFactor }.
export function nominationChance(market, polls, attention) {
  const p = onMarketScale(polls, market);
  const a = onMarketScale(attention, market);
  const raw = {};
  for (const [id, q] of Object.entries(market)) {
    if (!(q > 0)) continue;
    const pf = p[id] == null ? 1 : (Math.max(p[id], FLOOR) / q) ** POOL.polls;
    const af = a[id] == null ? 1 : (Math.max(a[id], FLOOR) / q) ** POOL.attention;
    raw[id] = { q, pf, af, v: q * pf * af };
  }
  const total = Object.values(raw).reduce((s, x) => s + x.v, 0) || 1;
  return Object.fromEntries(Object.entries(raw).map(([id, x]) => [id, { chance: x.v / total, pollFactor: x.pf, attentionFactor: x.af }]));
}

// Ranks one party's members: chance first, then attention for anyone unpriced.
export function rankParty(members, chance, attention) {
  const rows = members.map((id) => ({ id, chance: chance[id]?.chance ?? null, a: attention[id] ?? 0 }));
  rows.sort((x, y) => (y.chance ?? -1) - (x.chance ?? -1) || y.a - x.a || x.id.localeCompare(y.id));
  rows.forEach((r, i) => { r.rank = i + 1; });
  return rows;
}
