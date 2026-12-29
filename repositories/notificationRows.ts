import type { PoolClient } from "pg";
import type { ProductData, ProductNotification, ProductUser } from "@/contracts/product";
import { persistenceEnabled } from "@/services/persistence/config";
import { query } from "@/services/persistence/db";
import type { NotificationCursor, ReadNoticeData, UnreadNotice } from "@/services/notifications/core";
import { productRowTransaction, validRowKey } from "./productRowTransaction";
import { requiredMigrations, rowCoverage } from "./rowCoverage";

export async function prepend(client: PoolClient, table: "notifications" | "notificationLog", items: { id: string }[]) {
  if (!items.length) return;
  // A generic plan cannot infer a partial index predicate from a bind.
  // Choose a fixed predicate here. Keep the inserted values parameterized.
  const collection = table === "notifications" ? "table_name='notifications'" : "table_name='notificationLog'";
  await client.query(`INSERT INTO orm_rows(table_name,id,payload,study_position)
    SELECT $1, item->>'id', item, front.pos - $3::bigint + ordinal - 1
    FROM unnest($2::jsonb[]) WITH ORDINALITY batch(item, ordinal)
    CROSS JOIN (SELECT LEAST(0, MIN(study_position)) AS pos FROM orm_rows WHERE ${collection}) front`,
  [table, items, items.length]);
}

type Inbox = Pick<ProductData, "notifications" | "notificationTemplates"> & {
  users: Pick<ProductUser, "id" | "locale">[];
};

type InboxPage = Inbox & { total: number; unreadCount: number };

const ownerScope = `table_name='notifications' AND payload->>'userId'=$2
  AND payload->'userId'=to_jsonb($2::text) AND payload->'noticePurged' IS DISTINCT FROM 'true'::jsonb`;
const inboxCoverage = `auth_ready AND notice_rows AND ${rowCoverage(["users", "notifications", "notificationTemplates"])}`;
const subscriptionTemplates = `SELECT payload FROM orm_rows WHERE table_name='notificationTemplates'
  AND (id='SUB_SUCCESS' OR payload->>'id'='SUB_SUCCESS')`;
const learnerLocale = `SELECT json_build_object('id', id, 'locale', locale) FROM auth_users WHERE id=$2`;

// JavaScript treats null, empty strings, false and zero as false even in old
// imported records. JSON arrays and objects are truthy.
function present(key: "readAt" | "isTest" | "withdrawnAt" | "category" | "templateId" | "broadcastId") {
  return `COALESCE(payload->'${key}' NOT IN ('null'::jsonb, '""'::jsonb, 'false'::jsonb, '0'::jsonb), false)`;
}

function hasSubscriptionCopy(data: Inbox) {
  // An operator's saved template can affect historical subscription copy.
  return !data.notifications.some(item => item.templateId === "SUB_SUCCESS" && item.language && !item.isTest && !item.copies)
    || (data.notificationTemplates?.length === 1 && data.notificationTemplates[0].id === "SUB_SUCCESS");
}

export async function readLearnerInboxPage(userId: string, cutoff: string, limit: number,
  unreadOnly: boolean, cursor: NotificationCursor | null) {
  if (!persistenceEnabled() || !validRowKey(userId) || !/^\d{4}-/.test(cutoff)) return undefined;
  // PG cannot bind malformed JavaScript strings, but the historical cursor can
  // contain them. Keep its comparison in the compatibility reader.
  if (cursor && [cursor.createdAt, cursor.id].some(value => value.includes("\0") || !value.isWellFormed())) return undefined;
  const { rows: [page] } = await query<InboxPage>(`WITH covered AS MATERIALIZED (
      SELECT 1 FROM product_row_state WHERE ${inboxCoverage}
    ), visible AS MATERIALIZED (
      SELECT id AS key, payload->>'id' AS id, payload->>'createdAt' AS created_at,
        NOT (${present("readAt")} OR ${present("isTest")}) AS unread,
        payload->>'templateId'='SUB_SUCCESS' AS subscription
      FROM orm_rows WHERE EXISTS (SELECT FROM covered) AND ${ownerScope}
        AND (${present("category")} OR ${present("templateId")} OR ${present("broadcastId")})
        AND NOT ${present("withdrawnAt")}
    ), counts AS (
      SELECT count(*) FILTER (WHERE created_at COLLATE "C">=$3)::int AS total,
        count(*) FILTER (WHERE created_at COLLATE "C">=$3 AND unread)::int AS unread_count,
        COALESCE(bool_and(COALESCE(
          id ~ '^notification_[0-9]{13}_[0-9a-f]{8}$'
          AND created_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9][.][0-9]{3}Z$'
          AND pg_input_is_valid(created_at, 'timestamp with time zone'), false)), true) AS canonical
      FROM visible
    ), page AS (
      SELECT key, id, created_at, subscription FROM visible
      WHERE created_at COLLATE "C">=$3 AND (NOT $4::bool OR unread)
        AND ($5::text IS NULL OR (created_at COLLATE "C", id COLLATE "C")<($5::text, $6::text))
      ORDER BY created_at COLLATE "C" DESC, id COLLATE "C" DESC LIMIT $7
    )
    SELECT CASE WHEN $4::bool THEN unread_count ELSE total END AS total, unread_count AS "unreadCount",
      ARRAY(SELECT n.payload FROM page JOIN orm_rows n ON n.table_name='notifications' AND n.id=page.key
        ORDER BY page.created_at COLLATE "C" DESC, page.id COLLATE "C" DESC) AS notifications,
      ARRAY(${learnerLocale}) AS users,
      CASE WHEN EXISTS (SELECT FROM page WHERE subscription)
        THEN ARRAY(${subscriptionTemplates}) ELSE ARRAY[]::jsonb[] END AS "notificationTemplates"
    FROM covered CROSS JOIN counts WHERE canonical`,
  [requiredMigrations, userId, cutoff, unreadOnly, cursor?.createdAt ?? null, cursor?.id ?? null, limit + 1], "lg_learner_inbox_v2");
  return page && hasSubscriptionCopy(page) ? page : undefined;
}

// Retain the original per-learner ordering for imported IDs and date strings.
export async function readLearnerInbox(userId: string) {
  if (!persistenceEnabled() || !validRowKey(userId)) return undefined;
  const { rows: [data] } = await query<Inbox>(
    `SELECT ARRAY(SELECT payload FROM orm_rows WHERE ${ownerScope}
             ORDER BY study_position NULLS LAST, id COLLATE "C") AS notifications,
       ARRAY(${learnerLocale}) AS users,
       ARRAY(${subscriptionTemplates}) AS "notificationTemplates"
     FROM product_row_state WHERE ${inboxCoverage}`,
    [requiredMigrations, userId]);
  return data && hasSubscriptionCopy(data) ? data : undefined;
}

// Discard only unambiguous resolved states. Historical non-string values,
// empty strings, visibility and the exact retention cutoff are checked in JS.
const unreadCandidates = `${ownerScope}
  AND payload->'isTest' IS DISTINCT FROM 'true'::jsonb
  AND (jsonb_typeof(payload->'readAt') IS DISTINCT FROM 'string' OR payload->>'readAt'='')
  AND (jsonb_typeof(payload->'withdrawnAt') IS DISTINCT FROM 'string' OR payload->>'withdrawnAt'='')`;

const unreadProjection = `json_build_object('userId',payload->'userId','createdAt',payload->'createdAt',
  'readAt',payload->'readAt','isTest',payload->'isTest','withdrawnAt',payload->'withdrawnAt',
  'category',payload->'category','templateId',payload->'templateId','broadcastId',payload->'broadcastId')`;

export async function readLearnerUnread(userId: string) {
  if (!persistenceEnabled() || !validRowKey(userId)) return undefined;
  const { rows: [data] } = await query<{ notifications: UnreadNotice[] }>(`SELECT ARRAY(
    SELECT ${unreadProjection} FROM orm_rows WHERE ${unreadCandidates}
  ) AS notifications FROM product_row_state WHERE notice_rows AND ${rowCoverage(["notifications"])}`,
  [requiredMigrations, userId]);
  return data;
}

// Read and write the notice and its in-app audit under the same short barrier
// as retention and ordered log prepends. Never return a partial result on a
// coverage miss. A later aggregate transaction owns legacy data in that case.
export function changeLearnerRead<T>(userId: string, id: string,
  apply: (data: ReadNoticeData, others: UnreadNotice[]) => T) {
  if (!validRowKey(userId) || !validRowKey(id)) return undefined;
  return productRowTransaction("inbox", userId, async client => {
    const { rows: [view] } = await client.query<{ target: ProductNotification | null; others: UnreadNotice[] }>({
      name: "lg_notice_mark_view_v1", text: `
      SELECT (SELECT payload FROM orm_rows WHERE table_name='notifications' AND id=$3
                AND payload->'userId'=to_jsonb($2::text) AND payload->'noticePurged' IS DISTINCT FROM 'true'::jsonb) AS target,
        ARRAY(SELECT ${unreadProjection} FROM orm_rows WHERE ${unreadCandidates} AND id<>$3) AS others
      FROM product_row_state WHERE notice_rows AND ${rowCoverage(["notifications", "notificationLog"])}`,
      values: [requiredMigrations, userId, id],
    });
    if (!view) return undefined;
    const data: ReadNoticeData = { notifications: view.target ? [view.target] : [], notificationLog: [] };
    const result = apply(data, view.others);
    if (view.target && data.notificationLog?.length) {
      // Lock the global log order only after updating the target. The next
      // statement must see the preceding appender's committed minimum position.
      const updated = await client.query(`UPDATE orm_rows SET updated_at=NOW(),
          payload=jsonb_set(payload,'{readAt}',$3::jsonb)
        WHERE table_name='notifications' AND id=$1 AND payload->'userId'=to_jsonb($2::text)
          AND payload->'noticePurged' IS DISTINCT FROM 'true'::jsonb
        RETURNING pg_advisory_xact_lock(719312, 1)`, [id, userId, JSON.stringify(view.target.readAt)]);
      if (updated.rowCount !== 1) throw new Error("Notification changed while updating read status.");
      await prepend(client, "notificationLog", data.notificationLog);
    }
    return result;
  });
}

// Hydration applies collection documents last. Saving only the normal rows
// would let an imported document mask a successful read change on reload.
export async function syncReadDocuments(execute: typeof query, data: ReadNoticeData) {
  const { rows } = await execute<{ table_name: "doc:notifications" | "doc:notificationLog" }>(
    "SELECT table_name FROM orm_rows WHERE table_name IN ('doc:notifications','doc:notificationLog') FOR UPDATE");
  if (new Set(rows.map(row => row.table_name)).size !== rows.length) throw new Error("Ambiguous notification documents.");
  for (const row of rows) {
    const items = row.table_name === "doc:notifications" ? data.notifications : data.notificationLog;
    await execute("UPDATE orm_rows SET payload=$2::jsonb, updated_at=NOW() WHERE table_name=$1",
      [row.table_name, JSON.stringify(items)]);
  }
}

type InteractionRow = {
  id: string; user_id: string; event: string; notification_id: string | null; template_id: string | null;
  broadcast_id: string | null; category: string | null; language: string; channel: string; is_test: boolean;
  filter: string | null;
};

// Run only after the per-user lock statement completes. Its snapshot predates
// any writer we waited for. The thirtieth row suffices to reject an append.
const quotaAvailable = `NOT EXISTS (SELECT FROM notification_interaction_events
  WHERE user_id=$1 AND occurred_at > NOW() - interval '1 minute' OFFSET 29)`;

export async function interactionQuotaAvailable(client: PoolClient, userId: string) {
  const { rows } = await client.query<{ allowed: boolean }>(`SELECT ${quotaAvailable} AS allowed`, [userId]);
  return rows[0].allowed;
}

export async function appendInteraction(client: PoolClient, event: InteractionRow) {
  const { rows: [result] } = await client.query<{ allowed: boolean; saved: boolean }>({
    name: "lg_append_interaction_v1",
    text: `WITH quota AS MATERIALIZED (SELECT ${quotaAvailable} AS allowed), saved AS (
      INSERT INTO notification_interaction_events
        (user_id,id,event,notification_id,template_id,broadcast_id,category,language,channel,is_test,filter)
      SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11 FROM quota WHERE allowed RETURNING id
    ) SELECT allowed, EXISTS (SELECT FROM saved WHERE id=$2) AS saved FROM quota`,
    values: [event.user_id,event.id,event.event,event.notification_id,event.template_id,event.broadcast_id,
      event.category,event.language,event.channel,event.is_test,event.filter],
  });
  if (result.allowed !== result.saved) throw new Error("Notification interaction was not persisted");
  return result.saved;
}

type InteractionNotice = Pick<ProductNotification, "id" | "userId" | "withdrawnAt" | "templateId"
  | "broadcastId" | "category" | "language" | "isTest">;

// Collection documents replace the inbox, so old physical rows cannot
// authorize a click. Keep this lookup inside the telemetry transaction.
export async function readInteractionNotice(client: PoolClient, id: string, userId: string) {
  if (!validRowKey(id) || !validRowKey(userId)) return undefined;
  const { rows: [row] } = await client.query<{ item: InteractionNotice }>(`
    WITH documents AS (
      SELECT payload FROM orm_rows WHERE table_name='doc:notifications'
    ), matches AS (
      SELECT item.payload FROM documents d
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(d.payload)='array' THEN d.payload ELSE '[]'::jsonb END) item(payload)
      WHERE item.payload->'id'=to_jsonb($1::text) AND (SELECT count(*) FROM documents)=1
      UNION ALL
      SELECT payload FROM orm_rows WHERE table_name='notifications' AND id=$1
        AND NOT EXISTS(SELECT FROM documents)
    )
    SELECT jsonb_build_object('id', payload->'id', 'userId', payload->'userId',
      'withdrawnAt', payload->'withdrawnAt', 'templateId', payload->'templateId',
      'broadcastId', payload->'broadcastId', 'category', payload->'category',
      'language', payload->'language', 'isTest', payload->'isTest') AS item
    FROM matches WHERE payload->'userId'=to_jsonb($2::text)
      AND payload->'noticePurged' IS DISTINCT FROM 'true'::jsonb
      AND (SELECT count(*) FROM matches)=1`, [id, userId]);
  return row?.item;
}

function orderedNotices(reminders: boolean) {
  const where = reminders
    ? `AND (payload->>'templateId' IN ('LIVE_SESSION_REMINDER','LIVE_SESSION_RESCHEDULED')
            OR payload->>'title'=ANY($3::text[]))` : "";
  return `(SELECT COALESCE(json_agg(payload ORDER BY study_position NULLS LAST, id COLLATE "C"), '[]'::json)
    FROM orm_rows WHERE table_name='notifications' AND payload->>'userId'=$2 ${where})`;
}

export async function readReminderNotices(userId: string, titles: string[]) {
  if (!persistenceEnabled() || !validRowKey(userId)) return undefined;
  const { rows } = await query<{ notices: ProductNotification[] }>(
    `SELECT ${orderedNotices(true)} AS notices FROM product_row_state WHERE ${rowCoverage(["notifications"])}`,
    [requiredMigrations, userId, titles], "lg_group_reminders_v1");
  return rows[0]?.notices;
}
