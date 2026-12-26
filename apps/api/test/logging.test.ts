import { describe, expect, it } from "vitest";
import { startHarness } from "./helpers.js";

describe("fastify configuration", () => {
  it("emits no deprecation warnings (logController replaces disableRequestLogging)", async () => {
    const seen: string[] = [];
    process.on("warning", (w) => seen.push(`${w.name}:${(w as { code?: string }).code ?? ""}`));
    const h = await startHarness();
    try {
      expect((await h.app.inject({ url: "/healthz" })).statusCode).toBe(200);
      await new Promise((r) => setImmediate(r));
      expect(seen.filter((s) => s.includes("FSTDEP"))).toEqual([]);
    } finally {
      await h.close();
    }
  });
});
