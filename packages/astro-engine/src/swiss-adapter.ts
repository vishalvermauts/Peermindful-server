import * as swe from "swisseph3";
import type { EphemerisAdapter } from "./adapter.js";
import { norm360 } from "./angles.js";
import { EphemerisFailure } from "./errors.js";
import type {
  AyanamsaModel,
  BodyId,
  BodyPosition,
  EngineId,
  GeoPoint,
  HealthStatus,
  HouseResult,
  HouseSystemId,
  Instant,
} from "./types.js";

/**
 * Swiss Ephemeris 3 via the `swisseph3` binding (AGPL/Professional dual licence).
 * DEV / INTERNAL ONLY until DEC-041 (see README NOTICE). All vendor types stay in this file.
 *
 * Data: built-in DE441 for 1200-2400 CE, no ephemeris files loaded. Outside that range
 * the adapter throws EphemerisFailure("OUT_OF_EPHEMERIS_RANGE") rather than degrade silently.
 */

const UNIX_EPOCH_JD = 2440587.5;
const MS_PER_DAY = 86_400_000;
const FLAGS = swe.constants.SEFLG_SWIEPH | swe.constants.SEFLG_SPEED;

const BODY_CODE: Readonly<Record<BodyId, number>> = {
  sun: swe.constants.SE_SUN,
  moon: swe.constants.SE_MOON,
  mercury: swe.constants.SE_MERCURY,
  venus: swe.constants.SE_VENUS,
  mars: swe.constants.SE_MARS,
  jupiter: swe.constants.SE_JUPITER,
  saturn: swe.constants.SE_SATURN,
  uranus: swe.constants.SE_URANUS,
  neptune: swe.constants.SE_NEPTUNE,
  pluto: swe.constants.SE_PLUTO,
  mean_node: swe.constants.SE_MEAN_NODE,
  true_node: swe.constants.SE_TRUE_NODE,
  chiron: swe.constants.SE_CHIRON,
};

const AYANAMSA_MODE: Readonly<Record<AyanamsaModel, number>> = {
  lahiri: swe.constants.SE_SIDM_LAHIRI,
};

const HOUSE_CODE: Readonly<Record<HouseSystemId, string>> = { placidus: "P", whole_sign: "W" };

/** Supported range of the built-in DE441 data, as UTC years (exclusive margins keep clear of the edges). */
const MIN_YEAR = 1201;
const MAX_YEAR = 2399;
const MIN_MS = Date.UTC(MIN_YEAR, 0, 1);
const MAX_MS = Date.UTC(MAX_YEAR, 11, 31);

/** Julian Day on the UT scale. UTC is used as UT1 (|UT1-UTC| < 0.9 s, far below ephemeris needs). */
export function julianDayUt(instant: Instant): number {
  return instant / MS_PER_DAY + UNIX_EPOCH_JD;
}

export class SwissEphemerisAdapter implements EphemerisAdapter {
  engineId(): EngineId {
    return {
      name: "swisseph3",
      version: swe.version(),
      dataVersion: "SE3 built-in DE441 (1200-2400 CE); no data files; ΔT by Swiss Ephemeris",
    };
  }

  positions(instant: Instant, bodies: readonly BodyId[]): BodyPosition[] {
    const jd = this.checkedJd(instant);
    return bodies.map((body) => {
      const res = swe.calc_ut(jd, BODY_CODE[body], FLAGS);
      if (res.error !== "" || res.flag < 0) {
        throw new EphemerisFailure("ENGINE_FAILURE", `calc failed for ${body}: ${res.error || `flag ${res.flag}`}`);
      }
      const [lon, lat, , speedLon] = res.data;
      return {
        body,
        longitudeDeg: norm360(lon),
        latitudeDeg: lat,
        speedLongitudeDegPerDay: speedLon,
      };
    });
  }

  siderealTime(instant: Instant, location: GeoPoint): number {
    const greenwichHours = swe.sidtime(this.checkedJd(instant));
    return norm360(greenwichHours * 15 + location.longitudeDeg);
  }

  houses(
    instant: Instant,
    location: GeoPoint,
    system: HouseSystemId,
    maxAbsLatitudeForPrimaryDeg: number,
  ): HouseResult {
    const jd = this.checkedJd(instant);
    const fallbackApplied = system === "placidus" && Math.abs(location.latitudeDeg) > maxAbsLatitudeForPrimaryDeg;
    const systemUsed: HouseSystemId = fallbackApplied ? "whole_sign" : system;
    const res = swe.houses_ex2(jd, 0, location.latitudeDeg, location.longitudeDeg, HOUSE_CODE[systemUsed]);
    if (res.flag < 0 || res.error !== "") {
      throw new EphemerisFailure("ENGINE_FAILURE", `houses failed (${systemUsed}): ${res.error || `flag ${res.flag}`}`);
    }
    const cusps = Array.from(res.data.houses).slice(1, 13).map(norm360);
    if (cusps.length !== 12) throw new EphemerisFailure("ENGINE_FAILURE", "house cusp array has unexpected length");
    const ascendant = res.data.points[0];
    const midheaven = res.data.points[1];
    // ascmc order: ascendant, midheaven, ARMC, vertex.
    const vertex = res.data.points[3];
    if (ascendant === undefined || midheaven === undefined || vertex === undefined) {
      throw new EphemerisFailure("ENGINE_FAILURE", "house angles missing");
    }
    return {
      systemUsed,
      systemRequested: system,
      fallbackApplied,
      cuspsDeg: cusps,
      ascendantDeg: norm360(ascendant),
      midheavenDeg: norm360(midheaven),
      vertexDeg: norm360(vertex),
    };
  }

  ayanamsa(instant: Instant, model: AyanamsaModel): number {
    const jd = this.checkedJd(instant);
    // The sidereal mode is process-global in the C library, so set it immediately before every read.
    swe.set_sid_mode(AYANAMSA_MODE[model], 0, 0);
    const res = swe.get_ayanamsa_ex_ut(jd, swe.constants.SEFLG_SWIEPH);
    if (res.error !== "" || res.flag < 0) {
      throw new EphemerisFailure("ENGINE_FAILURE", `ayanamsa failed: ${res.error || `flag ${res.flag}`}`);
    }
    return res.data;
  }

  healthCheck(): HealthStatus {
    try {
      // J2000.0 (2000-01-01 12:00 TT): apparent Sun longitude is about 280.37 degrees.
      const sun = this.positions(Date.UTC(2000, 0, 1, 11, 58, 56, 0) as Instant, ["sun"])[0];
      if (sun === undefined || Math.abs(sun.longitudeDeg - 280.37) > 0.05) {
        return { ok: false, reason: "reference position out of tolerance" };
      }
      return { ok: true, engine: this.engineId() };
    } catch (e) {
      return { ok: false, reason: e instanceof Error ? e.message : "unknown failure" };
    }
  }

  private checkedJd(instant: Instant): number {
    if (instant < MIN_MS || instant > MAX_MS) {
      throw new EphemerisFailure(
        "OUT_OF_EPHEMERIS_RANGE",
        `instant outside built-in ephemeris range ${MIN_YEAR}-${MAX_YEAR}`,
      );
    }
    return julianDayUt(instant);
  }
}
