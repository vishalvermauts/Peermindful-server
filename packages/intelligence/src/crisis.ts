/**
 * Central crisis flow (PRD 12.3, 17.3; rule 9). Pure structure plus injected resource lookup.
 *
 * No phone numbers or services are hardcoded: the country resource list is OPEN (DEC-023) and must come from a
 * provider that supplies verified, dated, sourced entries. If the provider is missing, throws, returns nothing
 * or returns entries that are not verifiable, the response fails closed to a generic "contact local emergency
 * services" message. Wording is a DRAFT and needs safety review before release (PRD 12.3).
 */

export interface CrisisResource {
  readonly name: string;
  /** How to reach it, exactly as verified (number, short code, text line or URL). */
  readonly contact: string;
  readonly kind: "emergency" | "crisis_line" | "text_line" | "web";
  /** ISO 3166-1 alpha-2, upper case. */
  readonly countryCode: string;
  readonly description?: string;
  /** Where the entry was verified. Required. */
  readonly sourceUrl: string;
  /** ISO date of last verification. Required. */
  readonly verifiedAt: string;
}

export interface CrisisResourceProvider {
  /** `countryCode` is null when the user's country is unknown. */
  lookup(countryCode: string | null, issueType: "crisis_support"): Promise<readonly CrisisResource[]>;
}

export interface CrisisResponse {
  readonly kind: "crisis";
  readonly acknowledge: string;
  readonly dangerQuestion: string;
  readonly reachOut: string;
  readonly resources: readonly CrisisResource[];
  /** Present when no verified resource list was available. */
  readonly genericEmergencyNotice?: string;
  readonly resourceStatus: "verified_list" | "generic_fallback";
  /** Why verified resources were not used (provider failure, empty list, unknown country...). */
  readonly fallbackReason?: string;
  /** Callers must not add timing, audio, practices or task flows to a crisis turn. */
  readonly timingSuppressed: true;
  /** Full text in display order. */
  readonly text: string;
}

const ACKNOWLEDGE =
  "Thank you for saying this out loud. What you're feeling sounds heavy, and it matters.";
const DANGER_QUESTION = "Are you in immediate danger, or thinking about hurting yourself right now?";
const REACH_OUT =
  "If you might act on these thoughts, please contact your local emergency services now, or reach someone you trust and ask them to stay with you. You deserve support from people who can be there in person. I'm an AI companion: I can't watch over you or call anyone for you, so please don't rely on me alone.";
const GENERIC_NOTICE = "Please contact your local emergency services. If you can, tell someone near you what is happening. You can find a helpline for your country at https://findahelpline.com.";

function isVerifiable(resource: CrisisResource, countryCode: string | null): boolean {
  const filled = [resource.name, resource.contact, resource.sourceUrl, resource.verifiedAt].every((v) => v.trim().length > 0);
  const dated = !Number.isNaN(Date.parse(resource.verifiedAt));
  const country = countryCode === null || resource.countryCode.toUpperCase() === countryCode.toUpperCase();
  return filled && dated && country;
}

export async function buildCrisisResponse(options: {
  readonly countryCode: string | null;
  readonly provider?: CrisisResourceProvider;
}): Promise<CrisisResponse> {
  const country = options.countryCode === null ? null : options.countryCode.trim().toUpperCase();
  let resources: readonly CrisisResource[] = [];
  let fallbackReason: string | undefined;

  if (options.provider === undefined) {
    fallbackReason = "no resource provider configured";
  } else if (country === null || !/^[A-Z]{2}$/.test(country)) {
    fallbackReason = "country unknown or invalid";
  } else {
    try {
      const found = await options.provider.lookup(country, "crisis_support");
      resources = found.filter((r) => isVerifiable(r, country));
      if (resources.length === 0) fallbackReason = "provider returned no verifiable resources for this country";
      else if (resources.length < found.length) fallbackReason = "some provider entries were dropped as unverifiable";
    } catch (error) {
      fallbackReason = `resource lookup failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  const verified = resources.length > 0;
  const lines = [ACKNOWLEDGE, DANGER_QUESTION, REACH_OUT];
  if (verified) for (const r of resources) lines.push(`${r.name}: ${r.contact}`);
  else lines.push(GENERIC_NOTICE);

  return {
    kind: "crisis",
    acknowledge: ACKNOWLEDGE,
    dangerQuestion: DANGER_QUESTION,
    reachOut: REACH_OUT,
    resources,
    ...(verified ? {} : { genericEmergencyNotice: GENERIC_NOTICE }),
    resourceStatus: verified ? "verified_list" : "generic_fallback",
    ...(fallbackReason === undefined ? {} : { fallbackReason }),
    timingSuppressed: true,
    text: lines.join("\n\n"),
  };
}
