/**
 * One short sentence for each of the days ahead (A65). Authored and deterministic: no model call. The sentence follows the day's own
 * kind, names the part of life the current stretch touches, and is fixed to its date, so seven days in a row never repeat one
 * and a date reads the same whenever it is looked at. No sentence pushes work, so each also fits a day off.
 */
import type { TimingPeriodLabel } from "./timing-period.js";
import type { LifeArea } from "./vocab.js";

const WHERE: Readonly<Record<LifeArea, string>> = {
  career: "in the plans you care about",
  relationships: "with the people close to you",
  wellbeing: "in how you spend your energy",
  growth: "in what you are learning",
  creativity: "in what you are making",
  finance_reflection: "in what you choose to keep",
};
const ANYWHERE = "in your own corner of life";

/** `{where}` becomes the stretch's part of life. Eight per kind, so seven days of one kind still differ. */
export const DAY_NOTES: Readonly<Record<TimingPeriodLabel, readonly string[]>> = {
  Building: [
    "Something you have rehearsed may be ready to be said out loud.",
    "You may find the first move {where} smaller than it looked.",
    "Waiting for the perfect opening could cost you more than a plain one.",
    "A message you keep composing in your head may want sending.",
    "Your wish to be sure and your wish to begin may both speak up.",
    "What you start {where} could matter more than how polished it looks.",
    "Someone may be gladder to hear from you than you expect.",
    "You might notice you are readier than you give yourself credit for.",
  ],
  Preparing: [
    "You may want to move before you know what you need.",
    "A loose idea {where} could use a shape before it gets a date.",
    "What feels like stalling might be you working it out.",
    "You may spot the missing piece while doing something ordinary.",
    "Deciding what not to take with you could be the real work.",
    "The question you have not asked yet may be the useful one.",
    "You could be calmer about later if the first step has a name.",
    "Part of you wants certainty {where}; a rough plan may be enough.",
  ],
  Pausing: [
    "You may be carrying more than you have admitted to anyone.",
    "Saying less could tell you what you actually think.",
    "The urge to fill a gap {where} may be worth leaving alone.",
    "Tiredness might be passing itself off as doubt.",
    "You may want company and quiet in the same hour.",
    "Something can wait, even if part of you says otherwise.",
    "What restores you may be plainer than what distracts you.",
    "An answer about what you want {where} could arrive once you stop chasing it.",
  ],
  Clearing: [
    "Something you kept out of habit may be asking to go.",
    "You may be loyal to a plan that no longer fits you.",
    "One unfinished thing {where} could be taking more room than it deserves.",
    "Letting something lapse on purpose may feel better than expected.",
    "You might see which worry is old and which one is current.",
    "What you would not choose again may be worth noticing.",
    "Tidying something small could show you what you have outgrown.",
    "A half-made decision {where} may be ready to be closed.",
  ],
  Steady: [
    "Ordinary repetition may be doing more for you than it shows.",
    "You might enjoy what already works, if you let it be enough.",
    "A quiet spell {where} can feel flat when nothing is wrong.",
    "The habit you almost skip could be the one holding things together.",
    "You may notice what you want more of when nothing is urgent.",
    "Nothing needs a grand gesture; showing up may count.",
    "Restlessness might ask for change where care would do.",
    "What you keep returning to {where} could be a clue to what matters.",
  ],
};

export interface AheadDay {
  readonly date: string;
  /** The day's own kind, or the stretch's when the day has none. */
  readonly label: TimingPeriodLabel;
}

/** A date's place in a person's own rotation: consecutive dates move one step, different people start elsewhere. */
function turn(date: string, personSeed: string): number {
  let hash = 0;
  for (const ch of personSeed) hash = (hash * 31 + ch.charCodeAt(0)) % 9973;
  return Math.round(Date.parse(`${date}T00:00:00Z`) / 86_400_000) + hash;
}

/** What the day is called, and what the stretch around it is called, so the two read as one thing and never as a clash. */
const DAY_NAME: Readonly<Record<TimingPeriodLabel, string>> = {
  Building: "Outward day", Preparing: "Groundwork day", Pausing: "Quieter day", Clearing: "Sorting day", Steady: "Even day",
};

/** Seven per kind, so a week of one kind never says the same line twice. Short on purpose: the part of life goes in the day note. None pushes work. */
export const DAY_LINES: Readonly<Record<TimingPeriodLabel, readonly string[]>> = {
  Building: [
    "one small move", "a first word", "starting something modest", "getting in touch about what matters",
    "trying the thing you have rehearsed", "saying what you would like", "a plain beginning",
  ],
  Preparing: [
    "gathering what you need", "giving a loose idea a shape", "finding the missing piece", "choosing a starting point",
    "making room for what comes next", "asking what you still need to know", "a rough plan",
  ],
  Pausing: [
    "leaving some slack", "letting one thing wait", "saying less and noticing more", "recovering some energy",
    "keeping plans light", "not filling every gap", "doing what restores you",
  ],
  Clearing: [
    "closing one loose end", "letting something go", "seeing what no longer fits", "sorting what is still open",
    "settling a half-made decision", "looking back over what happened", "tidying one small corner",
  ],
  Steady: [
    "keeping what already works", "one ordinary thing done with care", "the habit that holds things together",
    "showing up as usual", "enjoying what is enough", "small repetition", "staying with what you started",
  ],
};

/**
 * The line for one day on the week strip: the kind of day, then what it suits. Fixed to the date and the person, so it
 * reads the same wherever and whenever it is shown. The stretch is named once elsewhere on the screen, not on every row.
 */
export function dayFlavour(day: AheadDay, _stretch: TimingPeriodLabel, _stretchArea?: LifeArea, personSeed = ""): string {
  // The kind of day only, in a few words. Earlier lines repeated the stretch and the part of life on all seven rows
  // ("a groundwork day within a clearing-out stretch: ... in how you spend your energy"), which read as machine output.
  const pool = DAY_LINES[day.label];
  return `${DAY_NAME[day.label]}: ${pool[turn(day.date, personSeed) % pool.length] as string}`;
}

export function dayNote(day: AheadDay, stretchArea?: LifeArea, personSeed = ""): string {
  const pool = DAY_NOTES[day.label];
  const index = turn(day.date, personSeed) % pool.length;
  return (pool[index] as string).replace("{where}", stretchArea === undefined ? ANYWHERE : WHERE[stretchArea]);
}
