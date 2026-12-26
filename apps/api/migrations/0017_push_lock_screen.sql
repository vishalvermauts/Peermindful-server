-- 0017: whether this phone may show the day's line on its lock screen (DEC-037 undecided, so off by default).
-- Forward-only. Local and development only until the founder approves production migrations.
ALTER TABLE push_registrations ADD COLUMN show_line_on_lock_screen boolean NOT NULL DEFAULT false;
