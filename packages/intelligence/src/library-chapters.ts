/**
 * The twelve chapters of "Your nature, in depth", with their authored text. A chapter is never empty: when no model page
 * can be shown, the reader gets this authored text with the member's own trait seeds placed inside it
 * (`fallbackChapter` in library.ts). Authored copy follows the house style (British spelling, no contractions), describes
 * tendencies only and never mentions health, money, legal matters or how a relationship turns out (the disclosure says
 * personal timing is never used for them). test/library.test.ts holds every fallback page to the model validator.
 */
export const LIBRARY_CHAPTER_IDS = [
  "heart", "thinking", "feelings", "love", "friendship", "family", "work", "communication", "conflict", "pressure", "growth", "play",
] as const;
export type LibraryChapterId = (typeof LIBRARY_CHAPTER_IDS)[number];

export interface LibraryChapter {
  readonly id: LibraryChapterId;
  readonly title: string;
  /** Short line for the chapter list. */
  readonly line: string;
  /** What the chapter is about, given to the model. */
  readonly brief: string;
  /** Internal factor id prefixes that speak to this chapter, most relevant first. */
  readonly prefer: readonly string[];
  readonly highlight: string;
  /** Opening paragraph of "How it shows", before the member's traits. */
  readonly how: string;
  readonly helps: readonly string[];
  readonly watch: string;
  readonly experiment: string;
  readonly question: string;
}

export const LIBRARY_CHAPTERS: readonly LibraryChapter[] = [
  {
    id: "heart",
    title: "Who you are at heart",
    line: "The thread that runs through how you meet your days.",
    brief: "the core of the person: what drives them, what they care about and how that shows in ordinary days",
    prefer: ["sun.", "tension.", "pair.", "moon.", "element.", "modality.", "link.sun."],
    highlight: "You may be more consistent underneath than your moods suggest.",
    how: "Most people notice their own habits only when something interrupts them. At heart, you tend to return to a few ways of meeting things, whatever the day brings. They may be so familiar that you hardly count them as yours. The descriptions below are starting points drawn from your profile, written to be tested against your own memory rather than accepted as a verdict.",
    helps: [
      "It may help to think of a day that felt unusually like you. Who was there, what were you doing and what did you not have to force? The details often show what you care about more clearly than a list of strengths could.",
      "You might also notice what you defend without being asked. A small thing you refuse to give up can say a lot about what sits at the centre for you.",
    ],
    watch: "A strength that fits you well can also run on its own. When it does, you may keep doing the familiar thing after the situation has changed, and feel puzzled that it no longer works.",
    experiment: "For one week, pick a single description above that felt close and look for it once a day. Note one moment where it helped and one where a lighter version might have served you better. After a few days you may see which parts are truly yours and which are habits you picked up from the people and places around you.",
    question: "Which part of this sounds most like you on an ordinary day, and which part do you wish were more true?",
  },
  {
    id: "thinking",
    title: "How you think and decide",
    line: "What you need to see before you make up your mind.",
    brief: "how they take in information, weigh options and make decisions",
    prefer: ["mercury.", "link.mercury.", "tension.pace", "sun.", "element.", "modality."],
    highlight: "Your way of deciding may be sounder than it feels in the middle of it.",
    how: "Every mind has a preferred order. Some people want the facts first, some the feel of a thing, some the conversation that lets them hear themselves. You tend to have an order of your own, and a decision can feel wrong simply because it was taken in somebody else's order.",
    helps: [
      "When a choice is stuck, it may help to write down what you already know and what you are only assuming. The gap between the two is often where the worry lives.",
      "You might decide in advance what would be enough to go on. A clear stopping point can spare you a second and third round of the same thought, especially when the choice is small.",
      "Saying your reasoning aloud to someone who does not rush you may show you which argument you actually believe.",
    ],
    watch: "Thinking can turn into circling. If the same points keep returning without anything new, you may have finished deciding already and be waiting for permission to say so.",
    experiment: "Take one small decision this week and notice the steps you go through: what you check first, who you want to hear from and what finally tips it. Then compare it with a choice that went well in the past. The likeness between them may tell you more about your judgement than any general rule about thinking faster or slower.",
    question: "When did you last trust your own judgement without checking it with anyone, and what made that possible?",
  },
  {
    id: "feelings",
    title: "Feelings and what restores you",
    line: "How emotion moves through you, and what brings you back.",
    brief: "how they experience feelings and what helps them come back to themselves after a hard or busy stretch",
    prefer: ["moon.", "link.moon.", "tension.expression", "tension.temperature", "venus.water", "element.water", "element.", "pair."],
    highlight: "What restores you may be simpler and more particular than general advice allows.",
    how: "Feelings tend to have a pace. Some arrive at once and pass quickly, others turn up hours later, when the room is quiet and the moment has gone. You may recognise your own pace from how long it takes you to say what was actually going on.",
    helps: [
      "It may help to keep a short list of places, people and activities after which you reliably feel more like yourself. Trust what happens over what you think ought to work.",
      "You might name the feeling in plain words before you explain it. Saying that you are flat, stung or restless is often easier than finding the whole story, and it can be enough for the moment.",
    ],
    watch: "It is possible to look settled while carrying a great deal. If you notice yourself becoming short with people who have done nothing wrong, or losing interest in things you usually enjoy, you may be fuller than you thought.",
    experiment: "After the next demanding day, try the thing on your list that costs the least effort, and check how you feel half an hour later. Do the same with something you usually reach for out of habit, such as scrolling or staying busy. The difference may be worth knowing, because the habit and the restorer may not be the same.",
    question: "What do you reach for when you are worn thin, and does it actually leave you feeling restored?",
  },
  {
    id: "love",
    title: "Love and closeness",
    line: "How you show care, and what lets you feel it back.",
    brief: "how they show affection, what helps them feel close and what can get in the way",
    prefer: ["venus.", "link.venus.", "moon.", "tension.expression", "tension.temperature", "mars.", "element."],
    highlight: "The way you show care may not be the way you most hope to receive it.",
    how: "Closeness rarely looks the same to two people. One may hear love in words, another in time spent or a task quietly done. You tend to have your own signals, and you may notice their absence far faster than you notice when you are giving them.",
    helps: [
      "It may help to tell the people you are close to what reassures you, in ordinary language and at a calm moment. Few of them can guess it, however much they care.",
      "You might watch for how others show affection in their own way. A lift, a saved article or a remembered detail can carry more than it seems.",
      "A small, regular ritual, such as a cup of something together each evening, may do more than one grand gesture.",
    ],
    watch: "When closeness feels uncertain, you may test it without meaning to, by going quiet, getting busy or saying that you do not mind. The other person often reads the surface and takes you at your word.",
    experiment: "Think of someone you feel at ease with. Notice what they do that lets you relax, and what you do for them in return. Then choose one of those things and offer it on purpose this week. You may learn something about your own signals from how naturally it comes, or how awkward it feels to say out loud.",
    question: "What would you like someone close to you to understand about how you care, without having to be told twice?",
  },
  {
    id: "friendship",
    title: "Friendship and social life",
    line: "Who you warm to, and how much company suits you.",
    brief: "friendship, groups and social energy: who they warm to and what kind of company suits them",
    prefer: ["venus.", "ascendant.", "link.ascendant.", "tension.social", "mercury.", "sun.", "element."],
    highlight: "The company that suits you may matter more than the amount of it.",
    how: "Friendship can be measured in many ways, by how often you meet or by how easily you pick up again. You tend to have a natural range of company, beyond which even people you like can start to feel like work. Knowing that range may save you from reading tiredness as a lack of affection.",
    helps: [
      "It may help to notice which friendships leave you lighter and which leave you replaying the conversation. Neither is wrong to keep, yet they ask different things of you.",
      "You might suggest the kind of meeting that suits you, a walk to somewhere particular, a shared task or a long table, rather than fitting each time into the plans of others.",
      "A short message that names a specific memory can reopen a tie that has gone quiet.",
    ],
    watch: "You may assume that others know you are fond of them because you know it yourself. Long gaps can then look like a choice, when from your side nothing has changed at all.",
    experiment: "Think of one person you have been meaning to contact. Send something small and specific today, without apologising for the gap. Notice whether the hesitation was about them, about your energy or about wanting the message to be perfect. The answer may tell you what usually stands between you and the people you like.",
    question: "In whose company do you feel least need to manage how you come across?",
  },
  {
    id: "family",
    title: "Family and home",
    line: "What home means to you, and the roles you slip into.",
    brief: "home, belonging and the roles they take on with family or the people they live with",
    prefer: ["moon.", "link.moon.", "tension.change", "venus.", "modality.", "element.", "pair."],
    highlight: "Home may be a feeling you carry as much as a place you return to.",
    how: "People often learn a role early, such as the organiser, the peacemaker, the funny one or the one who does not make a fuss. You may still step into yours without noticing, particularly around those who have known you longest, even when life elsewhere has changed you.",
    helps: [
      "It may help to decide what you want your own space to do for you. It might calm you, welcome others or give you room to make things, and each asks for something different.",
      "You might choose one family habit you value and keep it deliberately, and one you are ready to set down. Both can be done quietly, without a speech.",
    ],
    watch: "Old roles can pull hard. You may find yourself reacting as you did years ago, then wondering why a small remark mattered so much. That is often the role answering rather than the person you are now.",
    experiment: "Before the next gathering or a long call, picture the moment you usually get drawn in. Decide on one thing you would like to do differently, something modest enough that nobody else needs to agree to it. Afterwards, notice what happened in you more than what happened in the room, and whether the role loosened at all.",
    question: "Which role do you play at home that you would choose again, and which one do you play only out of habit?",
  },
  {
    id: "work",
    title: "Work and ambition",
    line: "What drives your effort and what drains it.",
    brief: "how they work, what motivates them, the conditions in which they do their best and what wears them down",
    prefer: ["sun.", "mars.", "link.mars.", "link.sun.saturn", "tension.pace", "modality.", "element."],
    highlight: "Your best effort may depend on conditions you can name and ask for.",
    how: "Ambition is not necessarily loud. It can look like wanting to do one thing properly, to be trusted with more or to have room to work in your own way. You tend to find energy when certain conditions are present, and to stall when they are missing, however much you care about the result.",
    helps: [
      "It may help to look back at a piece of work you were proud of and ask what made it possible. It could have been a clear brief, a real deadline, a good partner or simply being left alone.",
      "You might protect the part of the day when your thinking is sharpest for the task that needs it most, and give the smaller things what is left.",
      "Agreeing early on what finished looks like can stop a task from quietly growing.",
    ],
    watch: "Effort can become a way of proving something. If nothing you complete feels like enough, you may be measuring against a standard that moves whenever you get near it.",
    experiment: "Choose one task this week and write a single sentence about what good enough would mean before you begin. When you reach it, stop and notice the urge to carry on. You may find that the urge comes from care, from habit or from worry about being judged, and each of those calls for a different answer.",
    question: "What would you work on with real energy even if nobody else noticed the result?",
  },
  {
    id: "communication",
    title: "Communication",
    line: "How you put things, and how they tend to land.",
    brief: "how they speak, write and listen, and how others may hear them",
    prefer: ["mercury.", "link.mercury.", "ascendant.", "link.ascendant.", "tension.expression", "tension.social", "element."],
    highlight: "What you mean and what arrives may differ more than you expect.",
    how: "Everyone has a default register. Some speak to find out what they think, some speak once the thought is finished, and some say the most through tone and timing. You may notice yours most when somebody else uses a very different one and you find yourself impatient or lost.",
    helps: [
      "It may help to say what kind of reply you are after, whether you want ideas, a second view or simply someone to hear it. This can spare both of you a muddle.",
      "You might check what the other person understood by asking them to tell you their reading of it, kindly and without testing them.",
      "When something matters, a short written note can give you time to choose your words and give the other person time to take them in.",
    ],
    watch: "Under strain, a habit that usually serves you can sharpen. Clear may turn blunt, careful may turn vague and lively may leave little space for a reply.",
    experiment: "In your next conversation that matters, leave a pause after the other person finishes before you answer. Notice what you were about to say and whether it still seems right. Later, think about one moment where you were understood at once. The way you spoke then may be worth returning to, especially with people who find your usual style hard to read.",
    question: "What do you most often wish you had said more plainly, and who was it meant for?",
  },
  {
    id: "conflict",
    title: "Conflict and repair",
    line: "What happens when you disagree, and how you find your way back.",
    brief: "how they meet disagreement, what they need during it and how they repair afterwards",
    prefer: ["mars.", "link.mars.", "mercury.", "venus.", "tension.temperature", "tension.pace", "moon.", "element."],
    highlight: "How you come back from a disagreement may say more than how you argue.",
    how: "Some people move towards friction, some away from it and some stay very still until it passes. You tend to have a first move that happens before you have chosen it. Recognising that move may give you a moment in which to choose the second one.",
    helps: [
      "It may help to agree that either person can ask for a pause, with a clear time to return. A pause without a return can feel like being left.",
      "You might describe what you saw and how it affected you, rather than what the other person is like. It is easier to answer a moment than a character.",
      "Repair can be small. Naming your own part, even a little of it, often makes room for the other person to do the same.",
    ],
    watch: "Being right can become the goal without anyone deciding it should. You may win the point and still feel distant, because what you wanted was to be understood.",
    experiment: "Think of a recent disagreement that has cooled. Write down what you were protecting at the time, in one line. Then guess what the other person may have been protecting. You do not have to send it to anyone. Seeing both lines side by side may change how you open the subject next time, or show you that it can rest.",
    question: "What do you need to hear after a disagreement before it truly feels finished?",
  },
  {
    id: "pressure",
    title: "Under pressure",
    line: "What changes in you when the load gets heavy.",
    brief: "how their tendencies shift when stretched, what early signs look like and what steadies them",
    prefer: ["moon.", "mars.", "link.sun.saturn", "link.moon.", "link.mars.", "tension.pace", "modality.", "element."],
    highlight: "Your early warning signs may be visible before the strain feels serious.",
    how: "Pressure rarely creates a new person. More often it turns up the volume on what is already there. You may become more of what you are, quicker, quieter, stricter or more scattered, and the people around you sometimes see the change before you do.",
    helps: [
      "It may help to name your own first sign. It could be skipping the things you enjoy, rereading the same line, snapping at small noises or saying yes when you mean no.",
      "You might choose in advance one thing that can wait and one person you can tell that it is a heavy week. Deciding this while calm is easier than deciding it in the middle.",
      "Writing the whole list down can turn a cloud into items, some of which may not be yours at all.",
    ],
    watch: "The habit that once got you through a hard time may still switch on for an ordinary busy one. It can cost more now than it gives, especially if it keeps others from helping.",
    experiment: "Look back at the last stretch that felt like too much and find the first thing that changed. Tell it to someone you trust, or note it somewhere visible. The next time it appears, treat it as a signal to reduce something small, and see whether catching it early may alter how the rest of the week goes.",
    question: "What do people who know you well notice first when you are stretched?",
  },
  {
    id: "growth",
    title: "Growth edges",
    line: "Where a small stretch may open something new.",
    brief: "the places where their strengths overreach and the small stretches that may widen their range",
    prefer: ["link.", "tension.", "sun.", "modality.", "element.", "pair."],
    highlight: "Your next step may sit right beside something you already do well.",
    how: "Growth is often described as fixing what is weak. It may be closer to widening what you already do, so that a strength has more than one setting. The places where you feel a small, repeated friction are usually worth a look, because they show where your usual way reaches its limit.",
    helps: [
      "It may help to pick an edge that is slightly uncomfortable rather than frightening. If the stretch is too large, you are likely to return to the familiar and call it proof.",
      "You might ask someone you trust where they see you hold back. Listen for the example they give more than the label.",
      "Keeping a note of the times you did the new thing, however briefly, can show change that memory tends to miss.",
    ],
    watch: "Wanting to improve can turn into a quiet habit of finding fault. If every description of yourself becomes a task, you may lose sight of what is already working.",
    experiment: "Choose one situation that comes round often, such as being asked for a view or being offered help. Decide on a response that is one notch different from your usual one and try it twice. Then notice what you feared would happen and what did. The gap between them may be the most useful thing you learn.",
    question: "What would you attempt if you did not need to be good at it straight away?",
  },
  {
    id: "play",
    title: "Play and creativity",
    line: "What you do for the joy of it, and how ideas reach you.",
    brief: "play, curiosity and making things: what they enjoy for its own sake and how ideas come to them",
    prefer: ["sun.", "venus.", "ascendant.", "link.venus.uranus", "link.mercury.uranus", "tension.change", "element."],
    highlight: "Play may return more easily when nothing has to come of it.",
    how: "Creativity is wider than art. It can show in how you arrange a shelf, tell a story, cook from what is left or find a way round a dull problem. You tend to have a kind of play that comes easily, though it may have been crowded out or treated as something to earn.",
    helps: [
      "It may help to remember what absorbed you before anyone judged the result. The activity itself may have changed, while the pleasure underneath it has stayed much the same.",
      "You might set a small, low-stakes space for it, ten minutes with a pencil, an instrument or a patch of soil, and leave the outcome open.",
      "Company can matter. Some ideas arrive when you are alone, others only when somebody else is there to bounce them off.",
    ],
    watch: "Turning every pleasure into a project can drain it. If you find yourself planning, tracking or comparing, you may have stepped out of play without noticing.",
    experiment: "This week, make or try something that is for your eyes only. Stop while it is still enjoyable rather than when it is finished. Notice how soon the urge to judge it appears, and what helps it fade. You may find that the hardest part is allowing yourself to begin without a reason, and that the rest follows from there.",
    question: "When did you last lose track of time doing something for no reason except that you liked it?",
  },
];

export const libraryChapter = (id: string): LibraryChapter | undefined => LIBRARY_CHAPTERS.find((c) => c.id === id);
