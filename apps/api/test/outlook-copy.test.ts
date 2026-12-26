import type { SeasonView } from "@peermindful/intelligence";
import { describe, expect, it } from "vitest";
import { withPeak } from "../src/domain/personal.js";
import { carryEarlierVerdicts, consumerThemeId } from "../src/domain/personal-layers.js";

/** The peak day said in a stretch's body, and feedback carried from the earlier four-way traits. */

const season = (over: Partial<SeasonView>): SeasonView => ({
  startDate: "2026-12-01", endDate: "2027-01-31", days: 62, kind: "contact", label: "Building", themeId: "t", title: "t", description: "d",
  lifeAreas: [], also: [], strongest: ["2026-12-20", "2027-01-05"], ...over,
});

describe("withPeak", () => {
  it("names the next strongest day inside the stretch, or the last one once all have passed", () => {
    expect(withPeak("Body.", season({}), "2026-12-25")).toBe("Body. It may be felt most around 5 January.");
    expect(withPeak("Body.", season({}), "2027-01-10")).toBe("Body. It may have been felt most around 5 January.");
  });

  it("adds nothing when the app already words the days, or none falls inside", () => {
    expect(withPeak("Body.", season({ since: "2026-09-01" }), "2026-12-25")).toBe("Body.");
    expect(withPeak("Body.", season({ strongest: ["2027-05-01"] }), "2026-12-25")).toBe("Body.");
  });
});

describe("carryEarlierVerdicts", () => {
  const id = consumerThemeId;

  it("carries an answer to the traits that came out of the one it was given to", () => {
    const out = carryEarlierVerdicts(new Map([[id("sun.fire"), "not_me"]]));
    for (const s of [0, 4, 8]) expect(out.get(id(`sun.s${s}`))).toBe("not_me");
    expect(out.get(id("sun.s1"))).toBeUndefined();
    expect(out.get(id("moon.s0"))).toBeUndefined();
  });

  it("keeps a newer answer to the new trait", () => {
    const out = carryEarlierVerdicts(new Map([[id("moon.water"), "not_me"], [id("moon.s3"), "fits"]]));
    expect(out.get(id("moon.s3"))).toBe("fits");
    expect(out.get(id("moon.s7"))).toBe("not_me");
  });
});
