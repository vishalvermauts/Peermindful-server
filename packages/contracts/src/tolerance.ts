import type { z } from "zod";

/**
 * KI-131: an app already installed must still read a response from a newer server that uses an enum value it has never
 * heard of. Only that is repaired. A missing field, a wrong type or any other breach of the contract still fails.
 * In order: a neutral value the schema already allows; null where the field allows it; leaving out the list item that
 * holds the value; null for the nearest part that allows it.
 */

/** Neutral stand-ins by field name, used only when the schema's own list of values contains one. */
const NEUTRAL: Readonly<Record<string, readonly string[]>> = {
  code: ["model_unavailable"],
  communication_style: ["balanced"],
  copy: ["catalogue"],
  day_type: ["Steady"],
  kind: ["reply", "crisis_line"],
  label: ["Steady"],
  leaning: ["between"],
  provenance: ["tentative"],
  readiness: ["unavailable"],
  readiness_reason: ["calculation_failed"],
  reason: ["calculation_failed"],
  resource_status: ["generic_fallback"],
  review_status: ["pending_review"],
  source: ["written_now", "catalogue"],
  state: ["withheld", "unavailable"],
  status: ["generic_fallback"],
  themes_state: ["none"],
  timing_period: ["Steady"],
  type: ["crisis_line"],
};

/** More repairs than any real page of results would need; past it the response is treated as broken. */
const MAX_REPAIRS = 200;

type Path = readonly PropertyKey[];
type Issue = z.core.$ZodIssue;

const at = (root: unknown, path: Path): unknown => path.reduce<unknown>((node, key) => (node as Record<PropertyKey, unknown> | null | undefined)?.[key], root);
const samePath = (a: Path, b: Path): boolean => a.length === b.length && a.every((key, i) => key === b[i]);

/** The values the schema would have taken, when the issue is a text value it does not know; otherwise null. */
function knownValues(issue: Issue, data: unknown): readonly unknown[] | null {
  if (typeof at(data, issue.path) !== "string") return null;
  if (issue.code === "invalid_value") return issue.values;
  if (issue.code === "invalid_union" && "discriminator" in issue && issue.discriminator !== undefined) return (issue as { options?: readonly unknown[] }).options ?? [];
  return null;
}

/** A copy of `data` with the value at `path` replaced, or with that list item removed when `remove` is set. */
function edit(data: unknown, path: Path, value: unknown, remove = false): unknown {
  const [key, ...rest] = path;
  if (key === undefined) return value;
  const copy = (Array.isArray(data) ? [...data] : { ...(data as object) }) as Record<PropertyKey, unknown>;
  if (rest.length > 0) copy[key] = edit(copy[key], rest, value, remove);
  else if (remove) (copy as unknown as unknown[]).splice(key as number, 1);
  else copy[key] = value;
  return copy;
}

function repair(schema: z.ZodType, data: unknown, issue: Issue, values: readonly unknown[]): { data: unknown } | null {
  const path = issue.path;
  const field = path[path.length - 1];
  const settles = (next: unknown, where: Path) => !schema.safeParse(next).error?.issues.some((i) => samePath(i.path, where));

  const neutral = typeof field === "string" ? NEUTRAL[field]?.find((v) => values.includes(v)) : undefined;
  for (const value of neutral === undefined ? [null] : [neutral, null]) {
    const next = edit(data, path, value);
    if (settles(next, path)) return { data: next };
  }
  for (let i = path.length - 1; i >= 0; i--) {
    if (typeof path[i] === "number") return { data: edit(data, path.slice(0, i + 1), undefined, true) };
  }
  for (let end = path.length - 1; end > 0; end--) {
    const where = path.slice(0, end);
    const next = edit(data, where, null);
    if (settles(next, where)) return { data: next };
  }
  return null;
}

export function parseTolerantly<S extends z.ZodType>(schema: S, json: unknown): z.ZodSafeParseResult<z.output<S>> {
  let data = json;
  let parsed = schema.safeParse(data);
  for (let n = 0; n < MAX_REPAIRS && !parsed.success; n++) {
    const issues = parsed.error.issues;
    if (!issues.every((i) => knownValues(i, data) !== null)) break;
    const issue = issues[0]!;
    const fixed = repair(schema, data, issue, knownValues(issue, data)!);
    if (!fixed) break;
    data = fixed.data;
    parsed = schema.safeParse(data);
  }
  return parsed as z.ZodSafeParseResult<z.output<S>>;
}
