-- 0009: nature feedback (KI-041) and "did today fit?" (A51). Forward-only.
-- Both tables are tenant-scoped (RLS on user_id), cascade from users (account deletion) and are erased with birth data
-- (nature feedback: eraseTimingData and birth-data correction; insight fit: with the insight, via insights cascade).

/* ----------------------------------------------------------- nature feedback */
-- One answer per user, nature theme and birth-input version. A new birth-input version drops these rows on correction,
-- so the version is part of the key only to keep an answer from applying to inputs it was not given for.
CREATE TABLE nature_feedback (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  theme_id text NOT NULL CHECK (theme_id ~ '^nt_[0-9a-f]{10}$'),
  birth_input_version integer NOT NULL CHECK (birth_input_version > 0),
  verdict text NOT NULL CHECK (verdict IN ('fits','not_me')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, theme_id, birth_input_version)
);

/* ---------------------------------------------------------------- insight fit */
-- "Did today fit?" for one insight. The answer can be changed (the row is replaced). The note is free text: it is
-- never returned to another user and is used only as a count-level summary (see insight-fit.ts).
CREATE TABLE insight_fit (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  insight_id uuid NOT NULL,
  verdict text NOT NULL CHECK (verdict IN ('yes','partly','no')),
  note text CHECK (note IS NULL OR char_length(note) BETWEEN 1 AND 280),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, insight_id),
  FOREIGN KEY (user_id, insight_id) REFERENCES insights (user_id, id) ON DELETE CASCADE
);
CREATE INDEX insight_fit_recent_idx ON insight_fit (user_id, updated_at DESC);

/* ------------------------------------------------------------ RLS and grants */
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['nature_feedback','insight_fit'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (user_id = app_user_id()) WITH CHECK (user_id = app_user_id())', t || '_owner', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON nature_feedback, insight_fit TO pm_app;
GRANT ALL ON nature_feedback, insight_fit TO pm_system;
