import type { LifeArea } from "./vocab.js";

/**
 * The plain-language trait library of the nature layer (rule 16): one seed for every factor id `computeNatureFactors`
 * can emit, plus the tension traits that stand in for two opposed seeds. The ids are internal and never shown; no title
 * or description names a body, sign, aspect, chart or tradition, and test/nature-catalogue.test.ts holds every entry to
 * the same checks as model-written nature copy, so a catalogue page reads like a written one.
 *
 * Seeds are drafts for editorial review. They describe tendencies and never state a trait as a fact or promise an outcome.
 */

/** Opposed pairs. A sketch never shows both poles of one axis: the two become that axis's tension trait. */
export const NATURE_AXES = {
  pace: ["steady", "swift"],
  temperature: ["calm", "fiery"],
  social: ["reserved", "outgoing"],
  change: ["settled", "restless"],
  expression: ["private", "expressive"],
} as const;
export type NatureAxis = keyof typeof NATURE_AXES;
export type NaturePole = (typeof NATURE_AXES)[NatureAxis][number];

export interface NatureTheme {
  /** Internal factor id produced by computeNatureFactors, or "tension.<axis>". */
  readonly id: string;
  /** Short plain-language title seed. */
  readonly title: string;
  /** Two-sentence description seed. */
  readonly description: string;
  readonly lifeAreas: readonly LifeArea[];
  /** The side of an opposed pair this trait claims, if it claims one. */
  readonly pole?: NaturePole;
}

type Row = readonly [id: string, title: string, description: string, lifeAreas: readonly LifeArea[], pole?: NaturePole];

const ROWS: readonly Row[] = [
  // Core drive (twelve ways).
  ["sun.s0", "goes first and learns by doing", "When something needs starting, you tend to step in before every detail is settled. Waiting can feel harder to you than getting it slightly wrong and putting it right.", ["career", "growth"], "swift"],
  ["sun.s1", "builds slowly and keeps what works", "You tend to move at your own pace when others are hurrying, and to stay with what has proved itself. Being rushed into a change may make you dig in.", ["career", "wellbeing"], "steady"],
  ["sun.s2", "curious about almost everything", "You tend to light up when there is something new to find out or two ideas to connect. When a subject stops surprising you, your attention may drift elsewhere.", ["growth", "relationships"], "restless"],
  ["sun.s3", "protects what and who matters", "You tend to notice who needs looking after, often before they say anything. When something close to you feels threatened, you may become far firmer than people expect.", ["relationships", "wellbeing"]],
  ["sun.s4", "puts heart into being seen", "When you care about something, you tend to give it warmth, effort and a bit of flair. Being overlooked can sting more than you let on.", ["creativity", "career"], "outgoing"],
  ["sun.s5", "spots what could work better", "You tend to notice the small flaw that others walk past, and to feel uneasy until it is sorted. The same eye can turn on your own efforts more sharply than is fair.", ["career", "growth"]],
  ["sun.s6", "weighs both sides before choosing", "When people disagree, you tend to see the fair point in each and look for the middle. Choosing for yourself may take longer than choosing for someone else.", ["relationships", "growth"]],
  ["sun.s7", "goes all the way in", "You tend to care deeply or hardly at all, with little in between. When something catches you, you may follow it well past the point where others let go.", ["career", "relationships"]],
  ["sun.s8", "looks for the bigger picture", "You tend to ask what something is for and where it could lead. When life narrows to small repeated tasks, you may start looking for a wider horizon.", ["growth", "creativity"], "restless"],
  ["sun.s9", "plays the long game", "You tend to set yourself a real standard and climb towards it step by step. Resting before the thing is finished may feel like something you have to earn.", ["career", "wellbeing"], "steady"],
  ["sun.s10", "thinks past the usual answer", "When everyone agrees too quickly, you tend to wonder what they have missed. You may care strongly about people in general while keeping a little distance in the moment.", ["growth", "creativity"]],
  ["sun.s11", "picks up what is in the air", "You tend to absorb the feeling around you, sometimes before you know it is not yours. Imagination and kindness may come easily, while firm edges can take more effort.", ["relationships", "creativity"]],
  // What settles them (twelve ways, exact birth time).
  ["moon.s0", "needs to act on a feeling", "When something upsets you, you tend to want to do something about it straight away. The heat may pass quickly, sometimes before others have caught up.", ["wellbeing", "growth"], "fiery"],
  ["moon.s1", "settled by the familiar", "You tend to feel most yourself with familiar places, good food and an unhurried rhythm. When plans are pulled about, it may take you a while to find your footing.", ["wellbeing"], "settled"],
  ["moon.s2", "talks a feeling into shape", "You tend to understand what you feel once you have put it into words. When something nags at you, a lively conversation or a message to a friend may loosen it.", ["wellbeing", "relationships"], "expressive"],
  ["moon.s3", "holds on to how things felt", "You tend to remember the feeling of a moment long after the details have faded. Home, or whoever feels like home, may matter more to you than you usually say.", ["wellbeing", "relationships"]],
  ["moon.s4", "warmed by being appreciated", "You tend to brighten when someone notices what you gave. When it passes without a word, you may feel it keenly and put a brave face on.", ["relationships", "wellbeing"]],
  ["moon.s5", "soothed by putting things in order", "When your mind is busy, you tend to tidy, list or fix something within reach. Being useful may calm you, and doing nothing can be surprisingly hard.", ["wellbeing", "career"]],
  ["moon.s6", "uneasy until the air is clear", "You tend to feel unsettled when there is friction with someone close. You may smooth things over early, then find your own view still waiting to be heard.", ["relationships", "wellbeing"]],
  ["moon.s7", "feels strongly and shows little", "You tend to feel things at full strength while looking composed from outside. Trust may open you a long way, and a broken confidence can stay with you.", ["wellbeing", "relationships"], "private"],
  ["moon.s8", "needs open space to feel right", "You tend to regain your spirits when there is something to look forward to. Feeling boxed in may make you restless well before you can say why.", ["wellbeing", "growth"], "restless"],
  ["moon.s9", "keeps composure under strain", "When feelings run high, you tend to stay practical and deal with what is in front of you. Your own reaction may arrive later, once things are quiet.", ["wellbeing", "career"], "calm"],
  ["moon.s10", "steps back to understand a feeling", "You tend to look at your feelings from a little distance before you claim them. People close to you may read that as cool when you are still working it out.", ["wellbeing", "relationships"]],
  ["moon.s11", "needs quiet to come back to yourself", "You tend to soak up other people's moods and need time alone to sort out which are yours. Music, water or daydreaming may help you return.", ["wellbeing", "creativity"]],
  // First impression (twelve ways, exact birth time and place).
  ["ascendant.s0", "arrives with visible momentum", "People may see you as direct and ready before you have said much. You tend to meet something new head on, then decide what you think of it.", ["relationships", "career"], "fiery"],
  ["ascendant.s1", "comes across as unhurried", "People often find you solid and easy to be around. You tend to let a new room come to you, and to be harder to push than your manner suggests.", ["relationships"], "calm"],
  ["ascendant.s2", "opens with a question or a joke", "People may find you quick and easy to start talking with. You tend to get your bearings by chatting, even when you are less sure than you sound.", ["relationships", "career"], "outgoing"],
  ["ascendant.s3", "careful at the door, warm inside", "People may find you gentle and a little guarded at first. You tend to check that a place feels safe before you let your softer side show.", ["relationships", "wellbeing"], "reserved"],
  ["ascendant.s4", "noticed when you walk in", "People may see you as warm and sure of yourself, sometimes more than you feel. You tend to give a room your best face and keep doubts for later.", ["relationships", "career"], "outgoing"],
  ["ascendant.s5", "observes before joining in", "People may see you as modest, sharp and helpful. You tend to watch how things work before you offer a view, and then the view is often precise.", ["relationships", "career"], "reserved"],
  ["ascendant.s6", "puts people at their ease", "People often find you gracious and easy to approach. You tend to adjust your manner to keep things pleasant, which may hide how you actually feel.", ["relationships"]],
  ["ascendant.s7", "reads others while giving little away", "People may sense something watchful or intent in you. You tend to learn a lot about someone before you offer much about yourself.", ["relationships"], "reserved"],
  ["ascendant.s8", "meets the world with open curiosity", "People may find you frank, cheerful and game to try things. You tend to say what you see, and the bluntness can land harder than you meant.", ["relationships", "growth"], "outgoing"],
  ["ascendant.s9", "seems older than the moment", "People may take you for capable and serious early on. You tend to hold back your playful side until you know where you stand.", ["relationships", "career"], "reserved"],
  ["ascendant.s10", "friendly with a little distance", "People may find you open-minded and hard to place. You tend to be at ease with all sorts, while choosing carefully who gets close.", ["relationships", "growth"]],
  ["ascendant.s11", "soft-edged and easy to confide in", "People may feel they can tell you things soon after meeting you. You tend to take on the tone of the company, which can leave you needing time apart.", ["relationships", "wellbeing"], "calm"],
  // How they think.
  ["mercury.fire", "names it before others do", "In a discussion, you tend to say what you think while it is still fresh. You may then refine the idea out loud, which can sound more final than you meant.", ["career", "growth"]],
  ["mercury.earth", "wants the working details", "You tend to ask how something would actually work before you agree to it. A vague plan may bother you until you can picture the steps.", ["career"]],
  ["mercury.air", "follows the thread of an idea", "When a subject interests you, you tend to compare angles and draw links between them. You may enjoy the discussion so much that the decision waits.", ["growth", "relationships"]],
  ["mercury.water", "hears what sits under the words", "You tend to take in tone and pauses as much as what is said. A passing remark may stay with you because of how it was meant.", ["relationships"]],
  // How they are close to people.
  ["venus.fire", "shows affection out loud", "When you like someone, you tend to let them know with energy and candour. A connection that goes flat or careful may leave you wondering what has changed.", ["relationships", "creativity"], "expressive"],
  ["venus.earth", "cares through reliable acts", "You tend to show care by turning up, remembering and doing the practical thing. You may trust what people do far more than what they declare.", ["relationships"]],
  ["venus.air", "drawn to good conversation", "You tend to feel close to people who can talk, joke and disagree with you fairly. Too much intensity or closeness at once may make you want some air.", ["relationships", "creativity"]],
  ["venus.water", "tender in quiet ways", "You tend to care through small attentions that are easy to miss. When they go unseen, you may withdraw a little before you say that it mattered.", ["relationships", "wellbeing"]],
  // How they act.
  ["mars.fire", "sparked by a challenge", "When there is something to beat or prove, you tend to find energy quickly. Slow group decisions and long waits may try your patience.", ["career", "growth"], "swift"],
  ["mars.earth", "keeps at it patiently", "Once a task is concrete, you tend to work through it without much fuss. Being made to change course halfway may irritate you more than the work itself.", ["career"], "steady"],
  ["mars.air", "argues it through, then moves", "You tend to act once you have tested the reasoning, often by debating it. If the logic still has a gap, you may stall even when others are ready.", ["career", "growth"]],
  ["mars.water", "fights for what feels personal", "You tend to find your drive when a person or cause you care about is involved. Without that pull, you may find it harder to push.", ["career", "relationships"]],
  // What stands out across the whole picture.
  ["element.fire", "a strong pull toward action", "Across your traits, energy for beginning things stands out. You tend to feel better once something is under way, even if the plan is still rough.", ["growth", "career"], "swift"],
  ["element.earth", "a strong pull toward what is practical", "Across your traits, a wish for things that hold up stands out. You tend to trust what you can see, test and use.", ["career", "wellbeing"]],
  ["element.air", "a strong pull toward ideas", "Across your traits, curiosity and connection stand out. You tend to make sense of things by comparing, naming and talking them over.", ["growth", "relationships"]],
  ["element.water", "a strong pull toward feeling", "Across your traits, attention to feeling stands out. You tend to judge a choice partly by how it sits with you and the people around you.", ["relationships", "wellbeing"]],
  ["modality.cardinal", "likes to set things in motion", "When a situation is stuck, you tend to be the one who proposes a first move. Keeping it going afterwards may interest you less than starting it.", ["career", "growth"]],
  ["modality.fixed", "stays once committed", "You tend to see a choice through when others drift away from it. Letting go of something that has run its course may take you a long while.", ["career", "wellbeing"], "settled"],
  ["modality.mutable", "bends as things shift", "When plans change, you tend to adjust sooner than most. So much flexibility may make it harder to say what you would have preferred.", ["growth", "relationships"]],
  // Core and comfort together.
  ["pair.sun-moon.fire-fire", "wholehearted when something excites you", "What you want and what lifts you tend to point the same way, so you can throw yourself in. You may notice you are running low only after the excitement fades.", ["growth", "wellbeing"]],
  ["pair.sun-moon.earth-earth", "needs something solid underfoot", "You tend to feel right when your days and your aims both rest on something dependable. Uncertainty may weigh on you more than hard work does.", ["career", "wellbeing"]],
  ["pair.sun-moon.air-air", "lives a lot in thought and talk", "You tend to meet both goals and feelings by thinking them over. A feeling that does not fit easily into words may puzzle you for a while.", ["growth", "wellbeing"]],
  ["pair.sun-moon.water-water", "guided by what feels true", "You tend to choose by feel, in your aims as much as in your private moments. When the people around you are tense, your own direction may blur.", ["wellbeing", "relationships"]],
  ["pair.sun-moon.fire-air", "fed by new ideas and lively company", "You tend to come alive when an idea meets someone who is keen on it too. Long quiet stretches may leave you flatter than you expect.", ["creativity", "relationships"]],
  ["pair.sun-moon.earth-water", "steadies others without a fuss", "You tend to combine practical help with a sense of how people are feeling. You may look after a situation so well that nobody asks how you are.", ["relationships", "wellbeing"]],
  // Sharper traits from close or tense links.
  ["link.sun.saturn", "holds a high bar for yourself", "You tend to take responsibility seriously and notice where you fell short first. Praise may be harder to take in than criticism.", ["career", "wellbeing"]],
  ["link.sun.uranus", "needs to do it your own way", "When you are told exactly how to do something, you tend to look for another route. With real freedom, you may do your most original work.", ["career", "growth"]],
  ["link.sun.pluto", "strong-willed once decided", "When something matters to you, you tend to commit completely and hold on. Stepping back may feel like losing, even when it would ease things.", ["career", "growth"]],
  ["link.moon.saturn", "guards feelings until trust is earned", "You tend to manage your feelings alone before letting anyone in. A worry may be quietly carried for a long time while you appear fine.", ["wellbeing", "relationships"], "private"],
  ["link.moon.uranus", "needs space as much as closeness", "You tend to want people near, then suddenly want room to yourself. The switch may surprise you as much as it does them.", ["wellbeing", "relationships"]],
  ["link.moon.pluto", "notices what goes unsaid", "You tend to pick up undercurrents that other people miss or avoid. Your own feelings may run deep enough that small talk about them seems pointless.", ["wellbeing", "relationships"]],
  ["link.mercury.saturn", "thinks a thing through to the end", "You tend to choose your words with care and want to be sure before you speak. A half-formed answer may feel uncomfortable to offer.", ["career", "growth"]],
  ["link.mercury.uranus", "sees the unexpected angle", "You tend to have ideas arrive all at once, often from an odd direction. Explaining the steps afterwards may be the harder part.", ["growth", "creativity"]],
  ["link.mercury.pluto", "digs until it adds up", "You tend to want the whole story and can usually tell when a piece is missing. You may keep turning a question over after others have moved on.", ["career", "growth"]],
  ["link.venus.saturn", "slow to trust, loyal after", "You tend to take close ties seriously and hold back until you are sure of someone. Once you are, you may stay through a great deal.", ["relationships"]],
  ["link.venus.uranus", "drawn to the slightly unusual", "You tend to warm to people who do not follow the usual script. When a tie starts to feel fixed or expected, you may grow restless.", ["relationships", "creativity"]],
  ["link.venus.pluto", "all in when you care", "When someone matters, you tend to give the tie real room in your life. A half-hearted connection may leave you more frustrated than none.", ["relationships"]],
  ["link.mars.saturn", "hesitates, then outlasts", "You tend to hold back before beginning, especially when it counts. Once you have started, you may keep going long after others have stopped.", ["career", "wellbeing"]],
  ["link.mars.uranus", "moves in sudden bursts", "When something has felt stuck for too long, you tend to act all at once. A plan that stops making sense may be dropped just as quickly.", ["career", "growth"], "swift"],
  ["link.mars.pluto", "relentless about what you want", "You tend to push for what you want with unusual force and staying power. Easing off may take a conscious effort.", ["career", "growth"], "fiery"],
  ["link.ascendant.saturn", "reserved until you know people", "People may read you as cautious or formal at first. You tend to warm up slowly in new places, and the dry humour comes out later.", ["relationships", "career"], "reserved"],
  ["link.ascendant.uranus", "plainly your own person", "People often notice an independent streak in you early on. You tend to resist fitting a mould, even a flattering one.", ["relationships", "growth"]],
  ["link.ascendant.pluto", "a presence people feel", "People may sense intensity in you even when you say little. You tend to reveal yourself gradually, and mostly to people who have earned it.", ["relationships", "wellbeing"]],
  ["link.sun.moon", "torn between aim and ease", "You tend to find that what you reach for and what helps you feel safe pull different ways. You may swing between the two until you give each its own time.", ["wellbeing", "growth"]],
];

const toTheme = ([id, title, description, lifeAreas, pole]: Row): NatureTheme => ({ id, title, description, lifeAreas, ...(pole === undefined ? {} : { pole }) });

export const NATURE_THEMES: readonly NatureTheme[] = ROWS.map(toTheme);

/** What is shown in place of two opposed traits: the tension between them, never both. */
export const NATURE_TENSIONS: Readonly<Record<NatureAxis, NatureTheme>> = {
  pace: toTheme(["tension.pace", "holds steady, then moves fast", "You can hold steady for a long time, then move fast once you decide. You tend to look sudden to others when the thinking has been going on quietly for weeks.", ["career", "growth"]]),
  temperature: toTheme(["tension.temperature", "calm outside, a spark underneath", "You tend to keep an even surface while something livelier runs underneath. When a thing truly matters, the heat may show and catch people off guard.", ["relationships", "wellbeing"]]),
  social: toTheme(["tension.social", "outgoing once the room feels right", "You can be quiet and watchful in one setting and lively in the next. You tend to open up once you know who you are with, and to need time apart afterwards.", ["relationships"]]),
  change: toTheme(["tension.change", "wants a home base and new ground", "You tend to want something familiar to return to and something new to head towards. Too much of either may leave you itching for the other.", ["growth", "wellbeing"]]),
  expression: toTheme(["tension.expression", "open about much, private about the core", "You may talk freely about many things while keeping the deepest ones back. You tend to speak about a feeling more readily once it has settled than while it is raw.", ["relationships", "wellbeing"]]),
};
