-- Existing sessions have no pending work. The due/lease timestamp is in UTC ISO format.
ALTER TABLE live_sessions ADD COLUMN IF NOT EXISTS pending_reschedule JSONB;
CREATE INDEX IF NOT EXISTS live_sessions_pending_reschedule_idx
  ON live_sessions ((pending_reschedule->>'availableAt'), id) WHERE pending_reschedule IS NOT NULL;
