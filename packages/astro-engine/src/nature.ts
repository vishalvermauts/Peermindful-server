import { segment30 } from "./angles.js";
import type { NatalFactors } from "./natal.js";

/**
 * NATURE layer (DEC-070 direction): stable traits that come from birth data alone and do not change from day to day.
 *
 * Inputs are the natal factors already computed for the profile. The layer reads sign placements of the luminaries and
 * personal bodies, and the ascendant only when birth time is exact. Nothing here is interpreted: the output is a weighted
 * list of internal factor ids that the intelligence layer maps to plain-language trait seeds (`NATURE_THEMES`). No
 * astrology vocabulary leaves this module. The ids:
 *  - "<sun|moon|ascendant>.s<0-11>": the twelve-way placement of the three points that say most about a person;
 *  - "<mercury|venus|mars>.<element>": the four-way layer for the other personal bodies;
 *  - "element.<e>" and "modality.<m>": shares across all usable points. They carry the picture when a twelve-way
 *    placement is not certain (no birth time or place);
 *  - "pair.sun-moon.<element>-<element>": a combination, only when both are certain and the elements agree or support
 *    each other (opposed combinations are resolved by the catalogue's tension traits instead);
 *  - "link.<point>.<partner>" (below).
 *
 * Links (KI-069): a personal point in a close or tense contact (0, 90 or 180 degrees) with Saturn, Uranus or Pluto, and
 * the Sun and Moon in a tense contact (90 or 180 degrees), within `NATURE_LINK_ORB_DEG` after adding half of each body's
 * movement over an unknown-time birth day. With exact birth time, one of those slow bodies within
 * `NATURE_ASCENDANT_ORB_DEG` of the ascendant is a link too, and then replaces the plainer "ascendant.<element>" trait.
 * Only the `NATURE_LINK_MAX` tightest links (by orb as a share of its limit) are kept; they carry the sharper, more
 * individual traits that the element of each placement alone cannot.
 *
 * Precision (rule 16 item 8): a point is used only when its position is usable without the birth time. With unknown
 * birth time the Moon is excluded (it moves about 13 degrees a day), the ascendant is excluded, and any body that
 * changes sign during the birth day is excluded. The result lists what was excluded so callers can be honest about it.
 */

export type Element = "fire" | "earth" | "air" | "water";
export type Modality = "cardinal" | "fixed" | "mutable";

const ELEMENTS: readonly Element[] = ["fire", "earth", "air", "water"];
const MODALITIES: readonly Modality[] = ["cardinal", "fixed", "mutable"];

/** Points that get a twelve-way trait; the others get the four-way element trait. */
const TWELVE_WAY_POINTS: readonly NaturePointId[] = ["sun", "moon", "ascendant"];
/** Sun and Moon element pairs with a combined trait, each written in `ELEMENTS` order. */
export const NATURE_SUN_MOON_PAIRS = ["fire-fire", "earth-earth", "air-air", "water-water", "fire-air", "earth-water"] as const;
/** Above the Mercury, Venus and Mars traits, below the three twelve-way traits. */
const PAIR_WEIGHT = 0.75;

/** Emphasis weight per natal point. Luminaries weigh most; the ascendant needs exact birth time and weighs less than the Sun. */
export const NATURE_POINT_WEIGHTS = {
  sun: 1.0,
  moon: 0.9,
  mars: 0.7,
  mercury: 0.6,
  venus: 0.6,
  ascendant: 0.8,
} as const;
export type NaturePointId = keyof typeof NATURE_POINT_WEIGHTS;

/** Slow bodies whose close or tense contacts with a personal point make a link trait. */
export const NATURE_LINK_PARTNERS = ["saturn", "uranus", "pluto"] as const;
export type NatureLinkPartner = (typeof NATURE_LINK_PARTNERS)[number];
/** Widest orb for a link, in degrees, after the unknown-time allowance. */
export const NATURE_LINK_ORB_DEG = 3;
/** Widest distance, in degrees, of a slow body from the ascendant for an ascendant link (exact birth time only). */
export const NATURE_ASCENDANT_ORB_DEG = 8;
/** At most this many links are kept, the tightest first. */
export const NATURE_LINK_MAX = 2;
/** A link's weight runs from this (exact) down by 0.1 at the widest orb: above every point but the Sun. */
const LINK_WEIGHT_EXACT = 0.95;
const LINK_POINTS: readonly Exclude<NaturePointId, "ascendant">[] = ["sun", "moon", "mercury", "venus", "mars"];

export interface NatureFactor {
  /** Internal id, for example "sun.s4", "mars.fire", "element.water" or "modality.fixed". Never shown to consumers. */
  readonly id: string;
  /** Emphasis weight. Point factors carry the point weight; element and modality factors carry their share of the total. */
  readonly weight: number;
  /** Points that contributed to this factor. */
  readonly sources: readonly NaturePointId[];
}

export interface NatureFactors {
  readonly profileId: string;
  readonly timePrecision: NatalFactors["timePrecision"];
  /** Sorted by weight (highest first), then by id. Deterministic for the same natal factors. */
  readonly factors: readonly NatureFactor[];
  /** Points left out because they are not usable at this birth-time precision. */
  readonly excluded: readonly { readonly point: NaturePointId; readonly reason: "time_unknown" | "sign_changes_on_birth_day" }[];
}

interface Point {
  readonly id: NaturePointId;
  readonly longitudeDeg: number;
  readonly weight: number;
}

function elementOf(signIndex: number): Element {
  return ELEMENTS[signIndex % 4] as Element;
}

function modalityOf(signIndex: number): Modality {
  return MODALITIES[signIndex % 3] as Modality;
}

export function computeNatureFactors(natal: NatalFactors): NatureFactors {
  const points: Point[] = [];
  const excluded: { point: NaturePointId; reason: "time_unknown" | "sign_changes_on_birth_day" }[] = [];

  for (const body of natal.bodies) {
    if (!isNaturePoint(body.body)) continue;
    if (!body.usable) {
      excluded.push({ point: body.body, reason: "time_unknown" });
      continue;
    }
    if (body.signIndex === null) {
      excluded.push({ point: body.body, reason: "sign_changes_on_birth_day" });
      continue;
    }
    points.push({ id: body.body, longitudeDeg: body.longitudeDeg, weight: NATURE_POINT_WEIGHTS[body.body] });
  }
  if (natal.angles !== null) {
    points.push({ id: "ascendant", longitudeDeg: natal.angles.ascendantDeg, weight: NATURE_POINT_WEIGHTS.ascendant });
  } else {
    excluded.push({ point: "ascendant", reason: "time_unknown" });
  }

  const factors: NatureFactor[] = [];
  const total = points.reduce((sum, p) => sum + p.weight, 0);
  const elementWeight = new Map<Element, number>();
  const modalityWeight = new Map<Modality, number>();
  const elementSources = new Map<Element, NaturePointId[]>();
  const modalitySources = new Map<Modality, NaturePointId[]>();

  for (const p of points) {
    const sign = segment30(p.longitudeDeg);
    const element = elementOf(sign);
    const modality = modalityOf(sign);
    factors.push({ id: `${p.id}.${TWELVE_WAY_POINTS.includes(p.id) ? `s${sign}` : element}`, weight: p.weight, sources: [p.id] });
    elementWeight.set(element, (elementWeight.get(element) ?? 0) + p.weight);
    modalityWeight.set(modality, (modalityWeight.get(modality) ?? 0) + p.weight);
    elementSources.set(element, [...(elementSources.get(element) ?? []), p.id]);
    modalitySources.set(modality, [...(modalitySources.get(modality) ?? []), p.id]);
  }

  if (total > 0) {
    for (const e of ELEMENTS) {
      const w = elementWeight.get(e);
      if (w !== undefined) factors.push({ id: `element.${e}`, weight: w / total, sources: elementSources.get(e) ?? [] });
    }
    for (const m of MODALITIES) {
      const w = modalityWeight.get(m);
      if (w !== undefined) factors.push({ id: `modality.${m}`, weight: w / total, sources: modalitySources.get(m) ?? [] });
    }
  }

  const sun = points.find((p) => p.id === "sun");
  const moon = points.find((p) => p.id === "moon");
  if (sun !== undefined && moon !== undefined) {
    const [a, b] = [elementOf(segment30(sun.longitudeDeg)), elementOf(segment30(moon.longitudeDeg))]
      .sort((x, y) => ELEMENTS.indexOf(x) - ELEMENTS.indexOf(y)) as [Element, Element];
    if ((NATURE_SUN_MOON_PAIRS as readonly string[]).includes(`${a}-${b}`)) {
      factors.push({ id: `pair.sun-moon.${a}-${b}`, weight: PAIR_WEIGHT, sources: ["sun", "moon"] });
    }
  }

  const links = linkFactors(natal);
  factors.push(...links);
  // The ascendant link says more about first impressions than the ascendant's placement, so it takes that trait's place.
  if (links.some((l) => l.id.startsWith("link.ascendant."))) {
    const plain = factors.findIndex((f) => f.id.startsWith("ascendant."));
    if (plain >= 0) factors.splice(plain, 1);
  }
  factors.sort((a, b) => b.weight - a.weight || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { profileId: natal.profileId, timePrecision: natal.timePrecision, factors, excluded };
}

/** Separation from the nearest of `angles`, in degrees. */
function orbTo(aDeg: number, bDeg: number, angles: readonly number[]): number {
  const d = Math.abs((((aDeg - bDeg) % 360) + 360) % 360);
  const sep = d > 180 ? 360 - d : d;
  return Math.min(...angles.map((a) => Math.abs(sep - a)));
}

/** The tightest link traits (see the module comment). Bodies not usable at this birth-time precision take no part. */
function linkFactors(natal: NatalFactors): NatureFactor[] {
  const byId = new Map(natal.bodies.filter((b) => b.usable).map((b) => [b.body as string, b]));
  // `share` is the orb as a fraction of its own limit, so ascendant links (wider limit) rank fairly against the rest.
  const found: { id: string; share: number; sources: NaturePointId[] }[] = [];
  const consider = (a: string, b: string, angles: readonly number[], id: string, sources: NaturePointId[]) => {
    const x = byId.get(a);
    const y = byId.get(b);
    if (x === undefined || y === undefined) return;
    const orb = orbTo(x.longitudeDeg, y.longitudeDeg, angles) + ((x.dailyRangeDeg ?? 0) + (y.dailyRangeDeg ?? 0)) / 2;
    if (orb <= NATURE_LINK_ORB_DEG) found.push({ id, share: orb / NATURE_LINK_ORB_DEG, sources });
  };
  for (const p of LINK_POINTS) for (const q of NATURE_LINK_PARTNERS) consider(p, q, [0, 90, 180], `link.${p}.${q}`, [p]);
  consider("sun", "moon", [90, 180], "link.sun.moon", ["sun", "moon"]);
  if (natal.angles !== null) {
    for (const q of NATURE_LINK_PARTNERS) {
      const y = byId.get(q);
      if (y === undefined) continue;
      const orb = orbTo(natal.angles.ascendantDeg, y.longitudeDeg, [0]);
      if (orb <= NATURE_ASCENDANT_ORB_DEG) found.push({ id: `link.ascendant.${q}`, share: orb / NATURE_ASCENDANT_ORB_DEG, sources: ["ascendant"] });
    }
  }
  found.sort((a, b) => a.share - b.share || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return found.slice(0, NATURE_LINK_MAX).map((f) => ({
    id: f.id, weight: Math.round((LINK_WEIGHT_EXACT - 0.1 * f.share) * 1e9) / 1e9, sources: f.sources,
  }));
}

function isNaturePoint(id: string): id is NaturePointId {
  return id === "sun" || id === "moon" || id === "mars" || id === "mercury" || id === "venus";
}
