import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import type { ProductUser } from "@/contracts/product";
import { readAccountById } from "@/repositories/accountRows";
import { editProductData, readPersistedProductSnapshot, readProductAggregate } from "@/repositories/productRepository";
import { productRowTransaction } from "@/repositories/productRowTransaction";
import { saveUserRow, writeProfileRow } from "@/repositories/profileRows";
import { getUserBySessionToken } from "@/services/loginSessions";
import { ensureSchema, getPool, postgresSsl } from "@/services/persistence/db";
import { hashToken } from "@/services/productIdentity";
import { requireDatabaseUrl } from "./harness";

const createdAt = "2025-01-01T00:00:00.000Z";
const expiresAt = "2099-01-01T00:00:00.000Z";
const productPath = "learning_guide/product.json";

function account(id: string): ProductUser {
  return { id, email: `${id}@example.test`, passwordHash: null, nickname: `Original ${id}`,
    locale: "en-GB", role: "student", status: "active", emailVerifiedAt: createdAt, createdAt };
}

function verification(id: string, userId: string, tokenHash = hashToken(randomUUID())) {
  return { id, userId, tokenHash, createdAt, expiresAt, usedAt: null };
}

test("authentication cutover preserves committed writes and refuses an incomplete transition", async t => {
  const url = requireDatabaseUrl();
  const priorEnv = { ...process.env };
  const schema = "auth_cutover_" + randomUUID().replaceAll("-", "");
  const control = new Client({ connectionString: url, ssl: postgresSsl(url) });
  await control.connect();
  await control.query(`CREATE SCHEMA ${schema}; SET search_path TO ${schema}`);
  const scoped = new URL(url);
  scoped.searchParams.set("options", `-c search_path=${schema}`);
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), STORAGE_BACKEND: "postgres", DATA_S3_BUCKET: "unused-local" });
  t.after(async () => {
    try {
      await getPool().end();
    } finally {
      try {
        await control.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      } finally {
        await control.end();
        process.env = priorEnv;
      }
    }
  });
  await ensureSchema();
  const owner = account("cutover-owner"), other = account("cutover-peer");
  const ownerToken = randomUUID(), peerToken = randomUUID();
  const ownerSession = "cutover-owner-session", peerSession = "cutover-peer-session";
  const issued = verification("cutover-link", owner.id);
  await editProductData(data => {
    data.users = [owner, other];
    data.sessions = [
      { id: ownerSession, userId: owner.id, tokenHash: hashToken(ownerToken), createdAt, expiresAt },
      { id: peerSession, userId: other.id, tokenHash: hashToken(peerToken), createdAt, expiresAt },
    ];
    data.verificationTokens = [issued];
  });

  const ready = async () => (await control.query<{ auth_ready: boolean }>(`
    SELECT auth_ready FROM product_row_state WHERE singleton`)).rows[0]?.auth_ready;
  const relational = async () => (await control.query(`SELECT
    ARRAY(SELECT to_jsonb(u) FROM auth_users u ORDER BY id) AS users,
    ARRAY(SELECT to_jsonb(s) FROM auth_sessions s ORDER BY id) AS sessions,
    ARRAY(SELECT to_jsonb(v) FROM auth_verification v ORDER BY id) AS verification,
    ARRAY(SELECT to_jsonb(c) FROM auth_changes c ORDER BY table_name,id) AS changes`)).rows[0];
  const legacyAuthRows = async () => (await control.query(`SELECT table_name,id,payload,study_position
    FROM orm_rows WHERE table_name IN ('users','sessions','verificationTokens') ORDER BY table_name,id`)).rows;
  const readBase = async () => (await control.query<{ content: string }>("SELECT content FROM app_files WHERE path=$1", [productPath])).rows[0].content;
  const readSnapshot = () => readPersistedProductSnapshot({ databaseOnly: true });
  assert.equal(await ready(), true);

  await t.test("ambiguous digests, orphan references and lossy fields cannot partially certify an import", async () => {
    const before = await relational();
    const base = await readBase();
    const publish = () => control.query(`INSERT INTO product_row_state(singleton,ordered_rows,registration_rows,notice_rows)
      VALUES(true,true,true,true) ON CONFLICT(singleton) DO UPDATE
      SET ordered_rows=true,registration_rows=true,notice_rows=true`);
    const invalid = [
      verification("conflicting-attempt", owner.id, `pending:${issued.tokenHash}`),
      verification("missing-owner-attempt", "missing-owner"),
      { ...verification("lossy-used-at", owner.id), usedAt: false },
    ];
    const newOwner = account("staged-owner");
    for (const attempt of invalid) {
      // This valid new user is imported before session and verification checks.
      await control.query(`INSERT INTO orm_rows(table_name,id,payload,study_position) VALUES
        ('users',$1,$2,20),('verificationTokens',$3,$4,20)`, [newOwner.id, newOwner, attempt.id, attempt]);
      try {
        const legacy = await legacyAuthRows();
        await publish();
        assert.equal(await ready(), false, attempt.id);
        assert.deepEqual(await relational(), before, attempt.id);
        assert.deepEqual(await legacyAuthRows(), legacy, attempt.id);
        assert.equal(await readBase(), base);
      } finally {
        await control.query("DELETE FROM orm_rows WHERE id=ANY($1::text[])", [[newOwner.id, attempt.id]]);
      }
      await publish();
      assert.equal(await ready(), true);
      assert.deepEqual(await relational(), before);
    }
  });

  await t.test("committed profile and session revocation survive loss of coverage and a full save", async () => {
    assert.equal((await getUserBySessionToken(ownerToken))?.id, owner.id);
    assert.equal((await getUserBySessionToken(peerToken))?.id, other.id);
    const oldRows = await legacyAuthRows();
    const oldBase = await readBase();
    const nickname = "Committed after cutover";
    const updated = await writeProfileRow(owner.id, user => user && { ...user, nickname }, true);
    assert.equal(updated?.nickname, nickname);
    assert.deepEqual(await legacyAuthRows(), oldRows);
    assert.equal(await readBase(), oldBase);
    const active = await relational();
    assert.deepEqual(active.changes, [
      { table_name: "sessions", id: ownerSession },
      { table_name: "users", id: owner.id },
    ]);

    // Legacy documents cannot replace pending relational changes, including a
    // revocation represented only by the touched session key.
    await control.query("DELETE FROM product_row_state");
    assert.equal(await ready(), undefined);
    for (const table of ["users", "sessions", "verificationTokens"]) {
      await assert.rejects(control.query(`INSERT INTO orm_rows(table_name,id,payload)
        VALUES($1,$2,'[]')`, [`doc:${table}`, table]), { code: "23514" });
    }
    const fallback = await readSnapshot();
    assert.equal(fallback.users.find(user => user.id === owner.id)?.nickname, nickname);
    assert.equal(fallback.sessions.some(session => session.id === ownerSession), false);
    assert.equal(await getUserBySessionToken(ownerToken), null);
    assert.equal((await getUserBySessionToken(peerToken))?.id, other.id);
    assert.deepEqual(await relational(), active);

    await editProductData(data => {
      assert.equal(data.users.find(user => user.id === owner.id)?.nickname, nickname);
      assert.equal(data.sessions.some(session => session.id === ownerSession), false);
    });
    assert.equal(await ready(), true);
    assert.deepEqual((await relational()).changes, []);
    assert.equal(await getUserBySessionToken(ownerToken), null);
    assert.equal((await getUserBySessionToken(peerToken))?.id, other.id);
    assert.equal((await readSnapshot()).users.find(user => user.id === owner.id)?.nickname, nickname);
  });

  await t.test("a concurrent legacy document waits for the relational commit before deciding", async () => {
    const nickname = "Committed while legacy write waits";
    assert.equal(await ready(), true);
    assert.deepEqual((await relational()).changes, []);
    const base = await readBase();
    const { rows: [legacy] } = await control.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    const attempt: { settled: boolean; result?: Promise<{ written: boolean; code?: string }> } = { settled: false };
    await control.query("SET default_transaction_isolation='read committed'; SET lock_timeout='8s'; SET statement_timeout='10s'");
    try {
      const committed = await productRowTransaction("user", owner.id, async writer => {
        const current = await readAccountById(owner.id, writer);
        assert.ok(current);
        attempt.result = control.query(`INSERT INTO orm_rows(table_name,id,payload)
          VALUES('doc:users','users',$1::jsonb)`, [JSON.stringify([owner])]).then(
          () => ({ written: true }),
          (error: { code?: string }) => ({ written: false, code: error.code }),
        ).finally(() => { attempt.settled = true; });

        // Observe the actual dependency before making the first relational
        // change. A delay alone can't distinguish a queued statement from one
        // that already replaced the legacy document.
        const deadline = performance.now() + 3_000;
        let blocked = false;
        while (!attempt.settled && performance.now() < deadline) {
          const { rows: [wait] } = await writer.query<{ blocked: boolean }>(`
            SELECT pg_backend_pid()=ANY(pg_blocking_pids($1)) AS blocked`, [legacy.pid]);
          blocked = wait.blocked;
          if (blocked) break;
          await delay(20);
        }
        assert.equal(blocked, true, "PostgreSQL must show the legacy write blocked by the current writer");
        assert.equal(attempt.settled, false);
        await saveUserRow(writer, { ...current, nickname }, current);
        return true;
      });
      assert.equal(committed, true);
      assert.deepEqual(await attempt.result, { written: false, code: "23514" });
      assert.equal((await control.query("SELECT 1 FROM orm_rows WHERE table_name='doc:users' AND id='users'")).rowCount, 0);
      assert.equal(await ready(), true);
      assert.equal(await readBase(), base);
      assert.equal((await readSnapshot()).users.find(user => user.id === owner.id)?.nickname, nickname);
      assert.equal((await getUserBySessionToken(peerToken))?.id, other.id);
    } finally {
      const result = await attempt.result;
      if (result?.written) {
        await control.query("DELETE FROM orm_rows WHERE table_name='doc:users' AND id='users'");
      }
      await control.query("RESET statement_timeout; RESET lock_timeout; RESET default_transaction_isolation");
    }
  });

  await t.test("an unsuccessful legacy checkpoint or export leaves the current authority intact", async () => {
    const nickname = "Pending legacy export";
    const updated = await writeProfileRow(owner.id, user => user && { ...user, nickname });
    assert.equal(updated?.nickname, nickname);
    const before = await relational(), legacy = await legacyAuthRows(), base = await readBase();
    assert.equal(await ready(), true);
    assert.deepEqual(before.changes, [{ table_name: "users", id: owner.id }]);
    await control.query(`ALTER TABLE orm_rows ADD CONSTRAINT test_legacy_checkpoint_unavailable CHECK (
      table_name <> 'users' OR payload->>'nickname' IS DISTINCT FROM 'Pending legacy export') NOT VALID`);
    try {
      const rejected = { code: "23514", constraint: "test_legacy_checkpoint_unavailable" };
      await assert.rejects(editProductData(() => undefined), rejected);
      assert.equal(await ready(), true);
      assert.deepEqual(await relational(), before);
      assert.deepEqual(await legacyAuthRows(), legacy);
      assert.equal(await readBase(), base);
      await assert.rejects(control.query("SELECT auth_export_legacy()"), rejected);
      assert.equal(await ready(), true);
      assert.deepEqual(await relational(), before);
      assert.deepEqual(await legacyAuthRows(), legacy);
      assert.equal(await readBase(), base);
    } finally {
      await control.query("ALTER TABLE orm_rows DROP CONSTRAINT test_legacy_checkpoint_unavailable");
    }
    await control.query("SELECT auth_export_legacy()");
    assert.equal(await ready(), false);
    assert.deepEqual((await relational()).changes, []);
    const old = (await legacyAuthRows()).find(row => row.table_name === "users" && row.id === owner.id);
    assert.equal(old?.payload.nickname, nickname);
    assert.equal(await readBase(), base);
    assert.equal((await readSnapshot()).users.find(user => user.id === owner.id)?.nickname, nickname);
    assert.equal(await getUserBySessionToken(ownerToken), null);
    assert.equal((await getUserBySessionToken(peerToken))?.id, other.id);
  });

  await t.test("missing legacy state cannot turn a populated authentication store into a first boot", async () => {
    const before = await relational();
    assert.ok(before.users.length > 0);
    await control.query("TRUNCATE app_files, orm_rows");
    await assert.rejects(readProductAggregate(), /snapshot is missing/i);
    await assert.rejects(editProductData(() => assert.fail("must not initialize a new product")), /snapshot is missing/i);
    assert.deepEqual(await relational(), before);
    assert.equal((await control.query("SELECT 1 FROM app_files WHERE path=$1", [productPath])).rowCount, 0);
  });
});
