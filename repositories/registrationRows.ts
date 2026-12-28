import type { PoolClient } from "pg";
import { appendSessionRow } from "./sessionWrite";
import type { ProductData, ProductToken, ProductUser } from "@/contracts/product";
import { persistenceEnabled } from "@/services/persistence/config";
import { query } from "@/services/persistence/db";
import { accountCoverage, insertAccount, matchingEmailAccounts, readAccountByEmail, readAccountById } from "./accountRows";
import { prepend } from "./notificationRows";
import { saveUserRow } from "./profileRows";
import { productRowTransaction, validRowKey } from "./productRowTransaction";
import { requiredMigrations, rowCoverage } from "./rowCoverage";

export type VerificationView = Pick<ProductData, "users" | "verificationTokens" | "notifications">;
// All identity document overrides invalidate auth_ready when written.
// Only activation reads or writes a notification; preparation needs no ORM.
const coverage = `registration_rows AND ${accountCoverage}`;
const welcomeCoverage = `auth_ready AND registration_rows AND notice_rows AND ${rowCoverage(["notifications"])}`;

export type InitialAccess = {
  verification: ProductToken;
  welcome: ProductData["notifications"][number];
  session: ProductData["sessions"][number];
};

async function insertProof(client: PoolClient, token: ProductToken) {
  const { tokenHash, deliveryPending } = verificationDigest(token.tokenHash);
  const result = await client.query(`INSERT INTO auth_verification(
    id, user_id, token_hash, delivery_pending, created_at, expires_at, used_at, study_position)
    VALUES ($1,$2,$3,$4,$5,$6,$7,-nextval('registration_position'))`,
  [token.id, token.userId, tokenHash, deliveryPending, token.createdAt, token.expiresAt, token.usedAt]);
  if (result.rowCount !== 1) throw new Error("Verification token was not inserted");
}

// Only the transaction that actually created the new identity may grant access.
// There is no outbound delivery or password hashing inside this transaction.
export async function insertRegistration(user: ProductUser & { email: string }, initial?: InitialAccess) {
  if (!validRowKey(user.email) || !user.email.trim()) return undefined;
  return productRowTransaction("user", "registration:" + user.email, async client => {
    if (!await insertAccount(client, user)) {
      const found = await readAccountByEmail(user.email, client);
      return found ? { user: { ...found, email: user.email }, created: false } : undefined;
    }
    if (initial) {
      const { verification, welcome, session } = initial;
      if (verification.userId !== user.id || welcome.userId !== user.id || session.userId !== user.id ||
          !verification.usedAt || !user.emailVerifiedAt || user.status !== "active") throw new Error("Invalid initial access");
      await client.query("SELECT pg_advisory_xact_lock(719309, hashtext('scheduler'))");
      // Returning undefined rolls back the insert as well as any activation work.
      const ready = await client.query(`SELECT 1 FROM product_row_state s WHERE ${welcomeCoverage}`, [requiredMigrations]);
      if (!ready.rowCount) return undefined;
      await insertProof(client, verification);
      await prepend(client, "notifications", [welcome]);
      if (!await appendSessionRow(client, session)) throw new Error("First session was not inserted");
    }
    return { user, created: true };
  });
}

// A legacy document overrides the corresponding array on every read. A full
// save cannot replace those documents, so never acknowledge an invisible signup.
export async function checkRegistrationDocuments(read: typeof query, mode: "account" | "mail" | "immediate") {
  const keys = ["doc:users"];
  if (mode !== "account") keys.push("doc:verificationTokens");
  if (mode === "immediate") keys.push("doc:sessions", "doc:notifications");
  const result = await read("SELECT 1 FROM orm_rows WHERE table_name=ANY($1::text[]) LIMIT 1", [keys]);
  if (result.rowCount) throw new Error("Registration collections require migration");
}

type RegistrationState = {
  users: Pick<ProductUser, "id" | "email" | "status" | "emailVerifiedAt" | "deactivatedAt" | "mergedIntoUserId">[];
  verificationTokens: Pick<ProductToken, "userId" | "createdAt">[];
};

// A single statement gives the resend and email checks a coherent snapshot.
export async function registrationState(email: string) {
  if (!persistenceEnabled() || !validRowKey(email) || !email.trim()) return undefined;
  const { rows: [state] } = await query<RegistrationState>(`
    WITH owner AS (
      SELECT u.id, jsonb_build_object(
        'id', u.id, 'email', u.email, 'status', u.status, 'emailVerifiedAt', u.email_verified_at
      ) || jsonb_strip_nulls(jsonb_build_object(
        'deactivatedAt', u.extra->'deactivatedAt', 'mergedIntoUserId', u.extra->'mergedIntoUserId'
      )) AS payload
      ${matchingEmailAccounts}
    )
    SELECT ARRAY(SELECT payload FROM owner) AS users,
      ARRAY(SELECT jsonb_build_object('userId', owner.id, 'createdAt', latest.created_at)
        FROM owner CROSS JOIN LATERAL (
          SELECT v.created_at FROM auth_verification v
          WHERE v.user_id=owner.id ORDER BY v.study_position LIMIT 1
        ) latest) AS "verificationTokens"
    FROM product_row_state s WHERE ${coverage}`, [requiredMigrations, email]);
  return state && state.users.length <= 1 ? state : undefined;
}

// Locate the lock owner only. The application checks the hash, expiry and
// single-use flag again after acquiring the same lock as reserve and confirm.
export async function verificationOwner(hash: string) {
  if (!persistenceEnabled() || !validRowKey(hash)) return undefined;
  const { rows: [state] } = await query<{ owners: string[] }>(`
    SELECT ARRAY(SELECT user_id FROM auth_verification WHERE token_hash=$2 AND NOT delivery_pending LIMIT 2) AS owners
    FROM product_row_state s WHERE ${coverage}`, [requiredMigrations, hash]);
  const owners = state?.owners;
  if (!owners || owners.length > 1) return undefined;
  if (!owners.length) return null;
  return validRowKey(owners[0]) ? owners[0] : undefined;
}

const openAttempt = `v.user_id=$2 AND (v.used_at IS NULL OR v.used_at='')`;
// The service determines cooldown from list order and checks the exact window
// with Date. Include non-ISO historical attempts so PostgreSQL does not have to
// guess how to parse them. UNION includes an attempt only once in the quota.
const quotaAttempts = `
  UNION (SELECT id FROM auth_verification WHERE user_id=$2 ORDER BY study_position LIMIT 1)
  UNION SELECT id FROM auth_verification WHERE user_id=$2 AND created_at >= $3::text
  UNION SELECT id FROM auth_verification WHERE user_id=$2
    AND COALESCE(created_at,'') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$'`;

// The product service still represents a reserved link with a prefixed digest.
// Persistence keeps the digest stable and records delivery state separately.
function verificationDigest(productHash: string) {
  const prefix = "pending:";
  const deliveryPending = productHash.startsWith(prefix);
  return { tokenHash: deliveryPending ? productHash.slice(prefix.length) : productHash, deliveryPending };
}

// Reserve needs the quota window and the newest attempt for cooldown. All
// three operations need open links. Only activation can issue a welcome.
export type VerificationRead = { attemptsSince?: string; welcomeTitle?: string };
export function changeVerification<T>(userId: string, read: VerificationRead, apply: (view: VerificationView) => T) {
  const { attemptsSince, welcomeTitle } = read;
  const activate = welcomeTitle !== undefined;
  const reserve = attemptsSince !== undefined;
  const values = [requiredMigrations, userId];
  if (reserve) {
    // JavaScript normalizes dates shaped like ISO timestamps such as Feb 31
    // or 24:00. Allow 31 - 28 days of date carry plus one day for midnight.
    // The service applies the exact quota window after obtaining the lock.
    const candidateStart = new Date(Date.parse(attemptsSince) - 4 * 86_400_000).toISOString();
    values.push(candidateStart);
  }
  if (activate) values.push(welcomeTitle);
  return productRowTransaction("user", userId, async client => {
    // Activation locks the user row before the scheduler. The next statement
    // must see any welcome committed while the scheduler lock was pending.
    const locked = activate ? await readAccountById(userId, client) : undefined;
    if (activate) {
      if (!locked) return undefined;
      // Share the scheduler's short critical section for welcome deduplication
      // and position allocation. No mail or password work runs under this lock.
      await client.query("SELECT pg_advisory_xact_lock(719309, hashtext('scheduler'))");
    }
    const proofRows = reserve
      ? `FROM (SELECT v.id FROM auth_verification v WHERE ${openAttempt}${quotaAttempts}) attempts
         JOIN auth_verification v USING (id)`
      : `FROM auth_verification v WHERE ${openAttempt}`;
    type State = Omit<VerificationView, "users"> & { owner?: ProductUser | null };
    const { rows: [view] } = await client.query<State>(`
      SELECT ${activate ? "" : "(SELECT auth_user_value(u) FROM auth_users u WHERE u.id=$2 FOR UPDATE) AS owner,"}
        ARRAY(SELECT auth_verification_value(v) ${proofRows} ORDER BY v.study_position) AS "verificationTokens",
        ${activate ? `ARRAY(SELECT payload FROM orm_rows WHERE table_name='notifications'
          AND payload->>'userId'=$2 AND payload->>'title' COLLATE "C"=$${values.length}
          AND payload->'noticePurged' IS DISTINCT FROM 'true'::jsonb LIMIT 1)` : "'{}'::jsonb[]"} AS notifications
      FROM product_row_state s WHERE ${activate ? welcomeCoverage : coverage}`, values);
    const account = locked ?? view?.owner;
    if (!view || !account || account.id !== userId || view.verificationTokens.some(item => item.userId !== userId)) return undefined;
    const old = new Map(view.verificationTokens.map(({ id, tokenHash, usedAt }) => [id, { tokenHash, usedAt }]));
    const count = view.notifications.length;
    const beforeActivation = activate ? { ...account } : undefined;
    const value = apply({ users: [account], verificationTokens: view.verificationTokens, notifications: view.notifications });
    const changes: (Pick<ProductToken, "id" | "usedAt"> & { deliveryPending: boolean })[] = [];
    for (const token of view.verificationTokens) {
      const previous = old.get(token.id);
      if (token.userId !== userId) throw new Error("Verification owner mismatch");
      if (previous) {
        const { tokenHash, deliveryPending } = verificationDigest(token.tokenHash);
        const prior = verificationDigest(previous.tokenHash);
        if (prior.tokenHash !== tokenHash) throw new Error("Verification digest changed");
        if (previous.usedAt !== token.usedAt || prior.deliveryPending !== deliveryPending) {
          changes.push({ id: token.id, usedAt: token.usedAt, deliveryPending });
        }
      } else {
        await insertProof(client, token);
      }
    }
    if (changes.length) {
      const result = await client.query(`UPDATE auth_verification AS target
        SET used_at=change->>'usedAt', delivery_pending=(change->>'deliveryPending')::boolean
        FROM unnest($2::jsonb[]) AS batch(change)
        WHERE target.id=change->>'id' AND target.user_id=$1`, [userId, changes]);
      if (result.rowCount !== changes.length) throw new Error("Verification token changed");
    }
    if (beforeActivation) {
      await saveUserRow(client, account, beforeActivation);
      await prepend(client, "notifications", view.notifications.slice(0, view.notifications.length - count));
    }
    return { value };
  });
}
