-- 0014: server push (morning line and evening nudge). Forward-only. Local and development only until the founder approves
-- production migrations.
--
-- push_registrations: one row per device token. The token is needed to send, so it is stored as issued; it is never
-- logged or exported. push_deliveries: at most one row per member, local day and kind (so at most two pushes a day and
-- no repeat after a restart). push_tickets: provider receipt ids kept for up to a day, to drop tokens reported invalid.
-- No notification text is stored. Privacy (rule 05): row-level security, and all three cascade from users.

CREATE TABLE push_registrations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token text NOT NULL CHECK (char_length(token) BETWEEN 20 AND 4096),
  token_hash text NOT NULL,
  token_type text NOT NULL CHECK (token_type IN ('expo','fcm')),
  platform text NOT NULL CHECK (platform IN ('android','ios')),
  app_version text NOT NULL,
  timezone text NOT NULL,
  morning_enabled boolean NOT NULL,
  morning_time text NOT NULL CHECK (morning_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  evening_enabled boolean NOT NULL,
  evening_time text NOT NULL CHECK (evening_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, token_hash)
);
CREATE INDEX push_registrations_token_idx ON push_registrations (token_hash);

CREATE TABLE push_deliveries (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  local_date date NOT NULL,
  kind text NOT NULL CHECK (kind IN ('morning','evening')),
  status text NOT NULL CHECK (status IN ('claimed','retry','sent','failed')),
  attempts integer NOT NULL DEFAULT 1,
  next_attempt_at timestamptz,
  claimed_at timestamptz NOT NULL,
  PRIMARY KEY (user_id, local_date, kind)
);

CREATE TABLE push_tickets (
  ticket_id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL,
  created_at timestamptz NOT NULL
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['push_registrations','push_deliveries','push_tickets'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (user_id = app_user_id()) WITH CHECK (user_id = app_user_id())', t || '_owner', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON push_registrations, push_deliveries, push_tickets TO pm_app;
GRANT ALL ON push_registrations, push_deliveries, push_tickets TO pm_system;
