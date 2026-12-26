import { describe, expect, it } from "vitest";
import {
  GatewayError, LIBRARY_CHAPTERS, LIBRARY_CHAPTER_IDS, LIBRARY_EXAMPLE, LIBRARY_MAX_WORDS, LIBRARY_MIN_WORDS, NATURE_TENSIONS, NATURE_THEMES,
  chapterFactors, chapterWords, containsAstrologyTerm, fallbackChapter, generateChapter, libraryPrompt, libraryTraits, repairChapter, validateChapter,
  type ChapterText, type LibraryVerdict, type ModelGateway, type ModelRequest, type ModelResponse,
} from "../src/index.js";

const ALL = [...NATURE_THEMES, ...Object.values(NATURE_TENSIONS)];
const heart = LIBRARY_CHAPTERS[0]!;
const some = ALL.filter((t) => ["sun.s2", "moon.s1", "mercury.air", "venus.earth", "element.air", "tension.pace"].includes(t.id));
const factors = chapterFactors(heart, some, new Map());
const good = (): ChapterText => fallbackChapter(heart, factors);
const none = new Map<string, LibraryVerdict>();

describe("library chapters", () => {
  it("has twelve chapters, none about health, money, legal matters or how a relationship turns out", () => {
    expect(LIBRARY_CHAPTERS.map((c) => c.id)).toEqual([...LIBRARY_CHAPTER_IDS]);
    expect(LIBRARY_CHAPTERS).toHaveLength(12);
    for (const c of LIBRARY_CHAPTERS) expect(`${c.title} ${c.line}`).not.toMatch(/health|money|legal|financ|outcome/i);
  });

  it("every authored page passes the validator for every trait, alone or in groups", () => {
    for (const chapter of LIBRARY_CHAPTERS) {
      for (let i = 0; i < ALL.length; i += 1) {
        for (const group of [[ALL[i]!], ALL.slice(i, i + 4)]) {
          const page = fallbackChapter(chapter, chapterFactors(chapter, group, none));
          expect(validateChapter(page), `${chapter.id} ${group.map((g) => g.id).join(",")}`).toEqual([]);
          expect(chapterWords(page)).toBeGreaterThanOrEqual(LIBRARY_MIN_WORDS);
          expect(chapterWords(page)).toBeLessThanOrEqual(LIBRARY_MAX_WORDS);
          expect(containsAstrologyTerm(JSON.stringify(page))).toBe(false);
        }
      }
    }
  });

  it("includes the member's own seeds, and softens them when everything was marked Not me", () => {
    expect(JSON.stringify(good())).toContain(factors[0]!.description);
    const rejected = chapterFactors(heart, some, new Map(some.map((t) => [t.id, "not_me" as const])));
    expect(rejected.every((f) => f.feedback === "softened")).toBe(true);
    const page = fallbackChapter(heart, rejected);
    expect(JSON.stringify(page)).toContain("Hold the next lines lightly");
    expect(validateChapter(page)).toEqual([]);
  });

  it("leaves out traits marked Not me and keeps the ones marked Fits", () => {
    const chosen = chapterFactors(heart, some, new Map<string, LibraryVerdict>([["sun.s2", "not_me"], ["moon.s1", "fits"]]));
    expect(chosen.map((f) => f.id)).not.toContain("sun.s2");
    expect(chosen.find((f) => f.id === "moon.s1")?.feedback).toBe("fits");
    expect(chosen.length).toBeGreaterThanOrEqual(2);
  });

  it("does not add a further trait that pulls against a shown one", () => {
    const by = (id: string) => ALL.find((t) => t.id === id)!;
    const merged = libraryTraits([by("sun.s0")], [by("sun.s0"), by("sun.s1"), by("moon.s3")]);
    expect(merged.map((t) => t.id)).toEqual(["sun.s0", "moon.s3"]);
  });

  it("the prompt carries only the chapter brief and the traits' words and answers: no ids, no dates, no names", () => {
    const { system, user } = libraryPrompt(heart, factors);
    const sent = JSON.parse(user) as Record<string, unknown>;
    expect(Object.keys(sent).sort()).toEqual(["about", "chapter", "traits"]);
    for (const t of sent.traits as object[]) expect(Object.keys(t).sort()).toEqual(["feedback", "meaning", "title"]);
    for (const f of factors) expect(user).not.toContain(`"${f.id}"`);
    expect(user).not.toMatch(/sun\.s|moon\.s|element\.|19\d\d/);
    expect(system).toContain(LIBRARY_EXAMPLE);
  });
});

describe("chapter validator", () => {
  const withSentence = (s: string): ChapterText => {
    const page = good();
    return { ...page, sections: page.sections.map((sec, i) => (i === 0 ? { ...sec, paragraphs: [`${sec.paragraphs[0]} ${s}`, ...sec.paragraphs.slice(1)] } : sec)) };
  };
  it.each([
    ["Your sun sign may explain some of this.", "astrology_term"],
    ["noticing when you have changed course without choosing to.", "broken_sentence"],
    ["You will find that people agree with you.", "prediction_or_label"],
    ["This may affect your health more than you think.", "high_stakes"],
    ["You may find money worries weigh on you.", "high_stakes"],
    ["You may leave him when the relationship may not last.", "high_stakes"],
    ["You are a natural leader in most rooms, and it may show.", "stated_as_fact"],
    ["You may find that you don't stop to ask.", "contraction"],
    ["Your journey may unlock a new side of you.", "filler"],
    ["You might take a deep breath before you answer.", "generic_advice"],
    ["You may be the person who rereads a short message twice before answering someone.", "copied_example"],
  ])("refuses %s", (sentence, code) => {
    expect(validateChapter(withSentence(sentence))).toContain(code);
  });

  it("refuses a page that is too short, too long, or has no question", () => {
    const page = good();
    expect(validateChapter({ ...page, sections: page.sections.slice(0, 2).map((s) => ({ ...s, paragraphs: s.paragraphs.slice(0, 1) })) })).toContain("too_short");
    expect(validateChapter({ ...page, sections: page.sections.map((s) => ({ ...s, paragraphs: [...s.paragraphs, ...s.paragraphs] })) })).toContain("too_long");
    expect(validateChapter({ ...page, question: "Think about it." })).toContain("question_shape");
  });

  it("repairs a promise or an off-limits sentence without another call", () => {
    const fixed = repairChapter(withSentence("You will notice this at home. This may affect your health more than you think."), heart);
    expect(validateChapter(fixed)).toEqual([]);
    expect(JSON.stringify(fixed)).toContain("You may notice this at home.");
    expect(JSON.stringify(fixed)).not.toContain("health");
  });
});

describe("generateChapter", () => {
  const scripted = (answers: (ChapterText | Error)[]) => {
    const requests: ModelRequest<unknown>[] = [];
    const gateway: ModelGateway = {
      async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
        requests.push(req as ModelRequest<unknown>);
        const next = answers[requests.length - 1] ?? answers[answers.length - 1]!;
        if (next instanceof Error) throw next;
        return { output: next as T, usage: { inputTokens: 10, outputTokens: 20 }, modelId: `m${requests.length}`, provider: "fake" };
      },
    };
    return { gateway, requests };
  };
  const options = (gateway: ModelGateway) => ({ gateway, budget: { maxInputTokens: 6000, maxOutputTokens: 2000, timeoutMs: 1000, maxSteps: 2 }, attribution: { feature: "personal_layers" as const, userScope: "x", requestId: "r" } });
  const short: ChapterText = { highlight: "You may be brief when it counts most.", sections: [{ heading: "How it shows", paragraphs: ["You may keep things short when you are busy."] }, { heading: "What helps", paragraphs: ["You might add one more line."] }], question: "What would you add?" };

  it("accepts a good page in one call", async () => {
    const s = scripted([good()]);
    const r = await generateChapter(heart, factors, options(s.gateway));
    expect(r.text).not.toBeNull();
    expect(r.calls).toBe(1);
  });

  it("asks once more, naming the problem, and never calls a third time", async () => {
    const s = scripted([short]);
    const r = await generateChapter(heart, factors, options(s.gateway));
    expect(r.text).toBeNull();
    expect(r.codes).toContain("too_short");
    expect(s.requests).toHaveLength(2);
    expect(s.requests[0]!.maxCalls).toBe(2);
    expect(s.requests[1]!.maxCalls).toBe(1);
    expect(s.requests[1]!.skipModels).toEqual(["m1"]);
    expect(s.requests[1]!.system).toContain("too_short");
  });

  it("stops after a chain that used both calls", async () => {
    const error = Object.assign(new GatewayError("timeout", "slow"), { tried: ["a", "b"] });
    const s = scripted([error]);
    const r = await generateChapter(heart, factors, options(s.gateway));
    expect(r).toMatchObject({ text: null, calls: 2 });
    expect(s.requests).toHaveLength(1);
  });
});
