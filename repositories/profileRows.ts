import { isDeepStrictEqual } from "node:util";
import type { PoolClient } from "pg";
import type { ProductUser } from "@/contracts/product";
import { productRowTransaction } from "./productRowTransaction";
import { readAccountById } from "./accountRows";
import { revokeUserSessions } from "./sessionWrite";
import { editProductData } from "./productRepository";

// SQL identifiers come only from this map. Optional attributes are patched
// by top-level key so private state from other domains survives partial edits.
const columns = {
  email: "email", passwordHash: "password_hash", nickname: "nickname", locale: "locale",
  role: "role", status: "status", emailVerifiedAt: "email_verified_at", createdAt: "created_at",
} as const;

/** Both records belong to the same user lock. Snapshot before a mutating callback. */
export async function saveUserRow(client: PoolClient, user: ProductUser, previous: ProductUser): Promise<void> {
  if (previous.id !== user.id) throw new Error("Profile identity changed during update");
  const params: unknown[] = [user.id];
  const set: string[] = [];
  for (const key of Object.keys(columns) as (keyof typeof columns)[]) {
    if (previous[key] !== user[key]) set.push(`${columns[key]}=$${params.push(user[key])}`);
  }

  const removed: string[] = [];
  const changed: Record<string, unknown> = Object.create(null);
  for (const key of new Set([...Object.keys(previous), ...Object.keys(user)])) {
    if (key === "id" || Object.hasOwn(columns, key)) continue;
    const value = Object.hasOwn(user, key) ? user[key as keyof ProductUser] : undefined;
    if (value === undefined) {
      if (Object.hasOwn(previous, key)) removed.push(key);
    } else if (!isDeepStrictEqual(value, previous[key as keyof ProductUser])) {
      changed[key] = value;
    }
  }
  if (removed.length || Object.keys(changed).length) {
    set.push(`extra=(extra - $${params.push(removed)}::text[]) || $${params.push(changed)}::jsonb`);
  }
  if (!set.length) return;
  const result = await client.query(`UPDATE auth_users SET ${set.join(", ")} WHERE id=$1`, params);
  if (result.rowCount !== 1) throw new Error("Profile row changed during update");
}

// The callback builds a new record from the current one. Null rejects a
// preference without writing. Only missing coverage selects the aggregate.
export async function writeProfileRow<T extends ProductUser | null>(
  userId: string, apply: (current: Readonly<ProductUser> | null) => T, rotate = false,
): Promise<T> {
  const change = (current: ProductUser | null) => {
    const next = apply(current);
    if (next && (!current || next.id !== userId)) throw new Error("Profile identity changed during update");
    return next;
  };
  const result = await productRowTransaction("user", userId, async client => {
    const current = await readAccountById(userId, client);
    if (current === undefined) return undefined;
    const next = change(current);
    if (next && current) await saveUserRow(client, next, current);
    if (next && rotate) await revokeUserSessions(client, userId);
    return next;
  });
  if (result !== undefined) return result;
  return editProductData(data => {
    const index = data.users.findIndex(user => user.id === userId);
    const next = change(data.users[index] ?? null);
    if (next) data.users[index] = next;
    if (next && rotate) data.sessions = data.sessions.filter(session => session.userId !== userId);
    return next;
  });
}
