-- Keep the historical file intact. A complete product document can be
-- larger than a JSONB container. Read only the required fields as JSON
-- and apply JSONB identity checks to individual mappings.
SELECT pg_advisory_xact_lock(719301, 1);

-- 044 merges by account ID, including historical base-only mappings.
-- Do not collapse duplicates before validating the original base or
-- aggregate the effective set back into a single JSONB array.
CREATE OR REPLACE FUNCTION auth_effective_provider_records(base json) RETURNS SETOF jsonb
LANGUAGE sql STABLE STRICT AS $$
  SELECT p::jsonb FROM json_array_elements(base) p WHERE NOT EXISTS
    (SELECT FROM orm_rows o WHERE o.table_name='accounts' AND o.id=p::jsonb->>'id')
  UNION ALL SELECT payload FROM orm_rows WHERE table_name='accounts'
$$;

CREATE OR REPLACE FUNCTION auth_checkpoint_provider_identities() RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
  base json;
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
    SELECT COALESCE(content::json->'accounts','[]'::json) INTO base
    FROM app_files WHERE path='learning_guide/product.json' AND storage='db';
    IF json_typeof(base) IS DISTINCT FROM 'array' OR EXISTS (
      SELECT FROM json_array_elements(base) p GROUP BY p::jsonb->>'id' HAVING count(*)>1
    ) THEN
      RAISE EXCEPTION 'Ambiguous provider snapshot' USING ERRCODE='22000';
    END IF;
    IF EXISTS (
      SELECT FROM auth_effective_provider_records(base) p CROSS JOIN LATERAL auth_provider_record(p) a
      WHERE NOT EXISTS (SELECT FROM auth_users u WHERE u.id=a.user_id)
        OR p IS DISTINCT FROM auth_provider_value(a)
    ) THEN
      RAISE EXCEPTION 'Invalid provider snapshot' USING ERRCODE='22000';
    END IF;
    DELETE FROM auth_provider_identities a WHERE NOT EXISTS
      (SELECT FROM auth_effective_provider_records(base) p WHERE p->>'id'=a.id);
    INSERT INTO auth_provider_identities AS a
      SELECT mapped.* FROM auth_effective_provider_records(base) p CROSS JOIN LATERAL auth_provider_record(p) mapped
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

-- Retain 064's comparison by JSON value, including explicit nulls.
-- The current writer omits both legacy fields. Read the old document
-- only if an incoming historical field must be compared.
CREATE OR REPLACE FUNCTION guard_legacy_student_access_v2() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  incoming json;
  prior json;
  access_value json;
  audit_value json;
BEGIN
  IF NOT EXISTS (SELECT FROM student_access_state) THEN RETURN NEW; END IF;
  IF NEW.storage <> 'db' OR NEW.content IS NULL THEN
    RAISE EXCEPTION 'An inline snapshot is required after student access cutover' USING ERRCODE='23514';
  END IF;
  incoming := NEW.content::json;
  access_value := incoming->'featureAccess';
  audit_value := incoming->'studentAdminEvents';
  IF access_value IS NULL AND audit_value IS NULL THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' AND OLD.storage='db' THEN
    prior := OLD.content::json;
  ELSIF TG_OP='INSERT' THEN
    -- INSERT runs first even if ON CONFLICT is about to update.
    SELECT content::json INTO prior FROM app_files WHERE path=NEW.path AND storage='db';
  END IF;
  IF (access_value IS NOT NULL AND access_value::jsonb IS DISTINCT FROM (prior->'featureAccess')::jsonb)
      OR (audit_value IS NOT NULL AND audit_value::jsonb IS DISTINCT FROM (prior->'studentAdminEvents')::jsonb) THEN
    RAISE EXCEPTION 'Student access is stored in relational tables' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$$;

-- Bind the new guard explicitly. Replaying 064 and 068 would otherwise
-- leave the old body with a current search path and pass a name-only probe.
CREATE OR REPLACE TRIGGER protect_legacy_student_access BEFORE INSERT OR UPDATE ON app_files
  FOR EACH ROW WHEN (NEW.path='learning_guide/product.json') EXECUTE FUNCTION guard_legacy_student_access_v2();

-- Preserve 068's schema-qualified access for independent writers, also when
-- restoring an invalidated provider trigger after a replay of 044.
DO $$
DECLARE owner_schema text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.guard_legacy_student_access_v2() SET search_path = %I, pg_temp', owner_schema, owner_schema);
  EXECUTE format('ALTER FUNCTION %I.auth_provider_uncertify() SET search_path = %I, pg_temp', owner_schema, owner_schema);
  EXECUTE format('ALTER FUNCTION %I.auth_checkpoint_provider_identities() SET search_path = %I, pg_temp', owner_schema, owner_schema);
  EXECUTE format('ALTER FUNCTION %I.auth_effective_provider_records(json) SET search_path = %I, pg_temp', owner_schema, owner_schema);
END
$$;
