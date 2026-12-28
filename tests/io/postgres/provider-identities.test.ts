import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { editProductData, readPersistedProductSnapshot } from "@/repositories/productRepository";
import { readProviderIdentities } from "@/repositories/socialIdentityRows";
import { confirmEmailBinding, getOrCreateSocialUser, issueEmailBinding, linkSocialProvider, socialProvidersForUser } from "@/services/productStore";
import { createSession, getUserBySessionToken } from "@/services/loginSessions";
import { ensureSchema, getPool, postgresSsl, query } from "@/services/persistence/db";

test("provider ownership is relational and survives legacy checkpoint and cutback", async t => {
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const environment = { ...process.env };
  const schema = "provider_" + randomUUID().replaceAll("-", "");
  const control = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await control.connect();
  await control.query("CREATE SCHEMA " + schema);
  const scoped = new URL(db);
  scoped.searchParams.set("options", "-c search_path=" + schema + " -c lock_timeout=1800");
  Object.assign(process.env, { STORAGE_BACKEND: "postgres", DATA_S3_BUCKET: "local-fixture", DATABASE_URL: scoped.toString() });
  const createdAt = new Date().toISOString();
  const user = (id: string, email: string | null) => ({ id, email, nickname: id, createdAt, emailVerifiedAt: email ? createdAt : null,
    passwordHash: null, role: "student" as const, status: "active" as const, locale: "en-GB" as const });
  const wechat = { provider: "wechat" as const, providerSubject: "app:open", email: null, locale: "en-GB" as const,
    wechat: { appId: "app", openId: "open", unionId: "union" } };
  const targetEmail = "learner@example.test";
  const peerEmail = "peer@example.test";
  const identity = async () => (await query(`
    SELECT id,user_id,provider_subject,wechat_app_id,legacy_dirty,xmin::text AS version
    FROM auth_provider_identities WHERE id='legacy-wechat'`)).rows[0];
  const coverage = async () => (await query(
    "SELECT auth_ready,provider_identities_ready FROM product_row_state WHERE singleton")).rows[0];
  try {
    await ensureSchema();
    await editProductData(data => {
      data.users.push(user("old", null), user("target", targetEmail), user("peer", peerEmail));
      data.accounts.push({ id: "legacy-wechat", userId: "old", provider: "wechat", providerSubject: "open", createdAt });
    });
    assert.deepEqual(await coverage(), { auth_ready: true, provider_identities_ready: true });

    await t.test("legacy subject is promoted and repeat callback uses the same owner without a checkpoint", async () => {
      await control.query(`CREATE FUNCTION ${schema}.reject_product_file() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'fixture rejected product snapshot'; END $$`);
      await control.query(`CREATE TRIGGER reject_snapshot BEFORE UPDATE ON ${schema}.app_files FOR EACH ROW
        WHEN (NEW.path='learning_guide/product.json') EXECUTE FUNCTION ${schema}.reject_product_file()`);
      const legacy = await identity();
      assert.equal(legacy.provider_subject, "open");
      assert.equal((await getOrCreateSocialUser(wechat)).id, "old");
      const promoted = await identity();
      assert.equal(promoted.provider_subject, "app:open");
      assert.equal(promoted.wechat_app_id, "app");
      assert.equal(promoted.user_id, "old");
      assert.equal(promoted.legacy_dirty, true);
      assert.equal((await getOrCreateSocialUser(wechat)).id, "old");
      assert.deepEqual(await identity(), promoted);
      assert.equal((await readPersistedProductSnapshot()).accounts.find(a => a.id === "legacy-wechat")?.providerSubject, "app:open");
      assert.equal((await query("SELECT payload->>'providerSubject' AS subject FROM orm_rows WHERE table_name='accounts' AND id='legacy-wechat'")).rows[0].subject, "open");
    });

    await t.test("matched email link, competing owner and binding confirmation use keyed rows", async () => {
      await linkSocialProvider({ userId: "target", email: targetEmail, provider: "google", providerSubject: "shared-google" });
      await Promise.all(Array.from({ length: 2 }, () =>
        linkSocialProvider({ userId: "target", email: targetEmail, provider: "google", providerSubject: "shared-google" })));
      await assert.rejects(linkSocialProvider({ userId: "peer", email: peerEmail, provider: "google", providerSubject: "shared-google" }), /already linked/);
      const source = await createSession("old"), peer = await createSession("peer");
      assert.equal((await getUserBySessionToken(source.token, true))?.id, "old");
      assert.equal(await getUserBySessionToken(source.token), null);
      const { token } = await issueEmailBinding("old", targetEmail);
      const merged = await confirmEmailBinding(token, { confirmed: true, sessionToken: source.token });
      assert.equal(merged.userId, "target");
      assert.equal(merged.merged, true);
      const after = await identity();
      assert.equal(after.user_id, "target");
      assert.equal((await getOrCreateSocialUser(wechat)).id, "target");
      assert.deepEqual(await identity(), after);
      assert.deepEqual(await socialProvidersForUser("peer"), []);
      assert.deepEqual(new Set(await socialProvidersForUser("target")), new Set(["google", "wechat"]));
      assert.equal(await getUserBySessionToken(source.token, true), null);
      assert.equal((await getUserBySessionToken(peer.token))?.id, "peer");
      assert.equal((await confirmEmailBinding(token, { confirmed: true })).alreadyBound, true);
    });

    await t.test("database rejects duplicate subjects, missing owners and legacy override with pending changes", async () => {
      await assert.rejects(query(`INSERT INTO auth_provider_identities(id,user_id,provider,provider_subject,created_at)
        VALUES ('duplicate','peer','wechat','app:open',$1)`, [createdAt]), { code: "23505" });
      await assert.rejects(query(`INSERT INTO auth_provider_identities(id,user_id,provider,provider_subject,created_at)
        VALUES ('missing','absent','google','other-google',$1)`, [createdAt]), { code: "23503" });
      await assert.rejects(query("INSERT INTO orm_rows(table_name,id,payload) VALUES ('doc:accounts','accounts','[]')"), { code: "23514" });
      assert.equal((await identity()).user_id, "target");
    });

    await t.test("explicit export checkpoints ownership and ambiguous legacy data leaves projection unavailable", async () => {
      await control.query(`DROP TRIGGER reject_snapshot ON ${schema}.app_files`);
      await query("SELECT auth_export_provider_identities()");
      assert.deepEqual(await coverage(), { auth_ready: true, provider_identities_ready: false });
      assert.equal((await query("SELECT payload->>'userId' AS owner FROM orm_rows WHERE table_name='accounts' AND id='legacy-wechat'")).rows[0].owner, "target");
      assert.equal((await readPersistedProductSnapshot()).accounts.find(a => a.id === "legacy-wechat")?.userId, "target");
      await editProductData(() => undefined);
      assert.deepEqual(await coverage(), { auth_ready: true, provider_identities_ready: true });
      assert.equal((await identity()).legacy_dirty, false);
      const accounts = (await readPersistedProductSnapshot()).accounts;
      await query("INSERT INTO orm_rows(table_name,id,payload) VALUES ('doc:accounts','accounts',$1::jsonb)", [JSON.stringify(accounts)]);
      assert.equal(await readProviderIdentities("target"), undefined);
      await assert.rejects(linkSocialProvider({ userId: "target", email: targetEmail, provider: "google", providerSubject: "blocked-link" }),
        /not available/);
      assert.equal((await getOrCreateSocialUser(wechat)).id, "target");
    });
  } finally {
    await getPool().end();
    await control.query("DROP SCHEMA " + schema + " CASCADE");
    await control.end();
    process.env = environment;
  }
});
