import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { uploadCourseMedia } from "@/services/courseMedia";
import { confirmEmailBinding, createCourseForOperator, issueEmailBinding, saveCourseDraftForOperator, setCourseStatus } from "@/services/productStore";
import { Client, type PoolClient } from "pg";
import { editProductData, readPersistedProductSnapshot, readProductData } from "@/repositories/productRepository";
import { deleteSession, getUserBySessionToken } from "@/services/loginSessions";
import { hashToken } from "@/services/productIdentity";
import { ormFromProductData } from "@/services/migrationOrm";
import { ensureSchema, getPool, postgresSsl, query } from "@/services/persistence/db";

test("a product write reads and commits with one available pool connection", async t => {
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const original = { ...process.env };
  const schema = "one_connection_" + randomUUID().replaceAll("-", "");
  const admin = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await admin.connect();
  await admin.query("CREATE SCHEMA " + schema);
  const scoped = new URL(db);
  scoped.searchParams.set("options", "-c search_path=" + schema);
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), DATA_S3_BUCKET: "unused-local", STORAGE_BACKEND: "postgres", PORTAL_COURSE_SOURCE: "store" });
  const pool = getPool();
  const held: PoolClient[] = [];
  try {
    await ensureSchema();
    // Keep the application pool unchanged. Independent borrowers leave room
    // for a single transaction, including its initial read and all overlays.
    while (held.length < pool.options.max - 1) held.push(await pool.connect());
    const user = {
      id: "student", email: null, passwordHash: null, nickname: "initial", locale: "en-GB",
      role: "student", status: "active", emailVerifiedAt: null, createdAt: new Date().toISOString()
    } as const;
    await editProductData(data => { data.users.push(user); });
    assert.equal((await readProductData()).users.find(u => u.id === user.id)?.nickname, "initial");

    await query(
      "INSERT INTO orm_rows(table_name,id,payload) VALUES ('users',$1,$2) " +
      "ON CONFLICT (table_name,id) DO UPDATE SET payload=EXCLUDED.payload",
      [user.id, JSON.stringify({ ...user, nickname: "from ORM" })]
    );
    await query("INSERT INTO app_files(path,storage,content) VALUES ('learning_guide/orm/note.txt','db','legacy')");
    await assert.rejects(editProductData(data => {
      const student = data.users.find(u => u.id === user.id)!;
      assert.equal(student.nickname, "from ORM");
      student.nickname = "must roll back";
      throw new Error("command rejected");
    }), /command rejected/);
    await editProductData(data => {
      const student = data.users.find(u => u.id === user.id)!;
      assert.equal(student.nickname, "from ORM");
      assert.equal(ormFromProductData(data).files.readText("note.txt"), "legacy");
      student.nickname = "committed";
    });
    assert.equal((await readProductData()).users.find(u => u.id === user.id)?.nickname, "committed");

    await t.test("email binding checks independent history before merging", async () => {
      const target = { ...user, id: "target", email: "target@example.test", emailVerifiedAt: user.createdAt };
      await editProductData(data => {
        data.users.push(target);
        data.accounts.push({ id: "social", provider: "wechat", providerSubject: "source", userId: user.id, createdAt: user.createdAt });
      });
      const { token } = await issueEmailBinding(user.id, target.email);
      const confirm = () => confirmEmailBinding(token, { confirmed: true });
      await query(`INSERT INTO study_groups(id,title,course_id,about,host_user_id,status,created_at,updated_at)
        VALUES ('history','Group','course','About',$1,'active',now(),now())`, [user.id]);
      await assert.rejects(confirm(), { message: "source_has_history" });
      const blocked = await readProductData();
      assert.equal(blocked.emailBindingTokens.find(row => row.userId === user.id)?.usedAt, null);
      assert.equal(blocked.accounts.find(row => row.id === "social")?.userId, user.id);
      await query("DELETE FROM study_groups WHERE id='history'");
      assert.equal((await confirm()).merged, true);
      const merged = await readProductData();
      assert.equal(merged.accounts.find(row => row.id === "social")?.userId, target.id);
      assert.equal(merged.users.find(row => row.id === user.id)?.mergedIntoUserId, target.id);
    });

    await t.test("a local course checks its stored cover on both save and publication", async media => {
      // Only the object transport is in memory. The media index, permissions,
      // container parsing, transaction and final read all use the real paths.
      const objects = new Map<string, Buffer>();
      media.mock.method(S3Client.prototype, "send", async (command: PutObjectCommand | HeadObjectCommand | GetObjectCommand) => {
        const key = command.input.Key!;
        if (command instanceof PutObjectCommand) {
          assert.ok(Buffer.isBuffer(command.input.Body));
          objects.set(key, command.input.Body);
          return {};
        }
        const bytes = objects.get(key);
        assert.ok(bytes);
        if (command instanceof HeadObjectCommand) return { ContentLength: bytes.length };
        const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(command.input.Range!)!.map(Number);
        return { $metadata: { httpStatusCode: 206 }, Body: Readable.from([bytes.subarray(start, end + 1)]),
          ContentLength: end - start + 1, ContentRange: `bytes ${start}-${end}/${bytes.length}` };
      });
      const teacher = { ...user, id: "teacher", role: "teacher" } as const;
      await editProductData(data => { data.users.push(teacher); });
      const course = await createCourseForOperator({ title: "One connection" }, teacher.id);
      const image = await uploadCourseMedia(teacher, course.id, {
        name: "cover.png", type: "image/png", bytes: readFileSync("public/courses/modeling-life/lesson1-exhibit-2-s.png")
      }, "course-cover");
      const draft = { expectedUpdatedAt: course.updatedAt, title: course.title, description: "", cover: image.url,
        sections: [{ id: "new-section", title: "Section", lessons: [
          { id: "new-lesson", title: "Lesson", body: "Content", durationMinutes: 5, isPublic: false }
        ] }] };
      const save = (cover: string) => saveCourseDraftForOperator(teacher.id, course.id, { ...draft, cover });
      const saved = await save(image.url);
      assert.equal(saved.cover, image.url);
      // Break each index independently. An intact cover must not hide an
      // unavailable image in the lesson, or allow a partial draft update.
      const inline = await uploadCourseMedia(teacher, course.id, {
        name: "lesson.png", type: "image/png", bytes: readFileSync("public/courses/modeling-life/lesson1-exhibit-2-s.png")
      }, "content-image");
      const section = saved.sections[0];
      const revise = () => saveCourseDraftForOperator(teacher.id, course.id, {
        ...draft, expectedUpdatedAt: saved.updatedAt, title: "Revised",
        sections: [{ ...section, lessons: [{ ...section.lessons[0], contents: [{
          id: "illustration", title: "Illustration", type: "text", mode: "lecture", nodes: [],
          html: `<p>Revised content</p><img src="${inline.url}">`
        }] }] }]
      });
      const readCourse = async () => (await readProductData()).courses.find(c => c.id === course.id);
      const originalDraft = await readCourse();
      const setIndex = async (id: string, present: boolean) => {
        const path = `course_media/${course.id}/${id}.bin`;
        const key = [...objects.keys()].find(k => k.endsWith(path));
        assert.ok(key);
        assert.equal((await query("UPDATE app_files SET s3_key = $1 WHERE path = $2", [present ? key : null, path])).rowCount, 1);
      };
      for (const asset of [image, inline]) {
        await setIndex(asset.id, false);
        await assert.rejects(revise(), { code: "invalid" });
        assert.deepEqual(await readCourse(), originalDraft);
        await setIndex(asset.id, true);
      }
      const revised = await revise();
      assert.notEqual(revised.updatedAt, saved.updatedAt);
      assert.equal((await readCourse())?.title, "Revised");
      assert.ok(revised.sections[0].lessons[0].contents?.[0].html?.includes(inline.url));

      const publish = () => setCourseStatus(course.id, "published", teacher.id, revised.updatedAt);
      await setIndex(image.id, false);
      await assert.rejects(publish(), { code: "invalid" });
      assert.equal((await readProductData()).courses.find(c => c.id === course.id)?.status, "draft");
      await setIndex(image.id, true);
      assert.equal((await publish()).status, "published");
    });

    await t.test("a failed snapshot read releases the only free connection", async () => {
      const path = "learning_guide/product.json";
      const saved = (await query("SELECT content FROM app_files WHERE path=$1", [path])).rows[0].content;
      await query("UPDATE app_files SET content='{' WHERE path=$1", [path]);
      try {
        for (const reader of [readProductData, readPersistedProductSnapshot]) {
          await assert.rejects(reader(), /Stored product snapshot is unreadable/);
          assert.equal(pool.idleCount, 1);
        }
      } finally {
        await query("UPDATE app_files SET content=$1 WHERE path=$2", [saved, path]);
      }
    });

    // One pool slot for the reader, one for a real aggregate writer.
    held.pop()!.release();
    for (const reader of [readProductData, readPersistedProductSnapshot]) {
      await t.test(reader.name + " cannot restore a revoked login during snapshot compaction", async () => {
        const token = randomUUID(), id = randomUUID();
        const owner = { ...user, id: randomUUID(), email: id + "@example.test", emailVerifiedAt: user.createdAt };
        await editProductData(data => {
          data.users.push(owner);
          data.sessions.push({ id, tokenHash: hashToken(token), userId: owner.id,
            createdAt: user.createdAt, expiresAt: "2099-01-01T00:00:00.000Z" });
        });
        assert.equal((await getUserBySessionToken(token, true))?.id, owner.id);
        await deleteSession(token);
        assert.equal(await getUserBySessionToken(token, true), null);
        const base = await query("SELECT content FROM app_files WHERE path = 'learning_guide/product.json'");
        assert.ok(base.rows[0].content.includes(id), "the pre-compaction file still contains this session");

        let pending: ReturnType<typeof readProductData> | undefined;
        try {
          await editProductData(async (data, read) => {
            assert.ok(read);
            assert.ok(!data.sessions.some(row => row.id === id));
            // The writer has loaded the revocation. Pause the reader on the
            // migration ledger after it has read the older product file.
            await read("LOCK TABLE data_migrations IN ACCESS EXCLUSIVE MODE");
            pending = reader();
            const deadline = Date.now() + 5000;
            while (!(await read(`SELECT EXISTS(SELECT FROM pg_locks
              WHERE relation='data_migrations'::regclass AND NOT granted AND mode='AccessShareLock') AS waiting`)).rows[0].waiting) {
              assert.ok(Date.now() < deadline, "the concurrent reader did not reach the migration ledger");
              await new Promise(resolve => setTimeout(resolve, 10));
            }
            // Committing a full save now compacts the file and removes the
            // revocation row together. Neither snapshot includes the login.
          });
          assert.ok(pending);
          assert.ok(!(await pending).sessions.some(row => row.id === id), "a mixed snapshot restored a revoked login");
          assert.equal(await getUserBySessionToken(token, true), null);
        } finally {
          await pending?.catch(() => undefined);
        }
      });
    }
  } finally {
    for (const client of held) client.release();
    await pool.end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
    process.env = original;
  }
});
