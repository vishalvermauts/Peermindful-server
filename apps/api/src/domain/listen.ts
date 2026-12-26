import { EARLY_CHECK_IN_PAGE, EARLY_PAGE, EARLY_STATION, EARLY_TITLE, isEarlyMember, type Insight, type ListenList, type ListenScript, type ListenSession } from "@peermindful/contracts";
import { splitSentences } from "@peermindful/intelligence";
import type { UserTx } from "../db/database.js";
import { notFound } from "../errors.js";
import { getInsight } from "./insights.js";
import { localDateIn } from "./user-context.js";

/**
 * Listen (PRD 11.1, rule 10). A guided reflection is a script of short text segments with pauses. The device reads it with
 * its own text-to-speech when it has one, or shows it as read-along text on a timer. Nothing here records, clones or
 * synthesises a voice, calls a model, or needs a microphone, so no new consent is involved.
 *
 * - The curated scripts below are original text written for PeerMindful (rule 13: no borrowed meditation scripts). They are
 *   plain and tentative, name no tradition and make no promise about outcomes (rules 16 and 17). Tests run every line through
 *   the output validator.
 * - `insight-today` narrates the user's stored daily insight. It never generates anything: if today's insight does not exist
 *   or has been withdrawn, the session is listed as unavailable with a plain reason.
 * - On a member's first days the second story page is the authored welcome page the reader shows (DEC-075), so what is
 *   heard matches what is on screen.
 */

interface Curated { id: string; kind: "calm" | "walk" | "night"; title: string; description: string; segments: { text: string; pause: number }[] }

export const CURATED: readonly Curated[] = [
  {
    id: "calm-pause", kind: "calm", title: "A short pause", description: "A few minutes to slow down, with nothing to fix.",
    segments: [
      { text: "This is a short pause. There is nothing to get right and nothing to finish while you listen.", pause: 6 },
      { text: "If you can, let your shoulders drop a little. Let your hands rest wherever they are.", pause: 8 },
      { text: "Notice the way you are sitting or standing. Notice where your weight is held.", pause: 10 },
      { text: "Now take one slow breath in through your nose. And let it out, a little longer than it came in.", pause: 10 },
      { text: "Again. In, and a slow breath out. You do not need to change anything about how you breathe. Just follow it.", pause: 14 },
      { text: "Thoughts may come. That is fine. You can notice a thought, and let it pass like a car going by on a far road.", pause: 14 },
      { text: "If your mind wanders, simply come back to the next breath. Coming back is the whole practice.", pause: 16 },
      { text: "Check in with your body for a moment. Is there somewhere that feels tight? You do not have to loosen it. Just let it be noticed.", pause: 16 },
      { text: "Take one more slow breath, and as you let it out, let your jaw be soft.", pause: 10 },
      { text: "When you are ready, open your eyes if they were closed, and look around the room. Name three things you can see.", pause: 10 },
      { text: "This pause is yours to come back to whenever a day feels too fast. Thank you for taking it.", pause: 4 },
    ],
  },
  {
    id: "walk-with-me", kind: "walk", title: "Walk with me", description: "A guided reflection to listen to while you walk at an easy pace.",
    segments: [
      { text: "This is a walking reflection. Walk at an easy pace, somewhere that feels safe, and keep your eyes and ears open to what is around you.", pause: 8 },
      { text: "Begin by feeling your feet. Notice each step land and lift. Let your pace settle on its own.", pause: 15 },
      { text: "Let your attention widen. What can you hear nearby? What can you hear far away?", pause: 20 },
      { text: "Now think of one thing that has been taking up room in your mind this week. You do not need to solve it. Just name it quietly to yourself.", pause: 20 },
      { text: "Ask yourself, what is the smallest part of this that is actually in my hands today?", pause: 25 },
      { text: "Keep walking. If an answer comes, let it be small and ordinary. If nothing comes, that is a fine answer too.", pause: 20 },
      { text: "Now bring to mind something that went well recently, even if it was minor. Notice how your body feels when you remember it.", pause: 25 },
      { text: "What did you do that helped it go that way? Try to name it in a few plain words.", pause: 25 },
      { text: "Think about the next day or two. Is there one gentle step you could take that would make things a little easier for you?", pause: 25 },
      { text: "If you like, say it out loud, or hold it in your mind: the one thing I might do next is this.", pause: 20 },
      { text: "Let the thinking go now and return to the walk. Feel the air on your face and the ground under your feet.", pause: 20 },
      { text: "That is the end of this reflection. Keep walking as long as you like, and take whatever was useful with you.", pause: 4 },
    ],
  },
  {
    id: "night-reflection", kind: "night", title: "Night reflection", description: "A gentle look back over the day before you rest.",
    segments: [
      { text: "This is a quiet look back over the day. Settle somewhere comfortable, and let the day slow down with you.", pause: 8 },
      { text: "Take a slow breath in, and a longer breath out. Let your body begin to put the day down.", pause: 12 },
      { text: "Think back to the start of today. What was the first thing you did? Just let the memory come, without judging it.", pause: 15 },
      { text: "Now find one moment from today that you are glad happened. It can be as small as a cup of tea or a kind word.", pause: 20 },
      { text: "Stay with it for a moment. Notice what it felt like.", pause: 15 },
      { text: "Now think of one thing that was hard today. Be gentle with it. You can look at it without trying to fix it tonight.", pause: 20 },
      { text: "Ask yourself, what did I need in that moment? And what might I do differently, if anything, without blaming myself?", pause: 25 },
      { text: "Is there anything you are still carrying that could wait until tomorrow? If so, picture setting it on a table by the door, to pick up in the morning.", pause: 20 },
      { text: "Think of one small thing you would like to give attention to tomorrow. Just one. Let it be simple.", pause: 20 },
      { text: "Now let all of that rest. You have done enough for today.", pause: 12 },
      { text: "Breathe slowly a few more times, and let your body feel supported by whatever you are lying or sitting on.", pause: 20 },
      { text: "Good night. This reflection will be here whenever you want it.", pause: 4 },
    ],
  },
];

const WORDS_PER_SECOND = 2.4;
export const estimateSeconds = (segments: readonly { text: string; pause_seconds: number }[]): number =>
  Math.max(30, Math.round(segments.reduce((n, s) => n + s.text.split(/\s+/).filter(Boolean).length / WORDS_PER_SECOND + s.pause_seconds, 0)));

const curatedScript = (c: Curated): ListenScript => {
  const segments = c.segments.map((s) => ({ text: s.text, pause_seconds: s.pause }));
  return { id: c.id, kind: c.kind, title: c.title, duration_seconds: estimateSeconds(segments), segments, based_on: [] };
};

const INSIGHT_ID = "insight-today";

/** The same rule as the reader, over this member's own live check-ins, by the calendar day in their time zone. */
async function earlyMember(tx: UserTx, tz: string): Promise<boolean> {
  const newest = await tx.query<{ created_at: Date }>(
    "SELECT created_at FROM check_ins WHERE user_id=$1 AND (retention_until IS NULL OR retention_until > now()) ORDER BY created_at DESC, id DESC LIMIT $2",
    [tx.userId, EARLY_CHECK_IN_PAGE]);
  return isEarlyMember(newest, (c) => localDateIn(tz, new Date(c.created_at)));
}

/** Today's stored insight for the user's local day, still valid; null otherwise. Never generates. */
async function storedToday(tx: UserTx, now: Date): Promise<{ insight: Insight; early: boolean } | null> {
  const tz = (await tx.query<{ timezone: string }>("SELECT timezone FROM user_profiles WHERE user_id=$1", [tx.userId]))[0]?.timezone ?? "UTC";
  const row = (await tx.query<{ id: string }>(
    "SELECT id FROM insights WHERE user_id=$1 AND insight_type='daily' AND local_date=$2::date AND replaced_at IS NULL AND withdrawn_at IS NULL", [tx.userId, localDateIn(tz, now)]))[0];
  if (!row) return null;
  let insight: Insight;
  try {
    insight = await getInsight(tx, row.id);
  } catch {
    return null; // withdrawn because a record it cites was removed
  }
  return { insight, early: await earlyMember(tx, tz) };
}

function insightScript(i: Insight, early: boolean): ListenScript {
  // Full cards narrate their four story pages; a starter card has only a headline and teaser; a card-less insight uses its prose.
  const card = i.today_card;
  const story: readonly string[] = card?.kind === "full" ? card.story : [];
  const welcome = `${EARLY_STATION}. ${EARLY_TITLE}. ${EARLY_PAGE}`;
  const pages = early && story.length === 4 ? story.map((page, n) => (n === 1 ? welcome : page)) : story;
  const fallback = card?.kind === "starter" ? `${card.headline} ${card.teaser}` : `${i.content} ${i.why}`;
  // One sentence per segment: the player shows the current segment above its controls, and a whole page pushed them off
  // the screen (A67 device run). The longer pause stays at the end of each page.
  const body = (pages.length > 0 ? pages : [fallback]).flatMap((page) =>
    splitSentences(page).map((text, n, all) => ({ text, pause_seconds: pages.length === 0 ? 2 : n === all.length - 1 ? 2 : 0 })),
  );
  const segments = [
    // Only true things: a note may rest on birth details alone, with nothing the user has shared (A60).
    { text: "Here is today's note.", pause_seconds: 1 },
    ...body,
    { text: "Take a breath before you carry on with your day.", pause_seconds: 1 },
  ];
  return { id: INSIGHT_ID, kind: "insight", title: i.today_card?.headline ?? "Today's insight", duration_seconds: estimateSeconds(segments), segments, based_on: i.evidence };
}

export async function listListen(tx: UserTx, now: Date): Promise<ListenList> {
  const today = await storedToday(tx, now);
  const insight: ListenSession = {
    id: INSIGHT_ID, kind: "insight", title: today?.insight.today_card?.headline ?? "Today's insight", personalised: true, available: today !== null,
    description: "Today's written insight, read to you.",
    duration_seconds: today ? insightScript(today.insight, today.early).duration_seconds : 60,
    unavailable_reason: today ? null : "Today's insight is not ready yet. Open Today first.",
  };
  const curated = CURATED.map((c): ListenSession => ({ id: c.id, kind: c.kind, title: c.title, description: c.description, duration_seconds: curatedScript(c).duration_seconds, personalised: false, available: true, unavailable_reason: null }));
  return { items: [insight, ...curated] };
}

export async function getListenScript(tx: UserTx, id: string, now: Date): Promise<ListenScript> {
  const c = CURATED.find((x) => x.id === id);
  if (c) return curatedScript(c);
  if (id === INSIGHT_ID) {
    const today = await storedToday(tx, now);
    if (today) return insightScript(today.insight, today.early);
  }
  throw notFound("Listen session");
}
