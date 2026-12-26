import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createClient, streamAgent } from "./client.js";
import { parseTolerantly } from "./tolerance.js";

const schema = z.object({
  provenance: z.enum(["tentative", "confirmed"]),
  card: z.discriminatedUnion("kind", [z.object({ kind: z.literal("full"), area: z.enum(["work"]) }), z.object({ kind: z.literal("starter") })]).nullable(),
  items: z.array(z.object({ id: z.string(), type: z.enum(["a", "b"]), note: z.enum(["n"]).nullable() })),
  priorities: z.array(z.enum(["career", "home_life"])),
});
const good = { provenance: "confirmed", card: null, items: [{ id: "1", type: "a", note: null }], priorities: ["career"] };

describe("a value this app has never heard of (KI-131)", () => {
  it("uses a neutral value, null, or leaves the item out", () => {
    const newer = {
      provenance: "brand_new",
      card: { kind: "brand_new" },
      items: [{ id: "1", type: "new", note: null }, { id: "2", type: "b", note: "new" }],
      priorities: ["career", "new"],
    };
    expect(parseTolerantly(schema, newer).data).toEqual({ provenance: "tentative", card: null, items: [{ id: "2", type: "b", note: null }], priorities: ["career"] });
    expect(newer.items).toHaveLength(2); // the reply itself is not changed
  });

  it("still refuses anything else that breaks the contract", () => {
    expect(parseTolerantly(schema, { ...good, provenance: 4 }).success).toBe(false);
    expect(parseTolerantly(schema, { ...good, items: undefined }).success).toBe(false);
    expect(parseTolerantly(schema, { ...good, provenance: "new", priorities: "career" }).success).toBe(false);
    expect(parseTolerantly(z.object({ tier: z.enum(["free"]) }), { tier: "new" }).success).toBe(false);
  });

  it("is used by the client only when the app asks, and never for sync results", async () => {
    const client = (body: unknown, tolerate: boolean) =>
      createClient({ baseUrl: "http://api.test", platform: "android", appVersion: "0.1.0", getToken: () => "t", generateKey: () => "key-00000001", tolerateUnknownValues: tolerate,
        fetch: async () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }) });
    const page = { items: [{ id: "calm-pause", kind: "brand_new", title: "A", description: "B", duration_seconds: 60, personalised: false, available: true, unavailable_reason: null }] };
    await expect(client(page, false).call("listListen")).rejects.toMatchObject({ code: "invalid_response" });
    await expect(client(page, true).call("listListen")).resolves.toEqual({ items: [] });
    const results = { results: [{ mutation_id: "00000000-0000-4000-8000-000000000001", status: "brand_new" }] };
    await expect(client(results, true).call("postSyncMutations", { body: { mutations: [] } } as never)).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("reads a stream event carrying a new kind as an ordinary reply", async () => {
    const sse = 'event: done\ndata: {"assistant_message_id":"00000000-0000-4000-8000-000000000001","kind":"brand_new"}\n\n';
    const events = [];
    const opts = { baseUrl: "http://api.test", platform: "android" as const, appVersion: "0.1.0", getToken: () => "t", tolerateUnknownValues: true,
      fetch: async () => new Response(sse, { headers: { "content-type": "text/event-stream" } }) };
    for await (const e of streamAgent(opts, { conversation_id: "00000000-0000-4000-8000-000000000001", message_id: "00000000-0000-4000-8000-000000000002" }, { idempotencyKey: "key-00000001" })) events.push(e);
    expect(events).toEqual([{ event: "done", data: { assistant_message_id: "00000000-0000-4000-8000-000000000001", kind: "reply" } }]);
  });
});
