-- An immutable object key belongs to an upload before external storage is used.
-- A reservation remains recoverable even if its learner is deactivated or removed.
CREATE TABLE IF NOT EXISTS avatar_upload_intents (
  key text PRIMARY KEY CHECK (key <> ''),
  user_id text NOT NULL CHECK (user_id <> ''),
  object_key text NOT NULL UNIQUE CHECK (object_key <> ''),
  publish_until timestamptz NOT NULL,
  recover_after timestamptz NOT NULL,
  abandoned_at timestamptz
);

CREATE INDEX IF NOT EXISTS avatar_upload_recovery_idx ON avatar_upload_intents(recover_after,key);
CREATE INDEX IF NOT EXISTS avatar_upload_owner_recovery_idx ON avatar_upload_intents(user_id,recover_after,key);
