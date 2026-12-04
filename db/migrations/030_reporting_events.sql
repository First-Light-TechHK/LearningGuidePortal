-- Apply only after the visitor-analytics privacy and retention policy is approved.
CREATE TABLE IF NOT EXISTS reporting_page_events (
  event_id UUID PRIMARY KEY,
  visitor_id UUID NOT NULL,
  student_id TEXT,
  event_type TEXT NOT NULL CHECK (event_type IN ('visit', 'course', 'lesson')),
  course_id TEXT,
  lesson_id TEXT,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((event_type = 'visit' AND course_id IS NULL AND lesson_id IS NULL)
      OR (event_type = 'course' AND course_id IS NOT NULL AND lesson_id IS NULL)
      OR (event_type = 'lesson' AND course_id IS NOT NULL AND lesson_id IS NOT NULL))
);
ALTER TABLE reporting_page_events ADD COLUMN IF NOT EXISTS student_id TEXT;
CREATE INDEX IF NOT EXISTS reporting_page_events_time_idx ON reporting_page_events (occurred_at);
CREATE INDEX IF NOT EXISTS reporting_page_events_course_time_idx ON reporting_page_events (course_id, occurred_at) WHERE course_id IS NOT NULL;
