-- 0005: daily insights (provenance, idempotent per local day), insight feedback, safety signals for the agent.
-- Forward-only. insights was never written before this slice, so the new NOT NULL columns have safe defaults.

/* ------------------------------------------------------------------- insights */
ALTER TABLE insights
  -- "Why this matters": names what the insight rests on; timing is named neutrally and never attributed to memories.
  ADD COLUMN why text NOT NULL DEFAULT '',
  ADD COLUMN provenance_label text NOT NULL DEFAULT 'based_on_what_you_shared' CHECK (provenance_label IN ('tentative','confirmed','based_on_what_you_shared')),
  -- [{"class": "user_stated", "source_id": "..."}] exactly as the orchestrator cited them (evidence classes kept apart).
  ADD COLUMN evidence_refs jsonb NOT NULL DEFAULT '[]',
  -- Resolved views shown in the "why am I seeing this" screen, frozen at generation time.
  ADD COLUMN evidence_views jsonb NOT NULL DEFAULT '[]',
  -- Reproducibility without tradition vocabulary: evidence ids by class, theme ids, composer/prompt/renderer versions,
  -- calculation run id. Profile and ruleset live in vault.insight_timing_provenance.
  ADD COLUMN provenance jsonb NOT NULL DEFAULT '{}',
  -- Hash of the inputs the insight was composed from; a refresh only regenerates when this changes.
  ADD COLUMN input_fingerprint text,
  ADD COLUMN replaced_at timestamptz,
  -- Set when a record the insight cites was deleted or changed state (or timing consent ended): never served again.
  ADD COLUMN withdrawn_at timestamptz;
-- One live daily insight per user and local day: concurrent first requests cannot create two.
CREATE UNIQUE INDEX insights_daily_day_idx ON insights (user_id, local_date) WHERE insight_type = 'daily' AND replaced_at IS NULL AND withdrawn_at IS NULL;
CREATE INDEX insights_recent_idx ON insights (user_id, local_date DESC) WHERE insight_type = 'daily';

CREATE TABLE insight_feedback (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  insight_id uuid NOT NULL,
  feedback text NOT NULL CHECK (feedback IN ('helpful','not_relevant','inaccurate','creepy')),
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Latest feedback replaces the earlier one; the history of replacements is not kept.
  UNIQUE (user_id, insight_id),
  FOREIGN KEY (user_id, insight_id) REFERENCES insights (user_id, id) ON DELETE CASCADE
);
CREATE INDEX insight_feedback_recent_idx ON insight_feedback (user_id, created_at DESC);

-- Safety signals raised by the agent (turn-level crisis routing). Ids and times only: never message text.
CREATE TABLE safety_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('crisis_routed')),
  signals text[] NOT NULL DEFAULT '{}',
  message_id uuid,
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX safety_events_recent_idx ON safety_events (user_id, occurred_at DESC);

/* --------------------------------------------------- vault: timing provenance */
-- Which timing context, run, profile and ruleset produced the theme an insight used. Tradition names live only here
-- (rule 16), never in a consumer response. Deleted with the insight, with the birth data, and with the account.
CREATE TABLE vault.insight_timing_provenance (
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  insight_id uuid NOT NULL,
  timing_context_id uuid,
  calculation_run_id uuid,
  profile_id text NOT NULL,
  ruleset_version text NOT NULL,
  theme_ids text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, insight_id),
  FOREIGN KEY (user_id, insight_id) REFERENCES public.insights (user_id, id) ON DELETE CASCADE
);
ALTER TABLE vault.insight_timing_provenance ENABLE ROW LEVEL SECURITY;
ALTER TABLE vault.insight_timing_provenance FORCE ROW LEVEL SECURITY;
CREATE POLICY insight_timing_provenance_owner ON vault.insight_timing_provenance USING (user_id = app_user_id()) WITH CHECK (user_id = app_user_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON vault.insight_timing_provenance TO pm_vault;
GRANT ALL ON vault.insight_timing_provenance TO pm_system;

/* ------------------------------------------------------------ RLS and grants */
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['insight_feedback','safety_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (user_id = app_user_id()) WITH CHECK (user_id = app_user_id())', t || '_owner', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON insight_feedback TO pm_app;
GRANT SELECT, INSERT ON safety_events TO pm_app;
GRANT ALL ON insight_feedback, safety_events TO pm_system;
-- The vault role reads the insight row it references only through the foreign key (enforced internally).
