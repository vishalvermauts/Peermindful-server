import { wallClockToInstant } from "@peermindful/astro-engine/time";
import type { EnvelopeCrypto, Sealed } from "../crypto/envelope.js";
import type { UserTx } from "../db/database.js";
import type { BirthInput, TimingEngine } from "../engine/timing-engine.js";
import { AppError } from "../errors.js";
import { PermanentFailure } from "../worker/failure.js";

/** Same purpose string as domain/timing.ts: the AAD binds the sealed inputs to the user and this purpose. */
export const BIRTH_PURPOSE = "birth_profile.inputs";

export interface BirthInputs {
  birth_date: string;
  birth_time: string | null;
  place_text: string;
  latitude: number | null;
  longitude: number | null;
  timezone: string | null;
  /** Present only when `birth_time` happened twice that night and the user said which. */
  birth_time_fold?: TimeFold;
}
export type TimeFold = "earlier" | "later";
export type Precision = BirthInput["timePrecision"];

const timeRefused = (code: "birth_time_repeated" | "birth_time_skipped", message: string): AppError =>
  new AppError("validation_failed", message, { issues: [{ path: "birth_time", code }] });

/**
 * Checks an entered wall-clock time against the clock changes of its zone before it is stored. A time that never
 * happened, or happened twice with no answer about which, is refused. Returns the answer only when it was needed.
 */
export function checkBirthTime(date: string, time: string, timezone: string, fold: TimeFold | undefined): TimeFold | undefined {
  const r = wallClockToInstant({ localDateTime: `${date}T${time}`, ianaTz: timezone }, fold);
  if (r.ok) return r.value.ambiguityResolvedByCaller ? fold : undefined;
  if (r.error.code === "AMBIGUOUS_LOCAL_TIME") throw timeRefused("birth_time_repeated", "This time happened twice that night. Choose the first or the second time.");
  if (r.error.code === "NONEXISTENT_LOCAL_TIME") throw timeRefused("birth_time_skipped", "This time did not happen that night because the clocks went forward. Check the time or leave it blank.");
  return undefined; // an unknown zone is reported by the calculation, as before
}

/**
 * Opens the user's birth inputs. Decryption happens inside the vault role callback; the plaintext then lives only in
 * memory for the calculation. Returns null when the user has no birth profile.
 */
export async function openBirthInputs(tx: UserTx, crypto: EnvelopeCrypto): Promise<{ inputs: BirthInputs; precision: Precision; version: number } | null> {
  return tx.vault(async (q) => {
    const row = (
      await q.query<{ inputs_sealed: Sealed; time_precision: Precision; version: number }>(
        "SELECT inputs_sealed, time_precision, version FROM vault.birth_profiles WHERE user_id=$1",
        [tx.userId],
      )
    )[0];
    if (!row) return null;
    return { inputs: await crypto.open<BirthInputs>(row.inputs_sealed, tx.userId, BIRTH_PURPOSE), precision: row.time_precision, version: row.version };
  });
}

/**
 * Maps stored inputs to the engine's input. Nothing is inferred (PM-TIME-005): a missing birth timezone, or an exact
 * time without coordinates, is a permanent failure the user can fix by correcting their details.
 */
export function toBirthInput(engine: Pick<TimingEngine, "isValidTimezone">, i: BirthInputs, precision: Precision): BirthInput {
  // A birth date alone (no time, DEC-065) needs no time zone: the date is then read across every zone, so nothing that
  // depends on where the person was born is reported as certain. Any given time still requires a time zone.
  const tz = i.timezone ?? (precision === "unknown" ? "UTC" : null);
  if (!tz) throw new PermanentFailure("birth_timezone_required");
  if (!engine.isValidTimezone(tz)) throw new PermanentFailure("invalid_birth_input");
  const hasLocation = i.latitude !== null && i.longitude !== null;
  if (precision === "exact" && !hasLocation) throw new PermanentFailure("birth_location_required");
  return {
    date: i.birth_date,
    ianaTz: tz,
    timePrecision: precision,
    ...(precision === "unknown" && !i.timezone ? { anyTimezone: true } : {}),
    ...(precision === "exact" && i.birth_time_fold ? { ambiguityChoice: i.birth_time_fold } : {}),
    ...(precision !== "unknown" && i.birth_time ? { localTime: i.birth_time } : {}),
    ...(hasLocation ? { location: { latitudeDeg: i.latitude as number, longitudeDeg: i.longitude as number } } : {}),
  };
}
