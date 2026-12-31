import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { ensureSchema, getPool, postgresSsl } from "@/services/persistence/db";
import { SESSION_COOKIE, clearCookies, installNextHeadersMock, jsonRequest, setCookie } from "../harness";

test("ordered legacy identity reads preserve committed session changes without loading the product", async t => {
  const url = process.env.DATABASE_URL;
  assert.ok(url);
  const original = { ...process.env };
  const schema = "auth_boundary_" + randomUUID().replaceAll("-", "");
  const control = new Client({ connectionString: url, ssl: postgresSsl(url) });
  await control.connect();
  await control.query("CREATE SCHEMA " + schema);
  await control.query("SET search_path=" + schema);
  const scoped = new URL(url);
  scoped.searchParams.set("options", `-c search_path=${schema} -c lock_timeout=750ms`);
  Object.assign(process.env, { APP_ENV: "DEV", DATABASE_URL: scoped.toString(),
    STORAGE_BACKEND: "postgres", DATA_S3_BUCKET: "unused-local" });
  installNextHeadersMock();
  clearCookies();

  try {
    const { editProductData, readPersistedProductSnapshot } = await import("@/repositories/productRepository");
    const { getPersistedSessionUser, createSession, deleteSession } = await import("@/services/loginSessions");
    const { updateUserProfile } = await import("@/services/productStore");
    const { GET: me } = await import("@/app/api/auth/me/route");
    const { POST: logout } = await import("@/app/api/auth/logout/route");

    const createdAt = "2025-01-01T00:00:00.000Z";
    await ensureSchema();
    await editProductData(data => {
      for (const id of ["owner", "peer"]) {
        data.users.push({ id, email: id + "@example.test", nickname: id, locale: "en-GB",
          status: "active", role: "student", passwordHash: null, emailVerifiedAt: createdAt, createdAt });
      }
    });
    const revoked = await createSession("owner");
    const retained = await createSession("peer");
    await editProductData(() => undefined);
    const recent = await createSession("owner");
    await deleteSession(revoked.token);
    await updateUserProfile({ userId: "owner", nickname: "Latest committed" });

    // A committed legacy row edit invalidates identity certification without
    // removing the verified baseline order. Pending typed changes still exist.
    await control.query("UPDATE orm_rows SET payload=jsonb_set(payload,'{nickname}',to_jsonb($1::text)) " +
      "WHERE table_name='users' AND id='peer'", ["Peer legacy edit"]);
    const coverage = () => control.query("SELECT ordered_rows, auth_ready FROM product_row_state").then(r => r.rows[0]);
    assert.deepEqual(await coverage(), { ordered_rows: true, auth_ready: false });
    const readRows = async () => {
      const { rows } = await control.query(`
        SELECT 'user' AS kind,id,auth_user_value(u) AS payload,xmin::text AS version FROM auth_users u
        UNION ALL SELECT 'session',id,auth_session_value(s),xmin::text FROM auth_sessions s
        UNION ALL SELECT 'legacy:' || table_name,id,payload,xmin::text
          FROM orm_rows WHERE table_name IN ('users','sessions')
        UNION ALL SELECT 'pending:' || table_name,id,NULL::jsonb,xmin::text FROM auth_changes
        ORDER BY 1,2`);
      return rows;
    };
    async function cookieUser(token: string) {
      clearCookies();
      setCookie(SESSION_COOKIE, token);
      const response = await me();
      assert.equal(response.status, 200);
      const { user } = await response.json();
      return user ? { id: user.id, nickname: user.nickname } : null;
    }

    const before = await readRows();
    assert.ok(before.some(row => row.kind === "pending:sessions"));
    await control.query("BEGIN");
    try {
      await control.query("LOCK TABLE app_files IN ACCESS EXCLUSIVE MODE");
      await t.test("both real read surfaces see newer typed and retained legacy identities", async () => {
        assert.deepEqual(await cookieUser(recent.token), { id: "owner", nickname: "Latest committed" });
        assert.deepEqual(await cookieUser(retained.token), { id: "peer", nickname: "Peer legacy edit" });
        assert.equal(await cookieUser(revoked.token), null);
        assert.equal((await getPersistedSessionUser(recent.token))?.nickname, "Latest committed");
        assert.equal((await getPersistedSessionUser(retained.token))?.nickname, "Peer legacy edit");
        assert.equal(await getPersistedSessionUser(revoked.token), null);
      });
      await t.test("retrying logout for a known revoked token leaves the checkpoint and unrelated rows alone", async () => {
        clearCookies();
        setCookie(SESSION_COOKIE, revoked.token);
        const response = await logout(jsonRequest("POST", "http://localhost:3000/api/auth/logout"));
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("cache-control"), "private, no-store");
      });
    } finally {
      await control.query("ROLLBACK");
    }
    assert.deepEqual(await readRows(), before);
    assert.deepEqual(await coverage(), { ordered_rows: true, auth_ready: false });

    await t.test("a live logout still commits using the current authority and keeps the peer", async () => {
      clearCookies();
      setCookie(SESSION_COOKIE, recent.token);
      assert.equal((await logout(jsonRequest("POST", "http://localhost:3000/api/auth/logout"))).status, 200);
      assert.equal(await cookieUser(recent.token), null);
      assert.equal(await cookieUser(revoked.token), null);
      assert.deepEqual(await cookieUser(retained.token), { id: "peer", nickname: "Peer legacy edit" });
      const { rows } = await control.query("SELECT user_id FROM auth_sessions ORDER BY user_id");
      assert.deepEqual(rows, [{ user_id: "peer" }]);
    });

    await t.test("an explicit historical user document still owns the compatibility read", async () => {
      const snapshot = await readPersistedProductSnapshot({ databaseOnly: true });
      const users = snapshot.users.map(user => user.id === "peer" ? { ...user, nickname: "Document peer" } : user);
      await control.query("SELECT auth_export_legacy()");
      await control.query("INSERT INTO orm_rows(table_name,id,payload) VALUES('doc:users','users',$1::jsonb)",
        [JSON.stringify(users)]);
      assert.deepEqual(await cookieUser(retained.token), { id: "peer", nickname: "Document peer" });
      assert.equal((await getPersistedSessionUser(retained.token))?.nickname, "Document peer");
      assert.equal(await cookieUser(revoked.token), null);
    });
  } finally {
    clearCookies();
    await getPool().end();
    await control.end();
    process.env = original;
  }
});
