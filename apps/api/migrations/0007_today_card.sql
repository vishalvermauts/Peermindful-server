-- 0007: structured Today card on daily insights (V3 design plan section 3). Forward-only.
-- Nullable: insights created before this migration, and insights whose card failed validation, have no card.
-- Holds the validated card including the deterministic timing period; it is erased with the insight (and with timing data
-- when it carries a timing period, via timing_context_id).
ALTER TABLE insights ADD COLUMN today_card jsonb;
