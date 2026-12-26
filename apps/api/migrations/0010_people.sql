-- 0010: People (STEP 3b). Other people the user adds from birth data to see how they tend to work together.
-- Birth inputs are sealed with the same envelope crypto as the user's own (purpose "people.inputs:<person id>", so a sealed
-- value is bound to its row). The name and relationship stay in plain text in the vault schema, which only the vault role
-- reads. Tenant-scoped (RLS on user_id), cascade from users (account deletion), and erased with personal timing (revoking
-- the consent deletes the people's birth data, as it deletes the user's own). Forward-only.

CREATE TABLE vault.people (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  display_name text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 60),
  relationship text NOT NULL CHECK (relationship IN ('partner','friend','family','colleague','other')),
  -- Sealed JSON {birth_date, birth_time, place_text, latitude, longitude, timezone}. See src/crypto/envelope.ts.
  inputs_sealed jsonb NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX people_user_created_idx ON vault.people (user_id, created_at);

ALTER TABLE vault.people ENABLE ROW LEVEL SECURITY;
ALTER TABLE vault.people FORCE ROW LEVEL SECURITY;
CREATE POLICY people_owner ON vault.people USING (user_id = app_user_id()) WITH CHECK (user_id = app_user_id());

-- The general app role has no grants on the vault. The vault role reads and writes; pm_system administers erasure.
GRANT SELECT, INSERT, UPDATE, DELETE ON vault.people TO pm_vault;
GRANT ALL ON vault.people TO pm_system;
