import type { PoolClient } from "pg";
import type { ProductData, ProductSession, ProductUser } from "@/contracts/product";
import { persistenceEnabled } from "@/services/persistence/config";
import { query } from "@/services/persistence/db";
import { accountCoverage } from "./accountRows";
import { requiredMigrations, rowCoverage } from "./rowCoverage";

// Keep the original order available for device settings when creation times tie.
const peers = `, ARRAY(
  SELECT json_build_array(CASE WHEN peer.study_position > 0 THEN peer.study_position::text END, auth_session_value(peer))
  FROM auth_sessions peer WHERE peer.user_id = u.id
  ORDER BY peer.study_position NULLS LAST
) AS devices`;
const lookup = (settings: boolean) => `
  SELECT m.value AS session,
    CASE WHEN u.id IS NOT NULL THEN auth_user_value(u) END AS account${settings ? peers : ""}
  FROM product_row_state s
  LEFT JOIN LATERAL (
    SELECT auth_session_value(candidate) AS value, candidate.user_id
    FROM auth_sessions candidate WHERE candidate.token_hash = $2
    LIMIT 2
  ) m ON true
  LEFT JOIN auth_users u ON u.id = m.user_id
  WHERE ${accountCoverage}`;

export type SessionRows = Pick<ProductData, "sessions" | "users">;
type Match = { session: ProductSession | null; account: ProductUser | null; devices?: [string | null, ProductSession][] };

// Historical sessions without a device region can inherit it from the file.
export function needsLegacySessionRegion(session: ProductSession) {
  return session.device && !Object.hasOwn(session.device, "countryCode");
}

/** Resolve the write-lock key without loading the session or its account. */
export async function readSessionOwner(tokenHash: string): Promise<string | null | undefined> {
  if (!persistenceEnabled()) return undefined;
  const { rows: [match] } = await query<{ owners: string[] }>(`
    SELECT ARRAY(SELECT user_id FROM auth_sessions WHERE token_hash=$2 LIMIT 2) AS owners
    FROM product_row_state s WHERE ${accountCoverage}`, [requiredMigrations, tokenHash]);
  if (!match || match.owners.length > 1) return undefined;
  return match.owners[0] ?? null;
}

/** Only a covered miss returns empty rows. Settings also needs historical device regions. */
export async function readSessionRows(tokenHash: string, options: { settings?: boolean; client?: PoolClient } = {}): Promise<SessionRows | undefined> {
  if (!persistenceEnabled()) return undefined;
  const sql = lookup(Boolean(options.settings)), args = [requiredMigrations, tokenHash];
  const { rows } = options.client
    ? await options.client.query<Match>(sql, args)
    : await query<Match>(sql, args, options.settings ? undefined : "lg_session_lookup_v1");
  if (rows.length !== 1) return undefined;
  const { session, account, devices } = rows[0];
  if (!session) return { sessions: [], users: [] };
  if (session.tokenHash !== tokenHash || typeof session.userId !== "string" ||
      (account && account.id !== session.userId)) return undefined;
  if (devices && account) {
    const at = Date.now();
    // An expired settings request has no visible session or region to recover.
    if (!(Date.parse(session.expiresAt) > at)) return { sessions: [], users: [] };
    // Only visible devices need historical regions and stable tie order.
    // Keep the product clock for non-ISO times already in stored sessions.
    const times = new Map<string, string | null>();
    const sessions: ProductSession[] = [];
    for (const [position, row] of devices) {
      if (row.userId !== account.id) return undefined;
      if (!(Date.parse(row.expiresAt) > at)) continue;
      if (typeof row.createdAt !== "string") return undefined;
      const prev = times.get(row.createdAt);
      if (prev !== undefined && (!prev || !position || prev === position)) return undefined;
      times.set(row.createdAt, position);
      sessions.push(row);
    }
    if (!sessions.some(row => row.id === session.id)) return undefined;
    return { sessions, users: [account] };
  }
  return { sessions: [session], users: account ? [account] : [] };
}


// An ordered checkpoint can still identify one session after losing auth
// certification. A changed key belongs to the relational source until the
// next checkpoint. A changed session with no live row is a revocation.
export async function readOrderedSessionRows(tokenHash: string, client?: PoolClient): Promise<SessionRows | undefined> {
  if (!persistenceEnabled()) return undefined;
  type OrderedMatch = Match & { session_id: string | null };
  const sql = `
    WITH ordered AS MATERIALIZED (
      SELECT 1 FROM product_row_state
      WHERE NOT auth_ready AND ${rowCoverage(["users", "sessions"])}
    ), candidates AS (
      SELECT r.id, r.payload FROM orm_rows r
      WHERE r.table_name='sessions' AND r.payload->>'tokenHash'=$2
        AND EXISTS (SELECT FROM ordered)
        AND NOT EXISTS (SELECT FROM auth_changes c WHERE c.table_name='sessions' AND c.id=r.id)
      UNION ALL
      SELECT s.id, auth_session_value(s) FROM auth_sessions s
      JOIN auth_changes c ON c.table_name='sessions' AND c.id=s.id
      WHERE s.token_hash=$2 AND EXISTS (SELECT FROM ordered)
      LIMIT 2
    )
    SELECT m.id AS session_id, m.payload AS session,
      CASE WHEN changed.id IS NOT NULL THEN auth_user_value(u) ELSE legacy.payload END AS account
    FROM ordered LEFT JOIN candidates m ON true
    LEFT JOIN auth_changes changed ON changed.table_name='users' AND changed.id=m.payload->>'userId'
    LEFT JOIN auth_users u ON u.id=changed.id
    LEFT JOIN orm_rows legacy ON changed.id IS NULL AND legacy.table_name='users'
      AND legacy.id=m.payload->>'userId'`;
  const args = [requiredMigrations, tokenHash];
  const { rows } = client ? await client.query<OrderedMatch>(sql, args) : await query<OrderedMatch>(sql, args);
  if (rows.length !== 1) return undefined;
  const { session_id, session, account } = rows[0];
  if (session_id === null) return { sessions: [], users: [] };
  if (session?.id !== session_id || session.tokenHash !== tokenHash || typeof session.userId !== "string" ||
      !account || account.id !== session.userId) return undefined;
  return { sessions: [session], users: [account] };
}
