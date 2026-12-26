-- 0019: "Report this" on AI-written text (Google Play AI-generated content policy). Forward-only. Local and development
-- databases only until the founder approves production migrations.
--
-- content_reports: what was reported (type and id, never a copy of the text), the reason and an optional note, sealed
-- with the envelope scheme. Tenant-scoped, exported with the account and removed with it (cascade from users).
-- messages.hidden_at: a Companion reply the member reported and asked to hide. It is left out of the conversation and
-- kept for the export and for whoever reads the report.

CREATE TABLE content_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content_type text NOT NULL CHECK (content_type IN ('daily_page','chapter','time_travel','weekly_review','person_dynamics','nature_essay','echo','outlook','companion_reply')),
  content_id text NOT NULL CHECK (char_length(content_id) BETWEEN 1 AND 128),
  reason text NOT NULL CHECK (reason IN ('offensive_or_harmful','wrong_or_misleading','not_about_me','other')),
  note_sealed jsonb,
  hidden boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX content_reports_user_idx ON content_reports (user_id, created_at);

ALTER TABLE content_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE content_reports FORCE ROW LEVEL SECURITY;
CREATE POLICY content_reports_owner ON content_reports USING (user_id = app_user_id()) WITH CHECK (user_id = app_user_id());
GRANT SELECT, INSERT ON content_reports TO pm_app;
GRANT ALL ON content_reports TO pm_system;

ALTER TABLE messages ADD COLUMN hidden_at timestamptz;
