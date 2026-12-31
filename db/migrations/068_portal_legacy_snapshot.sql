-- Read under the caller's statement snapshot, with the caller's permissions.
-- A reference to app_files in a top-level query takes its table lock even when
-- a CASE branch is skipped. PL/pgSQL prepares this read only on a real miss.
CREATE OR REPLACE FUNCTION portal_legacy_snapshot() RETURNS json
LANGUAGE plpgsql STABLE SECURITY INVOKER AS $$
BEGIN
  RETURN (SELECT content::json FROM app_files
          WHERE path='learning_guide/product.json' AND storage='db');
END
$$;

-- File writes may be schema-qualified by an independent connection. The
-- access guard and provider invalidation must use this file's own tables,
-- even if the writer has a different default schema.
DO $$
DECLARE owner_schema text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.guard_legacy_student_access() SET search_path = %I, pg_temp', owner_schema, owner_schema);
  EXECUTE format('ALTER FUNCTION %I.auth_provider_uncertify() SET search_path = %I, pg_temp', owner_schema, owner_schema);
  EXECUTE format('ALTER FUNCTION %I.portal_legacy_snapshot() SET search_path = %I, pg_temp', owner_schema, owner_schema);
END
$$;
