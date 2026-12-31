import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import { promisify } from "node:util";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { Client } from "pg";
import { openPrivateDatabase } from "./privateDatabase";
import type { ProductNotification } from "@/contracts/product";
import { prepend } from "@/repositories/notificationRows";
import type { NotificationLogEntry } from "@/services/notifications/types";
import { writeProfileRow } from "@/repositories/profileRows";
import {
  editProductData, productDir, readPersistedProductSnapshot,
} from "@/repositories/productRepository";
import {
  exportProductSnapshot, ProductSnapshotScopeError, restoreProductSnapshot,
} from "@/repositories/productSnapshotBackup";
import { exclusiveProductTransaction } from "@/repositories/productRowTransaction";
import { systemRoot } from "@/services/fileStore";
import { createSession, deleteSession, getPersistedSessionUser } from "@/services/loginSessions";
import { ensureSchema, getPool, postgresSsl, schemaIsCurrent } from "@/services/persistence/db";
import { toS3Key } from "@/services/persistence/s3";
import { vfsWriteBuffer } from "@/services/persistence/vfs";
import { hashToken } from "@/services/productIdentity";
import { getUserAvatar, issueEmailVerificationToken, registerUser, verifyEmailToken } from "@/services/productStore";

const exec = promisify(execFile);
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const jobState = { renewalReminderDay: "2026-01-02", renewalReminder30Day: "2026-01-01" };

type RestoredFixture = {
  userId: string;
  peerId: string;
  currentToken: string;
  revokedToken: string;
  notificationId: string;
  objectKey: string;
  archive: string;
  targetObject: string;
  digest: string;
};

async function verifyRestoredApplication(file: string) {
  const fixture: RestoredFixture = JSON.parse(await readFile(file, "utf8"));
  mock.method(S3Client.prototype, "send", async (command: GetObjectCommand) => {
    assert.ok(command instanceof GetObjectCommand);
    assert.equal(command.input.Bucket, "m49-target-fixture");
    assert.equal(command.input.Key, fixture.objectKey);
    const body = await readFile(fixture.targetObject);
    return { Body: { transformToByteArray: async () => body } };
  });
  try {
    assert.equal(await schemaIsCurrent(), true);
    assert.equal((await getPersistedSessionUser(fixture.currentToken))?.id, fixture.userId);
    assert.equal(await getPersistedSessionUser(fixture.revokedToken), null);
    const snapshot = await readPersistedProductSnapshot({ databaseOnly: true });
    const user = snapshot.users.find(account => account.id === fixture.userId);
    assert.equal(user?.status, "active");
    assert.equal(snapshot.users.find(account => account.id === fixture.peerId)?.nickname, "Recovery peer");
    assert.ok(snapshot.notifications.some(notice => notice.id === fixture.notificationId && notice.userId === fixture.userId));
    assert.deepEqual((snapshot as typeof snapshot & { notificationJobState: unknown }).notificationJobState, jobState);

    // The restored PostgreSQL index alone cannot serve the object bytes.
    assert.equal(await getUserAvatar(fixture.userId), null);
    assert.equal(sha256(await readFile(fixture.archive)), fixture.digest);
    await copyFile(fixture.archive, fixture.targetObject, constants.COPYFILE_EXCL);
    const avatar = await getUserAvatar(fixture.userId);
    assert.ok(avatar);
    assert.equal(avatar.contentType, "image/png");
    assert.equal(sha256(avatar.buffer), fixture.digest);
    console.log("Restored application reads the live session, notice state and paired avatar bytes");
  } finally {
    await getPool().end();
  }
}

async function readDatabaseState(client: Client) {
  return (await client.query(`
    SELECT
      (SELECT to_jsonb(s) FROM product_row_state s WHERE singleton) AS flags,
      (SELECT jsonb_agg(to_jsonb(u) ORDER BY id) FROM auth_users u) AS users,
      (SELECT jsonb_agg(to_jsonb(s) ORDER BY id) FROM auth_sessions s) AS sessions,
      (SELECT jsonb_agg(to_jsonb(v) ORDER BY id) FROM auth_verification v) AS verification,
      (SELECT jsonb_agg(to_jsonb(c) ORDER BY table_name,id) FROM auth_changes c) AS changes,
      (SELECT jsonb_agg(to_jsonb(r) ORDER BY table_name,study_position,id)
        FROM orm_rows r WHERE table_name IN ('notifications','notificationLog','doc:notificationJobState')) AS notices,
      (SELECT jsonb_agg(to_jsonb(f) ORDER BY path) FROM app_files f) AS files,
      (SELECT jsonb_agg(id ORDER BY id) FROM data_migrations) AS ledger
  `)).rows[0];
}

if (process.argv[2] === "--m49-read-restored") {
  verifyRestoredApplication(process.argv[3]).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
} else {
  test("a post-cutover database archive plus its sealed object restores into an independent empty database", async t => {
    const connection = process.env.DATABASE_URL;
    assert.ok(connection, "A disposable PostgreSQL database is required.");
    const priorEnv = { ...process.env };
    const suffix = randomUUID().replaceAll("-", "");
    const sourceName = "m49_source_" + suffix;
    const targetName = "m49_target_" + suffix;
    const address = (name: string) => {
      const url = new URL(connection);
      url.pathname = "/" + name;
      return url.toString();
    };
    const directory = await mkdtemp(join(tmpdir(), "m49-complete-"));
    const sourceObject = join(directory, "source-avatar.bin");
    const archive = join(directory, "backup-avatar.bin");
    const targetObject = join(directory, "target-avatar.bin");
    const dump = join(directory, "product.dump");
    const control = await openPrivateDatabase(connection);
    let source: Client | undefined;
    let target: Client | undefined;
    let poolEnded = false;
    t.after(async () => {
      try {
        if (!poolEnded && process.env.DATABASE_URL === address(sourceName)) await getPool().end();
      } finally {
        await Promise.all([source?.end(), target?.end(), control.end()]);
        process.env = priorEnv;
      }
    });

    await control.query(`CREATE DATABASE ${sourceName}`);
    await control.query(`CREATE DATABASE ${targetName}`);
    Object.assign(process.env, {
      DATABASE_URL: address(sourceName), STORAGE_BACKEND: "postgres", DATA_S3_BUCKET: "m49-source-fixture",
      DATA_S3_PREFIX: "m49-fixture", AWS_EC2_METADATA_DISABLED: "true",
    });
    await ensureSchema();
    await getPool().query(await readFile("db/migrations/009_product_payment_keys.sql", "utf8"));
    const peerId = "recovery-peer";
    const peerDate = "2025-01-01T00:00:00.000Z";
    await editProductData(data => {
      data.users.push({ id: peerId, email: "recovery-peer@example.test", nickname: "Recovery peer",
        locale: "en-GB", role: "student", status: "active", passwordHash: null,
        createdAt: peerDate, emailVerifiedAt: peerDate });
    });
    const pending = await registerUser({ email: "recovery-owner@example.test", password: randomUUID(), nickname: "Recovery owner" });
    const proof = await issueEmailVerificationToken(pending.id);
    const revoked = await createSession(peerId);
    await editProductData(() => undefined);
    await verifyEmailToken(proof);
    const current = await createSession(pending.id);
    await deleteSession(revoked.token);

    const avatarPath = "avatars/" + pending.id + ".png";
    const key = toS3Key("learning_guide/" + avatarPath);
    const bytes = Buffer.from("m49 synthetic avatar bytes");
    t.mock.method(S3Client.prototype, "send", async (command: PutObjectCommand | GetObjectCommand) => {
      assert.equal(command.input.Bucket, "m49-source-fixture");
      assert.equal(command.input.Key, key);
      if (command instanceof PutObjectCommand) {
        assert.ok(Buffer.isBuffer(command.input.Body));
        await writeFile(sourceObject, command.input.Body, { flag: "wx", mode: 0o600 });
        return {};
      }
      assert.ok(command instanceof GetObjectCommand);
      return { Body: { transformToByteArray: async () => readFile(sourceObject) } };
    });
    await vfsWriteBuffer(systemRoot(), join(productDir(), avatarPath), bytes);
    await writeProfileRow(pending.id, account => {
      assert.ok(account);
      return { ...account, avatarPath, avatarContentType: "image/png" };
    });
    assert.deepEqual(await getUserAvatar(pending.id), { buffer: bytes, contentType: "image/png" });

    const snapshot = await readPersistedProductSnapshot({ databaseOnly: true });
    assert.equal(snapshot.users.find(user => user.id === pending.id)?.avatarPath, avatarPath);
    await assert.rejects(exportProductSnapshot, ProductSnapshotScopeError);
    await assert.rejects(() => restoreProductSnapshot(snapshot), ProductSnapshotScopeError);

    const notificationId = "post-cutover-notice";
    await exclusiveProductTransaction(async client => {
      const notice: ProductNotification = { id: notificationId, userId: pending.id,
        title: "Recovery fixture", body: "Post-cutover", createdAt: peerDate, readAt: null };
      const sent: NotificationLogEntry = { id: "post-cutover-log", userId: pending.id,
        notificationId, channel: "email", status: "sent", occurredAt: peerDate, isTest: false };
      await prepend(client, "notifications", [notice]);
      await prepend(client, "notificationLog", [sent]);
      const saved = await client.query("UPDATE orm_rows SET payload=$1 WHERE table_name='doc:notificationJobState' AND id='notificationJobState'",
        [jobState]);
      assert.equal(saved.rowCount, 1);
      return true;
    });

    source = new Client({ connectionString: address(sourceName), ssl: postgresSsl(connection) });
    target = new Client({ connectionString: address(targetName), ssl: postgresSsl(connection) });
    await source.connect();
    await target.connect();
    assert.deepEqual((await target.query("SELECT current_database() AS name, to_regclass('app_files') AS files")).rows,
      [{ name: targetName, files: null }]);
    const before = await readDatabaseState(source);
    assert.equal(before.flags.auth_ready, true);
    assert.equal(before.flags.auth_reset_ready, true);
    assert.equal(before.flags.notice_rows, true);
    assert.equal(before.flags.ordered_rows, true);
    assert.ok(before.changes.some((row: { table_name: string; id: string }) => row.table_name === "users" && row.id === pending.id));
    assert.deepEqual(await source.query("SELECT to_regclass('study_group_memberships') IS NOT NULL AS present").then(result => result.rows),
      [{ present: true }]);
    assert.equal(before.flags.conversation_rows, true);
    assert.deepEqual((await source.query(`SELECT count(*)::int AS generations FROM information_schema.columns
      WHERE table_name IN ('study_group_memberships','study_group_attendance_intents')
        AND column_name IN ('room_generation','plan_generation')`)).rows, [{ generations: 2 }]);
    const durable = await source.query(`
      SELECT
        EXISTS (SELECT 1 FROM auth_verification WHERE token_hash=$1 AND used_at IS NOT NULL) AS consumed,
        EXISTS (SELECT 1 FROM auth_sessions WHERE token_hash=$2) AS current,
        EXISTS (SELECT 1 FROM auth_sessions WHERE token_hash=$3) AS obsolete,
        EXISTS (SELECT 1 FROM app_files WHERE path=$4 AND storage='s3' AND s3_key=$5) AS object_reference
    `, [hashToken(proof), hashToken(current.token), hashToken(revoked.token), "learning_guide/" + avatarPath, key]);
    assert.deepEqual(durable.rows, [{ consumed: true, current: true, obsolete: false, object_reference: true }]);

    // Quiesce application writers before capturing the database and its companion object.
    await getPool().end();
    poolEnded = true;
    await exec("pg_dump", ["--format=custom", "--no-owner", "--no-privileges", "--file", dump, "--dbname", address(sourceName)]);
    await copyFile(sourceObject, archive, constants.COPYFILE_EXCL);
    assert.deepEqual(await readDatabaseState(source), before);
    await source.end();
    source = undefined;

    await exec("pg_restore", ["--single-transaction", "--exit-on-error", "--no-owner", "--no-privileges",
      "--dbname", address(targetName), dump]);
    assert.deepEqual(await readDatabaseState(target), before);
    const inputPath = join(directory, "restored-fixture.json");
    const fixture: RestoredFixture = { userId: pending.id, peerId, currentToken: current.token,
      revokedToken: revoked.token, notificationId, objectKey: key, archive, targetObject, digest: sha256(bytes) };
    await writeFile(inputPath, JSON.stringify(fixture), { flag: "wx", mode: 0o600 });
    const { stdout } = await exec(process.execPath, ["--import", "tsx", "--require", "./scripts/register-tsconfig-paths.cjs",
      "tests/io/postgres/auth-complete-recovery.test.ts", "--m49-read-restored", inputPath], {
      env: { ...process.env, DATABASE_URL: address(targetName), DATA_S3_BUCKET: "m49-target-fixture" },
    });
    t.diagnostic(stdout.trim());
    t.diagnostic("Database archive SHA256: " + sha256(await readFile(dump)));
    t.diagnostic("Paired object SHA256: " + fixture.digest);
    assert.deepEqual(await readDatabaseState(target), before);
    t.diagnostic("Restored independent database matches authentication rows, change keys, notices, flags and VFS index");
  });
}
