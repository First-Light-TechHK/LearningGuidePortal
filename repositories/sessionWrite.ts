import type { PoolClient } from "pg";
import type { ProductSession, ProductUser } from "@/contracts/product";
import { productRowTransaction } from "./productRowTransaction";
import { accountCoverage } from "./accountRows";
import { requiredMigrations } from "./rowCoverage";
import { needsLegacySessionRegion, readSessionOwner, readSessionRows, type SessionRows } from "./sessionRead";

async function revoke(client: PoolClient, userId: string, ids?: string[]) {
  if (ids?.length === 0) return;
  const changed = await client.query(`
    DELETE FROM auth_sessions WHERE user_id = $1
      ${ids ? "AND id = ANY($2::text[])" : ""}`, ids ? [userId, ids] : [userId]);
  if (ids && changed.rowCount !== ids.length) throw new Error("Session ownership changed during revocation");
}

/** Called only after readAccountById verified user and session coverage under the user lock. */
export async function revokeUserSessions(client: PoolClient, userId: string): Promise<void> {
  await revoke(client, userId);
}

// Device labels are for display only. Replacement needs the trusted type,
// never the session hash, browser-supplied labels or a historical region.
export type SessionCandidate = Pick<ProductSession, "id" | "userId" | "expiresAt"> & {
  device?: Pick<NonNullable<ProductSession["device"]>, "type">;
};

// The caller has already locked or created the session owner in this transaction.
export async function appendSessionRow(client: PoolClient, session: ProductSession): Promise<boolean> {
  // Keep the new session after all surviving sessions for its account.
  // A checkpoint may have assigned positions ahead of the write sequence.
  const inserted = await client.query(`
    WITH retained AS (
      SELECT max(study_position) AS last_position FROM auth_sessions WHERE user_id = $2
    )
    INSERT INTO auth_sessions (id, user_id, token_hash, created_at, expires_at, device, browser_device, study_position)
    SELECT $1, $2, $3, $4, $5, $6::jsonb, $7::jsonb,
      GREATEST(nextval('registration_position'), COALESCE(last_position, 0) + 1)
    FROM retained WHERE last_position IS DISTINCT FROM 9223372036854775807`,
    [session.id, session.userId, session.tokenHash, session.createdAt, session.expiresAt, session.device, session.browserDevice]);
  return inserted.rowCount === 1;
}

/** Keep replacement and creation atomic, including for two simultaneous logins. */
export async function insertSessionRow(session: ProductSession, keep: (row: SessionCandidate, at: number) => boolean,
  verify: (owner: ProductUser | null) => void) {
  return productRowTransaction("user", session.userId, async client => {
    // The per-user lock precedes this statement. Read the current account
    // and its device candidates in one snapshot, locking the owner first.
    type Login = { owner: ProductUser | null; sessions: SessionCandidate[] };
    const { rows: [login] } = await client.query<Login>(`
      SELECT u.account AS owner, ARRAY(
        SELECT json_build_object('id', candidate.id, 'userId', candidate.user_id,
          'expiresAt', candidate.expires_at,
          'device', json_build_object('type', candidate.device->'type'))
        FROM auth_sessions candidate WHERE candidate.user_id = u.id FOR UPDATE
      ) AS sessions
      FROM product_row_state s LEFT JOIN (
        SELECT u.id, auth_user_value(u) AS account FROM auth_users u WHERE u.id = $2 FOR UPDATE
      ) u ON true WHERE ${accountCoverage}`, [requiredMigrations, session.userId]);
    if (!login || (login.owner && login.owner.id !== session.userId)) return undefined;
    verify(login.owner);
    const at = Date.now(), remove: string[] = [];
    for (const payload of login.sessions) {
      if (payload.userId !== session.userId) return undefined;
      if (!keep(payload, at)) remove.push(payload.id);
    }
    await revoke(client, session.userId, remove);
    // An exhausted legacy position can be renumbered by the full-save path.
    return await appendSessionRow(client, session) ? true : undefined;
  });
}

/** The per-user lock is already held. Check coverage and revoke this
 * exact token in a single statement, without reading its account. */
async function deleteSessionRow(client: PoolClient, tokenHash: string, userId: string) {
  const { rows: [result] } = await client.query<{ owners: string[]; deleted: boolean }>(`
    WITH covered AS MATERIALIZED (
      SELECT 1 FROM product_row_state s WHERE ${accountCoverage}
    ), candidate AS MATERIALIZED (
      SELECT id, user_id FROM auth_sessions WHERE token_hash=$2
        AND EXISTS (SELECT FROM covered) LIMIT 2
    ), removed AS (
      DELETE FROM auth_sessions s USING candidate t
      WHERE s.id=t.id AND s.user_id=t.user_id AND t.user_id=$3 AND s.token_hash=$2
        AND (SELECT count(*) FROM candidate)=1
      RETURNING 1
    )
    SELECT ARRAY(SELECT user_id FROM candidate) AS owners,
      EXISTS (SELECT FROM removed) AS deleted FROM covered`, [requiredMigrations, tokenHash, userId]);
  if (!result || result.owners.length > 1) return undefined;
  if (!result.owners.length) return false;
  if (result.owners[0] !== userId) return undefined;
  if (!result.deleted) throw new Error("Session ownership changed during revocation");
  return true;
}

/** Recheck the token after acquiring its owner's lock. Only a label change
 * needs the account and a decoded session. */
export async function changeSessionRow(tokenHash: string, update?: (rows: SessionRows) => ProductSession) {
  const userId = await readSessionOwner(tokenHash);
  if (userId === undefined) return undefined;
  if (userId === null) return false;
  return productRowTransaction("user", userId, async client => {
    if (!update) return deleteSessionRow(client, tokenHash, userId);
    const rows = await readSessionRows(tokenHash, { client });
    if (!rows) return undefined;
    const session = rows.sessions[0];
    if (!session) return false;
    if (session.userId !== userId) return undefined;
    const preserveRegion = needsLegacySessionRegion(session);
    const next = update(rows);
    // A real completion must hydrate an inherited region before changing
    // the labels used to match the historical session. A no-op need not.
    if (preserveRegion) return undefined;
    const changed = await client.query(`
      UPDATE auth_sessions SET browser_device = $2::jsonb
      WHERE id = $1 AND user_id = $3 AND token_hash = $4`,
      [session.id, next.browserDevice, userId, tokenHash]);
    if (changed.rowCount !== 1) throw new Error("Session changed during device completion");
    return true;
  });
}
