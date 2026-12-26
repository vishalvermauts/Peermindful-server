-- 0015: Contact us messages and account deletion requests from the public web page (A66). Forward-only. Local and dev only
-- until the founder approves production migrations.

-- Messages a signed-in person sends us. The text and the reply address are sealed with the envelope scheme (rule 05).
-- Tenant-scoped, exported with the account and removed with it (cascade from users).
CREATE TABLE contact_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  topic text NOT NULL CHECK (topic IN ('help','problem','privacy','account','feedback','other')),
  message_sealed jsonb NOT NULL,
  reply_email_sealed jsonb,
  app_version text NOT NULL CHECK (char_length(app_version) BETWEEN 1 AND 40),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX contact_messages_user_idx ON contact_messages (user_id, created_at);

ALTER TABLE contact_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE contact_messages FORCE ROW LEVEL SECURITY;
CREATE POLICY contact_messages_owner ON contact_messages USING (user_id = app_user_id()) WITH CHECK (user_id = app_user_id());
GRANT SELECT, INSERT ON contact_messages TO pm_app;
GRANT ALL ON contact_messages TO pm_system;

-- A request typed into /account/delete. It is not verified and not linked to an account: a person checks it and acts.
-- Only pm_system may touch it.
CREATE TABLE web_deletion_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL CHECK (char_length(email) BETWEEN 3 AND 254),
  requested_at timestamptz NOT NULL DEFAULT now(),
  handled_at timestamptz
);
CREATE INDEX web_deletion_requests_email_idx ON web_deletion_requests (email, requested_at);
GRANT ALL ON web_deletion_requests TO pm_system;
