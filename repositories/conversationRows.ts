import type { PoolClient } from "pg";
import { editProductData } from "./productRepository";
import { readSessionRows, type SessionRows } from "./sessionRead";
import type { LearningView } from "./learnerReads";
import type { ProductConversation, ProductData } from "@/contracts/product";
import { persistenceEnabled } from "@/services/persistence/config";
import { query } from "@/services/persistence/db";
import { lockStudy, productRowTransaction, validRowKey } from "./productRowTransaction";
import { requiredMigrations, rowCoverage } from "./rowCoverage";

type ConversationKey = Pick<ProductConversation, "id" | "userId" | "courseId" | "lessonId">;
type Lookup = Omit<ConversationKey, "id"> & { id?: string };

// undefined means the legacy array must decide. null is a covered miss.
// Never pick an arbitrary winner when two historical chats share a lesson.
export async function readConversationRow(key: Lookup, client?: PoolClient) {
  const { id, userId, courseId, lessonId } = key;
  if (!persistenceEnabled() || !validRowKey(userId) || !validRowKey(courseId)
    || (id !== undefined && !validRowKey(id)) || (lessonId !== null && !validRowKey(lessonId))) return undefined;
  const args = [requiredMigrations, userId, courseId, lessonId];
  if (id) args.push(id);
  const sql = `SELECT ARRAY(SELECT payload FROM orm_rows
    WHERE table_name='conversations' ${id ? "AND id=$5" : ""}
      AND payload->>'userId'=$2 AND payload->>'courseId'=$3
      AND payload->>'lessonId' IS NOT DISTINCT FROM $4::text
    LIMIT 2 ${client ? "FOR UPDATE" : ""}) AS items
    FROM product_row_state WHERE conversation_rows AND ${rowCoverage(["conversations"])}`;
  type Match = { items: ProductConversation[] };
  const { rows } = client ? await client.query<Match>(sql, args) : await query<Match>(sql, args);
  const items = rows[0]?.items;
  if (!items || items.length > 1) return undefined;
  return items[0] ?? null;
}

// A legacy document shadows both representations. Do not acknowledge an
// invisible write or silently discard that document during a full save.
export class ConversationOverride extends Error {}
export async function editConversationList<T>(change: (data: ProductData) => T): Promise<T> {
  // The aggregate API publishes every normal return. A rejected intent must
  // roll back even when coverage is unavailable. Only catch this invocation.
  let rejected: { result: T } | undefined;
  try {
    return await editProductData(async (data, read) => {
      if (read && (await read("SELECT 1 FROM orm_rows WHERE table_name='doc:conversations' LIMIT 1")).rowCount) {
        throw new ConversationOverride("Conversation document overrides the collection");
      }
      const result = change(data);
      if (result === null || result === false) {
        rejected = { result };
        throw rejected;
      }
      return result;
    });
  } catch (error) {
    if (rejected && error === rejected) return rejected.result;
    throw error;
  }
}

type CardStudy = Pick<ProductData, "courses" | "entitlements" | "adminCatalogueSnapshot">;

export async function readCardStudy(courseId: string, userId: string, client?: PoolClient) {
  if (!persistenceEnabled() || !validRowKey(courseId) || !validRowKey(userId)) return undefined;
  const sql = `SELECT catalogue AS "adminCatalogueSnapshot",
    ARRAY(SELECT payload FROM orm_rows WHERE table_name='courses' AND id=$2) AS courses,
    ARRAY(SELECT payload FROM orm_rows WHERE table_name='entitlements'
      AND payload->>'userId'=$3 AND payload->'userId'=to_jsonb($3::text)) AS entitlements
    FROM product_row_state WHERE ${rowCoverage(["courses", "entitlements", "adminCatalogueSnapshot"])}`;
  const args = [requiredMigrations, courseId, userId];
  const { rows: [study] } = client ? await client.query<CardStudy>(sql, args) : await query<CardStudy>(sql, args);
  return study;
}

export type CardGuard = {
  tokenHash: string;
  needsAggregate: boolean;
  allows: (session: SessionRows, study: CardStudy | (CardStudy & LearningView)) => boolean;
};

// New chats and removals still require the array's order and uniqueness rules.
// Only an existing row can be edited here, under the same barrier as snapshot writers.
export async function editConversationRow<T>(key: ConversationKey, change: (current: ProductConversation) => T | null, guard?: CardGuard) {
  if (!validRowKey(key.id)) return undefined;
  return productRowTransaction("user", key.userId, async client => {
    // Reuse the locked connection. Revocation, logout and password rotation
    // may have completed during an upstream check.
    if (guard) await lockStudy(client, key.userId, key.courseId);
    const current = await readConversationRow(key, client);
    if (!current) return current;
    if (guard) {
      // Hidden access can depend on enrollment history. A locally authored
      // course in Admin mode can also be shadowed by another syllabus.
      if (guard.needsAggregate) return undefined;
      const session = await readSessionRows(guard.tokenHash, { client });
      const study = await readCardStudy(key.courseId, key.userId, client);
      if (!session || !study) return undefined;
      if (!guard.allows(session, study)) return null;
    }
    if (!current) return current;
    const result = change(current);
    if (result !== null) {
      await client.query(`UPDATE orm_rows SET payload=$2, updated_at=NOW()
        WHERE table_name='conversations' AND id=$1 AND payload IS DISTINCT FROM $2::jsonb`,
      [key.id, current]);
    }
    return result;
  });
}
