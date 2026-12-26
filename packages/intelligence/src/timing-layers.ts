import type { NatureFactors, Season, SeasonNatalPoint } from "@peermindful/astro-engine";
import type { LifeArea } from "./vocab.js";
import { SEASON_TITLES } from "./season-titles.js";
import { NATURE_AXES, NATURE_TENSIONS, NATURE_THEMES, type NatureAxis, type NatureTheme } from "./nature-catalogue.js";

export * from "./nature-catalogue.js";
export * from "./season-titles.js";

const SEASON_NATAL_ORDER: readonly string[] = ["sun", "moon", "mercury", "venus", "mars", "jupiter", "saturn", "node", "chiron", "ascendant", "descendant", "midheaven", "ic", "vertex"];

/**
 * Plain-language layers for the NATURE and SEASON outputs of the astro-engine (DEC-070 direction, rule 16).
 *
 * The engine speaks in internal ids (factor ids such as "sun.fire", season keys such as "jupiter:harmonious").
 * This module maps those ids to consumer labels, theme ids and plain-language seeds. Every seed here is scanned by
 * test/timing-layers.test.ts with the astrology-vocabulary validator, so none of these strings may name a body, sign,
 * aspect, chart or tradition. The ids themselves are internal and never shown.
 *
 * Seeds are drafts for editorial review (no approved copy yet). They describe tendencies and invite reflection; they
 * never state a trait as a fact or promise an outcome.
 */

export const LABELS = ["Preparing", "Building", "Pausing", "Clearing", "Steady"] as const;
export type SeasonLabel = (typeof LABELS)[number];

const NATURE_BY_ID: ReadonlyMap<string, NatureTheme> = new Map(NATURE_THEMES.map((t) => [t.id, t]));

export interface NatureView {
  readonly id: string;
  readonly weight: number;
  readonly title: string;
  readonly description: string;
  readonly lifeAreas: readonly LifeArea[];
}

/**
 * The top `count` nature themes, ranked by the engine's weight. Factors with no seed are skipped (none exist today; the
 * test asserts full coverage). Deterministic: the same natal factors always give the same list.
 *
 * The list never contradicts itself: when a trait is opposed to one already chosen (`NATURE_AXES`), the chosen one is
 * replaced in its place by that axis's tension trait, and later traits on the same axis are left out.
 *
 * The engine sends a share for every element and modality present, but their seeds say the quality "stands out", which
 * is only true of the largest share (an equal largest counts). A smaller share is never shown: with few other traits it
 * used to fill a slot and contradict the leading one ("a strong pull toward stability" and "toward ideas", A61 check).
 */
export function natureThemesFor(nature: NatureFactors, count = 6): NatureView[] {
  const largest = new Map<string, number>();
  for (const f of nature.factors) {
    const group = f.id.startsWith("element.") ? "element" : f.id.startsWith("modality.") ? "modality" : null;
    if (group !== null) largest.set(group, Math.max(largest.get(group) ?? 0, f.weight));
  }
  const chosen: { theme: NatureTheme; weight: number }[] = [];
  const resolved = new Set<NatureAxis>();
  for (const f of nature.factors) {
    if (chosen.length === count) break;
    const group = f.id.startsWith("element.") ? "element" : f.id.startsWith("modality.") ? "modality" : null;
    if (group !== null && f.weight < (largest.get(group) ?? 0)) continue;
    const seed = NATURE_BY_ID.get(f.id);
    if (seed === undefined) continue;
    const axis = axisOf(seed);
    if (axis !== undefined) {
      if (resolved.has(axis)) continue;
      const opposed = chosen.findIndex((c) => axisOf(c.theme) === axis && c.theme.pole !== seed.pole);
      if (opposed >= 0) {
        chosen[opposed] = { theme: NATURE_TENSIONS[axis], weight: (chosen[opposed] as { weight: number }).weight };
        // Any other trait already chosen on this axis is covered by the tension trait.
        for (let i = chosen.length - 1; i > opposed; i -= 1) if (axisOf((chosen[i] as { theme: NatureTheme }).theme) === axis) chosen.splice(i, 1);
        resolved.add(axis);
        continue;
      }
    }
    chosen.push({ theme: seed, weight: f.weight });
  }
  return chosen.map(({ theme, weight }) => ({ id: theme.id, weight, title: theme.title, description: theme.description, lifeAreas: theme.lifeAreas }));
}

function axisOf(theme: NatureTheme): NatureAxis | undefined {
  return (Object.keys(NATURE_AXES) as NatureAxis[]).find((a) => (NATURE_AXES[a] as readonly string[]).includes(theme.pole ?? ""));
}

export interface SeasonTheme {
  readonly id: string;
  readonly label: SeasonLabel;
  readonly title: string;
  readonly description: string;
  readonly lifeAreas: readonly LifeArea[];
}

/**
 * Season mapping. Key: `${body}:${nature}` from the engine's contact season. Aspect nature is blending (conjunction),
 * harmonious (trine) or challenging (square, opposition). Each row is one label, one theme id and its seeds.
 */
export const SEASON_MAPPING: Readonly<Record<string, SeasonTheme>> = {
  "jupiter:harmonious": { id: "season.opening_doors", label: "Building", title: "doors are easier to open", description: "Chances to grow or try something new tend to appear now. A good window to take a first step.", lifeAreas: ["growth", "career"] },
  "jupiter:challenging": { id: "season.check_the_plan", label: "Preparing", title: "check the plan before promising more", description: "Ambition runs high in this stretch. Check your plans and commitments before saying yes to more.", lifeAreas: ["career", "finance_reflection"] },
  "jupiter:blending": { id: "season.new_chapter", label: "Preparing", title: "a new chapter is taking shape", description: "Something new is starting to form. Gather what you need before it becomes obvious to everyone else.", lifeAreas: ["growth", "career"] },
  "saturn:harmonious": { id: "season.steady_structure", label: "Building", title: "steady structure is paying off", description: "Slow, disciplined work tends to show results now. Good for finishing what you have started.", lifeAreas: ["career", "wellbeing"] },
  "saturn:challenging": { id: "season.honest_review", label: "Clearing", title: "time to look at what is not working", description: "Responsibilities and limits feel heavier now. A good stretch for an honest review of your commitments.", lifeAreas: ["career", "wellbeing"] },
  "saturn:blending": { id: "season.laying_foundations", label: "Preparing", title: "laying the foundations", description: "A focused stretch for setting up the groundwork that later steps will rest on.", lifeAreas: ["career", "growth"] },
  "uranus:harmonious": { id: "season.change_welcome", label: "Building", title: "change feels welcome", description: "Sudden ideas and new options tend to come up. Try a small change while it still feels easy.", lifeAreas: ["growth", "creativity"] },
  "uranus:challenging": { id: "season.loosen_routines", label: "Clearing", title: "old routines may need shaking up", description: "Plans can shift quickly in this stretch. Good for letting go of habits that have stopped working.", lifeAreas: ["wellbeing", "growth"] },
  "uranus:blending": { id: "season.change_forming", label: "Preparing", title: "a change is taking shape", description: "Something is shifting in the background. Stay open and notice what keeps coming back to you.", lifeAreas: ["growth"] },
  "neptune:harmonious": { id: "season.softer_imagination", label: "Pausing", title: "a softer stretch for imagination", description: "Creative and reflective moods come more easily. Leave space for art, music or quiet thinking.", lifeAreas: ["creativity", "wellbeing"] },
  "neptune:challenging": { id: "season.foggy_edges", label: "Pausing", title: "clarity may come and go", description: "Details can feel blurry in this stretch. Slow down on decisions that carry long-term costs.", lifeAreas: ["finance_reflection", "wellbeing"] },
  "neptune:blending": { id: "season.sensitive_stretch", label: "Pausing", title: "sensitivity runs high", description: "Emotions may be close to the surface. Protect some quiet time and go gently with yourself.", lifeAreas: ["wellbeing"] },
  "pluto:harmonious": { id: "season.deep_work", label: "Building", title: "deep work can move forward", description: "A good stretch for focused, committed effort on something that matters to you.", lifeAreas: ["career", "growth"] },
  "pluto:challenging": { id: "season.clear_out", label: "Clearing", title: "clear out what has run its course", description: "A stretch for letting go of commitments or habits that drain you.", lifeAreas: ["relationships", "wellbeing"] },
  "pluto:blending": { id: "season.transformation", label: "Clearing", title: "something is changing its shape", description: "An important part of your life is shifting. Take time to decide what to keep.", lifeAreas: ["growth", "relationships"] },
  "chiron:harmonious": { id: "season.mending", label: "Building", title: "a good stretch for mending", description: "Repairing what was hurt, in you or between people, may come more easily now.", lifeAreas: ["wellbeing", "relationships"] },
  "chiron:challenging": { id: "season.old_worry", label: "Clearing", title: "an old worry comes up to be faced", description: "A doubt you have carried for a while may surface in this stretch. Facing it in small steps tends to help more than avoiding it.", lifeAreas: ["wellbeing", "growth"] },
  "chiron:blending": { id: "season.tender_spot", label: "Pausing", title: "an old sore spot asks for care", description: "Something that has hurt before may feel tender again. It may help to look after it gently rather than push past it.", lifeAreas: ["wellbeing", "growth"] },
  "node:harmonious": { id: "season.clearer_course", label: "Building", title: "your course feels clearer", description: "The way you want to grow may feel easier to follow now. A good time to take a step in that direction.", lifeAreas: ["growth", "career"] },
  "node:challenging": { id: "season.old_and_new", label: "Clearing", title: "time to choose between old and new", description: "Old habits and familiar roles may pull at you in this stretch. A good time to decide which ones still fit.", lifeAreas: ["growth", "relationships"] },
  "node:blending": { id: "season.new_direction", label: "Preparing", title: "a new direction is opening", description: "Chances that point toward where you want to grow may show up more often. Notice which ones keep coming back.", lifeAreas: ["growth", "career"] },
  "progressed_moon:harmonious": { id: "season.settling_in", label: "Building", title: "settling into what you need", description: "What helps you feel at ease may be easier to find now. Let yourself enjoy it.", lifeAreas: ["wellbeing"] },
  "progressed_moon:challenging": { id: "season.needs_shifting", label: "Pausing", title: "old comforts may not fit", description: "Something that used to settle you may feel less right now. Notice what you reach for and whether it still helps.", lifeAreas: ["wellbeing", "relationships"] },
  "progressed_moon:blending": { id: "season.inner_chapter", label: "Pausing", title: "what you need is changing", description: "What helps you feel settled may be shifting. Give yourself time to notice what feels like home now.", lifeAreas: ["wellbeing", "relationships"] },
};

/** Quiet stretches: no slow contact is active. */
export const STEADY_SEASON: SeasonTheme = {
  id: "season.steady",
  label: "Steady",
  title: "a steady stretch",
  description: "No major shifts are shaping this period. A good time for routines and small, regular steps.",
  lifeAreas: ["wellbeing"],
};

/** Wording for quiet stretches, so one timeline does not repeat itself (KI-064). Same theme id, different angle. */
export const STEADY_SEASONS: readonly SeasonTheme[] = [
  STEADY_SEASON,
  { ...STEADY_SEASON, title: "room to keep your own pace", description: "Nothing large is pressing on this period. It may suit looking after the basics and enjoying what already works." },
  { ...STEADY_SEASON, title: "a quiet spell for follow-through", description: "This period looks even and calm. It could be a good time to finish small things you have left open." },
  { ...STEADY_SEASON, title: "space to practise what helps", description: "The pace may feel ordinary in a useful way. One habit worth keeping might take root if you repeat it." },
  { ...STEADY_SEASON, title: "a calm spell to notice things", description: "No single theme stands out here. You might use the room to notice what gives you energy and what takes it." },
  { ...STEADY_SEASON, title: "an unhurried spell for upkeep", description: "This could be a low-key period. Tidying, resting and catching up with people may be time well spent." },
];

/**
 * What tells two seasons of the same kind apart: the part of the person's life the contact touches. `title` is appended to
 * the season title; `sentence` follows the description on the outlook only (the Today reply has a word budget).
 */
export const SEASON_FOCUS: Readonly<Record<SeasonNatalPoint, { readonly title: string; readonly sentence: string }>> = {
  sun: { title: "in your own direction", sentence: "You might notice it most in what you want for yourself." },
  moon: { title: "at home", sentence: "You might notice it most at home and in your daily habits." },
  mercury: { title: "in conversation", sentence: "You might notice it most in how you think and talk things through." },
  venus: { title: "with people close to you", sentence: "You might notice it most with the people you care about." },
  mars: { title: "in your daily effort", sentence: "You might notice it most in how you spend your energy." },
  jupiter: { title: "in what you hope to grow", sentence: "You might notice it most in your plans and in what you hope to grow." },
  saturn: { title: "in your long-term commitments", sentence: "You might notice it most in your responsibilities and the plans you have made for the long run." },
  node: { title: "in what you want next", sentence: "You might notice it most in which way you want your life to head." },
  chiron: { title: "around an old sore spot", sentence: "You might notice it most around an old worry, and in what helps it ease." },
  ascendant: { title: "in how you come across", sentence: "You might notice it most in how you show up and how you start things." },
  descendant: { title: "in your closest partnerships", sentence: "You might notice it most in one-to-one relationships, at work or at home." },
  midheaven: { title: "in your work and public life", sentence: "You might notice it most in your work and the direction you are known for." },
  ic: { title: "at home and in your roots", sentence: "You might notice it most at home, with family and in where you feel you belong." },
  vertex: { title: "in who you meet", sentence: "You might notice it most in people and chances that seem to arrive on their own." },
};

/** At most this many other cycles are first listed with any one stretch. */
export const SEASON_ALSO_SHOWN = 2;

/** Another cycle in play during a season (KI-068): its label, plain title and its own dates (first entry to last exit). */
export interface SeasonAlsoView {
  readonly label: SeasonLabel;
  readonly title: string;
  readonly startDate: string;
  readonly endDate: string;
}

export interface SeasonView {
  readonly startDate: string;
  readonly endDate: string;
  readonly days: number;
  readonly kind: Season["kind"];
  readonly label: SeasonLabel;
  readonly themeId: string;
  readonly title: string;
  readonly description: string;
  readonly lifeAreas: readonly LifeArea[];
  /** Extra sentence for a contact season, naming where it may show. */
  readonly focus?: string;
  /** Other cycles in play during this season, most significant first. Empty for a quiet season. */
  readonly also: readonly SeasonAlsoView[];
  /**
   * First day of the longer cycle behind a contact season, when it began at least SINCE_MIN_DAYS before the season did and
   * the computation saw it begin. Absent otherwise, and in caches written before it existed.
   */
  readonly since?: string;
  /** Every exact day of that cycle, in order. Empty or absent for a quiet season. */
  readonly strongest?: readonly string[];
}

/** A cycle that began this many days or more before its season is "building since" then, not new (debate, A61). */
export const SINCE_MIN_DAYS = 30;

/**
 * Consumer view of the engine's season timeline. Throws on an unmapped contact so a missing mapping cannot pass silently.
 *
 * Every title in one timeline is different, stretches and other cycles alike. A cycle is listed once: not again beside a
 * later stretch it also runs through, and not beside a stretch when it is the one driving it.
 */
export function seasonViewsFor(seasons: readonly Season[]): SeasonView[] {
  const used = new Set<string>();
  const worded = seasons.map((s) => {
    const wording = wordingFor(s, used);
    used.add(wording.title);
    return { s, ...wording };
  });
  const listed = new Set<string>();
  for (const s of seasons) if (s.kind === "contact") listed.add(cycleKey(s.body, s.nature, s.natalPoint, s.entryDate));
  return worded.map(({ s, theme, title, focus }) => ({
    startDate: s.startDate,
    endDate: s.endDate,
    days: s.days,
    kind: s.kind,
    label: theme.label,
    themeId: theme.id,
    title,
    description: theme.description,
    lifeAreas: theme.lifeAreas,
    ...(focus === undefined ? {} : { focus }),
    also: alsoViews(s.also, listed, used),
    ...sinceOf(s),
    strongest: s.kind === "contact" ? s.exactDates : [],
  }));
}

const cycleKey = (body: string | null, nature: string | null, point: string | null, entry: string | null): string => `${body}:${nature}:${point}:${entry}`;

/** The first title of the theme not used yet, starting at a place set by where the cycle falls and how often it has come round. */
function freeTitle(key: string, point: string | null, repeat: number, used: ReadonlySet<string>): string | undefined {
  const titles = SEASON_TITLES[key] ?? [];
  const from = Math.max(0, SEASON_NATAL_ORDER.indexOf(point ?? "")) + repeat;
  return titles.map((_, i) => titles[(from + i) % titles.length] as string).find((t) => !used.has(t));
}

/** Up to SEASON_ALSO_SHOWN cycles not listed before, each with its own title. */
function alsoViews(cycles: Season["also"], listed: Set<string>, used: Set<string>): SeasonAlsoView[] {
  const out: SeasonAlsoView[] = [];
  for (const c of cycles) {
    if (out.length === SEASON_ALSO_SHOWN) break;
    const key = cycleKey(c.body, c.nature, c.natalPoint, c.entryDate);
    if (listed.has(key)) continue;
    const theme = SEASON_MAPPING[`${c.body}:${c.nature}`];
    if (theme === undefined) throw new RangeError(`no season mapping for ${c.body}:${c.nature}`);
    const title = freeTitle(`${c.body}:${c.nature}`, c.natalPoint, 0, used);
    if (title === undefined) continue;
    listed.add(key);
    used.add(title);
    out.push({ label: theme.label, title, startDate: c.entryDate, endDate: c.exitDate });
  }
  return out;
}

function sinceOf(s: Season): { since?: string } {
  if (s.kind !== "contact" || s.entryDate === null || s.windowOpenAtStart) return {};
  const lead = (Date.parse(`${s.startDate}T00:00:00Z`) - Date.parse(`${s.entryDate}T00:00:00Z`)) / 86_400_000;
  return lead >= SINCE_MIN_DAYS ? { since: s.entryDate } : {};
}

/**
 * Title and copy for one season. The first choice follows the engine's `repeat` count, which does not change as the days
 * pass; a choice already used in this timeline moves to the next one.
 */
function wordingFor(s: Season, used: ReadonlySet<string>): { theme: SeasonTheme; title: string; focus?: string } {
  if (s.kind === "quiet") {
    const at = (i: number): SeasonTheme => STEADY_SEASONS[(s.repeat + i) % STEADY_SEASONS.length] as SeasonTheme;
    let i = 0;
    while (i < STEADY_SEASONS.length - 1 && used.has(at(i).title)) i += 1;
    return { theme: at(i), title: at(i).title };
  }
  const theme = mappingFor(s);
  const focus = s.natalPoint === null ? undefined : SEASON_FOCUS[s.natalPoint as keyof typeof SEASON_FOCUS];
  // A year holds fewer cycles of one theme than it has titles; the fallback only keeps the type total.
  const title = freeTitle(`${s.body}:${s.nature}`, s.natalPoint, s.repeat, used) ?? theme.title;
  return { theme, title, ...(focus === undefined ? {} : { focus: focus.sentence }) };
}

function mappingFor(s: Season): SeasonTheme {
  if (s.body === null || s.nature === null) throw new RangeError("contact season without body or nature");
  const theme = SEASON_MAPPING[`${s.body}:${s.nature}`];
  if (theme === undefined) throw new RangeError(`no season mapping for ${s.body}:${s.nature}`);
  return theme;
}
