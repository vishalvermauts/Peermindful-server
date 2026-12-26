import { describe, expect, it } from "vitest";
import { NATURE_SUN_MOON_PAIRS, SEASON_NATAL_POINTS, SLOW_BODIES } from "@peermindful/astro-engine";
import type { Season } from "@peermindful/astro-engine";
import {
  seasonPosition, containsAstrologyTerm, deriveDayOutlook, LABELS, NATURE_THEMES, natureThemesFor, SEASON_FOCUS, SEASON_MAPPING, seasonViewsFor, SEASON_TITLES, STEADY_SEASON, STEADY_SEASONS, validateSeasonCopy, type TimingDay,
} from "../src/index.js";
import { theme } from "./fixtures.js";

/**
 * Plain-language layers (timing-layers.ts). Every consumer-facing seed (titles, descriptions, labels) goes through the same
 * astrology-vocabulary validator the rest of the product uses (rule 16, zero tolerance).
 */

const SLOW = SLOW_BODIES;
const NATURES = ["harmonious", "challenging", "blending"] as const;
const TWELVE_WAY = ["sun", "moon", "ascendant"] as const;
const FOUR_WAY = ["mars", "mercury", "venus"] as const;
const ELEMENTS = ["fire", "earth", "air", "water"] as const;
const MODALITIES = ["cardinal", "fixed", "mutable"] as const;
const LINK_POINTS = ["sun", "moon", "mercury", "venus", "mars", "ascendant"] as const;
const LINK_PARTNERS = ["saturn", "uranus", "pluto"] as const;

function allSeedText(): { where: string; text: string }[] {
  const out: { where: string; text: string }[] = [];
  for (const t of NATURE_THEMES) out.push({ where: `nature ${t.id}`, text: `${t.title}. ${t.description}` });
  for (const [key, t] of Object.entries(SEASON_MAPPING)) out.push({ where: `season ${key}`, text: `${t.title}. ${t.description}` });
  out.push({ where: "steady", text: `${STEADY_SEASON.title}. ${STEADY_SEASON.description}` });
  return out;
}

describe("vocabulary scan over every consumer-facing seed", () => {
  it("no nature, season or Steady seed contains astrology vocabulary", () => {
    for (const { where, text } of allSeedText()) {
      expect(containsAstrologyTerm(text), `${where}: ${text}`).toBe(false);
    }
  });

  it("labels are the five consumer labels and contain no vocabulary", () => {
    expect([...LABELS]).toEqual(["Preparing", "Building", "Pausing", "Clearing", "Steady"]);
    for (const l of LABELS) expect(containsAstrologyTerm(l)).toBe(false);
  });
});

describe("coverage of engine ids", () => {
  it("has a nature seed for every factor id the engine can emit", () => {
    const ids = new Set(NATURE_THEMES.map((t) => t.id));
    for (const p of TWELVE_WAY) for (let s = 0; s < 12; s += 1) expect(ids.has(`${p}.s${s}`), `${p}.s${s}`).toBe(true);
    for (const pair of NATURE_SUN_MOON_PAIRS) expect(ids.has(`pair.sun-moon.${pair}`), pair).toBe(true);
    for (const p of FOUR_WAY) for (const e of ELEMENTS) expect(ids.has(`${p}.${e}`), `${p}.${e}`).toBe(true);
    for (const e of ELEMENTS) expect(ids.has(`element.${e}`)).toBe(true);
    for (const m of MODALITIES) expect(ids.has(`modality.${m}`)).toBe(true);
    for (const p of LINK_POINTS) for (const q of LINK_PARTNERS) expect(ids.has(`link.${p}.${q}`), `link.${p}.${q}`).toBe(true);
    expect(ids.has("link.sun.moon")).toBe(true);
    expect(NATURE_THEMES.length).toBe(TWELVE_WAY.length * 12 + FOUR_WAY.length * ELEMENTS.length + NATURE_SUN_MOON_PAIRS.length + ELEMENTS.length + MODALITIES.length + LINK_POINTS.length * LINK_PARTNERS.length + 1);
    expect(ids.size).toBe(NATURE_THEMES.length);
  });

  it("has a season mapping for every slow body and aspect nature", () => {
    for (const b of SLOW) for (const n of NATURES) expect(SEASON_MAPPING[`${b}:${n}`], `${b}:${n}`).toBeDefined();
    expect(Object.keys(SEASON_MAPPING).length).toBe(SLOW.length * NATURES.length);
  });

  it("has a focus for every natal point a season can touch, each with its own title (KI-068)", () => {
    for (const p of SEASON_NATAL_POINTS) expect(SEASON_FOCUS[p], p).toBeDefined();
    expect(Object.keys(SEASON_FOCUS).length).toBe(SEASON_NATAL_POINTS.length);
    const titles = Object.values(SEASON_FOCUS).map((f) => f.title);
    expect(new Set(titles).size).toBe(titles.length);
  });

  it("season themes have unique ids and valid labels", () => {
    const ids = Object.values(SEASON_MAPPING).map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const t of Object.values(SEASON_MAPPING)) expect(LABELS).toContain(t.label);
    expect(STEADY_SEASON.label).toBe("Steady");
  });
});

describe("natureThemesFor", () => {
  it("returns the top N factors in engine order, with seeds", () => {
    const nature = {
      profileId: "western_tropical_v0",
      timePrecision: "unknown" as const,
      excluded: [],
      factors: [
        { id: "sun.s0", weight: 1, sources: ["sun" as const] },
        { id: "mars.water", weight: 0.7, sources: ["mars" as const] },
        { id: "element.water", weight: 0.5, sources: [] },
      ],
    };
    const top = natureThemesFor(nature, 2);
    expect(top.map((t) => t.id)).toEqual(["sun.s0", "mars.water"]);
    expect(top[0]?.title.length).toBeGreaterThan(0);
  });

  it("shows only the strongest element and modality, never a smaller share that would contradict it (A61 check)", () => {
    // 1 January 2000 with no time: earth 0.43 leads air 0.30; both used to be shown as "a strong pull toward ...".
    const nature = {
      profileId: "western_tropical_v0",
      timePrecision: "unknown" as const,
      excluded: [],
      factors: [
        { id: "sun.s5", weight: 1, sources: ["sun" as const] },
        { id: "mars.air", weight: 0.7, sources: ["mars" as const] },
        { id: "venus.fire", weight: 0.6, sources: ["venus" as const] },
        { id: "element.earth", weight: 0.43, sources: ["sun" as const] },
        { id: "modality.cardinal", weight: 0.43, sources: ["sun" as const] },
        { id: "element.air", weight: 0.3, sources: ["mars" as const] },
        { id: "modality.fixed", weight: 0.3, sources: ["mars" as const] },
        { id: "element.fire", weight: 0.26, sources: ["venus" as const] },
      ],
    };
    const ids = natureThemesFor(nature, 6).map((t) => t.id);
    expect(ids).toEqual(["sun.s5", "mars.air", "venus.fire", "element.earth", "modality.cardinal"]);
  });

  it("keeps an element tied for the largest share", () => {
    const nature = {
      profileId: "western_tropical_v0",
      timePrecision: "unknown" as const,
      excluded: [],
      factors: [
        { id: "element.fire", weight: 0.4, sources: [] },
        { id: "element.water", weight: 0.4, sources: [] },
        { id: "element.air", weight: 0.2, sources: [] },
      ],
    };
    expect(natureThemesFor(nature, 6).map((t) => t.id)).toEqual(["element.fire", "element.water"]);
  });
});

describe("seasonViewsFor", () => {
  const season = (over: Partial<Season>): Season => ({
    startDate: "2026-12-19", endDate: "2027-01-10", days: 23, kind: "contact", body: "jupiter", nature: "harmonious",
    natalPoint: "sun", aspect: "trine", entryDate: "2026-12-01", exactDate: "2026-12-25", exitDate: "2027-01-20",
    exactDates: ["2026-12-25"], windowOpenAtStart: false, windowOpenAtEnd: false, repeat: 0, also: [], ...over,
  });

  it("maps contact seasons to labels and seeds, and quiet seasons to Steady", () => {
    const views = seasonViewsFor([
      season({}),
      season({ kind: "quiet", body: null, nature: null, natalPoint: null, aspect: null, entryDate: null, exactDate: null, exitDate: null, startDate: "2027-01-11", endDate: "2027-02-01", days: 22 }),
    ]);
    expect(views[0]).toMatchObject({ label: "Building", themeId: SEASON_MAPPING["jupiter:harmonious"]?.id });
    expect(views[1]).toMatchObject({ label: "Steady", themeId: STEADY_SEASON.id, kind: "quiet" });
  });

  it("throws on a contact season with no mapping rather than passing silently", () => {
    expect(() => seasonViewsFor([season({ nature: "unknown" as Season["nature"] })])).toThrow();
  });

  it("gives every season in one timeline its own title (KI-064)", () => {
    const quiet = (repeat: number) => season({ kind: "quiet", body: null, nature: null, natalPoint: null, aspect: null, repeat });
    const views = seasonViewsFor([
      season({ body: "saturn", nature: "challenging", natalPoint: "sun" }),
      quiet(0),
      season({ body: "saturn", nature: "challenging", natalPoint: "venus", repeat: 1 }),
      quiet(1),
      season({ body: "saturn", nature: "challenging", natalPoint: "sun", repeat: 2 }),
      // The same repeat count twice (an older one fell out of the year) still may not collide.
      quiet(1),
      season({ body: "saturn", nature: "challenging", natalPoint: "sun", repeat: 2 }),
    ]);
    expect(new Set(views.map((v) => v.title)).size).toBe(views.length);
    expect(views[0]?.focus).not.toBe(views[2]?.focus);
  });

  it("no focused, repeated or quiet wording contains astrology vocabulary", () => {
    const texts = [
      ...STEADY_SEASONS.map((t) => `${t.title}. ${t.description}`),
      ...Object.values(SEASON_FOCUS).map((f) => `${f.title}. ${f.sentence}`),
      ...seasonViewsFor([season({}), season({}), season({}), season({})]).map((v) => v.title),
    ];
    for (const text of texts) expect(containsAstrologyTerm(text), text).toBe(false);
  });

  it("lists a cycle once across the timeline, at most two new ones with each stretch, all titles different", () => {
    const cycle = (natalPoint: "sun" | "moon" | "venus" | "mars") => ({
      body: "saturn" as const, nature: "challenging" as const, natalPoint, aspect: "square" as const, entryDate: "2026-04-22", exitDate: "2027-03-17", exactDates: ["2026-05-13"],
    });
    const all = [cycle("sun"), cycle("moon"), cycle("venus"), cycle("mars")];
    const views = seasonViewsFor([season({ also: all }), season({ also: all }), season({ also: all })]);
    expect(views.map((v) => v.also.length)).toEqual([2, 2, 0]);
    const titles = views.flatMap((v) => [v.title, ...v.also.map((a) => a.title)]);
    expect(new Set(titles).size).toBe(titles.length);
  });

  it("has several distinct titles for every theme, none shaped as a theme with a place added", () => {
    const all = Object.values(SEASON_TITLES).flat();
    expect(new Set(all).size).toBe(all.length);
    expect(Object.keys(SEASON_TITLES).sort()).toEqual(Object.keys(SEASON_MAPPING).sort());
    for (const [key, titles] of Object.entries(SEASON_TITLES)) {
      expect(titles.length, key).toBeGreaterThanOrEqual(6);
      expect(titles[0]).toBeDefined();
      for (const title of titles) {
        expect(validateSeasonCopy([{ key, title, body: "This stretch may suit small steps and some planning." }], [key]), title).toEqual([]);
        expect(title).not.toMatch(/,/);
      }
    }
  });

  it("maps other cycles in play to plain titles with their own dates (KI-068)", () => {
    const cycle = (body: "saturn" | "jupiter", natalPoint: "saturn" | "jupiter" | "moon") => ({
      body, nature: "challenging" as const, natalPoint, aspect: "square" as const, entryDate: "2026-04-22", exitDate: "2027-03-17", exactDates: ["2026-05-13", "2027-02-24"],
    });
    const [view] = seasonViewsFor([season({ also: [cycle("saturn", "saturn"), cycle("jupiter", "moon")] })]);
    expect(view?.also).toEqual([
      { label: SEASON_MAPPING["saturn:challenging"]?.label, title: expect.any(String), startDate: "2026-04-22", endDate: "2027-03-17" },
      { label: SEASON_MAPPING["jupiter:challenging"]?.label, title: expect.any(String), startDate: "2026-04-22", endDate: "2027-03-17" },
    ]);
    expect(SEASON_TITLES["saturn:challenging"]).toContain(view?.also[0]?.title);
    expect(SEASON_TITLES["jupiter:challenging"]).toContain(view?.also[1]?.title);
    for (const a of view?.also ?? []) expect(containsAstrologyTerm(a.title), a.title).toBe(false);
    expect(seasonViewsFor([season({ kind: "quiet", body: null, nature: null, natalPoint: null, aspect: null })])[0]?.also).toEqual([]);
  });
});

describe("deriveDayOutlook with seasons", () => {
  const seasons = seasonViewsFor([
    {
      startDate: "2026-12-10", endDate: "2026-12-31", days: 22, kind: "contact", body: "saturn", nature: "challenging",
      natalPoint: "moon", aspect: "square", entryDate: null, exactDate: null, exitDate: null, exactDates: [], windowOpenAtStart: false, windowOpenAtEnd: false, repeat: 0, also: [],
    },
  ] as Season[]);

  it("takes the period from the current season, with its end and days left", () => {
    const days: TimingDay[] = [{ date: "2026-12-19", themes: [] }];
    expect(deriveDayOutlook(days, "2026-12-19", seasons)).toMatchObject({
      label: "Clearing", source: "season", until: "2026-12-31", position: "middle", dayLabel: null, seasonThemeId: SEASON_MAPPING["saturn:challenging"]?.id,
    });
  });

  it("day themes add a flavour label but never change the period", () => {
    const days: TimingDay[] = [{ date: "2026-12-19", themes: [theme("career.visible_action", { strength: 0.9, guidanceKind: "act" })] }];
    const outlook = deriveDayOutlook(days, "2026-12-19", seasons);
    expect(outlook).toMatchObject({ label: "Clearing", until: "2026-12-31", dayLabel: "Building" });
  });

  it("position reflects how much of the season has gone, and the last days are late (KI-082)", () => {
    expect(deriveDayOutlook([], "2026-12-31", seasons)).toMatchObject({ position: "last", until: "2026-12-31" });
    expect(deriveDayOutlook([], "2026-12-30", seasons)).toMatchObject({ position: "late" });
    expect(deriveDayOutlook([], "2026-12-27", seasons)).toMatchObject({ position: "late" });
    expect(deriveDayOutlook([], "2026-12-19", seasons)).toMatchObject({ position: "middle" });
    expect(deriveDayOutlook([], "2026-12-12", seasons)).toMatchObject({ position: "early" });
  });

  it("seasonPosition: day 34 of 39 is late, day 25 of 80 is early, day 37 of 80 is the middle (KI-082)", () => {
    expect(seasonPosition("2026-12-22", "2026-11-19", "2026-12-27")).toBe("late");
    expect(seasonPosition("2027-01-21", "2026-12-28", "2027-03-17")).toBe("early");
    expect(seasonPosition("2027-02-02", "2026-12-28", "2027-03-17")).toBe("middle");
    expect(seasonPosition("2027-02-21", "2026-12-28", "2027-03-17")).toBe("late");
    expect(seasonPosition("2027-03-17", "2026-12-28", "2027-03-17")).toBe("last");
  });

  it("returns null when no season covers today", () => {
    expect(deriveDayOutlook([], "2027-02-01", seasons)).toBeNull();
  });

  it("a Steady season is a period like any other", () => {
    const steady = seasonViewsFor([
      {
        startDate: "2026-12-19", endDate: "2027-01-31", days: 44, kind: "quiet", body: null, nature: null, natalPoint: null, aspect: null, repeat: 0,
        entryDate: null, exactDate: null, exitDate: null, exactDates: [], windowOpenAtStart: false, windowOpenAtEnd: false, also: [],
      },
    ]);
    expect(deriveDayOutlook([], "2026-12-19", steady)).toMatchObject({ label: "Steady", until: "2027-01-31", source: "season" });
  });
});
