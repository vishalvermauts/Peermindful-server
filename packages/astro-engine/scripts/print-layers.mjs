// Prints the NATURE and SEASON layers for the five A45 birth dates (western_tropical_v0).
// Run after `pnpm build` in packages/astro-engine: node scripts/print-layers.mjs
// Consumer labels and seed titles come from the intelligence package build (relative path, monorepo only).
import { SwissEphemerisAdapter, PROFILES, computeNatal, computeNatureFactors, computeSeasons } from "../dist/index.js";
import { NATURE_THEMES, SEASON_MAPPING, natureThemesFor, seasonViewsFor } from "../../intelligence/dist/index.js";

const PEOPLE = [
  { name: "Tom", date: "1985-11-02", ianaTz: "Europe/London", timePrecision: "unknown" },
  { name: "Lena", date: "1978-07-30", ianaTz: "Europe/London", timePrecision: "unknown" },
  { name: "Asha", date: "1992-03-14", ianaTz: "Asia/Kolkata", timePrecision: "exact", localTime: "07:45", location: { latitudeDeg: 19.076, longitudeDeg: 72.8777 } },
  { name: "Synth1", date: "1971-09-23", ianaTz: "Europe/London", timePrecision: "unknown" },
  { name: "Synth2", date: "2001-04-10", ianaTz: "Europe/London", timePrecision: "exact", localTime: "12:00", location: { latitudeDeg: 51.5074, longitudeDeg: -0.1278 } },
];
const FROM = "2026-12-19";
const MONTHS = 12;
const settings = PROFILES.western_tropical_v0;
const adapter = new SwissEphemerisAdapter();

const boundarySets = new Map();
const runtimes = [];
for (const p of PEOPLE) {
  const { name, ...birth } = p;
  const natal = computeNatal(adapter, settings, birth);
  if (!natal.ok) throw new Error(`${name}: ${natal.error.code}`);
  const nature = computeNatureFactors(natal.value);
  const themes = natureThemesFor(nature, 6);
  console.log(`\n=== ${name} (${p.date}, ${p.timePrecision}) ===`);
  console.log("Nature (top 6):");
  for (const t of themes) console.log(`  - ${t.title}  [${t.lifeAreas.join(", ")}]`);
  const t0 = performance.now();
  const timeline = computeSeasons(adapter, settings, natal.value, FROM, MONTHS);
  const elapsed = performance.now() - t0;
  runtimes.push({ name, elapsed });
  if (!timeline.ok) throw new Error(`${name}: ${timeline.error.code}`);
  boundarySets.set(name, new Set(timeline.value.seasons.slice(1).map((x) => x.startDate)));
  const views = seasonViewsFor(timeline.value.seasons);
  console.log(`Seasons, ${FROM} for ${MONTHS} months (${views.length} seasons):`);
  for (const v of views) {
    console.log(`  ${v.label.padEnd(10)} ${v.startDate} to ${v.endDate} (${String(v.days).padStart(3)} d)  ${v.title}`);
  }
}

console.log("\nPairwise shared season boundaries (start dates, 12 months):");
const names = [...boundarySets.keys()];
for (let a = 0; a < names.length; a += 1) {
  for (let b = a + 1; b < names.length; b += 1) {
    const sa = boundarySets.get(names[a]);
    const sb = boundarySets.get(names[b]);
    const shared = [...sa].filter((d) => sb.has(d)).length;
    console.log(`  ${names[a]}-${names[b]}: ${shared}`);
  }
}
console.log("\nseasons runtime per person (ms, computeSeasons only, one run):");
for (const r of runtimes) console.log(`  ${r.name}: ${r.elapsed.toFixed(1)}`);
