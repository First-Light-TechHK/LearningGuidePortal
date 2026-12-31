-- Historical writers invalidate this proof when they replace product.json.
-- They never certify the mirror until an upgraded full write has rechecked it.
ALTER TABLE product_row_state ADD COLUMN IF NOT EXISTS reset_rows BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS orm_reset_user_idx ON orm_rows USING hash ((payload->>'userId'))
  WHERE table_name='passwordResetTokens';
CREATE INDEX IF NOT EXISTS orm_reset_hash_idx ON orm_rows USING hash ((payload->>'tokenHash'))
  WHERE table_name='passwordResetTokens';

-- A deleted overlay can expose the older payload in product.json.
CREATE OR REPLACE TRIGGER reset_token_removed AFTER DELETE ON orm_rows
  FOR EACH ROW WHEN (OLD.table_name='passwordResetTokens')
  EXECUTE FUNCTION invalidate_product_row_state();
CREATE OR REPLACE TRIGGER reset_token_added AFTER INSERT ON orm_rows
  FOR EACH ROW WHEN (NEW.table_name='passwordResetTokens' AND
    (NEW.payload->'id' IS DISTINCT FROM to_jsonb(NEW.id) OR NEW.study_position IS NULL))
  EXECUTE FUNCTION invalidate_product_row_state();
CREATE OR REPLACE TRIGGER reset_token_changed AFTER UPDATE ON orm_rows
  FOR EACH ROW WHEN (
    (OLD.table_name='passwordResetTokens' AND (OLD.id<>NEW.id OR OLD.table_name<>NEW.table_name))
    OR (NEW.table_name='passwordResetTokens' AND (NEW.payload->'id' IS DISTINCT FROM to_jsonb(NEW.id) OR NEW.study_position IS NULL)))
  EXECUTE FUNCTION invalidate_product_row_state();

-- A repaired trigger cannot attest to mutations during the gap. Other
-- collections' existing proofs are independent and remain untouched.
UPDATE product_row_state SET reset_rows=FALSE WHERE reset_rows;
