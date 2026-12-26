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
 * Tradition-neutral astronomy boundary. Returns numbers only: no prose, no interpretation.
 * Implementations must keep vendor types private so the engine can be swapped (ADR-002).
 *
 * Conventions every implementation must document and honour:
 * - positions: geocentric, apparent, true ecliptic and equinox of date, tropical, degrees.
 * - input time: UTC instant; implementations convert to the time scale they need.
 */
export interface EphemerisAdapter {
  engineId(): EngineId;
  positions(instant: Instant, bodies: readonly BodyId[]): BodyPosition[];
  /** Local apparent sidereal time in degrees [0,360) for an east-positive longitude. */
  siderealTime(instant: Instant, location: GeoPoint): number;
  /** Ascendant, midheaven and 12 cusps (tropical). Applies the documented high-latitude policy. */
  houses(instant: Instant, location: GeoPoint, system: HouseSystemId, maxAbsLatitudeForPrimaryDeg: number): HouseResult;
  /** Offset to subtract from a tropical longitude to obtain the sidereal longitude, degrees. */
  ayanamsa(instant: Instant, model: AyanamsaModel): number;
  healthCheck(): HealthStatus;
}
