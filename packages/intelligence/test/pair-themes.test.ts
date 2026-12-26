import { describe, expect, it } from "vitest";
import type { PairFactors } from "@peermindful/astro-engine";
import {
  containsAstrologyTerm, detectHighStakesTopics, DYNAMIC_KINDS, PAIR_THEMES, pairDynamicsFor, peopleCatalogue, peopleCopyOutput, validatePeopleCopy, type PeopleCopy,
} from "../src/index.js";

/** Every id the engine's computePairFactors can emit (5 points in pairs of two, 5 aspects; element and modality balance). */
const POINTS = ["mars", "mercury", "moon", "sun", "venus"];
const ASPECTS = ["conjunction", "sextile", "trine", "square", "opposition"];
const ELEMENTS = ["fire", "earth", "air", "water"];
const MODALITIES = ["cardinal", "fixed", "mutable"];

function everyEngineId(): string[] {
  const ids: string[] = [];
  for (let i = 0; i < POINTS.length; i += 1) {
    for (let j = i; j < POINTS.length; j += 1) for (const a of ASPECTS) ids.push(`contact.${POINTS[i]}-${POINTS[j]}.${a}`);
  }
  for (const e of ELEMENTS) ids.push(`balance.element.shared.${e}`);
  ids.push("balance.element.contrast");
  for (const m of MODALITIES) ids.push(`balance.modality.shared.${m}`);
  ids.push("balance.modality.contrast");
  return ids;
}

const ALL_IDS = everyEngineId();
const byId = new Map(PAIR_THEMES.map((t) => [t.id, t]));

function fakePair(weights: Record<string, number>): PairFactors {
  const factors = Object.entries(weights).map(([id, weight]) => ({ id, weight, sources: [] as string[] }));
  factors.sort((x, y) => y.weight - x.weight || (x.id < y.id ? -1 : 1));
  return { profileId: "western_tropical_v0", factors };
}

describe("pair themes coverage", () => {
  it("has a seed for every id the pair layer can emit, and nothing else", () => {
    expect(PAIR_THEMES.length).toBe(ALL_IDS.length);
    for (const id of ALL_IDS) expect(byId.has(id), id).toBe(true);
    expect(new Set(PAIR_THEMES.map((t) => t.id)).size).toBe(PAIR_THEMES.length);
  });

  it("uses only the three kinds", () => {
    for (const t of PAIR_THEMES) expect(DYNAMIC_KINDS).toContain(t.kind);
  });

  it("starts every catalogue body sentence with an uppercase letter", () => {
    for (const t of PAIR_THEMES) expect(t.body, `${t.id}: ${t.body}`).toMatch(/^[A-Z]/);
  });
});

describe("vocabulary scan over every consumer-facing seed (rule 16, zero tolerance)", () => {
  it("no pair title or body contains astrology vocabulary", () => {
    for (const t of PAIR_THEMES) {
      expect(containsAstrologyTerm(t.title), `${t.id} title: ${t.title}`).toBe(false);
      expect(containsAstrologyTerm(t.body), `${t.id} body: ${t.body}`).toBe(false);
    }
  });

  it("no pair seed trips the high-stakes screen (for example the word share is not an investment signal here)", () => {
    for (const t of PAIR_THEMES) {
      expect(detectHighStakesTopics(`${t.title} ${t.body}`), t.id).toEqual([]);
    }
  });

  it("catalogue summaries and starters contain no astrology vocabulary", () => {
    const sets = [
      [fakePair({ "contact.sun-sun.trine": 0.9 }), fakePair({ "contact.mars-venus.opposition": 0.8 }), fakePair({ "contact.mercury-sun.square": 0.7 })],
    ];
    for (const pair of sets[0] ?? []) {
      const c = peopleCatalogue(pairDynamicsFor(pair));
      expect(containsAstrologyTerm(c.summary)).toBe(false);
      for (const s of c.starters) expect(containsAstrologyTerm(s), s).toBe(false);
    }
  });
});

describe("pairDynamicsFor", () => {
  it("returns at most five dynamics, ranked by weight, with the best of each kind included", () => {
    const weights: Record<string, number> = {
      "contact.sun-sun.trine": 0.95,
      "contact.sun-moon.sextile": 0.9,
      "contact.venus-venus.conjunction": 0.85,
      "contact.mars-sun.opposition": 0.2,
      "contact.mercury-mercury.square": 0.1,
      "balance.element.contrast": 0.05,
    };
    const out = pairDynamicsFor(fakePair(weights));
    expect(out.length).toBeLessThanOrEqual(5);
    const kinds = new Set(out.map((d) => d.kind));
    expect(kinds).toEqual(new Set(["ease", "friction", "growth"]));
    for (let k = 1; k < out.length; k += 1) expect(out[k - 1]!.weight >= out[k]!.weight).toBe(true);
  });

  it("is deterministic for the same factors", () => {
    const pair = fakePair({ "contact.sun-sun.trine": 0.5, "contact.venus-mars.square": 0.4 });
    expect(pairDynamicsFor(pair)).toEqual(pairDynamicsFor(pair));
  });

  it("skips ids with no seed instead of inventing text", () => {
    const out = pairDynamicsFor(fakePair({ "contact.unknown-id.trine": 0.9, "balance.element.contrast": 0.1 }));
    expect(out.map((d) => d.id)).toEqual(["balance.element.contrast"]);
  });
});

describe("people copy validator", () => {
  const ids = ["a1", "a2"];
  const good: PeopleCopy = {
    summary: "Much of how you two work together may come easily. A few areas could use a little more care.",
    dynamics: [
      { id: "a1", title: "identity and thinking blend easily", body: "You may have a strong common focus, so agreeing can come naturally." },
      { id: "a2", title: "you may disagree about drive", body: "You may see drive differently, so talking about needs can help." },
    ],
    conversation_starters: ["What part of working together feels easiest?", "Where would each of you like more room?"],
  };

  it("accepts hedged copy with the right ids", () => {
    expect(validatePeopleCopy(good, ids)).toEqual([]);
  });

  it("rejects outcome predictions about the relationship", () => {
    for (const bad of [
      "You two will last for years.",
      "This pairing will work out in the end.",
      "You should marry soon, and you may thrive.",
      "You may break up over this pattern.",
    ]) {
      const codes = validatePeopleCopy({ ...good, summary: bad }, ids);
      expect(codes.length, bad).toBeGreaterThan(0);
    }
  });

  it("rejects astrology vocabulary in any field", () => {
    const codes = validatePeopleCopy({ ...good, dynamics: [good.dynamics[0]!, { id: "a2", title: "your mars drive", body: "Mars may push you both." }] }, ids);
    expect(codes).toContain("astrology_term");
  });

  it("rejects clinical labels and unhedged statements", () => {
    const codes = validatePeopleCopy({ ...good, summary: "You are narcissistic. That is certain." }, ids);
    expect(codes.length).toBeGreaterThan(0);
  });

  it("rejects a missing dynamic id and a wrong starter count", () => {
    expect(validatePeopleCopy({ ...good, dynamics: [good.dynamics[0]!] }, ids)).toContain("ids_mismatch");
    expect(validatePeopleCopy({ ...good, conversation_starters: ["One question?"] }, ids)).toContain("starters_count");
  });

  it("rejects starters that are not questions", () => {
    expect(validatePeopleCopy({ ...good, conversation_starters: ["Talk about it.", "Where would each of you like more room?"] }, ids)).toContain("starter_shape");
  });

  it("the output schema parses a well-formed object and refuses a malformed one", () => {
    const spec = peopleCopyOutput(ids);
    expect(spec.parse(good).ok).toBe(true);
    expect(spec.parse({ summary: 1 }).ok).toBe(false);
  });
});
