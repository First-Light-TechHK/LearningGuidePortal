-- Boot used to publish every study record to product.json. Only the order
-- matters here: payload and ownership still come from the certified rows.
-- Append a batch of new IDs, never rewrite previous batches on scale-out.
CREATE TABLE IF NOT EXISTS study_order_batches (
  start_at bigint PRIMARY KEY CHECK (start_at >= 0),
  ids text[] NOT NULL CHECK (cardinality(ids)>0 AND array_position(ids,NULL) IS NULL)
);

-- A new product file supersedes the batches. A coverage miss in an unrelated
-- collection does not: recovery must still see the last acknowledged order.
CREATE OR REPLACE FUNCTION reset_study_order() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='TRUNCATE' OR (TG_OP<>'INSERT' AND OLD.path='learning_guide/product.json')
    OR (TG_OP<>'DELETE' AND NEW.path='learning_guide/product.json') THEN
    IF TG_OP='UPDATE' AND OLD.path=NEW.path AND OLD.storage=NEW.storage
      AND OLD.content IS NOT DISTINCT FROM NEW.content THEN RETURN NULL; END IF;
    EXECUTE format('DELETE FROM %I.study_order_batches', TG_TABLE_SCHEMA);
  END IF;
  RETURN NULL;
END
$$;
CREATE OR REPLACE TRIGGER study_order_file AFTER INSERT OR UPDATE OR DELETE ON app_files
  FOR EACH ROW EXECUTE FUNCTION reset_study_order();
CREATE OR REPLACE TRIGGER study_order_clear AFTER TRUNCATE ON app_files
  FOR EACH STATEMENT EXECUTE FUNCTION reset_study_order();

-- Only open the order table for legacy reads, full hydration and migration.
CREATE OR REPLACE FUNCTION saved_study_order() RETURNS text[] LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF EXISTS (SELECT FROM (
    SELECT start_at,lag(start_at+cardinality(ids),1,0::bigint) OVER (ORDER BY start_at) AS expected
    FROM study_order_batches
  ) checked WHERE start_at<>expected) THEN RAISE EXCEPTION 'Incomplete saved study order'; END IF;
  RETURN ARRAY(SELECT unnest(ids) FROM study_order_batches ORDER BY start_at);
END
$$;

-- Caller holds the exclusive product barrier and the product file lock.
-- NULL means unproven order or no gap: use the full snapshot writer.
-- No mutation occurs before the old prefix and available range are proven.
CREATE OR REPLACE FUNCTION checkpoint_study_order(base_ids text[]) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  saved text[] := saved_study_order();
  prior text[] COLLATE "C" := base_ids || saved;
  present text[] COLLATE "C";
  added text[];
  move_ids text[];
  n integer := cardinality(prior);
  k integer := 0;
  lo bigint;
  hi bigint;
  positioned integer;
  suffix_end bigint;
  extra_nulls text[];
  changed integer := 0;
BEGIN
  SELECT ARRAY(SELECT id FROM orm_rows WHERE table_name='studyRecords'
    ORDER BY study_position NULLS LAST,id COLLATE "C") INTO present;
  SELECT cardinality(present)-count(*) INTO positioned FROM orm_rows
    WHERE table_name='studyRecords' AND study_position IS NULL;
  -- With an initially NULL-only bookmark history the first positioned
  -- lesson sorts ahead of it in live reads but follows it in the backup.
  IF n=cardinality(present) AND positioned<n AND
    prior=present[positioned+1:] || present[1:positioned] THEN
    RETURN jsonb_build_object('appended',0,'moved',0);
  END IF;
  IF n>0 THEN
    k := array_position(present,prior[1])-1;
    IF k IS NULL OR present[k+1:k+n] IS DISTINCT FROM prior THEN RETURN NULL; END IF;
  END IF;
  IF cardinality(present)=n THEN RETURN jsonb_build_object('appended',0,'moved',0); END IF;
  IF array_position(present,'') IS NOT NULL THEN RETURN NULL; END IF;

  -- The normal bookmark/mode insert has no position. Preserve it when
  -- appending to the checkpoint, just as the full writer preserves NULL.
  added := present[1:k] || present[k+n+1:];
  IF k>positioned THEN RETURN NULL; END IF;
  IF k>0 AND k<positioned THEN
    -- A reversal of positioned rows also assigns any trailing NULLs.
    -- Keep all unaffected ordinals, including a sparse positive suffix.
    SELECT study_position INTO lo FROM orm_rows WHERE table_name='studyRecords'
      AND id=prior[least(n,positioned-k)] COLLATE "default";
    SELECT study_position INTO hi FROM orm_rows WHERE table_name='studyRecords'
      AND id=present[k+n+1] COLLATE "default";
    move_ids := prior[positioned-k+1:] || present[1:k];
    IF lo IS NULL OR lo::numeric+cardinality(move_ids)>=COALESCE(hi::numeric,9223372036854775808)
      THEN RETURN NULL; END IF;
    extra_nulls := present[greatest(k+n,positioned)+1:];
    IF hi IS NULL THEN
      suffix_end := lo+cardinality(move_ids);
    ELSE
      SELECT study_position INTO suffix_end FROM orm_rows WHERE table_name='studyRecords'
        AND id=present[positioned] COLLATE "default";
    END IF;
    IF suffix_end::numeric+cardinality(extra_nulls)>9223372036854775807 THEN RETURN NULL; END IF;
    UPDATE orm_rows r SET study_position=d.pos
      FROM (SELECT id,lo+ord AS pos FROM unnest(move_ids) WITH ORDINALITY p(id,ord)
            UNION ALL SELECT id,suffix_end+ord FROM unnest(extra_nulls) WITH ORDINALITY s(id,ord)) d
      WHERE r.table_name='studyRecords' AND r.id=d.id COLLATE "default";
    GET DIAGNOSTICS changed = ROW_COUNT;
    IF changed<>cardinality(move_ids)+cardinality(extra_nulls)
      THEN RAISE EXCEPTION 'Study record order changed during boot'; END IF;
  END IF;
  INSERT INTO study_order_batches(start_at,ids) VALUES (cardinality(saved),added);
  RETURN jsonb_build_object('appended',cardinality(added),'moved',changed);
END
$$;

DO $$
DECLARE owner_schema text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.saved_study_order() SET search_path = %I, pg_temp', owner_schema, owner_schema);
  EXECUTE format('ALTER FUNCTION %I.checkpoint_study_order(text[]) SET search_path = %I, pg_temp', owner_schema, owner_schema);
END
$$;
