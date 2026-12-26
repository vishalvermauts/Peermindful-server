import { TIMING_SOURCE } from "./source-labels.js";
import type { EvidenceRef } from "./evidence.js";
import { DAY_FLAVOUR } from "./timing-period.js";
import type { InsightPlan, Observation, PlannedAction, TimingSuggestion } from "./types.js";
import { countWords, type ReplySentence } from "./validator.js";
import type { GuidanceKind } from "./vocab.js";

export interface RenderedReply {
  /** Main body (the "thought for today"), in order. */
  readonly sentences: readonly ReplySentence[];
  /** "Why this matters": names timing neutrally and never attributes it to the user's memories. */
  readonly why: readonly ReplySentence[];
  readonly text: string;
  readonly whyText: string;
}

const VERB: Readonly<Record<GuidanceKind, string>> = {
  prepare: "prepare for",
  act: "take a visible step on",
  reach_out: "reach out about",
  reflect: "reflect on",
  rest: "ease off a little around",
  review: "review how things are going with",
};

function seedBit(seed: string): number {
  let h = 0;
  for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % 2;
}

const trimEnd = (s: string): string => s.replace(/[\s.!?;:,]+$/u, "");
const quote = (s: string): string => `\u201C${trimEnd(s)}\u201D`;
const dayWord = (t: TimingSuggestion): string => (t.dayRelation === "today" ? "Today" : t.weekday);

function observationSentence(o: Observation): ReplySentence {
  switch (o.kind) {
    case "memory":
      return o.tentative
        ? { text: `One possibility, which you can correct: ${quote(o.text)}. Does that fit?`, evidence: o.evidence }
        : { text: `You mentioned ${quote(o.text)}.`, evidence: o.evidence };
    case "pattern":
      return o.tentative
        ? { text: `One pattern we noticed, which you can correct: ${quote(o.text)}. Does that fit?`, evidence: o.evidence }
        : { text: `You confirmed this pattern: ${quote(o.text)}.`, evidence: o.evidence };
    case "check_in_trend":
      return {
        text: `You have logged low energy on ${o.lowEnergyCount ?? 0} of your last ${o.totalCount ?? 0} check-ins.`,
        evidence: o.evidence,
      };
  }
}

function timingSentences(timing: TimingSuggestion, action: PlannedAction | undefined, seed: string): ReplySentence[] {
  const out: ReplySentence[] = [];
  const day = dayWord(timing);
  const lead = seedBit(`${seed}:lead`) === 0 ? "could be" : "may be";
  if (action === undefined) {
    // General theme with no user-priority match: only the catalogue's plain description.
    return [{ text: `${day}: ${trimEnd(timing.description)}.`, evidence: [timing.evidence] }];
  }
  const goalEvidence = action.evidence;
  if (action.goalTitle !== undefined) {
    out.push({ text: `${day} ${lead} a good day to ${VERB[timing.guidanceKind]} ${quote(action.goalTitle)}.`, evidence: [timing.evidence, ...goalEvidence] });
    if (action.nextStep !== undefined) {
      const stepLead = seedBit(`${seed}:step`) === 0 ? "One small step" : "A small next step";
      out.push({ text: `${stepLead}: ${trimEnd(action.nextStep)}.`, evidence: goalEvidence });
    }
  } else if (action.priorityLabel !== undefined) {
    out.push({ text: `${day} ${lead} a good day to ${VERB[timing.guidanceKind]} ${quote(action.priorityLabel)}.`, evidence: [timing.evidence, ...goalEvidence] });
  }
  return out;
}

function actionSentences(action: PlannedAction, seed: string): ReplySentence[] {
  if (action.goalTitle !== undefined && action.nextStep !== undefined) {
    const lead = seedBit(`${seed}:step`) === 0 ? "A next step on" : "One small step for";
    return [{ text: `${lead} ${quote(action.goalTitle)}: ${trimEnd(action.nextStep)}.`, evidence: action.evidence }];
  }
  if (action.goalTitle !== undefined) {
    return [{ text: `It could help to look at ${quote(action.goalTitle)} today: what moved, and what is stuck?`, evidence: action.evidence }];
  }
  if (action.priorityLabel !== undefined) {
    return [{ text: `${quote(action.priorityLabel)} is one of your priorities, and a few minutes on it could be a good start today.`, evidence: action.evidence }];
  }
  return [{ text: "A lighter pace could suit you today.", evidence: action.evidence }];
}

/**
 * The "why" line about timing: the current stretch, its end or what the day suits, all from the outlook the card already
 * has. The wording turns by date and person. Without an outlook there is no stretch to name.
 */
function timingWhy(plan: InsightPlan): string {
  const outlook = plan.outlook;
  if (outlook === undefined) return `The timing comes from ${TIMING_SOURCE.toLowerCase()}.`;
  const date = plan.provenance.forDate;
  const stretch = `your ${outlook.label} stretch`;
  const until = outlook.until;
  const options: string[] = [
    until === null ? `The timing comes from ${stretch}, which is still running.` : `The timing comes from ${stretch}, which runs to ${dayMonth(until)}.`,
  ];
  if (until === null) options.push(`The backdrop to today is your ${outlook.label} stretch.`);
  if (until !== null) options.push(until === date ? `Today is the last day of ${stretch}.` : `Today falls in ${stretch}, which ends on ${dayMonth(until)}.`);
  const flavour = outlook.dayLabel === null ? null : DAY_FLAVOUR[outlook.dayLabel];
  if (flavour !== null) options.push(flavour.startsWith("good for ") ? `The day may be ${flavour}, within ${stretch}.` : `Today may be ${flavour}, within ${stretch}.`);
  let turn = Math.round(Date.parse(`${date}T00:00:00Z`) / 86_400_000);
  for (const ch of plan.personSeed ?? "") turn += ch.charCodeAt(0);
  return options[turn % options.length] as string;
}

const dayMonth = (date: string): string => new Date(`${date}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });

function whySentences(plan: InsightPlan): ReplySentence[] {
  const out: ReplySentence[] = [];
  const action = plan.action;
  if (action?.goalTitle !== undefined) out.push({ text: `Why this: you set the goal ${quote(action.goalTitle)}.`, evidence: action.evidence });
  else if (action?.priorityLabel !== undefined) out.push({ text: `Why this: ${quote(action.priorityLabel)} is one of your priorities.`, evidence: action.evidence });
  else if (action !== undefined) out.push({ text: "Why this: your latest check-in.", evidence: action.evidence });
  if (plan.timing !== undefined) {
    out.push({ text: timingWhy(plan), evidence: [plan.timing.evidence] });
  } else if (plan.outlook !== undefined) {
    out.push({ text: timingWhy(plan), evidence: [] });
  }
  return out;
}

/** What of the person's own the card on screen actually draws on. */
export interface CardUse {
  /** The page names or speaks to the goal. */
  readonly goal: boolean;
  /** The page quotes a check-in of theirs from this day. */
  readonly checkIn: "today" | "yesterday" | null;
  /** A priority that chose the page's focus. */
  readonly priorityLabel?: string;
}

/** "Why this" for the card that is shown: it claims only what that card uses. */
export function cardWhy(plan: InsightPlan, use: CardUse): string {
  const out: string[] = [];
  const goal = plan.action?.goalTitle;
  if (use.goal && goal !== undefined) out.push(`Why this: you set the goal ${quote(goal)}.`);
  if (use.checkIn !== null) out.push(out.length === 0 ? `Why this: your check-in from ${use.checkIn}.` : `It also notes your check-in from ${use.checkIn}.`);
  if (out.length === 0 && use.priorityLabel !== undefined) out.push(`Why this: ${quote(use.priorityLabel)} is one of your priorities.`);
  if (plan.timing !== undefined || plan.outlook !== undefined) out.push(timingWhy(plan));
  if (out.length === 0) out.push("Why this: a general page for today. It does not draw on your goals or notes.");
  return out.join(" ");
}

/**
 * Deterministic template renderer: the PRD 16.3 fallback. Works with no model. Returns null for a blank plan
 * (a meaningful blank state beats fabricated content, rule 17). Never invents facts: every sentence is built from
 * plan fields, each carrying the evidence that supports it.
 */
export function renderInsightTemplate(plan: InsightPlan, seed: string = plan.provenance.forDate): RenderedReply | null {
  if (plan.kind === "blank") return null;
  const action = plan.action;
  const actionPart: ReplySentence[] =
    plan.timing !== undefined
      ? timingSentences(plan.timing, action, `${seed}:${action?.goalId ?? ""}`)
      : action !== undefined
        ? actionSentences(action, `${seed}:${action.goalId ?? ""}`)
        : plan.outlook !== undefined
          ? [{ text: plan.outlook.plainDescription, evidence: [] }]
          : [];

  const observations = plan.observations.map(observationSentence);
  // Lead with what the user shared, but drop observations from the end until the body fits the word budget.
  while (observations.length > 0 && countWords([...observations, ...actionPart].map((s) => s.text).join(" ")) > plan.maxWords) observations.pop();
  const sentences = [...observations, ...actionPart];
  const why = whySentences(plan);
  return {
    sentences, why,
    text: sentences.map((s) => s.text).join(" "),
    whyText: why.map((s) => s.text).join(" "),
  };
}

export function allCitedRefs(reply: RenderedReply): EvidenceRef[] {
  return [...reply.sentences, ...reply.why].flatMap((s) => s.evidence);
}

/* ---------------------------------------------------------- catalogue Today cards */

/**
 * Authored text for the Today card shown when the model's card is refused or unavailable (KI-057). Nothing here claims
 * anything about the person: no events, no earlier words, no traits. Every combination is held to the card validator by
 * tests. `story4` ends in the page's one question.
 */
export type CataloguePackId = "prepare" | "act" | "connect" | "reflect" | "rest" | "review" | "rest_day";

export interface CataloguePack {
  readonly area: "work" | "people" | "home" | "energy";
  readonly headlines: readonly string[];
  readonly teasers: readonly string[];
  readonly story: readonly [string, string, string, string];
  readonly tryItems: readonly string[];
  readonly skipItems: readonly string[];
  readonly areaLines: Readonly<Record<"work" | "people" | "home" | "energy", string>>;
}

export const TODAY_CATALOGUE: Readonly<Record<CataloguePackId, CataloguePack>> = {
  prepare: {
    area: "work",
    headlines: ["Get the ground ready before you move", "Set things out before you begin", "A little groundwork could go far"],
    teasers: [
      "Today could suit getting ready more than pushing ahead. Gathering what you need first may make the next move feel lighter, and it leaves fewer loose pieces to chase once you do begin.",
      "A day for groundwork may be worth more than it looks. Laying things out, checking what is missing and choosing a starting point could save you from a rushed beginning later on.",
      "Preparation could be the quiet win today. Writing down the first few moves may turn a vague task into something you can actually start, without needing to finish any of it yet.",
    ],
    story: [
      "Today could be better for getting ready than for charging ahead. Gathering notes, tools and a clear starting point may feel modest, but it tends to make later effort smoother. Nothing needs to be finished now. The aim is only to make the next move easier to begin.",
      "Big tasks often stall because the first step is unclear, not because the whole thing is hard. Writing the step down in one plain sentence can help. If it still feels vague, make it smaller until you could begin it without any further thought.",
      "Try choosing one thing you want to move forward and listing what it needs. Collect those pieces in one place, then stop. A tidy starting point could matter more today than progress itself, and it gives a later session somewhere solid to begin.",
      "There is no need to get the plan perfect. A rough list is enough to work from, and it can change as you learn more about what the task asks of you. What is the one thing you could set out now to make tomorrow easier?",
    ],
    tryItems: ["List what is missing", "Set out materials", "Name first step", "Clear one surface", "Sketch a plan", "Gather your notes", "Pick one starting point", "Check the calendar", "Draft an outline", "Choose a quiet slot", "Note one question", "Charge your devices"],
    skipItems: ["Starting without a plan", "Buying new tools", "Rushing the setup", "Perfecting the outline", "Adding side tasks", "Skipping the basics"],
    areaLines: {
      work: "Worth listing what a task needs before starting it.",
      people: "Try noting who you may want to hear from.",
      home: "Leave room to set out one thing for later.",
      energy: "Go gently and keep the effort small and steady.",
    },
  },
  act: {
    area: "work",
    headlines: ["One small move beats a long plan", "Choose one thing and start it", "Make the first move a tiny one"],
    teasers: [
      "Today could suit taking one visible step rather than planning several. Something small and finished may do more for your sense of momentum than a long list that is still waiting to begin.",
      "A day for doing may reward the smallest useful action. Picking one task and working on it for a short, steady stretch could be enough to get things moving again.",
      "Momentum could come from one plain action today. Choose something you can finish in a single sitting, do it without polishing, and let the rest of the list wait its turn.",
    ],
    story: [
      "Today could be a good day for doing rather than deciding. One finished action, however small, may help more than another round of planning. Pick something with a clear end, so that you know when to stop and can enjoy having done it.",
      "Waiting until you feel ready can stretch on for a long time. Readiness often arrives after the start, not before it. A short session with a modest goal lowers the bar enough to begin, and you can always stop once it ends.",
      "Try setting aside one short block and giving it to a single task. Put other ideas on a list for later. A small result you can point to could make the next step feel much less heavy than it does right now.",
      "If the block goes badly, that is still useful information about what the task needs. Adjust the size and try again when it suits you. What could you finish in one sitting that would make the rest of the week feel lighter?",
    ],
    tryItems: ["Finish one task", "Start a timer", "Close one loop", "Draft one page", "Make one call", "Pick the easiest", "Work for twenty minutes", "Cross one off", "Fix one annoyance", "Do the small errand", "Write the opening line", "Act before noon"],
    skipItems: ["Planning all day", "Juggling five tasks", "Polishing too early", "Waiting for certainty", "Checking feeds first", "Restarting the list"],
    areaLines: {
      work: "Worth finishing one small task before opening another.",
      people: "Try replying to one person you have in mind.",
      home: "Leave room to tidy the spot you use most.",
      energy: "Go easy and take a pause after the effort.",
    },
  },
  connect: {
    area: "people",
    headlines: ["A short hello could open a door", "Reach toward one person you trust", "Keep the contact small and warm"],
    teasers: [
      "Today could suit reaching out, even briefly. A short, honest message may be enough to restart a thread, and it does not need a clever opening or a long explanation to be welcome.",
      "Contact may do you good today. One person you like, one plain line and no pressure for a reply could be a simple way to feel less on your own with things.",
      "A day for connection could be a small one. Saying thank you, asking how someone is or suggesting a catch up may carry more warmth than waiting for the right moment to write.",
    ],
    story: [
      "Today could be a good day for a little contact. It need not be deep or long. A short note to someone you like may brighten both days, and a plain greeting is often easier to send than a carefully composed one.",
      "It is common to hold back because too much time has passed or the message feels awkward. Most people are glad to hear from someone who means well. A single honest sentence is enough, and you do not have to account for the gap.",
      "Try choosing one person and writing two lines: something you noticed or remembered, and a simple question. Send it without reworking every word. Whatever comes back, you might feel good for having made the first move toward them.",
      "If nobody comes to mind, a kind word to a neighbour or someone nearby counts too. Small contact adds up over weeks. Who would be quietly pleased to hear from you today, and what is the simplest thing you could say to them?",
    ],
    tryItems: ["Text a friend", "Say thank you", "Share a memory", "Ask one question", "Keep it light", "Call someone kind", "Send a photo", "Invite for tea", "Offer a small favour", "Reply with warmth", "Praise something specific", "Plan a catch up"],
    skipItems: ["Waiting for them", "Rehearsing every line", "Long silent scrolling", "Reading into silence", "Arguing by text", "Cancelling last minute"],
    areaLines: {
      work: "Try thanking a colleague for something specific.",
      people: "Worth sending one warm note to someone you like.",
      home: "Leave room for a short chat with whoever is near.",
      energy: "Notice which company leaves you feeling lighter.",
    },
  },
  reflect: {
    area: "energy",
    headlines: ["Give yourself a little room to think", "A quiet pause may show what matters", "Notice before you decide anything"],
    teasers: [
      "Today could suit noticing more than deciding. A few unhurried minutes with a pen may show which of the many things in your head actually deserves your attention and which can wait.",
      "A quieter pace may help today. Writing down what is taking up space, without fixing any of it, could make the next choice clearer when you come back to it later.",
      "Reflection could be time well spent today. Asking what felt easy and what felt heavy lately may point to one small change worth trying, without any need to act at once.",
    ],
    story: [
      "Today could be a day for looking rather than pushing. Not every question needs an answer by tonight. A little quiet may help the important thing stand out from the noise, and that alone can make the rest of the week easier to steer.",
      "Thoughts that circle tend to settle once they are written down. Put them on a page as they come, in any order, without tidying. Reading them back a while later often shows that only one or two of them really need you.",
      "Try taking ten minutes with no screen and noting what gave you energy and what drained it. One pattern might be enough to suggest a small adjustment. Leave the bigger conclusions for a day when you feel rested and unhurried.",
      "You do not have to reach a verdict. Noticing is useful on its own, and it often makes later choices feel less forced. Which one thing on your mental list would feel lighter if you simply wrote it down and left it there?",
    ],
    tryItems: ["Write it down", "Put the phone away", "Name one worry", "Read your notes", "Sit by a window", "List good moments", "Sleep on replies", "Jot three lines", "Sit without screens", "Notice your mood", "Revisit one goal", "Ask what matters"],
    skipItems: ["Forcing an answer", "Late night overthinking", "Comparing with others", "Filling every gap", "Big quick decisions", "Endless scrolling"],
    areaLines: {
      work: "Worth noting which task takes more energy than it should.",
      people: "Notice which question matters most to you today.",
      home: "Leave room for one calm corner without screens.",
      energy: "Notice what restores you, then give it some time.",
    },
  },
  rest: {
    area: "energy",
    headlines: ["Ease the pace and refill your energy", "Doing less may help you today", "Leave some space around the day"],
    teasers: [
      "Today could suit a lighter pace. Choosing what can wait is as useful as choosing what to do, and a proper break could leave you with more to give later in the week.",
      "Rest may be the sensible plan today. Trimming the list to what truly needs doing could free an hour for something that restores you, with no need to earn it first.",
      "A slower day could be worth protecting. Short breaks, fewer plans or a quiet hour may do more for tomorrow than squeezing one more thing into this evening.",
    ],
    story: [
      "Today could be better for recovering than for adding more. Energy is not endless, and a gentler day now may spare you a harder one later. Pick the one thing that matters and let the rest move to another time without guilt.",
      "Rest can be hard to take when a list is waiting. It helps to decide the stopping time in advance and to treat it as settled. A break that is planned tends to feel calmer than one taken only when you run out.",
      "Try removing one item from the day and putting something restful in its place, such as a favourite book, a quiet half hour or some music. Small choices like these might leave you steadier and clearer by tomorrow morning.",
      "Nothing needs to be proved today. Looking after your pace is part of getting things done, not a break from it. What could you set down until another day, and what would you like to do with the space it leaves?",
    ],
    tryItems: ["Leave one gap", "Stop work early", "Drop one task", "Sit quietly briefly", "Step outside", "Read a few pages", "Play calm music", "Wait before deciding", "Say no gently", "Lie down briefly", "Dim the screens", "Sit in sunlight"],
    skipItems: ["Saying yes quickly", "Skipping every break", "Late screen time", "Cramming the evening", "Chasing every alert", "Guilt over resting"],
    areaLines: {
      work: "Go easy and keep to the one task that matters.",
      people: "Try keeping plans light and easy to move.",
      home: "Leave room for a slow, comfortable evening indoors.",
      energy: "Worth taking a real break before you feel empty.",
    },
  },
  review: {
    area: "work",
    headlines: ["Tidy one loose end before starting more", "See what can be closed or dropped", "Look over the pile and pick one"],
    teasers: [
      "Today could suit looking back over what is open before adding anything. Closing or dropping one small item may clear more room in your head than starting something new would.",
      "A sorting day may pay off. Going through a list, a folder or a shelf and deciding what stays could make the next proper effort feel much less crowded and tangled.",
      "Loose ends could get your attention today. One overdue reply to yourself, one stale note or one half-done job may be quicker to settle than it has seemed from a distance.",
    ],
    story: [
      "Today could be a good day for sorting rather than starting. Open items take up attention even when nobody is working on them. Looking over them calmly may show that some are finished already, some can go and only a few need effort.",
      "A long list often mixes real tasks with old intentions. Going through it line by line, and marking each as keep, do or drop, takes less time than worrying about it. Deleting something is a perfectly good way to finish it.",
      "Try picking one folder, shelf or list and giving it a short, fixed stretch of time. Settle the easiest items first. A visibly smaller pile might make it much easier to choose what deserves real effort when you return.",
      "It is fine to leave some things open on purpose, as long as you have decided so. A clear choice tends to feel lighter than a vague one. Which single item could you close or cross out in the next few minutes?",
    ],
    tryItems: ["Clear one folder", "Cross out old items", "Finish tiny errands", "Update your list", "File loose papers", "Delete stale drafts", "Sort one drawer", "Close spare tabs", "Archive old messages", "Recycle old paper", "Check one subscription", "Rename messy files"],
    skipItems: ["Starting something new", "Sorting everything at once", "Saving every draft", "Rereading old worries", "Adding more lists", "Leaving items vague"],
    areaLines: {
      work: "Worth closing one open item before adding another.",
      people: "Try answering one message that has been waiting.",
      home: "Leave room to sort one drawer or shelf.",
      energy: "Go easy and stop when the timer ends.",
    },
  },
  rest_day: {
    area: "home",
    headlines: ["Let today belong to you and yours", "A day off could be truly off", "Make room for rest and company"],
    teasers: [
      "Today could suit rest, home and the people you like more than any task list. Giving yourself a clear stretch without work may leave you fresher when the week picks up again.",
      "A day away from the usual push may be just right. An unhurried morning, a favourite song or a friendly message could make today feel like it was properly yours.",
      "Time off could do its job if you let it. Keeping plans simple and leaving gaps between them may give you the kind of rest that a busy diary never quite allows.",
    ],
    story: [
      "Today could be one to spend away from the usual demands. Work will still be there when it is time, and stepping back may make it easier to meet. Let the day be shaped by rest, home and whoever you enjoy being around.",
      "A free day can fill up quickly with chores and small obligations. It helps to choose one thing you would actually enjoy and give it a place first. The rest can fit around it, or wait, without anything going wrong.",
      "Try planning one pleasant, ordinary thing: making something you like, a visit somewhere green or a long chat with someone close. Keeping it simple might matter more than making it special, and it leaves room for whatever turns up.",
      "If some part of the day has to go on duties, set a short limit and stop when it arrives. The hours after that are yours to use gently. What would make today feel restful to you when you look back on it tonight?",
    ],
    tryItems: ["Make something slowly", "Visit somewhere green", "Call someone close", "Read for pleasure", "Take a nap", "Tidy one corner", "Play a game", "Watch the sunset", "Look through photos", "Water the plants", "Listen to music", "Potter around home"],
    skipItems: ["Checking work messages", "Filling every hour", "Endless scrolling", "Chores all day", "Rushing between plans", "Thinking about Monday"],
    areaLines: {
      work: "Leave work where it is until the next working day.",
      people: "Try spending unhurried time with someone you enjoy.",
      home: "Worth making home comfortable in one small way.",
      energy: "Go gently and rest before you need to.",
    },
  },
};
