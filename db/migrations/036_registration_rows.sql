-- A verified full snapshot is the only authority for the newest-first token
-- list. Older writers publish the default false after changing app_files.
ALTER TABLE product_row_state ADD COLUMN IF NOT EXISTS registration_rows BOOLEAN NOT NULL DEFAULT FALSE;
CREATE SEQUENCE IF NOT EXISTS registration_position;
CREATE INDEX IF NOT EXISTS orm_verification_user_idx ON orm_rows USING hash ((payload->>'userId'))
  WHERE table_name='verificationTokens';
CREATE INDEX IF NOT EXISTS orm_verification_hash_idx ON orm_rows USING hash ((payload->>'tokenHash'))
  WHERE table_name='verificationTokens';
CREATE INDEX IF NOT EXISTS orm_notifications_position_idx ON orm_rows (study_position)
  WHERE table_name='notifications';

-- Deleting a row could expose an older token in the base document.
CREATE OR REPLACE TRIGGER registration_token_removed AFTER DELETE ON orm_rows
  FOR EACH ROW WHEN (OLD.table_name='verificationTokens')
  EXECUTE FUNCTION invalidate_product_row_state();
CREATE OR REPLACE TRIGGER registration_token_added AFTER INSERT ON orm_rows
  FOR EACH ROW WHEN (NEW.table_name='verificationTokens' AND
    (NEW.payload->'id' IS DISTINCT FROM to_jsonb(NEW.id) OR NEW.study_position IS NULL))
  EXECUTE FUNCTION invalidate_product_row_state();
CREATE OR REPLACE TRIGGER registration_token_changed AFTER UPDATE ON orm_rows
  FOR EACH ROW WHEN (
    (OLD.table_name='verificationTokens' AND (OLD.id<>NEW.id OR OLD.table_name<>NEW.table_name))
    OR (NEW.table_name='verificationTokens' AND (NEW.payload->'id' IS DISTINCT FROM to_jsonb(NEW.id) OR NEW.study_position IS NULL)))
  EXECUTE FUNCTION invalidate_product_row_state();
