-- Prepend to notificationLog without scanning every existing audit record.
-- Retain the index on application rollback. It imposes no uniqueness rule.
CREATE INDEX IF NOT EXISTS orm_notification_log_position_idx ON orm_rows (study_position)
  WHERE table_name='notificationLog';
