import type { PoolClient } from "pg";
import type { EmailBindingResult } from "@/contracts/emailBinding";
import type { ProductData, ProductUser } from "@/contracts/product";
import { readAccountById } from "./accountRows";
import { saveUserRow } from "./profileRows";
import { providerIdentitiesForOwners, transferProviderIdentity } from "./socialIdentityRows";
import { retireMailboxProofRows } from "./mailboxProofRows";
import { productRowTransaction, exclusiveProductTransaction, validRowKey } from "./productRowTransaction";
import { pendingQuotes, quoteDeltaLab } from "./quoteDeltaRepository";
import { requiredMigrations, rowCoverage } from "./rowCoverage";
import { needsLegacySessionRegion, readSessionRows } from "./sessionRead";
import { appendSessionRow, revokeUserSessions } from "./sessionWrite";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { systemRoot } from "@/services/fileStore";
import { persistenceEnabled } from "@/services/persistence/config";
import { query } from "@/services/persistence/db";

const OWNER_KEYS = new Set(["userId", "user_id", "learnerId", "learner_id", "hostUserId", "host_user_id", "authorId", "author_id", "actorUserId"]);

function owns(value: unknown, userId: string): boolean {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(item => owns(item, userId));
  return Object.entries(value).some(([key, item]) => OWNER_KEYS.has(key) && item === userId || owns(item, userId));
}

async function readOptional(file: string): Promise<unknown> {
  try { return JSON.parse(await readFile(file, "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}

/** Unbound Sessions cannot create business data. Also reject historical anomalies. */
export async function hasIndependentEmailBindingHistory(userId: string, courseIds: string[], read: typeof query = query) {
  if (persistenceEnabled()) {
    const result = await read<{ found: boolean }>(`SELECT (
      EXISTS (SELECT 1 FROM lesson_assessments WHERE user_id=$1)
      OR EXISTS (SELECT 1 FROM study_groups WHERE host_user_id=$1)
      OR EXISTS (SELECT 1 FROM study_group_memberships WHERE user_id=$1)
      OR EXISTS (SELECT 1 FROM study_group_presences WHERE user_id=$1)
      OR EXISTS (SELECT 1 FROM study_group_attendance_intents WHERE user_id=$1)
      OR EXISTS (SELECT 1 FROM study_group_tutor_requests WHERE user_id=$1)
      OR EXISTS (SELECT 1 FROM contact_requests WHERE user_id=$1)
      OR EXISTS (SELECT 1 FROM helpdesk_tickets WHERE user_id=$1)
      OR EXISTS (SELECT 1 FROM helpdesk_assist_log WHERE learner_id=$1)
      OR EXISTS (SELECT 1 FROM helpdesk_chat_sessions WHERE learner_id=$1)
    ) AS found`, [userId]);
    return result.rows[0]?.found === true;
  }
  const root = systemRoot();
  for (const file of [path.join(root, "learning_guide", "study-group", "study-group.json"), path.join(root, "helpdesk", "store.json")]) {
    if (owns(await readOptional(file), userId)) return true;
  }
  for (const courseId of courseIds) {
    const key = createHash("sha256").update(JSON.stringify([userId, courseId])).digest("hex");
    const records = await readOptional(path.join(root, "lesson_assessments", `${key}.json`));
    if (Array.isArray(records) && records.length) return true;
  }
  return false;
}

type BindingRequestView = Pick<ProductData, "users" | "accounts" | "emailBindingTokens">;
export type BindingToken = ProductData["emailBindingTokens"][number];
export type BindingConfirmationView = Pick<ProductData, "users" | "accounts" | "sessions">;

const bindingCollections = ["accounts", "emailBindingTokens"];
const bindingCoverage = "auth_ready AND provider_identities_ready AND " + rowCoverage(bindingCollections);
const mergeCollections = ["quotes", "orders", "subscriptions", "entitlements", "studyRecords",
  "studyEvents", "conversations", "courses", "authoringActivities", "notifications"];
// These static names are the same ones used by the merge coverage check.
// Extract all protected fields once, then test historical rows by owner.
const historyFields = mergeCollections.map(name => `"${name}" json`).join(", ");
const historyValues = mergeCollections.map(name => `('${name}',snapshot."${name}")`).join(", ");

async function bindingState(client: PoolClient, merge = false) {
  const coverage = merge
    ? "auth_ready AND provider_identities_ready AND auth_reset_ready AND notice_rows AND " + rowCoverage([...bindingCollections, ...mergeCollections])
    : bindingCoverage;
  const { rows: [state] } = await client.query<{ mailbox_proofs_ready: boolean }>(
    "SELECT registration_rows AND reset_rows AND auth_reset_ready AS mailbox_proofs_ready FROM product_row_state WHERE " + coverage,
    [requiredMigrations],
  );
  return state;
}

export async function assertBindingDocuments(read?: typeof query, changedProofs: readonly string[] = []) {
  if (!read) return;
  const { rowCount } = await read("SELECT 1 FROM orm_rows WHERE table_name=ANY($1::text[]) LIMIT 1",
    [["doc:accounts", "doc:emailBindingTokens", "doc:users", ...changedProofs.map(name => "doc:" + name)]]);
  if (rowCount) throw new Error("account_unavailable");
}

// Match the original binding lookup exactly, but use the normalized unique
// index to find candidates. A legacy spelling with spaces is a conflict for
// the unique key even though it would not have been the intended merge target.
async function bindingTargets(client: PoolClient, userId: string, email: string) {
  const { rows } = await client.query<{ payload: ProductUser }>(`
    SELECT auth_user_value(u) AS payload FROM auth_users u
    WHERE nullif(btrim(email), '') IS NOT NULL AND lower(btrim(email))=$2 AND id<>$1`, [userId, email]);
  return rows.map(row => row.payload);
}

const userTokens = (key = "$1") => `SELECT id, payload FROM orm_rows
  WHERE table_name='emailBindingTokens' AND payload->>'userId'=${key} LIMIT 2`;

export async function bindingPending(userId: string) {
  if (!persistenceEnabled() || !validRowKey(userId)) return undefined;
  const { rows: [state] } = await query<{ tokens: { id: string; payload: BindingToken }[] }>(`
    SELECT ARRAY(SELECT json_build_object('id', id, 'payload', payload) FROM (${userTokens("$2")}) tokens) AS tokens
    FROM product_row_state WHERE ${bindingCoverage}`, [requiredMigrations, userId]);
  if (!state || state.tokens.length > 1) return undefined;
  const [token] = state.tokens;
  return token ? (token.id === token.payload.id ? token.payload : undefined) : null;
}

async function writeBinding(client: PoolClient, token: BindingToken, prior?: BindingToken) {
  const { rowCount } = prior
    ? await client.query(`UPDATE orm_rows SET payload=$3, updated_at=NOW()
        WHERE table_name='emailBindingTokens' AND id=$1 AND payload->>'tokenHash'=$2`, [prior.id, prior.tokenHash, token])
    : await client.query(`INSERT INTO orm_rows(table_name,id,payload) VALUES ('emailBindingTokens',$1,$2)`, [token.id, token]);
  if (rowCount !== 1) throw new Error("Binding request changed during transaction");
}

export function bindingRequest<T>(userId: string, email: string, apply: (view: BindingRequestView) => T) {
  if (!validRowKey(email)) return undefined;
  return productRowTransaction("user", userId, async client => {
    if (!await bindingState(client)) return undefined;
    const user = await readAccountById(userId, client);
    const accounts = await providerIdentitiesForOwners(client, [userId]);
    if (user === undefined) return undefined;
    const candidates = await bindingTargets(client, userId, email);
    const targets = candidates.filter(candidate => candidate.email?.toLowerCase() === email);
    const { rows } = await client.query<{ id: string; payload: BindingToken }>(userTokens(), [userId]);
    if (rows.length > 1 || rows.some(item => item.id !== item.payload.id)) return undefined;
    const previous = rows[0]?.payload;
    const view = { users: [...(user ? [user] : []), ...targets], accounts, emailBindingTokens: previous ? [previous] : [] };
    const result = apply(view);
    await writeBinding(client, view.emailBindingTokens[0], previous);
    return result;
  });
}

type Match = { id: string; payload: BindingToken };
const byDigest = (key = "$1") => `SELECT id, payload FROM orm_rows
  WHERE table_name='emailBindingTokens' AND payload->>'tokenHash'=${key} LIMIT 2`;

function matchToken(matches: Match[]) {
  if (matches.length > 1) return undefined;
  const [item] = matches;
  if (!item) return null;
  return item.id === item.payload.id && validRowKey(item.payload.userId) ? item.payload : undefined;
}

async function locateBinding(digest: string) {
  if (!persistenceEnabled()) return undefined;
  const { rows: [state] } = await query<{ tokens: Match[] }>(`
    SELECT ARRAY(SELECT json_build_object('id', id, 'payload', payload) FROM (${byDigest("$2")}) tokens) AS tokens
    FROM product_row_state WHERE ${bindingCoverage}`, [requiredMigrations, digest]);
  return state ? matchToken(state.tokens) : undefined;
}

async function currentBinding(client: PoolClient, digest: string) {
  const { rows } = await client.query<Match>(byDigest(), [digest]);
  return matchToken(rows);
}

export async function bindingDelivery(digest: string, acknowledge: (token: BindingToken | null) => void) {
  const first = await locateBinding(digest);
  if (first === undefined) return undefined;
  if (first === null) {
    acknowledge(null);
    return true;
  }
  return productRowTransaction("user", first.userId, async client => {
    if (!await bindingState(client)) return undefined;
    const token = await currentBinding(client, digest);
    if (token === undefined || (token && token.userId !== first.userId)) return undefined;
    const previous = token && { ...token };
    acknowledge(token);
    if (token && previous && previous.deliveryPending !== token.deliveryPending) await writeBinding(client, token, previous);
    return true;
  });
}

async function sourceHistory(client: PoolClient, userId: string) {
  if (quoteDeltaLab() && (await pendingQuotes((sql, args) => client.query(sql, args))).quotes.some(q => q.userId === userId)) return true;
  const { rows: [state] } = await client.query<{ found: boolean }>(
    `WITH snapshot AS MATERIALIZED (
      SELECT doc.* FROM app_files f
      CROSS JOIN LATERAL json_to_record(CASE WHEN f.storage='db' THEN f.content::json END)
        AS doc(${historyFields})
      WHERE f.path='learning_guide/product.json' AND f.storage='db'
    )
    SELECT EXISTS (
      SELECT FROM orm_rows WHERE table_name IN ('quotes','orders','subscriptions','entitlements','studyRecords','studyEvents','conversations')
        AND payload->>'userId'=$1
      UNION ALL SELECT FROM orm_rows WHERE table_name='courses' AND (payload->'authorIds') ? $1
      UNION ALL SELECT FROM orm_rows WHERE table_name='notifications' AND payload->>'userId'=$1
        AND payload->'noticePurged' IS DISTINCT FROM 'true'::jsonb
        AND payload->>'title' IS DISTINCT FROM 'Welcome to Learning Guide'
      UNION ALL
      SELECT FROM snapshot, LATERAL (VALUES
        ${historyValues}
      ) AS collection(name, items),
        LATERAL json_array_elements(CASE WHEN json_typeof(collection.items)='array'
          THEN collection.items ELSE '[]'::json END) AS record
      WHERE CASE collection.name
        WHEN 'authoringActivities' THEN record->>'actorId'=$1 OR record->>'targetUserId'=$1
        WHEN 'courses' THEN (record->'authorIds')::jsonb ? $1
        WHEN 'notifications' THEN record->>'userId'=$1 AND record->>'title' IS DISTINCT FROM 'Welcome to Learning Guide'
        ELSE record->>'userId'=$1
        END
        AND (collection.name='authoringActivities' OR NOT EXISTS (SELECT FROM orm_rows r
          WHERE r.table_name=collection.name AND r.id=record->>'id'))
    ) AS found`, [userId]);
  return state.found || await hasIndependentEmailBindingHistory(userId, [], (text, values) => client.query(text, values));
}

export async function bindingConfirmation<T extends EmailBindingResult>(
  digest: string, sessionDigest: string | undefined,
  apply: (data: BindingConfirmationView, token: BindingToken | null, hasHistory: (userId: string) => Promise<boolean>) => Promise<T>,
) {
  const initial = await locateBinding(digest);
  if (initial === undefined) return undefined;
  if (initial === null) throw new Error("invalid_link");
  const merge = Boolean(initial.targetUserId && !initial.usedAt);
  const operation = async (client: PoolClient) => {
    const state = await bindingState(client, merge);
    if (!state) return undefined;
    const token = await currentBinding(client, digest);
    if (token === null) throw new Error("invalid_link");
    if (!token || token.userId !== initial.userId || token.id !== initial.id || token.targetUserId !== initial.targetUserId) return undefined;
    const previous = { ...token };
    const session = sessionDigest ? await readSessionRows(sessionDigest, { client }) : { sessions: [] };
    if (!session) return undefined;
    const ownerId = token.usedAt && token.completedUserId ? token.completedUserId : token.userId;
    const user = await readAccountById(ownerId, client);
    if (user === undefined) return undefined;
    if (token.usedAt) return apply({ users: user ? [user] : [], accounts: [], sessions: session.sessions }, token, async () => false);
    if (!validRowKey(token.email)) return undefined;
    if (!merge) {
      // Serialize acquisition with the same email key used by password signup.
      await client.query("SELECT pg_advisory_xact_lock(719306, hashtext('registration:' || $1))", [token.email]);
    }
    const candidates = await bindingTargets(client, token.userId, token.email);
    const targets = candidates.filter(candidate => candidate.email?.toLowerCase() === token.email);
    if (!targets.length && candidates.length) throw new Error("email_in_use");
    const accounts = await providerIdentitiesForOwners(client, [token.userId, ...targets.map(target => target.id)]);
    const view = { users: [...(user ? [user] : []), ...targets], accounts, sessions: [...session.sessions] };
    const priorUser = user && { ...user };
    const outcome = await apply(view, token, userId => sourceHistory(client, userId));
    if (!priorUser || !user || !token.usedAt) throw new Error("invalid_link");
    if (outcome.merged) {
      // A legacy unbound account can carry mailbox proofs or several links.
      // The full checkpoint removes their base copies without resurrection.
      const { rows: [legacy] } = await client.query<{ found: boolean }>(`
        SELECT EXISTS(SELECT FROM auth_verification WHERE user_id=$1
          UNION ALL SELECT FROM auth_password_resets WHERE user_id=$1
          UNION ALL SELECT FROM (${userTokens()}) owned WHERE owned.id<>$2) AS found`,
      [user.id, token.id]);
      if (legacy.found || session.sessions.some(needsLegacySessionRegion)) return undefined;
      const account = accounts.find(item => item.id === token.accountId);
      if (!account) throw new Error("account_conflict");
      await transferProviderIdentity(client, account.id, user.id, account.userId);
      await revokeUserSessions(client, user.id);
      await client.query(`UPDATE orm_rows SET payload=jsonb_build_object('id',id,'noticePurged',true), updated_at=NOW()
        WHERE table_name='notifications' AND payload->>'userId'=$1
          AND payload->'noticePurged' IS DISTINCT FROM 'true'::jsonb`, [user.id]);
      const issued = view.sessions[session.sessions.length];
      if (issued && !await appendSessionRow(client, issued)) throw new Error("Merged session was not inserted");
    } else if (priorUser.email?.trim().toLowerCase() !== token.email) {
      // Proofs address the mailbox at issuance. A legacy proof source must
      // go through the fallback before the new address becomes authoritative.
      if (!state.mailbox_proofs_ready) return undefined;
      await retireMailboxProofRows(client, user.id, token.usedAt);
    }
    await saveUserRow(client, user, priorUser);
    await writeBinding(client, token, previous);
    return outcome;
  };
  // A merge also inspects legacy writers' study, order and notice history.
  // Keep the product barrier exclusive for that operation only.
  return merge ? exclusiveProductTransaction(operation) : productRowTransaction("user", initial.userId, operation);
}
