/** Angle helpers. All angles are degrees. Full precision is kept; rounding is a presentation concern. */

/** Stable modulo into [0, 360). Handles negatives and the -0 / 360 edge. */
export function norm360(deg: number): number {
  const r = deg % 360;
  const v = r < 0 ? r + 360 : r;
  return v >= 360 ? 0 : v + 0; // "+ 0" turns -0 into 0
}

/** Signed shortest difference a - b in [-180, 180). */
export function signedDiff(a: number, b: number): number {
  return norm360(a - b + 180) - 180;
}

/** Index 0..11 of the 30-degree segment containing the longitude. */
export function segment30(longitude: number): number {
  return Math.floor(norm360(longitude) / 30);
}
