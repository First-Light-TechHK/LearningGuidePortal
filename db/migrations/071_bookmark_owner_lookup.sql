-- Preserve 067's repair path, including old records that only acquire an
-- owner later. The parent id uses the database default collation while
-- study_record_keys.record_id uses "C". Match both so the primary key
-- narrows the lookup and the exact owner check still applies.
SELECT pg_advisory_xact_lock(719301, 1);

CREATE OR REPLACE FUNCTION sync_repaired_study_owner_bookmarks_v2() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO lesson_bookmark_slots (record_id, language, lesson_id, mode, revision, bookmark)
  SELECT NEW.record_id, slot.language, slot.lesson_id, slot.mode, slot.revision, slot.bookmark
  FROM orm_rows AS r CROSS JOIN LATERAL lesson_bookmark_slots_from(r.payload) AS slot
  WHERE r.table_name='studyRecords' AND r.id=NEW.record_id COLLATE "default"
    AND r.id=NEW.record_id COLLATE "C"
    AND octet_length(slot.language)<=255 AND octet_length(slot.lesson_id)<=1024
  ON CONFLICT (record_id, language, lesson_id, mode) DO UPDATE
    SET revision=EXCLUDED.revision, bookmark=EXCLUDED.bookmark
    WHERE lesson_bookmark_slots.bookmark IS DISTINCT FROM EXCLUDED.bookmark;
  RETURN NULL;
END
$$;

CREATE OR REPLACE TRIGGER study_owner_bookmark_slots AFTER INSERT ON study_record_keys
  FOR EACH ROW EXECUTE FUNCTION sync_repaired_study_owner_bookmarks_v2();
