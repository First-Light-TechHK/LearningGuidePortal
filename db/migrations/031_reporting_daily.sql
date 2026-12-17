-- No backfill. The missing value for pre-existing rows stays false, including
-- when the migration is reapplied. All subsequent inserts are projected.
ALTER TABLE reporting_page_events ADD COLUMN IF NOT EXISTS in_daily BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE reporting_page_events ALTER COLUMN in_daily SET DEFAULT TRUE;
CREATE INDEX IF NOT EXISTS reporting_legacy_time_idx ON reporting_page_events (occurred_at) WHERE NOT in_daily;

-- One row per HK date, visitor and course. NULL course identifies a visit.
-- Keep the visitor dimension to obtain exact multi-day distinct counts.
CREATE TABLE IF NOT EXISTS reporting_daily_visitors (
  hk_day DATE NOT NULL,
  visitor_id UUID NOT NULL,
  course_id TEXT,
  hits BIGINT NOT NULL CHECK (hits > 0),
  UNIQUE NULLS NOT DISTINCT (hk_day, visitor_id, course_id)
);

CREATE OR REPLACE FUNCTION reporting_apply_delta() RETURNS trigger
LANGUAGE plpgsql SET search_path FROM CURRENT AS $delta$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    TRUNCATE reporting_daily_visitors;
    RETURN NULL;
  END IF;
  IF TG_OP IN ('DELETE', 'UPDATE') AND OLD.in_daily THEN
    -- Lock before deciding whether the last reference should be removed.
    PERFORM 1 FROM reporting_daily_visitors
      WHERE hk_day = (OLD.occurred_at AT TIME ZONE 'Asia/Hong_Kong')::date
        AND visitor_id = OLD.visitor_id AND course_id IS NOT DISTINCT FROM OLD.course_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Missing reporting daily row'; END IF;
    DELETE FROM reporting_daily_visitors
      WHERE hk_day = (OLD.occurred_at AT TIME ZONE 'Asia/Hong_Kong')::date AND visitor_id = OLD.visitor_id
        AND course_id IS NOT DISTINCT FROM OLD.course_id AND hits = 1;
    IF NOT FOUND THEN
      UPDATE reporting_daily_visitors SET hits = hits - 1
        WHERE hk_day = (OLD.occurred_at AT TIME ZONE 'Asia/Hong_Kong')::date
          AND visitor_id = OLD.visitor_id AND course_id IS NOT DISTINCT FROM OLD.course_id;
    END IF;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.in_daily THEN
    INSERT INTO reporting_daily_visitors(hk_day, visitor_id, course_id, hits)
      VALUES ((NEW.occurred_at AT TIME ZONE 'Asia/Hong_Kong')::date, NEW.visitor_id, NEW.course_id, 1)
      ON CONFLICT (hk_day, visitor_id, course_id)
      DO UPDATE SET hits = reporting_daily_visitors.hits + 1;
  END IF;
  RETURN NULL;
END
$delta$;

CREATE OR REPLACE TRIGGER reporting_sync_daily
  AFTER INSERT OR DELETE OR UPDATE OF occurred_at, visitor_id, course_id, in_daily ON reporting_page_events
  FOR EACH ROW EXECUTE FUNCTION reporting_apply_delta();
CREATE OR REPLACE TRIGGER reporting_reset_daily AFTER TRUNCATE ON reporting_page_events
  FOR EACH STATEMENT EXECUTE FUNCTION reporting_apply_delta();
