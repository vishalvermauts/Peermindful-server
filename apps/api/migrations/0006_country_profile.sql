-- 0006: country on the user profile (DEC-066). Forward-only.
-- Nullable: accounts created before this migration have no country until the client prompts for it. New sign-ups are
-- expected to send it with the first profile update. Stored as upper-case ISO 3166-1 alpha-2; the API validates it
-- against a static list, the CHECK is only a shape guard.
ALTER TABLE user_profiles ADD COLUMN country text CHECK (country ~ '^[A-Z]{2}$');
