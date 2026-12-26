-- 0004: calculation worker state, Engine Lab (internal), and indexes for the memory / check-in / conversation slices.
-- Forward-only. Nothing here removes user data: vault.timing_contexts was never written before the worker existed,
-- and its new NOT NULL columns are backfilled from existing columns before the constraint is applied.

/* --------------------------------------------------------- calculation worker */
ALTER TABLE vault.calculation_runs
  ADD COLUMN attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN next_attempt_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN locked_at timestamptz,
  ADD COLUMN locked_by text,
  -- Stable machine code of the last failure (no user data, no engine message text).
  ADD COLUMN error_code text,
  ADD COLUMN horizon_days integer;
ALTER TABLE vault.calculation_runs DROP CONSTRAINT calculation_runs_status_check;
-- 'cancelled': the run no longer applies (profile switched, role revoked, or layer not enabled for the account).
ALTER TABLE vault.calculation_runs ADD CONSTRAINT calculation_runs_status_check CHECK (status IN ('queued','running','succeeded','failed','cancelled'));
CREATE INDEX calculation_runs_claim_idx ON vault.calculation_runs (next_attempt_at) WHERE status IN ('queued','running');
CREATE INDEX calculation_runs_user_idx ON vault.calculation_runs (user_id, birth_profile_version, created_at DESC);

ALTER TABLE vault.timing_contexts
  ADD COLUMN profile_id text,
  ADD COLUMN local_date date,
  -- Engine id/version, data version, ruleset version, settings hash, tzdb version, calculated_at. Reproducibility metadata only.
  ADD COLUMN provenance jsonb NOT NULL DEFAULT '{}',
  -- Plain, non-astrological reasons parts of the output were withheld (for example birth_time_not_usable).
  ADD COLUMN limitations jsonb NOT NULL DEFAULT '[]';
UPDATE vault.timing_contexts c SET
  profile_id = (SELECT r.profile_id FROM vault.calculation_runs r WHERE r.id = c.run_id),
  local_date = (c.window_start AT TIME ZONE c.tz_id)::date;
ALTER TABLE vault.timing_contexts ALTER COLUMN profile_id SET NOT NULL, ALTER COLUMN local_date SET NOT NULL;
CREATE UNIQUE INDEX timing_contexts_day_idx ON vault.timing_contexts (user_id, profile_id, local_date, tz_id);
CREATE INDEX timing_contexts_expiry_idx ON vault.timing_contexts (expires_at) WHERE expires_at IS NOT NULL;

/* ------------------------------------------------------------------ Engine Lab */
-- Roles live in admin_roles (0001). They are granted only through the admin CLI (src/admin), never through the API.
ALTER TABLE admin_roles ADD COLUMN granted_by text;

CREATE TABLE engine_lab_settings (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  active_profile text NOT NULL CHECK (active_profile IN ('western_tropical_v0','vedic_sidereal_v0')),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- A drafted insight for one profile and day. Ratings reference these ids, so a rating cannot name an arbitrary draft.
CREATE TABLE engine_lab_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  local_date date NOT NULL,
  profile_id text NOT NULL CHECK (profile_id IN ('western_tropical_v0','vedic_sidereal_v0')),
  ruleset_version text NOT NULL,
  settings_hash text NOT NULL,
  engine_version text NOT NULL,
  calculation_run_id uuid NOT NULL,
  -- Expression-safe theme ids only. The internal trace is never stored.
  theme_ids text[] NOT NULL DEFAULT '{}',
  draft_text text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, local_date, profile_id, ruleset_version, settings_hash)
);

ALTER TABLE engine_lab_ratings
  ADD COLUMN ruleset_version text,
  ADD COLUMN settings_hash text,
  ADD COLUMN engine_version text;
CREATE UNIQUE INDEX engine_lab_ratings_draft_idx ON engine_lab_ratings (rater_id, insight_draft_id);

ALTER TABLE engine_lab_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE engine_lab_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY engine_lab_settings_owner ON engine_lab_settings USING (user_id = app_user_id()) WITH CHECK (user_id = app_user_id());
ALTER TABLE engine_lab_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE engine_lab_drafts FORCE ROW LEVEL SECURITY;
CREATE POLICY engine_lab_drafts_owner ON engine_lab_drafts USING (user_id = app_user_id()) WITH CHECK (user_id = app_user_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON engine_lab_settings, engine_lab_drafts TO pm_app;
GRANT ALL ON engine_lab_settings, engine_lab_drafts TO pm_system;

/* -------------------------------------------------------- slice indexes */
CREATE INDEX memory_items_list_idx ON memory_items (user_id, created_at DESC, id DESC);
CREATE INDEX memory_items_source_idx ON memory_items USING gin (source_ids);
CREATE INDEX check_ins_list_idx ON check_ins (user_id, created_at DESC, id DESC);
CREATE INDEX check_ins_retention_idx ON check_ins (retention_until) WHERE retention_until IS NOT NULL;
CREATE INDEX conversations_list_idx ON conversations (user_id, created_at DESC, id DESC);
CREATE INDEX messages_list_idx ON messages (user_id, conversation_id, created_at, id);
