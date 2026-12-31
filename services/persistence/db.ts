import { Pool, type PoolClient, type QueryResultRow } from "pg";
import { portalRuntime } from "../portalRuntime";
import { resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";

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

const DEFAULT_POOL_MAX = 10;

// Count every process that can overlap (including during a rollout) and its
// main thread plus API workers. The budget excludes Admin and maintenance.
export function portalPoolLimit(env: Record<string, string | undefined>) {
  const budget = env.PORTAL_DB_CONNECTION_BUDGET;
  const processes = env.PORTAL_DB_MAX_PROCESSES;
  const shared = env.PG_APP_CONNECTION_BUDGET !== undefined ||
    env.PG_APP_LEGACY_CONNECTIONS !== undefined || env.ADMIN_DB_CONNECTION_BUDGET !== undefined;
  const pair = env.PORTAL_HTTP_PROCESSES === "2";
  if (env.PORTAL_HTTP_PROCESSES !== undefined && env.PORTAL_HTTP_PROCESSES !== "1" && !pair) {
    throw new Error("Invalid PORTAL_HTTP_PROCESSES");
  }
  if (pair && (!shared || env.PORTAL_API_WORKERS)) {
    throw new Error("Two HTTP processes require explicit connection budgets and no API workers");
  }
  if (!shared && budget === undefined && processes === undefined) return DEFAULT_POOL_MAX;
  function positive(key: string, raw?: string) {
    if (!raw || !/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
      throw new Error(key + " must be a positive integer");
    }
    return Number(raw);
  }
  const total = positive("PORTAL_DB_CONNECTION_BUDGET", budget);
  if (shared) {
    // Both services validate the same physical cluster envelope. Old
    // allocations remain reserved until those processes actually exit.
    const cluster = positive("PG_APP_CONNECTION_BUDGET", env.PG_APP_CONNECTION_BUDGET);
    const admin = env.ADMIN_DB_CONNECTION_BUDGET === "0" ? 0 :
      positive("ADMIN_DB_CONNECTION_BUDGET", env.ADMIN_DB_CONNECTION_BUDGET);
    const legacy = env.PG_APP_LEGACY_CONNECTIONS ?? "0";
    const reserved = legacy === "0" ? 0 : positive("PG_APP_LEGACY_CONNECTIONS", legacy);
    if (total + admin + reserved > cluster) throw new Error("PG_APP_CONNECTION_BUDGET exceeded");
  }
  const replicas = positive("PORTAL_DB_MAX_PROCESSES", processes);
  const workers = env.PORTAL_API_WORKERS ? positive("PORTAL_API_WORKERS", env.PORTAL_API_WORKERS) : 0;
  const perInstance = pair ? 2 : workers + 1;
  const max = Math.floor(total / (replicas * perInstance));
  // Helpdesk holds a session advisory lock while its job borrows a second client.
  if (max < 2) throw new Error("PORTAL_DB_CONNECTION_BUDGET must allow at least two connections per pool");
  return Math.min(DEFAULT_POOL_MAX, max);
}

export function getPool() {
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) throw new Error("DATABASE_URL is not configured");
  if (!pool) {
    const max = portalPoolLimit(process.env);
    // Next instrumentation and handlers may bundle db.ts separately. With a
    // budget, share one Pool per JS runtime. Worker threads have distinct globals.
    const host = process.env.PORTAL_DB_CONNECTION_BUDGET === undefined
      ? undefined : globalThis as typeof globalThis & { __lgPortalPool?: Pool };
    const existing = host?.__lgPortalPool;
    if (existing && (existing.options.max !== max || existing.options.connectionString !== connectionString)) {
      throw new Error("Portal pool configuration differs between modules");
    }
    pool = existing ?? new Pool({
      connectionString,
      max,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      ssl: postgresSsl(connectionString)
    });
    if (!existing) {
      const runtime = portalRuntime();
      const current = pool;
      if (runtime) (runtime.closePools ??= new Set()).add(() => current.end());
      // pg-pool only forwards idle errors. A checked-out connection can die
      // between statements as well. A single socket loss may emit both a
      // backend error and an end error. Never log a client or replay writes.
      const reported = new WeakSet<PoolClient>();
      const onDisconnect = (_error: Error, client: PoolClient) => {
        if (reported.has(client)) return;
        reported.add(client);
        console.warn("PostgreSQL connection lost");
      };
      pool.on("error", onDisconnect);
      pool.on("connect", client => client.on("error", error => onDisconnect(error, client)));
    }
    if (host) host.__lgPortalPool = pool;
  }
  return pool;
}

export async function ensureSchema() {
  if (!schemaReady) {
    schemaReady = bootstrapSchema().then(async () => {
      // Once a source has taken ownership, a replacement instance with stale
      // configuration cannot silently resume the legacy polling path.
      const { rows: [origin] } = await getPool().query("SELECT source FROM course_delivery_origin WHERE singleton");
      if (origin && origin.source !== process.env.COURSE_SYNC_SOURCE?.trim()) {
        throw new Error("Portal course source differs from the configured delivery source");
      }
    }).catch((error) => {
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
    AND to_regclass('product_row_state') IS NOT NULL
    AND to_regclass('orm_study_user_idx') IS NOT NULL
    AND to_regclass('live_sessions_status_start_idx') IS NOT NULL
    AND to_regclass('orm_notifications_user_idx') IS NOT NULL
    AND to_regclass('orm_course_slug_idx') IS NOT NULL
    AND to_regclass('orm_course_conflict_idx') IS NOT NULL
    AND to_regclass('orm_course_admin_idx') IS NOT NULL
    AND to_regclass('orm_notice_mail_log_idx') IS NOT NULL
    AND to_regclass('orm_notice_event_idx') IS NOT NULL
    AND to_regclass('orm_mail_candidates_idx') IS NOT NULL
    AND EXISTS (SELECT FROM pg_trigger WHERE tgrelid=to_regclass('study_group_presences')
      AND tgname='study_group_seat_clock' AND tgenabled IN ('O','A')
      AND tgfoid=to_regprocedure('keep_open_seat_clock()') AND tgtype=19 AND tgqual IS NOT NULL)
    AND EXISTS (SELECT FROM pg_trigger WHERE tgrelid=to_regclass('study_group_memberships')
      AND tgname='study_group_member_active' AND tgenabled IN ('O','A')
      AND tgfoid=to_regprocedure('require_active_membership_group()') AND tgtype=21 AND tgqual IS NOT NULL)
    AND to_regclass('registration_position') IS NOT NULL
    AND to_regclass('orm_verification_user_idx') IS NOT NULL
    AND to_regclass('orm_verification_hash_idx') IS NOT NULL
    AND to_regclass('orm_notifications_position_idx') IS NOT NULL
    AND EXISTS (SELECT FROM pg_attribute WHERE attrelid=to_regclass('product_row_state')
          AND attname='registration_rows' AND NOT attisdropped)
    AND (SELECT count(*) FROM pg_trigger WHERE tgrelid=to_regclass('orm_rows') AND tgenabled IN ('O','A')
          AND tgfoid=to_regprocedure('invalidate_product_row_state()')
          AND tgname IN ('registration_token_added','registration_token_changed','registration_token_removed')) = 3
    AND to_regclass('orm_account_user_idx') IS NOT NULL
    AND to_regclass('orm_due_access_idx') IS NOT NULL
    AND to_regclass('study_groups_active_host_course_idx') IS NOT NULL
    AND EXISTS (SELECT FROM pg_attribute WHERE attrelid=to_regclass('product_row_state')
      AND attname='ordered_rows' AND NOT attisdropped)
    AND EXISTS (SELECT FROM pg_attribute WHERE attrelid=to_regclass('product_row_state')
      AND attname='notice_rows' AND NOT attisdropped)
    AND EXISTS (SELECT FROM pg_attribute WHERE attrelid=to_regclass('orm_rows')
      AND attname='study_position' AND NOT attisdropped AND atttypid='bigint'::regtype)
    AND to_regclass('orm_event_position_idx') IS NOT NULL
    AND to_regclass('orm_sessions_user_idx') IS NOT NULL
    AND to_regclass('orm_study_replay_idx') IS NOT NULL
    AND (SELECT count(*) FROM pg_trigger WHERE tgenabled IN ('O','A')
          AND tgfoid = to_regprocedure('invalidate_product_row_state()')
          AND (tgname NOT IN ('product_rows_changed','product_rows_removed','product_rows_added')
            OR (position('notifications' in pg_get_triggerdef(oid)) > 0
              AND position('notificationLog' in pg_get_triggerdef(oid)) > 0
              AND position('notificationTemplates' in pg_get_triggerdef(oid)) > 0))
          AND (tgname NOT IN ('product_rows_changed','product_rows_removed')
            OR (position('doc:adminCatalogueSnapshot' in pg_get_triggerdef(oid)) > 0
              AND position('doc:notificationJobState' in pg_get_triggerdef(oid)) > 0))
          AND ((tgrelid = to_regclass('app_files') AND tgname IN ('product_file_changed','product_files_cleared'))
            OR (tgrelid = to_regclass('orm_rows') AND tgname IN
              ('product_rows_added','product_rows_changed','product_rows_removed','product_rows_cleared')))) = 6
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
  ) AS ready, to_regclass('orm_notification_log_position_idx') IS NOT NULL AS log_position,
  (to_regclass('orm_reset_user_idx') IS NOT NULL
    AND to_regclass('orm_reset_hash_idx') IS NOT NULL
    AND EXISTS (SELECT FROM pg_attribute WHERE attrelid=to_regclass('product_row_state')
          AND attname='reset_rows' AND NOT attisdropped)
    AND (SELECT count(*) FROM pg_trigger WHERE tgrelid=to_regclass('orm_rows') AND tgenabled IN ('O','A')
          AND tgfoid=to_regprocedure('invalidate_product_row_state()')
          AND tgname IN ('reset_token_added','reset_token_changed','reset_token_removed')) = 3) AS reset_projection,
  (EXISTS (SELECT FROM pg_attribute WHERE attrelid=to_regclass('study_group_memberships')
       AND attname='room_generation' AND NOT attisdropped)
   AND EXISTS (SELECT FROM pg_attribute WHERE attrelid=to_regclass('study_group_attendance_intents')
       AND attname='plan_generation' AND NOT attisdropped)) AS group_generations,
  (EXISTS (SELECT FROM pg_attribute WHERE attrelid=to_regclass('product_row_state')
       AND attname='conversation_rows' AND NOT attisdropped AND attnotnull AND atttypid='boolean'::regtype)
   AND EXISTS (SELECT FROM pg_index WHERE indexrelid=to_regclass('orm_conversation_user_idx')
       AND indrelid=to_regclass('orm_rows') AND indisvalid)
   AND (SELECT count(*) FROM pg_trigger WHERE tgrelid=to_regclass('orm_rows') AND tgenabled IN ('O','A')
       AND tgfoid=to_regprocedure('invalidate_product_row_state()') AND tgqual IS NOT NULL
       AND (tgname,tgtype) IN (('conversation_added',5),('conversation_removed',9),('conversation_changed',17))) = 3
  ) AS conversation_projection,
  (to_regclass('auth_overlay') IS NOT NULL AND to_regclass('auth_users_email_idx') IS NOT NULL
    AND to_regclass('auth_sessions_owner_idx') IS NOT NULL
    AND to_regclass('auth_password_resets_order_idx') IS NOT NULL
    AND to_regclass('auth_password_resets_open_idx') IS NOT NULL
    AND EXISTS (SELECT FROM pg_attribute WHERE attrelid=to_regclass('product_row_state')
      AND attname='auth_reset_ready' AND NOT attisdropped AND attnotnull)
    AND to_regclass('auth_verification_order_idx') IS NOT NULL
    AND EXISTS (SELECT FROM pg_attribute WHERE attrelid=to_regclass('auth_verification')
      AND attname='delivery_pending' AND NOT attisdropped AND attnotnull AND atttypid='boolean'::regtype)
    AND to_regclass('auth_verification_time_idx') IS NOT NULL
    AND to_regclass('auth_verification_open_idx') IS NOT NULL
    AND to_regclass('auth_verification_legacy_idx') IS NOT NULL
    AND to_regprocedure('auth_export_legacy()') IS NOT NULL
    AND to_regprocedure('auth_has_verification_position_conflicts()') IS NOT NULL
    AND EXISTS (SELECT FROM pg_attribute WHERE attrelid=to_regclass('product_row_state')
      AND attname='auth_ready' AND NOT attisdropped AND attnotnull)
    AND (SELECT count(*) FROM pg_trigger WHERE tgenabled IN ('O','A')
      AND (tgrelid,tgname) IN ((to_regclass('auth_users'),'auth_user_change'),
        (to_regclass('auth_sessions'),'auth_session_change'),(to_regclass('auth_verification'),'auth_verification_change'),
        (to_regclass('orm_rows'),'auth_legacy_insert'),(to_regclass('orm_rows'),'auth_legacy_update'),
        (to_regclass('auth_password_resets'),'auth_reset_change'),
        (to_regclass('product_row_state'),'auth_certify'))) = 7) AS auth_projection,
  (to_regclass('lesson_bookmark_slots') IS NOT NULL
    AND EXISTS (SELECT FROM pg_trigger WHERE tgrelid=to_regclass('orm_rows')
      AND tgname='sync_lesson_bookmark_slots' AND tgfoid=to_regprocedure('sync_lesson_bookmark_slots()')
      AND tgenabled IN ('O','A'))) AS bookmark_slots,
  (EXISTS (SELECT FROM pg_constraint WHERE conrelid=to_regclass('lesson_bookmark_slots')
      AND confrelid=to_regclass('study_record_keys') AND conname='lesson_bookmark_slots_record_owner_fkey' AND convalidated)
    AND (SELECT count(*) FROM pg_trigger WHERE tgenabled IN ('O','A')
      AND (tgrelid,tgname) IN ((to_regclass('lesson_bookmark_slots'),'bookmark_slot_needs_owner'),
        (to_regclass('study_record_keys'),'study_owner_bookmark_slots'))) = 2) AS bookmark_owners,
  EXISTS (SELECT FROM pg_trigger WHERE tgrelid=to_regclass('study_record_keys')
    AND tgname='study_owner_bookmark_slots' AND tgenabled IN ('O','A')
    AND tgfoid=to_regprocedure('sync_repaired_study_owner_bookmarks_v2()')) AS bookmark_owner_lookup,
  to_regprocedure('portal_legacy_snapshot()') IS NOT NULL AS legacy_snapshot,
  (to_regclass('study_order_batches') IS NOT NULL
    AND to_regprocedure('saved_study_order()') IS NOT NULL
    AND to_regprocedure('checkpoint_study_order(text[])') IS NOT NULL
    AND (SELECT count(*) FROM pg_trigger WHERE tgrelid=to_regclass('app_files')
      AND tgfoid=to_regprocedure('reset_study_order()') AND tgenabled IN ('O','A')
      AND tgname IN ('study_order_file','study_order_clear')) = 2) AS study_order,
  (to_regprocedure('auth_effective_provider_records(json)') IS NOT NULL
    AND EXISTS (SELECT FROM pg_proc WHERE oid=to_regprocedure('auth_checkpoint_provider_identities()')
      AND proconfig IS NOT NULL)
    AND EXISTS (SELECT FROM pg_trigger WHERE tgrelid=to_regclass('app_files')
      AND tgname='protect_legacy_student_access' AND tgenabled IN ('O','A')
      AND tgfoid=to_regprocedure('guard_legacy_student_access_v2()'))) AS snapshot_fields,
  (to_regclass('auth_provider_overlay') IS NOT NULL AND to_regclass('auth_provider_owner_idx') IS NOT NULL
    AND to_regprocedure('auth_checkpoint_provider_identities()') IS NOT NULL
    AND to_regprocedure('auth_export_provider_identities()') IS NOT NULL
    AND EXISTS (SELECT FROM pg_attribute WHERE attrelid=to_regclass('product_row_state')
      AND attname='provider_identities_ready' AND NOT attisdropped)
    AND (SELECT count(*) FROM pg_trigger WHERE tgenabled IN ('O','A') AND
      (tgrelid=to_regclass('orm_rows') AND tgname IN ('auth_provider_legacy_insert','auth_provider_legacy_update',
        'auth_provider_legacy_delete','auth_provider_legacy_truncate')
       OR tgrelid=to_regclass('app_files') AND tgname IN ('auth_provider_file_insert','auth_provider_file_update',
        'auth_provider_file_delete','auth_provider_file_truncate'))) = 8) AS provider_projection,
  (to_regclass('avatar_upload_intents') IS NOT NULL
    AND to_regclass('avatar_upload_recovery_idx') IS NOT NULL
    AND to_regclass('avatar_upload_owner_recovery_idx') IS NOT NULL) AS avatar_upload_projection,
  EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('helpdesk_rate_hits')
    AND attname = 'request_fingerprint' AND attnum > 0 AND NOT attisdropped) AS ticket_admission,
  (to_regclass('auth_users_notice_legacy_email_idx') IS NOT NULL
    AND to_regclass('orm_notice_purchase_audience_idx') IS NOT NULL) AS notice_audience,
  (to_regclass('student_access_state') IS NOT NULL
    AND to_regclass('student_access_globals') IS NOT NULL
    AND to_regclass('student_access_user_versions') IS NOT NULL
    AND to_regclass('student_access_overrides') IS NOT NULL
    AND to_regclass('student_access_audit') IS NOT NULL
    AND EXISTS (SELECT FROM pg_trigger WHERE tgrelid=to_regclass('app_files')
      AND tgname='protect_legacy_student_access' AND tgenabled IN ('O','A'))) AS student_access,
  EXISTS (SELECT FROM pg_index WHERE indexrelid=to_regclass('orm_study_record_owner_idx')
    AND indrelid=to_regclass('orm_rows') AND indisvalid AND indisready AND indpred IS NOT NULL) AS study_record_owner,
  (to_regclass('course_delivery_origin') IS NOT NULL
    AND to_regclass('course_delivery_operation') IS NOT NULL
    AND to_regclass('course_delivery_version') IS NOT NULL
    AND to_regclass('course_delivery_one_activation') IS NOT NULL
    AND EXISTS (SELECT FROM pg_attribute WHERE attrelid=to_regclass('course_delivery_current')
      AND attname='mirror_digest' AND NOT attisdropped)
    AND (SELECT count(*) FROM pg_trigger WHERE tgrelid=to_regclass('orm_rows') AND tgenabled IN ('O','A')
      AND tgname IN ('guard_delivery_insert','guard_delivery_update','guard_delivery_delete'))=3) AS course_delivery,
  (to_regclass('study_record_keys') IS NOT NULL
    AND to_regclass('orm_study_record_position_idx') IS NOT NULL
    AND EXISTS (SELECT FROM pg_index WHERE indexrelid=to_regclass('orm_study_event_business_key')
      AND indrelid=to_regclass('orm_rows') AND indisunique AND indisvalid AND indisready)
    AND (SELECT count(*) FROM pg_trigger WHERE tgrelid=to_regclass('orm_rows')
      AND tgfoid=to_regprocedure('project_study_record_key()') AND tgenabled IN ('O','A')
      AND tgname IN ('study_record_key_insert','study_record_key_update','study_record_key_delete')) = 3) AS study_keys
`;
type SchemaProbe = {
  ready: boolean;
  log_position: boolean;
  reset_projection: boolean;
  group_generations: boolean;
  conversation_projection: boolean;
  auth_projection: boolean;
  bookmark_slots: boolean;
  provider_projection: boolean;
  avatar_upload_projection: boolean;
  ticket_admission: boolean;
  notice_audience: boolean;
  student_access: boolean;
  study_record_owner: boolean;
  course_delivery: boolean;
  study_keys: boolean;
  bookmark_owners: boolean;
  bookmark_owner_lookup: boolean;
  legacy_snapshot: boolean;
  snapshot_fields: boolean;
  study_order: boolean;
};

function isCurrent(state: SchemaProbe | undefined) {
  return state?.ready === true
    && state.log_position && state.reset_projection && state.group_generations
    && state.conversation_projection && state.auth_projection && state.bookmark_slots
    && state.provider_projection && state.avatar_upload_projection && state.ticket_admission && state.notice_audience
    && state.student_access && state.study_keys && state.bookmark_owners && state.legacy_snapshot && state.snapshot_fields
    && state.study_record_owner && state.course_delivery && state.bookmark_owner_lookup && state.study_order;
}

function readBootstrapMigration(migration: string) {
  // The source CLI can run from another cwd. The packaged runner launches from the app root.
  const checkoutFile = resolve(__dirname, "../..", migration);
  return readFileSync(existsSync(checkoutFile) ? checkoutFile : resolve(process.cwd(), migration), "utf8");
}

// Exported for the fresh-database proofs (tests/io/postgres/schema-fresh-vs-migrations.test.ts):
// whether ensureSchema() would take the no-DDL fast path right now.
export async function schemaIsCurrent(): Promise<boolean> {
  const { rows: [state] } = await getPool().query<SchemaProbe>(SCHEMA_PROBE);
  return isCurrent(state);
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
    const { rows: [state] } = await client.query<SchemaProbe>(SCHEMA_PROBE);
    if (isCurrent(state)) {
      await client.query("ROLLBACK");
      return;
    }
    // Serialize row backfills before taking DDL locks. Never replay 034 solely for a newer projection.
    await client.query("SELECT pg_advisory_xact_lock(719301, 1)");
    if (!state?.ready) await client.query(`
      -- Mirrors db/migrations/014_contact_requests.sql.
-- Additive and repeatable. Roll back application code first; retain this table
-- for support history. Drop only after an approved export/retention decision.
-- User-owned assessment participation, independent of Study/Entitlement.
-- Independent append-only learner interaction events, isolated from product snapshot writes.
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
        -- Mirrors db/migrations/034_product_row_state.sql.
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
-- Lookup only the learner's associated orders and subscriptions.
CREATE INDEX IF NOT EXISTS orm_account_user_idx ON orm_rows USING hash ((payload->>'userId'))
  WHERE table_name IN ('orders','subscriptions');
-- UTC seconds are sortable. Noncanonical dates are candidates for the
-- application parser, which remains authoritative for expiry.
CREATE INDEX IF NOT EXISTS orm_due_access_idx ON orm_rows
  ((CASE WHEN payload->>'validTo' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?Z$'
      THEN left(payload->>'validTo',19) ELSE '' END) COLLATE "C")
  WHERE (table_name='entitlements' AND payload->>'state'='active')
     OR (table_name='subscriptions' AND payload->>'state' IN ('active','cancel_at_period_end','grace'));
-- Do not require historical data to be unique during an upgrade.
CREATE INDEX IF NOT EXISTS study_groups_active_host_course_idx
  ON study_groups(host_user_id, course_id) WHERE status='active';
CREATE INDEX IF NOT EXISTS live_sessions_status_start_idx
  ON live_sessions(status, starts_at) WHERE status IN ('live','scheduled');
CREATE INDEX IF NOT EXISTS orm_notifications_user_idx ON orm_rows USING hash ((payload->>'userId'))
  WHERE table_name='notifications';
CREATE INDEX IF NOT EXISTS orm_course_slug_idx ON orm_rows USING hash ((payload->>'slug'))
  WHERE table_name='courses';
CREATE INDEX IF NOT EXISTS orm_course_conflict_idx ON orm_rows USING hash ((payload->>'adminConflictedId'))
  WHERE table_name='courses' AND payload->>'adminConflictedId' IS NOT NULL;
CREATE INDEX IF NOT EXISTS orm_course_admin_idx ON orm_rows USING hash ((payload->>'adminCourseId'))
  WHERE table_name='courses' AND payload->>'origin'='admin';
CREATE INDEX IF NOT EXISTS orm_notice_mail_log_idx ON orm_rows USING hash ((payload->>'notificationId'))
  WHERE table_name='notificationLog' AND payload->>'channel'='email';
CREATE INDEX IF NOT EXISTS orm_notice_event_idx ON orm_rows USING hash ((payload->>'eventKey'))
  WHERE table_name IN ('notifications','notificationLog');
CREATE INDEX IF NOT EXISTS orm_mail_candidates_idx ON orm_rows (id)
  WHERE table_name='notifications' AND payload ? 'params'
    AND jsonb_typeof(payload->'params') IN ('object','array');

-- Mirrors db/migrations/036_registration_rows.sql.
-- A verified full snapshot is the only authority for the newest-first token
-- list. Older writers publish the default false after changing app_files.
ALTER TABLE product_row_state ADD COLUMN IF NOT EXISTS registration_rows BOOLEAN NOT NULL DEFAULT FALSE;
CREATE SEQUENCE IF NOT EXISTS registration_position;
CREATE INDEX IF NOT EXISTS orm_verification_user_idx ON orm_rows USING hash ((payload->>'userId'))
  WHERE table_name='verificationTokens';
CREATE INDEX IF NOT EXISTS orm_verification_hash_idx ON orm_rows USING hash ((payload->>'tokenHash'))
  WHERE table_name='verificationTokens';
CREATE INDEX IF NOT EXISTS orm_notifications_position_idx ON orm_rows (study_position)
  WHERE table_name='notifications';

-- Deleting a row could expose an older token in the base document.
CREATE OR REPLACE TRIGGER registration_token_removed AFTER DELETE ON orm_rows
  FOR EACH ROW WHEN (OLD.table_name='verificationTokens')
  EXECUTE FUNCTION invalidate_product_row_state();
CREATE OR REPLACE TRIGGER registration_token_added AFTER INSERT ON orm_rows
  FOR EACH ROW WHEN (NEW.table_name='verificationTokens' AND
    (NEW.payload->'id' IS DISTINCT FROM to_jsonb(NEW.id) OR NEW.study_position IS NULL))
  EXECUTE FUNCTION invalidate_product_row_state();
CREATE OR REPLACE TRIGGER registration_token_changed AFTER UPDATE ON orm_rows
  FOR EACH ROW WHEN (
    (OLD.table_name='verificationTokens' AND (OLD.id<>NEW.id OR OLD.table_name<>NEW.table_name))
    OR (NEW.table_name='verificationTokens' AND (NEW.payload->'id' IS DISTINCT FROM to_jsonb(NEW.id) OR NEW.study_position IS NULL)))
  EXECUTE FUNCTION invalidate_product_row_state();

-- Mirrors db/migrations/037_study_group_guards.sql.
-- Older instances write the captured heartbeat time verbatim. A later arrival
-- must not shorten an existing open lease. A real leave or re-entry is a new
-- state and must not inherit this guard's previous timestamp.
CREATE OR REPLACE FUNCTION keep_open_seat_clock() RETURNS trigger
LANGUAGE plpgsql AS $seat$
BEGIN
  NEW.last_seen_at := GREATEST(OLD.last_seen_at, OLD.entered_at);
  RETURN NEW;
END
$seat$;

CREATE OR REPLACE TRIGGER study_group_seat_clock
  BEFORE UPDATE OF last_seen_at ON study_group_presences
  FOR EACH ROW WHEN (
    OLD.left_at IS NULL AND NEW.left_at IS NULL
    AND OLD.entered_at = NEW.entered_at AND OLD.session_id = NEW.session_id AND OLD.user_id = NEW.user_id
    AND (NEW.last_seen_at IS NULL OR NEW.last_seen_at < GREATEST(OLD.last_seen_at, OLD.entered_at)))
  EXECUTE FUNCTION keep_open_seat_clock();

-- The legacy application checked the group only before an async access lookup.
-- Reject a stale join transaction, never silently drop a write and return success.
-- Existing historical memberships survive cancellation and remain readable.
CREATE OR REPLACE FUNCTION require_active_membership_group() RETURNS trigger
LANGUAGE plpgsql AS $member$
DECLARE allowed boolean;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.left_at IS NULL AND OLD.group_id = NEW.group_id
     AND OLD.user_id = NEW.user_id AND OLD.role = NEW.role THEN
    RETURN NULL;
  END IF;
  EXECUTE format('SELECT true FROM %I.study_groups WHERE id=$1 AND status=''active'' FOR SHARE', TG_TABLE_SCHEMA)
    INTO allowed USING NEW.group_id;
  IF allowed IS NOT TRUE THEN
    RAISE check_violation USING CONSTRAINT='study_group_active_membership',
      MESSAGE='New membership requires an active Study Group.';
  END IF;
  RETURN NULL;
END
$member$;

CREATE OR REPLACE TRIGGER study_group_member_active
  AFTER INSERT OR UPDATE ON study_group_memberships
  FOR EACH ROW WHEN (NEW.role='member' AND NEW.left_at IS NULL)
  EXECUTE FUNCTION require_active_membership_group();
      `);
    if (!state?.log_position) await client.query(`
-- Mirrors db/migrations/038_notice_log_position.sql.
-- Prepend to notificationLog without scanning every existing audit record.
-- Retain the index on application rollback. It imposes no uniqueness rule.
CREATE INDEX IF NOT EXISTS orm_notification_log_position_idx ON orm_rows (study_position)
  WHERE table_name='notificationLog';
    `);
    if (!state?.reset_projection) await client.query(`
-- Mirrors db/migrations/039_password_reset_rows.sql.
-- Historical writers invalidate this proof when they replace product.json.
-- They never certify the mirror until an upgraded full write has rechecked it.
ALTER TABLE product_row_state ADD COLUMN IF NOT EXISTS reset_rows BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS orm_reset_user_idx ON orm_rows USING hash ((payload->>'userId'))
  WHERE table_name='passwordResetTokens';
CREATE INDEX IF NOT EXISTS orm_reset_hash_idx ON orm_rows USING hash ((payload->>'tokenHash'))
  WHERE table_name='passwordResetTokens';

-- A deleted overlay can expose the older payload in product.json.
CREATE OR REPLACE TRIGGER reset_token_removed AFTER DELETE ON orm_rows
  FOR EACH ROW WHEN (OLD.table_name='passwordResetTokens')
  EXECUTE FUNCTION invalidate_product_row_state();
CREATE OR REPLACE TRIGGER reset_token_added AFTER INSERT ON orm_rows
  FOR EACH ROW WHEN (NEW.table_name='passwordResetTokens' AND
    (NEW.payload->'id' IS DISTINCT FROM to_jsonb(NEW.id) OR NEW.study_position IS NULL))
  EXECUTE FUNCTION invalidate_product_row_state();
CREATE OR REPLACE TRIGGER reset_token_changed AFTER UPDATE ON orm_rows
  FOR EACH ROW WHEN (
    (OLD.table_name='passwordResetTokens' AND (OLD.id<>NEW.id OR OLD.table_name<>NEW.table_name))
    OR (NEW.table_name='passwordResetTokens' AND (NEW.payload->'id' IS DISTINCT FROM to_jsonb(NEW.id) OR NEW.study_position IS NULL)))
  EXECUTE FUNCTION invalidate_product_row_state();

-- A repaired trigger cannot attest to mutations during the gap. Other
-- collections' existing proofs are independent and remain untouched.
UPDATE product_row_state SET reset_rows=FALSE WHERE reset_rows;
    `);
    if (!state?.group_generations) await client.query(`
-- Mirrors db/migrations/040_group_generations.sql.
-- Generations belong to an existing logical row, never to a clock or a client.
-- Existing memberships keep their provider identity. Untagged plans predate 040.
ALTER TABLE study_group_memberships ADD COLUMN IF NOT EXISTS room_generation INTEGER NOT NULL DEFAULT 0;
ALTER TABLE study_group_attendance_intents ADD COLUMN IF NOT EXISTS plan_generation INTEGER NOT NULL DEFAULT 0;
    `);
    if (!state?.conversation_projection) await client.query(`
-- Mirrors db/migrations/041_conversation_rows.sql.
-- Certify identity coverage only after a full save. There is no new ordinal:
-- the base array still decides between multiple matches in the same scope.
ALTER TABLE product_row_state ADD COLUMN IF NOT EXISTS conversation_rows BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS orm_conversation_user_idx ON orm_rows USING hash ((payload->>'userId'))
  WHERE table_name='conversations';

-- Only edits of an existing conversation in its original scope keep the proof.
CREATE OR REPLACE TRIGGER conversation_removed AFTER DELETE ON orm_rows
  FOR EACH ROW WHEN (OLD.table_name='conversations')
  EXECUTE FUNCTION invalidate_product_row_state();
CREATE OR REPLACE TRIGGER conversation_added AFTER INSERT ON orm_rows
  FOR EACH ROW WHEN (NEW.table_name='conversations')
  EXECUTE FUNCTION invalidate_product_row_state();
CREATE OR REPLACE TRIGGER conversation_changed AFTER UPDATE ON orm_rows
  FOR EACH ROW WHEN ((OLD.table_name='conversations' OR NEW.table_name='conversations') AND
    (OLD.table_name<>NEW.table_name OR OLD.id<>NEW.id
     OR NEW.payload->'id' IS DISTINCT FROM to_jsonb(NEW.id)
     OR OLD.payload->'userId' IS DISTINCT FROM NEW.payload->'userId'
     OR OLD.payload->'courseId' IS DISTINCT FROM NEW.payload->'courseId'
     OR OLD.payload->'lessonId' IS DISTINCT FROM NEW.payload->'lessonId'))
  EXECUTE FUNCTION invalidate_product_row_state();

-- Repair cannot certify writes made while a guard was missing.
UPDATE product_row_state SET conversation_rows=FALSE WHERE conversation_rows;
    `);
    if (!state?.auth_projection) await client.query(readBootstrapMigration("db/migrations/042_auth_relations.sql"));
    if (!state?.bookmark_slots) await client.query(readBootstrapMigration("db/migrations/resume/043_lesson_bookmark_slots.sql"));
    // 044 ends by certifying the current legacy file. On a populated upgrade
    // run exactly that statement after 072 installs the large-document reader.
    // Neither the DDL nor its invalidation may be skipped, even on repair.
    const checkpoint = "SELECT auth_checkpoint_provider_identities();";
    if (!state?.provider_projection) {
      const provider = readBootstrapMigration("db/migrations/044_provider_identities.sql").trimEnd();
      if (!provider.endsWith(checkpoint)) throw new Error("Unexpected provider migration checkpoint");
      await client.query(provider.slice(0, -checkpoint.length));
    }
    if (!state?.avatar_upload_projection) await client.query(readBootstrapMigration("db/migrations/045_avatar_upload_intents.sql"));
    // A missing helpdesk field alone must not replay 034 and invalidate product coverage.
    if (!state?.ticket_admission) await client.query("ALTER TABLE helpdesk_rate_hits ADD COLUMN IF NOT EXISTS request_fingerprint TEXT");
    if (!state?.notice_audience) await client.query(readBootstrapMigration("db/migrations/063_notification_audience_indexes.sql"));
    if (!state?.student_access) await client.query(readBootstrapMigration("db/migrations/064_student_access.sql"));
    if (!state?.study_keys) await client.query(readBootstrapMigration("db/migrations/study/066_study_business_keys.sql"));
    if (!state?.bookmark_owners) await client.query(readBootstrapMigration("db/migrations/resume/067_bookmark_record_owner.sql"));
    if (!state?.legacy_snapshot) await client.query(readBootstrapMigration("db/migrations/068_portal_legacy_snapshot.sql"));
    if (!state?.study_record_owner) await client.query(readBootstrapMigration("db/migrations/069_study_record_owner.sql"));
    if (!state?.course_delivery) await client.query(readBootstrapMigration("db/migrations/070_course_delivery.sql"));
    // Reinstall the lookup whenever 067 has restored the previous trigger.
    if (!state?.bookmark_owners || !state.bookmark_owner_lookup) {
      await client.query(readBootstrapMigration("db/migrations/071_bookmark_owner_lookup.sql"));
    }
    if (!state?.snapshot_fields || !state.provider_projection || !state.student_access) {
      await client.query(readBootstrapMigration("db/migrations/072_product_snapshot_fields.sql"));
    }
    if (!state?.study_order) await client.query(readBootstrapMigration("db/migrations/073_study_order.sql"));
    if (!state?.provider_projection) await client.query(checkpoint);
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

// Only fixed SQL may have a name. A pooled connection reuses the statement, never the rows.
export async function query<T extends QueryResultRow = QueryResultRow>(text: string, params?: unknown[], name?: string) {
  await ensureSchema();
  return name ? getPool().query<T>({ name, text, values: params }) : getPool().query<T>(text, params);
}
