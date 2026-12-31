-- The marker is published in the import transaction, with all legacy rows.
-- Keep these tables on rollback. Before serving older binaries, drain current
-- writers and use the current logical snapshot export to seed the old schema.
-- An old binary cannot safely write student access into the cut-over database.
CREATE TABLE IF NOT EXISTS student_access_state (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  version bigint NOT NULL CHECK (version BETWEEN 0 AND 9007199254740991)
);
CREATE TABLE IF NOT EXISTS student_access_globals (
  feature text PRIMARY KEY CHECK (feature <> ''),
  enabled boolean NOT NULL,
  emergency_off jsonb CHECK (jsonb_typeof(emergency_off) = 'object'),
  updated jsonb CHECK (jsonb_typeof(updated) = 'object')
);
CREATE TABLE IF NOT EXISTS student_access_user_versions (
  user_id text PRIMARY KEY CHECK (user_id <> ''),
  revision bigint NOT NULL CHECK (revision > 0)
);
CREATE TABLE IF NOT EXISTS student_access_overrides (
  user_id text NOT NULL CHECK (user_id <> ''),
  feature text NOT NULL CHECK (feature <> ''),
  value text NOT NULL CHECK (value IN ('allow','deny')),
  reason text NOT NULL,
  updated jsonb NOT NULL CHECK (jsonb_typeof(updated) = 'object'),
  PRIMARY KEY (user_id, feature)
);
CREATE INDEX IF NOT EXISTS student_access_overrides_feature_idx ON student_access_overrides(feature, value);
CREATE TABLE IF NOT EXISTS student_access_audit (
  id text PRIMARY KEY CHECK (id <> ''),
  ordinal bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  user_id text CHECK (user_id <> ''),
  action text NOT NULL CHECK (action <> ''),
  actor jsonb NOT NULL CHECK (jsonb_typeof(actor) = 'object'),
  before_value jsonb,
  after_value jsonb,
  reason text,
  reference text,
  created_at text NOT NULL CHECK (created_at <> '')
);
CREATE INDEX IF NOT EXISTS student_access_audit_user_idx ON student_access_audit(user_id, ordinal);

-- A stale writer cannot silently change legacy access or audit after cutover.
-- Old binaries that merely retain the same historical fields can still save
-- unrelated state. The current product writer omits both fields at checkpoint.
CREATE OR REPLACE FUNCTION guard_legacy_student_access() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE prior jsonb;
DECLARE incoming jsonb;
BEGIN
  IF NOT EXISTS (SELECT FROM student_access_state) THEN RETURN NEW; END IF;
  IF NEW.storage <> 'db' OR NEW.content IS NULL THEN
    RAISE EXCEPTION 'An inline snapshot is required after student access cutover' USING ERRCODE='23514';
  END IF;
  incoming := NEW.content::jsonb;
  IF NOT (incoming ?| ARRAY['featureAccess','studentAdminEvents']) THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' AND OLD.storage='db' THEN
    prior := OLD.content::jsonb;
  ELSIF TG_OP='INSERT' THEN
    -- The legacy checkpoint uses INSERT ... ON CONFLICT; its INSERT trigger
    -- runs before PostgreSQL decides whether the saved file already exists.
    SELECT content::jsonb INTO prior FROM app_files WHERE path=NEW.path AND storage='db';
  END IF;
  IF (incoming ? 'featureAccess' AND incoming->'featureAccess' IS DISTINCT FROM prior->'featureAccess')
      OR (incoming ? 'studentAdminEvents' AND incoming->'studentAdminEvents' IS DISTINCT FROM prior->'studentAdminEvents') THEN
    RAISE EXCEPTION 'Student access is stored in relational tables' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE OR REPLACE TRIGGER protect_legacy_student_access BEFORE INSERT OR UPDATE ON app_files
  FOR EACH ROW WHEN (NEW.path='learning_guide/product.json') EXECUTE FUNCTION guard_legacy_student_access();
