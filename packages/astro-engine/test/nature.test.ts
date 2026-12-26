import { describe, expect, it } from "vitest";
import { computeNatal } from "../src/natal.js";
import { computeNatureFactors, NATURE_LINK_MAX, NATURE_LINK_ORB_DEG } from "../src/nature.js";
import { PROFILES } from "../src/settings.js";
import { A45_PEOPLE } from "./a45-people.js";
import { adapter } from "./helpers.js";

const settings = PROFILES.western_tropical_v0;

function natureOf(index: number) {
  const person = A45_PEOPLE[index];
  if (person === undefined) throw new RangeError("no person");
  const natal = computeNatal(adapter, settings, person.birth);
  if (!natal.ok) throw new Error(`${person.name}: ${natal.error.code}`);
  return { name: person.name, birth: person.birth, nature: computeNatureFactors(natal.value) };
}

describe("nature factors", () => {
  it("are deterministic for the same birth data", () => {
    for (let i = 0; i < A45_PEOPLE.length; i += 1) {
      expect(natureOf(i).nature).toEqual(natureOf(i).nature);
    }
  });

  it("differ across the five A45 birth records (top six ids are not identical for any pair)", () => {
    const tops = A45_PEOPLE.map((_, i) => natureOf(i).nature.factors.slice(0, 6).map((f) => f.id).join("|"));
    for (let a = 0; a < tops.length; a += 1) {
      for (let b = a + 1; b < tops.length; b += 1) expect(tops[a], `${a} vs ${b}`).not.toBe(tops[b]);
    }
  });

  it("are sorted by weight, then id", () => {
    for (let i = 0; i < A45_PEOPLE.length; i += 1) {
      const f = natureOf(i).nature.factors;
      for (let k = 1; k < f.length; k += 1) {
        const prev = f[k - 1];
        const cur = f[k];
        if (prev === undefined || cur === undefined) throw new Error("missing factor");
        expect(prev.weight >= cur.weight).toBe(true);
        if (prev.weight === cur.weight) expect(prev.id < cur.id).toBe(true);
      }
    }
  });

  it("birth time unknown: the Moon and the ascendant are excluded, and no factor depends on them", () => {
    for (const i of [0, 1, 3]) {
      const { name, nature } = natureOf(i);
      expect(nature.timePrecision, name).toBe("unknown");
      expect(nature.excluded.map((e) => e.point), name).toEqual(expect.arrayContaining(["moon", "ascendant"]));
      expect(nature.factors.some((f) => /^(moon|ascendant|pair)\./.test(f.id)), name).toBe(false);
      expect(nature.factors.every((f) => !f.sources.includes("moon") && !f.sources.includes("ascendant")), name).toBe(true);
    }
  });

  it("birth time exact: the ascendant contributes and nothing is excluded for the Sun", () => {
    for (const i of [2, 4]) {
      const { name, nature } = natureOf(i);
      expect(nature.timePrecision, name).toBe("exact");
      expect(nature.factors.some((f) => f.id.startsWith("ascendant.")), name).toBe(true);
      expect(nature.excluded.some((e) => e.point === "sun"), name).toBe(false);
    }
  });

  it("element and modality shares each sum to one for exact birth time (all points present)", () => {
    for (const i of [2, 4]) {
      const { nature, name } = natureOf(i);
      const sum = (prefix: string): number =>
        nature.factors.filter((f) => f.id.startsWith(prefix)).reduce((s, f) => s + f.weight, 0);
      // Element factors are shares of the same total, so each family sums to 1 when every point is in one element.
      expect(sum("element."), name).toBeCloseTo(1, 9);
      expect(sum("modality."), name).toBeCloseTo(1, 9);
    }
  });

  it("uses only internal ids of the documented form", () => {
    const allowed = /^(sun|moon|ascendant)\.s([0-9]|1[01])$|^(mars|mercury|venus)\.(fire|earth|air|water)$|^pair\.sun-moon\.(fire-fire|earth-earth|air-air|water-water|fire-air|earth-water)$|^element\.(fire|earth|air|water)$|^modality\.(cardinal|fixed|mutable)$|^link\.(sun|moon|mercury|venus|mars|ascendant)\.(saturn|uranus|pluto)$|^link\.sun\.moon$/;
    for (let i = 0; i < A45_PEOPLE.length; i += 1) {
      for (const f of natureOf(i).nature.factors) expect(allowed.test(f.id), f.id).toBe(true);
    }
  });
});

describe("twelve-way traits", () => {
  it("gives the Sun its own placement without a birth time, and the Moon and ascendant theirs only with one", () => {
    const sun = natureOf(0).nature.factors.filter((f) => /\.s\d+$/.test(f.id)).map((f) => f.id);
    expect(sun).toHaveLength(1);
    expect(sun[0]).toMatch(/^sun\./);
    const exact = natureOf(2).nature.factors.filter((f) => /\.s\d+$/.test(f.id)).map((f) => f.id.split(".")[0]);
    expect(exact.sort()).toEqual(["ascendant", "moon", "sun"]);
  });

  it("drops the twelve-way Sun trait and its combination when the Sun changes sign on an unknown-time birth day", () => {
    const natal = computeNatal(adapter, settings, { date: "1993-03-20", ianaTz: "UTC", timePrecision: "unknown" });
    if (!natal.ok) throw new Error(natal.error.code);
    expect(natal.value.bodies.find((b) => b.body === "sun")!.signIndex).toBeNull();
    const nature = computeNatureFactors(natal.value);
    expect(nature.factors.some((f) => f.id.startsWith("sun.") || f.id.startsWith("pair."))).toBe(false);
    expect(nature.factors.some((f) => f.id.startsWith("element."))).toBe(true);
  });
});

describe("nature links (KI-069)", () => {
  it("keeps at most the tightest links, inside the orb, ranked above every point but the Sun", () => {
    let total = 0;
    for (let i = 0; i < A45_PEOPLE.length; i += 1) {
      const { name, nature } = natureOf(i);
      const links = nature.factors.filter((f) => f.id.startsWith("link."));
      total += links.length;
      expect(links.length, name).toBeLessThanOrEqual(NATURE_LINK_MAX);
      for (const l of links) {
        expect(l.weight, `${name} ${l.id}`).toBeGreaterThanOrEqual(0.85 - 1e-9);
        expect(l.weight, `${name} ${l.id}`).toBeLessThanOrEqual(0.95 + 1e-9);
      }
      // The tighter link weighs more.
      expect([...links].sort((a, b) => b.weight - a.weight).map((l) => l.id), name).toEqual(links.map((l) => l.id));
    }
    expect(total).toBeGreaterThan(0);
  });

  it("an unknown birth time takes the Moon and the ascendant out of every link", () => {
    for (const i of [0, 1, 3]) {
      const { name, nature } = natureOf(i);
      expect(nature.factors.some((f) => f.id.startsWith("link.moon.") || f.id === "link.sun.moon" || f.id.startsWith("link.ascendant.")), name).toBe(false);
    }
  });

  it("a slow body near the ascendant is a link that replaces the plain ascendant trait", () => {
    const person = A45_PEOPLE[2];
    if (person === undefined) throw new RangeError("no person");
    const natal = computeNatal(adapter, settings, person.birth);
    if (!natal.ok || natal.value.angles === null) throw new Error("expected an exact chart");
    const asc = natal.value.angles.ascendantDeg;
    // Pluto 2 degrees from the ascendant; Saturn and Uranus moved well away so only this contact can qualify.
    const moved = {
      ...natal.value,
      bodies: natal.value.bodies.map((b) =>
        b.body === "pluto" ? { ...b, longitudeDeg: (asc + 2) % 360 } : b.body === "saturn" || b.body === "uranus" ? { ...b, longitudeDeg: (asc + 45) % 360 } : b),
    };
    const ids = computeNatureFactors(moved).factors.map((f) => f.id);
    expect(ids).toContain("link.ascendant.pluto");
    expect(ids.some((id) => /^ascendant\./.test(id))).toBe(false);
    // Element and modality shares still count the ascendant.
    expect(computeNatureFactors(moved).factors.filter((f) => f.id.startsWith("element.")).reduce((s, f) => s + f.weight, 0)).toBeCloseTo(1, 9);
  });

  it("finds a close contact within the orb and none beyond it", () => {
    const person = A45_PEOPLE[2];
    if (person === undefined) throw new RangeError("no person");
    const natal = computeNatal(adapter, settings, person.birth);
    if (!natal.ok) throw new Error(natal.error.code);
    const shift = (deg: number) => ({
      ...natal.value,
      bodies: natal.value.bodies.map((b) => {
        const sun = natal.value.bodies.find((x) => x.body === "sun")!;
        return b.body === "saturn" ? { ...b, longitudeDeg: (sun.longitudeDeg + 90 + deg + 360) % 360 } : b;
      }),
    });
    expect(computeNatureFactors(shift(1)).factors.some((f) => f.id === "link.sun.saturn")).toBe(true);
    expect(computeNatureFactors(shift(NATURE_LINK_ORB_DEG + 0.5)).factors.some((f) => f.id === "link.sun.saturn")).toBe(false);
  });
});
