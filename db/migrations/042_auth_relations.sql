-- Identity is relational. A certified legacy snapshot is imported once at cutover.
-- Old dates include RFC 1123 and date-only values. Preserve their exact spelling:
-- validity and quota windows are evaluated by the same product clock as before.
-- The projection and its readiness flag must observe one publication.
SELECT pg_advisory_xact_lock(719301,1);

ALTER TABLE product_row_state ADD COLUMN IF NOT EXISTS auth_ready boolean NOT NULL DEFAULT false;
ALTER TABLE product_row_state ADD COLUMN IF NOT EXISTS auth_reset_ready boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS auth_users (
  id text PRIMARY KEY CHECK (id <> ''),
  email text,
  password_hash text,
  nickname text NOT NULL,
  locale text NOT NULL,
  role text NOT NULL CHECK (role IN ('student','teacher','operator')),
  status text NOT NULL CHECK (status IN ('pending','active','disabled')),
  email_verified_at text,
  created_at text NOT NULL,
  extra jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(extra)='object'),
  study_position bigint
);
CREATE UNIQUE INDEX IF NOT EXISTS auth_users_email_idx ON auth_users (lower(btrim(email)))
  WHERE nullif(btrim(email),'') IS NOT NULL;

CREATE TABLE IF NOT EXISTS auth_sessions (
  id text PRIMARY KEY CHECK (id <> ''),
  user_id text NOT NULL REFERENCES auth_users(id),
  token_hash text NOT NULL UNIQUE CHECK (token_hash <> ''),
  created_at text NOT NULL,
  expires_at text NOT NULL,
  device jsonb,
  browser_device jsonb,
  study_position bigint
);
CREATE INDEX IF NOT EXISTS auth_sessions_owner_idx ON auth_sessions (user_id);

CREATE TABLE IF NOT EXISTS auth_verification (
  id text PRIMARY KEY CHECK (id <> ''),
  user_id text NOT NULL REFERENCES auth_users(id),
  token_hash text NOT NULL UNIQUE CHECK (token_hash <> '' AND token_hash NOT LIKE 'pending:%'),
  created_at text COLLATE "C" NOT NULL,
  expires_at text NOT NULL,
  used_at text,
  study_position bigint NOT NULL,
  delivery_pending boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS auth_verification_order_idx ON auth_verification (user_id,study_position);
CREATE INDEX IF NOT EXISTS auth_verification_time_idx ON auth_verification (user_id,created_at);
CREATE INDEX IF NOT EXISTS auth_verification_open_idx ON auth_verification (user_id)
  WHERE used_at IS NULL OR used_at='';
CREATE INDEX IF NOT EXISTS auth_verification_legacy_idx ON auth_verification (user_id)
  WHERE COALESCE(created_at,'') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$';

-- Reset and activation are independent capabilities, including their key spaces.
CREATE TABLE IF NOT EXISTS auth_password_resets (
  id text PRIMARY KEY CHECK (id <> ''),
  user_id text NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE CHECK (token_hash <> ''),
  created_at text NOT NULL,
  expires_at text NOT NULL,
  used_at text,
  study_position bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS auth_password_resets_order_idx ON auth_password_resets (user_id,study_position);
CREATE INDEX IF NOT EXISTS auth_password_resets_open_idx ON auth_password_resets (user_id)
  WHERE used_at IS NULL OR used_at='';

CREATE OR REPLACE FUNCTION auth_reset_value(r auth_password_resets) RETURNS jsonb
LANGUAGE sql STABLE STRICT AS $$
  SELECT jsonb_build_object('id',r.id,'userId',r.user_id,'tokenHash',r.token_hash,
    'createdAt',r.created_at,'expiresAt',r.expires_at,'usedAt',r.used_at)
$$;

-- Explicit adapters leave only ancillary profile/preferences in extra.
CREATE OR REPLACE FUNCTION auth_user_record(p jsonb, pos bigint) RETURNS auth_users
LANGUAGE sql IMMUTABLE AS $$
  SELECT p->>'id',p->>'email',p->>'passwordHash',p->>'nickname',p->>'locale',p->>'role',
    p->>'status',p->>'emailVerifiedAt',p->>'createdAt',
    p - ARRAY['id','email','passwordHash','nickname','locale','role','status','emailVerifiedAt','createdAt'],pos
$$;
CREATE OR REPLACE FUNCTION auth_user_value(u auth_users) RETURNS jsonb
LANGUAGE sql STABLE STRICT AS $$
  SELECT u.extra || jsonb_build_object('id',u.id,'email',u.email,'passwordHash',u.password_hash,
    'nickname',u.nickname,'locale',u.locale,'role',u.role,'status',u.status,
    'emailVerifiedAt',u.email_verified_at,'createdAt',u.created_at)
$$;
CREATE OR REPLACE FUNCTION auth_session_value(s auth_sessions) RETURNS jsonb
LANGUAGE sql STABLE STRICT AS $$
  SELECT jsonb_build_object('id',s.id,'userId',s.user_id,'tokenHash',s.token_hash,
    'createdAt',s.created_at,'expiresAt',s.expires_at)
    || CASE WHEN s.device IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('device',s.device) END
    || CASE WHEN s.browser_device IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('browserDevice',s.browser_device) END
$$;
CREATE OR REPLACE FUNCTION auth_verification_value(v auth_verification) RETURNS jsonb
LANGUAGE sql STABLE STRICT AS $$
  SELECT jsonb_build_object('id',v.id,'userId',v.user_id,
    'tokenHash',CASE WHEN v.delivery_pending THEN 'pending:' || v.token_hash ELSE v.token_hash END,
    'createdAt',v.created_at,'expiresAt',v.expires_at,'usedAt',v.used_at)
$$;

-- A set of touched keys, never a JSON mirror. A deleted session continues to
-- suppress its old snapshot entry even when another domain loses coverage.
CREATE TABLE IF NOT EXISTS auth_changes (
  table_name text NOT NULL,
  id text NOT NULL,
  PRIMARY KEY(table_name,id)
);
-- Keep outstanding keys when extending an earlier copy of this migration.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='auth_changes'::regclass
    AND conname='auth_changes_collections') THEN
    ALTER TABLE auth_changes ADD CONSTRAINT auth_changes_collections
      CHECK (table_name IN ('users','sessions','verificationTokens','passwordResetTokens'));
    ALTER TABLE auth_changes DROP CONSTRAINT IF EXISTS auth_changes_table_name_check;
  END IF;
END $$;
CREATE OR REPLACE FUNCTION auth_note_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO auth_changes VALUES (TG_ARGV[0], CASE WHEN TG_OP='DELETE' THEN OLD.id ELSE NEW.id END)
    ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER auth_user_change AFTER INSERT OR UPDATE ON auth_users
  FOR EACH ROW WHEN (pg_trigger_depth()=0) EXECUTE FUNCTION auth_note_change('users');
CREATE OR REPLACE TRIGGER auth_session_change AFTER INSERT OR UPDATE OR DELETE ON auth_sessions
  FOR EACH ROW WHEN (pg_trigger_depth()=0) EXECUTE FUNCTION auth_note_change('sessions');
CREATE OR REPLACE TRIGGER auth_verification_change AFTER INSERT OR UPDATE ON auth_verification
  FOR EACH ROW WHEN (pg_trigger_depth()=0) EXECUTE FUNCTION auth_note_change('verificationTokens');

CREATE OR REPLACE TRIGGER auth_reset_change AFTER INSERT OR UPDATE ON auth_password_resets
  FOR EACH ROW WHEN (pg_trigger_depth()=0) EXECUTE FUNCTION auth_note_change('passwordResetTokens');

CREATE OR REPLACE VIEW auth_overlay AS
  SELECT c.table_name,c.id,auth_user_value(u) AS payload,u.study_position
    FROM auth_changes c JOIN auth_users u USING(id) WHERE c.table_name='users'
  UNION ALL
  SELECT c.table_name,c.id,COALESCE(auth_session_value(s),jsonb_build_object(
      'id',c.id,'rowRevoked',true,'tokenHash','','userId','',
      'createdAt','1970-01-01T00:00:00.000Z','expiresAt','1970-01-01T00:00:00.000Z')),s.study_position
    FROM auth_changes c LEFT JOIN auth_sessions s USING(id) WHERE c.table_name='sessions'
  UNION ALL
  SELECT c.table_name,c.id,auth_verification_value(v),v.study_position
    FROM auth_changes c JOIN auth_verification v USING(id) WHERE c.table_name='verificationTokens'
  UNION ALL
  SELECT c.table_name,c.id,auth_reset_value(r),r.study_position
    FROM auth_changes c JOIN auth_password_resets r USING(id) WHERE c.table_name='passwordResetTokens';

-- Only an actual position proves precedence within the same account.
CREATE OR REPLACE FUNCTION auth_has_verification_position_conflicts() RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT FROM (
      SELECT r.payload->>'userId' AS owner, r.study_position
      FROM orm_rows r WHERE r.table_name='verificationTokens'
        AND NOT EXISTS (SELECT FROM auth_changes c WHERE c.table_name=r.table_name AND c.id=r.id)
      UNION ALL
      SELECT v.user_id, v.study_position FROM auth_verification v
        JOIN auth_changes c ON c.table_name='verificationTokens' AND c.id=v.id
    ) attempts
    WHERE study_position IS NOT NULL
    GROUP BY owner, study_position HAVING count(*) > 1
  )
$$;

-- Explicit cutback only. Stop new-version writers before switching binaries.
-- The exclusive barrier also protects against a concurrent aggregate save.
CREATE OR REPLACE FUNCTION auth_export_legacy() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(719301,1);
  UPDATE product_row_state SET auth_ready=false WHERE auth_ready;
  INSERT INTO orm_rows(table_name,id,payload,study_position,updated_at)
    SELECT table_name,id,payload,study_position,now() FROM auth_overlay
    ON CONFLICT (table_name,id) DO UPDATE SET payload=excluded.payload,
      study_position=excluded.study_position,updated_at=now();
  DELETE FROM auth_changes;
END $$;

-- Direct legacy edits lose certification. The aggregate reader will still
-- overlay all uncheckpointed relational changes in its MVCC snapshot.
CREATE OR REPLACE FUNCTION auth_uncertify() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.table_name IN ('doc:users','doc:sessions','doc:verificationTokens','doc:passwordResetTokens') THEN
    -- Serialize with per-account writes before checking outstanding keys.
    -- READ COMMITTED takes a fresh snapshot after the lock is granted.
    PERFORM pg_advisory_xact_lock(719301,1);
    IF EXISTS (SELECT FROM auth_changes) THEN
      RAISE EXCEPTION 'Export committed identity changes before replacing an identity document' USING ERRCODE='23514';
    END IF;
  END IF;
  IF NEW.table_name IN ('passwordResetTokens','doc:passwordResetTokens') THEN
    UPDATE product_row_state SET auth_reset_ready=false WHERE auth_reset_ready;
  ELSE
    UPDATE product_row_state SET auth_ready=false WHERE auth_ready;
  END IF;
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER auth_legacy_insert AFTER INSERT ON orm_rows
  FOR EACH ROW WHEN (NEW.table_name IN ('users','sessions','verificationTokens','passwordResetTokens','doc:passwordResetTokens',
    'doc:users','doc:sessions','doc:verificationTokens','doc:dataMigrations','doc:catalogueMigrations'))
  EXECUTE FUNCTION auth_uncertify();
CREATE OR REPLACE TRIGGER auth_legacy_update AFTER UPDATE ON orm_rows
  FOR EACH ROW WHEN (NEW.table_name IN ('users','sessions','verificationTokens','passwordResetTokens','doc:passwordResetTokens',
    'doc:users','doc:sessions','doc:verificationTokens','doc:dataMigrations','doc:catalogueMigrations'))
  EXECUTE FUNCTION auth_uncertify();

-- Only a full, ordered publication (or the first upgrade from 041) may
-- promote legacy data. Missing owners, malformed keys and ambiguous tokens
-- leave the old snapshot intact and uncertified, never a partial import.
CREATE OR REPLACE FUNCTION auth_certify_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.auth_ready := false;
  NEW.auth_reset_ready := false;
  IF NOT NEW.ordered_rows OR NOT NEW.registration_rows
     OR EXISTS (SELECT FROM auth_changes)
     OR EXISTS (SELECT FROM orm_rows WHERE table_name IN
       ('doc:users','doc:sessions','doc:verificationTokens','doc:dataMigrations','doc:catalogueMigrations'))
     OR auth_has_verification_position_conflicts()
     OR EXISTS (SELECT FROM orm_rows WHERE table_name IN ('users','sessions','verificationTokens')
       AND payload->'id' IS DISTINCT FROM to_jsonb(id)) THEN
    RETURN NEW;
  END IF;
  DELETE FROM auth_sessions s WHERE NOT EXISTS (SELECT FROM orm_rows r
    WHERE r.table_name='sessions' AND r.id=s.id AND NOT (r.payload @>
      '{"rowRevoked":true,"tokenHash":"","userId":"","expiresAt":"1970-01-01T00:00:00.000Z"}'::jsonb));
  DELETE FROM auth_verification v WHERE NOT EXISTS (SELECT FROM orm_rows r
    WHERE r.table_name='verificationTokens' AND r.id=v.id);
  DELETE FROM auth_users u WHERE NOT EXISTS (SELECT FROM orm_rows r WHERE r.table_name='users' AND r.id=u.id);
  INSERT INTO auth_users AS u
    SELECT a.* FROM orm_rows r CROSS JOIN LATERAL auth_user_record(r.payload,r.study_position) a
    WHERE r.table_name='users'
    ON CONFLICT(id) DO UPDATE SET
      (email,password_hash,nickname,locale,role,status,email_verified_at,created_at,extra,study_position)=
      (excluded.email,excluded.password_hash,excluded.nickname,excluded.locale,excluded.role,excluded.status,
       excluded.email_verified_at,excluded.created_at,excluded.extra,excluded.study_position)
    WHERE u IS DISTINCT FROM excluded;
  INSERT INTO auth_sessions AS s
    SELECT id,payload->>'userId',payload->>'tokenHash',payload->>'createdAt',payload->>'expiresAt',
      payload->'device',payload->'browserDevice',study_position
    FROM orm_rows WHERE table_name='sessions' AND NOT (
      payload @> '{"rowRevoked":true,"tokenHash":"","userId":"","expiresAt":"1970-01-01T00:00:00.000Z"}'::jsonb)
    ON CONFLICT(id) DO UPDATE SET
      (user_id,token_hash,created_at,expires_at,device,browser_device,study_position)=
      (excluded.user_id,excluded.token_hash,excluded.created_at,excluded.expires_at,
       excluded.device,excluded.browser_device,excluded.study_position)
    WHERE s IS DISTINCT FROM excluded;
  INSERT INTO auth_verification AS v
    SELECT id,payload->>'userId',regexp_replace(payload->>'tokenHash','^pending:',''),
      payload->>'createdAt',payload->>'expiresAt',payload->>'usedAt',study_position,
      (payload->>'tokenHash') LIKE 'pending:%'
    FROM orm_rows WHERE table_name='verificationTokens'
    ON CONFLICT(id) DO UPDATE SET
      (user_id,token_hash,created_at,expires_at,used_at,study_position,delivery_pending)=
      (excluded.user_id,excluded.token_hash,excluded.created_at,excluded.expires_at,
       excluded.used_at,excluded.study_position,excluded.delivery_pending)
    WHERE v IS DISTINCT FROM excluded;
  -- Reject lossy coercions (e.g. usedAt=false becoming a nonempty string)
  -- and unmodelled fields instead of blessing a different product record.
  IF EXISTS (SELECT FROM orm_rows r JOIN auth_users u USING(id)
       WHERE r.table_name='users' AND r.payload IS DISTINCT FROM auth_user_value(u))
    OR EXISTS (SELECT FROM orm_rows r JOIN auth_sessions s USING(id)
       WHERE r.table_name='sessions' AND r.payload IS DISTINCT FROM auth_session_value(s))
    OR EXISTS (SELECT FROM orm_rows r JOIN auth_verification v USING(id)
       WHERE r.table_name='verificationTokens' AND r.payload IS DISTINCT FROM auth_verification_value(v))
  THEN
    RAISE EXCEPTION 'Identity records do not round-trip' USING ERRCODE='22000';
  END IF;
  NEW.auth_ready := true;
  -- Ambiguous reset history must not switch off unrelated logins. Keep the
  -- aggregate reader for that collection alone until an unambiguous checkpoint.
  IF NEW.reset_rows AND NOT EXISTS (SELECT FROM orm_rows WHERE table_name='doc:passwordResetTokens')
    AND NOT EXISTS (SELECT FROM orm_rows WHERE table_name='passwordResetTokens'
      GROUP BY payload->>'userId', study_position HAVING count(*) > 1) THEN
    BEGIN
      DELETE FROM auth_password_resets r WHERE NOT EXISTS (
        SELECT FROM orm_rows o WHERE o.table_name='passwordResetTokens' AND o.id=r.id);
      INSERT INTO auth_password_resets AS r
        SELECT id,payload->>'userId',payload->>'tokenHash',payload->>'createdAt',payload->>'expiresAt',
          payload->>'usedAt',study_position FROM orm_rows WHERE table_name='passwordResetTokens'
        ON CONFLICT(id) DO UPDATE SET
          (user_id,token_hash,created_at,expires_at,used_at,study_position)=
          (excluded.user_id,excluded.token_hash,excluded.created_at,excluded.expires_at,excluded.used_at,excluded.study_position)
        WHERE r IS DISTINCT FROM excluded;
      IF EXISTS (SELECT FROM orm_rows o JOIN auth_password_resets r USING(id)
        WHERE o.table_name='passwordResetTokens' AND o.payload IS DISTINCT FROM auth_reset_value(r)) THEN
        RAISE EXCEPTION 'Reset records do not round-trip' USING ERRCODE='22000';
      END IF;
      NEW.auth_reset_ready := true;
    EXCEPTION WHEN integrity_constraint_violation OR data_exception THEN
      NEW.auth_reset_ready := false;
    END;
  END IF;
  RETURN NEW;
EXCEPTION WHEN integrity_constraint_violation OR data_exception THEN
  NEW.auth_ready := false;
  RETURN NEW;
END $$;

CREATE OR REPLACE TRIGGER auth_certify BEFORE INSERT OR UPDATE OF ordered_rows ON product_row_state
  FOR EACH ROW EXECUTE FUNCTION auth_certify_snapshot();
-- Older 042 copies may have certified ties. Withdraw that certification
-- without rewriting the authority, positions or uncheckpointed changes.
UPDATE product_row_state SET auth_ready=false,auth_reset_ready=false
WHERE auth_ready AND (
  auth_has_verification_position_conflicts()
  OR EXISTS (SELECT FROM auth_verification GROUP BY user_id,study_position HAVING count(*) > 1)
);

-- Never re-import over newer commits on a second migration or explicit rollback.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM auth_users) AND NOT EXISTS (SELECT FROM auth_changes) THEN
    UPDATE product_row_state SET ordered_rows=ordered_rows WHERE NOT auth_ready;
  END IF;
END $$;
