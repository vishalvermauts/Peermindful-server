import { readFileSync } from "node:fs";
import { z } from "zod";
import type { CrisisResources } from "@peermindful/contracts";
import type { CrisisResource, CrisisResourceProvider } from "@peermindful/intelligence";

/**
 * Crisis resources by country (DEC-066). The ONLY source of numbers: a curated, sourced, dated dataset
 * (apps/api/data/crisis-resources.json). Nothing here, and nothing in the AI path, generates or guesses a number.
 * Entries stay `pendingReview` until the DEC-023 safety owner signs them off.
 */
const Entry = z.object({
  country: z.string().regex(/^[A-Z]{2}$/),
  name: z.string().min(1),
  type: z.enum(["emergency", "crisis_line", "text_line", "web"]),
  contact: z.object({ method: z.enum(["phone", "text", "url"]), value: z.string().min(1) }),
  hours: z.string().nullable(),
  languages: z.array(z.string()),
  sourceUrl: z.string().url(),
  verifiedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  verifiedBy: z.string().min(1),
  status: z.enum(["pendingReview", "reviewed"]),
  note: z.string().optional(),
});
const Dataset = z.object({ entries: z.array(Entry) });
export type CrisisEntry = z.infer<typeof Entry>;

export const FIND_A_HELPLINE_URL = "https://findahelpline.com";
export const FALLBACK_TEXT = "Please call your local emergency number. You can also find a helpline for your country at https://findahelpline.com.";

const DATA_FILE = new URL("../../data/crisis-resources.json", import.meta.url);
export function loadCrisisDataset(file: URL = DATA_FILE): CrisisEntry[] {
  return Dataset.parse(JSON.parse(readFileSync(file, "utf8"))).entries;
}

let cached: CrisisEntry[] | undefined;
const dataset = () => (cached ??= loadCrisisDataset());

/** Emergency number first, then lines, in dataset order. Unknown or unreviewed country: generic fallback, no numbers. */
export function getCrisisResources(country: string | null | undefined, entries: readonly CrisisEntry[] = dataset()): CrisisResources {
  const code = (country ?? "").trim().toUpperCase();
  const rank = { emergency: 0, crisis_line: 1, text_line: 2, web: 3 } as const;
  const found = /^[A-Z]{2}$/.test(code) ? entries.filter((e) => e.country === code).sort((a, b) => rank[a.type] - rank[b.type]) : [];
  if (found.length === 0) {
    return { country: /^[A-Z]{2}$/.test(code) ? code : "", status: "generic_fallback", resources: [], fallback: { text: FALLBACK_TEXT, helpline_url: FIND_A_HELPLINE_URL } };
  }
  return {
    country: code,
    status: "curated_list",
    resources: found.map((e) => ({
      name: e.name, type: e.type, contact_method: e.contact.method, contact: e.contact.value, hours: e.hours, languages: e.languages,
      source_url: e.sourceUrl, verified_on: e.verifiedOn, verified_by: e.verifiedBy, review_status: e.status === "reviewed" ? "reviewed" : "pending_review",
    })),
    fallback: null,
  };
}

/** The agent's `support` event uses this provider, so it can only ever emit dataset entries. */
export const curatedCrisisProvider: CrisisResourceProvider = {
  async lookup(countryCode): Promise<readonly CrisisResource[]> {
    return getCrisisResources(countryCode).resources.map((r) => ({
      name: r.name,
      contact: r.contact_method === "text" ? `text ${r.contact}` : r.contact,
      kind: r.type,
      countryCode: (countryCode ?? "").toUpperCase(),
      sourceUrl: r.source_url,
      verifiedAt: r.verified_on,
    }));
  },
};
