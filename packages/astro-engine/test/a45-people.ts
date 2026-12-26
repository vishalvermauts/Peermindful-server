import type { BirthInput } from "../src/natal.js";

/**
 * The five birth records used in the A45 measurement. Synthetic or founder test data; not real user data.
 * Asha and Synth2 have exact birth time (Synth2's location is central London, a convention for the test only).
 */
export const A45_PEOPLE: readonly { readonly name: string; readonly birth: BirthInput }[] = [
  { name: "Tom", birth: { date: "1985-11-02", ianaTz: "Europe/London", timePrecision: "unknown" } },
  { name: "Lena", birth: { date: "1978-07-30", ianaTz: "Europe/London", timePrecision: "unknown" } },
  {
    name: "Asha",
    birth: { date: "1992-03-14", ianaTz: "Asia/Kolkata", timePrecision: "exact", localTime: "07:45", location: { latitudeDeg: 19.076, longitudeDeg: 72.8777 } },
  },
  { name: "Synth1", birth: { date: "1971-09-23", ianaTz: "Europe/London", timePrecision: "unknown" } },
  {
    name: "Synth2",
    birth: { date: "2001-04-10", ianaTz: "Europe/London", timePrecision: "exact", localTime: "12:00", location: { latitudeDeg: 51.5074, longitudeDeg: -0.1278 } },
  },
];
