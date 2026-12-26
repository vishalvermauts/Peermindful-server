-- 0018: the weekly review (PM-REV-001). Forward-only. Local and development databases only until the founder approves
-- production migrations.
--
-- weekly_reviews: one row per member and week, the prose as first written so that it stays the same. The day-by-day
-- facts are not copied here: they are read from the member's records each time. content is emptied when a record it was
-- written from is deleted (forget.ts) or the birth data is erased (timing.ts), and is then written again when next opened.
-- weekly_review_answers: the three questions, one set per week; fed into the following week's pages while memory use is
-- allowed. weekly_review_usage: reviews written per member and day (rule 18). Also lets the push scheduler claim the
-- Sunday push. Tenant-scoped (RLS on user_id), all cascade from users (account deletion) and are in the account export.

CREATE TABLE weekly_reviews (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id uuid NOT NULL,
  period_start date NOT NULL,
  period_end date NOT NULL,
  source text NOT NULL CHECK (source IN ('generated','catalogue')),
  content jsonb,
  -- The check-ins the prose was written from.
  evidence_ids uuid[] NOT NULL DEFAULT '{}',
  used_notes boolean NOT NULL DEFAULT false,
  memory_on boolean NOT NULL DEFAULT false,
  logged_days integer NOT NULL CHECK (logged_days >= 0),
  check_in_count integer NOT NULL CHECK (check_in_count >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  written_at timestamptz NOT NULL,
  PRIMARY KEY (user_id, id),
  UNIQUE (user_id, period_start)
);

CREATE TABLE weekly_review_answers (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id uuid NOT NULL,
  period_start date NOT NULL,
  moved text CHECK (moved IS NULL OR char_length(moved) BETWEEN 1 AND 500),
  blocked text CHECK (blocked IS NULL OR char_length(blocked) BETWEEN 1 AND 500),
  goal text CHECK (goal IN ('yes','changed','no')),
  goal_note text CHECK (goal_note IS NULL OR char_length(goal_note) BETWEEN 1 AND 500),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (user_id, period_start),
  UNIQUE (user_id, id)
);

CREATE TABLE weekly_review_usage (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day date NOT NULL,
  generations integer NOT NULL CHECK (generations >= 0),
  PRIMARY KEY (user_id, day)
);

ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_kind_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_kind_check CHECK (kind IN ('morning','evening','weekly'));

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['weekly_reviews','weekly_review_answers','weekly_review_usage'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (user_id = app_user_id()) WITH CHECK (user_id = app_user_id())', t || '_owner', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON weekly_reviews, weekly_review_answers, weekly_review_usage TO pm_app;
GRANT ALL ON weekly_reviews, weekly_review_answers, weekly_review_usage TO pm_system;
