-- Additional schedule attempts coalesced onto one live session. Older rows have no aliases.
ALTER TABLE live_sessions ADD COLUMN IF NOT EXISTS schedule_aliases TEXT[] NOT NULL DEFAULT '{}';
