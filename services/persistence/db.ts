import { Pool, type QueryResultRow } from "pg";
import { readFileSync } from "node:fs";

let pool: Pool | null = null;
let schemaReady: Promise<void> | null = null;

export function postgresSsl(connectionString: string) {
  const disableSsl = process.env.DATABASE_SSL === "0" || /[?&]sslmode=disable\b/i.test(connectionString);
  if (disableSsl) return undefined;
  const caFile = process.env.DATABASE_CA_FILE?.trim();
  if (caFile) return { rejectUnauthorized: true as const, ca: readFileSync(caFile, "utf8") };
  // App Runner talks to RDS with Amazon's CA, which is not in Node's trust store.
  // Without DATABASE_CA_FILE, requiring verification throws "self-signed certificate in certificate chain".
  return { rejectUnauthorized: false as const };
}

export function getPool() {
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) throw new Error("DATABASE_URL is not configured");
  if (!pool) {
    pool = new Pool({
      connectionString,
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      ssl: postgresSsl(connectionString)
    });
  }
  return pool;
}

export async function ensureSchema() {
  if (!schemaReady) {
    schemaReady = bootstrapSchema().catch((error) => {
      schemaReady = null;
      throw error;
    });
  }
  await schemaReady;
}

// Distinct advisory-lock pair for the schema bootstrap (719301 is the payment
// aggregate's lock, 719302 the Study Group write lock): concurrent bootstraps
// — several instances cold-starting together, or a worker race in tests —
// serialize their DDL here instead of colliding in the catalog or deadlocking
// with each other and with live business transactions (the audit F-5 ALTER
// widened the batch's lock footprint, review 2026-10-14).
const SCHEMA_BOOTSTRAP_LOCK = 719303;
// The batch's DDL (ACCESS EXCLUSIVE on an existing table) must never wait
// indefinitely behind a business transaction: every lock wait in the
// attempt's transaction is bounded, and retryable lock failures
// (deadlock_detected 40P01, lock_not_available 55P03) are retried a bounded
// number of times. A process that still fails resets the memo above, so the
// next request re-runs the whole bootstrap.
const SCHEMA_BATCH_ATTEMPTS = 3;
const SCHEMA_LOCK_TIMEOUT_MS = 8000;

// Conservative freshness probe (fast path): every table the batch creates,
// plus the batch's newest additive column. When the batch grows, extend this
// probe in the same commit. A probe that under-promises only costs a batch
// re-run; one that over-promises would skip needed DDL — so err on the side
// of listing more. to_regclass and current_schemas() resolve through the
// same search_path the unqualified CREATEs use.
const SCHEMA_PROBE = `
  SELECT (
    to_regclass('contact_requests') IS NOT NULL
    AND to_regclass('helpdesk_ticket_counters') IS NOT NULL
    AND to_regclass('helpdesk_tickets') IS NOT NULL
    AND to_regclass('helpdesk_ticket_messages') IS NOT NULL
    AND to_regclass('helpdesk_attachments') IS NOT NULL
    AND to_regclass('helpdesk_ticket_events') IS NOT NULL
    AND to_regclass('helpdesk_ticket_tags') IS NOT NULL
    AND to_regclass('helpdesk_assist_log') IS NOT NULL
    AND to_regclass('helpdesk_ai_ratings') IS NOT NULL
    AND to_regclass('helpdesk_chat_sessions') IS NOT NULL
    AND to_regclass('helpdesk_job_runs') IS NOT NULL
    AND to_regclass('helpdesk_assist_outcomes') IS NOT NULL
    AND to_regclass('helpdesk_rate_hits') IS NOT NULL
    AND to_regclass('lesson_assessments') IS NOT NULL
    AND to_regclass('app_files') IS NOT NULL
    AND to_regclass('data_migrations') IS NOT NULL
    AND to_regclass('orm_rows') IS NOT NULL
    AND to_regclass('stripe_payment_receipts') IS NOT NULL
    AND to_regclass('reporting_page_events') IS NOT NULL
    AND to_regclass('reporting_page_events_time_idx') IS NOT NULL
    AND to_regclass('reporting_daily_visitors') IS NOT NULL
    AND to_regclass('reporting_legacy_time_idx') IS NOT NULL
    AND (SELECT count(*) FROM pg_trigger WHERE tgrelid = to_regclass('reporting_page_events')
          AND tgname IN ('reporting_sync_daily', 'reporting_reset_daily') AND tgenabled IN ('O','A')) = 2
    AND to_regclass('reporting_page_events_course_time_idx') IS NOT NULL
    AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'reporting_page_events' AND column_name = 'student_id' AND table_schema = ANY (current_schemas(false)))
    AND to_regclass('notification_interaction_events') IS NOT NULL
    AND to_regclass('notification_interaction_user_time_idx') IS NOT NULL
    AND to_regclass('notification_interaction_time_idx') IS NOT NULL
    AND to_regclass('orm_sessions_token_hash_idx') IS NOT NULL
    AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'notification_interaction_events' AND column_name = 'is_test' AND table_schema = ANY (current_schemas(false)))
    AND to_regclass('orm_users_email_key') IS NOT NULL
    AND to_regclass('orm_accounts_provider_subject_key') IS NOT NULL
    AND to_regclass('orm_email_binding_token_hash_key') IS NOT NULL
    AND to_regclass('study_groups') IS NOT NULL
    AND to_regclass('study_group_memberships') IS NOT NULL
    AND to_regclass('live_sessions') IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM pg_attribute
      WHERE attrelid = to_regclass('live_sessions') AND attname = 'schedule_aliases' AND NOT attisdropped
    )
    AND EXISTS (
      SELECT 1 FROM pg_attribute
      WHERE attrelid = to_regclass('live_sessions') AND attname = 'pending_reschedule' AND NOT attisdropped
    )
    AND to_regclass('live_sessions_pending_reschedule_idx') IS NOT NULL
    AND to_regclass('study_group_attendance_intents') IS NOT NULL
    AND to_regclass('study_group_presences') IS NOT NULL
    AND to_regclass('study_group_meetings') IS NOT NULL
    AND to_regclass('study_group_reminders') IS NOT NULL
    AND to_regclass('study_group_tutor_requests') IS NOT NULL
    AND to_regclass('study_group_outbox') IS NOT NULL
    AND to_regclass('study_group_token_log') IS NOT NULL
    AND to_regclass('study_group_webhook_receipts') IS NOT NULL
    AND to_regclass('study_group_outbox_session_idx') IS NOT NULL
    AND to_regclass('study_group_presences_open_user_idx') IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_name = 'study_group_presences'
        AND column_name = 'livekit_participant_sid'
        AND table_schema = ANY (current_schemas(false))
    )
    AND EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_name = 'study_group_presences'
        AND column_name = 'last_seen_at'
        AND table_schema = ANY (current_schemas(false))
    )
    AND EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_name = 'helpdesk_tickets'
        AND column_name = 'flagged_at'
        AND table_schema = ANY (current_schemas(false))
    )
    AND EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_name = 'helpdesk_assist_log'
        AND column_name = 'feedback_attempted_at'
        AND table_schema = ANY (current_schemas(false))
    )
    AND EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_name = 'helpdesk_assist_log'
        AND column_name = 'alternatives'
        AND table_schema = ANY (current_schemas(false))
    )
    AND EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'live_sessions_duration_seconds_v2_check'
        AND conrelid = to_regclass('live_sessions')
    )
    AND NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'live_sessions_duration_seconds_check'
        AND conrelid = to_regclass('live_sessions')
    )
    AND EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_name = 'helpdesk_tickets'
        AND column_name = 'order_id'
        AND table_schema = ANY (current_schemas(false))
    )
    AND EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_name = 'helpdesk_assist_log'
        AND column_name = 'texts'
        AND table_schema = ANY (current_schemas(false))
    )
    AND EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_name = 'helpdesk_assist_log'
        AND column_name = 'scrubbed_at'
        AND table_schema = ANY (current_schemas(false))
    )
  ) AS ready
`;

// Exported for the fresh-database proofs (tests/io/postgres/schema-fresh-vs-migrations.test.ts):
// whether ensureSchema() would take the no-DDL fast path right now.
export async function schemaIsCurrent(): Promise<boolean> {
  const result = await getPool().query<{ ready: boolean }>(SCHEMA_PROBE);
  return result.rows[0]?.ready === true;
}

function isRetryableSchemaLockError(error: unknown) {
  const code = (error as { code?: string }).code;
  return code === "40P01" || code === "55P03";
}

// One bootstrap attempt, one transaction: serialize behind the advisory lock,
// re-check the probe under the lock (a sibling instance may have finished
// while this attempt waited), then run the batch. Holding the lock for
// exactly the DDL's lifetime and releasing it on COMMIT/ROLLBACK keeps the
// serialization window as short as the DDL itself.
async function runSchemaBatchOnce(): Promise<void> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    // SET LOCAL before the advisory lock so every lock wait in this
    // transaction — including the bootstrap serialization itself — is bounded.
    await client.query(`SET LOCAL lock_timeout = '${SCHEMA_LOCK_TIMEOUT_MS}ms'`);
    await client.query("SELECT pg_advisory_xact_lock($1, 1)", [SCHEMA_BOOTSTRAP_LOCK]);
    const current = await client.query<{ ready: boolean }>(SCHEMA_PROBE);
    if (current.rows[0]?.ready === true) {
      await client.query("ROLLBACK");
      return;
    }
    await client.query(`
      -- Mirrors db/migrations/014_contact_requests.sql.
-- Additive and repeatable. Roll back application code first; retain this table
-- for support history. Drop only after an approved export/retention decision.
-- User-owned assessment participation, independent of Study/Entitlement.
-- Independent append-only learner interaction events, isolated from product snapshot writes.
-- No backfill from product.json or ORM. Only verified Stripe observations qualify.
CREATE TABLE IF NOT EXISTS stripe_payment_receipts (
  environment TEXT NOT NULL,
  order_id TEXT NOT NULL,
  payment_intent_id TEXT NOT NULL,
  live BOOLEAN NOT NULL,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL CHECK (currency ~ '^[a-z]{3}$'),
  paid_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (environment, order_id),
  UNIQUE (environment, payment_intent_id)
);

CREATE TABLE IF NOT EXISTS reporting_page_events (
  event_id UUID PRIMARY KEY,
  visitor_id UUID NOT NULL,
  student_id TEXT,
  event_type TEXT NOT NULL CHECK (event_type IN ('visit', 'course', 'lesson')),
  course_id TEXT,
  lesson_id TEXT,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((event_type = 'visit' AND course_id IS NULL AND lesson_id IS NULL)
      OR (event_type = 'course' AND course_id IS NOT NULL AND lesson_id IS NULL)
      OR (event_type = 'lesson' AND course_id IS NOT NULL AND lesson_id IS NOT NULL))
);
ALTER TABLE reporting_page_events ADD COLUMN IF NOT EXISTS student_id TEXT;
CREATE INDEX IF NOT EXISTS reporting_page_events_time_idx ON reporting_page_events (occurred_at);
CREATE INDEX IF NOT EXISTS reporting_page_events_course_time_idx ON reporting_page_events (course_id, occurred_at) WHERE course_id IS NOT NULL;

-- Mirrors db/migrations/031_reporting_daily.sql.
-- No backfill. The missing value for pre-existing rows stays false, including
-- when the migration is reapplied. All subsequent inserts are projected.
ALTER TABLE reporting_page_events ADD COLUMN IF NOT EXISTS in_daily BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE reporting_page_events ALTER COLUMN in_daily SET DEFAULT TRUE;
CREATE INDEX IF NOT EXISTS reporting_legacy_time_idx ON reporting_page_events (occurred_at) WHERE NOT in_daily;

-- One row per HK date, visitor and course. NULL course identifies a visit.
-- Keep the visitor dimension to obtain exact multi-day distinct counts.
CREATE TABLE IF NOT EXISTS reporting_daily_visitors (
  hk_day DATE NOT NULL,
  visitor_id UUID NOT NULL,
  course_id TEXT,
  hits BIGINT NOT NULL CHECK (hits > 0),
  UNIQUE NULLS NOT DISTINCT (hk_day, visitor_id, course_id)
);

CREATE OR REPLACE FUNCTION reporting_apply_delta() RETURNS trigger
LANGUAGE plpgsql SET search_path FROM CURRENT AS $delta$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    TRUNCATE reporting_daily_visitors;
    RETURN NULL;
  END IF;
  IF TG_OP IN ('DELETE', 'UPDATE') AND OLD.in_daily THEN
    -- Lock before deciding whether the last reference should be removed.
    PERFORM 1 FROM reporting_daily_visitors
      WHERE hk_day = (OLD.occurred_at AT TIME ZONE 'Asia/Hong_Kong')::date
        AND visitor_id = OLD.visitor_id AND course_id IS NOT DISTINCT FROM OLD.course_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Missing reporting daily row'; END IF;
    DELETE FROM reporting_daily_visitors
      WHERE hk_day = (OLD.occurred_at AT TIME ZONE 'Asia/Hong_Kong')::date AND visitor_id = OLD.visitor_id
        AND course_id IS NOT DISTINCT FROM OLD.course_id AND hits = 1;
    IF NOT FOUND THEN
      UPDATE reporting_daily_visitors SET hits = hits - 1
        WHERE hk_day = (OLD.occurred_at AT TIME ZONE 'Asia/Hong_Kong')::date
          AND visitor_id = OLD.visitor_id AND course_id IS NOT DISTINCT FROM OLD.course_id;
    END IF;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.in_daily THEN
    INSERT INTO reporting_daily_visitors(hk_day, visitor_id, course_id, hits)
      VALUES ((NEW.occurred_at AT TIME ZONE 'Asia/Hong_Kong')::date, NEW.visitor_id, NEW.course_id, 1)
      ON CONFLICT (hk_day, visitor_id, course_id)
      DO UPDATE SET hits = reporting_daily_visitors.hits + 1;
  END IF;
  RETURN NULL;
END
$delta$;

CREATE OR REPLACE TRIGGER reporting_sync_daily
  AFTER INSERT OR DELETE OR UPDATE OF occurred_at, visitor_id, course_id, in_daily ON reporting_page_events
  FOR EACH ROW EXECUTE FUNCTION reporting_apply_delta();
CREATE OR REPLACE TRIGGER reporting_reset_daily AFTER TRUNCATE ON reporting_page_events
  FOR EACH STATEMENT EXECUTE FUNCTION reporting_apply_delta();

CREATE TABLE IF NOT EXISTS notification_interaction_events (
 id TEXT PRIMARY KEY,
 user_id TEXT NOT NULL,
 event TEXT NOT NULL,
 notification_id TEXT,
 template_id TEXT,
 broadcast_id TEXT,
 category TEXT,
 language TEXT,
 channel TEXT NOT NULL DEFAULT 'in_app',
 is_test BOOLEAN NOT NULL DEFAULT false,
 filter TEXT,
 occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE notification_interaction_events ADD COLUMN IF NOT EXISTS is_test BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS notification_interaction_user_time_idx ON notification_interaction_events (user_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS notification_interaction_time_idx ON notification_interaction_events (occurred_at);

CREATE TABLE IF NOT EXISTS lesson_assessments (
  user_id TEXT NOT NULL,
  course_id TEXT NOT NULL,
  lesson_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('knowledge', 'application')),
  version INTEGER NOT NULL CHECK (version > 0),
  last_event_id UUID NOT NULL UNIQUE,
  payload_hash CHAR(64) NOT NULL,
  record JSONB NOT NULL,
  PRIMARY KEY (user_id, course_id, lesson_id, kind)
);

CREATE TABLE IF NOT EXISTS contact_requests (
  id UUID PRIMARY KEY,
  client_event_id UUID NOT NULL UNIQUE,
  payload_hash CHAR(64) NOT NULL,
  user_id TEXT,
  first_name TEXT NOT NULL CHECK (char_length(first_name) BETWEEN 1 AND 50),
  last_name TEXT NOT NULL CHECK (char_length(last_name) BETWEEN 1 AND 50),
  email TEXT NOT NULL CHECK (char_length(email) BETWEEN 1 AND 254),
  phone TEXT NOT NULL DEFAULT '' CHECK (char_length(phone) <= 40),
  subject TEXT NOT NULL CHECK (char_length(subject) BETWEEN 1 AND 200),
  message TEXT NOT NULL CHECK (char_length(message) BETWEEN 1 AND 5000),
  consent BOOLEAN NOT NULL CHECK (consent = TRUE),
  locale TEXT NOT NULL CHECK (locale IN ('en-GB', 'zh-CN')),
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'closed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS contact_requests_status_created_idx ON contact_requests (status, created_at DESC);

-- Mirrors db/migrations/017_helpdesk_tickets.sql (Helpdesk Tickets v1);
-- the two copies must declare the same tables, constraints and indexes
-- (pinned by tests/unit/helpdesk-migration.test.ts).
-- Per-day counter behind ticket numbers LG-YYMMDD-NNNN (UTC day).
CREATE TABLE IF NOT EXISTS helpdesk_ticket_counters (
  day TEXT PRIMARY KEY CHECK (day ~ '^[0-9]{6}$'),
  last INTEGER NOT NULL CHECK (last > 0)
);
CREATE TABLE IF NOT EXISTS helpdesk_tickets (
  id UUID PRIMARY KEY,
  number TEXT NOT NULL UNIQUE CHECK (number ~ '^LG-[0-9]{6}-[0-9]{4,}$'),
  user_id TEXT NOT NULL,
  user_email TEXT NOT NULL DEFAULT '' CHECK (char_length(user_email) <= 254),
  user_name TEXT NOT NULL DEFAULT '' CHECK (char_length(user_name) <= 120),
  contact_email TEXT NOT NULL CHECK (char_length(contact_email) BETWEEN 3 AND 254),
  locale TEXT NOT NULL CHECK (locale IN ('en-GB', 'zh-CN')),
  category TEXT NOT NULL CHECK (category IN ('technical_support', 'course_content', 'payments_subscriptions', 'other')),
  subject TEXT NOT NULL CHECK (char_length(subject) BETWEEN 1 AND 120),
  status TEXT NOT NULL CHECK (status IN ('OPEN', 'ASSIGNED', 'WAITING_USER', 'PENDING_CONFIRM', 'CLOSED', 'CANCELLED')),
  assignee_id TEXT,
  assignee_name TEXT,
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  confirm_due_at TIMESTAMPTZ,
  closed_at TIMESTAMPTZ,
  close_reason TEXT CHECK (close_reason IN ('cancelled', 'user_confirmed', 'user_closed', 'auto_confirmed')),
  rating SMALLINT CHECK (rating BETWEEN 1 AND 5),
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  last_message_at TIMESTAMPTZ NOT NULL,
  last_message_by TEXT NOT NULL CHECK (last_message_by IN ('learner', 'agent', 'system')),
  client_event_id UUID NOT NULL UNIQUE,
  payload_hash CHAR(64) NOT NULL,
  suggestion_id UUID,
  unread_by_agent BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE INDEX IF NOT EXISTS helpdesk_tickets_user_activity_idx ON helpdesk_tickets (user_id, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS helpdesk_tickets_activity_idx ON helpdesk_tickets (updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS helpdesk_tickets_status_activity_idx ON helpdesk_tickets (status, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS helpdesk_tickets_confirm_due_idx ON helpdesk_tickets (confirm_due_at) WHERE status = 'PENDING_CONFIRM';
CREATE TABLE IF NOT EXISTS helpdesk_ticket_messages (
  id UUID PRIMARY KEY,
  ticket_id UUID NOT NULL REFERENCES helpdesk_tickets(id),
  author_kind TEXT NOT NULL CHECK (author_kind IN ('learner', 'agent', 'system')),
  author_id TEXT,
  author_name TEXT,
  body TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 5000),
  internal BOOLEAN NOT NULL DEFAULT FALSE,
  attachment_ids UUID[] NOT NULL DEFAULT '{}' CHECK (cardinality(attachment_ids) <= 5),
  client_event_id UUID UNIQUE,
  payload_hash CHAR(64),
  created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS helpdesk_ticket_messages_ticket_idx ON helpdesk_ticket_messages (ticket_id, created_at, id);
CREATE TABLE IF NOT EXISTS helpdesk_attachments (
  id UUID PRIMARY KEY,
  ticket_id UUID NOT NULL REFERENCES helpdesk_tickets(id),
  message_id UUID NOT NULL REFERENCES helpdesk_ticket_messages(id),
  uploader_kind TEXT NOT NULL CHECK (uploader_kind IN ('learner', 'agent')),
  file_name TEXT NOT NULL CHECK (char_length(file_name) BETWEEN 1 AND 255),
  content_type TEXT NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/pdf', 'text/plain', 'text/csv', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')),
  size_bytes INTEGER NOT NULL CHECK (size_bytes BETWEEN 1 AND 10485760),
  storage_key TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS helpdesk_attachments_ticket_idx ON helpdesk_attachments (ticket_id);
-- CloudEvents 1.0 field names. One row per accepted command. client_event_id
-- carries the Idempotency-Key of the command that produced the event.
CREATE TABLE IF NOT EXISTS helpdesk_ticket_events (
  id UUID PRIMARY KEY,
  specversion TEXT NOT NULL DEFAULT '1.0' CHECK (specversion = '1.0'),
  source TEXT NOT NULL DEFAULT '/portal/helpdesk',
  type TEXT NOT NULL CHECK (type LIKE 'com.ilovelearningguide.helpdesk.ticket.%'),
  subject UUID NOT NULL REFERENCES helpdesk_tickets(id),
  time TIMESTAMPTZ NOT NULL,
  datacontenttype TEXT NOT NULL DEFAULT 'application/json',
  data JSONB NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  client_event_id UUID UNIQUE,
  payload_hash CHAR(64),
  UNIQUE (subject, sequence)
);
CREATE TABLE IF NOT EXISTS helpdesk_ticket_tags (
  ticket_id UUID NOT NULL REFERENCES helpdesk_tickets(id),
  tag TEXT NOT NULL CHECK (char_length(tag) BETWEEN 1 AND 32),
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (ticket_id, tag)
);
CREATE INDEX IF NOT EXISTS helpdesk_ticket_tags_tag_idx ON helpdesk_ticket_tags (tag);

-- Mirrors db/migrations/018_helpdesk_v2.sql (Helpdesk v2: flag + AI assist
-- log); same parity rule as 017 above.
ALTER TABLE helpdesk_tickets ADD COLUMN IF NOT EXISTS flagged_at TIMESTAMPTZ;
ALTER TABLE helpdesk_tickets ADD COLUMN IF NOT EXISTS flagged_by TEXT;
CREATE INDEX IF NOT EXISTS helpdesk_tickets_flagged_idx ON helpdesk_tickets (updated_at DESC, id DESC) WHERE flagged_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS helpdesk_assist_log (
  id UUID PRIMARY KEY,
  learner_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('submit', 'chat', 'chip')),
  locale TEXT NOT NULL CHECK (locale IN ('en-GB', 'zh-CN')),
  question TEXT NOT NULL CHECK (char_length(question) BETWEEN 1 AND 500),
  faq_id UUID,
  faq_question TEXT CHECK (char_length(faq_question) <= 200),
  answer TEXT CHECK (char_length(answer) <= 4000),
  feedback TEXT CHECK (feedback IN ('helpful', 'not_helpful', 'solved', 'declined', 'edited')),
  ticket_id UUID REFERENCES helpdesk_tickets(id),
  client_event_id UUID UNIQUE,
  payload_hash CHAR(64),
  created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS helpdesk_assist_log_learner_idx ON helpdesk_assist_log (learner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS helpdesk_assist_log_ticket_idx ON helpdesk_assist_log (ticket_id, created_at, id) WHERE ticket_id IS NOT NULL;

-- Mirrors db/migrations/019_helpdesk_outcome_delivery.sql (whether Admin
-- confirmed an assist outcome); same parity rule as 017 above.
ALTER TABLE helpdesk_assist_log ADD COLUMN IF NOT EXISTS feedback_delivered_at TIMESTAMPTZ;
ALTER TABLE helpdesk_assist_log ADD COLUMN IF NOT EXISTS feedback_attempted_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS helpdesk_assist_log_undelivered_idx ON helpdesk_assist_log (feedback_attempted_at NULLS FIRST, created_at, id) WHERE feedback IS NOT NULL AND feedback_delivered_at IS NULL;

-- Mirrors db/migrations/020_helpdesk_ai_ratings.sql (the AI service rating
-- and the offered alternatives); same parity rule as 017 above.
CREATE TABLE IF NOT EXISTS helpdesk_ai_ratings (
  run_id UUID PRIMARY KEY REFERENCES helpdesk_assist_log(id),
  learner_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('submit', 'chat', 'chip')),
  rating SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
  created_at TIMESTAMPTZ NOT NULL
);
ALTER TABLE helpdesk_assist_log ADD COLUMN IF NOT EXISTS alternatives JSONB;

-- Mirrors db/migrations/022_helpdesk_order_link.sql (the learner's own order an
-- enquiry is about); same parity rule as 017 above.
ALTER TABLE helpdesk_tickets ADD COLUMN IF NOT EXISTS order_id TEXT CHECK (order_id IS NULL OR char_length(order_id) BETWEEN 1 AND 64);

-- Mirrors db/migrations/023_helpdesk_chat_sessions.sql (v5 chat sessions and the
-- assist log's turn columns); same parity rule as 017 above.
CREATE TABLE IF NOT EXISTS helpdesk_chat_sessions (
  id UUID PRIMARY KEY,
  learner_id TEXT NOT NULL,
  locale TEXT NOT NULL CHECK (locale IN ('en-GB', 'zh-CN')),
  release_version INTEGER CHECK (release_version IS NULL OR release_version >= 1),
  started_at TIMESTAMPTZ NOT NULL,
  last_turn_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ,
  end_reason TEXT CHECK (end_reason IN ('idle', 'ended_by_learner', 'handover', 'ticket')),
  turns SMALLINT NOT NULL DEFAULT 0 CHECK (turns >= 0),
  unsolved_streak SMALLINT NOT NULL DEFAULT 0 CHECK (unsolved_streak >= 0),
  current_node_id UUID,
  signals TEXT[] NOT NULL DEFAULT '{}' CHECK (signals <@ ARRAY['trial_ending', 'payment_failed', 'payment_pending', 'recent_purchase', 'subscription_cancelled', 'subscription_expired', 'email_unverified', 'open_ticket_waiting', 'from_order']::text[]),
  CHECK ((ended_at IS NULL) = (end_reason IS NULL))
);
CREATE INDEX IF NOT EXISTS helpdesk_chat_sessions_learner_idx ON helpdesk_chat_sessions (learner_id, last_turn_at DESC);
ALTER TABLE helpdesk_assist_log ADD COLUMN IF NOT EXISTS session_id UUID REFERENCES helpdesk_chat_sessions(id);
ALTER TABLE helpdesk_assist_log ADD COLUMN IF NOT EXISTS turn_index SMALLINT CHECK (turn_index IS NULL OR turn_index >= 1);
ALTER TABLE helpdesk_assist_log ADD COLUMN IF NOT EXISTS node_id UUID;
ALTER TABLE helpdesk_assist_log ADD COLUMN IF NOT EXISTS parent_node_id UUID;
ALTER TABLE helpdesk_assist_log ADD COLUMN IF NOT EXISTS via TEXT CHECK (via IN ('typed', 'follow_up', 'option', 'starter', 'signal', 'alternative'));
ALTER TABLE helpdesk_assist_log ADD COLUMN IF NOT EXISTS kind TEXT CHECK (kind IN ('answer', 'smalltalk', 'clarify', 'no_match', 'handover'));
ALTER TABLE helpdesk_assist_log ADD COLUMN IF NOT EXISTS intent TEXT CHECK (intent IN ('question', 'own_account', 'someone_else', 'exception', 'private_data', 'instructions', 'off_topic', 'greeting', 'farewell', 'vague', 'clarify'));
ALTER TABLE helpdesk_assist_log ADD COLUMN IF NOT EXISTS guard TEXT CHECK (guard IN ('passed', 'fallback', 'missing', 'too_long', 'link', 'email', 'digit', 'markup', 'blocked_phrase', 'ai_filler', 'script', 'ungrounded', 'not_covered', 'timeout', 'error'));
ALTER TABLE helpdesk_assist_log ADD COLUMN IF NOT EXISTS release_version INTEGER CHECK (release_version IS NULL OR release_version >= 1);
ALTER TABLE helpdesk_assist_log ADD COLUMN IF NOT EXISTS trace_id TEXT CHECK (trace_id ~ '^[0-9a-f]{32}$');
ALTER TABLE helpdesk_assist_log ADD COLUMN IF NOT EXISTS signals TEXT[] CHECK (signals <@ ARRAY['trial_ending', 'payment_failed', 'payment_pending', 'recent_purchase', 'subscription_cancelled', 'subscription_expired', 'email_unverified', 'open_ticket_waiting', 'from_order']::text[]);
ALTER TABLE helpdesk_assist_log ADD COLUMN IF NOT EXISTS blocks TEXT[] CHECK (cardinality(blocks) <= 3);
ALTER TABLE helpdesk_assist_log ADD COLUMN IF NOT EXISTS expanded BOOLEAN;
ALTER TABLE helpdesk_assist_log ADD COLUMN IF NOT EXISTS covered BOOLEAN;
ALTER TABLE helpdesk_assist_log ADD COLUMN IF NOT EXISTS texts JSONB;
CREATE UNIQUE INDEX IF NOT EXISTS helpdesk_assist_log_session_turn_idx ON helpdesk_assist_log (session_id, turn_index) WHERE session_id IS NOT NULL;

-- Mirrors db/migrations/026_helpdesk_rate_hits.sql (exact learner-side rate
-- limits: one row per admitted attempt, counted under an advisory lock); same
-- parity rule as 017 above.
CREATE TABLE IF NOT EXISTS helpdesk_rate_hits (
  id BIGSERIAL PRIMARY KEY,
  key TEXT NOT NULL CHECK (char_length(key) BETWEEN 1 AND 160),
  hit_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS helpdesk_rate_hits_key_idx ON helpdesk_rate_hits (key, hit_at);
-- Mirrors db/migrations/024_helpdesk_flywheel.sql (v5 Part G: the retention
-- marker, the job runs, the paging indexes and the ticket-outcome view); same
-- parity rule as 017 above.
ALTER TABLE helpdesk_assist_log ADD COLUMN IF NOT EXISTS scrubbed_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS helpdesk_assist_log_created_idx ON helpdesk_assist_log (created_at, id);
CREATE INDEX IF NOT EXISTS helpdesk_assist_log_retention_idx ON helpdesk_assist_log (created_at, id) WHERE scrubbed_at IS NULL;
CREATE INDEX IF NOT EXISTS helpdesk_tickets_user_created_idx ON helpdesk_tickets (user_id, created_at, id);
CREATE INDEX IF NOT EXISTS helpdesk_ticket_messages_agent_reply_idx ON helpdesk_ticket_messages (ticket_id, created_at DESC, id DESC) WHERE author_kind = 'agent' AND internal = FALSE;
CREATE TABLE IF NOT EXISTS helpdesk_job_runs (
  id UUID PRIMARY KEY,
  job TEXT NOT NULL CHECK (job IN ('assist_retention')),
  run_day DATE NOT NULL,
  trigger TEXT NOT NULL CHECK (trigger IN ('schedule', 'manual')),
  status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
  attempts SMALLINT NOT NULL DEFAULT 1 CHECK (attempts >= 1),
  started_at TIMESTAMPTZ NOT NULL,
  finished_at TIMESTAMPTZ,
  cutoff TIMESTAMPTZ NOT NULL,
  rows_scrubbed INTEGER NOT NULL DEFAULT 0 CHECK (rows_scrubbed >= 0),
  more_due BOOLEAN NOT NULL DEFAULT FALSE,
  instance TEXT CHECK (char_length(instance) <= 120),
  requested_by_id TEXT CHECK (char_length(requested_by_id) BETWEEN 1 AND 128),
  requested_by_name TEXT CHECK (char_length(requested_by_name) <= 120),
  client_event_id UUID UNIQUE,
  error_code TEXT CHECK (char_length(error_code) <= 64),
  CHECK ((trigger = 'manual') = (requested_by_id IS NOT NULL)),
  CHECK ((status = 'running') = (finished_at IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS helpdesk_job_runs_daily_idx ON helpdesk_job_runs (job, run_day) WHERE trigger = 'schedule';
CREATE INDEX IF NOT EXISTS helpdesk_job_runs_recent_idx ON helpdesk_job_runs (job, started_at DESC, id DESC);
CREATE OR REPLACE VIEW helpdesk_assist_outcomes AS SELECT a.id AS assist_id,
    t.id AS ticket_id,
    (a.ticket_id IS NOT NULL) AS ticket_linked,
    t.created_at AS ticket_created_at,
    t.status AS ticket_status,
    t.close_reason,
    t.closed_at,
    COALESCE(t.close_reason IN ('user_confirmed', 'auto_confirmed'), FALSE) AS resolved_by_agent,
    r.id AS agent_reply_id,
    r.created_at AS agent_reply_at
  FROM helpdesk_assist_log a
  LEFT JOIN LATERAL (
    (SELECT x.id, x.created_at, x.status, x.close_reason, x.closed_at FROM helpdesk_tickets x WHERE x.id = a.ticket_id)
    UNION ALL
    (SELECT y.id, y.created_at, y.status, y.close_reason, y.closed_at FROM helpdesk_tickets y
      WHERE a.ticket_id IS NULL AND y.user_id = a.learner_id AND y.created_at >= a.created_at AND y.created_at < a.created_at + INTERVAL '24 hours'
      ORDER BY y.created_at, y.id LIMIT 1)
  ) t ON TRUE
  LEFT JOIN LATERAL (
    SELECT m.id, m.created_at FROM helpdesk_ticket_messages m
    WHERE m.ticket_id = t.id AND m.author_kind = 'agent' AND m.internal = FALSE
    ORDER BY m.created_at DESC, m.id DESC LIMIT 1
  ) r ON TRUE;

      CREATE TABLE IF NOT EXISTS app_files (
          path TEXT PRIMARY KEY,
          storage TEXT NOT NULL CHECK (storage IN ('db', 's3')),
          content TEXT,
          s3_key TEXT,
          byte_size INTEGER NOT NULL DEFAULT 0,
          content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS app_files_path_prefix_idx ON app_files (path text_pattern_ops);
        CREATE TABLE IF NOT EXISTS data_migrations (
          id TEXT PRIMARY KEY,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS orm_rows (
          table_name TEXT NOT NULL,
          id TEXT NOT NULL,
          payload JSONB NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (table_name, id)
        );
CREATE INDEX IF NOT EXISTS orm_sessions_token_hash_idx ON orm_rows ((payload->>'tokenHash')) WHERE table_name = 'sessions';
        -- Mirrors db/migrations/025_auth_identity_keys.sql.
CREATE UNIQUE INDEX IF NOT EXISTS orm_users_email_key ON orm_rows ((lower(btrim(payload->>'email'))))
WHERE table_name = 'users' AND nullif(btrim(payload->>'email'), '') IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS orm_accounts_provider_subject_key ON orm_rows ((payload->>'provider'), (payload->>'providerSubject'))
WHERE table_name = 'accounts';
CREATE UNIQUE INDEX IF NOT EXISTS orm_email_binding_token_hash_key ON orm_rows ((payload->>'tokenHash'))
WHERE table_name = 'emailBindingTokens';
        -- Mirrors db/migrations/012_study_group_persistence.sql so a boot with
        -- no schema job self-heals (010 precedent); the two copies must
        -- declare the same tables and constraints
        -- (pinned by tests/unit/study-group-migration-parity.test.ts).
        CREATE TABLE IF NOT EXISTS study_groups (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          course_id TEXT NOT NULL,
          about TEXT NOT NULL,
          host_user_id TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('active', 'cancelled')),
          created_at TIMESTAMPTZ NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL
        );
        CREATE TABLE IF NOT EXISTS study_group_memberships (
          id TEXT PRIMARY KEY,
          group_id TEXT NOT NULL REFERENCES study_groups(id),
          user_id TEXT NOT NULL,
          role TEXT NOT NULL CHECK (role IN ('host', 'member')),
          joined_at TIMESTAMPTZ NOT NULL,
          left_at TIMESTAMPTZ,
          UNIQUE (group_id, user_id)
        );
        CREATE INDEX IF NOT EXISTS study_group_memberships_active_user_idx
          ON study_group_memberships (user_id) WHERE left_at IS NULL;
        CREATE TABLE IF NOT EXISTS live_sessions (
          id TEXT PRIMARY KEY,
          group_id TEXT NOT NULL REFERENCES study_groups(id),
          title TEXT NOT NULL,
          related_lesson_id TEXT,
          starts_at TIMESTAMPTZ NOT NULL,
          duration_seconds INTEGER NOT NULL CHECK (duration_seconds IN (1800, 2700, 3600, 5400)),
          max_participants INTEGER NOT NULL CHECK (max_participants BETWEEN 2 AND 6),
          focus TEXT,
          ai_tutor_enabled BOOLEAN NOT NULL,
          livekit_project_id TEXT,                -- immutable once provisioning was attempted / live
          status TEXT NOT NULL CHECK (status IN ('scheduled', 'live', 'completed', 'removed')),
          occupancy INTEGER NOT NULL DEFAULT 0 CHECK (occupancy >= 0),
          started_at TIMESTAMPTZ,
          completed_at TIMESTAMPTZ,
          created_at TIMESTAMPTZ NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL,
          CHECK (occupancy <= max_participants)   -- capacity backstop (hazard 1)
        );
        CREATE INDEX IF NOT EXISTS live_sessions_group_idx ON live_sessions (group_id);
        -- Mirrors 032 for both existing rows and new databases.
        ALTER TABLE live_sessions ADD COLUMN IF NOT EXISTS schedule_aliases TEXT[] NOT NULL DEFAULT '{}';
        ALTER TABLE live_sessions ADD COLUMN IF NOT EXISTS pending_reschedule JSONB;
        CREATE INDEX IF NOT EXISTS live_sessions_pending_reschedule_idx
          ON live_sessions ((pending_reschedule->>'availableAt'), id) WHERE pending_reschedule IS NOT NULL;
        -- 10/20/30/40-minute Sessions (owner 2026-10-29), keeping the earlier
        -- 45/60/90 for stored rows: swap 012's column CHECK for a named wider
        -- one. Idempotent boot self-heal mirroring
        -- db/migrations/021_live_session_short_durations.sql.
        ALTER TABLE live_sessions DROP CONSTRAINT IF EXISTS live_sessions_duration_seconds_check;
        ALTER TABLE live_sessions DROP CONSTRAINT IF EXISTS live_sessions_duration_seconds_v2_check;
        ALTER TABLE live_sessions ADD CONSTRAINT live_sessions_duration_seconds_v2_check
          CHECK (duration_seconds IN (600, 1200, 1800, 2400, 2700, 3600, 5400));
        CREATE TABLE IF NOT EXISTS study_group_attendance_intents (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES live_sessions(id),
          user_id TEXT NOT NULL,
          planned_at TIMESTAMPTZ NOT NULL,
          cancelled_at TIMESTAMPTZ,
          UNIQUE (session_id, user_id)
        );
        CREATE TABLE IF NOT EXISTS study_group_presences (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES live_sessions(id),
          user_id TEXT NOT NULL,
          requested_at TEXT NOT NULL,             -- "<ISO>#00000001" receipt string (enter route)
          entered_at TIMESTAMPTZ,
          left_at TIMESTAMPTZ,
          phase TEXT NOT NULL CHECK (phase IN ('waiting', 'live')),
          livekit_participant_sid TEXT,           -- legacy (audit F-5), no longer written
          last_seen_at TIMESTAMPTZ,               -- seat lease: last entry or heartbeat (016)
          UNIQUE (session_id, user_id)            -- one row per user+session; re-entry flips left_at
        );
        CREATE INDEX IF NOT EXISTS study_group_presences_seated_idx
          ON study_group_presences (session_id) WHERE entered_at IS NOT NULL AND left_at IS NULL;
        -- Audit F-5: add the seat's current LiveKit connection id to databases
        -- whose study_group_presences predates the column (the CREATE above
        -- only fires on a fresh table); idempotent boot self-heal mirroring
        -- db/migrations/013_study_group_presence_connection_sid.sql.
        ALTER TABLE study_group_presences ADD COLUMN IF NOT EXISTS livekit_participant_sid TEXT;
        -- Seat lease (QA 2026-10-19 redesign): same idempotent self-heal,
        -- mirroring db/migrations/016_study_group_presence_last_seen.sql.
        ALTER TABLE study_group_presences ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ;
        CREATE TABLE IF NOT EXISTS study_group_meetings (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES live_sessions(id),
          started_at TIMESTAMPTZ NOT NULL,
          ended_at TIMESTAMPTZ,
          UNIQUE (session_id)                     -- one meeting row per session
        );
        CREATE TABLE IF NOT EXISTS study_group_reminders (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES live_sessions(id),
          user_id TEXT NOT NULL,
          sent_at TIMESTAMPTZ NOT NULL,
          UNIQUE (session_id, user_id)            -- reminder de-dup (hazard 4)
        );
        CREATE TABLE IF NOT EXISTS study_group_tutor_requests (
          id TEXT PRIMARY KEY,
          seq BIGSERIAL NOT NULL,                 -- receipt order tie-break (received_at + seq)
          session_id TEXT NOT NULL REFERENCES live_sessions(id),
          user_id TEXT NOT NULL,
          client_event_id TEXT NOT NULL,
          text TEXT NOT NULL,
          received_at TIMESTAMPTZ NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('queued', 'in_flight', 'answered', 'dead_letter')),
          lease_owner TEXT,
          lease_expires_at TIMESTAMPTZ,           -- claim lease (60 s)
          next_attempt_at TIMESTAMPTZ,            -- retry schedule / claimable-at; NULL = claimable now
          attempts INTEGER NOT NULL DEFAULT 0,
          terminal_reason TEXT,                   -- 'answered' | 'model_failed' | 'attempts_exhausted' (legacy rows may carry 'course_material_absent')
          outbox_message_id TEXT,                 -- set when an answer was handed to the outbox
          answered_at TIMESTAMPTZ,
          UNIQUE (session_id, user_id, client_event_id)   -- enqueue idempotency (external id)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS study_group_tutor_requests_single_flight_uidx
          ON study_group_tutor_requests (session_id) WHERE status = 'in_flight';  -- one in-flight per session (hazard 2)
        CREATE INDEX IF NOT EXISTS study_group_tutor_requests_claim_idx
          ON study_group_tutor_requests (session_id, status, received_at, seq);
        CREATE TABLE IF NOT EXISTS study_group_outbox (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL CHECK (kind IN ('room_message')),  -- later slices extend the CHECK
          dedupe_key TEXT NOT NULL UNIQUE,        -- tutor request id == LiveKit messageId
          session_id TEXT NOT NULL REFERENCES live_sessions(id),
          payload JSONB NOT NULL,                 -- { room, projectId, text, messageId, mode } ('mode' optional on legacy rows)
          status TEXT NOT NULL CHECK (status IN ('queued', 'sending', 'delivered', 'failed', 'dead')),
          attempts INTEGER NOT NULL DEFAULT 0,
          lease_owner TEXT,
          lease_expires_at TIMESTAMPTZ,
          next_attempt_at TIMESTAMPTZ,
          failure_class TEXT,                     -- redacted gateway failure code
          created_at TIMESTAMPTZ NOT NULL,
          delivered_at TIMESTAMPTZ
        );
        CREATE INDEX IF NOT EXISTS study_group_outbox_claim_idx
          ON study_group_outbox (status, next_attempt_at);
        -- Scoped reads (review 2026-11-03 H2), mirroring
        -- db/migrations/027_study_group_scope_indexes.sql. After the outbox and
        -- presence tables: on an empty database an index before its table fails.
        CREATE INDEX IF NOT EXISTS study_group_outbox_session_idx
          ON study_group_outbox (session_id);
        CREATE INDEX IF NOT EXISTS study_group_presences_open_user_idx
          ON study_group_presences (user_id) WHERE left_at IS NULL;
        CREATE TABLE IF NOT EXISTS study_group_token_log (
          id BIGSERIAL PRIMARY KEY,               -- append-only; replaces token-issuance.log
          line TEXT NOT NULL,                     -- encrypted issuance line, no token, no secret
          issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS study_group_webhook_receipts (
          receipt_id TEXT PRIMARY KEY,            -- provider receipt id (unique receipt id)
          event_type TEXT NOT NULL,
          session_id TEXT,                        -- resolved room name at processing time (slice 2)
          payload JSONB NOT NULL,
          status TEXT NOT NULL DEFAULT 'received'
            CHECK (status IN ('received', 'processed', 'ignored', 'failed')),
          failure_class TEXT,
          received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          processed_at TIMESTAMPTZ
        );
        CREATE INDEX IF NOT EXISTS study_group_webhook_receipts_received_idx
          ON study_group_webhook_receipts (received_at);
      `);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function bootstrapSchema(): Promise<void> {
  // Fast path: a current schema is answered by one cheap probe query, with no
  // DDL, no advisory lock, and therefore no lock interaction with live traffic
  // on every process start.
  if (await schemaIsCurrent()) return;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await runSchemaBatchOnce();
      return;
    } catch (error) {
      if (!isRetryableSchemaLockError(error) || attempt >= SCHEMA_BATCH_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, 150 * attempt));
    }
  }
}

export async function query<T extends QueryResultRow = QueryResultRow>(text: string, params?: unknown[]) {
  await ensureSchema();
  return getPool().query<T>(text, params);
}
