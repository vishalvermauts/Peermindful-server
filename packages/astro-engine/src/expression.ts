import type { ThemeContext } from "./day.js";
import { getThemeDefinition, type BannedUse, type GuidanceKind, type LifeArea } from "./theme-catalogue.js";

/** What downstream orchestration / the LLM may receive: ids, strength and plain descriptions only. */
export interface ExpressionTheme {
  readonly id: string;
  readonly strength: number;
  readonly lifeArea: LifeArea;
  readonly guidanceKind: GuidanceKind;
  readonly allowedGuidanceKinds: readonly GuidanceKind[];
  readonly description: string;
  readonly bannedUses: readonly BannedUse[];
}

/** Strips provenance, profile and window details: no tradition name, no positions. */
export function toExpressionThemes(context: ThemeContext): ExpressionTheme[] {
  return context.themes.map((t) => {
    const def = getThemeDefinition(t.id);
    return {
      id: def.id,
      strength: t.strength,
      lifeArea: def.lifeArea,
      guidanceKind: t.guidance_kind,
      allowedGuidanceKinds: def.allowedGuidanceKinds,
      description: def.description,
      bannedUses: def.bannedUses,
    };
  });
}
