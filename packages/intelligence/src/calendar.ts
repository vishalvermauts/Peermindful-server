/**
 * Calendar facts for the Today card (KI-060): weekday, weekend and public holiday for a user-local date and country. Pure
 * and offline. Saturday and Sunday are the weekend in all four launch markets.
 *
 * Holiday table: FIXED-DATE national holidays for AU, IN, GB and US, plus Good Friday (computed) for AU, IN and GB. Other
 * moveable holidays (Easter Monday, Diwali, Eid, Thanksgiving,
 * monarch's or memorial Mondays) and state or regional holidays are out of scope. Sources, checked 2026-12-22
 * (docs/research/PUBLIC_HOLIDAYS_2026-12.md):
 *   AU https://www.nsw.gov.au/about-nsw/public-holidays
 *   IN https://cag.gov.in/uploads/media/closed-holidays-2026-069d8a7adbcbbf0-13268503.pdf (DoPT 12/2/2023-JCA list)
 *   GB https://www.gov.uk/bank-holidays (England and Wales)
 *   US https://www.opm.gov/policy-data-oversight/pay-leave/federal-holidays/
 */

export interface CalendarContext {
  /** English weekday name of the date. */
  readonly weekday: string;
  readonly weekend: boolean;
  /** Public holiday name, or null. Null also for a country outside the table. */
  readonly holiday: string | null;
}

interface Holiday {
  readonly month: number;
  readonly day: number;
  readonly name: string;
  /**
   * What happens when the date falls on a weekend: "next_weekday" adds a substitute on the next free weekday (GB, and
   * NSW additional days); "nearest_weekday" observes Saturday on Friday and Sunday on Monday (US federal).
   */
  readonly substitute?: "next_weekday" | "nearest_weekday";
}

const h = (month: number, day: number, name: string, substitute?: Holiday["substitute"]): Holiday =>
  ({ month, day, name, ...(substitute === undefined ? {} : { substitute }) });

const HOLIDAYS: Readonly<Record<string, readonly Holiday[]>> = {
  AU: [
    h(1, 1, "New Year's Day", "next_weekday"), h(1, 26, "Australia Day", "next_weekday"), h(4, 25, "Anzac Day"),
    h(12, 25, "Christmas Day", "next_weekday"), h(12, 26, "Boxing Day", "next_weekday"),
  ],
  // 1 January and 26 December are not gazetted holidays in India's central government list.
  IN: [h(1, 26, "Republic Day"), h(8, 15, "Independence Day"), h(10, 2, "Gandhi Jayanti"), h(12, 25, "Christmas Day")],
  GB: [h(1, 1, "New Year's Day", "next_weekday"), h(12, 25, "Christmas Day", "next_weekday"), h(12, 26, "Boxing Day", "next_weekday")],
  US: [
    h(1, 1, "New Year's Day", "nearest_weekday"), h(6, 19, "Juneteenth", "nearest_weekday"), h(7, 4, "Independence Day", "nearest_weekday"),
    h(11, 11, "Veterans Day", "nearest_weekday"), h(12, 25, "Christmas Day", "nearest_weekday"),
  ],
};

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
const DAY = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const isWeekend = (ms: number): boolean => new Date(ms).getUTCDay() % 6 === 0;

/** Every holiday date (actual and substitute) that one country's table gives for the holidays of one year. */
function datesFor(country: string, year: number): Map<string, string> {
  const out = new Map<string, string>();
  const table = HOLIDAYS[country] ?? [];
  for (const x of table) out.set(iso(Date.UTC(year, x.month - 1, x.day)), x.name);
  for (const x of table) {
    let at = Date.UTC(year, x.month - 1, x.day);
    if (x.substitute === undefined || !isWeekend(at)) continue;
    if (x.substitute === "nearest_weekday") at += new Date(at).getUTCDay() === 6 ? -DAY : DAY;
    else do at += DAY; while (isWeekend(at) || out.has(iso(at)));
    out.set(iso(at), `${x.name} (holiday)`);
  }
  return out;
}

/** Good Friday as YYYY-MM-DD: two days before Gregorian Easter Sunday (the anonymous Gregorian computus). */
export function goodFriday(year: number): string {
  const a = year % 19, b = Math.floor(year / 100), c = year % 100;
  const epact = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - epact - (c % 4)) % 7;
  const m = Math.floor((a + 11 * epact + 22 * l) / 451);
  const month = Math.floor((epact + l - 7 * m + 114) / 31);
  const sunday = ((epact + l - 7 * m + 114) % 31) + 1;
  return iso(Date.UTC(year, month - 1, sunday - 2));
}
const GOOD_FRIDAY_COUNTRIES: ReadonlySet<string> = new Set(["AU", "IN", "GB"]);

/**
 * A day when shops, markets and venues are widely closed or on reduced hours (PA-13): 25 December, 1 January and Good
 * Friday. Applied in every country, the US and India included: not suggesting an outing there costs nothing.
 */
export function isClosedDay(date: string): boolean {
  const monthDay = date.slice(5, 10);
  return monthDay === "12-25" || monthDay === "01-01" || date.slice(0, 10) === goodFriday(Number(date.slice(0, 4)));
}

/** Calendar context for a YYYY-MM-DD date. An unknown or missing country gives weekday and weekend only. */
export function calendarContext(date: string, country: string | null | undefined): CalendarContext {
  const at = Date.parse(`${date}T00:00:00Z`);
  const code = (country ?? "").toUpperCase();
  const year = new Date(at).getUTCFullYear();
  // Next year too: a Saturday 1 January is observed on 31 December in the US.
  const holiday = datesFor(code, year).get(date) ?? datesFor(code, year + 1).get(date)
    ?? (GOOD_FRIDAY_COUNTRIES.has(code) && date === goodFriday(year) ? "Good Friday" : null);
  return { weekday: WEEKDAY_NAMES[new Date(at).getUTCDay()] as string, weekend: isWeekend(at), holiday };
}

/** A weekend or public holiday: the card should not push work (KI-060). */
export const isRestDay = (c: CalendarContext): boolean => c.weekend || c.holiday !== null;
