-- 0020: deleting a conversation erases the notes on reports about its replies (KI-127). Forward-only. Local and
-- development databases only until the founder approves production migrations. The app role may change the note only.

GRANT UPDATE (note_sealed) ON content_reports TO pm_app;
