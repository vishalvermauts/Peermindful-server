import { norm360 } from "./angles.js";
import { computeNatureFactors, NATURE_POINT_WEIGHTS, type NaturePointId } from "./nature.js";
import type { NatalFactors } from "./natal.js";

/**
 * PAIR layer (People feature, DEC-070 direction): how two natal profiles relate, as internal factor ids.
 *
 * Two kinds of factor are produced. CONTACTS are angular relations between one point of each person (for example the
 * first person's Mercury and the second person's Sun). BALANCE factors compare the element and modality emphasis of the
 * two people. Nothing here is interpreted and no astrology term leaves this module: the intelligence layer maps the ids
 * to plain seeds (PAIR_THEMES).
 *
 * Symmetry: the contact id uses the two point names in sorted order and the weights do not depend on which person is
 * passed first, so `computePairFactors(a, b)` and `computePairFactors(b, a)` yield the same factors.
 *
 * Precision (rule 16 item 8): only points usable without the birth time are used. With unknown birth time the Moon is
 * excluded, so a pair computed from two date-only profiles uses the Sun, Venus, Mars and Mercury. Points that change
 * sign on the birth day are excluded too, as in the nature layer.
 */

export const PAIR_POINTS = ["sun", "moon", "venus", "mars", "mercury"] as const satisfies readonly NaturePointId[];
export type PairPointId = (typeof PAIR_POINTS)[number];

export const ASPECT_KINDS = ["conjunction", "sextile", "square", "trine", "opposition"] as const;
export type AspectKind = (typeof ASPECT_KINDS)[number];

/** Exact angle of each relation, in degrees. */
export const ASPECT_ANGLE_DEG: Readonly<Record<AspectKind, number>> = {
  conjunction: 0,
  sextile: 60,
  square: 90,
  trine: 120,
  opposition: 180,
};

/** Largest deviation from the exact angle that still counts as this relation. */
export const ASPECT_ORB_DEG: Readonly<Record<AspectKind, number>> = {
  conjunction: 6,
  sextile: 4,
  square: 5,
  trine: 5,
  opposition: 6,
};

const ELEMENTS = ["fire", "earth", "air", "water"] as const;
const MODALITIES = ["cardinal", "fixed", "mutable"] as const;

export interface PairFactor {
  /** Internal id, for example "contact.mercury-sun.trine" or "balance.element.shared.water". Never shown to consumers. */
  readonly id: string;
  /** Strength in [0, 1]: closeness to the exact angle for contacts, the shared or contrasting share for balance factors. */
  readonly weight: number;
  /** The points (or the person-neutral balance dimension) behind the factor, sorted. */
  readonly sources: readonly string[];
}

export interface PairFactors {
  readonly profileId: string;
  /** Sorted by weight (highest first), then by id. Deterministic and symmetric in the two people. */
  readonly factors: readonly PairFactor[];
}

interface UsablePoint {
  readonly id: PairPointId;
  readonly longitudeDeg: number;
}

/** Points usable for this person at their birth-time precision (the same rule as the nature layer). */
function usablePoints(natal: NatalFactors): UsablePoint[] {
  const out: UsablePoint[] = [];
  for (const body of natal.bodies) {
    if (!(PAIR_POINTS as readonly string[]).includes(body.body)) continue;
    if (!body.usable || body.signIndex === null) continue;
    out.push({ id: body.body as PairPointId, longitudeDeg: body.longitudeDeg });
  }
  return out;
}

const roundNine = (value: number): number => Math.round(value * 1e9) / 1e9;

/** Smallest unsigned angle between two longitudes, in [0, 180]. */
function separationDeg(a: number, b: number): number {
  const d = norm360(a - b);
  return d > 180 ? 360 - d : d;
}

function canonicalPair(a: string, b: string): [string, string] {
  return a <= b ? [a, b] : [b, a];
}

/** Contacts: every within-orb relation between a point of `first` and a point of `second`. */
function contactFactors(first: readonly UsablePoint[], second: readonly UsablePoint[]): Map<string, { weight: number; sources: string[] }> {
  // Contributions are summed in sorted order so the total does not depend on which person is passed first.
  const terms = new Map<string, { contributions: number[]; sources: string[] }>();
  for (const p of first) {
    for (const q of second) {
      const separation = separationDeg(p.longitudeDeg, q.longitudeDeg);
      for (const kind of ASPECT_KINDS) {
        const deviation = Math.abs(separation - ASPECT_ANGLE_DEG[kind]);
        const orb = ASPECT_ORB_DEG[kind];
        if (deviation > orb) continue;
        const closeness = 1 - deviation / orb;
        const pointWeight = (NATURE_POINT_WEIGHTS[p.id] + NATURE_POINT_WEIGHTS[q.id]) / 2;
        const [x, y] = canonicalPair(p.id, q.id);
        const id = `contact.${x}-${y}.${kind}`;
        const entry = terms.get(id) ?? { contributions: [], sources: [] };
        // Rounded so that the floating-point noise of computing the separation in either direction cannot differ.
        entry.contributions.push(roundNine(closeness * pointWeight));
        entry.sources.push(x, y);
        terms.set(id, entry);
      }
    }
  }
  const acc = new Map<string, { weight: number; sources: string[] }>();
  for (const [id, entry] of terms) {
    const weight = roundNine(entry.contributions.sort((p, q) => p - q).reduce((sum, c) => sum + c, 0));
    acc.set(id, { weight, sources: entry.sources });
  }
  return acc;
}

/** Share of each element (or modality) among a person's nature factors. Empty when the person has no usable points. */
function shares(natal: NatalFactors, prefix: "element" | "modality"): Map<string, number> {
  const out = new Map<string, number>();
  for (const f of computeNatureFactors(natal).factors) {
    if (f.id.startsWith(`${prefix}.`)) out.set(f.id.slice(prefix.length + 1), f.weight);
  }
  return out;
}

/** Balance: how much the two people share each element and modality, and how far apart they are overall. */
function balanceFactors(a: NatalFactors, b: NatalFactors): PairFactor[] {
  const out: PairFactor[] = [];
  for (const prefix of ["element", "modality"] as const) {
    const sharesA = shares(a, prefix);
    const sharesB = shares(b, prefix);
    if (sharesA.size === 0 || sharesB.size === 0) continue;
    const dimensions = prefix === "element" ? ELEMENTS : MODALITIES;
    let overlap = 0;
    for (const d of dimensions) {
      const shared = Math.min(sharesA.get(d) ?? 0, sharesB.get(d) ?? 0);
      overlap += shared;
      if (shared > 0) out.push({ id: `balance.${prefix}.shared.${d}`, weight: shared, sources: [prefix] });
    }
    out.push({ id: `balance.${prefix}.contrast`, weight: Math.max(0, 1 - overlap), sources: [prefix] });
  }
  return out;
}

export function computePairFactors(first: NatalFactors, second: NatalFactors): PairFactors {
  if (first.profileId !== second.profileId) throw new RangeError("pair factors need both natal profiles to use the same engine profile");
  const contacts = contactFactors(usablePoints(first), usablePoints(second));
  const factors: PairFactor[] = [];
  for (const [id, entry] of contacts) {
    factors.push({ id, weight: Math.min(1, entry.weight), sources: [...entry.sources].sort() });
  }
  factors.push(...balanceFactors(first, second));
  factors.sort((x, y) => y.weight - x.weight || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  return { profileId: first.profileId, factors };
}
