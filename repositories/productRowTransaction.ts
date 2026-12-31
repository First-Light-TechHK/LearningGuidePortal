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

// Next can bundle this module more than once while sharing a pool. Queue
// operations on the same inbox before checkout. Keep one slot for other work
// even if an exclusive notification job is holding up several inboxes.
const noticeQueue = Symbol.for("learning-guide.notice-queue");
type NoticeQueue = {
  tails: Map<string, Promise<void>>;
  waiting: Array<() => void>;
  active: number;
};

async function queueNotice<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const pool = getPool() as ReturnType<typeof getPool> & { [noticeQueue]?: NoticeQueue };
  const queue: NoticeQueue = pool[noticeQueue] ??= { tails: new Map(), waiting: [], active: 0 };
  const previous = queue.tails.get(key);
  let release!: () => void;
  const tail = new Promise<void>(resolve => { release = resolve; });
  queue.tails.set(key, tail);
  if (previous) await previous;
  const limit = Math.max(1, pool.options.max! - 1);
  if (queue.active < limit) queue.active++;
  else await new Promise<void>(resolve => queue.waiting.push(resolve));
  try {
    return await operation();
  } finally {
    const next = queue.waiting.shift();
    if (next) next();
    else queue.active--;
    if (queue.tails.get(key) === tail) queue.tails.delete(key);
    release();
  }
}

type RowScope = "study" | "user" | "course" | "notice" | "inbox";

/** PostgreSQL arbitrates between clients and workers. Never run aggregate
 * fallback on this connection or retry a failed commit here. */
export async function productRowTransaction<T>(scope: RowScope, key: string,
  operation: (client: PoolClient) => Promise<T | undefined>): Promise<T | undefined> {
  if (!validRowKey(key)) return undefined;
  if (scope !== "inbox" && !(scope === "notice" && key === "scheduler")) {
    return underBarrier(operation, { scope, key });
  }
  if (!persistenceEnabled()) return undefined;
  // The empty queue key is reserved for scheduler writes. User keys are nonempty.
  return queueNotice(scope === "inbox" ? key : "", () => underBarrier(operation, { scope, key }));
}

// A catalogue revision or an all-users expiry can affect any study key.
// Use the aggregate writer's barrier, but change only the affected rows.
export function exclusiveProductTransaction<T>(operation: (client: PoolClient) => Promise<T | undefined>) {
  return underBarrier(operation);
}

async function underBarrier<T>(operation: (client: PoolClient) => Promise<T | undefined>,
  target?: { scope: RowScope; key: string }): Promise<T | undefined> {
  if (!persistenceEnabled()) return undefined;
  await ensureSchema();
  const client = await getPool().connect();
  let discard = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    if (target) {
      await client.query("SELECT pg_advisory_xact_lock_shared(719301, 1)");
      await client.query("SELECT pg_advisory_xact_lock($1::int, hashtext($2))",
        [{ study: 719305, user: 719306, course: 719308, notice: 719309, inbox: 719311 }[target.scope], target.key]);
      if (target.scope === "inbox") {
        // A read transition changes only its owner's counts. Scheduler, email
        // and registration writers still take this same lock exclusively.
        await client.query("SELECT pg_advisory_xact_lock_shared(719309, hashtext('scheduler'))");
      }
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
