-- 0013: time machine. Forward-only. Readings written now for a past or future date, the answers a member gives about
-- past dates, and the per-day count of new readings (rule 18). Tenant-scoped (RLS on user_id), cascades from users
-- (account deletion); readings and answers are also erased with the birth data (timing.ts).

CREATE TABLE time_machine_readings (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  local_date date NOT NULL,
  birth_input_version integer NOT NULL CHECK (birth_input_version > 0),
  profile_id text NOT NULL CHECK (char_length(profile_id) BETWEEN 1 AND 64),
  written_on date NOT NULL,
  copy text NOT NULL CHECK (copy IN ('generated','catalogue')),
  -- Written from the authored catalogue only because the day's cap was used: may be written properly later.
  capped boolean NOT NULL DEFAULT false,
  reading jsonb NOT NULL,
  -- The member's own records the reading drew on. It is dropped when one of them is deleted.
  evidence_ids uuid[] NOT NULL DEFAULT '{}',
  used_notes boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, local_date)
);

CREATE TABLE time_machine_answers (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  local_date date NOT NULL,
  verdict text NOT NULL CHECK (verdict IN ('yes','partly','no')),
  note text CHECK (note IS NULL OR char_length(note) BETWEEN 1 AND 280),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, local_date)
);

CREATE TABLE time_machine_usage (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day date NOT NULL,
  generations integer NOT NULL CHECK (generations >= 0),
  PRIMARY KEY (user_id, day)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['time_machine_readings','time_machine_answers','time_machine_usage'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (user_id = app_user_id()) WITH CHECK (user_id = app_user_id())', t || '_owner', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON time_machine_readings, time_machine_answers, time_machine_usage TO pm_app;
GRANT ALL ON time_machine_readings, time_machine_answers, time_machine_usage TO pm_system;
