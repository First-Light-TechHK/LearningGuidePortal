-- Apply as one transaction after 043 and study/066_study_business_keys.sql.
-- Validation is immediate. If an old slot has no unambiguous normalized
-- owner the old foreign key and all existing data survive a rollback.
SELECT pg_advisory_xact_lock(719301, 1);
LOCK TABLE orm_rows IN SHARE ROW EXCLUSIVE MODE;

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_constraint
    WHERE conrelid='lesson_bookmark_slots'::regclass AND confrelid='study_record_keys'::regclass
      AND conname='lesson_bookmark_slots_record_owner_fkey' AND convalidated) THEN
    ALTER TABLE lesson_bookmark_slots DROP CONSTRAINT IF EXISTS lesson_bookmark_slots_record_table_record_id_fkey;
    ALTER TABLE lesson_bookmark_slots ADD CONSTRAINT lesson_bookmark_slots_record_owner_fkey
      FOREIGN KEY (record_id) REFERENCES study_record_keys(record_id) ON DELETE CASCADE;
  END IF;
END
$$;

-- An old writer can still save an unindexed compatibility record. If its
-- owner is repaired later, project the existing maps into the new parent.
CREATE OR REPLACE FUNCTION write_indexed_bookmark_slot() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- Only the compatibility projection can skip a non-indexable parent.
  -- Explicit slot writes must still satisfy the foreign key.
  IF pg_trigger_depth() > 1 AND NOT EXISTS (SELECT FROM study_record_keys WHERE record_id=NEW.record_id) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END
$$;

CREATE OR REPLACE TRIGGER bookmark_slot_needs_owner BEFORE INSERT ON lesson_bookmark_slots
  FOR EACH ROW EXECUTE FUNCTION write_indexed_bookmark_slot();

CREATE OR REPLACE FUNCTION sync_repaired_study_owner_bookmarks() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO lesson_bookmark_slots (record_id, language, lesson_id, mode, revision, bookmark)
  SELECT NEW.record_id, slot.language, slot.lesson_id, slot.mode, slot.revision, slot.bookmark
  FROM orm_rows AS r CROSS JOIN LATERAL lesson_bookmark_slots_from(r.payload) AS slot
  WHERE r.table_name='studyRecords' AND r.id=NEW.record_id
    AND octet_length(slot.language)<=255 AND octet_length(slot.lesson_id)<=1024
  ON CONFLICT (record_id, language, lesson_id, mode) DO UPDATE
    SET revision=EXCLUDED.revision, bookmark=EXCLUDED.bookmark
    WHERE lesson_bookmark_slots.bookmark IS DISTINCT FROM EXCLUDED.bookmark;
  RETURN NULL;
END
$$;

CREATE OR REPLACE TRIGGER study_owner_bookmark_slots AFTER INSERT ON study_record_keys
  FOR EACH ROW EXECUTE FUNCTION sync_repaired_study_owner_bookmarks();
