-- Domain migration 043. Apply after orm_rows exists. The aggregate readers
-- still see the same compatibility fields on the parent study record.
CREATE TABLE IF NOT EXISTS lesson_bookmark_slots (
  record_table text GENERATED ALWAYS AS ('studyRecords'::text) STORED,
  record_id text NOT NULL CHECK (octet_length(record_id) <= 1024),
  language text NOT NULL CHECK (octet_length(language) <= 255),
  lesson_id text NOT NULL CHECK (octet_length(lesson_id) <= 1024),
  mode text NOT NULL CHECK (mode IN ('text', 'video')),
  revision bigint NOT NULL CHECK (revision BETWEEN 0 AND 9007199254740991),
  bookmark jsonb NOT NULL CHECK (
    jsonb_typeof(bookmark) = 'object'
    AND bookmark->'mode' IS NOT DISTINCT FROM to_jsonb(mode)
    AND bookmark->'revision' IS NOT DISTINCT FROM to_jsonb(revision)
  ),
  PRIMARY KEY (record_id, language, lesson_id, mode),
  FOREIGN KEY (record_table, record_id) REFERENCES orm_rows(table_name, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS lesson_bookmark_slots_lesson_idx ON lesson_bookmark_slots (record_id, lesson_id);

-- Older positional maps lacked a language key, which must be resolved against
-- the published lesson. Leave those records on the application fallback.
CREATE OR REPLACE FUNCTION lesson_bookmark_slots_from(doc jsonb)
RETURNS TABLE(language text, lesson_id text, mode text, revision bigint, bookmark jsonb)
LANGUAGE sql IMMUTABLE AS $$
  SELECT track.key, lesson.key, slot.key, v.revision::bigint, slot.value
  FROM jsonb_each(CASE WHEN jsonb_typeof(doc->'lessonBookmarksByLanguage') = 'object'
    THEN doc->'lessonBookmarksByLanguage' ELSE '{}'::jsonb END) track
  CROSS JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(track.value) = 'object'
    THEN track.value ELSE '{}'::jsonb END) lesson
  CROSS JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(lesson.value) = 'object'
    THEN lesson.value ELSE '{}'::jsonb END) slot
  CROSS JOIN LATERAL (SELECT CASE WHEN jsonb_typeof(slot.value->'revision') = 'number'
    THEN (slot.value->'revision')::numeric END AS revision) v
  WHERE slot.key IN ('text', 'video') AND slot.value->'mode' = to_jsonb(slot.key)
    AND v.revision BETWEEN 0 AND 9007199254740991 AND v.revision = trunc(v.revision)
$$;

-- Keep the older writers and rollback path readable. An unrelated progress or
-- summary update bypasses the trigger work, and an unchanged slot retains xmin.
CREATE OR REPLACE FUNCTION sync_lesson_bookmark_slots()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.payload->'lessonBookmarksByLanguage'
      IS NOT DISTINCT FROM NEW.payload->'lessonBookmarksByLanguage' THEN
    RETURN NULL;
  END IF;
  IF octet_length(NEW.id) > 1024 THEN RETURN NULL; END IF;
  WITH desired AS MATERIALIZED (
    SELECT * FROM lesson_bookmark_slots_from(NEW.payload)
    WHERE octet_length(language) <= 255 AND octet_length(lesson_id) <= 1024
  ), removed AS (
    DELETE FROM lesson_bookmark_slots slot
    WHERE slot.record_id = NEW.id AND NOT EXISTS (
      SELECT FROM desired WHERE desired.language = slot.language AND desired.lesson_id = slot.lesson_id AND desired.mode = slot.mode
    )
  )
  INSERT INTO lesson_bookmark_slots (record_id, language, lesson_id, mode, revision, bookmark)
  SELECT NEW.id, desired.language, desired.lesson_id, desired.mode, desired.revision, desired.bookmark FROM desired
  WHERE NOT EXISTS (
    SELECT FROM lesson_bookmark_slots current
    WHERE current.record_id = NEW.id AND current.language = desired.language AND current.lesson_id = desired.lesson_id
      AND current.mode = desired.mode AND current.bookmark = desired.bookmark
  )
  ON CONFLICT (record_id, language, lesson_id, mode) DO UPDATE
  SET revision = EXCLUDED.revision, bookmark = EXCLUDED.bookmark
  WHERE lesson_bookmark_slots.bookmark IS DISTINCT FROM EXCLUDED.bookmark;
  RETURN NULL;
END
$$;
CREATE OR REPLACE TRIGGER sync_lesson_bookmark_slots
AFTER INSERT OR UPDATE OF payload ON orm_rows FOR EACH ROW WHEN (NEW.table_name = 'studyRecords')
EXECUTE FUNCTION sync_lesson_bookmark_slots();

INSERT INTO lesson_bookmark_slots (record_id, language, lesson_id, mode, revision, bookmark)
SELECT r.id, slot.language, slot.lesson_id, slot.mode, slot.revision, slot.bookmark
FROM orm_rows r CROSS JOIN LATERAL lesson_bookmark_slots_from(r.payload) slot
WHERE r.table_name = 'studyRecords' AND octet_length(r.id) <= 1024
  AND octet_length(slot.language) <= 255 AND octet_length(slot.lesson_id) <= 1024
ON CONFLICT (record_id, language, lesson_id, mode) DO UPDATE
SET revision = EXCLUDED.revision, bookmark = EXCLUDED.bookmark
WHERE lesson_bookmark_slots.bookmark IS DISTINCT FROM EXCLUDED.bookmark;
