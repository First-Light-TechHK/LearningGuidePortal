-- Apply as one transaction after 034 and 042. Normalized keys are backed
-- by current rows, so older writers and rollback readers see the same history.
SELECT pg_advisory_xact_lock(719301, 1);
LOCK TABLE orm_rows IN SHARE ROW EXCLUSIVE MODE;

CREATE OR REPLACE FUNCTION study_indexable_key(value text) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT octet_length(value) BETWEEN 1 AND 1024
$$;

CREATE TABLE IF NOT EXISTS study_record_keys (
  record_id text COLLATE "C" PRIMARY KEY CHECK (study_indexable_key(record_id)),
  user_id text COLLATE "C" NOT NULL CHECK (study_indexable_key(user_id)),
  course_id text COLLATE "C" NOT NULL CHECK (study_indexable_key(course_id)),
  UNIQUE (user_id, course_id)
);

-- An ambiguous existing business key must stop activation. Keep the old
-- version readable and do not pick a winner or delete legacy history.
INSERT INTO study_record_keys (record_id, user_id, course_id)
SELECT id, payload->>'userId', payload->>'courseId'
FROM orm_rows
WHERE table_name='studyRecords' AND payload->'id'=to_jsonb(id)
  AND jsonb_typeof(payload->'userId')='string' AND jsonb_typeof(payload->'courseId')='string'
  AND study_indexable_key(id) AND study_indexable_key(payload->>'userId') AND study_indexable_key(payload->>'courseId')
ON CONFLICT (record_id) DO UPDATE SET user_id=EXCLUDED.user_id, course_id=EXCLUDED.course_id
WHERE (study_record_keys.user_id, study_record_keys.course_id) IS DISTINCT FROM (EXCLUDED.user_id, EXCLUDED.course_id);

CREATE UNIQUE INDEX IF NOT EXISTS orm_study_event_business_key
  ON orm_rows (((payload->>'userId') COLLATE "C"), ((payload->>'clientEventId') COLLATE "C"))
  WHERE table_name='studyEvents'
    AND jsonb_typeof(payload->'userId')='string' AND jsonb_typeof(payload->'clientEventId')='string'
    AND study_indexable_key(payload->>'userId') AND study_indexable_key(payload->>'clientEventId');

CREATE INDEX IF NOT EXISTS orm_study_record_position_idx ON orm_rows (study_position)
  WHERE table_name='studyRecords';

CREATE OR REPLACE FUNCTION project_study_record_key() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.table_name='studyRecords'
    AND (TG_OP='DELETE' OR NEW.table_name <> 'studyRecords' OR NEW.id IS DISTINCT FROM OLD.id) THEN
    DELETE FROM study_record_keys WHERE record_id=OLD.id;
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.table_name='studyRecords' THEN
    IF NEW.payload->'id'=to_jsonb(NEW.id)
      AND jsonb_typeof(NEW.payload->'userId')='string' AND jsonb_typeof(NEW.payload->'courseId')='string'
      AND study_indexable_key(NEW.id) AND study_indexable_key(NEW.payload->>'userId')
      AND study_indexable_key(NEW.payload->>'courseId') THEN
      INSERT INTO study_record_keys(record_id,user_id,course_id)
      VALUES(NEW.id, NEW.payload->>'userId', NEW.payload->>'courseId')
      ON CONFLICT (record_id) DO UPDATE SET user_id=EXCLUDED.user_id, course_id=EXCLUDED.course_id
      WHERE (study_record_keys.user_id, study_record_keys.course_id)
        IS DISTINCT FROM (EXCLUDED.user_id, EXCLUDED.course_id);
    ELSIF EXISTS (SELECT FROM study_record_keys WHERE record_id=NEW.id) THEN
      RAISE EXCEPTION 'Invalid owner for indexed study record' USING ERRCODE='check_violation';
    END IF;
  END IF;
  RETURN NULL;
END
$$;

CREATE OR REPLACE TRIGGER study_record_key_insert
  AFTER INSERT ON orm_rows FOR EACH ROW WHEN (NEW.table_name='studyRecords')
  EXECUTE FUNCTION project_study_record_key();
CREATE OR REPLACE TRIGGER study_record_key_update
  AFTER UPDATE OF payload, table_name, id ON orm_rows FOR EACH ROW
  WHEN ((OLD.table_name='studyRecords' OR NEW.table_name='studyRecords')
    AND (OLD.table_name, OLD.id, OLD.payload->'id', OLD.payload->'userId', OLD.payload->'courseId')
    IS DISTINCT FROM (NEW.table_name, NEW.id, NEW.payload->'id', NEW.payload->'userId', NEW.payload->'courseId'))
  EXECUTE FUNCTION project_study_record_key();
CREATE OR REPLACE TRIGGER study_record_key_delete
  AFTER DELETE ON orm_rows FOR EACH ROW WHEN (OLD.table_name='studyRecords')
  EXECUTE FUNCTION project_study_record_key();
