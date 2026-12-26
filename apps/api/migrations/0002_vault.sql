-- Birth Data Vault: separate schema, separate role (pm_vault). The general app role has no grants here.
CREATE SCHEMA vault;

CREATE TABLE timing_consents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  purpose text NOT NULL DEFAULT 'personal_timing',
  text_version text NOT NULL,
  locale text NOT NULL,
  granted_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
CREATE UNIQUE INDEX timing_consents_open_idx ON timing_consents (user_id) WHERE revoked_at IS NULL;

CREATE TABLE vault.birth_profiles (
  user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  -- Sealed JSON {birth_date, birth_time, place_text, latitude, longitude, timezone}. See src/crypto/envelope.ts.
  inputs_sealed jsonb NOT NULL,
  time_precision text NOT NULL CHECK (time_precision IN ('exact','approximate','unknown')),
  geo_source text NOT NULL CHECK (geo_source IN ('user_entered','unresolved')),
  consent_id uuid NOT NULL REFERENCES public.timing_consents(id),
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE vault.calculation_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  birth_profile_version integer NOT NULL,
  profile_id text NOT NULL,
  ruleset_version text NOT NULL,
  engine_id text,
  engine_version text,
  data_version text,
  instant_utc timestamptz,
  window_local_date date,
  window_tz text,
  settings_hash text NOT NULL,
  idempotency_key text NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (user_id, idempotency_key)
);

CREATE TABLE vault.timing_contexts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  run_id uuid NOT NULL REFERENCES vault.calculation_runs(id) ON DELETE CASCADE,
  window_start timestamptz NOT NULL,
  window_end timestamptz NOT NULL,
  tz_id text NOT NULL,
  themes jsonb NOT NULL,
  expires_at timestamptz
);
