import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ContactMessageCreate } from "./resources.js";
import { LEGAL_DOC_FILES, LEGAL_DOC_IDS, LEGAL_DOCS, LEGAL_DRAFT_NOTICE, LEGAL_TIMING_STATEMENT, legalMarkdown } from "./legal.js";

describe("legal documents", () => {
  // docs/ stays on the founder's machine and is not in the repository, so a clean checkout (CI) has nothing to compare.
  it.skipIf(!existsSync(new URL("../../../docs/legal", import.meta.url)))("docs/legal matches the source (regenerate with scripts/legal-docs.mjs)", () => {
    for (const id of LEGAL_DOC_IDS) {
      const file = readFileSync(new URL(`../../../docs/legal/${LEGAL_DOC_FILES[id]}`, import.meta.url), "utf8").replaceAll("\r\n", "\n");
      expect(file, id).toBe(legalMarkdown(LEGAL_DOCS[id]));
      expect(file).toContain(LEGAL_DRAFT_NOTICE);
      expect(file).toMatch(/Version .+ Last updated \d/);
    }
  });
  it("uses no contractions and gives every section a unique anchor", () => {
    for (const id of LEGAL_DOC_IDS) {
      expect(legalMarkdown(LEGAL_DOCS[id])).not.toMatch(/n['’]t\b|['’](?:re|ve|ll|m|d)\b|\b(?:it|that|there|what|let)['’]s\b/i);
      const ids = LEGAL_DOCS[id].sections.map((s) => s.id);
      expect(new Set(ids).size).toBe(ids.length);
    }
  });
  // Founder decision, 2026-12-25: "Patterns" is now "Echoes" and "Time machine" is now "Time travel".
  it("does not use the retired feature names", () => {
    for (const id of LEGAL_DOC_IDS) expect(legalMarkdown(LEGAL_DOCS[id]), id).not.toMatch(/\bpatterns?\b|\btime\s+machine\b/i);
  });
  // The app is a separate program and is not in the public server repository; the check runs where it is present.
  it.skipIf(!existsSync(new URL("../../../apps/android/src/onboarding/disclosure.ts", import.meta.url)))("keeps the disclosure sentence equal to the one shown before birth details are collected", () => {
    const app = readFileSync(new URL("../../../apps/android/src/onboarding/disclosure.ts", import.meta.url), "utf8");
    expect(app).toContain(LEGAL_TIMING_STATEMENT);
  });
  it("bounds a contact message", () => {
    const ok = { topic: "help", message: "Hello", app_version: "0.1.0" };
    expect(ContactMessageCreate.safeParse(ok).success).toBe(true);
    expect(ContactMessageCreate.safeParse({ ...ok, message: "   " }).success).toBe(false);
    expect(ContactMessageCreate.safeParse({ ...ok, message: "a".repeat(4001) }).success).toBe(false);
    expect(ContactMessageCreate.safeParse({ ...ok, reply_email: "nope" }).success).toBe(false);
  });
});
