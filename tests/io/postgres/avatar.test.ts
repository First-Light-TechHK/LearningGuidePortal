import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DeleteObjectsCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { Client } from "pg";
import { createSession } from "@/services/loginSessions";
import { clearCookies, installNextHeadersMock, setCookie } from "../harness";
import { AvatarChanged, avatarVersion, reconcileAvatarUploads } from "@/services/avatar";
import { editProductData, ensureProductData } from "@/repositories/productRepository";
import { getUserAvatar, getUserById, removeUserAvatar, saveUserAvatar, updateUserProfile } from "@/services/productStore";
import { ensureSchema, getPool, postgresSsl, query } from "@/services/persistence/db";

// Isolate only the transport. Object pointers, the VFS index, row versions,
// locks, rollback, account status and re-reads all go through the real store.
test("avatar bytes and the learner's current pointer agree after failure and overlap", async t => {
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const original = { ...process.env }, schema = "avatar_" + randomUUID().replaceAll("-", "");
  const control = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await control.connect();
  await control.query("CREATE SCHEMA " + schema);
  const scoped = new URL(db);
  scoped.searchParams.set("options", "-c search_path=" + schema + " -c lock_timeout=2500");
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), STORAGE_BACKEND: "postgres",
    DATA_S3_BUCKET: "unused-local", DATA_S3_PREFIX: schema, AWS_EC2_METADATA_DISABLED: "true" });
  const objects = new Map<string, Buffer>();
  type Barrier = (() => Promise<void>) | undefined;
  let beforeWrite: Barrier, afterPut: Barrier, beforeDelete: Barrier;
  let failDelete = false, loseReply = false;
  t.mock.method(S3Client.prototype, "send", async (cmd: PutObjectCommand | GetObjectCommand | DeleteObjectsCommand) => {
    if (cmd instanceof DeleteObjectsCommand) {
      const start = beforeDelete;
      beforeDelete = undefined;
      await start?.();
      if (failDelete) return { Errors: [{ Code: "ServiceUnavailable" }] };
      for (const { Key } of cmd.input.Delete!.Objects!) objects.delete(Key!);
      if (loseReply) {
        loseReply = false;
        throw new Error("Simulated lost acknowledgement");
      }
      return {};
    }
    const key = cmd.input.Key!;
    if (cmd instanceof PutObjectCommand) {
      const hook = beforeWrite;
      beforeWrite = undefined;
      await hook?.();
      assert.ok(Buffer.isBuffer(cmd.input.Body));
      objects.set(key, Buffer.from(cmd.input.Body));
      const end = afterPut;
      afterPut = undefined;
      await end?.();
      return {};
    }
    assert.ok(cmd instanceof GetObjectCommand);
    const bytes = objects.get(key);
    if (!bytes) throw Object.assign(new Error("Missing"), { name: "NoSuchKey" });
    return { Body: { transformToByteArray: async () => bytes } };
  });
  const stamp = "2026-01-01T00:00:00Z";
  const put = (id: string, bytes: string, type: "image/png" | "image/webp" = "image/png") =>
    saveUserAvatar(id, Buffer.from(bytes), type);
  const check = async (id: string, bytes: string, contentType = "image/png") =>
    assert.deepEqual(await getUserAvatar(id), { buffer: Buffer.from(bytes), contentType });
  const stable = async () => (await query(
    "SELECT path,xmin::text AS rev FROM app_files WHERE path='learning_guide/product.json' UNION ALL " +
    "SELECT table_name||id,xmin::text FROM orm_rows WHERE table_name IN ('users','conversations') AND id IN ('peer','history') UNION ALL " +
    "SELECT 'account:'||id,xmin::text FROM auth_users WHERE id='peer' ORDER BY 1")).rows;
  try {
    await ensureSchema();
    await editProductData(data => {
      for (const id of ["peer", "write", "reject", "replace", "remove", "cleanup", "race", "inactive", "fallback", "document", "crash"]) {
        data.users.push({ id, nickname: id, role: "student", status: "active", locale: "en-GB",
          email: id + "@example.test", passwordHash: null, createdAt: stamp, emailVerifiedAt: stamp });
      }
      data.conversations.push({ id: "history", userId: "peer", courseId: "course", lessonId: null, mode: "lecture",
        updatedAt: stamp, messages: [{ role: "user", content: "x".repeat(65536), createdAt: stamp }] });
    });
    await put("peer", "unchanged");
    await t.test("one avatar does not rewrite other users, history or the product snapshot", async () => {
      const before = await stable();
      assert.deepEqual(before.map(row => row.path).sort(), [
        "account:peer", "conversationshistory", "learning_guide/product.json", "userspeer",
      ]);
      await put("write", "first");
      await check("write", "first");
      await put("write", "next");
      await check("write", "next");
      assert.equal((await query("SELECT 1 FROM avatar_upload_intents WHERE user_id='write'")).rowCount, 0,
        "publishing the pointer must consume the upload reservation");
      await removeUserAvatar("write");
      await removeUserAvatar("write");
      assert.equal(await getUserAvatar("write"), null);
      assert.deepEqual(await stable(), before);
    });
    await t.test("restart cleanup owns both indexed and unindexed PUTs that lose their process before publication", async () => {
      await put("crash", "current avatar");
      const published = await getUserById("crash");
      assert.ok(published?.avatarPath);
      const stopChild = async (indexed: boolean) => {
        const file = join(await mkdtemp(join(tmpdir(), "avatar-crash-")), "object.json");
        const task = `
          const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
          const fs = require('node:fs');
          S3Client.prototype.send = async command => {
            if (!(command instanceof PutObjectCommand)) throw Error('Unexpected fixture storage operation');
            fs.writeFileSync(process.env.AVATAR_FIXTURE_OBJECT, JSON.stringify({
              key: command.input.Key, body: Buffer.from(command.input.Body).toString('base64')
            }));
            if (process.env.AVATAR_FIXTURE_INDEXED === 'yes') return {};
            return new Promise(() => {});
          };
          const { saveUserAvatar } = require('./services/productStore.ts');
          saveUserAvatar('crash', Buffer.from('uncommitted avatar'), 'image/png')
            .catch(error => { console.error(error.message); process.exitCode = 1; });
        `;
        await control.query("BEGIN");
        let child;
        try {
          await control.query(`SELECT 1 FROM ${schema}.auth_users WHERE id='crash' FOR UPDATE`);
          child = spawn(process.execPath, ["--import", "tsx", "--require", "./scripts/register-tsconfig-paths.cjs", "--eval", task],
            { env: { ...process.env, AVATAR_FIXTURE_OBJECT: file, AVATAR_FIXTURE_INDEXED: indexed ? "yes" : "no" },
              stdio: ["ignore", "ignore", "pipe"] });
          const exited = once(child, "exit");
          const errors: string[] = [];
          child.stderr?.on("data", bytes => errors.push(String(bytes)));
          let put: { key: string; body: string } | undefined;
          let hasIndex = false;
          for (let i = 0; i < 160; i++) {
            if (child.exitCode !== null) throw new Error("Upload child exited early " + errors.join(""));
            try { put = JSON.parse(await readFile(file, "utf8")); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError)) throw error; }
            if (put) {
              hasIndex = (await query("SELECT 1 FROM app_files WHERE s3_key=$1", [put.key])).rowCount === 1;
              if (hasIndex === indexed) break;
            }
            await new Promise(resolve => setTimeout(resolve, 25));
          }
          assert.ok(put, "The child must complete the fixture PUT before it is killed");
          assert.equal(hasIndex, indexed);
          objects.set(put.key, Buffer.from(put.body, "base64"));
          const intent = (await query("SELECT key,user_id,object_key FROM avatar_upload_intents WHERE object_key=$1", [put.key])).rows[0];
          assert.equal(intent?.user_id, "crash");
          await reconcileAvatarUploads();
          assert.ok(objects.has(put.key), "A current upload must not be collected");
          child.kill("SIGKILL");
          assert.deepEqual(await exited, [null, "SIGKILL"]);
          return intent;
        } finally {
          if (child?.exitCode === null && child.signalCode === null) {
            const exited = once(child, "exit");
            child.kill("SIGKILL");
            await exited;
          }
          await control.query("ROLLBACK");
        }
      };

      for (const indexed of [false, true]) {
        const intent = await stopChild(indexed);
        const before = await stable();
        const oldVersion = async () => (await query("SELECT xmin::text AS version FROM auth_users WHERE id='crash'")).rows[0]?.version;
        const version = await oldVersion();
        assert.ok(version);
        assert.equal((await getUserById("crash"))?.avatarPath, published.avatarPath);
        await check("crash", "current avatar");
        await query(`UPDATE avatar_upload_intents SET publish_until=clock_timestamp()-interval '1 second',
          recover_after=clock_timestamp()-interval '1 second' WHERE key=$1`, [intent.key]);
        failDelete = true;
        try { await reconcileAvatarUploads(); }
        finally { failDelete = false; }
        const rejected = (await query("SELECT abandoned_at FROM avatar_upload_intents WHERE key=$1", [intent.key])).rows[0];
        assert.ok(rejected?.abandoned_at);
        assert.ok(objects.has(intent.object_key));
        // Advance the durable retry and uncertainty timestamps, without waiting.
        await query(`UPDATE avatar_upload_intents SET abandoned_at=clock_timestamp()-interval '16 minutes',
          recover_after=clock_timestamp()-interval '1 second' WHERE key=$1`, [intent.key]);
        await reconcileAvatarUploads();
        await reconcileAvatarUploads();
        assert.equal(objects.has(intent.object_key), false);
        assert.equal((await query("SELECT 1 FROM avatar_upload_intents WHERE key=$1", [intent.key])).rowCount, 0);
        assert.equal((await query("SELECT 1 FROM app_files WHERE s3_key=$1", [intent.object_key])).rowCount, 0);
        assert.deepEqual(await stable(), before);
        assert.equal(await oldVersion(), version);
        await check("crash", "current avatar");
        await check("peer", "unchanged");
      }
    });

    await t.test("a PUT that resumes after its reservation expires cannot publish", async () => {
      await put("crash", "previous crash bytes");
      const old = await getUserById("crash");
      afterPut = async () => {
        const { rowCount } = await query(`UPDATE avatar_upload_intents SET publish_until=clock_timestamp()-interval '1 second',
          recover_after=clock_timestamp()-interval '1 second' WHERE user_id='crash' AND abandoned_at IS NULL`);
        assert.equal(rowCount, 1);
        await reconcileAvatarUploads();
      };
      await assert.rejects(put("crash", "expired upload"), /no longer publishable/);
      assert.equal((await getUserById("crash"))?.avatarPath, old?.avatarPath);
      assert.equal((await query("SELECT 1 FROM avatar_upload_intents WHERE user_id='crash'")).rowCount, 0);
      assert.ok(![...objects.values()].some(bytes => bytes.toString() === "expired upload"));
      await check("crash", "previous crash bytes");
    });

    await t.test("rejected format replacement keeps the previous picture", async () => {
      await put("reject", "old");
      beforeWrite = async () => { throw new Error("upload refused"); };
      await assert.rejects(put("reject", "later", "image/webp"), /upload refused/);
      await check("reject", "old");
    });
    const rejectChange = async (id: string, write: () => Promise<unknown>) => {
      await put(id, "old");
      const before = new Set(objects.keys());
      await query("CREATE FUNCTION fail_avatar() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN " +
        "RAISE EXCEPTION 'avatar rollback'; END $$; CREATE TRIGGER fail_avatar BEFORE UPDATE ON auth_users " +
        "FOR EACH ROW EXECUTE FUNCTION fail_avatar()");
      try { await assert.rejects(write(), /avatar rollback/); }
      finally { await query("DROP TRIGGER fail_avatar ON auth_users; DROP FUNCTION fail_avatar()"); }
      await check(id, "old");
      assert.deepEqual(new Set(objects.keys()), before);
    };
    await t.test("same-format replacement rolls back without overwriting old bytes", () =>
      rejectChange("replace", () => put("replace", "other")));
    await t.test("metadata rejection cannot remove still-referenced bytes", () =>
      rejectChange("remove", () => removeUserAvatar("remove")));
    await t.test("per-key delete failure is visible and a retry cleans the file", async () => {
      await put("cleanup", "retry");
      failDelete = true;
      try { await assert.rejects(removeUserAvatar("cleanup")); }
      finally { failDelete = false; }
      await check("cleanup", "retry");
      await removeUserAvatar("cleanup");
      assert.equal(await getUserAvatar("cleanup"), null);
      assert.ok(![...objects.values()].some(buf => buf.toString() === "retry"));
    });
    await t.test("an edit during upload keeps the new profile and releases the actual displaced object", async () => {
      await put("race", "original");
      beforeWrite = async () => {
        await updateUserProfile({ userId: "race", country: "JP" });
        await put("race", "intervening", "image/webp");
      };
      await put("race", "final");
      await check("race", "final");
      assert.equal((await getUserById("race"))?.country, "JP");
      assert.ok(![...objects.values()].some(buf => ["original", "intervening"].includes(buf.toString())));
      await check("peer", "unchanged");
    });
    await t.test("a disabled account cannot attach an upload already in flight", async () => {
      beforeWrite = async () => {
        await query("UPDATE auth_users SET status='disabled' WHERE id='inactive'");
      };
      await assert.rejects(put("inactive", "denied"));
      assert.ok(!(await getUserById("inactive"))?.avatarPath);
      assert.ok(![...objects.values()].some(buf => buf.toString() === "denied"));
    });
    await t.test("missing row coverage retains the authoritative aggregate fallback", async () => {
      await query("DELETE FROM product_row_state");
      await put("fallback", "v1");
      await check("fallback", "v1");
      await query("DELETE FROM product_row_state");
      await removeUserAvatar("fallback");
      assert.equal(await getUserAvatar("fallback"), null);
      await check("peer", "unchanged");
    });
    await t.test("upload does not expose new bytes before pointer commit", async () => {
      await put("write", "published");
      let read;
      afterPut = async () => { read = await getUserAvatar("write"); };
      await put("write", "unpublished");
      assert.deepEqual(read, { buffer: Buffer.from("published"), contentType: "image/png" });
      await check("write", "unpublished");
    });
    await t.test("a late rejected cleanup cannot resurrect a superseded picture", async () => {
      await put("cleanup", "old picture");
      beforeDelete = async () => { await put("cleanup", "new picture"); };
      failDelete = true;
      try { await assert.rejects(removeUserAvatar("cleanup")); }
      finally { failDelete = false; }
      await check("cleanup", "new picture");
      assert.ok([...objects.values()].some(buf => buf.toString() === "old picture"));
      await removeUserAvatar("cleanup");
      assert.equal(await getUserAvatar("cleanup"), null);
      assert.ok(![...objects.values()].some(buf => buf.toString().endsWith(" picture")));
    });
    await t.test("lost physical delete acknowledgement leaves a retry, never a dangling pointer", async () => {
      await put("cleanup", "ack");
      loseReply = true;
      await assert.rejects(removeUserAvatar("cleanup"));
      assert.equal((await getUserById("cleanup"))?.avatarPath, null);
      await removeUserAvatar("cleanup");
      await check("peer", "unchanged");
      assert.equal(await getUserAvatar("cleanup"), null);
      assert.ok(![...objects.values()].some(buf => buf.toString() === "ack"));
    });
    await t.test("missing legacy mapping does not confer permission to delete a guessed object", async () => {
      const key = schema + "/learning_guide/avatars/write.png";
      objects.set(key, Buffer.from("not mapped"));
      await removeUserAvatar("write");
      await query("UPDATE auth_users SET extra=extra||$1::jsonb WHERE id='write'",
        [{ avatarPath: "avatars/write.png", avatarContentType: "image/png" }]);
      await removeUserAvatar("write");
      assert.equal(objects.get(key)?.toString(), "not mapped");
      assert.equal(await getUserAvatar("write"), null);
    });
    await t.test("stale retries and a different account's version cannot remove a newer avatar", async () => {
      const first = await put("write", "one");
      const old = avatarVersion(first);
      const removed = await removeUserAvatar("write", old);
      assert.equal(removed.avatarPath, null);
      const latest = await saveUserAvatar("write", Buffer.from("two"), "image/png", avatarVersion(removed));
      const peer = await getUserById("peer");
      assert.ok(peer);
      const rev = async () => (await query("SELECT xmin::text AS rev FROM auth_users WHERE id='write'")).rows;
      const before = await rev(), keys = new Set(objects.keys());
      await assert.rejects(removeUserAvatar("write", old), AvatarChanged);
      await assert.rejects(removeUserAvatar("write", avatarVersion(peer)), AvatarChanged);
      await assert.rejects(saveUserAvatar("write", Buffer.from("stale"), "image/png", old), AvatarChanged);
      assert.deepEqual(await rev(), before);
      assert.deepEqual(new Set(objects.keys()), keys);
      await check("write", "two");
      assert.equal(avatarVersion((await getUserById("write"))!), avatarVersion(latest));
      await check("peer", "unchanged");
    });
    await t.test("the version is checked again in the committing transaction after a slow upload", async () => {
      const before = await getUserById("write");
      assert.ok(before);
      beforeWrite = async () => { await put("write", "winner"); };
      await assert.rejects(saveUserAvatar("write", Buffer.from("lost"), "image/png", avatarVersion(before)), AvatarChanged);
      await check("write", "winner");
      assert.ok(![...objects.values()].some(buf => buf.toString() === "lost"));
    });
    await t.test("failed PUT indexing plus failed cleanup is retried on the next change", async () => {
      await query("CREATE FUNCTION fail_index() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN " +
        "RAISE EXCEPTION 'avatar indexing failed'; END $$; CREATE TRIGGER fail_index BEFORE INSERT ON app_files " +
        "FOR EACH ROW WHEN (NEW.path LIKE 'learning_guide/avatars/%') EXECUTE FUNCTION fail_index()");
      failDelete = true;
      try { await assert.rejects(put("cleanup", "orphan"), /avatar indexing failed/); }
      finally {
        failDelete = false;
        await query("DROP TRIGGER fail_index ON app_files; DROP FUNCTION fail_index()");
      }
      assert.equal(await getUserAvatar("cleanup"), null);
      assert.ok([...objects.values()].some(buf => buf.toString() === "orphan"));
      await removeUserAvatar("cleanup");
      assert.ok(![...objects.values()].some(buf => buf.toString() === "orphan"));
    });
    await t.test("profile and avatar routes reject an old tab and read back the actual retry state", async () => {
      installNextHeadersMock();
      const { DELETE: deleteAvatar, GET: readAvatar, POST: uploadAvatar } = await import("@/app/api/my-learning/avatar/route");
      const { GET: readProfile, PATCH: saveProfile } = await import("@/app/api/me/profile/route");
      const { SESSION_COOKIE } = await import("@/services/productAuth");
      const write = await getUserById("write");
      assert.ok(write);
      const initialVersion = avatarVersion(write);
      const endpoint = "http://localhost/api/my-learning/avatar";
      const writer = await createSession("write"), peer = await createSession("peer");
      try {
        setCookie(SESSION_COOKIE, peer.token);
        const stale = await saveProfile(new Request("http://localhost/api/me/profile", { method: "PATCH",
          headers: { "Content-Type": "application/json", "X-LG-Expected-User": "write" },
          body: JSON.stringify({ nickname: "Wrong Learner" }) }));
        assert.equal(stale.status, 403);
        const staleDelete = await deleteAvatar(new Request(endpoint, { method: "DELETE", headers: { "X-Avatar-Version": initialVersion } }));
        assert.equal(staleDelete.status, 409);
        await check("peer", "unchanged");

        setCookie(SESSION_COOKIE, writer.token);
        const form = new FormData();
        form.set("file", new File(["via route"], "picture.png", { type: "image/png" }));
        const uploaded = await uploadAvatar(new Request(endpoint, { method: "POST", body: form,
          headers: { "X-Avatar-Version": initialVersion } }));
        const version = uploaded.headers.get("X-Avatar-Version");
        assert.equal(uploaded.status, 200);
        assert.ok(version && version !== initialVersion);
        assert.equal(await (await readAvatar()).text(), "via route");
        assert.equal((await (await readProfile()).json()).user.nickname, write.nickname);

        loseReply = true;
        const removal = await deleteAvatar(new Request(endpoint, { method: "DELETE", headers: { "X-Avatar-Version": version } }));
        const empty = removal.headers.get("X-Avatar-Version");
        assert.equal(removal.status, 503);
        assert.ok(empty && empty !== version);
        assert.deepEqual(await removal.json(), { ok: false, removed: true, cleanupPending: true, error: "Avatar removed. File cleanup pending." });
        assert.equal((await readAvatar()).status, 404);
        assert.equal((await deleteAvatar(new Request(endpoint, { method: "DELETE", headers: { "X-Avatar-Version": empty } }))).status, 200);
        assert.equal((await readAvatar()).status, 404);
      } finally { clearCookies(); }
    });
    await t.test("a document overriding user rows never loses the file it references", async () => {
      await put("document", "legacy");
      await query("SELECT auth_export_legacy()");
      const users = (await ensureProductData()).users;
      await query("INSERT INTO orm_rows(table_name,id,payload) VALUES('doc:users','override',$1::jsonb)", [JSON.stringify(users)]);
      try {
        await query("INSERT INTO orm_rows(table_name,id,payload) VALUES('doc:users','duplicate',$1::jsonb)", [JSON.stringify(users)]);
        await assert.rejects(removeUserAvatar("document"));
        await assert.rejects(put("document", "invisible", "image/webp"));
        await check("document", "legacy");
        await query("DELETE FROM orm_rows WHERE table_name='doc:users' AND id='duplicate'");
        await put("document", "updated", "image/webp");
        await check("document", "updated", "image/webp");
        await removeUserAvatar("document");
        assert.equal(await getUserAvatar("document"), null);
        await check("peer", "unchanged");
      } finally { await query("DELETE FROM orm_rows WHERE table_name='doc:users'"); }
    });
  } finally {
    await getPool().end();
    await control.query("DROP SCHEMA " + schema + " CASCADE");
    await control.end();
    process.env = original;
  }
});
