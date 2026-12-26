import { describe, expect, it, vi } from "vitest";
import { SpeechService } from "../src/speech/synthesizer.js";
import { call, uid } from "./helpers.js";
import { startInsightHarness as harness } from "./insight-helpers.js";

const fake = () => ({ voice: "Joanna", synthesize: vi.fn(async (t: string) => new TextEncoder().encode(`mp3:${t}`)) });
const at = (iso: string) => () => new Date(iso);

describe("read-aloud speech", () => {
  it("synthesises a repeated line once and does not charge the repeat", async () => {
    const synth = fake();
    const s = new SpeechService(synth, { dailyChars: 5, now: at("2026-12-26T00:00:00Z") });
    expect(await s.audio("u1", "hello")).not.toBeNull();
    expect(await s.audio("u1", "hello")).not.toBeNull();
    expect(synth.synthesize).toHaveBeenCalledTimes(1);
  });

  it("stops one account at its daily allowance, not the others, and resets the next day", async () => {
    let now = "2026-12-26T00:00:00Z";
    const s = new SpeechService(fake(), { dailyChars: 8, now: () => new Date(now) });
    expect(await s.audio("u1", "12345")).not.toBeNull();
    expect(await s.audio("u1", "67890")).toBeNull();
    expect(await s.audio("u2", "abcde")).not.toBeNull();
    now = "2026-12-27T00:00:00Z";
    expect(await s.audio("u1", "67890")).not.toBeNull();
  });
});

describe("GET /v1/listen/{id}/audio", () => {
  const path = "/v1/listen/calm-pause/audio?segment=0";

  it("answers 503 when no voice service is set up", async () => {
    const h = await harness();
    const r = await call(h, uid(), "GET", path);
    expect(r.status).toBe(503);
    expect(r.body.error.code).toBe("unavailable");
  });

  it("speaks only the server's own segment, and refuses a segment that does not exist", async () => {
    const synth = fake();
    const h = await harness({}, { synthesizer: synth });
    const u = uid();
    const r = await call(h, u, "GET", path);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ segment: 0, format: "mp3", voice: "Joanna" });
    const script = await call(h, u, "GET", "/v1/listen/calm-pause/script");
    expect(synth.synthesize).toHaveBeenCalledWith(script.body.segments[0].text);
    expect((await call(h, u, "GET", "/v1/listen/calm-pause/audio?segment=199")).status).toBe(404);
  });

  it("requires sign-in", async () => {
    const h = await harness({}, { synthesizer: fake() });
    expect((await call(h, "anon", "GET", path, undefined, { token: "" })).status).toBe(401);
  });
});
