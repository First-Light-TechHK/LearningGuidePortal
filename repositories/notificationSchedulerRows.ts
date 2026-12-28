import type { PoolClient } from "pg";
import type { ProductData, ProductSubscription, ProductUser } from "@/contracts/product";
import { ensureNotificationTemplatesInData, type AudienceSubscription, type NotificationData } from "@/services/notifications/core";
import { defaultData } from "@/services/productDefaults";
import { persistenceEnabled } from "@/services/persistence/config";
import { query } from "@/services/persistence/db";
import { prepend } from "./notificationRows";
import { productRowTransaction, validRowKey } from "./productRowTransaction";
import { requiredMigrations, rowCoverage } from "./rowCoverage";

// Only writers with the notice marker guarantee ordered notifications, logs
// and templates. Older files and replacement documents keep legacy hydration.
const jobState = `FROM product_row_state
  JOIN orm_rows state ON state.table_name='doc:notificationJobState' AND state.id='notificationJobState'
  WHERE notice_rows AND jsonb_typeof(state.payload)='object'
    AND NOT EXISTS (SELECT FROM orm_rows WHERE table_name='doc:notificationJobState' AND id<>'notificationJobState')`;

const noticeTables = ["users", "notifications", "notificationLog", "notificationTemplates"];
export const noticeCoverage = rowCoverage(noticeTables);
const noticeUser = `json_build_object('id', id, 'locale', locale, 'nickname', nickname,
    'status', status, 'deactivatedAt', extra->'deactivatedAt', 'mergedIntoUserId', extra->'mergedIntoUserId')`;

type Window = {
  subscriptions: ProductSubscription[];
  notificationJobState: Record<string, string>;
};

export type SubscriptionBatch = NotificationData & Pick<ProductData, "subscriptions" | "plans"> & {
  courses: Pick<ProductData["courses"][number], "id" | "title">[];
  notificationJobState?: Record<string, string | undefined>;
};

// UTC day is a coarse filter. Offsets, nonstandard strings and exact
// sub-second boundaries stay with the original JavaScript eligibility check.
export async function readNotificationWindow(utcDays: string[], expirySeparator?: string, client?: PoolClient) {
  if (!persistenceEnabled()) return undefined;
  const date = expirySeparator ? "COALESCE(NULLIF(payload->>'graceEndsAt',''), payload->>'validTo')" : "payload->>'validTo'";
  const tables = expirySeparator ? ["subscriptions", "users", "notifications", "notificationLog"] : ["subscriptions"];
  const pending = expirySeparator && !client ? `AND EXISTS (SELECT FROM auth_users u
      WHERE u.id=s.payload->>'userId' AND u.status='active'
        AND COALESCE(u.extra->>'deactivatedAt','')='' AND COALESCE(u.extra->>'mergedIntoUserId','')='')
    AND NOT EXISTS (SELECT FROM orm_rows n
      WHERE n.table_name IN ('notifications','notificationLog')
        AND n.payload->'userId'=s.payload->'userId'
        AND n.payload->>'eventKey'=s.id || $3::text || s.due
        AND COALESCE(n.payload->'isTest','null'::jsonb) IN ('false'::jsonb,'null'::jsonb))` : "";
  const sql = `WITH periods AS (
    SELECT id, payload, study_position, ${date} AS due FROM orm_rows
    WHERE table_name='subscriptions' AND payload->>'source'='purchase'
  ) SELECT state.payload AS "notificationJobState", ARRAY(
    SELECT s.payload FROM periods s
    -- Date.parse normalizes some legacy month-end overflow dates.
    WHERE (left(s.due,10)=ANY($2::text[]) OR s.due !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9][.][0-9]{3}Z$'
      OR s.due ~ '^[0-9]{4}-(02-(29|3[01])|(04|06|09|11)-31)T')
      ${pending} ORDER BY study_position NULLS LAST, id COLLATE "C"
  ) AS subscriptions ${jobState} AND ${rowCoverage(tables)} ${pending ? "AND auth_ready" : ""}`;
  const args = pending ? [requiredMigrations, utcDays, expirySeparator] : [requiredMigrations, utcDays];
  const { rows } = client ? await client.query<Window>(sql, args) : await query<Window>(sql, args);
  return rows[0];
}

async function appendNewNotices<T>(client: PoolClient, data: NotificationData, apply: () => T) {
  const count = data.notifications.length;
  const logCount = data.notificationLog?.length ?? 0;
  const result = apply();
  await prepend(client, "notifications", data.notifications.slice(0, data.notifications.length - count));
  const logs = data.notificationLog ?? [];
  await prepend(client, "notificationLog", logs.slice(0, logs.length - logCount));
  return result;
}

export function changeAddressedNotice<T>(userId: string, templateId: string, eventKey: string,
  apply: (data: NotificationData) => T) {
  if (![userId, templateId, eventKey].every(validRowKey)) return undefined;
  return productRowTransaction("notice", "scheduler", async client => {
    const { rows: [data] } = await client.query<NotificationData>(`WITH prior AS (
        SELECT table_name, payload FROM orm_rows WHERE table_name IN ('notifications','notificationLog')
          AND payload->>'eventKey'=$4 AND payload->'userId'=to_jsonb($2::text)
      ) SELECT
        ARRAY(SELECT ${noticeUser} FROM auth_users WHERE id=$2) AS users,
        ARRAY(SELECT payload FROM orm_rows WHERE table_name='notificationTemplates'
          AND id IN ($3,'SUB_RENEWAL_REMINDER')) AS "notificationTemplates",
        ARRAY(SELECT payload FROM prior WHERE table_name='notifications') AS notifications,
        ARRAY(SELECT payload FROM prior WHERE table_name='notificationLog') AS "notificationLog"
      FROM product_row_state WHERE auth_ready AND notice_rows AND ${noticeCoverage}`,
    [requiredMigrations, userId, templateId, eventKey]);
    if (!data?.notificationTemplates?.some(template => template.id === templateId)) return undefined;
    ensureNotificationTemplatesInData(data);
    return appendNewNotices(client, data, () => apply(data));
  });
}

type NoticeRecipient = NotificationData["users"][number] & Pick<ProductUser, "email" | "emailVerifiedAt">;
type NoticeRecipientsData = Omit<NotificationData, "users"> & { users: NoticeRecipient[] };
type NoticeAudienceData = NoticeRecipientsData & { subscriptions: AudienceSubscription[] };
const recipientValue = `jsonb_build_object('id', id, 'locale', locale, 'nickname', nickname,
  'email', email, 'emailVerifiedAt', email_verified_at, 'status', status,
  'deactivatedAt', extra->'deactivatedAt', 'mergedIntoUserId', extra->'mergedIntoUserId')`;

// The indexed account key covers ordinary ASCII addresses. Older addresses may
// carry JS-only whitespace or casing. Review only those exceptions in JS.
const historicalAddress = `email COLLATE "C" ~ '[^!-~]|[A-Z]'`;

export function changeEmailNotice<T>(email: string, templateId: string, eventKey: string,
  normaliseEmail: (value: string | null | undefined) => string, apply: (data: NotificationData) => T) {
  if (![email, templateId, eventKey].every(validRowKey)) return undefined;
  return productRowTransaction("notice", "scheduler", async client => {
    const { rows: [data] } = await client.query<NoticeRecipientsData>(`WITH candidates AS MATERIALIZED (
        SELECT ${recipientValue} AS payload FROM auth_users
          WHERE NULLIF(btrim(email),'') IS NOT NULL AND lower(btrim(email))=lower($2)
        UNION ALL
        SELECT ${recipientValue} AS payload FROM auth_users
          WHERE ${historicalAddress} AND lower(btrim(email)) IS DISTINCT FROM lower($2)
      ), prior AS (
        SELECT table_name, payload FROM orm_rows
        WHERE table_name IN ('notifications','notificationLog') AND payload->>'eventKey'=$4
          AND payload->'userId' IN (SELECT payload->'id' FROM candidates)
      ) SELECT ARRAY(SELECT payload FROM candidates) AS users,
        ARRAY(SELECT payload FROM orm_rows WHERE table_name='notificationTemplates'
          AND id IN ($3,'SUB_RENEWAL_REMINDER')) AS "notificationTemplates",
        ARRAY(SELECT payload FROM prior WHERE table_name='notifications') AS notifications,
        ARRAY(SELECT payload FROM prior WHERE table_name='notificationLog') AS "notificationLog"
      FROM product_row_state WHERE auth_ready AND notice_rows AND ${noticeCoverage}`,
    [requiredMigrations, email, templateId, eventKey]);
    if (!data?.notificationTemplates?.some(template => template.id === templateId)) return undefined;
    const recipients = data.users.filter(user => normaliseEmail(user.email) === email);
    // If two historical spellings normalize to the same value, preserve the
    // existing first account in the hydrated snapshot instead of picking one.
    if (recipients.length > 1) return undefined;
    data.users = recipients;
    ensureNotificationTemplatesInData(data);
    return appendNewNotices(client, data, () => apply(data));
  });
}

export function changePublishedNotice<T>(templateId: string, eventKey: string,
  apply: (view: NoticeAudienceData, now: Date) => T) {
  if (![templateId, eventKey].every(validRowKey)) return undefined;
  return productRowTransaction("notice", "scheduler", async client => {
    const now = new Date();
    const graceLowerBound = new Date(now.getTime() - 3 * 86_400_000).toISOString();
    const { rows: [data] } = await client.query<NoticeAudienceData>(`WITH purchase AS MATERIALIZED (
      SELECT payload, CASE WHEN payload->>'state'='grace'
        THEN COALESCE(NULLIF(payload->>'graceEndsAt',''),payload->>'validTo')
        ELSE payload->>'validTo' END AS due
      FROM orm_rows WHERE table_name='subscriptions' AND payload->>'source'='purchase'
        AND payload->>'state' IN ('active','cancel_at_period_end','grace')
    ), candidate_subscriptions AS MATERIALIZED (
      SELECT payload FROM purchase
      -- Only prune sortable dates for which JavaScript does not normalize an
      -- impossible month/day. Exact expiry, offsets and grace stay in JS.
      WHERE due COLLATE "C">=$4
        OR due !~ '^[0-9]{4}-(0[1-9]|1[012])-(0[1-9]|1[0-9]|2[0-8])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9][.][0-9]{3}Z$'
    ), recipients AS MATERIALIZED (
      SELECT id, study_position, ${recipientValue} AS payload
      FROM auth_users WHERE id IN (SELECT payload->>'userId' FROM candidate_subscriptions)
    ), prior AS (
      SELECT n.table_name, n.payload FROM recipients r JOIN orm_rows n
        ON n.table_name IN ('notifications','notificationLog')
        AND n.payload->>'eventKey'=($3::text || ':' || r.id)
        AND n.payload->'userId'=to_jsonb(r.id)
    ) SELECT ARRAY(SELECT payload FROM recipients ORDER BY study_position NULLS LAST, id COLLATE "C") AS users,
      ARRAY(SELECT payload FROM orm_rows WHERE table_name='notificationTemplates' AND id IN ($2,'SUB_RENEWAL_REMINDER'))
        AS "notificationTemplates",
      ARRAY(SELECT payload FROM prior WHERE table_name='notifications') AS notifications,
      ARRAY(SELECT payload FROM prior WHERE table_name='notificationLog') AS "notificationLog",
      ARRAY(SELECT json_build_object('userId',payload->'userId','source',payload->'source','state',payload->'state',
        'validTo',payload->'validTo','graceEndsAt',payload->'graceEndsAt','supersededBy',payload->'supersededBy')
        FROM candidate_subscriptions) AS subscriptions
    FROM product_row_state WHERE auth_ready AND notice_rows AND ${rowCoverage([...noticeTables, "subscriptions"])}`,
    [requiredMigrations, templateId, eventKey, graceLowerBound]);
    if (!data?.notificationTemplates?.some(template => template.id === templateId)) return undefined;
    ensureNotificationTemplatesInData(data);
    return appendNewNotices(client, data, () => apply(data, now));
  });
}

export function changeSubscriptionBatch<T>(days: string[], expirySeparator: string | undefined,
  keys: (subscription: ProductSubscription) => string[], apply: (view: SubscriptionBatch) => T) {
  return productRowTransaction("notice", "scheduler", async client => {
    const period = await readNotificationWindow(days, expirySeparator, client);
    if (!period) return undefined;
    const events: string[] = [];
    const subscriptions = period.subscriptions.filter(s => {
      const ids = keys(s);
      events.push(...ids);
      return ids.length > 0;
    });
    const plans = new Set(subscriptions.map(s => s.planId));
    const defaults = defaultData().plans.filter(p => plans.has(p.id));
    const { rows: [data] } = await client.query<SubscriptionBatch>(`WITH selected AS (
        SELECT payload FROM orm_rows WHERE table_name='plans' AND id=ANY($3::text[])
      ) SELECT
        ARRAY(SELECT ${noticeUser} FROM auth_users WHERE id=ANY($2::text[])) AS users,
        ARRAY(SELECT payload FROM selected) AS plans,
        ARRAY(SELECT json_build_object('id',id,'title',payload->'title') FROM orm_rows
          WHERE table_name='courses' AND (id=ANY($5::text[]) OR id IN
            (SELECT COALESCE(NULLIF(payload->>'scopeId',''),payload->>'courseId') FROM selected))) AS courses,
        ARRAY(SELECT payload FROM orm_rows WHERE table_name='notificationTemplates'
          AND id IN ('SUB_RENEWAL_REMINDER_D30','SUB_RENEWAL_REMINDER','SUB_EXPIRED')) AS "notificationTemplates",
        ARRAY(SELECT payload FROM orm_rows WHERE table_name='notifications' AND payload->>'eventKey'=ANY($4::text[])) AS notifications,
        ARRAY(SELECT payload FROM orm_rows WHERE table_name='notificationLog' AND payload->>'eventKey'=ANY($4::text[])) AS "notificationLog"
        FROM product_row_state WHERE auth_ready AND notice_rows AND ${rowCoverage([...noticeTables, "plans", "courses"])}`,
    [requiredMigrations, subscriptions.map(s => s.userId), [...plans], events, defaults.map(p => p.scopeId || p.courseId)]);
    if (!data) return undefined;
    for (const plan of defaults) if (!data.plans.some(p => p.id === plan.id)) data.plans.push(plan);
    ensureNotificationTemplatesInData(data);
    data.subscriptions = subscriptions;
    data.notificationJobState = period.notificationJobState;
    const result = await appendNewNotices(client, data, () => apply(data));
    if (!expirySeparator) await client.query(`UPDATE orm_rows SET payload=$1, updated_at=NOW()
      WHERE table_name='doc:notificationJobState' AND id='notificationJobState'
        AND payload IS DISTINCT FROM $1::jsonb`, [data.notificationJobState]);
    return result;
  });
}

export function purgeNoticeRows(day: string, cutoff: Date, force = false) {
  return productRowTransaction("notice", "scheduler", async client => {
    type Candidate = { id: string; table_name: string; stamp: string | null };
    const { rows: [job] } = await client.query<{ previous: string; dates: Candidate[] }>(`
      SELECT state.payload->>'retentionDay' AS previous, ARRAY(
        SELECT row_to_json(records) FROM (
          SELECT id, table_name, CASE WHEN table_name='notifications' THEN payload->>'createdAt'
            ELSE payload->>'occurredAt' END AS stamp FROM orm_rows
          WHERE table_name IN ('notifications','notificationLog') AND payload->'noticePurged' IS DISTINCT FROM 'true'::jsonb
        ) records WHERE stamp IS NULL OR stamp COLLATE "C" < $2::text COLLATE "C"
          OR stamp !~ '^[0-9]{4}-(0[1-9]|1[012])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9][.][0-9]{3}Z$'
      ) AS dates ${jobState} AND ${rowCoverage(["notifications", "notificationLog"])}`,
    [requiredMigrations, cutoff.toISOString()]);
    if (!job) return undefined;
    if (!force && job.previous === day) return { ran: false, reason: "already_ran" as const, notifications: 0, logs: 0 };
    // Deleting the overlay would expose the stale file copy. Leave only an
    // opaque ID until the next aggregate compaction absorbs the deletion.
    const expired = job.dates.filter(row => !row.stamp || !(Date.parse(row.stamp) >= cutoff.getTime()));
    const notifications = expired.filter(r => r.table_name === "notifications").map(r => r.id);
    const logs = expired.filter(r => r.table_name === "notificationLog").map(r => r.id);
    if (expired.length) await client.query(`UPDATE orm_rows
      SET payload=jsonb_build_object('id',id,'noticePurged',true), updated_at=NOW()
      WHERE (table_name='notifications' AND id=ANY($1::text[]))
         OR (table_name='notificationLog' AND id=ANY($2::text[]))`, [notifications, logs]);
    await client.query(`UPDATE orm_rows
      SET payload=jsonb_set(payload,'{retentionDay}',to_jsonb($1::text)), updated_at=NOW()
      WHERE table_name='doc:notificationJobState' AND id='notificationJobState'
        AND payload->>'retentionDay' IS DISTINCT FROM $1`, [day]);
    return { ran: true, notifications: notifications.length, logs: logs.length };
  });
}
