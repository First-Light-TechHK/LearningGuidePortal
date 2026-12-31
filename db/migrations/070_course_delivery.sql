-- The origin is pinned once per environment. Operations are durable, including
-- a cancellation received before its matching restriction.
CREATE TABLE IF NOT EXISTS course_delivery_origin (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  source text UNIQUE NOT NULL,
  ready boolean NOT NULL DEFAULT false
);
CREATE TABLE IF NOT EXISTS course_delivery_operation (
  id uuid PRIMARY KEY,
  source text NOT NULL REFERENCES course_delivery_origin(source),
  targets jsonb NOT NULL CHECK (jsonb_typeof(targets)='array'),
  phase text NOT NULL CHECK (phase IN ('restrict','apply','cancel','ready')),
  digest text NOT NULL CHECK (length(digest)=64),
  changed_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS course_delivery_version (
  course_id text NOT NULL,
  revision bigint NOT NULL CHECK (revision>0),
  operation_id uuid NOT NULL REFERENCES course_delivery_operation(id),
  publication text,
  visibility text NOT NULL CHECK (visibility IN ('ONLINE','HIDDEN','OFFLINE')),
  trial_enabled boolean NOT NULL,
  detail jsonb,
  PRIMARY KEY (course_id, revision),
  UNIQUE (operation_id,course_id),
  CHECK ((visibility='OFFLINE' AND publication IS NULL AND detail IS NULL AND NOT trial_enabled)
    OR (visibility<>'OFFLINE' AND publication IS NOT NULL AND detail IS NOT NULL
        AND (detail->>'id') IS NOT DISTINCT FROM course_id
        AND (detail->>'publishedVersionId') IS NOT DISTINCT FROM publication))
);
CREATE TABLE IF NOT EXISTS course_delivery_current (
  course_id text PRIMARY KEY,
  portal_id text UNIQUE,
  revision bigint,
  pending uuid REFERENCES course_delivery_operation(id),
  previously_unavailable boolean NOT NULL DEFAULT false,
  FOREIGN KEY (course_id,revision) REFERENCES course_delivery_version(course_id,revision)
);
-- This is checked only at boot to detect a stale partial restore of the learner view.
ALTER TABLE course_delivery_current ADD COLUMN IF NOT EXISTS mirror_digest bytea;
CREATE UNIQUE INDEX IF NOT EXISTS course_delivery_one_activation ON course_delivery_operation(source) WHERE phase='ready';
CREATE INDEX IF NOT EXISTS course_delivery_pending_idx ON course_delivery_current(pending) WHERE pending IS NOT NULL;
-- A stale aggregate save or an old poller cannot change a managed course.
-- The read model is written in the same transaction as its revision.
CREATE OR REPLACE FUNCTION protect_course_delivery() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE managed boolean;
BEGIN
  IF current_setting('learningguide.delivery_operation',true) IS DISTINCT FROM 'active'
     AND (
       (TG_OP <> 'INSERT' AND OLD.payload->>'origin'='admin')
       OR (TG_OP <> 'DELETE' AND NEW.payload->>'origin'='admin')
     ) AND (TG_OP <> 'UPDATE' OR OLD.payload IS DISTINCT FROM NEW.payload OR OLD.id IS DISTINCT FROM NEW.id OR OLD.table_name IS DISTINCT FROM NEW.table_name) THEN
    -- A qualified UPDATE can run on a connection with a different search_path.
    EXECUTE format('SELECT EXISTS (SELECT FROM %I.course_delivery_origin)', TG_TABLE_SCHEMA) INTO managed;
    IF managed THEN
      RAISE EXCEPTION 'Admin course must change through the course delivery protocol';
    END IF;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS guard_delivery_insert ON orm_rows;
CREATE TRIGGER guard_delivery_insert AFTER INSERT ON orm_rows
 FOR EACH ROW WHEN (NEW.table_name='courses' AND NEW.payload->>'origin'='admin') EXECUTE FUNCTION protect_course_delivery();
DROP TRIGGER IF EXISTS guard_delivery_update ON orm_rows;
CREATE TRIGGER guard_delivery_update BEFORE UPDATE ON orm_rows
 FOR EACH ROW WHEN (OLD.table_name='courses' OR NEW.table_name='courses') EXECUTE FUNCTION protect_course_delivery();
DROP TRIGGER IF EXISTS guard_delivery_delete ON orm_rows;
CREATE TRIGGER guard_delivery_delete BEFORE DELETE ON orm_rows
 FOR EACH ROW WHEN (OLD.table_name='courses' AND OLD.payload->>'origin'='admin') EXECUTE FUNCTION protect_course_delivery();
