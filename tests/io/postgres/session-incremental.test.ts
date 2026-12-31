import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import type { Socket } from "node:net";
import test from "node:test";
import { Client } from "pg";
import { readPasswordAccount } from "@/repositories/passwordAccountRead";
import { readProfile, readUserDisplayNames } from "@/repositories/learnerReads";
import { editProductData, ensureProductData } from "@/repositories/productRepository";
import { getUserBySessionToken, getPortalSessionByToken } from "@/services/loginSessions";
import { ensureSchema, getPool, postgresSsl, query } from "@/services/persistence/db";
import { hashToken } from "@/services/productIdentity";

test("session lookup reads the current user and no unrelated history", async t => {
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const original = { ...process.env };
  const schema = "session_" + randomUUID().replaceAll("-", "");
  const admin = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await admin.connect();
  await admin.query("CREATE SCHEMA " + schema);
  const scoped = new URL(db);
  scoped.searchParams.set("options", "-c search_path=" + schema + " -c lock_timeout=1500");
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), DATA_S3_BUCKET: "unused-local", STORAGE_BACKEND: "postgres" });
  const sockets = new Set<Socket>();
  const connections = channel("net.client.socket");
  const track = (event: unknown) => sockets.add((event as { socket: Socket }).socket);
  const received = () => [...sockets].reduce((n, socket) => n + socket.bytesRead, 0);
  connections.subscribe(track);
  try {
    await ensureSchema();
    const createdAt = "2025-01-01T00:00:00.000Z", expiresAt = "2099-01-01T00:00:00.000Z";
    const unrelated = "x".repeat(256 * 1024);
    const token = randomUUID(), second = randomUUID(), unbound = randomUUID();
    const session = { id: "first", userId: "a", tokenHash: hashToken(token), createdAt, expiresAt };
    await editProductData(data => {
      for (const id of ["a", "b", "wechat"]) {
        data.users.push({ id, nickname: id, role: "student", status: "active", locale: "en-GB",
          email: id === "wechat" ? null : id + "@example.test", passwordHash: null,
          emailVerifiedAt: id === "wechat" ? null : createdAt, createdAt });
      }
      data.accounts.push({ id: "account", userId: "wechat", provider: "wechat", providerSubject: "wx", createdAt });
      data.sessions.push(session, { ...session, id: "second", userId: "b", tokenHash: hashToken(second) },
        { ...session, id: "binding", userId: "wechat", tokenHash: hashToken(unbound) });
      data.conversations.push({ id: "other", userId: "b", courseId: "course", lessonId: null, mode: "lecture",
        updatedAt: createdAt, messages: [{ role: "user", content: unrelated, createdAt }] });
    });
    const legacy = (value: string) => getUserBySessionToken(value, false, () => ensureProductData());

    await t.test("account lookup, profile and group names remain available while the snapshot is locked", async () => {
      await admin.query("BEGIN");
      try {
        await admin.query(`LOCK TABLE ${schema}.app_files IN ACCESS EXCLUSIVE MODE`);
        assert.equal((await readPasswordAccount("a@example.test"))?.id, "a");
        assert.equal(await readPasswordAccount("missing@example.test"), null);
        assert.equal((await readProfile("a"))?.nickname, "a");
        assert.equal(await readProfile("missing"), null);
        assert.deepEqual(await readUserDisplayNames(["a", "b", "a", "missing"]), new Map([["a", "a"], ["b", "b"]]));
      } finally {
        await admin.query("ROLLBACK");
      }
    });

    await t.test("a current session and a miss both transfer less than the unrelated conversation", async () => {
      const expected = await legacy(token);
      assert.equal(expected?.id, "a");
      const start = received();
      assert.deepEqual(await getUserBySessionToken(token), expected);
      assert.equal(await getUserBySessionToken("unknown"), null);
      const bytes = received() - start;
      t.diagnostic("PostgreSQL bytes for hit and miss " + bytes);
      assert.ok(bytes > 0 && bytes < unrelated.length, "authentication must not transfer all users' data");
    });

    await t.test("the page session includes the same device completion proof without loading unrelated data", async t => {
      const expected = await getPortalSessionByToken(token);
      assert.equal(expected?.user.id, "a");
      const start = received();
      assert.deepEqual(await getPortalSessionByToken(token), expected);
      assert.equal(await getPortalSessionByToken("unknown"), null);
      const bytes = received() - start;
      t.diagnostic("PostgreSQL bytes for page session hit and miss " + bytes);
      assert.ok(bytes > 0 && bytes < unrelated.length, "page authentication must stay scoped");
    });

    await t.test("current owner, expiry, status and verification apply to relational sessions", async () => {
      await query("UPDATE auth_sessions SET expires_at=$1 WHERE id='first'", [createdAt]);
      assert.equal(await getUserBySessionToken(token), null);
      await query("UPDATE auth_sessions SET expires_at=$1,user_id='b' WHERE id='first'", [expiresAt]);
      assert.equal((await getUserBySessionToken(token))?.id, "b");
      await query("UPDATE auth_sessions SET user_id='a' WHERE id='first'");
      await query("UPDATE auth_users SET status='disabled' WHERE id='a'");
      assert.equal(await getUserBySessionToken(token), null);
      await query("UPDATE auth_users SET status='active',email_verified_at=NULL WHERE id='a'");
      assert.equal(await getPortalSessionByToken(token), null);
      await query("UPDATE auth_users SET email_verified_at=$1 WHERE id='a'", [createdAt]);
      assert.equal((await getUserBySessionToken(token))?.id, "a");
      await query("SELECT auth_export_legacy()");
    });

    await t.test("expiry, changing owners and account restrictions apply after legacy cutback", async () => {
      const change = (table: string, id: string, patch: object) => query(
        "UPDATE orm_rows SET payload=payload || $3::jsonb WHERE table_name=$1 AND id=$2", [table, id, patch]);
      await change("sessions", "first", { expiresAt: createdAt });
      assert.equal(await getUserBySessionToken(token), null);
      assert.equal(await getPortalSessionByToken(token), null);
      await change("sessions", "first", { expiresAt, userId: "b" });
      assert.equal((await getUserBySessionToken(token))?.id, "b");
      assert.equal((await getPortalSessionByToken(token))?.user.id, "b");
      await change("sessions", "first", { userId: "a" });
      for (const patch of [{ status: "disabled" }, { status: "pending" },
        { status: "active", deactivatedAt: createdAt }, { deactivatedAt: null, emailVerifiedAt: null }]) {
        await change("users", "a", patch);
        assert.equal(await getUserBySessionToken(token), null);
      }
      await change("users", "a", { emailVerifiedAt: createdAt, nickname: "Updated" });
      assert.equal((await getUserBySessionToken(token))?.nickname, "Updated");
      const replacement = randomUUID();
      await change("sessions", "first", { tokenHash: hashToken(replacement) });
      assert.equal(await getUserBySessionToken(token), null);
      assert.equal((await getUserBySessionToken(replacement))?.id, "a");
      await change("sessions", "first", { tokenHash: session.tokenHash });
    });

    await t.test("binding-only permissions and caller-supplied data keep their own semantics", async () => {
      assert.equal(await getUserBySessionToken(unbound), null);
      assert.equal((await getUserBySessionToken(unbound, true))?.id, "wechat");
      const provided = await ensureProductData();
      provided.sessions = [];
      assert.equal(await getUserBySessionToken(token, false, async () => provided), null);
      assert.equal(await getUserBySessionToken(undefined, false, async () => assert.fail()), null);
    });

    await t.test("ambiguous token ownership follows the aggregate's original order", async () => {
      await query("UPDATE orm_rows SET payload=jsonb_set(payload,'{tokenHash}',to_jsonb($1::text)) WHERE table_name='sessions' AND id='second'", [session.tokenHash]);
      assert.equal((await getUserBySessionToken(token))?.id, "a");
      await query("UPDATE orm_rows SET payload=jsonb_set(payload,'{tokenHash}',to_jsonb($1::text)) WHERE table_name='sessions' AND id='second'", [hashToken(second)]);
    });

    await t.test("whole-document sessions and users cannot be ignored", async () => {
      const documentToken = randomUUID();
      const docSession = { ...session, id: "doc", tokenHash: hashToken(documentToken) };
      await query("INSERT INTO orm_rows(table_name,id,payload) VALUES ('doc:sessions','sessions',$1)", [JSON.stringify([docSession])]);
      assert.equal((await getUserBySessionToken(documentToken))?.id, "a");
      await query("DELETE FROM orm_rows WHERE table_name='doc:sessions'");
      const user = (await legacy(token))!;
      await query("INSERT INTO orm_rows(table_name,id,payload) VALUES ('doc:users','users',$1)", [JSON.stringify([{ ...user, id: "doc" }])]);
      await query("UPDATE orm_rows SET payload=payload || '{\"userId\":\"doc\"}' WHERE table_name='sessions' AND id='first'");
      assert.equal((await getUserBySessionToken(token))?.id, "doc");
      await query("DELETE FROM orm_rows WHERE table_name='doc:users'");
    });

    await t.test("a snapshot-only session is read through normal legacy hydration", async () => {
      await query("DELETE FROM orm_rows WHERE table_name='sessions' AND id='first'");
      assert.deepEqual(await getUserBySessionToken(token), await legacy(token));
      assert.equal((await getUserBySessionToken(token))?.id, "a");
    });
  } finally {
    connections.unsubscribe(track);
    await getPool().end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
    process.env = original;
  }
});
