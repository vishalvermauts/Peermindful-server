-- 0016: "Your nature, in depth" chapters. Forward-only. Local and dev databases only until the founder approves
-- production migrations.
-- One row per member and chapter: the page as shown (model-written and validated, or the authored one), a hash of the
-- inputs it was written from, and the member's Fits or Not me answer. A change of birth details or of an answer about a
-- trait the chapter uses changes the hash, and the chapter is written again when next opened.
--
-- Privacy (rule 05): tenant-scoped (RLS on user_id), cascades from users (account deletion), erased with the birth data
-- (timing.ts) and included in the account export. The chapter key is a plain chapter name, never engine vocabulary.
CREATE TABLE library_chapters (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chapter_id text NOT NULL CHECK (chapter_id ~ '^[a-z]{3,20}$'),
  birth_input_version integer NOT NULL CHECK (birth_input_version > 0),
  inputs_hash text NOT NULL CHECK (char_length(inputs_hash) BETWEEN 8 AND 64),
  source text NOT NULL CHECK (source IN ('generated','catalogue')),
  content jsonb NOT NULL,
  word_count integer NOT NULL CHECK (word_count >= 0),
  verdict text CHECK (verdict IN ('fits','not_me')),
  written_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, chapter_id)
);

ALTER TABLE library_chapters ENABLE ROW LEVEL SECURITY;
ALTER TABLE library_chapters FORCE ROW LEVEL SECURITY;
CREATE POLICY library_chapters_owner ON library_chapters USING (user_id = app_user_id()) WITH CHECK (user_id = app_user_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON library_chapters TO pm_app;
GRANT ALL ON library_chapters TO pm_system;
