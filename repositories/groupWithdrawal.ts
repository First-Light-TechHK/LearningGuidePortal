import type { PoolClient } from "pg";
import type { ProductData, ProductNotification } from "@/contracts/product";
import type { MemberWithdrawal } from "@/modules/group-study/repository";
import { reminderPolicy } from "@/services/groupReminderPolicy";
import type { query } from "@/services/persistence/db";
import { syncReadDocuments } from "./notificationRows";
import { ensureProductData } from "./productRepository";
import { exclusiveProductTransaction, productRowTransaction, validRowKey } from "./productRowTransaction";
import { writeProductSnapshot } from "./productTransactionRepository";
import { requiredMigrations, rowCoverage } from "./rowCoverage";

type Policy = ReturnType<typeof reminderPolicy>;
type ReminderRow = Pick<ProductNotification, "id" | "userId" | "sessionId" | "planGeneration" | "title" | "templateId" | "createdAt">;
type MoveView = Pick<ProductData, "studyGroupMoves">;

async function readMoveLedger(client: PoolClient) {
  const { rows: [view] } = await client.query<MoveView>(`
    SELECT moves.payload AS "studyGroupMoves" FROM product_row_state
    JOIN orm_rows moves ON moves.table_name='doc:studyGroupMoves' AND moves.id='studyGroupMoves'
    WHERE notice_rows AND ${rowCoverage(["notifications"])}
      AND jsonb_typeof(moves.payload) IN ('object','null')
      AND NOT EXISTS (SELECT FROM orm_rows WHERE table_name='doc:studyGroupMoves' AND id<>'studyGroupMoves')`,
    [requiredMigrations]);
  return view;
}

async function removeRows(client: PoolClient, userId: string, view: MoveView, { sessionIds, keep, updateMoves }: Policy) {
  const { rows } = await client.query<ReminderRow>(`
    SELECT id, payload->'userId' AS "userId", payload->'sessionId' AS "sessionId", payload->'title' AS title,
      payload->'templateId' AS "templateId", payload->'createdAt' AS "createdAt", payload->'planGeneration' AS "planGeneration"
    FROM orm_rows WHERE table_name='notifications' AND payload->>'userId'=$1
      AND payload->>'sessionId'=ANY($2::text[]) AND payload->'noticePurged' IS DISTINCT FROM 'true'::jsonb`,
    [userId, sessionIds]);
  const ids = rows.filter(item => !keep(item)).map(item => item.id);
  if (updateMoves(view)) {
    const updated = await client.query(`UPDATE orm_rows SET payload=$1::jsonb, updated_at=NOW()
      WHERE table_name='doc:studyGroupMoves' AND id='studyGroupMoves'`, [JSON.stringify(view.studyGroupMoves)]);
    if (updated.rowCount !== 1) throw new Error("Study Group move ledger changed.");
  }
  // Tombstones hide legacy base copies until the next snapshot compaction.
  if (ids.length) {
    const removed = await client.query(`UPDATE orm_rows SET payload=jsonb_build_object('id',id,'noticePurged',true), updated_at=NOW()
      WHERE table_name='notifications' AND id=ANY($1::text[]) AND payload->>'userId'=$2
        AND payload->>'sessionId'=ANY($3::text[])`, [ids, userId, sessionIds]);
    if (removed.rowCount !== ids.length) throw new Error("Study Group reminder changed.");
  }
  return ids.length;
}

export function withdrawReminderRows(userId: string, rules: Policy) {
  if (!validRowKey(userId) || !rules.sessionIds.every(validRowKey)) return undefined;
  return productRowTransaction("notice", "scheduler", async client => {
    const view = await readMoveLedger(client);
    return view ? removeRows(client, userId, view, rules) : undefined;
  });
}

export async function withdrawFromSnapshot(data: ProductData, rules: Policy, execute?: typeof query) {
  rules.updateMoves(data);
  const before = data.notifications.length;
  data.notifications = data.notifications.filter(rules.keep);
  const count = before - data.notifications.length;
  if (count && execute) await syncReadDocuments(execute, data);
  return count;
}

// Lock order: product barrier, scheduler (row case), group. A coverage miss
// releases the row transaction BEFORE attempting the group mutation. Never
// replay the mutation on a failed query or an uncertain commit.
export async function withMemberWithdrawal<T extends MemberWithdrawal | null>(
  userId: string, mutate: (client: PoolClient) => Promise<T>,
): Promise<T> {
  if (!validRowKey(userId)) throw new Error("Invalid group member.");
  const scoped = await productRowTransaction("notice", "scheduler", async client => {
    const view = await readMoveLedger(client);
    if (!view) return undefined;
    const result = await mutate(client);
    if (result?.sessionIds.length) await removeRows(client, userId, view, reminderPolicy({ ...result, userId }));
    return { result };
  });
  if (scoped) return scoped.result;
  const full = await exclusiveProductTransaction(async client => {
    // Finish any legacy file read before taking the group write lock.
    const read: typeof query = (sql, args) => client.query(sql, args);
    const data = await ensureProductData({ read });
    const result = await mutate(client);
    if (result?.sessionIds.length) {
      await withdrawFromSnapshot(data, reminderPolicy({ ...result, userId }), read);
      await writeProductSnapshot(client, data);
    }
    return { result };
  });
  if (!full) throw new Error("Product persistence unavailable.");
  return full.result;
}
