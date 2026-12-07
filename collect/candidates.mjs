// How much better or worse than a generic nominee each person would run, in points of
// national margin, from pieces that exist for anyone in the bank: matchup polls, the
// markets' odds of winning if nominated, age, and whether they have ever been a politician.
// Each piece is capped, so no single signal decides a race. Positive is good for them.

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

const AGE_START = 75;
const AGE_PER_YEAR = 0.2;
// Candidates without political experience do worse than ones with it, as in congressional
// races (Jacobson's candidate-quality finding); 2016's nominee ran about two points behind
// his party's fundamentals. "Never a politician" means Wikidata doesn't list politician
// among their occupations. Applied as a fixed, modest penalty.
const NEVER_A_POLITICIAN = -1;
// Two years out, nobody has been vetted nationally. Candidate edges count for half now and in
// full by Election Day, and ranges start wider and tighten the same way.
const FAR_OUT_SHARE = 0.5;
const STRENGTH_CAP = 3.5;
// Each nominee's own uncertainty, in points: a base that shrinks toward Election Day, plus
// a little for each thing we don't know about them.
const BASE_SD = { far: 1.2, near: 0.6 };
const UNKNOWN_SD = { polls: 0.3, markets: 0.4, politician: 0.3 };
// Friends-and-neighbors: a nominee's home state, and less so their region, lean their way.
export const HOME_BONUS = 2.5;
export const REGION_BONUS = 0.5;

export const INELIGIBLE = {
  "donald-trump": "Two-term limit", "barack-obama": "Two-term limit", "elon-musk": "Born abroad", "zohran-mamdani": "Born abroad",
};

// Every two-way matchup poll: margin = the poll's mood + Democrat's edge - Republican's edge.
// Asking the same voters about several pairings is what separates candidates from the mood.
// Each poll counts by recency times its quality (pollster grade, halved if sponsored).
export function pollEdges(rows, today) {
  const polls = rows.filter((r) => !r.state && !r.third && r.demPct != null && r.repPct != null);
  if (!polls.length) return { people: {}, level: null };
  const keyOf = (r) => `${r.pollster}|${r.end}`;
  const w = polls.map((r) => (r.quality ?? 1) * 2 ** (-(new Date(today) - new Date(r.end)) / 864e5 / 240));
  const edge = {};
  const count = {};
  const mood = {};
  const overall = polls.reduce((s, r, i) => s + w[i] * (r.demPct - r.repPct), 0) / w.reduce((a, b) => a + b, 0);
  for (const r of polls) {
    edge[`D:${r.dem}`] = 0;
    edge[`R:${r.rep}`] = 0;
    mood[keyOf(r)] = overall;
    count[r.dem] = (count[r.dem] ?? 0) + 1;
    count[r.rep] = (count[r.rep] ?? 0) + 1;
  }
  const PULL = 3; // toward zero, or one poll would set the number
  const MOOD_PULL = 1;
  for (let it = 0; it < 60; it++) {
    for (const key of Object.keys(mood)) {
      let num = MOOD_PULL * overall;
      let den = MOOD_PULL;
      polls.forEach((r, i) => {
        if (keyOf(r) !== key) return;
        num += w[i] * (r.demPct - r.repPct - edge[`D:${r.dem}`] + edge[`R:${r.rep}`]);
        den += w[i];
      });
      mood[key] = num / den;
    }
    for (const k of Object.keys(edge)) {
      const [side, id] = [k[0], k.slice(2)];
      let num = 0;
      let den = PULL;
      polls.forEach((r, i) => {
        if ((side === "D" ? r.dem : r.rep) !== id) return;
        const rest = r.demPct - r.repPct - mood[keyOf(r)] + (side === "D" ? edge[`R:${r.rep}`] : -edge[`D:${r.dem}`]);
        num += w[i] * (side === "D" ? rest : -rest);
        den += w[i];
      });
      edge[k] = num / den;
    }
  }
  // What each poll says beyond the two people's edges and that poll's mood.
  polls.forEach((r) => {
    r.residual = Math.round((r.demPct - r.repPct - mood[keyOf(r)] - edge[`D:${r.dem}`] + edge[`R:${r.rep}`]) * 100) / 100;
  });
  const out = { people: {} };
  for (const [k, v] of Object.entries(edge)) out.people[k.slice(2)] = { edge: v, polls: count[k.slice(2)] };
  // The level these polls put the race at, with each pairing's edges taken out.
  const quality = {};
  for (const r of polls) quality[keyOf(r)] = Math.max(quality[keyOf(r)] ?? 0, r.quality ?? 1);
  const recent = Object.entries(mood).map(([key, v]) => ({ v, q: quality[key], age: (new Date(today) - new Date(key.split("|").at(-1))) / 864e5 }));
  const weight = recent.map((x) => x.q * 2 ** (-x.age / 120));
  out.level = recent.reduce((s, x, i) => s + weight[i] * x.v, 0) / weight.reduce((a, b) => a + b, 0);
  return out;
}

const normalInverse = (p) => {
  const a = [-39.6968302866538, 220.946098424521, -275.928510446969, 138.357751867269, -30.6647980661472, 2.50662827745924];
  const b = [-54.4760987982241, 161.585836858041, -155.698979859887, 66.8013118877197, -13.2806815528857];
  const c = [-0.00778489400243029, -0.322396458041136, -2.40075827716184, -2.54973253934373, 4.37466414146497, 2.93816398269878];
  const d = [0.00778469570904146, 0.32246712907004, 2.445134137143, 3.75440866190742];
  if (p < 0.02425) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > 1 - 0.02425) return -normalInverse(1 - p);
  const q = p - 0.5;
  const r = q * q;
  return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
};

// A win price over a nomination price is the market's odds of winning if nominated. It's
// noisy at long odds, so it fades out below a 10% nomination price and is capped.
export function marketEdges(quotes, spread = 7) {
  const out = {};
  for (const party of ["D", "R"]) {
    const rows = [];
    for (const src of ["poly", "kalshi"]) {
      const nom = new Map(quotes.filter((q) => q.source === `${src}_nom_${party}`).map((q) => [q.person, q.value]));
      const win = new Map(quotes.filter((q) => q.source === `${src}_win`).map((q) => [q.person, q.value]));
      for (const [person, n] of nom) {
        const w = win.get(person);
        if (n >= 0.02 && w > 0) rows.push({ person, nom: n, odds: clamp(w / n, 0.05, 0.95) });
      }
    }
    const byPerson = new Map();
    for (const r of rows) {
      const e = byPerson.get(r.person) ?? { z: 0, n: 0, nom: 0 };
      e.z += normalInverse(r.odds);
      e.n++;
      e.nom = Math.max(e.nom, r.nom);
      byPerson.set(r.person, e);
    }
    const all = [...byPerson.values()];
    const totalNom = all.reduce((s, e) => s + e.nom, 0) || 1;
    const avgZ = all.reduce((s, e) => s + (e.z / e.n) * e.nom, 0) / totalNom;
    for (const [person, e] of byPerson) {
      out[person] = clamp(((e.z / e.n - avgZ) * spread) * Math.min(1, e.nom / 0.1), -3, 3);
    }
  }
  return out;
}

// Whoever else a party might nominate, as one opponent: no edge of their own, no home state,
// and the uncertainty of someone nothing is known about.
export function genericNominee(party, daysLeft) {
  const fade = Math.min(1, daysLeft / 730);
  const baseSd = BASE_SD.near + (BASE_SD.far - BASE_SD.near) * fade;
  return { name: "Others", party, home: [], homeBonus: 0, pieces: [], strength: 0, sd: Math.round((baseSd + UNKNOWN_SD.polls + UNKNOWN_SD.markets) * 100) / 100, depth: 0 };
}

export function buildPeople({ roster, matchups, quotes, today, daysLeft }) {
  const fade = Math.min(1, daysLeft / 730);
  const share = FAR_OUT_SHARE + (1 - FAR_OUT_SHARE) * (1 - fade);
  const baseSd = BASE_SD.near + (BASE_SD.far - BASE_SD.near) * fade;
  const polled = pollEdges(matchups, today).people;
  const marketed = marketEdges(quotes);
  const inauguration = new Date("2029-01-20");
  const out = {};
  for (const p of roster) {
    const pieces = [];
    const add = (label, value) => {
      if (value != null && Number.isFinite(value) && Math.abs(value) >= 0.01) pieces.push({ label, value: Math.round(value * 100) / 100 });
    };
    if (polled[p.id]) add(`Matchup polls (${polled[p.id].polls})`, clamp(polled[p.id].edge, -4, 4));
    add("Market odds if nominated", marketed[p.id] ?? null);
    if (p.politician === false) add("Never a politician", NEVER_A_POLITICIAN);
    if (p.dob) {
      const age = (inauguration - new Date(p.dob)) / (365.25 * 864e5);
      if (age > AGE_START) add("Age", -Math.min(2, (age - AGE_START) * AGE_PER_YEAR));
    }
    const raw = pieces.reduce((s, x) => s + x.value, 0);
    const strength = clamp(raw * share, -STRENGTH_CAP, STRENGTH_CAP);
    if (Math.abs(raw - strength) >= 0.01) pieces.push({ label: "Too early to count in full", value: Math.round((strength - raw) * 100) / 100 });
    const unknown = (polled[p.id] ? 0 : UNKNOWN_SD.polls) + (marketed[p.id] != null ? 0 : UNKNOWN_SD.markets) + (p.politician === false ? UNKNOWN_SD.politician : 0);
    out[p.id] = {
      name: p.name,
      party: p.party,
      home: p.home ? [p.home] : [],
      homeBonus: HOME_BONUS,
      pieces,
      strength: Math.round(strength * 100) / 100,
      sd: Math.round((baseSd + unknown) * 100) / 100,
      depth: (polled[p.id] ? 1 : 0) + (marketed[p.id] != null ? 1 : 0),
      photo: p.photo ?? null,
    };
  }
  return out;
}
