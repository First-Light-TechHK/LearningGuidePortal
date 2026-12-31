import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { NextRequest } from "next/server";
import { Client } from "pg";
import * as bookmarks from "@/app/api/study/bookmarks/route";
import { GET as overview } from "@/app/api/my-learning/route";
import { insertAccount } from "@/repositories/accountRows";
import { editProductData } from "@/repositories/productRepository";
import { createSession, deleteSession } from "@/services/loginSessions";
import { getOverviewDisplay } from "@/services/overviewDisplay";
import { ensureSchema, getPool, postgresSsl } from "@/services/persistence/db";
import { SESSION_COOKIE } from "@/services/productAuth";
import { defaultData } from "@/services/productDefaults";
import { readLessonSession } from "@/services/productStore";

test("a relational-only account resumes the right course after signing out, and revoked access hides the checkpoint", async () => {
  const url = process.env.DATABASE_URL;
  assert.ok(url);
  const schema = "resume_" + randomUUID().replaceAll("-", "");
  const beforeEnv = { ...process.env };
  const control = new Client({ connectionString: url, ssl: postgresSsl(url) });
  await control.connect();
  await control.query("CREATE SCHEMA " + schema);
  const local = new URL(url);
  local.searchParams.set("options", "-c search_path=" + schema + " -c lock_timeout=1500");
  Object.assign(process.env, { DATABASE_URL: local.toString(), DATA_S3_BUCKET: "unused-local",
    STORAGE_BACKEND: "postgres", PORTAL_COURSE_SOURCE: "store" });
  try {
    await ensureSchema();
    const reference = defaultData().courses[0];
    const courses = ["alpha", "beta"].map(id => ({ ...reference, id, slug: id, title: id, defaultContentLanguage: "en-GB" }));
    const lesson = reference.sections[0].lessons[1];
    const at = "2025-01-01T00:00:00.000Z";
    await editProductData(data => {
      data.courses = courses;
      for (const userId of ["fresh", "other"]) {
        for (const { id } of courses) data.entitlements.push({
          id: userId + "-" + id, userId, courseId: id, scope: "course", scopeId: id, state: "active",
          source: "purchase", validTo: "2099-01-01T00:00:00.000Z",
        });
      }
    });
    const writer = await getPool().connect();
    try {
      for (const id of ["fresh", "other"]) {
        assert.equal(await insertAccount(writer, { id, nickname: id, role: "student", status: "active", locale: "en-GB",
          email: id + "@example.test", emailVerifiedAt: at, passwordHash: null, createdAt: at }), true);
      }
    } finally {
      writer.release();
    }
    const snapshot = await control.query(`SELECT content::jsonb->'users' AS users, xmin::text AS xmin FROM ${schema}.app_files
      WHERE path='learning_guide/product.json'`);
    assert.equal(snapshot.rows[0].users.some((user: { id: string }) => ["fresh", "other"].includes(user.id)), false);
    const request = (token: string, path: string, body?: unknown, expectedUser = "fresh") => new NextRequest("http://localhost" + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { cookie: SESSION_COOKIE + "=" + token, origin: "http://localhost", "content-type": "application/json",
        "X-LG-Expected-User": expectedUser },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const routeFor = (course: string, language = "zh-CN") => "/api/study/bookmarks?courseId=" + course + "&language=" + language;
    const read = (token: string, course: string, language?: string) => bookmarks.GET(request(token, routeFor(course, language)));
    const stored = async () => (await control.query(`SELECT payload->>'courseId' AS course,
      payload #> ARRAY['lessonBookmarksByLanguage','en-GB',$1,'text'] AS checkpoint, xmin::text AS version
      FROM ${schema}.orm_rows WHERE table_name='studyRecords' AND payload->>'userId'='fresh' ORDER BY 1`, [lesson.id])).rows;

    // The normal session, write and display paths must succeed even when
    // another connection prevents access to the product document.
    await control.query("BEGIN");
    try {
      await control.query(`LOCK TABLE ${schema}.app_files IN ACCESS EXCLUSIVE MODE`);
      const first = (await createSession("fresh")).token;
      for (const [courseId, textOffset] of [["alpha", 7], ["beta", 19]] as const) {
        const initial = await read(first, courseId);
        assert.equal(initial.status, 200);
        const versions = (await initial.json()).data.versions;
        const payload = { courseId, lessonId: lesson.id, contentVersion: versions[lesson.id].text,
          mode: "text", language: "zh-CN", contentId: null, paragraphId: "body:paragraph:0",
          textOffset, expectedRevision: 0, expectedLessonRevision: 0, clientEventId: "save-" + courseId };
        const save = await bookmarks.POST(request(first, "/api/study/bookmarks", payload));
        assert.equal(save.status, 200);
        const result = (await save.json()).data;
        assert.equal(result.revision, 1);
        assert.equal(result.language, "en-GB");
        assert.equal(result.textOffset, textOffset);
        const before = await stored();
        assert.deepEqual(await (await bookmarks.POST(request(first, "/api/study/bookmarks", payload))).json(), { ok: true, data: result });
        const conflict = await bookmarks.POST(request(first, "/api/study/bookmarks", { ...payload, textOffset: textOffset + 1 }));
        assert.equal(conflict.status, 409);
        assert.equal((await conflict.json()).error, "event_conflict");
        assert.deepEqual(await stored(), before);
      }
      assert.deepEqual((await stored()).map(row => [row.course, row.checkpoint.textOffset]), [["alpha", 7], ["beta", 19]]);
      await deleteSession(first);
      const reopened = (await createSession("fresh")).token;
      assert.equal((await read(first, "alpha")).status, 401);
      const otherToken = (await createSession("other")).token;
      assert.equal((await read(otherToken, "alpha")).status, 403);
      const other = await bookmarks.GET(request(otherToken, routeFor("alpha"), undefined, "other"));
      assert.equal(other.status, 200);
      assert.deepEqual((await other.json()).data.bookmarks, {});

      const card = (await getOverviewDisplay("fresh", "fresh", "zh-CN")).courses.find(item => item.courseId === "beta");
      assert.equal(card?.action, "resume");
      assert.equal(card?.href, "/zh-CN/account/learn/beta?lessonId=" + encodeURIComponent(lesson.id));
      const apiResponse = await overview(request(reopened, "/api/my-learning?locale=zh-CN"));
      assert.equal(apiResponse.status, 200);
      const cards = (await apiResponse.json()).overview.courses;
      assert.deepEqual(cards.map((item: { courseId: string }) => item.courseId).sort(), ["alpha", "beta"]);
      const ssr = await readLessonSession("beta", "fresh", "zh-CN", lesson.id);
      assert.equal(ssr.status, "available");
      assert.equal(ssr.status === "available" && ssr.entitled, true);
      assert.equal(ssr.status === "available" && ssr.bookmarkSnapshot?.bookmarks[lesson.id].text?.textOffset, 19);
      assert.equal((await (await read(reopened, "alpha", "en-GB")).json()).data.bookmarks[lesson.id].text.textOffset, 7);

      const beforeRevoke = await stored();
      await control.query("COMMIT");
      await control.query(`UPDATE ${schema}.orm_rows SET payload=jsonb_set(payload,'{state}','"revoked"')
        WHERE table_name='entitlements' AND id='fresh-beta'`);
      await control.query("BEGIN");
      await control.query(`LOCK TABLE ${schema}.app_files IN ACCESS EXCLUSIVE MODE`);
      assert.equal((await read(reopened, "beta")).status, 403);
      const refused = await bookmarks.POST(request(reopened, "/api/study/bookmarks", {
        courseId: "beta", lessonId: lesson.id, contentVersion: beforeRevoke[1].checkpoint.contentVersion, mode: "text",
        language: "zh-CN", contentId: null, paragraphId: "body:paragraph:0", textOffset: 20, expectedRevision: 1,
        expectedLessonRevision: 1, clientEventId: "revoked",
      }));
      assert.equal(refused.status, 403);
      const denied = await readLessonSession("beta", "fresh", "zh-CN", lesson.id);
      assert.equal(denied.status === "available" && denied.entitled, false);
      assert.equal(denied.status === "available" && denied.bookmarkSnapshot, undefined);
      assert.equal((await getOverviewDisplay("fresh", "fresh", "zh-CN")).courses.find(item => item.courseId === "beta")?.bookmark, null);
      assert.equal((await read(reopened, "alpha")).status, 200);
      assert.deepEqual(await stored(), beforeRevoke);
      await control.query("COMMIT");
    } catch (error) {
      await control.query("ROLLBACK");
      throw error;
    }
    const final = await control.query(`SELECT xmin::text FROM ${schema}.app_files WHERE path='learning_guide/product.json'`);
    assert.equal(final.rows[0].xmin, snapshot.rows[0].xmin);
  } finally {
    await getPool().end();
    await control.query("DROP SCHEMA " + schema + " CASCADE");
    await control.end();
    process.env = beforeEnv;
  }
});
