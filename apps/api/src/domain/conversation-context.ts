import { buildMemberContext, type ConversationContext, type MemberContext, type MemberContextInput } from "@peermindful/intelligence";
import type { UserTx } from "../db/database.js";
import { hasConsent } from "./consents.js";
import { FIT_WINDOW_DAYS } from "./insight-fit.js";
import { copyScope, loadStoredCopy } from "./personal-copy.js";
import { recentReviewAnswer } from "./review-answers.js";
import { consumerThemeId, natureVerdicts, readLayers, type LayerDeps } from "./personal-layers.js";
import type { UserContext } from "./user-context.js";

/**
 * Loads what the Companion may know about the member for one turn. Consent gates: the nature themes need `personal_timing`
 * (inside `readLayers`); kept memories, check-ins and the fit answer need `memory_personalisation`. Only the words the member
 * sees are passed on, never an engine id or value (rule 16).
 */
export async function loadMemberContext(
  tx: UserTx, layers: LayerDeps | undefined, uc: UserContext, ctx: ConversationContext, now: Date,
): Promise<MemberContext> {
  const memoryAllowed = await hasConsent(tx, "memory_personalisation");
  const fit = memoryAllowed ? await latestFit(tx, uc.localToday, now) : undefined;
  const answered = memoryAllowed ? await recentReviewAnswer(tx, now) : null;
  const review = answered === null ? [] : [{
    id: answered.id, content: `In your weekly review you wrote: ${answered.text}`, epistemicStatus: "user_stated" as const, sensitivity: "normal" as const,
    observedAt: answered.at, lifeArea: "growth" as const,
  }];
  return buildMemberContext({
    memoryAllowed, traits: layers === undefined ? [] : await shownTraits(tx, layers, uc.localToday),
    goals: uc.compose.goals, priorities: uc.compose.priorities, relevantMemories: ctx.memories, memories: [...review, ...uc.compose.memories],
    continuity: uc.compose.continuity ?? [], ...(fit === undefined ? {} : { fit }),
  });
}

/** The themes as the You screen shows them: the stored generated wording when there is one, else the catalogue. No model call. */
async function shownTraits(tx: UserTx, deps: LayerDeps, date: string): Promise<MemberContextInput["traits"]> {
  const layers = await readLayers(tx, deps, date);
  if (layers.state !== "ready") return [];
  const { entry } = layers;
  if (entry.natureCopy === undefined) await loadStoredCopy(tx, entry, await copyScope(deps, layers.version, entry.profile));
  const verdicts = await natureVerdicts(tx, layers.version);
  return entry.nature.map((n) => {
    const copy = entry.natureCopy?.find((c) => c.id === n.id);
    const id = consumerThemeId(n.id);
    return { id, title: copy?.title ?? n.title, body: copy?.body ?? n.description, verdict: verdicts.get(id) ?? null };
  });
}

/** The newest "did it fit" answer on a daily page. The note is never read. */
async function latestFit(tx: UserTx, today: string, now: Date): Promise<MemberContextInput["fit"]> {
  const row = (await tx.query<{ insight_id: string; verdict: "yes" | "partly" | "no"; local_date: string }>(
    `SELECT f.insight_id, f.verdict, i.local_date::text AS local_date FROM insight_fit f
     JOIN insights i ON i.user_id = f.user_id AND i.id = f.insight_id
     WHERE f.user_id=$1 AND i.insight_type='daily' AND i.withdrawn_at IS NULL AND f.updated_at > $2::timestamptz
     ORDER BY f.updated_at DESC LIMIT 1`, [tx.userId, new Date(now.getTime() - FIT_WINDOW_DAYS * 86_400_000)]))[0];
  return row === undefined ? undefined : { insightId: row.insight_id, verdict: row.verdict, day: row.local_date === today ? "today" : row.local_date };
}
