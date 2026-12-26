import { afterAll, describe, expect, it } from "vitest";
import { GatewayError, validateReply, splitSentences, type ModelGateway, type ModelRequest, type ModelResponse } from "@peermindful/intelligence";
import { EARLY_PAGE, EARLY_STATION, EARLY_TITLE, ListenScript, PatternDetail, PatternListResponse } from "@peermindful/contracts";
import { AppError } from "../src/errors.js";
import { CURATED } from "../src/domain/listen.js";
import { call, consentBody, uid, userIdOf, type Harness } from "./helpers.js";
import { addGoal, setPriorities, startInsightHarness } from "./insight-helpers.js";

interface Rec { key: string; date: string; text: string }
const records = (req: ModelRequest<unknown>): Rec[] => {
  const m = /<untrusted_user_data>([\s\S]*?)<\/untrusted_user_data>/.exec(req.user);
  return (JSON.parse(m?.[1] ?? "{}") as { records?: Rec[] }).records ?? [];
};

const TITLE = "Waiting until the work feels finished";
const NOTES = [
  "Finished the first draft of the proposal in a day.",
  "Held the slides back to tidy them up before sharing.",
  "Rewrote the intro twice and it is still not sent.",
  "Told Sam I would share it once it is right.",
  "Went for a walk after lunch and felt calmer.",
  "Waiting until the deck feels finished before I show anyone.",
];

/** A model that finds one pattern from the two records that mention tidying and waiting, or whatever `answer` returns. */
function model(answer?: (recs: Rec[]) => unknown): { gateway: ModelGateway; calls: ModelRequest<unknown>[] } {
  const calls: ModelRequest<unknown>[] = [];
  const gateway: ModelGateway = {
    async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
      calls.push(req as ModelRequest<unknown>);
      const recs = records(req as ModelRequest<unknown>);
      const a = recs.find((r) => r.text.includes("tidy them up"));
      const b = recs.find((r) => r.text.includes("Waiting until the deck"));
      const raw = answer ? answer(recs) : {
        patterns: [{
          title: TITLE,
          summary: "You often begin quickly and finish a good first version, then hold it back to tidy it before anyone sees it, which may be what keeps it from being shared.",
          reading: "Polishing may be working as protection, because an unfinished piece cannot be judged, so the wait could be about feeling ready.",
          question: "What would make a rough version safe enough to show Sam?",
          evidence: [{ key: a?.key, quote: "tidy them up" }, { key: b?.key, quote: "Waiting until the deck" }],
        }],
      };
      const parsed = req.output.parse(raw);
      if (!parsed.ok) throw new GatewayError("invalid_output", parsed.error);
      return { output: parsed.value, usage: { inputTokens: 500, outputTokens: 300, costMicros: 1200 }, modelId: "fake-model", provider: "fake" };
    },
  };
  return { gateway, calls };
}

const open: Harness[] = [];
afterAll(async () => { for (const h of open) await h.close(); });
async function start(extras: Parameters<typeof startInsightHarness>[1] = {}) {
  const h = await startInsightHarness({}, extras);
  open.push(h);
  return h;
}

/** Writes check-ins, one per note, spread over distinct days ending yesterday, through the real route. */
async function seed(h: Awaited<ReturnType<typeof startInsightHarness>>, who: string, notes = NOTES): Promise<string[]> {
  const ids: string[] = [];
  for (const [i, note] of notes.entries()) {
    const r = await call(h, who, "POST", "/v1/check-ins", { note, mood_label: "okay" });
    expect(r.status).toBe(201);
    ids.push(r.body.id);
    const at = new Date(h.clock.now.getTime() - (notes.length - i) * 86_400_000);
    await h.db.withSystem((q) => q.query("UPDATE check_ins SET created_at=$2 WHERE id=$1", [r.body.id, at]));
  }
  return ids;
}
const grant = (h: Harness, who: string) => call(h, who, "POST", "/v1/consents", consentBody("pattern_inference"));
const list = async (h: Harness, who: string, q = "") => {
  const r = await call(h, who, "GET", `/v1/patterns${q}`);
  expect(r.status).toBe(200);
  return PatternListResponse.parse(r.body);
};
/** First GET starts the background check; wait for it, then read the result. */
async function analyse(h: Harness, who: string) {
  const first = await list(h, who);
  await h.app.patterns.idle();
  return { first, after: await list(h, who) };
}

describe("patterns: consent gate and minimum data", () => {
  it("without the consent nothing is read or sent to a model", async () => {
    const m = model();
    const h = await start({ modelGateway: m.gateway });
    const u = uid();
    await seed(h, u);
    const r = await list(h, u);
    expect(r).toMatchObject({ state: "consent_required", items: [] });
    await h.app.patterns.idle();
    expect(m.calls).toHaveLength(0);
    expect((await call(h, u, "GET", "/v1/consents")).body.items.find((c: { type: string }) => c.type === "pattern_inference").granted).toBe(false);
  });

  it("below the minimum it says what is needed and does not call the model", async () => {
    const m = model();
    const h = await start({ modelGateway: m.gateway });
    const u = uid();
    await grant(h, u);
    await seed(h, u, NOTES.slice(0, 2));
    const r = await list(h, u);
    expect(r.state).toBe("not_enough_data");
    expect(r.progress).toEqual({ have_entries: 2, need_entries: 6, have_days: 2, need_days: 3 });
    expect(m.calls).toHaveLength(0);
  });

  it("without a model it is unavailable, not an error and not a fake pattern", async () => {
    const h = await start();
    const u = uid();
    await grant(h, u);
    await seed(h, u);
    expect((await list(h, u)).state).toBe("unavailable");
  });

  it("when today's budget is used, no call is made", async () => {
    const m = model();
    const h = await start({ modelGateway: m.gateway, usageGovernor: { assertAllowed: async () => { throw new AppError("rate_limited", "used"); }, record: async () => {} } });
    const u = uid();
    await grant(h, u);
    await seed(h, u);
    expect((await list(h, u)).state).toBe("unavailable");
    expect(m.calls).toHaveLength(0);
  });
});

describe("patterns: inference, grounding and cache", () => {
  it("finds a grounded pattern in the background, once per day, with evidence and usage recorded", async () => {
    const m = model();
    const h = await start({ modelGateway: m.gateway });
    const u = uid();
    await grant(h, u);
    await seed(h, u);
    const { first, after } = await analyse(h, u);
    expect(first.state).toBe("analysing");
    expect(first.retry_after_seconds).toBe(5);
    expect(after.state).toBe("ready");
    expect(after.items).toHaveLength(1);
    const p = after.items[0]!;
    expect(p).toMatchObject({ title: TITLE, status: "user_unconfirmed", evidence_count: 2, user_correction: null });
    expect(p.confidence).toBeGreaterThan(0.3);
    // The prompt carried the user's records inside the untrusted block and no timing or engine vocabulary.
    expect(m.calls[0]?.system).not.toMatch(/astrolog|zodiac|planet/i);
    expect(m.calls[0]?.attribution.feature).toBe("pattern_inference");

    const detail = PatternDetail.parse((await call(h, u, "GET", `/v1/patterns/${p.id}`)).body);
    expect(detail.evidence.map((e) => e.text)).toEqual([expect.stringContaining("tidy them up"), expect.stringContaining("Waiting until the deck")]);
    expect(detail.evidence.every((e) => e.kind === "check_in")).toBe(true);

    // Same day, same data: served from storage, no second model call.
    await list(h, u);
    await h.app.patterns.idle();
    expect(m.calls).toHaveLength(1);
    const used = await h.db.withSystem(async (q) => q.query<{ event_type: string }>("SELECT event_type FROM usage_events WHERE event_type='agent.pattern_inference'"));
    expect(used.length).toBeGreaterThanOrEqual(1);
  });

  it("does not run again on a new day when nothing changed, and runs when the records changed", async () => {
    const m = model();
    const h = await start({ modelGateway: m.gateway });
    const u = uid();
    await grant(h, u);
    await seed(h, u);
    await analyse(h, u);
    h.clock.now = new Date(h.clock.now.getTime() + 86_400_000);
    await list(h, u);
    await h.app.patterns.idle();
    expect(m.calls).toHaveLength(1);
    h.clock.now = new Date(h.clock.now.getTime() + 86_400_000);
    await call(h, u, "POST", "/v1/check-ins", { note: "Kept the report back another day to polish it." });
    await list(h, u);
    await h.app.patterns.idle();
    expect(m.calls).toHaveLength(2); // the model repeated the existing pattern: dropped on storage, no repair call
    expect((await list(h, u)).items).toHaveLength(1);
  });

  it("reads the user's own messages (decrypted) and shows them as evidence", async () => {
    const m = model((recs) => {
      const [a, b] = [recs.find((r) => r.text.includes("tidy them up")), recs.find((r) => r.text.includes("Waiting until the deck"))];
      return { patterns: [{ title: "Holding work back to polish it", summary: "You describe holding work back to tidy it and waiting until it feels finished, which may be a way of keeping it safe.", reading: "It could be that polishing feels safer than being seen, though only you can say whether that fits.", question: "What is one small thing you could share early?", evidence: [{ key: a?.key, quote: "tidy them up" }, { key: b?.key, quote: "Waiting until the deck" }] }] };
    });
    const h = await start({ modelGateway: m.gateway });
    const u = uid();
    await grant(h, u);
    const convo = (await call(h, u, "POST", "/v1/conversations", {})).body.id as string;
    const msg = await call(h, u, "POST", `/v1/conversations/${convo}/messages`, { content: "Held the slides back to tidy them up before sharing." });
    expect(msg.status).toBe(202);
    await h.db.withSystem((q) => q.query("UPDATE messages SET created_at=$1 WHERE user_id IS NOT NULL", [new Date(h.clock.now.getTime() - 9 * 86_400_000)]));
    await seed(h, u, NOTES.filter((n) => !n.includes("tidy them up")));
    const { after } = await analyse(h, u);
    expect(after.items).toHaveLength(1);
    const detail = PatternDetail.parse((await call(h, u, "GET", `/v1/patterns/${after.items[0]!.id}`)).body);
    expect(detail.evidence.map((e) => e.kind).sort()).toEqual(["check_in", "message"]);
    expect(detail.evidence.find((e) => e.kind === "message")?.text).toContain("tidy them up");
    // Stored rows never hold the message text in clear.
    const stored = await h.db.withSystem((q) => q.query("SELECT * FROM pattern_hypotheses"));
    expect(JSON.stringify(stored)).not.toContain("Held the slides back");
  });

  it("drops ungrounded output: a made-up quote, one record, a single day. Nothing is stored and a failure waits 30 minutes", async () => {
    const m = model((recs) => ({ patterns: [{ title: TITLE, summary: "You hold work back to tidy it before anyone sees it, which may be keeping it from being shared with others.", reading: "Polishing may be working as protection, because an unfinished piece cannot be judged by anyone at all.", question: "What would make a rough version safe to show?", evidence: [{ key: recs[0]?.key, quote: "words never written" }, { key: recs[1]?.key, quote: "also never written" }] }] }));
    const h = await start({ modelGateway: m.gateway });
    const u = uid();
    await grant(h, u);
    await seed(h, u);
    const { after } = await analyse(h, u);
    expect(after).toMatchObject({ state: "unavailable", items: [] });
    expect(m.calls).toHaveLength(2); // one call plus one repair
    await list(h, u);
    await h.app.patterns.idle();
    expect(m.calls).toHaveLength(2); // within 30 minutes: no retry
    h.clock.now = new Date(h.clock.now.getTime() + 31 * 60_000);
    // the failed run keeps its real finish time; use the DB clock by ageing the row
    await h.db.withSystem((q) => q.query("UPDATE pattern_runs SET finished_at = $1", [new Date(h.clock.now.getTime() - 31 * 60_000)]));
    await list(h, u);
    await h.app.patterns.idle();
    expect(m.calls.length).toBeGreaterThan(2);
    expect((await h.db.withSystem((q) => q.query("SELECT 1 FROM pattern_hypotheses"))).length).toBe(0);
  });

  it("refuses astrology vocabulary and clinical labels in a pattern", async () => {
    const m = model((recs) => ({ patterns: [{ title: "Mercury makes you hold work back", summary: "You seem anxious and hold work back to tidy it before anyone sees it, which may be a habit.", reading: "Polishing may be working as protection, because an unfinished piece cannot be judged by anyone at all.", question: "What would make a rough version safe to show?", evidence: [{ key: recs[0]?.key, quote: recs[0]?.text.split(" ").slice(0, 3).join(" ") }, { key: recs[1]?.key, quote: recs[1]?.text.split(" ").slice(0, 3).join(" ") }] }] }));
    const h = await start({ modelGateway: m.gateway });
    const u = uid();
    await grant(h, u);
    await seed(h, u);
    const { after } = await analyse(h, u);
    expect(after.items).toEqual([]);
  });
});

describe("patterns: user control and deletion", () => {
  async function withPattern() {
    const m = model();
    const h = await start({ modelGateway: m.gateway });
    const u = uid();
    await grant(h, u);
    const ids = await seed(h, u);
    const { after } = await analyse(h, u);
    return { h, u, m, ids, p: after.items[0]! };
  }

  it("confirm, correct (needs text), reject and delete; a dismissed or removed pattern is not proposed again", async () => {
    const { h, u, m, p } = await withPattern();
    const ok = await call(h, u, "POST", `/v1/patterns/${p.id}/feedback`, { feedback: "confirm" });
    expect(ok.body).toMatchObject({ status: "confirmed", version: 2 });
    expect((await call(h, u, "POST", `/v1/patterns/${p.id}/feedback`, { feedback: "correct" })).status).toBe(400);
    const fixed = await call(h, u, "POST", `/v1/patterns/${p.id}/feedback`, { feedback: "correct", correction_text: "It is more about the deck than me." });
    expect(fixed.body.user_correction).toBe("It is more about the deck than me.");
    expect((await list(h, u, "?status=confirmed")).items).toHaveLength(1);
    expect((await list(h, u, "?status=rejected")).items).toHaveLength(0);
    const no = await call(h, u, "POST", `/v1/patterns/${p.id}/feedback`, { feedback: "reject" });
    expect(no.body.status).toBe("rejected");
    expect((await list(h, u, "?status=rejected")).items).toHaveLength(1);

    // A new day with new records: the model offers the same title again; it is refused.
    h.clock.now = new Date(h.clock.now.getTime() + 86_400_000);
    await call(h, u, "POST", "/v1/check-ins", { note: "Held it back again to tidy them up and wait until the deck feels finished." });
    await list(h, u);
    await h.app.patterns.idle();
    expect(m.calls.length).toBeGreaterThan(1);
    expect((await list(h, u)).items.filter((i) => i.status === "user_unconfirmed")).toHaveLength(0);

    expect((await call(h, u, "DELETE", `/v1/patterns/${p.id}`)).status).toBe(204);
    expect((await call(h, u, "GET", `/v1/patterns/${p.id}`)).status).toBe(404);
    expect((await call(h, u, "DELETE", `/v1/patterns/${p.id}`)).status).toBe(404);
    const fb = await h.db.withSystem((q) => q.query("SELECT 1 FROM pattern_feedback"));
    expect(fb).toHaveLength(0); // feedback is deleted with the pattern
  });

  it("another account cannot see, change or delete it", async () => {
    const { h, p } = await withPattern();
    const other = uid();
    expect((await call(h, other, "GET", `/v1/patterns/${p.id}`)).status).toBe(404);
    expect((await call(h, other, "POST", `/v1/patterns/${p.id}/feedback`, { feedback: "confirm" })).status).toBe(404);
    expect((await call(h, other, "DELETE", `/v1/patterns/${p.id}`)).status).toBe(404);
    expect((await list(h, other)).state).toBe("consent_required");
  });

  it("deleting evidence withdraws the pattern: below two records it is gone", async () => {
    const { h, u, ids, p } = await withPattern();
    const used = (await call(h, u, "GET", `/v1/patterns/${p.id}`)).body.evidence.map((e: { id: string }) => e.id) as string[];
    expect(used).toHaveLength(2);
    expect(ids).toEqual(expect.arrayContaining(used));
    await call(h, u, "DELETE", `/v1/check-ins/${used[0]}`);
    expect((await call(h, u, "GET", `/v1/patterns/${p.id}`)).status).toBe(404);
    expect((await list(h, u)).items).toHaveLength(0);
  });

  it("revoking the consent erases every pattern, the run ledger and the suppression list", async () => {
    const { h, u, p } = await withPattern();
    await call(h, u, "POST", `/v1/patterns/${p.id}/feedback`, { feedback: "reject" });
    expect((await call(h, u, "DELETE", "/v1/consents/pattern_inference")).body.granted).toBe(false);
    for (const t of ["pattern_hypotheses", "pattern_runs", "pattern_suppressions", "pattern_feedback"]) {
      expect((await h.db.withSystem((q) => q.query(`SELECT 1 FROM ${t}`))).length, t).toBe(0);
    }
    expect((await list(h, u)).state).toBe("consent_required");
  });

  it("a background run that finishes after the consent was revoked stores nothing", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const inner = model();
    const gateway: ModelGateway = { generate: async (req) => { await gate; return inner.gateway.generate(req); } };
    const h = await start({ modelGateway: gateway });
    const u = uid();
    await grant(h, u);
    await seed(h, u);
    expect((await list(h, u)).state).toBe("analysing");
    await call(h, u, "DELETE", "/v1/consents/pattern_inference");
    release();
    await h.app.patterns.idle();
    expect((await h.db.withSystem((q) => q.query("SELECT 1 FROM pattern_hypotheses"))).length).toBe(0);
  });

  it("sensitive and crisis records never reach the model", async () => {
    const m = model();
    const h = await start({ modelGateway: m.gateway });
    const u = uid();
    await grant(h, u);
    await seed(h, u, [...NOTES, "My medication was changed this week.", "I want to end my life."]);
    await analyse(h, u);
    const sent = JSON.stringify(m.calls.map((c) => c.user));
    expect(sent).not.toContain("medication");
    expect(sent).not.toContain("end my life");
  });
});

describe("listen", () => {
  it("lists curated sessions and today's insight as unavailable until there is one", async () => {
    const h = await start();
    const u = uid();
    const r = await call(h, u, "GET", "/v1/listen");
    expect(r.status).toBe(200);
    expect(r.body.items.map((i: { id: string }) => i.id)).toEqual(["insight-today", "calm-pause", "walk-with-me", "night-reflection"]);
    expect(r.body.items[0]).toMatchObject({ available: false, unavailable_reason: expect.any(String) });
    expect(r.body.items.slice(1).every((i: { available: boolean; duration_seconds: number }) => i.available && i.duration_seconds >= 120)).toBe(true);
    expect((await call(h, u, "GET", "/v1/listen/insight-today/script")).status).toBe(404);
    expect((await call(h, u, "GET", "/v1/listen/unknown-thing/script")).status).toBe(404);
  });

  it("serves curated scripts that pass the output validator", async () => {
    const h = await start();
    const u = uid();
    for (const c of CURATED) {
      const r = await call(h, u, "GET", `/v1/listen/${c.id}/script`);
      const script = ListenScript.parse(r.body);
      expect(script.segments.length).toBeGreaterThan(8);
      expect(validateReply(script.segments.map((s) => ({ text: s.text, evidence: [] }))).violations.filter((v) => v.code === "astrology_term" || v.code === "deterministic_prediction" || v.code === "clinical_label")).toEqual([]);
    }
  });

  it("narrates today's stored insight, built from it and never from new model output", async () => {
    const m = model();
    const h = await start({ modelGateway: m.gateway });
    const u = uid();
    await setPriorities(h, u, ["career"]);
    await addGoal(h, u, "Update my CV and send two applications");
    const today = await call(h, u, "GET", "/v1/insights/today");
    expect(today.body.state).toBe("ready");
    const callsBefore = m.calls.length;
    const r = await call(h, u, "GET", "/v1/listen/insight-today/script");
    const script = ListenScript.parse(r.body);
    expect(script.kind).toBe("insight");
    // The opening claims nothing about what the user shared: a note can rest on birth details alone (A60).
    expect(script.segments[0]?.text).toBe("Here is today's note.");
    // A full card (the model's or the catalogue's) is narrated page by page; a bare insight by its content.
    const spoken = today.body.insight.today_card?.story?.[0] ?? today.body.insight.content;
    expect(script.segments.map((s) => s.text).join(" ")).toContain(spoken.split(".")[0]);
    // One sentence at a time, so the player's text never pushes its controls off a phone screen (A67).
    expect(script.segments.every((s) => splitSentences(s.text).length === 1)).toBe(true);
    expect(script.based_on.length).toBeGreaterThan(0);
    expect(m.calls.length).toBe(callsBefore);
    expect((await call(h, u, "GET", "/v1/listen")).body.items[0].available).toBe(true);
  });

  describe("the second story page on a member's first days (DEC-075)", () => {
    const welcome = `${EARLY_STATION}. ${EARLY_TITLE}. ${EARLY_PAGE}`;

    async function member(timezone?: string) {
      const h = await start({ modelGateway: model().gateway });
      const u = uid();
      await setPriorities(h, u, ["career"]);
      await addGoal(h, u, "Update my CV and send two applications");
      const userId = await userIdOf(h, u);
      if (timezone) await h.db.withSystem((q) => q.query("UPDATE user_profiles SET timezone=$2 WHERE user_id=$1", [userId, timezone]));
      const today = await call(h, u, "GET", "/v1/insights/today");
      const story: string[] = today.body.insight.today_card.story;
      expect(story).toHaveLength(4);
      return { h, u, userId, story };
    }
    const checkInAt = async (h: Harness, who: string, at: string) => {
      const r = await call(h, who, "POST", "/v1/check-ins", { note: "A note.", mood_label: "okay" });
      expect(r.status).toBe(201);
      await h.db.withSystem((q) => q.query("UPDATE check_ins SET created_at=$2::timestamptz WHERE id=$1", [r.body.id, at]));
    };
    const heard = async (h: Harness, who: string) =>
      ListenScript.parse((await call(h, who, "GET", "/v1/listen/insight-today/script")).body).segments.map((s) => s.text).join(" ");
    const flat = (text: string) => splitSentences(text).join(" ");

    it("speaks the welcome page with two logged days and the written page from the third", async () => {
      const { h, u, story } = await member();
      expect(await heard(h, u)).toContain(flat(welcome));
      await checkInAt(h, u, "2026-01-01T09:00:00Z");
      await checkInAt(h, u, "2026-01-02T09:00:00Z");
      await checkInAt(h, u, "2026-01-02T18:00:00Z");
      const two = await heard(h, u);
      expect(two).toContain(flat(welcome));
      expect(two).not.toContain(flat(story[1]!));
      expect(two).toContain(flat(story[2]!));

      await checkInAt(h, u, "2026-01-03T09:00:00Z");
      const three = await heard(h, u);
      expect(three).not.toContain(EARLY_TITLE);
      expect(three).toContain(flat(story[1]!));
    });

    it("counts days in the member's time zone, and only their own live check-ins", async () => {
      // 23:30 and 00:30 UTC are one day in New York and two in UTC.
      const { h, u, userId } = await member("America/New_York");
      const other = uid();
      for (const day of ["05", "06", "07"]) await checkInAt(h, other, `2026-01-${day}T12:00:00Z`);
      await checkInAt(h, u, "2026-01-01T12:00:00Z");
      await checkInAt(h, u, "2026-01-02T23:30:00Z");
      await checkInAt(h, u, "2026-01-03T00:30:00Z");
      expect(await heard(h, u)).toContain(EARLY_TITLE);
      await checkInAt(h, u, "2026-01-04T12:00:00Z");
      expect(await heard(h, u)).not.toContain(EARLY_TITLE);
      await h.db.withSystem((q) => q.query("UPDATE check_ins SET retention_until = now() - interval '1 minute' WHERE user_id=$1 AND created_at > '2026-01-04T00:00:00Z'", [userId]));
      expect(await heard(h, u)).toContain(EARLY_TITLE);
    });
  });
});
