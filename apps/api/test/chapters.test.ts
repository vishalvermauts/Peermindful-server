import { afterAll, describe, expect, it } from "vitest";
import { Chapter, ChapterId, ChapterList, NatureResponse } from "@peermindful/contracts";
import { GatewayError, LIBRARY_CHAPTER_IDS, chapterWords, containsAstrologyTerm, fallbackChapter, libraryChapter, type ModelGateway, type ModelRequest, type ModelResponse } from "@peermindful/intelligence";
import { AstroTimingEngine } from "../src/index.js";
import { CHAPTERS_PER_DAY } from "../src/domain/chapters.js";
import { call, makeInternal, makeWorker, uid, userIdOf, userWithTiming, type Harness } from "./helpers.js";
import { startInsightHarness } from "./insight-helpers.js";

/** "Your nature, in depth": writing on first open, caching, rewrites on changed answers, caps, export and deletion. */

interface Script { gateway: ModelGateway; calls: { user: string; system: string }[] }
function scripted(fail = false): Script {
  const calls: Script["calls"] = [];
  const gateway: ModelGateway = {
    async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
      if (req.output.name !== "peermindful_library_chapter") throw new GatewayError("unavailable", "not scripted");
      calls.push({ user: req.user, system: req.system });
      if (fail) throw new GatewayError("provider_error", "down");
      // A valid page: the authored one, marked with the call number so a rewrite is visible.
      const chapter = libraryChapter(ChapterId.options.find((id) => req.user.includes(`"chapter":"${libraryChapter(id)!.title}"`))!)!;
      const page = fallbackChapter(chapter, []);
      const raw = { ...page, highlight: `You may notice this is draft number ${calls.length} of the page.`, sections: page.sections.map((s) => ({ ...s, paragraphs: [...s.paragraphs] })) };
      return { output: req.output.parse(raw).ok ? (raw as T) : (undefined as T), usage: { inputTokens: 100, outputTokens: 700, costMicros: 10 }, modelId: "fake-model", provider: "fake" };
    },
  };
  return { gateway, calls };
}

const open: Harness[] = [];
afterAll(async () => { for (const h of open) await h.close(); });

async function start(s: Script = scripted()) {
  const h = await startInsightHarness({}, { modelGateway: s.gateway });
  open.push(h);
  return { h, calls: s.calls };
}

async function readyUser(h: Harness, who: string): Promise<void> {
  await makeInternal(h, who);
  (h as Harness & { clock: { now: Date } }).clock.now = new Date();
  await userWithTiming(h, who);
  await makeWorker(h, new AstroTimingEngine()).drain();
}

const list = async (h: Harness, who: string) => ChapterList.parse((await call(h, who, "GET", "/v1/chapters")).body);
const read = async (h: Harness, who: string, id: string) => Chapter.parse((await call(h, who, "GET", `/v1/chapters/${id}`)).body);
const rows = async (h: Harness, who: string) => {
  const id = await userIdOf(h, who);
  return h.db.withSystem((q) => q.query<{ chapter_id: string; source: string; inputs_hash: string }>("SELECT chapter_id, source, inputs_hash FROM library_chapters WHERE user_id=$1 ORDER BY chapter_id", [id]));
};

describe("chapter list and reading", () => {
  it("contract ids match the intelligence chapters", () => {
    expect(ChapterId.options).toEqual([...LIBRARY_CHAPTER_IDS]);
  });

  it("says why there is nothing before consent and a ready calculation", async () => {
    const { h, calls } = await start();
    const u = uid();
    await makeInternal(h, u);
    expect(await list(h, u)).toEqual({ state: "consent_required" });
    expect((await call(h, u, "GET", "/v1/chapters/heart")).status).not.toBe(200);
    await userWithTiming(h, u);
    expect(await list(h, u)).toEqual({ state: "timing_unavailable", reason: "preparing" });
    expect(calls).toHaveLength(0);
    expect((await call(h, u, "GET", "/v1/chapters/money")).status).toBe(400);
  });

  it("lists twelve chapters, writes the first two ahead, and each chapter once", async () => {
    const { h, calls } = await start();
    const u = uid();
    await readyUser(h, u);
    const first = await list(h, u);
    if (first.state !== "ready") throw new Error("not ready");
    expect(first.chapters.map((c) => c.id)).toEqual([...LIBRARY_CHAPTER_IDS]);
    await h.app.chapters.idle();
    expect(calls).toHaveLength(2);
    const after = await list(h, u);
    if (after.state !== "ready") throw new Error("not ready");
    expect(after.chapters.filter((c) => c.status === "ready").map((c) => c.id)).toEqual(["heart", "thinking"]);

    const heart = await read(h, u, "heart");
    const love = await read(h, u, "love");
    expect(await read(h, u, "love")).toEqual(love);
    expect(calls).toHaveLength(3);
    for (const c of [heart, love]) {
      expect(c.copy).toBe("generated");
      expect(c.word_count).toBeGreaterThanOrEqual(300);
      expect(c.word_count).toBeLessThanOrEqual(500);
      expect(c.word_count).toBe(chapterWords({ highlight: c.highlight, sections: c.sections, question: c.question }));
      expect(containsAstrologyTerm(JSON.stringify(c))).toBe(false);
    }
  });

  it("sends the model the trait words only: no engine ids, birth details or place", async () => {
    const { h, calls } = await start();
    const u = uid();
    await readyUser(h, u);
    await read(h, u, "work");
    const sent = `${calls[0]!.user}`;
    expect(Object.keys(JSON.parse(sent)).sort()).toEqual(["about", "chapter", "traits"]);
    expect(sent).not.toMatch(/sun\.|moon\.|element\.|nt_[0-9a-f]|1990|Hobart|08:30/);
  });

  it("serves the authored chapter when the model fails, with at most one repeat call, and does not hammer it", async () => {
    const { h, calls } = await start(scripted(true));
    const u = uid();
    await readyUser(h, u);
    const c = await read(h, u, "play");
    expect(c.copy).toBe("catalogue");
    expect(c.word_count).toBeGreaterThanOrEqual(300);
    expect(calls.length).toBeLessThanOrEqual(2);
    const n = calls.length;
    await read(h, u, "play");
    expect(calls).toHaveLength(n);
  });

  it("stops writing at the daily cap and serves the authored chapter", async () => {
    const { h, calls } = await start();
    const u = uid();
    await readyUser(h, u);
    await read(h, u, "heart");
    const id = await userIdOf(h, u);
    await h.db.withSystem((q) => q.query("INSERT INTO usage_events (user_id, event_type, units) SELECT $1,'library.chapter',1 FROM generate_series(1,$2)", [id, CHAPTERS_PER_DAY]));
    expect((await read(h, u, "family")).copy).toBe("catalogue");
    expect(calls).toHaveLength(1);
    expect((await read(h, u, "heart")).copy).toBe("generated");
  });
});

describe("answers", () => {
  it("rewrites a chapter only when an answer about a trait it uses changes, and leaves a rejected trait out", async () => {
    const { h, calls } = await start();
    const u = uid();
    await readyUser(h, u);
    const before = await read(h, u, "heart");
    const nature = NatureResponse.parse((await call(h, u, "GET", "/v1/nature")).body);
    if (nature.state !== "ready") throw new Error("not ready");
    const used = JSON.parse(calls[0]!.user).traits as { title: string }[];
    const shown = nature.themes.find((t) => used.some((x) => x.title === t.title))!;
    expect(shown).toBeDefined();
    const n = calls.filter((c) => c.user.includes("Who you are at heart")).length;
    await call(h, u, "POST", `/v1/nature/${shown.id}/feedback`, { feedback: "not_me" });
    const listed = await list(h, u);
    if (listed.state !== "ready") throw new Error("not ready");
    expect(listed.chapters.find((c) => c.id === "heart")!.status).toBe("updating");
    const after = await read(h, u, "heart");
    expect(after.highlight).not.toBe(before.highlight);
    const rewrite = calls.filter((c) => c.user.includes("Who you are at heart"));
    expect(rewrite).toHaveLength(n + 1);
    expect(rewrite[n]!.user).not.toContain(shown.title);
    await h.app.chapters.idle();
    await read(h, u, "heart");
    expect(calls.filter((c) => c.user.includes("Who you are at heart"))).toHaveLength(n + 1);
  });

  it("stores Fits or Not me on a written chapter only", async () => {
    const { h } = await start();
    const u = uid();
    await readyUser(h, u);
    expect((await call(h, u, "POST", "/v1/chapters/love/feedback", { feedback: "fits" })).status).toBe(404);
    await read(h, u, "love");
    const r = await call(h, u, "POST", "/v1/chapters/love/feedback", { feedback: "not_me" });
    expect(r.body).toEqual({ id: "love", feedback: "not_me" });
    expect((await read(h, u, "love")).feedback).toBe("not_me");
  });
});

describe("privacy", () => {
  it("is in the export, is erased with the birth details and with the account, and is private to its owner", async () => {
    const { h } = await start();
    const u = uid();
    const other = uid();
    await readyUser(h, u);
    await readyUser(h, other);
    await read(h, u, "love");
    expect((await call(h, other, "POST", "/v1/chapters/love/feedback", { feedback: "fits" })).status).toBe(404);

    const made = await call(h, u, "POST", "/v1/account/export");
    const got = await call(h, u, "GET", `/v1/account/export/${made.body.id}`);
    const document = JSON.parse(decodeURIComponent(String(got.body.download_url).split(",")[1]!)) as { nature_chapters: { chapter: string }[] };
    expect(document.nature_chapters.map((c) => c.chapter)).toContain("love");

    await call(h, u, "DELETE", "/v1/me/timing-profile");
    expect(await rows(h, u)).toEqual([]);

    await read(h, other, "love");
    const id = await userIdOf(h, other);
    await h.app.chapters.idle();
    expect((await call(h, other, "POST", "/v1/account/deletion", { confirm: "DELETE_MY_ACCOUNT" })).status).toBe(201);
    expect(await h.db.withSystem((q) => q.query("SELECT 1 FROM library_chapters WHERE user_id=$1", [id]))).toEqual([]);
  });
});
