import type { PoolClient } from "pg";
import type { ProductToken, ProductUser } from "@/contracts/product";
import { persistenceEnabled } from "@/services/persistence/config";
import { query } from "@/services/persistence/db";
import { accountCoverage, readAccountById } from "./accountRows";
import { saveUserRow } from "./profileRows";
import { productRowTransaction } from "./productRowTransaction";
import { requiredMigrations } from "./rowCoverage";
import { revokeUserSessions } from "./sessionWrite";

const covered = `FROM product_row_state s WHERE s.reset_rows AND s.auth_reset_ready AND ${accountCoverage}`;

// A unique hash gives a definitive miss only for a certified collection.
export async function readResetLink(hash: string, client?: PoolClient) {
  if (!persistenceEnabled()) return undefined;
  const sql = `SELECT (SELECT auth_reset_value(r) FROM auth_password_resets r
    WHERE token_hash=$2 ${client ? "FOR UPDATE" : ""}) AS link ${covered}`;
  const args = [requiredMigrations, hash];
  type Row = { link: ProductToken | null };
  const { rows } = client ? await client.query<Row>(sql, args) : await query<Row>(sql, args);
  return rows[0]?.link;
}

export function reserveResetRow(userId: string,
  reserve: (account: ProductUser, latest?: ProductToken) => ProductToken | null) {
  return productRowTransaction("user", userId, async client => {
    const user = await readAccountById(userId, client);
    if (!user) return undefined;
    const { rows: [view] } = await client.query<{ latest: ProductToken | null }>(`
      SELECT (SELECT auth_reset_value(r) FROM auth_password_resets r
        WHERE user_id=$2 ORDER BY study_position LIMIT 1) AS latest ${covered}`, [requiredMigrations, userId]);
    if (!view) return undefined;
    const token = reserve(user, view.latest ?? undefined);
    if (!token) return false;
    if (view.latest) {
      await client.query(`UPDATE auth_password_resets SET used_at=$2
        WHERE user_id=$1 AND (used_at IS NULL OR used_at='')`, [userId, token.createdAt]);
    }
    await client.query(`INSERT INTO auth_password_resets(id,user_id,token_hash,created_at,expires_at,study_position)
      VALUES ($1,$2,$3,$4,$5,-nextval('registration_position'))`,
    [token.id, userId, token.tokenHash, token.createdAt, token.expiresAt]);
    return true;
  });
}

export function consumeResetRow(link: ProductToken, apply: (user: ProductUser, link: ProductToken | null) => void) {
  return productRowTransaction("user", link.userId, async client => {
    const user = await readAccountById(link.userId, client);
    if (!user) return undefined;
    const current = await readResetLink(link.tokenHash, client);
    if (current === undefined || (current && (current.id !== link.id || current.userId !== user.id))) return undefined;
    const previous = { ...user };
    apply(user, current);
    if (!current?.usedAt) throw new Error("Reset link was not consumed");
    const changed = await client.query(`UPDATE auth_password_resets SET used_at=$2
      WHERE id=$1 AND user_id=$3 AND token_hash=$4 AND (used_at IS NULL OR used_at='')`,
    [current.id, current.usedAt, user.id, link.tokenHash]);
    if (changed.rowCount !== 1) throw new Error("Reset link changed");
    await saveUserRow(client, user, previous);
    await revokeUserSessions(client, user.id);
    return user;
  });
}
