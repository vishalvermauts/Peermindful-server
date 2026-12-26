-- 0012: model-written copy for the personal layers (KI-078). Forward-only.
-- Period titles and bodies, nature theme titles and bodies, and nature detail essays used to live only in the in-memory
-- layer cache, so each restart, each 24-hour expiry and each API instance wrote them again: the same period showed a
-- different title day to day. One row per item keeps the wording stable for the life of the birth-input version.
--
-- Privacy (rule 05): tenant-scoped (RLS on user_id), cascades from users (account deletion), and erased with the birth
-- data (timing.ts: eraseTimingData and birth-data correction). Keys are opaque hashes, never engine vocabulary (rule 16);
-- the copy itself is validated plain language. Period rows carry the period's end date and are purged once it has passed.
CREATE TABLE personal_copy (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  birth_input_version integer NOT NULL CHECK (birth_input_version > 0),
  profile_id text NOT NULL CHECK (char_length(profile_id) BETWEEN 1 AND 64),
  ruleset_version text NOT NULL CHECK (char_length(ruleset_version) BETWEEN 1 AND 32),
  scope text NOT NULL CHECK (scope IN ('nature','season','essay')),
  item_key text NOT NULL CHECK (item_key ~ '^(nt|ss)_[0-9a-f]{10,20}$'),
  copy jsonb NOT NULL,
  valid_until date,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, birth_input_version, profile_id, ruleset_version, scope, item_key),
  CHECK ((scope = 'season') = (valid_until IS NOT NULL))
);
CREATE INDEX personal_copy_valid_until_idx ON personal_copy (valid_until) WHERE valid_until IS NOT NULL;

ALTER TABLE personal_copy ENABLE ROW LEVEL SECURITY;
ALTER TABLE personal_copy FORCE ROW LEVEL SECURITY;
CREATE POLICY personal_copy_owner ON personal_copy USING (user_id = app_user_id()) WITH CHECK (user_id = app_user_id());
GRANT SELECT, INSERT, DELETE ON personal_copy TO pm_app;
GRANT ALL ON personal_copy TO pm_system;
