import type { ModelGateway, ModelRequest, ModelResponse } from "@peermindful/intelligence";
import type { Config, ModelFeature } from "../config.js";
import { DevFakeGateway } from "./dev-fake.js";
import { FallbackGateway, type ModelAttemptEvent } from "./fallback-gateway.js";
import { OpenAiCompatibleModel } from "./openai-compatible.js";

/** Sends each request down the chain configured for its cost-attribution feature. */
class FeatureRouter implements ModelGateway {
  constructor(private readonly byFeature: Record<ModelFeature, FallbackGateway>) {}
  generate<T>(request: ModelRequest<T>): Promise<ModelResponse<T>> {
    return this.byFeature[request.attribution.feature].generate(request);
  }
}

/** The gateway the config asks for, or undefined for `none` (the agent then answers 503 and Today has no card). */
export function createModelGateway(config: Config, onAttempt?: (event: ModelAttemptEvent) => void, fetchFn?: typeof fetch): ModelGateway | undefined {
  const m = config.model;
  if (m.provider === "none") return undefined;
  if (m.provider === "dev_fake") return new DevFakeGateway();
  const models = new Map<string, OpenAiCompatibleModel>();
  const modelFor = (modelId: string): OpenAiCompatibleModel => {
    let gw = models.get(modelId);
    if (!gw) {
      gw = new OpenAiCompatibleModel({ baseUrl: m.baseUrl, apiKey: m.apiKey, model: modelId, ...(fetchFn ? { fetch: fetchFn } : {}) });
      models.set(modelId, gw);
    }
    return gw;
  };
  const chainFor = (ids: readonly string[]) => new FallbackGateway(ids.map((modelId) => ({ modelId, gateway: modelFor(modelId) })), onAttempt);
  const byFeature = Object.fromEntries(Object.entries(m.featureChains).map(([f, ids]) => [f, chainFor(ids)])) as Record<ModelFeature, FallbackGateway>;
  return new FeatureRouter(byFeature);
}
