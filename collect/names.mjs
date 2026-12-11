// Name handling for the collector.

export const fold = (s) =>
  s.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[‘’]/g, "'").replace(/[“”]/g, '"');

// Spellings the markets use for one person, in slug form.
const SAME_PERSON = {
  "donald-j-trump": "donald-trump",
  "donald-j-trump-jr": "donald-trump-jr",
  "john-n-kennedy": "john-kennedy",
  "dwayne-the-rock-johnson": "dwayne-johnson",
  "steven-bannon": "steve-bannon",
  "tim-waltz": "tim-walz",
  "rahm-emanual": "rahm-emanuel",
  "phill-murphy": "phil-murphy",
  "gregg-abbott": "greg-abbott",
  "s-huckabee-sanders": "sarah-huckabee-sanders",
  "sarah-sanders": "sarah-huckabee-sanders",
  "marjorie-greene": "marjorie-taylor-greene",
  "rfk-jr": "robert-f-kennedy-jr",
  "aoc": "alexandria-ocasio-cortez",
  "youngkin": "glenn-youngkin",
  "noem": "kristi-noem",
  "gregory-bovino": "greg-bovino",
  "john-neely-kennedy": "john-kennedy",
  "christ-cristie": "chris-christie",
};

export function slug(name) {
  const base = fold(name)
    .toLowerCase()
    .replace(/[.']/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    // "j-d-vance" and "jd-vance" are one person.
    .replace(/^([a-z])-([a-z])-/, "$1$2-");
  return SAME_PERSON[base] ?? base;
}

// Nicknames to legal first names, so a filing or voting record under a legal name still matches.
const LEGAL = {
  pete: ["peter"], josh: ["joshua"], mike: ["michael"], chris: ["christopher"], tim: ["timothy"], tom: ["thomas"], ron: ["ronald"], rick: ["richard"],
  greg: ["gregory"], jon: ["jonathan", "thomas"], andy: ["andrew"], don: ["donald"], doug: ["douglas"], wes: ["westley", "wesley"], ro: ["rohit"],
  ted: ["rafael", "edward"], jd: ["james"], rand: ["randal"], nikki: ["nimrata"], jb: ["jay"], beto: ["robert"], bernie: ["bernard"], tammy: ["ladda", "tamara"],
  steve: ["stephen"], jeff: ["jeffrey"], phil: ["philip"], debbie: ["deborah"], katie: ["katherine", "kathleen", "mary"], mitch: ["mitchell"], gina: ["regina"],
};
const SURNAME_END = (name) => fold(name).toLowerCase().replace(/[.,']/g, " ").replace(/\s+(jr|sr|ii|iii)\s*$/, "").trim().split(/\s+/).at(-1);

// Does a record like "VANCE, JAMES DAVID" or "OSSOFF, Thomas Jonathan (Jon)" belong to this person?
export function recordMatches(fullName, record) {
  const [lastPart = "", rest = ""] = fold(record).toLowerCase().split(",");
  const surname = SURNAME_END(fullName);
  const lastWords = lastPart.replace(/[.']/g, "").trim().split(/\s+/);
  if (lastWords.at(-1) !== surname && !lastPart.includes(surname)) return false;
  const isJr = /\bjr\b/.test(fold(fullName).toLowerCase());
  if (isJr !== /\bjr\b/.test(rest)) return false;
  const words = rest.replace(/[.()'"]/g, " ").split(/\s+/).filter((w) => w && !/^(mr|ms|mrs|dr|jr|sr)$/.test(w));
  const first = fold(fullName).toLowerCase().replace(/[.']/g, "").split(/\s+/)[0];
  return words.some((w) => w === first || (first.length >= 3 && w.startsWith(first)) || LEGAL[first]?.includes(w));
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Office plus surname ("Gov. Moore", "Sen. Kelly").
const OFFICE = "(?:Gov\\.|Governor|Sen\\.|Senator|Rep\\.|Representative|Secretary|Sec\\.|Vice President|VP|Vice-President|Mayor)";

// Other people and things that share a surname we match on.
const NOT_THEM = /\bWhite House\b|\bBen Shapiro\b|\bHaley Stevens\b|\bDe La Cruz\b|\bCruz Azul\b|\bPenelope Cruz\b|\bChristie's\b/g;

const RACE = /\b2028\b|presiden/i;

const surnameOf = (name) => fold(name).replace(/,?\s+(Jr\.?|Sr\.?|II|III)$/, "").split(" ").at(-1);
const firstOf = (name) => fold(name).replace(/\./g, "").split(" ")[0];

// The names a person is matched by, by one rule for everyone: their name, their Wikipedia
// title, and Wikidata's other names for them that have two or more words ("J. D. Vance",
// "Thomas Jonathan Ossoff") or are an all-capitals short form, and their initials where
// Wikipedia confirms them ("AOC").
export function namesFor(p) {
  const out = new Set([p.name]);
  if (p.wiki) out.add(p.wiki.replace(/\s*\([^)]*\)\s*$/, ""));
  for (const s of p.short ?? []) out.add(s);
  for (const a of p.aliases ?? []) {
    const t = a.trim();
    if (t.split(/\s+/).length >= 2 || /^[A-Z]{3,5}$/.test(t)) out.add(t);
  }
  return [...out].filter((x) => x.length >= 3);
}

// Returns a function from (title, text) to the ids of the people named. roster: [{ id, name,
// wiki, aliases }]. shared: other surnames in the news that aren't anyone followed (a barred
// former president, say), so a surname alone can't be pinned on someone followed.
// A person counts when:
//  - one of their names appears anywhere, or
//  - an office and their surname are in the headline ("Gov. Moore"), or
//  - their surname alone is in the headline, and their first name is somewhere in the item
//    or the item is about the race (it names 2028 or the presidency).
// Surnames shared by two people, and "Jr." names, need one of their names.
export function buildMatcher(roster, shared = []) {
  const count = new Map();
  for (const s of shared) count.set(s.toLowerCase(), 2);
  for (const p of roster) {
    const s = surnameOf(p.name).toLowerCase();
    count.set(s, (count.get(s) ?? 0) + 1);
  }
  const rules = roster.map((p) => {
    const surname = surnameOf(p.name);
    const own = count.get(surname.toLowerCase()) === 1 && !/\b(Jr\.?|Sr\.?|II|III)$/.test(p.name) && surname.length >= 3;
    const names = namesFor(p);
    return {
      id: p.id,
      full: new RegExp(`(?<![\\w-])(?:${names.map((m) => esc(fold(m))).join("|")})(?![\\w-])`, "i"),
      office: own ? new RegExp(`(?<![\\w-])${OFFICE}\\s+(?:[A-Z][a-z.]+\\s+)?${esc(surname)}(?![\\w-])`) : null,
      surname: own ? new RegExp(`(?<![\\w-])${esc(surname)}(?![\\w-])`) : null,
      first: own ? new RegExp(`(?<![\\w-])${esc(firstOf(p.name))}(?![\\w-])`, "i") : null,
    };
  });
  return (title, text = "") => {
    const t = fold(title).replace(NOT_THEM, "");
    const all = `${t} ${fold(text).replace(NOT_THEM, "")}`;
    const bare = all.replace(/\./g, "");
    const race = RACE.test(all);
    const found = [];
    for (const r of rules) {
      if (r.full.test(all) || r.office?.test(t) || (r.surname?.test(t) && (race || r.first.test(bare)))) found.push(r.id);
    }
    return found;
  };
}
