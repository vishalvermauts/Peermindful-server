-- PeerMindful core schema. Forward-only: never edit an applied migration, add a new one.
-- Targets PostgreSQL 16+ with pgvector. Roles are created by infrastructure in managed Postgres;
-- the guarded blocks below only create them when absent (local PGlite / CI).

CREATE EXTENSION IF NOT EXISTS vector;

DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'pm_app') THEN CREATE ROLE pm_app NOLOGIN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'pm_vault') THEN CREATE ROLE pm_vault NOLOGIN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'pm_system') THEN CREATE ROLE pm_system NOLOGIN BYPASSRLS; END IF;
END $$;

-- The authenticated user for the current transaction, set by the API with
--   SELECT set_config('app.user_id', $1, true)   -- true = transaction-local
-- inside a transaction that ran SET LOCAL ROLE pm_app. Unset or empty means "no user": every policy denies.
CREATE FUNCTION app_user_id() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('app.user_id', true), '')::uuid $$;

/* ------------------------------------------------------------- identity */
CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  auth_subject text NOT NULL UNIQUE,
  email_verified_at timestamptz,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE user_profiles (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  display_name text,
  locale text NOT NULL DEFAULT 'en-AU',
  timezone text NOT NULL DEFAULT 'UTC',
  communication_style text NOT NULL DEFAULT 'balanced' CHECK (communication_style IN ('direct','gentle','balanced')),
  priorities text[] NOT NULL DEFAULT '{}',
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE admin_roles (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('internal_tester','founder','support','admin')),
  granted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, role)
);

CREATE TABLE devices (
  id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform text NOT NULL CHECK (platform IN ('web','android','ios')),
  push_token_ref text,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  sync_cursor bigint NOT NULL DEFAULT 0,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, id)
);

/* ------------------------------------------------------------- consents */
CREATE TABLE consent_versions (
  consent_type text NOT NULL,
  version text NOT NULL,
  locale text NOT NULL,
  copy_ref text NOT NULL,
  published_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consent_type, version, locale)
);

-- Append-only history. Current state of a type = its newest row.
CREATE TABLE consents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  consent_type text NOT NULL CHECK (consent_type IN ('personal_timing','analytics','memory_personalisation','voice_recording','marketing_email')),
  version text NOT NULL,
  locale text NOT NULL,
  source text NOT NULL CHECK (source IN ('onboarding','settings')),
  granted boolean NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX consents_user_type_idx ON consents (user_id, consent_type, occurred_at DESC);

/* ---------------------------------------------------- sync infrastructure */
-- Reference-only log: carries no user content, so deleting an entity needs no log scrubbing.
CREATE TABLE sync_changes (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  entity_type text NOT NULL,
  entity_id uuid NOT NULL,
  op text NOT NULL CHECK (op IN ('upsert','delete')),
  version integer NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sync_changes_user_seq_idx ON sync_changes (user_id, seq);

CREATE TABLE entity_tombstones (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  entity_type text NOT NULL,
  entity_id uuid NOT NULL,
  version integer NOT NULL,
  deleted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, entity_type, entity_id)
);

CREATE TABLE sync_mutations (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mutation_id uuid NOT NULL,
  entity_type text NOT NULL,
  entity_id uuid NOT NULL,
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, mutation_id)
);
CREATE INDEX sync_mutations_entity_idx ON sync_mutations (user_id, entity_type, entity_id);

CREATE TABLE idempotency_keys (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key text NOT NULL,
  request_hash text NOT NULL,
  status_code integer NOT NULL,
  response_body jsonb,
  entity_type text,
  entity_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (user_id, key)
);
CREATE INDEX idempotency_keys_entity_idx ON idempotency_keys (user_id, entity_type, entity_id);

/* ---------------------------------------------------------------- goals */
CREATE TABLE goals (
  id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title text NOT NULL,
  reason text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','completed')),
  target_date date,
  priority text NOT NULL DEFAULT 'medium' CHECK (priority IN ('low','medium','high')),
  version integer NOT NULL DEFAULT 1,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, id)
);
CREATE INDEX goals_user_created_idx ON goals (user_id, created_at DESC, id);

CREATE TABLE goal_steps (
  id uuid NOT NULL,
  user_id uuid NOT NULL,
  goal_id uuid NOT NULL,
  title text NOT NULL,
  scheduled_at timestamptz,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','skipped')),
  completed_at timestamptz,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, id),
  FOREIGN KEY (user_id, goal_id) REFERENCES goals (user_id, id) ON DELETE CASCADE
);
CREATE INDEX goal_steps_goal_idx ON goal_steps (user_id, goal_id, created_at, id);

/* --------------------------------------------------------------- memory */
CREATE TABLE memory_items (
  id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type text NOT NULL CHECK (type IN ('profile','goal','episodic','preference','current_state')),
  content text NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','pending_approval','rejected')),
  sensitivity text NOT NULL DEFAULT 'ordinary_personal_reflection' CHECK (sensitivity IN ('ordinary_personal_reflection','sensitive_personal','restricted')),
  source_ids uuid[] NOT NULL DEFAULT '{}',
  confidence real CHECK (confidence BETWEEN 0 AND 1),
  retention_until timestamptz,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, id)
);

CREATE TABLE memory_embeddings (
  user_id uuid NOT NULL,
  memory_id uuid NOT NULL,
  embedding vector(1536) NOT NULL,
  model_version text NOT NULL,
  PRIMARY KEY (user_id, memory_id),
  FOREIGN KEY (user_id, memory_id) REFERENCES memory_items (user_id, id) ON DELETE CASCADE
);

CREATE TABLE pattern_hypotheses (
  id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title text NOT NULL,
  summary text NOT NULL,
  status text NOT NULL DEFAULT 'user_unconfirmed' CHECK (status IN ('user_unconfirmed','confirmed','rejected','expired')),
  confidence real NOT NULL CHECK (confidence BETWEEN 0 AND 1),
  evidence_ids uuid[] NOT NULL DEFAULT '{}',
  first_observed_at timestamptz NOT NULL,
  last_observed_at timestamptz NOT NULL,
  reviewed_at timestamptz,
  review_after timestamptz,
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (user_id, id)
);
CREATE TABLE pattern_feedback (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  pattern_id uuid NOT NULL,
  feedback text NOT NULL CHECK (feedback IN ('confirm','reject','correct')),
  correction_text text,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (user_id, pattern_id) REFERENCES pattern_hypotheses (user_id, id) ON DELETE CASCADE
);

/* ------------------------------------------- conversations and messages */
CREATE TABLE conversations (
  id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title text,
  intent text,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  PRIMARY KEY (user_id, id)
);
-- Message content is sealed with the envelope scheme (field-level) once the messages slice ships (audit 4.3 open point).
CREATE TABLE messages (
  id uuid NOT NULL,
  user_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('user','assistant')),
  content_sealed jsonb NOT NULL,
  attachments jsonb NOT NULL DEFAULT '[]',
  model_route text,
  token_usage jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, id),
  FOREIGN KEY (user_id, conversation_id) REFERENCES conversations (user_id, id) ON DELETE CASCADE
);

CREATE TABLE check_ins (
  id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mood_label text,
  energy_label text,
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  retention_until timestamptz,
  PRIMARY KEY (user_id, id)
);

CREATE TABLE insights (
  id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  insight_type text NOT NULL CHECK (insight_type IN ('daily','weekly_review','monthly_review','pattern')),
  content text NOT NULL,
  evidence_ids uuid[] NOT NULL DEFAULT '{}',
  timing_context_id uuid,
  generation_version text NOT NULL,
  local_date date NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  PRIMARY KEY (user_id, id)
);
CREATE TABLE reviews (
  id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  period text NOT NULL CHECK (period IN ('weekly','monthly')),
  period_start date NOT NULL,
  period_end date NOT NULL,
  summary text NOT NULL,
  highlights jsonb NOT NULL DEFAULT '[]',
  generation_version text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, id)
);

/* --------------------------------------------------------------- audio */
CREATE TABLE audio_scripts (
  id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  intent text NOT NULL,
  script_sealed jsonb NOT NULL,
  context_ids uuid[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, id)
);
CREATE TABLE audio_sessions (
  id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  script_id uuid,
  kind text NOT NULL CHECK (kind IN ('reflection','calm_session','ambient')),
  provider text,
  voice_id text,
  ambience_id text,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','generating','ready','failed','deleted')),
  duration_seconds integer,
  object_key text,
  retention_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, id)
);
CREATE TABLE voice_sessions (
  id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  seconds_used integer,
  PRIMARY KEY (user_id, id)
);
CREATE TABLE transcripts (
  id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  voice_session_id uuid,
  audio_session_id uuid,
  segments_sealed jsonb NOT NULL,
  retention_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, id)
);

/* ------------------------------------------------------------- library */
CREATE TABLE library_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('practice','audio','article')),
  title text NOT NULL,
  summary text NOT NULL,
  duration_minutes integer,
  published boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE library_progress (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id uuid NOT NULL REFERENCES library_items(id) ON DELETE CASCADE,
  state text NOT NULL CHECK (state IN ('in_progress','completed')),
  percent integer NOT NULL CHECK (percent BETWEEN 0 AND 100),
  version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, item_id)
);

/* ------------------------------------------------ reminders, notifications */
CREATE TABLE reminders (
  id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('check_in','goal_step','practice','review')),
  local_time text NOT NULL,
  days_of_week smallint[] NOT NULL,
  timezone text NOT NULL,
  target_id uuid,
  enabled boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (user_id, id)
);
CREATE TABLE notification_preferences (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  push_enabled boolean NOT NULL DEFAULT false,
  quiet_hours jsonb,
  daily_insight boolean NOT NULL DEFAULT false,
  reminders boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE relationships (
  id uuid NOT NULL,
  owner_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label text NOT NULL,
  invited_user_id uuid,
  consent_state text NOT NULL DEFAULT 'private' CHECK (consent_state IN ('private','invited','shared')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_user_id, id)
);

/* ----------------------------------------- entitlements, usage, billing */
CREATE TABLE subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform text NOT NULL CHECK (platform IN ('stripe','google_play')),
  product_id text NOT NULL,
  state text NOT NULL,
  renewal_at timestamptz,
  store_transaction_id text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (platform, store_transaction_id)
);
-- Quota consumption ledger: append-only, one row per billable unit batch (rule 18).
CREATE TABLE entitlement_quota_ledger (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  quota_key text NOT NULL,
  units integer NOT NULL,
  reference_id uuid,
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX quota_ledger_idx ON entitlement_quota_ledger (user_id, quota_key, occurred_at);
CREATE TABLE usage_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event_type text NOT NULL,
  units numeric NOT NULL,
  cost_estimate_micros bigint,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE feature_flags (
  key text PRIMARY KEY,
  enabled boolean NOT NULL DEFAULT false,
  description text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

/* ----------------------------- audit, deletion and export (outlive users) */
-- No FK to users: audit trail and deletion proofs must survive erasure. They carry ids and actions only.
CREATE TABLE audit_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_id uuid,
  user_id uuid,
  action text NOT NULL,
  object_type text,
  object_id uuid,
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE deletion_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  auth_subject_hash text NOT NULL,
  status text NOT NULL CHECK (status IN ('in_progress','completed')),
  requested_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX deletion_requests_subject_idx ON deletion_requests (auth_subject_hash);
-- Per-store erasure progress for a request (architecture doc section 5).
CREATE TABLE deletion_tombstones (
  deletion_request_id uuid NOT NULL REFERENCES deletion_requests(id) ON DELETE CASCADE,
  store text NOT NULL,
  status text NOT NULL CHECK (status IN ('completed','pending','not_applicable')),
  completed_at timestamptz,
  PRIMARY KEY (deletion_request_id, store)
);
CREATE TABLE export_jobs (
  id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('queued','building','ready','failed','expired')),
  object_key text,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, id)
);

/* ----------------------------------------------- engine lab (internal) */
CREATE TABLE engine_lab_ratings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rater_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subject_user_id uuid,
  rating_date date NOT NULL,
  profile_id text NOT NULL,
  insight_draft_id uuid NOT NULL,
  scores jsonb NOT NULL,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now()
);
