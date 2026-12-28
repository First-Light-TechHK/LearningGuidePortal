-- Generations belong to an existing logical row, never to a clock or a client.
-- Existing memberships keep their provider identity. Untagged plans predate 040.
ALTER TABLE study_group_memberships ADD COLUMN IF NOT EXISTS room_generation INTEGER NOT NULL DEFAULT 0;
ALTER TABLE study_group_attendance_intents ADD COLUMN IF NOT EXISTS plan_generation INTEGER NOT NULL DEFAULT 0;
