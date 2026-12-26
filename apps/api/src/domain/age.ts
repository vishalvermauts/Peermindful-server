import { AppError } from "../errors.js";

/**
 * Minimum age to use PeerMindful, checked from the date of birth (DEC-065c).
 * PROPOSED, NOT APPROVED: 18 because of AI conversation and mental-wellbeing content. The founder has not confirmed it;
 * change it only here. Do not copy the number into client code: clients read it from `GET /v1/config/client` (`min_age`,
 * to shape the birth-year list) and from the `min_age` detail of the error.
 */
export const MIN_AGE = 18;

/** Whole years between an ISO date (YYYY-MM-DD) and `now` (UTC calendar date). */
export function ageOn(birthDate: string, now: Date): number {
  const [y, m, d] = birthDate.split("-").map(Number) as [number, number, number];
  let age = now.getUTCFullYear() - y;
  const before = now.getUTCMonth() + 1 < m || (now.getUTCMonth() + 1 === m && now.getUTCDate() < d);
  if (before) age -= 1;
  return age;
}

/** Throws `age_requirement_not_met` (403). The birth date is never put in the message or details. */
export function assertMinimumAge(birthDate: string, now: Date, minAge: number = MIN_AGE): void {
  if (ageOn(birthDate, now) < minAge) {
    throw new AppError("age_requirement_not_met", "You must be older to use this app", { min_age: minAge });
  }
}
