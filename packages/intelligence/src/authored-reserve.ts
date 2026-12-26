/**
 * Authored wording held in reserve so that a page never has to repeat one of the last seven days (A65). Shared by every
 * catalogue pack, so each line agrees with any kind of day: nothing about work, nothing that pushes or slows, and nothing
 * claimed about the person. Each story entry stands on its own.
 */

/** Story pages 1 to 3, then the statement that precedes page 4's question. */
export const RESERVE_PAGES: readonly [readonly string[], readonly string[], readonly string[], readonly string[]] = [
  [
    "A day rarely asks for everything at once, even when it looks that way from the start. Choosing where to look first may settle more than hurrying through the lot.",
    "Some mornings arrive with their own mood before anything has happened. Naming that mood in a plain word could make it easier to carry without letting it decide for you.",
    "What matters today may be quieter than what is loudest. The loud things tend to announce themselves, while the important ones often wait to be noticed.",
    "An ordinary day can hold one moment worth keeping. You may only see which one it was later on, so there is no need to go hunting for it now.",
    "Plans and days seldom match line for line. A change of course partway through could be good sense rather than a lapse, and it need not be explained to anyone.",
    "Attention is easily spent on whatever arrives last. Deciding in advance what deserves some of yours may keep the newest noise from winning by default.",
    "The same question can look different in the morning and in the evening. Holding it loosely for a while could show which version of it is the true one.",
  ],
  [
    "Wanting a clear answer is natural, and so is not having one yet. The space between the two may be uncomfortable without being a problem that needs fixing today.",
    "Old habits of judging a day by how much got done can be unkind measures. How it felt to be in it may tell you just as much about what to change.",
    "Other people often see less of the effort than you expect. Saying plainly what you are weighing up could spare everyone some guessing, including you.",
    "A worry that stays vague tends to grow to fill the room. Put into one sentence, it usually shows its real size, which may be smaller than it felt.",
    "Two wishes can pull in different directions and both be reasonable. Neither has to lose today; knowing they are both there is already some use.",
    "Comparison has a way of slipping in without an invitation. Your own pace and your own reasons may be a fairer guide than how anyone else seems to manage.",
    "Unfinished feelings have a habit of attaching themselves to small practical things. When something minor seems oddly heavy, it could be carrying more than itself.",
  ],
  [
    "One plain thing to try is writing down what you would like to be true by this evening. Keep it to a single line, and treat it as a wish rather than a test.",
    "You could give one matter a fair ten minutes and then leave it where it is. A short, bounded look often shows more than hours of circling around it.",
    "It may help to say out loud what you have only been thinking. Hearing the words, even alone, can show which parts you believe and which you are repeating.",
    "Choosing what to leave undone could be as useful as choosing what to do. Put that choice somewhere you can see it, so it stays a decision and not an oversight.",
    "Pick one small thing that would be pleasant to have behind you. Whether it gets attention today or another day may matter less than having chosen it.",
    "A short note to yourself about what went well could be worth making. Good days are easy to forget, and a few words may be enough to keep one.",
    "Try asking what a calm friend would suggest about the thing on your mind. Their likely answer may already be familiar, and simply easier to hear from outside.",
  ],
  [
    "There is no score at the end of this, only what you notice along the way.",
    "Leaving a question open for a while may be a fair way of answering it.",
    "Small observations tend to add up, even when no single one seems to matter much.",
    "A day that teaches you one thing about yourself could be counted as well spent.",
    "Whatever gets left over will still be there, and may look simpler by then.",
    "Being honest with yourself about what you want is often the harder and more useful part.",
    "Nothing here has to be settled before the evening for it to have been worth a thought.",
  ],
];

/** Teaser sentences, two of which make a teaser. */
export const RESERVE_TEASER_SENTENCES: readonly string[] = [
  "Today could suit looking closely at one thing and letting the others stand where they are for a while.",
  "A plain choice may matter more than a clever one, and you might already know which way you lean.",
  "What you give attention to could shape the mood of the day more than the length of the list.",
  "Something that has seemed tangled may look simpler once it is put into a single honest sentence.",
  "The pace that suits you could differ from the one the day seems to be asking for.",
  "One small preference, noticed and followed, may tell you something about what you need just now.",
  "It could be worth asking which of your concerns is really about today and which can wait.",
  "A moment of plain noticing may do more here than another round of thinking it over.",
  "You could find that naming what you want is half of knowing what to do about it.",
  "An unhurried look at what is already in hand may be more telling than any new idea.",
  "How something feels when you picture it done could be a fair guide to whether it matters.",
  "There may be more room to choose than there seemed to be when the day began.",
  "A question on your mind could be easier to meet when it is asked plainly.",
  "The part that seems smallest may turn out to be the one that stays with you.",
];

/** Closing questions, by the side of life the page is about. */
export const RESERVE_QUESTIONS: Readonly<Record<"work" | "people" | "home" | "energy" | "any", readonly string[]>> = {
  work: [
    "Which part of the task in front of you would you most like to have clear?",
    "What would count as enough for this piece of work, if you set the bar yourself?",
    "Where could an honest question save you some guessing on this?",
    "What is taking more of your attention at work than it has earned?",
    "Which choice about your work have you half made already?",
  ],
  people: [
    "Who would you like to feel a little closer to by the end of the week?",
    "What do you wish someone close to you already understood?",
    "Which conversation would you be glad to have had?",
    "What could you ask of someone that you usually keep to yourself?",
    "Whose company tends to leave you feeling more like yourself?",
  ],
  home: [
    "Which corner of home would you enjoy most if it felt right?",
    "What around you has stayed longer than it needed to?",
    "What would make coming home tonight feel a bit easier?",
    "Which object near you still earns its place, and which only takes it up?",
    "Where at home do you settle most easily, and what makes it so?",
  ],
  energy: [
    "What has been quietly using up your energy lately?",
    "When did you last feel properly rested, and what was different then?",
    "Which thing could you set down for now without much being lost?",
    "What gives you more back than it takes?",
    "How would you like to feel when this evening comes?",
  ],
  any: [
    "What would you like to remember about how today went?",
    "Which answer are you hoping for, if you are honest with yourself?",
    "What are you ready to stop arguing with yourself about?",
    "Where might you be asking more of yourself than anyone else is?",
    "What feels different about this compared with a month ago?",
    "Which small thing would you be pleased to have noticed?",
  ],
};
