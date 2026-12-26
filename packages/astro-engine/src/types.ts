import type { Brand } from "./brand.js";

/** An absolute point in time (milliseconds since the Unix epoch, UTC). Never a wall-clock value. */
export type Instant = Brand<number, "Instant">;
export const instantFromEpochMs = (ms: number): Instant => {
  if (!Number.isFinite(ms)) throw new RangeError("Instant must be a finite number of milliseconds");
  return ms as Instant;
};
export const instantToIso = (i: Instant): string => new Date(i).toISOString();

/** A civil date-time in an IANA zone. Not an instant until resolved. */
export interface WallClock {
  /** "YYYY-MM-DDTHH:mm" or "YYYY-MM-DDTHH:mm:ss" (no offset). */
  readonly localDateTime: string;
  readonly ianaTz: string;
}

export interface GeoPoint {
  readonly latitudeDeg: number;
  /** East positive. */
  readonly longitudeDeg: number;
}

export type BodyId =
  | "sun"
  | "moon"
  | "mercury"
  | "venus"
  | "mars"
  | "jupiter"
  | "saturn"
  | "uranus"
  | "neptune"
  | "pluto"
  | "mean_node"
  | "true_node"
  | "chiron";

export interface BodyPosition {
  readonly body: BodyId;
  /** Geocentric apparent ecliptic longitude of date, tropical, degrees [0,360). */
  readonly longitudeDeg: number;
  readonly latitudeDeg: number;
  /** Degrees per day; negative means retrograde motion. */
  readonly speedLongitudeDegPerDay: number;
}

export type HouseSystemId = "placidus" | "whole_sign";

export interface HouseResult {
  /** The system actually used (may differ from requested after policy fallback). */
  readonly systemUsed: HouseSystemId;
  readonly systemRequested: HouseSystemId;
  readonly fallbackApplied: boolean;
  /** Tropical longitudes of cusps 1..12 (index 0 = house 1). */
  readonly cuspsDeg: readonly number[];
  readonly ascendantDeg: number;
  readonly midheavenDeg: number;
  /** Tropical longitude of the vertex (the western intersection of the prime vertical and the ecliptic). */
  readonly vertexDeg: number;
}

export interface EngineId {
  readonly name: string;
  readonly version: string;
  readonly dataVersion: string;
}

export type HealthStatus = { readonly ok: true; readonly engine: EngineId } | { readonly ok: false; readonly reason: string };

export type AyanamsaModel = "lahiri";
