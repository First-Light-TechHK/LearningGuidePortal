import type { ProductData, ProductUser } from "@/contracts/product";
import { ensureNotificationTemplatesInData, updateTemplateInData, type TemplateUpdateInput } from "@/services/notifications/core";
import { hasOptionalEmail } from "@/services/notifications/templates";
import type { NotificationTemplate } from "@/services/notifications/types";
import { persistenceEnabled } from "@/services/persistence/config";
import { query } from "@/services/persistence/db";
import { noticeCoverage } from "./notificationSchedulerRows";
import { productRowTransaction, validRowKey } from "./productRowTransaction";
import { requiredMigrations, rowCoverage } from "./rowCoverage";

export type MailQueue = Pick<ProductData, "notifications" | "notificationTemplates" | "notificationLog">;
export type MailRecipient = Pick<ProductUser, "id" | "nickname" | "locale" | "email" | "emailVerifiedAt"
  | "status" | "deactivatedAt" | "mergedIntoUserId">;
export type MailDelivery = MailQueue & { users: MailRecipient[] };

// Recheck the lease, recipient and operator settings after committing a claim.
// Never carry unrelated account fields or hold a connection across the send.
export async function readMailDelivery(userId: string, templateId: string, notificationId?: string) {
  if (!persistenceEnabled() || !validRowKey(userId) || !validRowKey(templateId)
    || (notificationId !== undefined && !validRowKey(notificationId))) return undefined;
  const { rows: [data] } = await query<MailDelivery>(`SELECT
      ARRAY(SELECT json_build_object('id',id,'nickname',nickname,'locale',locale,
        'email',email,'emailVerifiedAt',email_verified_at,'status',status,
        'deactivatedAt',extra->'deactivatedAt','mergedIntoUserId',extra->'mergedIntoUserId')
        FROM auth_users WHERE id=$2) AS users,
      ARRAY(SELECT payload FROM orm_rows WHERE table_name='notificationTemplates' AND id IN ($3,'SUB_RENEWAL_REMINDER')) AS "notificationTemplates",
      ARRAY(SELECT payload FROM orm_rows WHERE table_name='notifications' AND id=$4) AS notifications,
      ARRAY(SELECT payload FROM orm_rows WHERE table_name='notificationLog'
        AND payload->>'channel'='email' AND payload->>'notificationId'=$4) AS "notificationLog"
    FROM product_row_state WHERE auth_ready AND notice_rows AND ${noticeCoverage}`,
  [requiredMigrations, userId, templateId, notificationId ?? null]);
  if (data) ensureNotificationTemplatesInData(data);
  return data;
}

export function claimMailRows<T extends { notificationId: string }>(scope: "live-reminders" | "other" | undefined,
  at: string, select: (queue: MailQueue) => T[]) {
  return productRowTransaction("notice", "scheduler", async client => {
    const where = !scope ? "" : scope === "live-reminders"
      ? "AND payload->>'templateId'='LIVE_SESSION_REMINDER'"
      : "AND payload->>'templateId' IS DISTINCT FROM 'LIVE_SESSION_REMINDER'";
    const { rows: [queue] } = await client.query<MailQueue>(`WITH candidates AS MATERIALIZED (
        SELECT id,payload,study_position FROM orm_rows WHERE table_name='notifications'
          AND payload ? 'params' AND jsonb_typeof(payload->'params') IN ('object','array') ${where}
      ) SELECT ARRAY(SELECT payload FROM candidates ORDER BY study_position NULLS LAST, id COLLATE "C") AS notifications,
        ARRAY(SELECT payload FROM orm_rows WHERE table_name='notificationTemplates'
          AND (id='SUB_RENEWAL_REMINDER' OR id IN (SELECT payload->>'templateId' FROM candidates))) AS "notificationTemplates",
        ARRAY(SELECT payload FROM orm_rows WHERE table_name='notificationLog' AND payload->>'channel'='email'
          AND payload->>'notificationId' IN (SELECT id FROM candidates)) AS "notificationLog"
      FROM product_row_state WHERE notice_rows AND ${noticeCoverage}`, [requiredMigrations]);
    if (!queue) return undefined;
    ensureNotificationTemplatesInData(queue);
    const batch = select(queue);
    if (batch.length) await client.query(`UPDATE orm_rows SET updated_at=NOW(),
        payload=jsonb_set(payload, '{emailClaimedAt}',to_jsonb($1::text))
      WHERE table_name='notifications' AND id=ANY($2::text[])`, [at, batch.map(row => row.notificationId)]);
    return batch;
  });
}

// A delayed completion must not consume a newer lease on the same reminder.
export function completeMailClaim(id: string, at: string) {
  if (!validRowKey(id) || !validRowKey(at)) return undefined;
  return productRowTransaction("notice", "scheduler", async client => {
    const { rows } = await client.query(`SELECT 1 FROM product_row_state WHERE notice_rows AND ${noticeCoverage}`, [requiredMigrations]);
    if (!rows.length) return undefined;
    await client.query(`UPDATE orm_rows SET updated_at=NOW(), payload=payload - ARRAY['params','emailCopy','emailClaimedAt']
      WHERE table_name='notifications' AND id=$1 AND payload->'emailClaimedAt'=to_jsonb($2::text)`, [id, at]);
    return true;
  });
}

// Only skip a scan on a certified miss. A possible match still goes through
// the normal eligibility checks and transactional claim, including retries.
export async function mayHavePendingEmail(scope?: "live-reminders" | "other") {
  if (!persistenceEnabled()) return true;
  const filter = !scope ? "" : scope === "live-reminders"
    ? "AND payload->>'templateId'='LIVE_SESSION_REMINDER'"
    : "AND payload->>'templateId' IS DISTINCT FROM 'LIVE_SESSION_REMINDER'";
  const { rows } = await query<{ pending: boolean }>(
    `SELECT EXISTS(SELECT FROM orm_rows
       WHERE table_name='notifications' AND payload ? 'params'
         AND jsonb_typeof(payload->'params') IN ('object','array') ${filter}) AS pending
     FROM product_row_state WHERE notice_rows AND ${rowCoverage(["notifications"])}`,
    [requiredMigrations]);
  return rows[0]?.pending ?? true;
}

// Save the operator's choice and retire only this template's pending mail in
// the same transaction as a claim. Existing in-app notices and logs stay put.
export function updateOptionalMailTemplateRows(input: TemplateUpdateInput) {
  if (!hasOptionalEmail(input.id)) return undefined;
  return productRowTransaction("notice", "scheduler", async client => {
    const { rows: [state] } = await client.query<{ template: NotificationTemplate | null }>(`
      SELECT (SELECT payload FROM orm_rows WHERE table_name='notificationTemplates' AND id=$2) AS template
      FROM product_row_state WHERE notice_rows AND ${noticeCoverage}`,
    [requiredMigrations, input.id]);
    const template = state?.template;
    if (!template || template.id !== input.id || typeof template.emailEnabled !== "boolean" || !template.channels?.includes("email")) {
      return undefined;
    }
    const previous = template.emailEnabled;
    const result = updateTemplateInData({ notificationTemplates: [template], notifications: [] }, input);
    if (!result.ok) return result;
    const saved = await client.query(`UPDATE orm_rows SET payload=$2::jsonb, updated_at=NOW()
      WHERE table_name='notificationTemplates' AND id=$1`, [input.id, result.template]);
    if (saved.rowCount !== 1) throw new Error("Notification template changed while saving.");
    if (result.template.emailEnabled !== previous) {
      await client.query(`UPDATE orm_rows SET
          payload=payload - ARRAY['params','emailCopy','emailClaimedAt'], updated_at=NOW()
        WHERE table_name='notifications' AND payload->>'templateId'=$1
          AND payload ?| ARRAY['params','emailCopy','emailClaimedAt']`, [input.id]);
    }
    return result;
  });
}

export type ReminderMove = NonNullable<ProductData["studyGroupMoves"]>[string];

type ReminderFacts = {
  startsAt: Date;
  generation: number;
  pendingMoveId: string | null;
  ledger: { move: ReminderMove | null } | null;
  claimCurrent: boolean;
};

export function postgresStudyGroupReminders() {
  const backend = process.env.STUDY_GROUP_STORE?.trim().toLowerCase();
  return backend === "postgres" || (backend !== "file" && Boolean(process.env.DATABASE_URL?.trim()));
}

// The untagged attendance row predating migration 040 is generation zero.
export async function readReminderFacts(execute: typeof query, sessionId: string, userId: string,
  needsMove: boolean, claim?: { notificationId: string; claimedAt: string }) {
  const { rows: [view] } = await execute<ReminderFacts>(`SELECT s.starts_at AS "startsAt",
      CASE WHEN g.host_user_id=$2 THEN 0 ELSE COALESCE((to_jsonb(i)->>'plan_generation')::integer,0) END AS generation,
      s.pending_reschedule->>'id' AS "pendingMoveId",
      CASE WHEN $3::boolean THEN (
        SELECT jsonb_build_object('move', d.payload->($1::text)) FROM orm_rows d
        WHERE d.table_name='doc:studyGroupMoves' AND d.id='studyGroupMoves'
          AND jsonb_typeof(d.payload) IN ('object','null')
          AND EXISTS(SELECT FROM product_row_state WHERE ordered_rows AND singleton)
          AND NOT EXISTS(SELECT FROM orm_rows WHERE table_name='doc:studyGroupMoves' AND id<>'studyGroupMoves')
      ) END AS ledger,
      ($4::text IS NULL OR EXISTS(SELECT FROM orm_rows n
        WHERE n.table_name='notifications' AND n.id=$4 AND n.payload->'userId'=to_jsonb($2::text)
          AND n.payload->>'templateId'='LIVE_SESSION_REMINDER' AND n.payload->>'sessionId'=$1
          AND n.payload->'emailClaimedAt'=to_jsonb($5::text)
          AND COALESCE(n.payload->>'withdrawnAt','')=''
          AND n.payload->'noticePurged' IS DISTINCT FROM 'true'::jsonb
          AND EXISTS(SELECT FROM product_row_state WHERE notice_rows AND ${rowCoverage(["notifications"], "$6")}))) AS "claimCurrent"
      FROM live_sessions s
      JOIN study_groups g ON g.id=s.group_id AND g.status='active'
      JOIN study_group_memberships m ON m.group_id=g.id AND m.user_id=$2 AND m.left_at IS NULL
      LEFT JOIN study_group_attendance_intents i ON i.session_id=s.id AND i.user_id=$2 AND i.cancelled_at IS NULL
      WHERE s.id=$1 AND s.status='scheduled' AND (g.host_user_id=$2 OR i.id IS NOT NULL)`,
    [sessionId, userId, needsMove, claim?.notificationId ?? null, claim?.claimedAt ?? null, requiredMigrations]);
  return view;
}

// The standalone older group writer keeps the move ledger in the base file.
// Project only its session entry and leave document overrides authoritative.
export async function readLegacyReminderMove(sessionId: string) {
  const { rows: [view] } = await query<{ move: ReminderMove | null }>(`
    SELECT (content::json->'studyGroupMoves'->($1::text))::jsonb AS move FROM app_files
    WHERE path='learning_guide/product.json' AND storage='db'
      AND NOT EXISTS(SELECT FROM orm_rows WHERE table_name='doc:studyGroupMoves')`, [sessionId]);
  return view;
}
