-- Row-level security: every user-owned table is filtered by app_user_id(), FORCEd so owners are filtered too.
-- (Superusers and BYPASSRLS roles such as pm_system skip RLS by design; the API uses pm_system only for
-- identity resolution, account deletion and migrations. All other access runs as pm_app or pm_vault.)

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'user_profiles','admin_roles','devices','consents','sync_changes','entity_tombstones','sync_mutations',
    'idempotency_keys','goals','goal_steps','memory_items','memory_embeddings','pattern_hypotheses','pattern_feedback',
    'conversations','messages','check_ins','insights','reviews','audio_scripts','audio_sessions','voice_sessions',
    'transcripts','library_progress','reminders','notification_preferences','subscriptions',
    'entitlement_quota_ledger','usage_events','export_jobs','timing_consents'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (user_id = app_user_id()) WITH CHECK (user_id = app_user_id())', t || '_owner', t);
  END LOOP;
END $$;

ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE users FORCE ROW LEVEL SECURITY;
CREATE POLICY users_self ON users USING (id = app_user_id()) WITH CHECK (id = app_user_id());

ALTER TABLE relationships ENABLE ROW LEVEL SECURITY;
ALTER TABLE relationships FORCE ROW LEVEL SECURITY;
CREATE POLICY relationships_owner ON relationships USING (owner_user_id = app_user_id()) WITH CHECK (owner_user_id = app_user_id());

ALTER TABLE audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_events_insert ON audit_events FOR INSERT WITH CHECK (user_id = app_user_id());
CREATE POLICY audit_events_select ON audit_events FOR SELECT USING (user_id = app_user_id());

ALTER TABLE engine_lab_ratings ENABLE ROW LEVEL SECURITY;
ALTER TABLE engine_lab_ratings FORCE ROW LEVEL SECURITY;
CREATE POLICY engine_lab_ratings_rater ON engine_lab_ratings USING (rater_id = app_user_id()) WITH CHECK (rater_id = app_user_id());

-- Vault tables.
ALTER TABLE vault.birth_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE vault.birth_profiles FORCE ROW LEVEL SECURITY;
CREATE POLICY birth_profiles_owner ON vault.birth_profiles USING (user_id = app_user_id()) WITH CHECK (user_id = app_user_id());
ALTER TABLE vault.calculation_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE vault.calculation_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY calculation_runs_owner ON vault.calculation_runs USING (user_id = app_user_id()) WITH CHECK (user_id = app_user_id());
ALTER TABLE vault.timing_contexts ENABLE ROW LEVEL SECURITY;
ALTER TABLE vault.timing_contexts FORCE ROW LEVEL SECURITY;
CREATE POLICY timing_contexts_owner ON vault.timing_contexts USING (user_id = app_user_id()) WITH CHECK (user_id = app_user_id());

/* ----------------------------------------------------------------- grants */
GRANT USAGE ON SCHEMA public TO pm_app, pm_vault;
GRANT EXECUTE ON FUNCTION app_user_id() TO pm_app, pm_vault, pm_system;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO pm_app;
-- Read-only / append-only exceptions for the general role.
REVOKE INSERT, UPDATE, DELETE ON admin_roles, consent_versions, feature_flags, library_items FROM pm_app;
REVOKE UPDATE, DELETE ON audit_events, sync_changes, entitlement_quota_ledger FROM pm_app;
REVOKE ALL ON deletion_requests, deletion_tombstones FROM pm_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO pm_app;
-- The vault role only sees consent state it must check plus its own schema.
GRANT SELECT, INSERT, UPDATE, DELETE ON timing_consents TO pm_vault;
GRANT SELECT ON users TO pm_vault;
GRANT USAGE ON SCHEMA vault TO pm_vault;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA vault TO pm_vault;
-- pm_system (BYPASSRLS) administers identity and erasure.
GRANT USAGE ON SCHEMA public, vault TO pm_system;
GRANT ALL ON ALL TABLES IN SCHEMA public, vault TO pm_system;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO pm_system;
