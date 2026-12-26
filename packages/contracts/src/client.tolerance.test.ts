import { describe, expect, it } from "vitest";
import { createClient, errorFromBody, streamAgent } from "./client.js";

/** An app already installed must still react properly to a newer server. */
const options = (res: () => Response) => ({ baseUrl: "http://api.test", platform: "android" as const, appVersion: "0.1.0", getToken: () => "t", fetch: async () => res() });
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("a newer server", () => {
  it("sends an unknown error code: the status decides what it means, and the details are kept", () => {
    const body = { error: { code: "brand_new_code", message: "Newer", request_id: "r1", details: { min_version: "9.0.0" } } };
    expect(errorFromBody(426, body, null)).toMatchObject({ status: 426, code: "client_upgrade_required", details: { min_version: "9.0.0" }, requestId: "r1" });
    expect(errorFromBody(429, body, null).code).toBe("rate_limited");
    expect(errorFromBody(418, body, null).code).toBe("invalid_response");
    expect(errorFromBody(426, "gone", "r2").code).toBe("client_upgrade_required");
  });

  it("answers 426 with a body that is not JSON: still an update request", async () => {
    const client = createClient(options(() => new Response("<html>", { status: 426 })));
    await expect(client.call("getClientConfig")).rejects.toMatchObject({ code: "client_upgrade_required" });
  });

  it("sends a new stream event: it is skipped and the reply carries on", async () => {
    const sse = 'event: brand_new\ndata: {"x":1}\n\nevent: delta\ndata: {"text":"Hello"}\n\n';
    const events = [];
    for await (const e of streamAgent(options(() => new Response(sse, { headers: { "content-type": "text/event-stream" } })), { conversation_id: "00000000-0000-4000-8000-000000000001", message_id: "00000000-0000-4000-8000-000000000002" }, "key")) events.push(e);
    expect(events).toEqual([{ event: "delta", data: { text: "Hello" } }]);
  });
});
