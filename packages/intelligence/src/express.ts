import { GatewayError, type CostAttribution, type GenerationBudget, type ModelGateway, type Usage } from "./gateway.js";
import { buildInsightPrompt, replyOutputSpec } from "./prompt.js";
import { renderInsightTemplate, type RenderedReply } from "./render.js";
import type { InsightPlan } from "./types.js";
import { validateReply, type ValidationContext, type Violation, type ViolationCode } from "./validator.js";

export interface ExpressOptions {
  /** Omit to render from the template only (also the path when the layer or the model is unavailable). */
  readonly gateway?: ModelGateway;
  readonly budget: GenerationBudget;
  readonly attribution: CostAttribution;
  readonly recentTexts?: readonly string[];
  /** Upper bound on model calls for this turn; also capped by budget.maxSteps. Default 2 (one regeneration). */
  readonly maxAttempts?: number;
  readonly signal?: AbortSignal;
}

export interface AttemptRecord {
  readonly attempt: number;
  readonly outcome: "accepted" | "rejected_by_validator" | "invalid_output" | "gateway_error";
  readonly violations: readonly Violation[];
  readonly detail?: string;
  readonly modelId?: string;
}

export interface ExpressResult {
  readonly source: "model" | "template";
  readonly reply: RenderedReply;
  readonly attempts: readonly AttemptRecord[];
  readonly usage: Usage;
  /** Why the template was used instead of a model reply, when it was. */
  readonly fallbackReason?: string;
}

function validationContext(plan: InsightPlan, recentTexts: readonly string[] | undefined): ValidationContext {
  return {
    allowedEvidence: plan.evidence,
    timingAllowed: plan.timing !== undefined || plan.outlook !== undefined,
    maxWords: plan.maxWords,
    ...(recentTexts === undefined ? {} : { recentTexts }),
  };
}

/**
 * Turns a plan into validated text. Tries the model (if a gateway is given) within the step and cost budgets,
 * regenerates once on a validator hit, then falls back to the deterministic template. A blank plan yields null.
 * The template itself is validated; a template that fails is a programming error and throws.
 */
export async function expressInsight(plan: InsightPlan, options: ExpressOptions): Promise<ExpressResult | null> {
  if (plan.kind === "blank") return null;
  const ctx = validationContext(plan, options.recentTexts);
  const attempts: AttemptRecord[] = [];
  let usage: Usage = { inputTokens: 0, outputTokens: 0 };
  let fallbackReason: string | undefined = options.gateway === undefined ? "no model gateway configured" : undefined;

  if (options.gateway !== undefined) {
    const maxAttempts = Math.max(1, Math.min(options.maxAttempts ?? 2, options.budget.maxSteps));
    let retryHint: ViolationCode[] = [];
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const prompt = buildInsightPrompt(plan, retryHint);
      let response;
      try {
        response = await options.gateway.generate({
          system: prompt.system, user: prompt.user, output: replyOutputSpec(prompt.evidenceKeys),
          budget: options.budget, attribution: options.attribution, promptVersion: prompt.promptVersion,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        });
      } catch (error) {
        const code = error instanceof GatewayError ? error.code : "unexpected";
        attempts.push({ attempt, outcome: code === "invalid_output" ? "invalid_output" : "gateway_error", violations: [], detail: `${code}: ${error instanceof Error ? error.message : String(error)}` });
        fallbackReason = `gateway ${code}`;
        if (code === "invalid_output") continue;
        break;
      }
      usage = {
        inputTokens: usage.inputTokens + response.usage.inputTokens,
        outputTokens: usage.outputTokens + response.usage.outputTokens,
        ...(usage.costMicros === undefined && response.usage.costMicros === undefined ? {} : { costMicros: (usage.costMicros ?? 0) + (response.usage.costMicros ?? 0) }),
      };
      const result = validateReply(response.output, ctx);
      if (result.ok) {
        attempts.push({ attempt, outcome: "accepted", violations: [], modelId: response.modelId });
        const text = response.output.map((s) => s.text).join(" ");
        const template = renderInsightTemplate(plan);
        return {
          source: "model",
          reply: { sentences: response.output, why: template?.why ?? [], text, whyText: template?.whyText ?? "" },
          attempts, usage,
        };
      }
      attempts.push({ attempt, outcome: "rejected_by_validator", violations: result.violations, modelId: response.modelId });
      fallbackReason = `validator rejected model output: ${[...new Set(result.violations.map((v) => v.code))].join(", ")}`;
      retryHint = [...new Set(result.violations.map((v) => v.code))];
      if (options.budget.maxCostMicros !== undefined && (usage.costMicros ?? 0) >= options.budget.maxCostMicros) {
        fallbackReason = `${fallbackReason}; cost budget reached`;
        break;
      }
    }
  }

  const template = renderInsightTemplate(plan);
  if (template === null) return null;
  // Repetition is controlled upstream (theme and goal selection); the fallback itself must always be producible.
  const { recentTexts: _unused, ...templateCtx } = ctx;
  const check = validateReply([...template.sentences, ...template.why], templateCtx);
  if (!check.ok) {
    throw new Error(`Template output failed validation (bug): ${check.violations.map((v) => `${v.code}:${v.match}`).join(", ")}`);
  }
  return { source: "template", reply: template, attempts, usage, ...(fallbackReason === undefined ? {} : { fallbackReason }) };
}
