-- 0021: when each account last used the app, for the admin panel (DEC-079). Forward-only. Local and development databases
-- only until the founder approves production migrations.
--
-- One row per account and kind of app (web, android, ios), written at most once a minute from the client headers the API
-- already receives. No route, address, device model or content. Removed with the account and included in its export.
CREATE TABLE account_activity (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform text NOT NULL CHECK (platform IN ('web','android','ios','unknown')),
  app_version text CHECK (char_length(app_version) <= 40),
  first_seen_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  PRIMARY KEY (user_id, platform)
);
CREATE INDEX account_activity_seen_idx ON account_activity (last_seen_at);

ALTER TABLE account_activity ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_activity FORCE ROW LEVEL SECURITY;
CREATE POLICY account_activity_owner ON account_activity USING (user_id = app_user_id()) WITH CHECK (user_id = app_user_id());
GRANT SELECT, INSERT, UPDATE ON account_activity TO pm_app;
GRANT ALL ON account_activity TO pm_system;
