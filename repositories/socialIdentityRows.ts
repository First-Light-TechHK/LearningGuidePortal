import type { PoolClient } from "pg";
import type { ProductAccount, ProductData, ProductSession, ProductUser } from "@/contracts/product";
import type { SocialUserInput } from "@/contracts/wechat";
import { persistenceEnabled } from "@/services/persistence/config";
import { query } from "@/services/persistence/db";
import { readAccountById } from "./accountRows";
import { retireMailboxProofRows } from "./mailboxProofRows";
import { saveUserRow } from "./profileRows";
import { prepend } from "./notificationRows";
import { revokeUserSessions } from "./sessionWrite";
import { exclusiveProductTransaction, productRowTransaction, validRowKey } from "./productRowTransaction";
import { requiredMigrations, rowCoverage } from "./rowCoverage";

export type SocialIdentityView = Pick<ProductData, "accounts" | "users" | "sessions" | "verificationTokens" | "passwordResetTokens" | "notifications">;
type Identity = { id: string; payload: ProductAccount };

export const socialCoverage = (param = "$1") =>
  "auth_ready AND provider_identities_ready AND " + rowCoverage(["accounts"], param);
const matches = `SELECT id,auth_provider_value(a) AS payload FROM auth_provider_identities a
  WHERE provider=$1 AND (provider_subject=$2 OR
    (provider_subject=ANY($3::text[]) AND nullif(wechat_app_id,'') IS NULL)) LIMIT 2`;

export async function providerIdentitiesForOwners(client: PoolClient, owners: string[]) {
  const { rows } = await client.query<{ payload: ProductAccount }>(`SELECT auth_provider_value(a) AS payload
    FROM auth_provider_identities a WHERE user_id=ANY($1::text[]) ORDER BY created_at,id`, [owners]);
  return rows.map(row => row.payload);
}

export async function readProviderIdentities(userId: string) {
  if (!persistenceEnabled() || !validRowKey(userId)) return undefined;
  const { rows: [result] } = await query<{ accounts: ProductAccount[] }>(`
    SELECT to_json(ARRAY(SELECT auth_provider_value(a) FROM auth_provider_identities a
      WHERE user_id=$2 ORDER BY created_at,id)) AS accounts
    FROM product_row_state WHERE ${socialCoverage()}`, [requiredMigrations,userId]);
  return result?.accounts;
}

export async function readEmailBindingSession(tokenHash: string) {
  if (!persistenceEnabled()) return undefined;
  type Match = { session: ProductSession | null; user: ProductUser | null; accounts: ProductAccount[] };
  const { rows } = await query<Match>(`
    SELECT auth_session_value(s) AS session, auth_user_value(u) AS "user",
      to_json(ARRAY(SELECT auth_provider_value(a) FROM auth_provider_identities a
        WHERE a.user_id=u.id AND a.provider='wechat' LIMIT 1)) AS accounts
    FROM product_row_state
    LEFT JOIN auth_sessions s ON s.token_hash=$2
    LEFT JOIN auth_users u ON u.id=s.user_id
    WHERE ${socialCoverage()}`, [requiredMigrations,tokenHash]);
  const [match] = rows;
  if (!match || rows.length !== 1) return undefined;
  return { sessions: match.session ? [match.session] : [], users: match.user ? [match.user] : [], accounts: match.accounts };
}

async function insertProviderIdentity(client: PoolClient, account: ProductAccount) {
  await client.query(`INSERT INTO auth_provider_identities
    SELECT a.id,a.user_id,a.provider,a.provider_subject,a.created_at,a.wechat_app_id,a.wechat_open_id,a.wechat_union_id,a.extra,true
    FROM auth_provider_record($1) a`, [account]);
}

export async function transferProviderIdentity(client: PoolClient, id: string, owner: string, target: string) {
  const saved = await client.query(`UPDATE auth_provider_identities SET user_id=$3,legacy_dirty=true
    WHERE id=$1 AND user_id=$2 AND provider='wechat'`, [id, owner, target]);
  if (saved.rowCount !== 1) throw new Error("Provider association changed during binding");
}

export function linkProviderIdentity(userId: string, provider: ProductAccount["provider"], subject: string,
  apply: (data: Pick<ProductData,"users" | "accounts">) => ProductUser) {
  if (!validRowKey(subject)) return undefined;
  // Serialize first attachment with existing first-claim and binding writers.
  return exclusiveProductTransaction(async client => {
    const { rowCount } = await client.query("SELECT 1 FROM product_row_state WHERE " + socialCoverage(), [requiredMigrations]);
    if (!rowCount) return undefined;
    const user = await readAccountById(userId, client);
    if (user === undefined) return undefined;
    const { rows } = await client.query<Identity>(matches,[provider,subject,[]]);
    const accounts = rows.map(row => row.payload);
    const previous = accounts.length;
    const linked = apply({ users: user ? [user] : [], accounts });
    if (!previous) await insertProviderIdentity(client,accounts[0]);
    return linked;
  });
}

function uniqueIdentity(rows: Identity[]) {
  const [account] = rows;
  return rows.length === 1 && account.id === account.payload.id && validRowKey(account.payload.userId)
    ? account.payload : undefined;
}

async function linkState(client: PoolClient, userId: string, email: string | null) {
  const user = await readAccountById(userId, client);
  if (user === undefined || !email || user?.email === email || user?.emailChange) return user === undefined ? undefined : { user };
  await client.query("SELECT pg_advisory_xact_lock(719306, hashtext('registration:' || $1))", [email]);
  const { rows: [state] } = await client.query<{ owner: ProductUser | null; auth_reset_ready: boolean }>(`
    SELECT auth_reset_ready, (SELECT auth_user_value(u) FROM auth_users u
      WHERE nullif(btrim(u.email),'') IS NOT NULL AND lower(btrim(u.email))=$1 AND u.id<>$2) AS owner
    FROM product_row_state WHERE auth_ready`, [email, userId]);
  if (!state || !state.auth_reset_ready || (state.owner && state.owner.email !== email)) return undefined;
  return { user, emailOwner: state.owner };
}

/** Established provider callbacks use the current account row. First-time
 * claims and historical/ambiguous provider records keep the aggregate path. */
export async function establishedSocialIdentity(
  input: SocialUserInput, email: string | null,
  apply: (data: SocialIdentityView) => ProductUser,
) {
  if (!persistenceEnabled() || !validRowKey(input.providerSubject) || (email !== null && !validRowKey(email))) return undefined;
  const wechat = input.provider === "wechat" ? input.wechat : undefined;
  const aliases = [wechat?.openId, wechat?.unionId].filter((alias): alias is string => typeof alias === "string" && validRowKey(alias));
  const params = [input.provider, input.providerSubject, aliases];
  const { rows: [view] } = await query<{ accounts: Identity[] }>(`
    SELECT ARRAY(SELECT json_build_object('id',id,'payload',payload) FROM (${matches}) identity) AS accounts
    FROM product_row_state WHERE ${socialCoverage("$4")}`, [...params, requiredMigrations]);
  const before = view && uniqueIdentity(view.accounts);
  if (!before) return undefined;
  return productRowTransaction("user", before.userId, async client => {
    const covered = await client.query("SELECT 1 FROM product_row_state WHERE " + socialCoverage(), [requiredMigrations]);
    if (!covered.rowCount) return undefined;
    const { rows } = await client.query<Identity>(matches, params);
    const current = uniqueIdentity(rows);
    if (!current || current.id !== before.id || current.userId !== before.userId) return undefined;
    const state = await linkState(client, current.userId, email);
    if (!state) return undefined;
    const accounts = [{ ...current }];
    const users = [state.user, state.emailOwner].filter((item): item is ProductUser => Boolean(item)).map(item => ({ ...item }));
    const user = apply({ accounts, users, sessions: [], verificationTokens: [], passwordResetTokens: [], notifications: [] });
    if (!state.user || user.id !== current.userId) throw new Error("Provider account changed during callback");
    const account = accounts[0];
    if (account.providerSubject !== current.providerSubject || account.wechatAppId !== current.wechatAppId ||
        account.wechatOpenId !== current.wechatOpenId || account.wechatUnionId !== current.wechatUnionId) {
      const saved = await client.query(`UPDATE auth_provider_identities SET provider_subject=$3, wechat_app_id=$4,
        wechat_open_id=$5, wechat_union_id=$6, legacy_dirty=true WHERE id=$1 AND user_id=$2`,
        [current.id, current.userId, account.providerSubject, account.wechatAppId, account.wechatOpenId, account.wechatUnionId]);
      if (saved.rowCount !== 1) throw new Error("Provider association changed during callback");
    }
    if (email && user.email === email && state.user.email !== email) {
      // Preserve earlier issuance, expiry and cooldown records.
      await retireMailboxProofRows(client, user.id, new Date().toISOString());
    }
    await saveUserRow(client, user, state.user);
    return user;
  });
}

// First claims and active mailbox attachment update the relation and its
// provider key together. The exclusive barrier covers a new identity and
// notification, and arbitrates against legacy writers until they cut over.
export async function claimSocialIdentity(
  input: SocialUserInput, email: string | null,
  apply: (data: SocialIdentityView) => ProductUser,
) {
  if (!validRowKey(input.providerSubject) || (email !== null && !validRowKey(email))) return undefined;
  const wechat = input.provider === "wechat" ? input.wechat : undefined;
  const aliases = [wechat?.openId, wechat?.unionId].filter((alias): alias is string => typeof alias === "string" && validRowKey(alias));
  return exclusiveProductTransaction(async client => {
    const { rows: [state] } = await client.query<{ auth_reset_ready: boolean }>(`
      SELECT auth_reset_ready FROM product_row_state
      WHERE provider_identities_ready AND auth_ready AND notice_rows AND ${rowCoverage(["accounts", "notifications"])}`, [requiredMigrations]);
    if (!state) return undefined;
    const { rows: identities } = await client.query<Identity>(matches, [input.provider, input.providerSubject, aliases]);
    if (identities.length) return { kind: "established" as const };
    const { rows: [candidate] } = email
      ? await client.query<{ owner: ProductUser }>(`SELECT auth_user_value(u) AS owner FROM auth_users u
        WHERE nullif(btrim(email),'') IS NOT NULL AND lower(btrim(email))=$1`, [email])
      : { rows: [] };
    const existing = candidate?.owner;
    if (existing && existing.email !== email) return undefined;
    const activate = existing?.status === "pending" && !existing.emailVerifiedAt;
    if (activate) {
      if (!state.auth_reset_ready) return undefined;
      const { rows: [proofs] } = await client.query<{ found: boolean }>(`
        SELECT EXISTS (SELECT FROM auth_verification WHERE user_id=$1
          UNION ALL SELECT FROM auth_password_resets WHERE user_id=$1) AS found`, [existing.id]);
      // Removing an older proof also has to remove its historical base copy.
      // That exceptional activation still uses a full checkpoint.
      if (proofs.found) return undefined;
    }
    const data: SocialIdentityView = { accounts: [], users: existing ? [{ ...existing }] : [],
      sessions: [], verificationTokens: [], passwordResetTokens: [], notifications: [] };
    const user = apply(data);
    if (existing) {
      await saveUserRow(client, user, existing);
      if (activate) await revokeUserSessions(client, existing.id);
    } else {
      const inserted = await client.query(`
        INSERT INTO auth_users SELECT a.* FROM auth_user_record($1, nextval('registration_position')) a`, [user]);
      if (inserted.rowCount !== 1) throw new Error("Provider account was not inserted");
    }
    const [account] = data.accounts;
    if (!account || account.userId !== user.id) throw new Error("Provider association was not prepared");
    await insertProviderIdentity(client, account);
    await prepend(client, "notifications", data.notifications);
    return { kind: "claimed" as const, user };
  });
}
