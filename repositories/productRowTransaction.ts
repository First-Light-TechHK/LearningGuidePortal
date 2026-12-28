import type { PoolClient } from "pg";
import { persistenceEnabled } from "@/services/persistence/config";
import { ensureSchema, getPool } from "@/services/persistence/db";

// Do not let PostgreSQL text coercion alias a malformed key to an unrelated user.
export const validRowKey = (key: string) => typeof key === "string" && key.length > 0 && !key.includes("\0") && key.isWellFormed();

export function studyKey(userId: string, courseId: string) {
  return JSON.stringify([userId, courseId]);
}

export async function lockStudy(client: PoolClient, userId: string, courseId: string) {
  await client.query("SELECT pg_advisory_xact_lock(719305, hashtext($1))", [studyKey(userId, courseId)]);
}

/** Writers acquire the compatibility barrier, then user (if needed), then
 * study key. A later statement sees the previous holder's commit. Never run
 * aggregate fallback on this connection or retry a failed commit here. */
export async function productRowTransaction<T>(scope: "study" | "user" | "course" | "notice", key: string,
  operation: (client: PoolClient) => Promise<T | undefined>): Promise<T | undefined> {
  if (!validRowKey(key)) return undefined;
  return underBarrier(operation, { scope, key });
}

// A catalogue revision or an all-users expiry can affect any study key.
// Use the aggregate writer's barrier, but change only the affected rows.
export function exclusiveProductTransaction<T>(operation: (client: PoolClient) => Promise<T | undefined>) {
  return underBarrier(operation);
}

async function underBarrier<T>(operation: (client: PoolClient) => Promise<T | undefined>,
  target?: { scope: "study" | "user" | "course" | "notice"; key: string }): Promise<T | undefined> {
  if (!persistenceEnabled()) return undefined;
  await ensureSchema();
  const client = await getPool().connect();
  let discard = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    if (target) {
      await client.query("SELECT pg_advisory_xact_lock_shared(719301, 1)");
      await client.query("SELECT pg_advisory_xact_lock($1::int, hashtext($2))",
        [{ study: 719305, user: 719306, course: 719308, notice: 719309 }[target.scope], target.key]);
    } else {
      await client.query("SELECT pg_advisory_xact_lock(719301, 1)");
    }
    const result = await operation(client);
    await client.query(result === undefined ? "ROLLBACK" : "COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => { discard = true; });
    throw error;
  } finally {
    client.release(discard);
  }
}
