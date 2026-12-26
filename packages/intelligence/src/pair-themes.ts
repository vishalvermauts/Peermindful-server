import type { PairFactors } from "@peermindful/astro-engine";
import type { LifeArea } from "./vocab.js";

/**
 * Plain-language dynamics for the PEOPLE feature (STEP 3b). The engine's pair layer produces internal factor ids (contacts
 * between two people's points, and element and modality balance). This module maps every id the engine can emit to a
 * plain title and body seed, and a kind: `ease` (what flows), `friction` (where you may differ) or `growth` (where you can
 * grow). Every seed is scanned by test/pair-themes.test.ts with the astrology-vocabulary validator, so no seed names a body,
 * an aspect, a sign or a chart. The factor ids themselves are internal and never reach a consumer.
 *
 * The seeds describe tendencies between two people. They never predict whether a relationship will last, succeed or end.
 */

export const DYNAMIC_KINDS = ["ease", "friction", "growth"] as const;
export type DynamicKind = (typeof DYNAMIC_KINDS)[number];

export interface PairTheme {
  /** Internal factor id produced by the engine's computePairFactors. */
  readonly id: string;
  readonly kind: DynamicKind;
  /** Short plain-language title seed, lower case, for example "identity and thinking blend easily". */
  readonly title: string;
  /** One or two sentence body seed. Hedged: "may", "can", "tend". */
  readonly body: string;
  readonly lifeAreas: readonly LifeArea[];
}

/** Plain nouns for each point. Used only inside the seed text, never as a factor id. */
const POINT_LABEL: Readonly<Record<string, string>> = {
  sun: "identity",
  moon: "emotional needs",
  venus: "affection",
  mars: "drive",
  mercury: "thinking",
};
// Alphabetical, because the engine writes each contact id with its two point names in sorted order.
const POINT_ORDER = ["mars", "mercury", "moon", "sun", "venus"] as const;
const ASPECT_ORDER = ["conjunction", "sextile", "trine", "square", "opposition"] as const;

interface AspectSeed {
  readonly kind: DynamicKind;
  readonly title: (a: string, b: string) => string;
  readonly body: (a: string, b: string) => string;
  readonly sameTitle: (a: string) => string;
  readonly sameBody: (a: string) => string;
  readonly lifeAreas: readonly LifeArea[];
}

const cap = (s: string): string => (s.length === 0 ? s : `${s[0]!.toUpperCase()}${s.slice(1)}`);

const ASPECT_SEED: Readonly<Record<(typeof ASPECT_ORDER)[number], AspectSeed>> = {
  conjunction: {
    kind: "ease",
    title: (a, b) => `${a} and ${b} blend easily`,
    body: (a, b) => `You may have a strong common focus on ${a} and ${b}, so agreeing on what matters can come naturally.`,
    sameTitle: (a) => `you both bring ${a} to the table`,
    sameBody: (a) => `You may both lean on ${a} in similar ways, which can make you feel understood by each other.`,
    lifeAreas: ["relationships", "growth"],
  },
  sextile: {
    kind: "ease",
    title: (a, b) => `${a} and ${b} open doors for each other`,
    body: (a, b) => `${cap(a)} and ${b} may offer each other easy openings, so ideas and support can move between you without much effort.`,
    sameTitle: (a) => `you open doors for each other through ${a}`,
    sameBody: (a) => `You may encourage each other through ${a}, and support may arrive without much effort.`,
    lifeAreas: ["relationships", "career"],
  },
  trine: {
    kind: "ease",
    title: (a, b) => `${a} and ${b} feed each other easily`,
    body: (a, b) => `${cap(a)} and ${b} may flow together with little friction, which can make everyday teamwork feel natural.`,
    sameTitle: (a) => `you both find ease in ${a}`,
    sameBody: (a) => `${cap(a)} may come easily to each of you, which can make cooperation feel natural.`,
    lifeAreas: ["relationships", "wellbeing"],
  },
  square: {
    kind: "growth",
    title: (a, b) => `${a} and ${b} pull in different directions`,
    body: (a, b) => `${cap(a)} and ${b} may push against each other at times, which can feel uncomfortable but may also help you both grow.`,
    sameTitle: (a) => `you each push on ${a} differently`,
    sameBody: (a) => `You may handle ${a} in different ways, which can cause friction but may also teach each of you something new.`,
    lifeAreas: ["growth", "relationships"],
  },
  opposition: {
    kind: "friction",
    title: (a, b) => `${a} and ${b} may take opposite sides`,
    body: (a, b) => `${cap(a)} and ${b} may lead you to different views, so it can help to agree in advance how much room each of you needs.`,
    sameTitle: (a) => `you may disagree about ${a}`,
    sameBody: (a) => `You may see ${a} differently, so talking about what each of you needs can prevent misunderstandings.`,
    lifeAreas: ["relationships", "wellbeing"],
  },
};

const BALANCE_THEMES: readonly PairTheme[] = [
  { id: "balance.element.shared.fire", kind: "ease", title: "you both lean toward action", body: "You may both like to start things and see visible progress, which can make momentum easy to build.", lifeAreas: ["career", "growth"] },
  { id: "balance.element.shared.earth", kind: "ease", title: "you both value steady progress", body: "You may both trust practical steps and proven ways of working, which can make planning feel easy.", lifeAreas: ["career", "wellbeing"] },
  { id: "balance.element.shared.air", kind: "ease", title: "you both enjoy ideas and conversation", body: "You may both learn by talking things through, so exploring options together can come naturally.", lifeAreas: ["growth", "relationships"] },
  { id: "balance.element.shared.water", kind: "ease", title: "you both read feelings closely", body: "You may both notice how things feel, which can make you attentive to each other.", lifeAreas: ["relationships", "wellbeing"] },
  { id: "balance.element.contrast", kind: "growth", title: "you approach things from different angles", body: "You may weigh things in different ways, which can widen what you see together if you let each other lead at times.", lifeAreas: ["growth", "relationships"] },
  { id: "balance.modality.shared.cardinal", kind: "ease", title: "you both like to start change", body: "You may both enjoy getting new plans moving, so beginnings can feel easy to take on together.", lifeAreas: ["career", "growth"] },
  { id: "balance.modality.shared.fixed", kind: "ease", title: "you both hold steady once committed", body: "You may both stay with a choice once it is made, which can give your plans a reliable base.", lifeAreas: ["career", "wellbeing"] },
  { id: "balance.modality.shared.mutable", kind: "ease", title: "you both adapt as plans change", body: "You may both adjust well when things shift, which can keep you flexible together.", lifeAreas: ["growth", "relationships"] },
  { id: "balance.modality.contrast", kind: "growth", title: "you may pace change differently", body: "You may move at different speeds when plans change, so agreeing on timing can help.", lifeAreas: ["career", "relationships"] },
];

function contactThemes(): PairTheme[] {
  const out: PairTheme[] = [];
  for (let i = 0; i < POINT_ORDER.length; i += 1) {
    for (let j = i; j < POINT_ORDER.length; j += 1) {
      const x = POINT_ORDER[i] as (typeof POINT_ORDER)[number];
      const y = POINT_ORDER[j] as (typeof POINT_ORDER)[number];
      for (const aspect of ASPECT_ORDER) {
        const seed = ASPECT_SEED[aspect];
        const id = `contact.${x}-${y}.${aspect}`;
        const a = POINT_LABEL[x] as string;
        const b = POINT_LABEL[y] as string;
        const same = x === y;
        out.push({
          id,
          kind: seed.kind,
          title: same ? seed.sameTitle(a) : seed.title(a, b),
          body: same ? seed.sameBody(a) : seed.body(a, b),
          lifeAreas: seed.lifeAreas,
        });
      }
    }
  }
  return out;
}

/** Every factor id the pair layer can emit, mapped to its seed. Coverage is asserted by the tests. */
export const PAIR_THEMES: readonly PairTheme[] = [...contactThemes(), ...BALANCE_THEMES];

const PAIR_THEME_BY_ID: ReadonlyMap<string, PairTheme> = new Map(PAIR_THEMES.map((t) => [t.id, t]));

export interface PairDynamic extends PairTheme {
  /** Engine weight in [0, 1]; higher means a closer or more pronounced relation. */
  readonly weight: number;
}

/**
 * The dynamics to show: up to `count` ranked by the engine weight, with the best of each kind included first when the
 * pair has one (so the list mixes ease, friction and growth). Deterministic. Factors without a seed are skipped; the
 * coverage test makes sure none is missing for the ids the engine emits.
 */
export function pairDynamicsFor(pair: PairFactors, count = 5): PairDynamic[] {
  const ranked: PairDynamic[] = [];
  for (const f of pair.factors) {
    const theme = PAIR_THEME_BY_ID.get(f.id);
    if (theme !== undefined) ranked.push({ ...theme, weight: f.weight });
  }
  const chosen = new Map<string, PairDynamic>();
  for (const kind of DYNAMIC_KINDS) {
    const best = ranked.find((d) => d.kind === kind);
    if (best !== undefined) chosen.set(best.id, best);
  }
  for (const d of ranked) {
    if (chosen.size >= count) break;
    chosen.set(d.id, d);
  }
  return [...chosen.values()].sort((x, y) => y.weight - x.weight || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
}
