-- Learner reads filter one collection before ordering its records. Keep the
-- shared owner index for other collections and the position index for scans.
CREATE INDEX IF NOT EXISTS orm_study_record_owner_idx ON orm_rows USING hash ((payload->>'userId'))
  WHERE table_name='studyRecords';
