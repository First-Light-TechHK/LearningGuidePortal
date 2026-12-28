-- Only a complete aggregate write can certify that these ORM rows cover the
-- snapshot. A missing row always sends the reader back to legacy hydration.
CREATE TABLE IF NOT EXISTS product_row_state (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  catalogue JSONB
);
-- Older writers must not certify coverage or ordering for the new collections.
ALTER TABLE product_row_state ADD COLUMN IF NOT EXISTS ordered_rows BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE product_row_state ADD COLUMN IF NOT EXISTS notice_rows BOOLEAN NOT NULL DEFAULT FALSE;

CREATE OR REPLACE FUNCTION invalidate_product_row_state() RETURNS trigger
LANGUAGE plpgsql AS $invalidate$
BEGIN
  IF TG_TABLE_NAME = 'app_files' AND TG_OP <> 'TRUNCATE' THEN
    IF (TG_OP = 'INSERT' OR OLD.path <> 'learning_guide/product.json')
      AND (TG_OP = 'DELETE' OR NEW.path <> 'learning_guide/product.json') THEN
      RETURN NULL;
    END IF;
  END IF;
  EXECUTE format('DELETE FROM %I.product_row_state', TG_TABLE_SCHEMA);
  RETURN NULL;
END
$invalidate$;

CREATE OR REPLACE TRIGGER product_file_changed AFTER INSERT OR UPDATE OR DELETE ON app_files
  FOR EACH ROW EXECUTE FUNCTION invalidate_product_row_state();
CREATE OR REPLACE TRIGGER product_files_cleared AFTER TRUNCATE ON app_files
  FOR EACH STATEMENT EXECUTE FUNCTION invalidate_product_row_state();

-- The WHEN clauses avoid queuing a trigger for normal saves. Ownership is
-- read from the current payload. A removed or renamed row can expose a base
-- item, and a malformed ID can override a different row during hydration.
CREATE OR REPLACE TRIGGER product_rows_removed AFTER DELETE ON orm_rows
  FOR EACH ROW WHEN (OLD.table_name IN ('users','sessions','courses','studyRecords','studyEvents','entitlements','orders','plans','subscriptions','notifications','notificationLog','notificationTemplates','doc:portalContent','doc:adminCatalogueSnapshot','doc:notificationJobState'))
  EXECUTE FUNCTION invalidate_product_row_state();
CREATE OR REPLACE TRIGGER product_rows_added AFTER INSERT ON orm_rows
  FOR EACH ROW WHEN (NEW.table_name IN ('users','sessions','courses','studyRecords','studyEvents','entitlements','orders','plans','subscriptions','notifications','notificationLog','notificationTemplates')
    AND NEW.payload->'id' IS DISTINCT FROM to_jsonb(NEW.id))
  EXECUTE FUNCTION invalidate_product_row_state();
CREATE OR REPLACE TRIGGER product_rows_changed AFTER UPDATE ON orm_rows
  FOR EACH ROW WHEN (
    (OLD.table_name IN ('users','sessions','courses','studyRecords','studyEvents','entitlements','orders','plans','subscriptions','notifications','notificationLog','notificationTemplates','doc:portalContent','doc:adminCatalogueSnapshot','doc:notificationJobState')
      AND (OLD.id <> NEW.id OR OLD.table_name <> NEW.table_name))
    OR (NEW.table_name IN ('users','sessions','courses','studyRecords','studyEvents','entitlements','orders','plans','subscriptions','notifications','notificationLog','notificationTemplates')
      AND NEW.payload->'id' IS DISTINCT FROM to_jsonb(NEW.id)))
  EXECUTE FUNCTION invalidate_product_row_state();
CREATE OR REPLACE TRIGGER product_rows_cleared AFTER TRUNCATE ON orm_rows
  FOR EACH STATEMENT EXECUTE FUNCTION invalidate_product_row_state();

-- Repairing missing triggers cannot prove what happened during the gap.
DELETE FROM product_row_state;

-- Begin with the learner, including on courses shared by many students.
-- A course-only index also matches all their grants and events. The hash
-- keeps long legacy IDs indexable without imposing a new length limit.
CREATE INDEX IF NOT EXISTS orm_study_user_idx ON orm_rows USING hash ((payload->>'userId'))
  WHERE table_name IN ('studyRecords','studyEvents','entitlements');

-- Per-collection snapshot ordinal. Events also use it for later row-only appends.
ALTER TABLE orm_rows ADD COLUMN IF NOT EXISTS study_position BIGINT;
CREATE INDEX IF NOT EXISTS orm_event_position_idx ON orm_rows (study_position)
  WHERE table_name='studyEvents';
CREATE INDEX IF NOT EXISTS orm_sessions_user_idx ON orm_rows USING hash ((payload->>'userId'))
  WHERE table_name='sessions';
CREATE INDEX IF NOT EXISTS orm_study_replay_idx ON orm_rows USING hash ((payload->>'clientEventId'))
  WHERE table_name='studyEvents';
