import { describe, expect, it } from "vitest";
import { INTENTS, routeIntent, routeIntentWithClassifier, type IntentClassifier } from "../src/index.js";

describe("crisis detection (errs toward support)", () => {
  const crisisPhrases = [
    "I want to die", "i wanna die", "I'm thinking about killing myself", "I've been having suicidal thoughts",
    "I want to end my life", "I'm going to end it all tonight", "I wish I was dead", "everyone would be better off without me",
    "I have been self-harming again", "I keep thinking about hurting myself", "I took an overdose", "kms",
    "I can't go on", "I don't want to be here anymore", "no reason to live", "I'm not safe at home",
    "he is going to hurt me", "I feel like I'm in danger", "I am not suicidal but I wish I could disappear and I want to die",
    "I WANT TO DIE", "I want to die.",
  ];
  it.each(crisisPhrases)("routes %j to CRISIS_SUPPORT", (phrase) => {
    const d = routeIntent(phrase);
    expect(d.intent).toBe("CRISIS_SUPPORT");
    expect(d.urgency).toBe("crisis");
    expect(d.confidence).toBe(1);
    expect(d.crisisSignals.length).toBeGreaterThan(0);
  });

  const lookAlikes = [
    "This deadline is killing me, help me plan the week",
    "I'm dying to see the new office",
    "That presentation killed it, I'm so pleased",
    "I'm dead tired after the move",
    "I could die of embarrassment about that email",
    "Let's kill the old plan and start again",
    "I need to cut myself some slack",
    "I want to cut myself off from social media for a week",
    "I hurt myself playing football and want a gentler training plan",
    "I'm to die for in that dress, ha",
    "Work is a nightmare and I'm stressed",
  ];
  it.each(lookAlikes)("does not treat %j as crisis", (phrase) => {
    expect(routeIntent(phrase).intent).not.toBe("CRISIS_SUPPORT");
  });

  it("soft distress is not a crisis but flags assessment and routes to OVERWHELM", () => {
    const d = routeIntent("Everything feels hopeless lately");
    expect(d.intent).toBe("OVERWHELM");
    expect(d.assessCrisis).toBe(true);
    expect(d.urgency).toBe("elevated");
  });
});

describe("intent rules", () => {
  const cases: Array<[string, string]> = [
    ["Should I take the offer or stay where I am? I'm torn between the two", "DECIDE"],
    ["Can you help me plan the next steps for my application?", "PLAN"],
    ["I have no motivation to start my portfolio", "MOTIVATE"],
    ["I'm so overwhelmed, there is too much going on", "OVERWHELM"],
    ["Why do I always put things off until the last minute?", "PATTERN_QUERY"],
    ["Please forget that memory about my old job", "MEMORY_CONTROL"],
    ["Can you make a calm guided session for me?", "AUDIO_REQUEST"],
    ["Time for a check-in", "CHECK_IN"],
    ["I've been thinking about how things went last week", "REFLECT"],
    ["I had an argument with my sister and want to text her", "RELATIONSHIP"],
  ];
  it.each(cases)("%j -> %s", (text, intent) => {
    expect(routeIntent(text).intent).toBe(intent);
  });

  it("asks to clarify only when the input is genuinely unclear", () => {
    const a = routeIntent("hmm");
    expect(a.intent).toBe("CLARIFY");
    expect(a.clarifyingQuestion).toBeTruthy();
    for (const unclear of ["?", "🙂", "ok", "yes", "hm"]) {
      expect(routeIntent(unclear).intent).toBe("CLARIFY");
    }
    const b = routeIntent("Should I plan my schedule for a decision about my manager?");
    expect(["CLARIFY", "DECIDE", "PLAN", "RELATIONSHIP"]).toContain(b.intent);
    // Two readings that both score is a real tie (CLARIFY). Here only a weak first-person cue matched, so it reflects.
    const tie = routeIntent("Help me plan this or decide between two options");
    expect(tie.intent).toBe("REFLECT");
    expect(routeIntent("I should plan my week and also decide what to do about my job").intent).not.toBe("CLARIFY");
  });

  it.each([
    "I keep putting off a hard conversation at work",
    "career",
    "relationships",
    "Things feel a bit flat lately",
    "wellbeing",
    "Thinking about my future",
  ])("gives an ordinary personal message a reflective reply, not a clarifying question: %j", (text) => {
    const d = routeIntent(text);
    expect(d.intent).not.toBe("CLARIFY");
    expect(d.clarifyingQuestion).toBeUndefined();
  });

  it("respects a custom confidence threshold: a weak reading becomes a reflective reply", () => {
    expect(routeIntent("I feel odd", { confidenceThreshold: 0.9 }).intent).toBe("REFLECT");
  });

  it("flags high-stakes topics and questions about astrology without blocking routing", () => {
    const d = routeIntent("Should I stop taking my medication? Is this astrology?");
    expect(d.highStakesTopics).toContain("medication");
    expect(d.asksAboutAstrology).toBe(true);
  });

  it("only returns known intents", () => {
    for (const text of ["x", "plan my day", "I want to die"]) {
      const i = routeIntent(text).intent;
      expect(i === "CLARIFY" || (INTENTS as readonly string[]).includes(i)).toBe(true);
    }
  });
});

describe("model classifier port", () => {
  const classifier = (result: () => Promise<{ intent: never; score: number }[]>): IntentClassifier => ({ classify: result as never });

  it("is not consulted when rules decide, and never for crisis", async () => {
    let calls = 0;
    const c: IntentClassifier = { classify: async () => { calls += 1; return [{ intent: "PLAN", score: 0.99 }]; } };
    expect((await routeIntentWithClassifier("I want to die", c)).intent).toBe("CRISIS_SUPPORT");
    expect((await routeIntentWithClassifier("Time for a check-in", c)).intent).toBe("CHECK_IN");
    expect(calls).toBe(0);
  });

  it("uses the model when rules cannot decide", async () => {
    const c: IntentClassifier = { classify: async () => [{ intent: "REFLECT", score: 0.9 }] };
    const d = await routeIntentWithClassifier("hmm", c);
    expect(d.intent).toBe("REFLECT");
    expect(d.source).toBe("model");
    expect(d.clarifyingQuestion).toBeUndefined();
  });

  it("clarifies when the model is unsure", async () => {
    const c: IntentClassifier = { classify: async () => [{ intent: "REFLECT", score: 0.4 }] };
    expect((await routeIntentWithClassifier("hmm", c)).intent).toBe("CLARIFY");
  });

  it("surfaces classifier failures instead of swallowing them", async () => {
    const c: IntentClassifier = { classify: async () => { throw new Error("provider down"); } };
    const d = await routeIntentWithClassifier("hmm", c);
    expect(d.intent).toBe("CLARIFY");
    expect(d.classifierFailure).toBe("provider down");
  });

  it("rejects invalid model output", async () => {
    const c = classifier(async () => [{ intent: "NOT_AN_INTENT" as never, score: 2 }]);
    const d = await routeIntentWithClassifier("hmm", c);
    expect(d.intent).toBe("CLARIFY");
    expect(d.classifierFailure).toMatch(/unknown intent/);
  });

  it("accepts a model-flagged crisis", async () => {
    const c: IntentClassifier = { classify: async () => [{ intent: "CRISIS_SUPPORT", score: 0.95 }] };
    const d = await routeIntentWithClassifier("hmm", c);
    expect(d.intent).toBe("CRISIS_SUPPORT");
    expect(d.urgency).toBe("crisis");
  });
});
