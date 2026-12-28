import assert from "node:assert/strict";
import { randomUUID, scryptSync } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import type { ProductData, ProductSession, ProductUser } from "@/contracts/product";
import { dataMigrations } from "@/db/data-migrations";
import { readPersistedProductSnapshot } from "@/repositories/productRepository";
import { readSessionRows } from "@/repositories/sessionRead";
import { createSession, getPersistedSessionUser, getUserBySessionToken } from "@/services/loginSessions";
import { getPool, postgresSsl } from "@/services/persistence/db";
import { defaultData } from "@/services/productDefaults";
import { hashToken } from "@/services/productIdentity";
import { authenticateUser, requestPasswordReset, resetPassword, verifyEmailToken } from "@/services/productStore";
import { requireDatabaseUrl } from "./harness";

const directory = new URL("../../../db/migrations/", import.meta.url);
const migrations = readdirSync(directory).filter(name => /^\d{3}_.+\.sql$/.test(name)).sort();
const migrationNumber = (name: string) => Number(name.slice(0, 3));
const upgrade = () => readFileSync(new URL("042_auth_relations.sql", directory), "utf8");

test("033 and pre-042 login state read without writes, then upgrade and round-trip through the old store", async t => {
  const url = requireDatabaseUrl(), original = { ...process.env };
  const schema = "auth_upgrade_" + randomUUID().replaceAll("-", "");
  const control = new Client({ connectionString: url, ssl: postgresSsl(url) });
  await control.connect();
  t.after(async () => {
    try {
      await getPool().end();
    } finally {
      try {
        await control.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      } finally {
        await control.end();
        process.env = original;
      }
    }
  });
  await control.query(`CREATE SCHEMA ${schema}; SET search_path TO ${schema}`);
  const scoped = new URL(url);
  scoped.searchParams.set("options", "-c search_path=" + schema);
  Object.assign(process.env, {
    DATABASE_URL: scoped.toString(), STORAGE_BACKEND: "postgres", DATA_S3_BUCKET: "unused-local",
  });
  async function applyMigrations(first: number, last: number) {
    for (const name of migrations.filter(name => migrationNumber(name) >= first && migrationNumber(name) <= last)) {
      await control.query(readFileSync(new URL(name, directory), "utf8"));
    }
  }
  await applyMigrations(9, 33);

  const legacyDate = "2025-01-01", legacyExpiry = "2099-01-01";
  const createdAt = "2025-01-01T00:00:00.000Z", expiresAt = "2099-01-01T00:00:00.000Z";
  const password = "Synthetic-Upgrade-123", salt = "0123456789abcdef0123456789abcdef";
  const passwordHash = `scrypt$${salt}$${scryptSync(password, salt, 64).toString("hex")}`;
  const ownerEmail = "owner@example.test";
  const owner: ProductUser = {
    id: "owner", email: ownerEmail, nickname: "Old nickname", locale: "en-GB", role: "student",
    status: "active", emailVerifiedAt: createdAt, passwordHash, createdAt,
  };
  const pending: ProductUser = {
    ...owner, id: "pending", email: "pending@example.test", status: "pending", emailVerifiedAt: null,
  };
  const resetOwner = { ...owner, id: "reset-owner", email: "reset-owner@example.test" };
  const liveToken = randomUUID(), deadToken = randomUUID(), link = randomUUID();
  const importedReset = randomUUID(), alreadyUsedReset = randomUUID(), peerReset = randomUUID();
  const legacyReset = {
    id: "legacy-reset", userId: resetOwner.id, tokenHash: hashToken(importedReset), createdAt: legacyDate, expiresAt: legacyExpiry, usedAt: null,
  };
  const usedReset = { ...legacyReset, id: "used-reset", tokenHash: hashToken(alreadyUsedReset), usedAt: createdAt };
  const unrelatedReset = { ...legacyReset, id: "peer-reset", userId: owner.id, tokenHash: hashToken(peerReset) };
  const device = { type: "pc" as const, system: "Mac", browser: "Safari", countryCode: null };
  const live: ProductSession = { id: "live", userId: owner.id, tokenHash: hashToken(liveToken), createdAt, expiresAt, device };
  const dead = { ...live, id: "revoked", tokenHash: hashToken(deadToken) };
  const tombstone = (id: string) => ({
    id, rowRevoked: true, tokenHash: "", userId: "", createdAt: "1970-01-01T00:00:00.000Z", expiresAt: "1970-01-01T00:00:00.000Z",
  });
  const verification = {
    id: "old-link", userId: pending.id, tokenHash: hashToken(link), createdAt: legacyDate, expiresAt: legacyExpiry, usedAt: null,
  };
  const applied = dataMigrations.map(migration => migration.id);
  const product = {
    ...defaultData(), plans: [], courses: [], users: [owner, pending, resetOwner], sessions: [live, dead], verificationTokens: [verification],
    passwordResetTokens: [legacyReset, usedReset, unrelatedReset], dataMigrations: applied, catalogueMigrations: applied,
  };
  async function writeBase(data: ProductData) {
    const content = JSON.stringify(data);
    await control.query(`
      INSERT INTO app_files (path, storage, content, byte_size) VALUES ('learning_guide/product.json', 'db', $1, $2)
      ON CONFLICT (path) DO UPDATE SET content = EXCLUDED.content, byte_size = EXCLUDED.byte_size`, [content, Buffer.byteLength(content)]);
  }
  const oldRead = () => readPersistedProductSnapshot({ databaseOnly: true });
  const oldUser = (token: string) => getUserBySessionToken(token, false, oldRead);
  const oldBase = async () => (await control.query("SELECT content FROM app_files WHERE path='learning_guide/product.json'")).rows[0]?.content;
  const originalSchemaState = async () => (await control.query(`
    SELECT to_regclass('auth_sessions') AS auth_sessions, to_regclass('product_row_state') AS product_row_state,
      EXISTS (SELECT FROM pg_attribute WHERE attrelid=to_regclass('orm_rows')
        AND attname='study_position' AND NOT attisdropped) AS has_positions,
      (SELECT json_agg(json_build_array(path, content, xmin::text) ORDER BY path) FROM app_files) AS files,
      (SELECT json_agg(json_build_array(table_name, id, payload, xmin::text) ORDER BY table_name, id) FROM orm_rows) AS records,
      (SELECT json_agg(json_build_array(id, xmin::text) ORDER BY id) FROM data_migrations) AS migrations`)).rows[0];

  const legacyOwner = { ...owner, nickname: "033 ORM nickname" };
  await writeBase({ ...product, sessions: [live, { ...dead, expiresAt: createdAt }] });
  await control.query("INSERT INTO orm_rows(table_name,id,payload) VALUES ('users',$1,$2)", [legacyOwner.id, legacyOwner]);
  await control.query("INSERT INTO data_migrations(id) SELECT unnest($1::text[])", [applied]);
  const originalState = await originalSchemaState();
  assert.equal(originalState.has_positions, false);
  assert.equal(originalState.product_row_state, null);
  assert.equal(originalState.auth_sessions, null);
  assert.equal((await getPersistedSessionUser(liveToken))?.nickname, legacyOwner.nickname);
  assert.equal(await getPersistedSessionUser(deadToken), null);
  assert.deepEqual((await oldRead()).users, [legacyOwner, pending, resetOwner]);
  assert.deepEqual(await originalSchemaState(), originalState, "legacy reads must not install schema or rewrite data");

  await applyMigrations(34, 41);
  async function seedRow(table: string, payload: { id: string }, position: number | null = null) {
    await control.query(`INSERT INTO orm_rows(table_name,id,payload,study_position) VALUES ($1,$2,$3,$4)
      ON CONFLICT(table_name,id) DO UPDATE SET payload=excluded.payload, study_position=excluded.study_position`,
      [table, payload.id, payload, position]);
  }
  await writeBase(product);
  await seedRow("users", owner);
  await seedRow("users", pending);
  await seedRow("users", resetOwner);
  await seedRow("sessions", live, 1);
  await seedRow("sessions", tombstone(dead.id), 2);
  await seedRow("verificationTokens", verification, 1);
  await seedRow("passwordResetTokens", legacyReset, 1);
  await seedRow("passwordResetTokens", usedReset, 2);
  await seedRow("passwordResetTokens", unrelatedReset, 3);
  const earlier = { ...live, id: "position-first", tokenHash: hashToken(randomUUID()) };
  const later = { ...live, id: "position-last", tokenHash: hashToken(randomUUID()) };
  await seedRow("sessions", later, 4);
  await seedRow("sessions", earlier, 3);
  const preAuthState = await originalSchemaState();
  assert.equal(preAuthState.has_positions, true);
  assert.deepEqual((await oldRead()).sessions.map(session => session.id), [live.id, earlier.id, later.id]);
  assert.deepEqual(await originalSchemaState(), preAuthState);
  await control.query("DELETE FROM orm_rows WHERE table_name='sessions' AND id=ANY($1::text[])", [[earlier.id, later.id]]);
  // These are the coverage fields published by a completed pre-auth aggregate write.
  await control.query(`INSERT INTO product_row_state(singleton, ordered_rows, notice_rows, registration_rows, reset_rows)
    VALUES (true, true, true, true, true)`);

  const originalBase = await oldBase();
  const ready = async () => (await control.query("SELECT auth_ready FROM product_row_state WHERE singleton")).rows[0]?.auth_ready;
  const sessionRows = async () => (await control.query(
    "SELECT id,user_id,token_hash,device FROM auth_sessions ORDER BY id")).rows;
  const linkRow = async () => (await control.query(
    "SELECT user_id,token_hash,created_at,expires_at,used_at FROM auth_verification WHERE id=$1", [verification.id])).rows[0];
  const resetReady = async () => (await control.query("SELECT auth_reset_ready FROM product_row_state WHERE singleton")).rows[0]?.auth_reset_ready;
  const resetRow = async (raw: string) => (await control.query(
    "SELECT id,user_id,created_at,expires_at,used_at FROM auth_password_resets WHERE token_hash=$1", [hashToken(raw)])).rows[0];
  const legacyResets = async () => (await control.query(
    "SELECT payload FROM orm_rows WHERE table_name='passwordResetTokens' ORDER BY id")).rows.map(row => row.payload);
  const oldResetRows = await legacyResets();
  const legacyResetFields = { id: legacyReset.id, user_id: resetOwner.id, created_at: legacyDate, expires_at: legacyExpiry, used_at: null };

  assert.equal((await getPersistedSessionUser(liveToken))?.id, owner.id);
  assert.equal(await getPersistedSessionUser(deadToken), null);
  assert.equal((await control.query("SELECT to_regclass('auth_sessions') AS relation")).rows[0]?.relation, null,
    "the existing-schema reader must leave the pre-auth schema untouched");
  assert.deepEqual((await oldRead()).passwordResetTokens, [legacyReset, usedReset, unrelatedReset]);
  assert.equal((await control.query("SELECT to_regclass('auth_password_resets') AS relation")).rows[0]?.relation, null);

  await control.query(upgrade());
  assert.equal(await ready(), true);
  assert.deepEqual(await sessionRows(), [{ id: live.id, user_id: owner.id, token_hash: live.tokenHash, device }]);
  assert.deepEqual(await linkRow(), {
    user_id: pending.id, token_hash: verification.tokenHash, created_at: legacyDate, expires_at: legacyExpiry, used_at: null,
  });
  assert.equal(await resetReady(), true);
  assert.deepEqual(await resetRow(importedReset), legacyResetFields);
  assert.deepEqual(await resetRow(alreadyUsedReset), { ...legacyResetFields, id: usedReset.id, used_at: createdAt });
  const untouchedPeerReset = { ...legacyResetFields, id: unrelatedReset.id, user_id: owner.id };
  assert.deepEqual(await resetRow(peerReset), untouchedPeerReset);

  // Even a populated relational table must defer when a required data migration is missing.
  const missingMigration = applied.at(-1);
  assert.ok(missingMigration);
  await control.query("DELETE FROM data_migrations WHERE id=$1", [missingMigration]);
  assert.equal(await readSessionRows(live.tokenHash), undefined);
  assert.equal((await getPersistedSessionUser(liveToken))?.id, owner.id);
  await control.query("INSERT INTO data_migrations(id) VALUES ($1)", [missingMigration]);

  const passwordIdentity = await authenticateUser(ownerEmail, password);
  assert.equal(passwordIdentity.id, owner.id);
  assert.equal((await getUserBySessionToken(liveToken))?.id, owner.id);
  assert.equal(await getUserBySessionToken(deadToken), null);
  const activated = await verifyEmailToken(link);
  assert.equal(activated.id, pending.id);
  assert.equal(activated.status, "active");
  assert.deepEqual((await control.query("SELECT status,email_verified_at FROM auth_users WHERE id=$1", [pending.id])).rows,
    [{ status: "active", email_verified_at: activated.emailVerifiedAt }]);
  await assert.rejects(verifyEmailToken(link), /invalid|expired/);
  const replacement = await createSession(owner.id, { passwordIdentity, device, replaceExisting: "preserve-other-device-type" });
  assert.equal(await getUserBySessionToken(liveToken), null);
  assert.equal((await getUserBySessionToken(replacement.token))?.id, owner.id);
  const committed = await sessionRows();
  assert.equal(committed.length, 1);
  assert.equal(committed[0].token_hash, hashToken(replacement.token));
  const consumed = await linkRow();
  assert.ok(consumed?.used_at);
  assert.equal(consumed.created_at, legacyDate);
  assert.equal(await oldBase(), originalBase, "these writes must leave the old base document intact");

  const assertOldResetsDenied = async () => {
    await assert.rejects(resetPassword(importedReset, randomUUID()), /invalid|expired/);
    await assert.rejects(resetPassword(alreadyUsedReset, randomUUID()), /invalid|expired/);
  };
  await assert.rejects(resetPassword(alreadyUsedReset, randomUUID()), /invalid|expired/);
  const { token: resetSession } = await createSession(resetOwner.id);
  const migratedPassword = randomUUID();
  assert.equal((await resetPassword(importedReset, migratedPassword)).id, resetOwner.id);
  const consumedReset = await resetRow(importedReset);
  assert.ok(consumedReset?.used_at);
  assert.deepEqual(consumedReset, { ...legacyResetFields, used_at: consumedReset.used_at });
  assert.equal(await getUserBySessionToken(resetSession), null);
  assert.equal((await getUserBySessionToken(replacement.token))?.id, owner.id);
  assert.equal((await authenticateUser(ownerEmail, password)).id, owner.id);
  assert.equal((await authenticateUser(resetOwner.email, migratedPassword)).id, resetOwner.id);
  const { token: newReset } = await requestPasswordReset(resetOwner.email, true);
  assert.ok(newReset, "the reset table must accept a new proof for the same owner");
  const issuedReset = await resetRow(newReset);
  assert.ok(issuedReset?.id);
  assert.equal(issuedReset.user_id, resetOwner.id);
  assert.equal(issuedReset.used_at, null);
  assert.deepEqual(await resetRow(peerReset), untouchedPeerReset);
  assert.deepEqual(await legacyResets(), oldResetRows, "relation writes must not modify the legacy reset collection");
  assert.equal(await oldBase(), originalBase);

  await control.query(upgrade());
  assert.equal(await ready(), true);
  assert.deepEqual(await sessionRows(), committed);
  assert.deepEqual(await linkRow(), consumed);
  assert.equal(await oldBase(), originalBase);
  assert.equal(await resetReady(), true);
  assert.deepEqual(await resetRow(importedReset), consumedReset);
  assert.deepEqual(await resetRow(newReset), issuedReset);
  assert.deepEqual(await resetRow(peerReset), untouchedPeerReset);
  await assertOldResetsDenied();

  // Switch back by materializing the relation into the old application's store.
  await control.query("SELECT auth_export_legacy()");
  assert.notEqual(await ready(), true);
  assert.equal(await oldUser(liveToken), null);
  assert.equal(await oldUser(deadToken), null);
  assert.equal((await oldUser(replacement.token))?.id, owner.id);
  const readBack = await oldRead();
  assert.equal(readBack.users.find(user => user.id === pending.id)?.status, "active");
  assert.equal(readBack.verificationTokens.find(token => token.id === verification.id)?.usedAt, consumed.used_at);
  assert.notEqual(await resetReady(), true);
  const exported = await legacyResets();
  assert.deepEqual(exported.find(token => token.id === legacyReset.id), { ...legacyReset, usedAt: consumedReset.used_at });
  assert.deepEqual(exported.find(token => token.id === usedReset.id), usedReset);
  assert.deepEqual(exported.find(token => token.id === unrelatedReset.id), unrelatedReset);
  assert.deepEqual(exported.find(token => token.id === issuedReset.id), {
    id: issuedReset.id, userId: resetOwner.id, tokenHash: hashToken(newReset), createdAt: issuedReset.created_at,
    expiresAt: issuedReset.expires_at, usedAt: null,
  });
  assert.deepEqual(readBack.passwordResetTokens.find(token => token.id === legacyReset.id), { ...legacyReset, usedAt: consumedReset.used_at });
  await assertOldResetsDenied();

  // Simulate a previous writer with the original ORM shape after switching back.
  await control.query("UPDATE orm_rows SET payload=payload || $2::jsonb WHERE table_name='users' AND id=$1",
    [owner.id, { nickname: "Changed by old writer" }]);
  assert.equal((await oldUser(replacement.token))?.nickname, "Changed by old writer");
  assert.equal((await getUserBySessionToken(replacement.token))?.nickname, "Changed by old writer");
  const replacementId = committed[0].id;
  await control.query("UPDATE orm_rows SET payload=$2::jsonb WHERE table_name='sessions' AND id=$1",
    [replacementId, tombstone(replacementId)]);
  assert.equal(await oldUser(replacement.token), null);
  assert.equal(await getUserBySessionToken(replacement.token), null);

  const uncoveredToken = randomUUID();
  const uncoveredUser = { ...owner, id: "snapshot-only", email: "uncovered@example.test" };
  const uncoveredSession = { ...live, id: "snapshot-only", userId: uncoveredUser.id, tokenHash: hashToken(uncoveredToken) };
  const uncovered = await oldRead();
  uncovered.users.push(uncoveredUser);
  uncovered.sessions.push(uncoveredSession);
  await writeBase(uncovered); // Legacy file-only write invalidates the marker.
  await control.query(upgrade());
  assert.notEqual(await ready(), true);
  assert.equal(await readSessionRows(uncoveredSession.tokenHash), undefined);
  assert.equal((await getUserBySessionToken(uncoveredToken))?.id, uncoveredUser.id);
  assert.equal(await getUserBySessionToken(deadToken), null);
  assert.equal(await getUserBySessionToken(replacement.token), null);

  // A new proof exported to the old store remains usable once by its owner.
  const exportedPassword = randomUUID();
  assert.equal((await resetPassword(newReset, exportedPassword)).id, resetOwner.id);
  assert.equal((await authenticateUser(resetOwner.email, exportedPassword)).id, resetOwner.id);
  assert.equal((await authenticateUser(ownerEmail, password)).id, owner.id);
  assert.deepEqual((await oldRead()).passwordResetTokens.find(token => token.id === unrelatedReset.id), unrelatedReset);
  await assertOldResetsDenied();
  await assert.rejects(resetPassword(newReset, randomUUID()), /invalid|expired/);
});
