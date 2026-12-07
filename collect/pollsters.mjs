// How much a poll counts, by who ran it: 538's final published pollster grades, mapped to a
// fixed weight. The table never changes (538 closed in 2025), so neither do the weights.
//   weight = 0.25 + 0.25 * grade   (grade 3.0 -> 1.0, 2.0 -> 0.75, 1.0 -> 0.5, 0.5 -> 0.375)
// A pollster 538 never graded counts as grade 1.0. Sponsored or internal polls are halved
// separately, where the poll itself says so.
import { readFileSync } from "node:fs";

export const UNRATED_GRADE = 1;
export const gradeWeight = (grade) => 0.25 + 0.25 * grade;

const norm = (s) =>
  s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ").replace(/\b(the|inc|llc|co)\b/g, " ").replace(/\s+/g, " ").trim();

// The names our sources use for firms 538 lists under another name. Spelling only: a firm
// 538 never graded is not given someone else's grade.
const ALIASES = {
  "atlas intel": "AtlasIntel",
  "harvard harris": "Harris Insights & Analytics",
  "harvard caps harris": "Harris Insights & Analytics",
  "harrisx harris": "Harris Insights & Analytics",
  "harrisx harris poll": "Harris Insights & Analytics",
  "harrisx": "Harris Insights & Analytics",
  "zogby": "Zogby Analytics",
  "saint anselm college": "Saint Anselm College Survey Center",
  "university of new hampshire": "University of New Hampshire Survey Center",
  "umass lowell": "University of Massachusetts Lowell Center for Public Opinion",
  "i and i tipp": "TIPP Insights",
  "leger360": "Leger",
  "mclauglin and associates": "McLaughlin & Associates",
  "jl partners": "J.L. Partners",
  "siena nyt": "The New York Times/Siena College",
  "new york times siena": "The New York Times/Siena College",
  "noble predictive insight": "Noble Predictive Insights",
  "wick io": "Wick",
  "uc berkeley igs": "University of California Berkeley Institute of Governmental Studies",
};

const table = new Map();
for (const line of readFileSync(new URL("../data/pollster_ratings.tsv", import.meta.url), "utf8").split("\n")) {
  if (!line || line.startsWith("#")) continue;
  const [name, grade] = line.split("\t");
  table.set(norm(name), { name, grade: +grade });
}

const lookup = (name) => table.get(norm(name)) ?? (ALIASES[norm(name)] ? table.get(norm(ALIASES[norm(name)])) : null);

const memo = new Map();
// { grade, rated, weight } for a pollster as a source writes it. "Firm/Sponsor" and
// "Sponsor/Firm" are tried part by part.
export function pollsterRating(pollster) {
  const key = pollster ?? "";
  if (memo.has(key)) return memo.get(key);
  let hit = lookup(key);
  if (!hit) for (const part of key.split(/\s*\/\s*|\s+for\s+|\s+[–-]\s+/)) if ((hit = lookup(part))) break;
  const grade = hit ? hit.grade : UNRATED_GRADE;
  const out = { grade, rated: Boolean(hit), weight: gradeWeight(grade) };
  memo.set(key, out);
  return out;
}
