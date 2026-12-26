-- DEC-044 (2026-12-20): allow hybrid_western_vedic_v0 (Western tropical baseline + Vedic Dasha/Moon timing
-- layer when exact birth time + birthplace are provided) in Engine Lab settings and drafts.
ALTER TABLE engine_lab_settings DROP CONSTRAINT IF EXISTS engine_lab_settings_active_profile_check;
ALTER TABLE engine_lab_settings
  ADD CONSTRAINT engine_lab_settings_active_profile_check
  CHECK (active_profile IN ('western_tropical_v0','vedic_sidereal_v0','hybrid_western_vedic_v0'));

ALTER TABLE engine_lab_drafts DROP CONSTRAINT IF EXISTS engine_lab_drafts_profile_id_check;
ALTER TABLE engine_lab_drafts
  ADD CONSTRAINT engine_lab_drafts_profile_id_check
  CHECK (profile_id IN ('western_tropical_v0','vedic_sidereal_v0','hybrid_western_vedic_v0'));
