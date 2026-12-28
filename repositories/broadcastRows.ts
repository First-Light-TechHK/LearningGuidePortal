import type { PoolClient } from "pg";
import type { ProductNotification, ProductSubscription } from "@/contracts/product";
import type { AudienceData, BroadcastData } from "@/services/notifications/core";
import type { NotificationBroadcast } from "@/services/notifications/types";
import { persistenceEnabled } from "@/services/persistence/config";
import { query } from "@/services/persistence/db";
import { prepend } from "./notificationRows";
import { exclusiveProductTransaction, validRowKey } from "./productRowTransaction";
import { requiredMigrations, rowCoverage } from "./rowCoverage";

const historyTables = ["notificationBroadcasts", "notifications"];
const sendTables = [...historyTables, "notificationLog", "users", "subscriptions"];
const activeUsers = `u.status='active'
  AND COALESCE(u.extra->>'deactivatedAt','')='' AND COALESCE(u.extra->>'mergedIntoUserId','')=''`;
const audienceAccount = `json_build_object('id',u.id,'locale',u.locale,'status',u.status,
  'email',u.email,'emailVerifiedAt',u.email_verified_at)`;

export async function readBroadcastAudience(audience: "all" | "paid" | "counts", client?: PoolClient) {
  if (!persistenceEnabled()) return undefined;
  // Only project the eligible account fields and purchased periods used by the
  // domain rule. It remains responsible for dates, grace and locale.
  const sql = `WITH learners AS (
    SELECT u.id, u.study_position, ${audienceAccount} AS account
    FROM auth_users u WHERE ${activeUsers}
      AND COALESCE(u.email,'')<>'' AND COALESCE(u.email_verified_at,'')<>''
  ), purchases AS (
    SELECT s.payload FROM orm_rows s JOIN learners u ON u.id=s.payload->>'userId'
    WHERE $2<>'all' AND s.table_name='subscriptions' AND s.payload->>'source'='purchase'
      AND s.payload->>'state' IN ('active','cancel_at_period_end','grace')
  )
  SELECT ARRAY(SELECT account FROM learners u
      WHERE $2<>'paid' OR EXISTS (SELECT FROM purchases p WHERE p.payload->>'userId'=u.id)
      ORDER BY u.study_position NULLS LAST, u.id COLLATE "C") AS users,
    ARRAY(SELECT payload FROM purchases) AS subscriptions
  FROM product_row_state WHERE auth_ready AND ${rowCoverage(["users", "subscriptions"])}`;
  const values = [requiredMigrations, audience];
  const { rows } = client ? await client.query<AudienceData>(sql, values) : await query<AudienceData>(sql, values);
  return rows[0];
}

function broadcastView(broadcast: NotificationBroadcast | null, notifications: ProductNotification[] = []): BroadcastData {
  return { notificationBroadcasts: broadcast ? [broadcast] : [], notifications, notificationLog: [],
    users: [], subscriptions: [] };
}

type BroadcastView = { broadcast: NotificationBroadcast | null; notifications: ProductNotification[] };

function selectBroadcast(includeNotifications: boolean, coverage: string) {
  return `SELECT (SELECT payload FROM orm_rows WHERE table_name='notificationBroadcasts' AND id=$2) AS broadcast,
    ARRAY(SELECT payload FROM orm_rows WHERE ${includeNotifications ? "table_name='notifications' AND payload->>'broadcastId'=$2 AND payload->'noticePurged' IS DISTINCT FROM 'true'::jsonb" : "FALSE"}
      ORDER BY study_position NULLS LAST, id COLLATE "C") AS notifications
    FROM product_row_state WHERE ${coverage}`;
}

export async function readBroadcastRows(id: string) {
  if (!persistenceEnabled() || !validRowKey(id)) return undefined;
  const { rows: [view] } = await query<BroadcastView>(selectBroadcast(true, rowCoverage(historyTables)), [requiredMigrations, id]);
  return view ? broadcastView(view.broadcast, view.notifications) : undefined;
}

export function changeBroadcastRows<T>(id: string, action: "draft" | "send" | "withdraw",
  apply: (view: BroadcastData) => T) {
  if (!validRowKey(id)) return undefined;
  return exclusiveProductTransaction(async client => {
    // Fanout and withdrawal may touch many users and must observe the same
    // barrier as existing product writes, notification claims and read events.
    const mutatesNotices = action !== "draft";
    const tables = action === "send" ? sendTables : mutatesNotices
      ? [...historyTables, "notificationLog"] : ["notificationBroadcasts"];
    const { rows: [stored] } = await client.query<BroadcastView>(
      selectBroadcast(mutatesNotices, `${mutatesNotices ? "notice_rows AND " : ""}${rowCoverage(tables)}`),
      [requiredMigrations, id]);
    if (!stored) return undefined;
    const view = broadcastView(stored.broadcast, stored.notifications);
    if (action === "send" && stored.broadcast?.status === "draft" && !stored.broadcast.deletedAt) {
      const audience = await readBroadcastAudience(stored.broadcast.audience, client);
      if (!audience) return undefined;
      Object.assign(view, audience);
    }
    const existing = stored.broadcast ? JSON.stringify(stored.broadcast) : null;
    const existingCount = view.notifications.length;
    const result = apply(view);
    const updated = view.notificationBroadcasts?.[0];
    if (updated && JSON.stringify(updated) !== existing) {
      if (existing === null) {
        await client.query(`INSERT INTO orm_rows(table_name,id,payload,study_position)
          SELECT 'notificationBroadcasts',$1,$2::jsonb,LEAST(0,MIN(study_position))-1
          FROM orm_rows WHERE table_name='notificationBroadcasts'`, [id, JSON.stringify(updated)]);
      } else {
        await client.query(`UPDATE orm_rows SET payload=$2::jsonb,updated_at=NOW()
          WHERE table_name='notificationBroadcasts' AND id=$1`, [id, JSON.stringify(updated)]);
      }
    }
    if (action === "send") {
      await prepend(client, "notifications", view.notifications.slice(0, view.notifications.length - existingCount));
    }
    if (action === "withdraw" && view.notificationLog!.length) {
      const ids = view.notificationLog!.map(item => item.notificationId);
      await client.query(`UPDATE orm_rows SET payload=jsonb_set(payload,'{withdrawnAt}',to_jsonb($2::text)),updated_at=NOW()
        WHERE table_name='notifications' AND id=ANY($1::text[])`, [ids, updated?.withdrawnAt]);
    }
    await prepend(client, "notificationLog", view.notificationLog!);
    return result;
  });
}

export function changeBroadcastTestRows<T>(email: string, apply: (view: BroadcastData) => T) {
  const address = email.trim().toLowerCase();
  if (!validRowKey(address)) return undefined;
  return exclusiveProductTransaction(async client => {
    const { rows: [data] } = await client.query<Pick<AudienceData, "users">>(`
      SELECT ARRAY(SELECT ${audienceAccount} FROM auth_users u
        WHERE lower(btrim(u.email))=$2 AND ${activeUsers}
        ORDER BY u.study_position NULLS LAST, u.id COLLATE "C") AS users
      FROM product_row_state
      WHERE auth_ready AND notice_rows AND ${rowCoverage(["users", "notifications", "notificationLog"])}`,
      [requiredMigrations, address]);
    if (!data) return undefined;
    const view = broadcastView(null);
    view.users = data.users;
    const result = apply(view);
    await prepend(client, "notifications", view.notifications);
    await prepend(client, "notificationLog", view.notificationLog!);
    return result;
  });
}
