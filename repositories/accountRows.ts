import type { PoolClient } from "pg";
import type { ProductUser } from "@/contracts/product";
import { persistenceEnabled } from "@/services/persistence/config";
import { query } from "@/services/persistence/db";
import { validRowKey } from "./productRowTransaction";
import { requiredMigrations } from "./rowCoverage";

// A document override can replace even a complete set of users or sessions.
// Never infer a safe password rotation from account coverage alone.
export const accountCoverage = `s.singleton AND s.auth_ready
  AND NOT EXISTS (SELECT id FROM unnest($1::text[]) AS needed(id) EXCEPT SELECT id FROM data_migrations)`;
const covered = `FROM product_row_state s WHERE ${accountCoverage}`;

// The marker and result must come from the same statement. A covered miss is
// null, whereas absent coverage delegates to the existing historical reader.
export async function readAccountById(userId: string, client?: PoolClient) {
  if (!persistenceEnabled() || !validRowKey(userId)) return undefined;
  const sql = `SELECT (SELECT auth_user_value(u) FROM auth_users u WHERE u.id=$2
    ${client ? "FOR UPDATE" : ""}) AS account ${covered}`;
  type Row = { account: ProductUser | null };
  const args = [requiredMigrations, userId];
  const result = client ? await client.query<Row>(sql, args) : await query<Row>(sql, args);
  const account = result.rows[0]?.account;
  return account && account.id !== userId ? undefined : account;
}

// Use the normalized email index to locate the candidate, preserving exact
// equality so a historical spelling does not confer a different identity.
export const matchingEmailAccounts = `FROM auth_users u
  WHERE nullif(btrim(u.email), '') IS NOT NULL
  AND lower(btrim(u.email))=lower($2)
  AND u.email COLLATE "C"=$2 LIMIT 2`;

export async function readAccountByEmail(email: string, client?: PoolClient) {
  if (!persistenceEnabled() || !validRowKey(email) || !email.trim()) return undefined;
  type Result = { accounts: ProductUser[] };
  const sql = `SELECT ARRAY(SELECT auth_user_value(u) ${matchingEmailAccounts}) AS accounts ${covered}`;
  const args = [requiredMigrations, email];
  const { rows } = client ? await client.query<Result>(sql, args) : await query<Result>(sql, args);
  if (!rows.length || rows[0].accounts.length > 1) return undefined;
  const [account] = rows[0].accounts;
  if (!account) return null;
  return account.email === email ? account : undefined;
}

export async function readAccountNames(userIds: readonly string[]) {
  if (!persistenceEnabled() || !userIds.every(validRowKey)) return undefined;
  const { rows } = await query<{ users: Pick<ProductUser, "id" | "nickname">[] }>(`SELECT ARRAY(
    SELECT json_build_object('id', id, 'nickname', nickname)
    FROM auth_users WHERE id=ANY($2::text[])
  ) AS users ${covered}`, [requiredMigrations, userIds]);
  return rows[0]?.users;
}

/** Called under the registration lock. A conflict or uncovered store leaves the write to the caller. */
export async function insertAccount(client: PoolClient, user: ProductUser & { email: string }) {
  const { rowCount } = await client.query(`
    WITH covered_candidate AS MATERIALIZED (
      SELECT $2::jsonb AS payload, nextval('registration_position') AS position ${covered}
    )
    INSERT INTO auth_users
    SELECT u.* FROM covered_candidate c CROSS JOIN LATERAL auth_user_record(c.payload, c.position) u
    ON CONFLICT DO NOTHING`, [requiredMigrations, user]);
  return rowCount === 1;
}
