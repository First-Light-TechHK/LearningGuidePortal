import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { Client } from "pg";
import { editProductData } from "@/repositories/productRepository";
import { createSession, deleteSession } from "@/services/loginSessions";
import { ensureSchema, getPool, postgresSsl } from "@/services/persistence/db";
import { hashToken } from "@/services/productIdentity";
import { issueEmailVerificationToken, registerUser, verifyEmailToken } from "@/services/productStore";
import { requireDatabaseUrl } from "./harness";

const exec = promisify(execFile);

test("logical product backup restores the latest account, consumed proof and live session", async t => {
  const db = requireDatabaseUrl();
  const original = { ...process.env };
  const source = "auth_backup_" + randomUUID().replaceAll("-", "");
  const target = "auth_restored_" + randomUUID().replaceAll("-", "");
  const control = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await control.connect();
  let pool: ReturnType<typeof getPool> | undefined;
  let dir: string | undefined;
  t.after(async () => {
    process.env = original;
    try {
      await pool?.end();
      await control.query(`DROP SCHEMA IF EXISTS ${source} CASCADE; DROP SCHEMA IF EXISTS ${target} CASCADE`);
    } finally {
      await control.end();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });
  const schemaUrl = (schema: string) => {
    const url = new URL(db);
    url.searchParams.set("options", "-c search_path=" + schema);
    return url.toString();
  };
  const cli = (schema: string, ...args: string[]) => exec(process.execPath,
    ["--require", "./scripts/register-tsconfig-paths.cjs", "--import", "tsx", "scripts/product-snapshot.ts", ...args],
    { env: { ...process.env, DATABASE_URL: schemaUrl(schema) }, timeout: 30_000 });

  await control.query(`CREATE SCHEMA ${source}; CREATE SCHEMA ${target}`);
  const keys = await readFile("db/migrations/009_product_payment_keys.sql", "utf8");
  // This deployment prerequisite is deliberately not installed by ensureSchema.
  await control.query(`SET search_path TO ${target}`);
  await control.query(keys);
  await control.query("RESET search_path");
  Object.assign(process.env, { DATABASE_URL: schemaUrl(source), STORAGE_BACKEND: "postgres",
    APP_ENV: "DEV", AWS_EC2_METADATA_DISABLED: "true", DATA_S3_BUCKET: "unused-local" });
  pool = getPool();
  await ensureSchema();
  await pool.query(keys);

  const createdAt = "2025-01-01T00:00:00.000Z";
  const peer = "auth-backup-peer";
  await editProductData(data => {
    data.users.push({ id: peer, email: "peer@example.test", nickname: "Backup Peer",
      locale: "en-GB", role: "student", status: "active", passwordHash: null,
      createdAt, emailVerifiedAt: createdAt });
  });
  const pending = await registerUser({ email: "backup-learner@example.test", password: randomUUID(), nickname: "Backup Learner" });
  const proof = await issueEmailVerificationToken(pending.id);
  const obsolete = await createSession(peer);
  await editProductData(() => undefined);

  const activated = await verifyEmailToken(proof);
  assert.equal(activated.id, pending.id);
  assert.equal(activated.status, "active");
  assert.ok(activated.emailVerifiedAt);
  const current = await createSession(activated.id);
  await deleteSession(obsolete.token);
  const proofHash = hashToken(proof);
  const currentHash = hashToken(current.token);
  const obsoleteHash = hashToken(obsolete.token);

  // A raw copy of the file would keep a pending user, an open proof and the revoked session.
  const stale = await control.query(`
    SELECT EXISTS (SELECT FROM jsonb_array_elements(f.content::jsonb->'users') AS u
      WHERE u->>'id'=$1 AND u->>'status'='pending') AS pending,
      EXISTS (SELECT FROM jsonb_array_elements(f.content::jsonb->'verificationTokens') AS v
        WHERE v->>'tokenHash'=$2 AND v->>'usedAt' IS NULL) AS open,
      EXISTS (SELECT FROM jsonb_array_elements(f.content::jsonb->'sessions') AS s
        WHERE s->>'tokenHash'=$3) AS obsolete
    FROM ${source}.app_files f WHERE f.path='learning_guide/product.json'`, [pending.id, proofHash, obsoleteHash]);
  assert.deepEqual(stale.rows, [{ pending: true, open: true, obsolete: true }]);

  async function readRelations(schema: string) {
    const state = await control.query(`SELECT auth_ready FROM ${schema}.product_row_state WHERE singleton`);
    assert.deepEqual(state.rows, [{ auth_ready: true }]);
    const account = await control.query(`SELECT status, email_verified_at FROM ${schema}.auth_users WHERE id=$1`, [pending.id]);
    assert.deepEqual(account.rows, [{ status: "active", email_verified_at: activated.emailVerifiedAt }]);
    const proofs = await control.query(`
      SELECT user_id, used_at FROM ${schema}.auth_verification WHERE token_hash=$1`, [proofHash]);
    assert.equal(proofs.rows.length, 1);
    assert.equal(proofs.rows[0].user_id, pending.id);
    assert.ok(proofs.rows[0].used_at);
    const sessions = await control.query(`
      SELECT user_id, expires_at, token_hash=$3 AS current FROM ${schema}.auth_sessions
      WHERE user_id IN ($1,$2) OR token_hash IN ($3,$4)`, [pending.id, peer, currentHash, obsoleteHash]);
    assert.deepEqual(sessions.rows, [{ user_id: pending.id, expires_at: current.expiresAt, current: true }]);
    return proofs.rows[0].used_at;
  }

  // A decoded base document alone cannot establish that an auxiliary ORM
  // collection has also been restored for its independent database reader.
  const auxiliary = { id: "peer-probe", status: "kept" };
  await pool.query("INSERT INTO orm_rows (table_name, id, payload) VALUES ('restore_probes',$1,$2)",
    [auxiliary.id, auxiliary]);
  const usedAt = await readRelations(source);
  const empty = await control.query("SELECT to_regclass($1) AS relation", [target + ".app_files"]);
  assert.deepEqual(empty.rows, [{ relation: null }]);
  dir = await mkdtemp(join(tmpdir(), "auth-backup-"));
  const file = join(dir, "product.json");
  await cli(source, "export", file);
  const digest = createHash("sha256").update(await readFile(file)).digest("hex");
  await cli(target, "restore", file, digest, "--empty-only");
  assert.equal(await readRelations(target), usedAt);
  const preserved = await control.query(
    `SELECT payload FROM ${target}.orm_rows WHERE table_name='restore_probes' AND id=$1`, [auxiliary.id]);
  assert.deepEqual(preserved.rows, [{ payload: auxiliary }]);
  await cli(target, "verify", file, digest);

  await pool.query("INSERT INTO app_files (path, storage, content, byte_size) VALUES ('learning_guide/orm/manual','db','private',7)");
  const unsupported = join(dir, "unrestorable.json");
  await assert.rejects(cli(source, "export", unsupported), /full PostgreSQL backup/);
  await assert.rejects(readFile(unsupported), { code: "ENOENT" });
});
