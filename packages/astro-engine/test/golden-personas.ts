/**
 * Golden personas: SYNTHETIC people only (DEC-069). Never add a real person's birth data here.
 * `expectedUtc` is written by hand from the published zone rule in `rule`, so it does not depend on our adapter or on Intl.
 */
export interface GoldenPersona {
  readonly key: string;
  readonly name: string;
  readonly why: string;
  readonly date: string;
  /** null = the person does not know their birth time. */
  readonly time: string | null;
  readonly city: string;
  readonly country: string;
  readonly latitude: number;
  readonly longitude: number;
  readonly timezone: string;
  readonly rule: string;
  /** null when the birth time is unknown. */
  readonly expectedUtc: string | null;
}

export const GOLDEN_PERSONAS: readonly GoldenPersona[] = [
  { key: "london", name: "Rowan Test", why: "Northern winter birth, offset zero (GMT)", date: "1990-01-15", time: "08:20", city: "London", country: "GB", latitude: 51.5074, longitude: -0.1278, timezone: "Europe/London", rule: "GMT, +00:00", expectedUtc: "1990-01-15T08:20:00Z" },
  { key: "sydney", name: "Marlee Test", why: "Southern hemisphere (negative latitude), standard time in the southern winter", date: "1985-07-22", time: "16:45", city: "Sydney", country: "AU", latitude: -33.8688, longitude: 151.2093, timezone: "Australia/Sydney", rule: "AEST, +10:00", expectedUtc: "1985-07-22T06:45:00Z" },
  { key: "mumbai", name: "Priya Test", why: "Half-hour offset, early morning birth near sunrise", date: "1993-11-05", time: "05:50", city: "Mumbai", country: "IN", latitude: 19.076, longitude: 72.8777, timezone: "Asia/Kolkata", rule: "IST, +05:30", expectedUtc: "1993-11-05T00:20:00Z" },
  { key: "newyork", name: "Dana Test", why: "US spring-forward night: 02:00 to 03:00 did not exist, born at 03:15", date: "1998-04-05", time: "03:15", city: "New York", country: "US", latitude: 40.7128, longitude: -74.006, timezone: "America/New_York", rule: "EDT, -04:00 from 02:00 that night", expectedUtc: "1998-04-05T07:15:00Z" },
  { key: "reykjavik", name: "Ari Test", why: "High latitude (64.1 N, just under the 66 degree house fallback), midsummer late evening", date: "1996-06-21", time: "23:10", city: "Reykjavik", country: "IS", latitude: 64.1466, longitude: -21.9426, timezone: "Atlantic/Reykjavik", rule: "GMT all year, +00:00", expectedUtc: "1996-06-21T23:10:00Z" },
  { key: "losangeles", name: "Casey Test", why: "Minutes before local midnight on New Year's Eve: UTC date and year both roll over", date: "1988-12-31", time: "23:56", city: "Los Angeles", country: "US", latitude: 34.0522, longitude: -118.2437, timezone: "America/Los_Angeles", rule: "PST, -08:00", expectedUtc: "1989-01-01T07:56:00Z" },
  { key: "singapore", name: "Wei Test", why: "1950s birth under a historic half-hour offset that no longer exists", date: "1955-03-10", time: "07:40", city: "Singapore", country: "SG", latitude: 1.3521, longitude: 103.8198, timezone: "Asia/Singapore", rule: "Malaya time, +07:30 (1946 to 1981)", expectedUtc: "1955-03-10T00:10:00Z" },
  { key: "auckland", name: "Tui Test", why: "Birth time unknown, born on an equinox day: the Sun changes sign during the LOCAL day but not during the UTC day", date: "1993-03-21", time: null, city: "Auckland", country: "NZ", latitude: -36.8485, longitude: 174.7633, timezone: "Pacific/Auckland", rule: "NZDT ended 21 March 1993; the local day starts at +13:00", expectedUtc: null },
];
