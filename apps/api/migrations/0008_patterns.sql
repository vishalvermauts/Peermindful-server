-- 0008: pattern inference (A35). Forward-only.
-- A new consent type, the reading/question fields of a pattern, a per-day run ledger (one background check per user and
-- local day, never a retry loop) and a suppression list so a pattern the user rejected or removed is not proposed again.

/* ------------------------------------------------------------- consent type */
DO $$
DECLARE c text;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'consents'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%consent_type%' LOOP
    EXECUTE format('ALTER TABLE consents DROP CONSTRAINT %I', c);
  END LOOP;
END $$;
ALTER TABLE consents ADD CONSTRAINT consents_consent_type_check
  CHECK (consent_type IN ('personal_timing','pattern_inference','analytics','memory_personalisation','voice_recording','marketing_email'));

/* ---------------------------------------------------------------- patterns */
ALTER TABLE pattern_hypotheses
  ADD COLUMN reading text NOT NULL DEFAULT '',
  ADD COLUMN question text NOT NULL DEFAULT '',
  ADD COLUMN user_correction text,
  ADD COLUMN prompt_version text,
  ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(),
  -- The user-local day the check that produced it ran.
  ADD COLUMN generated_on date;
CREATE INDEX pattern_hypotheses_list_idx ON pattern_hypotheses (user_id, status, last_observed_at DESC);

-- One row per background check. Ids and counts only: never text. 'running' older than a few minutes counts as failed.
CREATE TABLE pattern_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  local_date date NOT NULL,
  status text NOT NULL CHECK (status IN ('running','completed','failed')),
  input_fingerprint text NOT NULL,
  produced integer NOT NULL DEFAULT 0,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX pattern_runs_recent_idx ON pattern_runs (user_id, started_at DESC);
-- At most one run in flight per user.
CREATE UNIQUE INDEX pattern_runs_one_running_idx ON pattern_runs (user_id) WHERE status = 'running';

-- Normalised titles the user rejected or removed. Titles only (short labels the model wrote), erased with the account
-- and when the pattern_inference consent is revoked.
CREATE TABLE pattern_suppressions (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, title_key)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['pattern_runs','pattern_suppressions'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (user_id = app_user_id()) WITH CHECK (user_id = app_user_id())', t || '_owner', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON pattern_runs, pattern_suppressions TO pm_app;
GRANT ALL ON pattern_runs, pattern_suppressions TO pm_system;
