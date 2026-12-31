-- V3.7 lab only. Never run as an application migration.
DO $$
BEGIN
  IF current_database() !~ '^lgqa_quote_[a-z0-9]+$' OR inet_server_addr() IS DISTINCT FROM '127.0.0.1'::inet
     OR current_setting('data_directory') <> '/var/lib/postgresql/data' THEN
    RAISE EXCEPTION 'Requires the isolated quote fixture';
  END IF;
END $$;
CREATE TABLE product_quote_state (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  format_version integer NOT NULL DEFAULT 1 CHECK (format_version = 1),
  published_sequence bigint NOT NULL DEFAULT 0,
  checkpoint_sequence bigint NOT NULL DEFAULT 0 CHECK (checkpoint_sequence >= 0),
  pending_count integer NOT NULL DEFAULT 0 CHECK (pending_count BETWEEN 0 AND 100),
  base_revision text,
  head_digest text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (published_sequence - checkpoint_sequence = pending_count),
  CHECK ((pending_count = 0) = (base_revision IS NULL)),
  CHECK (CASE WHEN pending_count = 0 THEN head_digest = '' ELSE head_digest ~ '^[0-9a-f]{64}$' END)
);
CREATE TABLE product_quote_deltas (
  quote_id text PRIMARY KEY CHECK (quote_id <> ''),
  user_id text NOT NULL CHECK (user_id <> ''),
  plan_id text NOT NULL CHECK (plan_id <> ''),
  sequence_no bigint UNIQUE NOT NULL CHECK (sequence_no > 0),
  payload text NOT NULL,
  payload_digest bytea NOT NULL CHECK (payload_digest = sha256(convert_to(payload,'UTF8'))),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at > created_at),
  CHECK ((payload::jsonb->>'kind') IS NOT DISTINCT FROM 'purchase'),
  CHECK ((payload::jsonb->>'id') IS NOT DISTINCT FROM quote_id),
  CHECK ((payload::jsonb->>'userId') IS NOT DISTINCT FROM user_id),
  CHECK ((payload::jsonb->>'planId') IS NOT DISTINCT FROM plan_id),
  CHECK ((payload::jsonb->>'createdAt')::timestamptz IS NOT DISTINCT FROM created_at),
  CHECK ((payload::jsonb->>'expiresAt')::timestamptz IS NOT DISTINCT FROM expires_at)
);
INSERT INTO product_quote_state DEFAULT VALUES;
