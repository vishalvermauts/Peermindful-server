/**
 * Golden reference fixtures. Every expected value names an independent source.
 * Tolerances are stated per fixture and are ASSERTIONS of the precision we rely on.
 */

/** J2000.0 = 2000-01-01 12:00:00 TT. TT-UTC was 64.184 s then, so the UTC instant is 11:58:55.816. */
export const J2000_UTC = "2000-01-01T11:58:55.816Z";

export const J2000_FIXTURES = {
  /**
   * Sun apparent geocentric ecliptic longitude at J2000.0.
   * Note: 280.46 deg (the commonly quoted figure) is the Sun's MEAN longitude L0 = 280.46646 deg
   * (Meeus, Astronomical Algorithms 2nd ed., eq. 25.2 at T=0). The apparent longitude is about 280.37 deg
   * after the equation of centre (-0.0843) and aberration/nutation corrections. Meeus ch. 25 low-precision
   * method gives 280.3726; Swiss Ephemeris and astronomy-engine (independent, MIT) give 280.368.
   */
  sunApparentLongitudeDeg: { value: 280.3726, toleranceDeg: 0.01, source: "Meeus AA 2nd ed. ch. 25 (low accuracy, ~0.01 deg)" },
  /** Meeus ch. 12, eq. 12.4: mean sidereal time at Greenwich at JD 2451545.0 UT = 280.46061837 deg (apparent differs by <0.005). */
  siderealTimeGreenwichDeg: { value: 280.46061837, toleranceDeg: 0.01, source: "Meeus AA 2nd ed. eq. 12.4" },
  /** Meeus ch. 47, eq. 47.7: mean longitude of the Moon's ascending node at T=0 = 125.0445479 deg. */
  meanNodeLongitudeDeg: { value: 125.0445479, toleranceDeg: 0.01, source: "Meeus AA 2nd ed. eq. 47.7" },
  /** Lahiri (Chitrapaksha) ayanamsa at J2000 is 23 deg 51 arcmin ~ 23.85 deg (Indian Astronomical Ephemeris / Lahiri tables). */
  lahiriAyanamsaDeg: { value: 23.85, toleranceDeg: 0.02, source: "Lahiri ayanamsa tables (23d51m at 2000.0)" },
} as const;

/** Instants used for the cross-check against astronomy-engine (MIT, independent implementation). */
export const CROSS_CHECK_INSTANTS = [
  J2000_UTC,
  "1985-06-15T08:30:00Z",
  "1952-11-03T21:10:00Z",
  "2026-12-17T00:00:00Z",
  "2031-03-20T12:00:00Z",
];
