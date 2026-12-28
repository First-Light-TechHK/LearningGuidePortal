import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { Client } from "pg";
import type { ProductToken, ProductUser } from "@/contracts/product";
import { editProductData } from "@/repositories/productRepository";
import { exportProductSnapshot } from "@/repositories/productSnapshotBackup";
import { ensureSchema, getPool, postgresSsl, schemaIsCurrent } from "@/services/persistence/db";
import { hashToken } from "@/services/productIdentity";

const migrations = new URL("../../../db/migrations/", import.meta.url);
const at = "2025-02-03T00:00:00.000Z";
const expiry = "2099-01-01T00:00:00.000Z";

function migration(number: string) {
  const file = readdirSync(migrations).find(name => name.startsWith(number + "_"));
  assert.ok(file);
  return readFileSync(new URL(file, migrations), "utf8");
}

function account(id: string): ProductUser {
  return {
    id, email: id + "@example.test", nickname: id, emailVerifiedAt: at, createdAt: at, passwordHash: null,
    locale: "en-GB", role: "student", status: "active",
  };
}

function attempt(id: string, userId: string): ProductToken {
  return { id, userId, tokenHash: hashToken(randomUUID()), createdAt: at, expiresAt: expiry, usedAt: null };
}

async function verifyLegacyCutover(db: Client, owner: ProductUser, peer: ProductUser, proofs: ProductToken[]) {
  for (const number of ["010", "028", "034", "036", "038", "039"]) await db.query(migration(number));
  for (const user of [owner, peer]) {
    await db.query("INSERT INTO orm_rows(table_name,id,payload) VALUES ('users',$1,$2)", [user.id, user]);
  }
  for (const proof of proofs) {
    await db.query("INSERT INTO orm_rows(table_name,id,payload,study_position) VALUES ('verificationTokens',$1,$2,1)",
      [proof.id, proof]);
  }
  await db.query(`INSERT INTO product_row_state(singleton,ordered_rows,registration_rows,reset_rows)
    VALUES(true,true,true,true)`);
  const legacy = async () => (await db.query(`
    SELECT id,payload,study_position,xmin::text FROM orm_rows ORDER BY table_name,id`)).rows;
  const source = await legacy();
  const flagsAndCounts = async () => (await db.query(`
    SELECT ordered_rows,registration_rows,auth_ready,auth_reset_ready,
      (SELECT count(*)::int FROM auth_users) AS users,
      (SELECT count(*)::int FROM auth_verification) AS attempts
    FROM product_row_state`)).rows[0];
  await db.query(migration("042"));
  await db.query(migration("042"));
  await db.query("UPDATE product_row_state SET ordered_rows=ordered_rows");
  assert.deepEqual(await flagsAndCounts(), {
    ordered_rows: true, registration_rows: true, auth_ready: false, auth_reset_ready: false,
    users: 0, attempts: 0,
  });
  assert.deepEqual(await legacy(), source);

  // This fixture knows the original position. Reusing a position for a
  // different owner is valid because lookup is always within one owner.
  await db.query("UPDATE orm_rows SET study_position=2 WHERE table_name='verificationTokens' AND id=$1", [proofs[1].id]);
  const ordered = await legacy();
  await db.query("UPDATE product_row_state SET ordered_rows=ordered_rows");
  assert.deepEqual(await flagsAndCounts(), {
    ordered_rows: true, registration_rows: true, auth_ready: true, auth_reset_ready: true,
    users: 2, attempts: 3,
  });
  const selected = await db.query(`
    SELECT id,study_position FROM auth_verification WHERE user_id=$1 ORDER BY study_position`, [owner.id]);
  assert.deepEqual(selected.rows, [{ id: proofs[0].id, study_position: "1" }, { id: proofs[1].id, study_position: "2" }]);
  assert.deepEqual(await legacy(), ordered);
}

test("042 certification, startup and backup preserve the authority of verification order", async t => {
  const baseUrl = process.env.DATABASE_URL;
  assert.ok(baseUrl, "A disposable PostgreSQL database is required.");
  const originalEnv = { ...process.env };
  const db = new Client({ connectionString: baseUrl, ssl: postgresSsl(baseUrl) });
  await db.connect();
  let appPoolStarted = false;
  t.after(async () => {
    try {
      if (appPoolStarted) await getPool().end();
    } finally {
      await db.end();
      process.env = originalEnv;
    }
  });
  const suffix = randomUUID().replaceAll("-", "");
  const legacySchema = "m49_legacy_" + suffix;
  const existingSchema = "m49_existing_" + suffix;
  const owner = account("proof-owner");
  const peer = account("proof-peer");
  const first = { ...attempt("z-in-flight", owner.id), createdAt: "2025-02-04T00:00:00.000Z" };
  first.tokenHash = "pending:" + first.tokenHash;
  const second = attempt("a-delivered", owner.id);
  const peerProof = { ...attempt("peer-consumed", peer.id), usedAt: at };
  const proofs = [first, second, peerProof];

  await t.test("legacy ties refuse the entire import; explicit source positions retain both attempts", async () => {
    await db.query(`CREATE SCHEMA ${legacySchema}; SET search_path TO ${legacySchema}`);
    await verifyLegacyCutover(db, owner, peer, proofs);
  });

  await t.test("bootstrap withdraws an inherited incorrect proof and backup refuses to invent an order", async () => {
    await db.query(`CREATE SCHEMA ${existingSchema}; SET search_path TO ${existingSchema}`);
    const scoped = new URL(baseUrl);
    scoped.searchParams.set("options", "-c search_path=" + existingSchema);
    Object.assign(process.env, {
      DATABASE_URL: scoped.toString(), STORAGE_BACKEND: "postgres", DATA_S3_BUCKET: "unused-local",
    });
    appPoolStarted = true;
    await ensureSchema();
    await editProductData(data => {
      data.users = [owner, peer];
      data.verificationTokens = proofs.map(proof => ({ ...proof }));
    });
    const backup = await exportProductSnapshot();
    assert.deepEqual(backup.verificationTokens, proofs);

    const restoreSchema = "m49_restore_" + suffix;
    await db.query(`CREATE SCHEMA ${restoreSchema}; SET search_path TO ${restoreSchema}`);
    await db.query(migration("009"));
    const target = new URL(baseUrl);
    target.searchParams.set("options", "-c search_path=" + restoreSchema);
    const backupFile = join(mkdtempSync(join(tmpdir(), "m49-backup-")), "snapshot.json");
    writeFileSync(backupFile, JSON.stringify(backup), { mode: 0o600 });
    await promisify(execFile)(process.execPath, [
      "--import", "tsx", "--require", "./scripts/register-tsconfig-paths.cjs", "-e",
      'const db = require("@/services/persistence/db"); const backup = require("@/repositories/productSnapshotBackup"); backup.restoreProductSnapshot(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))).finally(() => db.getPool().end()).catch(error => { console.error(error); process.exitCode = 1; });',
      backupFile,
    ], { env: { ...process.env, DATABASE_URL: target.toString() } });
    assert.deepEqual((await db.query("SELECT auth_ready,auth_reset_ready FROM product_row_state")).rows[0],
      { auth_ready: true, auth_reset_ready: true });
    const restored = await db.query(`SELECT auth_verification_value(v) AS proof, study_position
      FROM auth_verification v ORDER BY study_position`);
    assert.deepEqual(restored.rows, proofs.map((proof, index) => ({ proof, study_position: String(index + 1) })));
    await db.query(`SET search_path TO ${existingSchema}`);
    assert.ok(await schemaIsCurrent());

    await db.query("UPDATE auth_verification SET study_position=1 WHERE id=$1", [second.id]);
    const flags = async () => (await db.query("SELECT auth_ready,auth_reset_ready FROM product_row_state")).rows[0];
    assert.deepEqual(await flags(), { auth_ready: true, auth_reset_ready: true });
    const productRows = async () => (await db.query(`SELECT
      (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.table_name,r.id) FROM orm_rows r) AS legacy,
      (SELECT jsonb_agg(to_jsonb(f) ORDER BY f.path) FROM app_files f) AS files,
      (SELECT jsonb_agg(to_jsonb(v) ORDER BY v.id) FROM auth_verification v) AS attempts,
      (SELECT jsonb_agg(to_jsonb(c) ORDER BY c.table_name,c.id) FROM auth_changes c) AS changes`)).rows[0];
    const before = await productRows();
    assert.deepEqual(before.changes, [{ table_name: "verificationTokens", id: second.id }]);
    assert.equal(before.attempts.filter((row: { user_id: string; study_position: number }) =>
      row.user_id === owner.id && row.study_position === 1).length, 2);
    await assert.rejects(exportProductSnapshot, /Verification history has ambiguous positions/);

    // Removing this revision's marker reproduces the older schema shape
    // without changing the inherited ready flags or any business records.
    await db.query("DROP FUNCTION auth_has_verification_position_conflicts()");
    assert.equal(await schemaIsCurrent(), false);
    await assert.rejects(exportProductSnapshot, /Verification history has ambiguous positions/);
    await promisify(execFile)(process.execPath, [
      "--import", "tsx", "--require", "./scripts/register-tsconfig-paths.cjs", "-e",
      'const db = require("@/services/persistence/db"); db.ensureSchema().then(() => db.getPool().end()).catch(error => { console.error(error); process.exitCode = 1; });',
    ], { env: process.env });
    assert.ok(await schemaIsCurrent());
    assert.deepEqual(await flags(), { auth_ready: false, auth_reset_ready: false });
    assert.deepEqual(await productRows(), before);
    await assert.rejects(exportProductSnapshot, /Verification history has ambiguous positions/);
    await assert.rejects(promisify(execFile)(process.execPath, [
      "--import", "tsx", "--require", "./scripts/register-tsconfig-paths.cjs",
      "scripts/migrate-data.ts", "--apply", "--boot",
    ], { env: { ...process.env, APP_ENV: "DEV" } }), {
      code: 1, stderr: /Verification history has ambiguous positions/,
    });
    assert.deepEqual(await productRows(), before);
    await db.query(migration("042"));
    assert.deepEqual(await flags(), { auth_ready: false, auth_reset_ready: false });
    assert.deepEqual(await productRows(), before);
  });
});
