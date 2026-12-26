import { afterAll, describe, expect, it } from "vitest";
import { PERSONAL_TIMING_DISCLOSURE_VERSION, TimingProfile } from "@peermindful/contracts";
import { toBirthInput, type BirthInputs } from "../src/domain/birth-inputs.js";
import { AstroTimingEngine } from "../src/index.js";
import { call, consentBody, makeInternal, makeWorker, startHarness, timingBody, uid, type Harness } from "./helpers.js";

const engine = new AstroTimingEngine();

async function nature(date: string, over: Partial<BirthInputs> = {}) {
  await engine.ready();
  const inputs: BirthInputs = { birth_date: date, birth_time: null, place_text: "", latitude: null, longitude: null, timezone: null, ...over };
  const prepared = engine.prepare("western_tropical_v0", toBirthInput(engine, inputs, "unknown"));
  if (!prepared.ok) throw new Error(prepared.code);
  const result = engine.nature(prepared.value);
  if (!result.ok) throw new Error(result.code);
  const bodies = (prepared.value.handle as { bodies: { body: string; signIndex: number | null; usable: boolean }[] }).bodies;
  return {
    sources: new Set(result.value.factors.flatMap((f) => f.sources)),
    body: (id: string) => bodies.find((b) => b.body === id)!,
    excluded: result.value.excluded,
  };
}

describe("date-only births are read across every time zone", () => {
  it("cusp day: a Sun that changes sign somewhere on that date is unknown and gives no trait", async () => {
    const n = await nature("1993-03-21");
    expect(n.body("sun").signIndex).toBeNull();
    expect(n.sources.has("sun")).toBe(false);
    expect(n.excluded).toContainEqual({ point: "sun", reason: "sign_changes_on_birth_day" });
  });

  it("normal day: the Sun is still used", async () => {
    const n = await nature("1993-05-05");
    expect(n.body("sun").signIndex).toBe(1);
    expect(n.sources.has("sun")).toBe(true);
    expect(n.sources.has("moon")).toBe(false);
    expect(n.sources.has("ascendant")).toBe(false);
  });

  it("Moon sign change day: the Moon sign is unknown and the Moon gives no trait", async () => {
    await engine.ready();
    // The first day of May 1993 on which the Moon changes sign within the window.
    let found = 0;
    for (let d = 1; d <= 5 && found === 0; d++) {
      const n = await nature(`1993-05-0${d}`);
      if (n.body("moon").signIndex === null) {
        found = d;
        expect(n.body("moon").usable).toBe(false);
        expect(n.sources.has("moon")).toBe(false);
      }
    }
    expect(found).toBeGreaterThan(0);
  });

  it("with a zone but no time, only that local day counts", async () => {
    // Auckland: the Sun changes sign during the local 21 March 1993, but not during the local 20 March.
    expect((await nature("1993-03-21", { timezone: "Pacific/Auckland" })).body("sun").signIndex).toBeNull();
    expect((await nature("1993-03-20", { timezone: "Pacific/Auckland" })).body("sun").signIndex).toBe(11);
    expect((await nature("1993-03-20")).body("sun").signIndex).toBeNull();
  });
});

describe("birth times around a clock change", () => {
  const open: Harness[] = [];
  afterAll(async () => { for (const h of open) await h.close(); });

  const newYork = { text: "New York, New York, United States", latitude: 40.7128, longitude: -74.006, timezone: "America/New_York" };
  const body = (date: string, time: string, over: object = {}) => timingBody({ birth_date: date, birth_time: time, birth_place: newYork, ...over });
  async function setup() {
    const h = await startHarness();
    open.push(h);
    const u = uid();
    await makeInternal(h, u);
    await call(h, u, "POST", "/v1/consents", consentBody("personal_timing"));
    const put = (b: object) => call(h, u, "PUT", "/v1/me/timing-profile", b);
    return { h, u, put };
  }

  it("refuses a repeated time without a choice, stores the choice and becomes ready", async () => {
    const { h, u, put } = await setup();
    const refused = await put(body("1998-10-25", "01:30"));
    expect(refused.status).toBe(400);
    expect(refused.body.error.code).toBe("validation_failed");
    expect(refused.body.error.details.issues).toEqual([{ path: "birth_time", code: "birth_time_repeated" }]);
    expect((await call(h, u, "GET", "/v1/me/timing-profile")).status).toBe(404);

    const saved = await put(body("1998-10-25", "01:30", { time_fold: "later" }));
    expect(saved.status).toBe(200);
    expect(TimingProfile.parse(saved.body).time_fold).toBe("later");
    await makeWorker(h, engine).tick();
    const read = await call(h, u, "GET", "/v1/me/timing-profile");
    expect(read.body).toMatchObject({ readiness: "ready", readiness_reason: null, time_fold: "later" });
    // The stored answer reaches the calculation: 01:30 the second time is 06:30 UTC, the first time 05:30 UTC.
    const at = (birth_time_fold: "earlier" | "later") => {
      const inputs: BirthInputs = { birth_date: "1998-10-25", birth_time: "01:30", place_text: newYork.text, latitude: newYork.latitude, longitude: newYork.longitude, timezone: newYork.timezone, birth_time_fold };
      const prepared = engine.prepare("western_tropical_v0", toBirthInput(engine, inputs, "exact"));
      if (!prepared.ok) throw new Error(prepared.code);
      return (prepared.value.handle as { provenance: { instant_utc: string } }).provenance.instant_utc;
    };
    expect(at("later")).toBe("1998-10-25T06:30:00.000Z");
    expect(at("earlier")).toBe("1998-10-25T05:30:00.000Z");
  });

  it("refuses a time that never happened with its own code", async () => {
    const { put } = await setup();
    const r = await put(body("1998-04-05", "02:30"));
    expect(r.status).toBe(400);
    expect(r.body.error.details.issues).toEqual([{ path: "birth_time", code: "birth_time_skipped" }]);
  });

  it("applies the same checks to a saved person and keeps the answer while the moment is unchanged", async () => {
    const { h, u } = await setup();
    const sam = { display_name: "Sam", relationship: "friend", birth_date: "1998-10-25", birth_time: "01:30", birth_place: newYork };
    const refused = await call(h, u, "POST", "/v1/people", sam);
    expect(refused.status).toBe(400);
    expect(refused.body.error.details.issues).toEqual([{ path: "birth_time", code: "birth_time_repeated" }]);
    const skipped = await call(h, u, "POST", "/v1/people", { ...sam, birth_date: "1998-04-05", birth_time: "02:30" });
    expect(skipped.body.error.details.issues).toEqual([{ path: "birth_time", code: "birth_time_skipped" }]);

    const made = await call(h, u, "POST", "/v1/people", { ...sam, time_fold: "later" });
    expect(made.status).toBe(201);
    expect(made.body.time_fold).toBe("later");
    const url = `/v1/people/${made.body.id}`;
    const renamed = await call(h, u, "PATCH", url, { base_version: 1, display_name: "Sami" });
    expect(renamed.body).toMatchObject({ display_name: "Sami", time_fold: "later" });
    const moved = await call(h, u, "PATCH", url, { base_version: 2, birth_date: "1990-10-28" });
    expect(moved.body.error.details.issues).toEqual([{ path: "birth_time", code: "birth_time_repeated" }]);
    const cleared = await call(h, u, "PATCH", url, { base_version: 2, birth_time: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body).not.toHaveProperty("time_fold");
  });

  it("drops a choice that was not needed and refuses one without a time", async () => {
    const { put } = await setup();
    const saved = await put(body("1998-06-01", "01:30", { time_fold: "earlier" }));
    expect(saved.status).toBe(200);
    expect(saved.body).not.toHaveProperty("time_fold");
    const bad = await put({ base_version: 1, birth_date: "1998-06-01", time_fold: "earlier", disclosure_version: PERSONAL_TIMING_DISCLOSURE_VERSION });
    expect(bad.status).toBe(400);
  });
});
