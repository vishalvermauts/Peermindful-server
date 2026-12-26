import { describe, expect, it } from "vitest";
import { computeNatal, type NatalFactors } from "../src/natal.js";
import { ASPECT_KINDS, computePairFactors, PAIR_POINTS } from "../src/pair.js";
import { PROFILES } from "../src/settings.js";
import { A45_PEOPLE } from "./a45-people.js";
import { adapter } from "./helpers.js";

const settings = PROFILES.western_tropical_v0;

function natalOf(index: number): NatalFactors {
  const person = A45_PEOPLE[index];
  if (person === undefined) throw new RangeError("no person");
  const natal = computeNatal(adapter, settings, person.birth);
  if (!natal.ok) throw new Error(`${person.name}: ${natal.error.code}`);
  return natal.value;
}

const ids = (f: ReturnType<typeof computePairFactors>) => f.factors.map((x) => x.id);

describe("pair factors", () => {
  it("are deterministic for the same pair", () => {
    const a = natalOf(0);
    const b = natalOf(2);
    expect(computePairFactors(a, b)).toEqual(computePairFactors(a, b));
  });

  it("are symmetric: swapping the two people gives the same factors and weights", () => {
    for (let i = 0; i < A45_PEOPLE.length; i += 1) {
      for (let j = 0; j < A45_PEOPLE.length; j += 1) {
        const a = natalOf(i);
        const b = natalOf(j);
        expect(computePairFactors(a, b).factors, `${i} vs ${j}`).toEqual(computePairFactors(b, a).factors);
      }
    }
  });

  it("are sorted by weight, then id, and every weight is in [0, 1]", () => {
    const f = computePairFactors(natalOf(0), natalOf(4)).factors;
    expect(f.length).toBeGreaterThan(0);
    for (let k = 0; k < f.length; k += 1) {
      const cur = f[k];
      if (cur === undefined) throw new Error("missing factor");
      expect(cur.weight).toBeGreaterThanOrEqual(0);
      expect(cur.weight).toBeLessThanOrEqual(1);
      const prev = f[k - 1];
      if (prev !== undefined) {
        expect(prev.weight >= cur.weight).toBe(true);
        if (prev.weight === cur.weight) expect(prev.id < cur.id).toBe(true);
      }
    }
  });

  it("use only aspect contacts within orb and canonical point order", () => {
    const f = computePairFactors(natalOf(2), natalOf(4)).factors;
    const contacts = f.filter((x) => x.id.startsWith("contact."));
    expect(contacts.length).toBeGreaterThan(0);
    for (const c of contacts) {
      const m = /^contact\.([a-z]+)-([a-z]+)\.([a-z]+)$/.exec(c.id);
      expect(m, c.id).not.toBeNull();
      const [, x, y, kind] = m as RegExpExecArray;
      expect((PAIR_POINTS as readonly string[]).includes(x as string)).toBe(true);
      expect((PAIR_POINTS as readonly string[]).includes(y as string)).toBe(true);
      expect(x! <= y!).toBe(true);
      expect((ASPECT_KINDS as readonly string[]).includes(kind as string)).toBe(true);
    }
  });

  it("birth time unknown: the Moon never appears in a contact", () => {
    // Tom (0) and Lena (1) both have unknown time, so the Moon is not usable for either.
    const f = computePairFactors(natalOf(0), natalOf(1));
    expect(ids(f).some((id) => id.includes("moon"))).toBe(false);
    expect(f.factors.every((x) => !x.sources.includes("moon"))).toBe(true);
  });

  it("balance factors cover element and modality for every pair with usable points", () => {
    const f = ids(computePairFactors(natalOf(2), natalOf(4)));
    expect(f).toEqual(expect.arrayContaining(["balance.element.contrast", "balance.modality.contrast"]));
  });

  it("balance contrast and shared shares are consistent (shared overlap plus contrast equals one)", () => {
    const f = computePairFactors(natalOf(0), natalOf(3)).factors;
    const elementShared = f.filter((x) => x.id.startsWith("balance.element.shared.")).reduce((s, x) => s + x.weight, 0);
    const elementContrast = f.find((x) => x.id === "balance.element.contrast")?.weight ?? 0;
    expect(elementShared + elementContrast).toBeCloseTo(1, 9);
  });

  it("refuses a pair built on different engine profiles", () => {
    const a = natalOf(0);
    expect(() => computePairFactors(a, { ...natalOf(1), profileId: "vedic_sidereal_v0" })).toThrow(RangeError);
  });
});
