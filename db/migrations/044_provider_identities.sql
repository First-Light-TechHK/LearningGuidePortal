-- A certified provider mapping and its pending checkpoint share one row.
ALTER TABLE product_row_state ADD COLUMN IF NOT EXISTS provider_identities_ready boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS auth_provider_identities (
  id text PRIMARY KEY CHECK (id <> ''),
  user_id text NOT NULL REFERENCES auth_users(id) DEFERRABLE INITIALLY DEFERRED,
  provider text NOT NULL CHECK (provider IN ('google','wechat')),
  provider_subject text NOT NULL CHECK (provider_subject <> ''),
  created_at text NOT NULL CHECK (created_at <> ''),
  wechat_app_id text,
  wechat_open_id text,
  wechat_union_id text,
  extra jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(extra)='object'),
  legacy_dirty boolean NOT NULL DEFAULT false,
  UNIQUE (provider,provider_subject),
  CHECK (provider='wechat' OR num_nonnulls(wechat_app_id,wechat_open_id,wechat_union_id)=0),
  CHECK (nullif(wechat_app_id,'') IS NULL OR
    (wechat_open_id IS NOT NULL AND wechat_open_id<>'' AND provider_subject=wechat_app_id||':'||wechat_open_id))
);
CREATE INDEX IF NOT EXISTS auth_provider_owner_idx ON auth_provider_identities(user_id,provider,id);
CREATE INDEX IF NOT EXISTS auth_provider_pending_idx ON auth_provider_identities(id) WHERE legacy_dirty;

CREATE OR REPLACE FUNCTION auth_provider_value(a auth_provider_identities) RETURNS jsonb
LANGUAGE sql STABLE STRICT AS $$
  SELECT a.extra || jsonb_build_object('id',a.id,'userId',a.user_id,'provider',a.provider,
    'providerSubject',a.provider_subject,'createdAt',a.created_at) ||
    jsonb_strip_nulls(jsonb_build_object('wechatAppId',a.wechat_app_id,'wechatOpenId',a.wechat_open_id,'wechatUnionId',a.wechat_union_id))
$$;

CREATE OR REPLACE FUNCTION auth_provider_record(p jsonb) RETURNS auth_provider_identities
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT p->>'id', p->>'userId', p->>'provider', p->>'providerSubject', p->>'createdAt',
    p->>'wechatAppId', p->>'wechatOpenId', p->>'wechatUnionId',
    p-ARRAY['id','userId','provider','providerSubject','createdAt','wechatAppId','wechatOpenId','wechatUnionId'], false
$$;

CREATE OR REPLACE VIEW auth_provider_overlay AS
  SELECT 'accounts'::text AS table_name,id,auth_provider_value(a) AS payload,NULL::bigint AS study_position
  FROM auth_provider_identities a WHERE a.legacy_dirty;

-- The legacy publisher holds the same barrier as keyed writers. Refuse
-- direct historical changes while a newer provider mapping is unexported.
CREATE OR REPLACE FUNCTION auth_provider_uncertify() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(719301,1);
  IF EXISTS (SELECT 1 FROM auth_provider_identities WHERE legacy_dirty) THEN
    RAISE EXCEPTION 'Export committed provider mappings before replacing legacy accounts' USING ERRCODE='23514';
  END IF;
  UPDATE product_row_state SET provider_identities_ready=false WHERE provider_identities_ready;
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER auth_provider_legacy_insert AFTER INSERT ON orm_rows FOR EACH ROW
  WHEN (NEW.table_name IN ('accounts','doc:accounts')) EXECUTE FUNCTION auth_provider_uncertify();
CREATE OR REPLACE TRIGGER auth_provider_legacy_update AFTER UPDATE ON orm_rows FOR EACH ROW
  WHEN (OLD.table_name IN ('accounts','doc:accounts') OR NEW.table_name IN ('accounts','doc:accounts'))
  EXECUTE FUNCTION auth_provider_uncertify();
CREATE OR REPLACE TRIGGER auth_provider_legacy_delete AFTER DELETE ON orm_rows FOR EACH ROW
  WHEN (OLD.table_name IN ('accounts','doc:accounts')) EXECUTE FUNCTION auth_provider_uncertify();
CREATE OR REPLACE TRIGGER auth_provider_legacy_truncate AFTER TRUNCATE ON orm_rows FOR EACH STATEMENT
  EXECUTE FUNCTION auth_provider_uncertify();
CREATE OR REPLACE TRIGGER auth_provider_file_insert AFTER INSERT ON app_files FOR EACH ROW
  WHEN (NEW.path='learning_guide/product.json') EXECUTE FUNCTION auth_provider_uncertify();
CREATE OR REPLACE TRIGGER auth_provider_file_update AFTER UPDATE ON app_files FOR EACH ROW
  WHEN (OLD.path='learning_guide/product.json' OR NEW.path='learning_guide/product.json') EXECUTE FUNCTION auth_provider_uncertify();
CREATE OR REPLACE TRIGGER auth_provider_file_delete AFTER DELETE ON app_files FOR EACH ROW
  WHEN (OLD.path='learning_guide/product.json') EXECUTE FUNCTION auth_provider_uncertify();
CREATE OR REPLACE TRIGGER auth_provider_file_truncate AFTER TRUNCATE ON app_files FOR EACH STATEMENT
  EXECUTE FUNCTION auth_provider_uncertify();

CREATE OR REPLACE FUNCTION auth_checkpoint_provider_identities() RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
  base jsonb;
  effective jsonb;
BEGIN
  PERFORM pg_advisory_xact_lock(719301,1);
  IF EXISTS (SELECT FROM auth_provider_identities WHERE legacy_dirty) THEN RETURN false; END IF;
  UPDATE product_row_state SET provider_identities_ready=false WHERE provider_identities_ready;
  IF NOT EXISTS (SELECT FROM product_row_state WHERE singleton AND auth_ready AND ordered_rows)
    OR EXISTS (SELECT FROM orm_rows WHERE table_name='doc:accounts'
      OR (table_name='accounts' AND payload->'id' IS DISTINCT FROM to_jsonb(id))) THEN
    DELETE FROM auth_provider_identities;
    RETURN false;
  END IF;
  BEGIN
    SELECT COALESCE(content::jsonb->'accounts','[]'::jsonb) INTO base
    FROM app_files WHERE path='learning_guide/product.json' AND storage='db';
    IF jsonb_typeof(base) IS DISTINCT FROM 'array' OR EXISTS (
      SELECT FROM jsonb_array_elements(base) p GROUP BY p->>'id' HAVING count(*)>1
    ) THEN
      RAISE EXCEPTION 'Ambiguous provider snapshot' USING ERRCODE='22000';
    END IF;
    SELECT COALESCE(jsonb_agg(payload),'[]'::jsonb) INTO effective FROM (
      SELECT p AS payload FROM jsonb_array_elements(base) p WHERE NOT EXISTS
        (SELECT FROM orm_rows o WHERE o.table_name='accounts' AND o.id=p->>'id')
      UNION ALL SELECT payload FROM orm_rows WHERE table_name='accounts'
    ) mappings;
    IF EXISTS (
      SELECT FROM jsonb_array_elements(effective) p CROSS JOIN LATERAL auth_provider_record(p) a
      WHERE NOT EXISTS (SELECT FROM auth_users u WHERE u.id=a.user_id)
        OR p IS DISTINCT FROM auth_provider_value(a)
    ) THEN
      RAISE EXCEPTION 'Invalid provider snapshot' USING ERRCODE='22000';
    END IF;
    DELETE FROM auth_provider_identities a WHERE NOT EXISTS
      (SELECT FROM jsonb_array_elements(effective) p WHERE p->>'id'=a.id);
    INSERT INTO auth_provider_identities AS a
      SELECT mapped.* FROM jsonb_array_elements(effective) p CROSS JOIN LATERAL auth_provider_record(p) mapped
      ON CONFLICT(id) DO UPDATE SET
        (user_id,provider,provider_subject,created_at,wechat_app_id,wechat_open_id,wechat_union_id,extra) =
        (excluded.user_id,excluded.provider,excluded.provider_subject,excluded.created_at,
         excluded.wechat_app_id,excluded.wechat_open_id,excluded.wechat_union_id,excluded.extra)
      WHERE a IS DISTINCT FROM excluded;
    UPDATE product_row_state SET provider_identities_ready=true WHERE singleton;
    RETURN true;
  EXCEPTION WHEN integrity_constraint_violation OR data_exception THEN
    DELETE FROM auth_provider_identities;
    RETURN false;
  END;
END $$;

-- Run with newer writers paused, before the existing 042 export and rollback.
CREATE OR REPLACE FUNCTION auth_export_provider_identities() RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  pending jsonb;
BEGIN
  PERFORM pg_advisory_xact_lock(719301,1);
  UPDATE product_row_state SET provider_identities_ready=false WHERE provider_identities_ready;
  SELECT COALESCE(jsonb_agg(payload),'[]'::jsonb) INTO pending FROM auth_provider_overlay;
  UPDATE auth_provider_identities SET legacy_dirty=false WHERE legacy_dirty;
  DELETE FROM orm_rows o WHERE o.table_name='accounts' AND EXISTS
    (SELECT FROM jsonb_array_elements(pending) p WHERE p->>'id'=o.id);
  INSERT INTO orm_rows(table_name,id,payload)
    SELECT 'accounts',p->>'id',p FROM jsonb_array_elements(pending) p;
END $$;

UPDATE product_row_state SET provider_identities_ready=false WHERE provider_identities_ready;
SELECT auth_checkpoint_provider_identities();
