-- Certify identity coverage only after a full save. There is no new ordinal:
-- the base array still decides between multiple matches in the same scope.
ALTER TABLE product_row_state ADD COLUMN IF NOT EXISTS conversation_rows BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS orm_conversation_user_idx ON orm_rows USING hash ((payload->>'userId'))
  WHERE table_name='conversations';

-- Only edits of an existing conversation in its original scope keep the proof.
CREATE OR REPLACE TRIGGER conversation_removed AFTER DELETE ON orm_rows
  FOR EACH ROW WHEN (OLD.table_name='conversations')
  EXECUTE FUNCTION invalidate_product_row_state();
CREATE OR REPLACE TRIGGER conversation_added AFTER INSERT ON orm_rows
  FOR EACH ROW WHEN (NEW.table_name='conversations')
  EXECUTE FUNCTION invalidate_product_row_state();
CREATE OR REPLACE TRIGGER conversation_changed AFTER UPDATE ON orm_rows
  FOR EACH ROW WHEN ((OLD.table_name='conversations' OR NEW.table_name='conversations') AND
    (OLD.table_name<>NEW.table_name OR OLD.id<>NEW.id
     OR NEW.payload->'id' IS DISTINCT FROM to_jsonb(NEW.id)
     OR OLD.payload->'userId' IS DISTINCT FROM NEW.payload->'userId'
     OR OLD.payload->'courseId' IS DISTINCT FROM NEW.payload->'courseId'
     OR OLD.payload->'lessonId' IS DISTINCT FROM NEW.payload->'lessonId'))
  EXECUTE FUNCTION invalidate_product_row_state();

-- Repair cannot certify writes made while a guard was missing.
UPDATE product_row_state SET conversation_rows=FALSE WHERE conversation_rows;
