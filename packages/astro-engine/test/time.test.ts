import { describe, expect, it } from "vitest";
import { instantToIso } from "../src/types.js";
import { adapter, utc } from "./helpers.js";
import { formatInstantInZone, localDayWindow, wallClockToInstant } from "../src/time.js";
import { instantFromEpochMs } from "../src/types.js";

describe("wall clock -> instant", () => {
  it("converts an ordinary Sydney time", () => {
    const r = wallClockToInstant({ localDateTime: "2026-12-20T09:00", ianaTz: "Australia/Sydney" });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(instantToIso(r.value.instant)).toBe("2026-12-19T22:00:00.000Z"); // AEDT +11
      expect(r.value.utcOffsetSeconds).toBe(11 * 3600);
      expect(r.value.tzdbVersion).not.toBe("unknown");
    }
  });

  it("DST gap (Sydney 2026-10-04 02:30 does not exist) returns an explicit error, never a guess", () => {
    const r = wallClockToInstant({ localDateTime: "2026-10-04T02:30", ianaTz: "Australia/Sydney" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("NONEXISTENT_LOCAL_TIME");
  });

  it("times either side of the gap resolve", () => {
    expect(wallClockToInstant({ localDateTime: "2026-10-04T01:59", ianaTz: "Australia/Sydney" }).ok).toBe(true);
    expect(wallClockToInstant({ localDateTime: "2026-10-04T03:00", ianaTz: "Australia/Sydney" }).ok).toBe(true);
  });

  it("DST fold (Sydney 2026-04-05 02:30 occurs twice) returns ambiguity with both candidates", () => {
    const r = wallClockToInstant({ localDateTime: "2026-04-05T02:30", ianaTz: "Australia/Sydney" });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("AMBIGUOUS_LOCAL_TIME");
      expect(r.error.details?.earlier).toBe("2026-04-04T15:30:00.000Z"); // AEDT +11
      expect(r.error.details?.later).toBe("2026-04-04T16:30:00.000Z"); // AEST +10
    }
  });

  it("an explicit caller choice resolves the fold, and only then", () => {
    const e = wallClockToInstant({ localDateTime: "2026-04-05T02:30", ianaTz: "Australia/Sydney" }, "earlier");
    const l = wallClockToInstant({ localDateTime: "2026-04-05T02:30", ianaTz: "Australia/Sydney" }, "later");
    expect(e.ok && l.ok).toBe(true);
    if (e.ok && l.ok) {
      expect(l.value.instant - e.value.instant).toBe(3600_000);
      expect(e.value.ambiguityResolvedByCaller).toBe(true);
    }
  });

  it("a choice does not make a nonexistent time exist", () => {
    const r = wallClockToInstant({ localDateTime: "2026-10-04T02:30", ianaTz: "Australia/Sydney" }, "later");
    expect(r.ok).toBe(false);
  });

  it("northern hemisphere gap and fold (New York 2026)", () => {
    const gap = wallClockToInstant({ localDateTime: "2026-03-08T02:30", ianaTz: "America/New_York" });
    const fold = wallClockToInstant({ localDateTime: "2026-11-01T01:30", ianaTz: "America/New_York" });
    expect(!gap.ok && gap.error.code).toBe("NONEXISTENT_LOCAL_TIME");
    expect(!fold.ok && fold.error.code).toBe("AMBIGUOUS_LOCAL_TIME");
  });

  it("uses historical rules: London had +01:00 all year in 1970 (British Standard Time)", () => {
    const r = wallClockToInstant({ localDateTime: "1970-01-15T12:00", ianaTz: "Europe/London" });
    expect(r.ok && instantToIso(r.value.instant)).toBe("1970-01-15T11:00:00.000Z");
  });

  it("uses historical rules: pre-standard-time local mean time offsets keep second precision", () => {
    const r = wallClockToInstant({ localDateTime: "1850-06-01T12:00", ianaTz: "America/New_York" });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.utcOffsetSeconds).toBe(-(4 * 3600 + 56 * 60 + 2)); // LMT -4:56:02
  });

  it("changing the IANA zone with the same wall-clock fields changes the instant", () => {
    const a = wallClockToInstant({ localDateTime: "2000-06-01T12:00", ianaTz: "Europe/Paris" });
    const b = wallClockToInstant({ localDateTime: "2000-06-01T12:00", ianaTz: "Asia/Tokyo" });
    expect(a.ok && b.ok && a.value.instant !== b.value.instant).toBe(true);
  });

  it("rejects malformed input instead of defaulting", () => {
    for (const bad of ["2026-02-30T10:00", "2026-13-01T10:00", "2026-01-01T25:00", "2026-01-01", "garbage"]) {
      const r = wallClockToInstant({ localDateTime: bad, ianaTz: "UTC" });
      expect(!r.ok && r.error.code, bad).toBe("INVALID_INPUT");
    }
    const tz = wallClockToInstant({ localDateTime: "2026-01-01T10:00", ianaTz: "Mars/Olympus" });
    expect(!tz.ok && tz.error.code).toBe("INVALID_INPUT");
  });

  it("accepts a leap day only in leap years", () => {
    expect(wallClockToInstant({ localDateTime: "2024-02-29T10:00", ianaTz: "UTC" }).ok).toBe(true);
    expect(wallClockToInstant({ localDateTime: "2025-02-29T10:00", ianaTz: "UTC" }).ok).toBe(false);
  });
});

describe("local day windows", () => {
  it("is 24h normally and 23h / 25h on DST days", () => {
    const len = (date: string, tz: string): number => {
      const w = localDayWindow(date, tz);
      if (!w.ok) throw new Error(w.error.message);
      return (w.value.end - w.value.start) / 3600_000;
    };
    expect(len("2026-12-20", "Australia/Sydney")).toBe(24);
    expect(len("2026-10-04", "Australia/Sydney")).toBe(23);
    expect(len("2026-04-05", "Australia/Sydney")).toBe(25);
  });

  it("formats window edges with the local offset", () => {
    const w = localDayWindow("2026-12-20", "Australia/Sydney");
    expect(w.ok && formatInstantInZone(w.value.start, "Australia/Sydney")).toBe("2026-12-20T00:00:00+11:00");
  });

  it("handles a zone whose midnight does not exist (America/Sao_Paulo 2018-11-04)", () => {
    const w = localDayWindow("2018-11-04", "America/Sao_Paulo");
    expect(w.ok).toBe(true);
    if (w.ok) expect(formatInstantInZone(w.value.start, "America/Sao_Paulo")).toBe("2018-11-04T01:00:00-02:00");
  });
});

describe("same instant, same positions regardless of process timezone", () => {
  it("positions and wall-clock resolution do not depend on process.env.TZ", () => {
    const original = process.env.TZ;
    const results: string[] = [];
    const offsets: number[] = [];
    try {
      for (const tz of ["UTC", "Pacific/Auckland", "America/Los_Angeles", "Asia/Kolkata"]) {
        process.env.TZ = tz;
        offsets.push(new Date(Date.UTC(2026, 6, 1)).getTimezoneOffset());
        const t = utc("1990-07-04T03:25:00Z");
        const pos = adapter.positions(t, ["sun", "moon", "mars"]);
        const wc = wallClockToInstant({ localDateTime: "1990-07-04T13:25", ianaTz: "Australia/Brisbane" });
        const st = adapter.siderealTime(t, { latitudeDeg: -27.47, longitudeDeg: 153.03 });
        results.push(JSON.stringify({ pos, wc: wc.ok ? wc.value.instant : null, st }));
      }
    } finally {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    }
    // Prove the process timezone really did change between runs.
    expect(new Set(offsets).size).toBeGreaterThan(2);
    expect(new Set(results).size).toBe(1);
    expect(instantFromEpochMs(Date.parse("1990-07-04T03:25:00Z"))).toBe(Date.parse("1990-07-04T03:25:00Z"));
  });
});
