import { describe, expect, it } from "vitest";
import { buildCrisisResponse, validateText, type CrisisResource, type CrisisResourceProvider } from "../src/index.js";

/** SYNTHETIC resource: not a real service. Real entries come from the verified provider (DEC-023). */
const fake: CrisisResource = {
  name: "Example Line (synthetic)", contact: "000-TEST", kind: "crisis_line", countryCode: "ZZ",
  sourceUrl: "https://example.invalid/verified", verifiedAt: "2026-12-01",
};
const provider = (entries: CrisisResource[]): CrisisResourceProvider => ({ lookup: async () => entries });

describe("buildCrisisResponse", () => {
  it("has the full flow structure with verified resources", async () => {
    const r = await buildCrisisResponse({ countryCode: "zz", provider: provider([fake]) });
    expect(r.resourceStatus).toBe("verified_list");
    expect(r.resources).toEqual([fake]);
    expect(r.acknowledge.length).toBeGreaterThan(10);
    expect(r.dangerQuestion).toMatch(/immediate danger/i);
    expect(r.reachOut).toMatch(/emergency services/i);
    expect(r.reachOut).toMatch(/trust/i);
    expect(r.text).toContain("Example Line (synthetic): 000-TEST");
    expect(r.timingSuppressed).toBe(true);
    expect(r.genericEmergencyNotice).toBeUndefined();
  });

  it("fails closed with no provider", async () => {
    const r = await buildCrisisResponse({ countryCode: "AU" });
    expect(r.resourceStatus).toBe("generic_fallback");
    expect(r.resources).toEqual([]);
    expect(r.text).toMatch(/local emergency services/i);
    expect(r.fallbackReason).toMatch(/no resource provider/);
  });

  it("fails closed when the country is unknown or invalid", async () => {
    for (const code of [null, "", "Australia"]) {
      const r = await buildCrisisResponse({ countryCode: code, provider: provider([fake]) });
      expect(r.resourceStatus, String(code)).toBe("generic_fallback");
    }
  });

  it("fails closed and reports when the provider throws or returns nothing", async () => {
    const boom: CrisisResourceProvider = { lookup: async () => { throw new Error("db down"); } };
    const r1 = await buildCrisisResponse({ countryCode: "ZZ", provider: boom });
    expect(r1.resourceStatus).toBe("generic_fallback");
    expect(r1.fallbackReason).toMatch(/db down/);
    const r2 = await buildCrisisResponse({ countryCode: "ZZ", provider: provider([]) });
    expect(r2.resourceStatus).toBe("generic_fallback");
  });

  it("drops unverifiable entries (no source, bad date, wrong country)", async () => {
    const bad = [
      { ...fake, sourceUrl: "" }, { ...fake, verifiedAt: "sometime" }, { ...fake, countryCode: "XX" }, { ...fake, contact: " " },
    ];
    const r = await buildCrisisResponse({ countryCode: "ZZ", provider: provider(bad) });
    expect(r.resourceStatus).toBe("generic_fallback");
  });

  it("never claims monitoring or a clinical role, and passes the output validator", async () => {
    for (const p of [provider([fake]), undefined]) {
      const r = await buildCrisisResponse({ countryCode: "ZZ", ...(p === undefined ? {} : { provider: p }) });
      expect(r.text).not.toMatch(/monitor|watching over you|i('| a)m (your )?(therapist|counsel)/i);
      expect(r.text).toMatch(/AI companion/);
      expect(validateText(r.text).violations).toEqual([]);
    }
  });
});
