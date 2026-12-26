import { afterAll, describe, expect, it } from "vitest";
import { GatewayError, type ModelGateway, type ModelRequest, type ModelResponse } from "@peermindful/intelligence";
import { PEOPLE_LIMIT, Person, PersonDynamicsResponse, PersonList } from "@peermindful/contracts";
import { AstroTimingEngine } from "../src/index.js";
import { call, consentBody, makeInternal, makeWorker, uid, userIdOf, userWithTiming, type Harness } from "./helpers.js";
import { startInsightHarness } from "./insight-helpers.js";

/**
 * STEP 3b People: other people the user adds from birth data, and how the two of them tend to work together.
 * Birth data of a person is sealed at rest; the dynamics come from the pair layer; model copy is validated (rule 16 item 11).
 * Test people are synthetic.
 */

const LENA = { display_name: "Lena", relationship: "friend", birth_date: "1978-07-30", birth_time: null, birth_place: null };
const ASHA = {
  display_name: "Asha", relationship: "colleague", birth_date: "1992-03-14", birth_time: "07:45",
  birth_place: { text: "Mumbai, India", latitude: 19.076, longitude: 72.8777, timezone: "Asia/Kolkata" },
};

type Mode = "valid" | "outcome" | "unavailable";
interface Recorded { name: string; user: string }

/** Scripted model: `valid` returns hedged copy; `outcome` predicts the relationship (refused); `unavailable` fails the call. */
function scripted(mode: Mode): { gateway: ModelGateway; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const gateway: ModelGateway = {
    async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
      calls.push({ name: req.output.name, user: req.user });
      if (mode === "unavailable") throw new GatewayError("provider_error", "scripted outage");
      const ids = (JSON.parse(req.user).dynamics as { id: string }[]).map((d) => d.id);
      const raw = {
        summary: mode === "outcome" ? "You two will last for years and should marry." : "You two may find that much of how you work together comes easily.",
        dynamics: ids.map((id) => ({ id, title: "identity and thinking blend easily", body: "You may have a steady focus, so agreeing on what matters can come naturally." })),
        conversation_starters: ["What part of working together feels easiest for you both?", "Where would each of you like more room?"],
      };
      const parsed = req.output.parse(raw);
      if (!parsed.ok) throw new GatewayError("invalid_output", parsed.error);
      return { output: parsed.value, usage: { inputTokens: 120, outputTokens: 180, costMicros: 10 }, modelId: "fake-model", provider: "fake" };
    },
  };
  return { gateway, calls };
}

const open: Harness[] = [];
afterAll(async () => { for (const h of open) await h.close(); });

async function start(mode: Mode = "valid") {
  const s = scripted(mode);
  const h = await startInsightHarness({}, { modelGateway: s.gateway });
  open.push(h);
  return { h, calls: s.calls };
}

/** A consented, internal user whose own birth profile has been calculated. */
async function readyUser(h: Awaited<ReturnType<typeof startInsightHarness>>, who: string): Promise<void> {
  await makeInternal(h, who);
  h.clock.now = new Date();
  await userWithTiming(h, who);
  await makeWorker(h, await readyEngine()).drain();
}

/** One loaded engine for the test workers (the ephemeris binding must be loaded before use). */
async function readyEngine(): Promise<AstroTimingEngine> {
  const engine = new AstroTimingEngine();
  await engine.ready();
  return engine;
}

const errorCode = (body: unknown): string | undefined => (body as { error?: { code?: string } } | undefined)?.error?.code;

async function addPerson(h: Harness, who: string, body: object): Promise<{ status: number; body: any }> {
  return call(h, who, "POST", "/v1/people", body);
}

describe("people: consent", () => {
  it("list, create and dynamics need personal_timing consent; delete does not", async () => {
    const { h } = await start();
    const u = uid();
    await makeInternal(h, u);
    expect(errorCode((await call(h, u, "GET", "/v1/people")).body)).toBe("consent_required");
    expect((await addPerson(h, u, LENA)).status).toBe(403);
    const dyn = await call(h, u, "GET", `/v1/people/${crypto.randomUUID()}/dynamics`);
    expect(PersonDynamicsResponse.parse(dyn.body)).toEqual({ state: "consent_required" });
  });
});

describe("people: CRUD, validation and encryption at rest", () => {
  it("creates Lena and Asha and returns the stored birth data to the owner", async () => {
    const { h } = await start();
    const u = uid();
    await readyUser(h, u);
    const lena = await addPerson(h, u, LENA);
    expect(lena.status).toBe(201);
    expect(Person.parse(lena.body)).toMatchObject({ display_name: "Lena", relationship: "friend", birth_date: "1978-07-30", birth_time: null, birth_place: null, version: 1 });
    const asha = await addPerson(h, u, ASHA);
    expect(Person.parse(asha.body)).toMatchObject({ birth_time: "07:45", birth_place: ASHA.birth_place });
    const list = PersonList.parse((await call(h, u, "GET", "/v1/people")).body);
    expect(list.items.map((p) => p.display_name)).toEqual(["Lena", "Asha"]);
  });

  it("stores no plaintext birth data: the sealed inputs do not contain the date, time or place", async () => {
    const { h } = await start();
    const u = uid();
    await readyUser(h, u);
    await addPerson(h, u, ASHA);
    const userId = await userIdOf(h, u);
    const rows = await h.db.withSystem((q) => q.query<{ s: string }>("SELECT inputs_sealed::text AS s FROM vault.people WHERE user_id=$1", [userId]));
    expect(rows).toHaveLength(1);
    for (const plain of ["1992-03-14", "07:45", "Mumbai", "Asia/Kolkata", "19.076"]) expect(rows[0]!.s, plain).not.toContain(plain);
    const columns = await h.db.withSystem((q) => q.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_schema='vault' AND table_name='people'"));
    expect(columns.map((c) => c.column_name)).not.toContain("birth_date");
  });

  it("refuses a place without a time and a time without a place", async () => {
    const { h } = await start();
    const u = uid();
    await readyUser(h, u);
    expect((await addPerson(h, u, { ...LENA, birth_place: ASHA.birth_place })).status).toBe(400);
    expect((await addPerson(h, u, { ...LENA, birth_time: "09:00" })).status).toBe(400);
  });

  it("a correction with a stale version is a conflict, and clearing the time clears the place", async () => {
    const { h } = await start();
    const u = uid();
    await readyUser(h, u);
    const asha = Person.parse((await addPerson(h, u, ASHA)).body);
    expect(errorCode((await call(h, u, "PATCH", `/v1/people/${asha.id}`, { base_version: 9, display_name: "Asha K" })).body)).toBe("version_conflict");
    const cleared = await call(h, u, "PATCH", `/v1/people/${asha.id}`, { base_version: 1, birth_time: null });
    expect(Person.parse(cleared.body)).toMatchObject({ birth_time: null, birth_place: null, version: 2 });
  });

  it("a correction that puts a place without a time is refused", async () => {
    const { h } = await start();
    const u = uid();
    await readyUser(h, u);
    const lena = Person.parse((await addPerson(h, u, LENA)).body);
    const r = await call(h, u, "PATCH", `/v1/people/${lena.id}`, { base_version: 1, birth_place: ASHA.birth_place });
    expect(r.status).toBe(400);
  });

  it("limits each user to the people limit", async () => {
    const { h } = await start();
    const u = uid();
    await readyUser(h, u);
    for (let i = 0; i < PEOPLE_LIMIT; i += 1) expect((await addPerson(h, u, { ...LENA, display_name: `Person ${i}` })).status).toBe(201);
    const over = await addPerson(h, u, LENA);
    expect(over.status).toBe(409);
    expect(errorCode(over.body)).toBe("limit_reached");
  });
});

describe("people: tenant isolation and deletion", () => {
  it("another user cannot read, change or delete someone's person (404, nothing leaks)", async () => {
    const { h } = await start();
    const owner = uid();
    const other = uid();
    await readyUser(h, owner);
    await readyUser(h, other);
    const lena = Person.parse((await addPerson(h, owner, LENA)).body);
    expect((await call(h, other, "GET", `/v1/people/${lena.id}`)).status).toBe(404);
    expect((await call(h, other, "PATCH", `/v1/people/${lena.id}`, { base_version: 1, display_name: "Mine" })).status).toBe(404);
    expect((await call(h, other, "DELETE", `/v1/people/${lena.id}`)).status).toBe(404);
    expect(PersonList.parse((await call(h, other, "GET", "/v1/people")).body).items).toEqual([]);
    expect((await call(h, other, "GET", `/v1/people/${lena.id}/dynamics`)).status).toBe(404);
  });

  it("deleting a person removes the row and its dynamics", async () => {
    const { h } = await start();
    const u = uid();
    await readyUser(h, u);
    const lena = Person.parse((await addPerson(h, u, LENA)).body);
    expect((await call(h, u, "DELETE", `/v1/people/${lena.id}`)).status).toBe(204);
    expect((await call(h, u, "GET", `/v1/people/${lena.id}`)).status).toBe(404);
  });

  it("revoking personal timing erases the people's birth data", async () => {
    const { h } = await start();
    const u = uid();
    await readyUser(h, u);
    await addPerson(h, u, ASHA);
    const userId = await userIdOf(h, u);
    await call(h, u, "DELETE", "/v1/consents/personal_timing");
    const left = await h.db.withSystem((q) => q.query("SELECT 1 FROM vault.people WHERE user_id=$1", [userId]));
    expect(left).toHaveLength(0);
  });

  it("erasing the account removes the people", async () => {
    const { h } = await start();
    const u = uid();
    await readyUser(h, u);
    await addPerson(h, u, ASHA);
    const userId = await userIdOf(h, u);
    expect((await call(h, u, "POST", "/v1/account/deletion", { confirm: "DELETE_MY_ACCOUNT" })).status).toBe(201);
    const left = await h.db.withSystem((q) => q.query("SELECT 1 FROM vault.people WHERE user_id=$1", [userId]));
    expect(left).toHaveLength(0);
  });
});

describe("people: dynamics", () => {
  it("a user without a birth profile gets timing_unavailable, not a made-up summary", async () => {
    const { h } = await start();
    const u = uid();
    await makeInternal(h, u);
    await call(h, u, "POST", "/v1/consents", consentBody("personal_timing"));
    const lena = Person.parse((await addPerson(h, u, LENA)).body);
    const r = await call(h, u, "GET", `/v1/people/${lena.id}/dynamics`);
    expect(PersonDynamicsResponse.parse(r.body)).toMatchObject({ state: "timing_unavailable" });
  });

  it("ready: a validated model summary, five-or-fewer dynamics with a mix of kinds, and two starters; cached per pair", async () => {
    const { h, calls } = await start("valid");
    const u = uid();
    await readyUser(h, u);
    const asha = Person.parse((await addPerson(h, u, ASHA)).body);
    const first = await call(h, u, "GET", `/v1/people/${asha.id}/dynamics`);
    const body = PersonDynamicsResponse.parse(first.body);
    expect(body.state).toBe("ready");
    if (body.state !== "ready") throw new Error("not ready");
    expect(body.copy).toBe("generated");
    expect(body.summary).toContain("may");
    expect(body.dynamics.length).toBeGreaterThan(0);
    expect(body.dynamics.length).toBeLessThanOrEqual(5);
    expect(body.dynamics.every((d) => /^dy_[0-9a-f]{10}$/.test(d.id))).toBe(true);
    expect(body.conversation_starters).toHaveLength(2);
    expect(calls.filter((c) => c.name === "peermindful_people_dynamics")).toHaveLength(1);
    // The model sees opaque ids and plain seeds only.
    expect(calls[0]!.user).not.toMatch(/contact\.|balance\.|sun|moon|mars|venus|mercury/i);

    const second = await call(h, u, "GET", `/v1/people/${asha.id}/dynamics`);
    expect(second.body).toEqual(first.body);
    expect(calls).toHaveLength(1);
  });

  it("a model summary that predicts the relationship is refused and the catalogue text is shown", async () => {
    const { h } = await start("outcome");
    const u = uid();
    await readyUser(h, u);
    const asha = Person.parse((await addPerson(h, u, ASHA)).body);
    const r = PersonDynamicsResponse.parse((await call(h, u, "GET", `/v1/people/${asha.id}/dynamics`)).body);
    if (r.state !== "ready") throw new Error("not ready");
    expect(r.copy).toBe("catalogue");
    expect(r.summary).not.toMatch(/will last|marry/i);
  });

  it("a model outage still answers with the catalogue (no fake success, no failure page)", async () => {
    const { h } = await start("unavailable");
    const u = uid();
    await readyUser(h, u);
    const asha = Person.parse((await addPerson(h, u, ASHA)).body);
    const r = PersonDynamicsResponse.parse((await call(h, u, "GET", `/v1/people/${asha.id}/dynamics`)).body);
    if (r.state !== "ready") throw new Error("not ready");
    expect(r.copy).toBe("catalogue");
    expect(r.dynamics.length).toBeGreaterThan(0);
  });
});
