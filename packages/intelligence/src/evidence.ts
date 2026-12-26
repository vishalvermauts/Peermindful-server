/**
 * Evidence model (PRD 9.4, MEMORY_SCHEMA_TEMPLATE). Five classes are kept apart. `symbolic_timing` is never
 * a memory and can never support a claim about a trait, motive, diagnosis or outcome.
 */
export const EVIDENCE_CLASSES = [
  "user_stated",
  "user_confirmed",
  "longitudinal_behaviour",
  "system_hypothesis",
  "symbolic_timing",
] as const;
export type EvidenceClass = (typeof EVIDENCE_CLASSES)[number];

export interface EvidenceRef {
  readonly class: EvidenceClass;
  /** Source record id (memory, goal, pattern, check-in, message) or the theme id for symbolic_timing. */
  readonly sourceId: string;
}

/** Classes that may ground a statement about the user ("you said", "you've been"). */
export const USER_GROUNDING_CLASSES: readonly EvidenceClass[] = ["user_stated", "user_confirmed", "longitudinal_behaviour"];

export type ClaimKind =
  | "user_statement" // restates something the user said or did
  | "trait_or_motive" // asserts what the user is like or why they act
  | "pattern" // asserts a recurring behaviour
  | "suggestion" // proposes an action
  | "timing_suggestion"; // proposes when to act

export interface Claim {
  readonly kind: ClaimKind;
  /** True when the wording is explicitly tentative ("one possibility", "does this fit?"). */
  readonly tentative: boolean;
  readonly evidence: readonly EvidenceRef[];
}

export type ClaimProblem =
  | "no_evidence"
  | "timing_cannot_support_trait_or_pattern"
  | "hypothesis_stated_as_fact"
  | "timing_attributed_to_user_context";

/**
 * Pure rule check. Returns the problems with a claim; an empty array means the evidence supports it.
 * - Statements about the user need class 1/2 evidence (user_stated, user_confirmed, longitudinal_behaviour).
 * - A system hypothesis may only back a tentative claim.
 * - symbolic_timing never counts for trait/motive/pattern/user statements.
 */
export function checkClaimEvidence(claim: Claim): ClaimProblem[] {
  const problems: ClaimProblem[] = [];
  const refs = claim.evidence;
  const hasTiming = refs.some((r) => r.class === "symbolic_timing");
  const grounding = refs.filter((r) => USER_GROUNDING_CLASSES.includes(r.class));
  const hypotheses = refs.filter((r) => r.class === "system_hypothesis");

  switch (claim.kind) {
    case "user_statement":
    case "trait_or_motive":
    case "pattern": {
      if (hasTiming && grounding.length === 0 && hypotheses.length === 0) problems.push("timing_cannot_support_trait_or_pattern");
      else if (grounding.length === 0 && hypotheses.length === 0) problems.push("no_evidence");
      else if (grounding.length === 0 && !claim.tentative) problems.push("hypothesis_stated_as_fact");
      if (hasTiming && claim.kind !== "user_statement") problems.push("timing_cannot_support_trait_or_pattern");
      if (hasTiming && claim.kind === "user_statement") problems.push("timing_attributed_to_user_context");
      break;
    }
    case "suggestion":
      if (refs.length === 0) problems.push("no_evidence");
      break;
    case "timing_suggestion":
      if (!hasTiming) problems.push("no_evidence");
      break;
  }
  return [...new Set(problems)];
}

export function groupEvidenceByClass(refs: readonly EvidenceRef[]): Record<EvidenceClass, string[]> {
  const out: Record<EvidenceClass, string[]> = {
    user_stated: [], user_confirmed: [], longitudinal_behaviour: [], system_hypothesis: [], symbolic_timing: [],
  };
  for (const ref of refs) if (!out[ref.class].includes(ref.sourceId)) out[ref.class].push(ref.sourceId);
  return out;
}

export function refKey(ref: EvidenceRef): string {
  return `${ref.class}:${ref.sourceId}`;
}

export function dedupeRefs(refs: readonly EvidenceRef[]): EvidenceRef[] {
  const seen = new Map<string, EvidenceRef>();
  for (const ref of refs) seen.set(refKey(ref), ref);
  return [...seen.values()];
}
