import { SwissEphemerisAdapter } from "../src/swiss-adapter.js";
import { instantFromEpochMs, type Instant } from "../src/types.js";

export const adapter = new SwissEphemerisAdapter();
export const utc = (iso: string): Instant => instantFromEpochMs(Date.parse(iso));
