import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { NextRequest } from "next/server";
import { Client } from "pg";
import { POST } from "@/app/api/study/events/route";
import type { StudyProgressInput } from "@/contracts/knowledge-progress";
import type { ProductCourse, ProductStudyEvent, ProductStudyRecord } from "@/contracts/product";
import { editProductData } from "@/repositories/productRepository";
import { createSession } from "@/services/loginSessions";
import { ensureSchema, getPool, postgresSsl } from "@/services/persistence/db";
import { SESSION_COOKIE } from "@/services/productAuth";
import { defaultData } from "@/services/productDefaults";
import { getCourseCompletion, readLessonSession } from "@/services/productStore";

const alpha = "study-alpha";
const beta = "study-beta";
const a = "study-a";
const b = "study-b";
const denied = "study-denied";
const first = "lesson-one";
const second = "lesson-two";
const at = "2025-01-01T00:00:00Z";

function fixtures() {
  const template = defaultData().courses[0];
  const section = template.sections[0];
  return [alpha, beta].map(id => ({
    ...template, id, slug: id, defaultContentLanguage: "en-GB",
    sections: [{ ...section, lessons: [first, second].map(lessonId => ({
      ...section.lessons[0], id: lessonId, body: "", mediaByLanguage: undefined,
      contents: ["start", "end"].map(point => ({
        id: `${lessonId}-${point}`, title: point, type: "text" as const, mode: "lecture" as const,
        html: "<p>Local synthetic study content.</p>", nodes: [],
      })),
    })) }],
  } satisfies ProductCourse));
}

function command(courseId: string, lessonId: string, clientEventId: string, extras?: Partial<StudyProgressInput>): StudyProgressInput {
  return { courseId, lessonId, clientEventId, event: "open", learningMode: "text",
    contentId: lessonId + "-start", contentLanguage: "en-GB", seconds: 0, ...extras };
}

test("the study event route persists and replays only the authorized course rows", async t => {
  const url = process.env.DATABASE_URL;
  assert.ok(url);
  const schema = "study_event_" + randomUUID().replaceAll("-", "");
  const control = new Client({ connectionString: url, ssl: postgresSsl(url) });
  await control.connect();
  const originalEnv = { ...process.env };
  const scoped = new URL(url);
  scoped.searchParams.set("options", "-c search_path=" + schema);
  let poolStarted = false;
  let snapshotOffline = false;
  try {
    await control.query("CREATE SCHEMA " + schema);
    Object.assign(process.env, { DATABASE_URL: scoped.toString(), DATA_S3_BUCKET: "unused-local",
      STORAGE_BACKEND: "postgres", PORTAL_COURSE_SOURCE: "store" });
    poolStarted = true;
    await ensureSchema();
    const courses = fixtures();
    await editProductData(data => {
      data.courses = courses;
      for (const userId of [a, b, denied]) data.users.push({
        id: userId, email: userId + "@example.test", emailVerifiedAt: at, createdAt: at,
        passwordHash: null, nickname: userId, locale: "en-GB", role: "student", status: "active",
      });
      for (const userId of [a, b]) for (const courseId of [alpha, beta]) data.entitlements.push({
        id: userId + "-" + courseId, userId, courseId, scope: "course", scopeId: courseId,
        source: "purchase", state: "active", validTo: "2099-01-01T00:00:00Z",
      });
      data.conversations.push({ id: "unrelated", userId: b, courseId: beta, lessonId: first,
        mode: "lecture", messages: [], updatedAt: at });
    });
    const [tokenA, tokenB, tokenDenied] = await Promise.all([a, b, denied].map(userId =>
      createSession(userId).then(session => session.token)));
    const send = (token: string | null, owner: string | null, body: StudyProgressInput & { userId?: string }) =>
      POST(new NextRequest("http://localhost/api/study/events", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(token ? { cookie: SESSION_COOKIE + "=" + token } : {}),
          ...(owner === null ? {} : { "X-LG-Expected-User": encodeURIComponent(owner) }) },
        body: JSON.stringify(body),
      }));
    const storedRecord = async (userId: string, courseId: string) => (await control.query<{
      payload: ProductStudyRecord; xmin: string;
    }>(`SELECT payload,xmin::text FROM ${schema}.orm_rows
      WHERE table_name='studyRecords' AND payload->>'userId'=$1 AND payload->>'courseId'=$2`, [userId, courseId])).rows[0];
    const events = async (userId: string, courseId: string) => (await control.query<{ payload: ProductStudyEvent }>(
      `SELECT payload FROM ${schema}.orm_rows WHERE table_name='studyEvents'
        AND payload->>'userId'=$1 AND payload->>'courseId'=$2 ORDER BY study_position, id COLLATE "C"`, [userId, courseId],
    )).rows.map(row => row.payload);
    const versions = async () => (await control.query(`SELECT table_name,id,xmin::text FROM ${schema}.orm_rows ORDER BY 1,2`)).rows;
    const unrelated = async () => {
      const rows = await control.query(`SELECT table_name,id,xmin::text,payload FROM ${schema}.orm_rows
        WHERE table_name NOT IN ('studyRecords','studyEvents') ORDER BY 1,2`);
      const accounts = await control.query(`SELECT id,xmin::text FROM ${schema}.auth_users ORDER BY 1`);
      return { rows: rows.rows, accounts: accounts.rows };
    };
    const marker = async () => (await control.query(`SELECT xmin::text,ordered_rows,auth_ready FROM ${schema}.product_row_state`)).rows[0];
    const beforeMarker = await marker();
    assert.equal(beforeMarker.ordered_rows, true);
    assert.equal(beforeMarker.auth_ready, true);
    const beforeUnrelated = await unrelated();
    await control.query(`ALTER TABLE ${schema}.app_files RENAME TO unavailable_app_files`);
    snapshotOffline = true;
    const snapshot = async () => (await control.query(`SELECT xmin::text FROM ${schema}.unavailable_app_files
      WHERE path='learning_guide/product.json'`)).rows[0].xmin;
    const beforeSnapshot = await snapshot();

    const done = command(alpha, first, "complete-once", { event: "complete", seconds: 17, completeLesson: true });
    await t.test("session owns the event and rejected requests keep every row version", async () => {
      const before = await versions();
      assert.equal((await send(null, a, done)).status, 401);
      for (const owner of [a, ""]) {
        const stale = await send(tokenB, owner, done);
        assert.equal(stale.status, 403);
        assert.equal((await stale.json()).error, "account_changed");
      }
      assert.equal((await send(tokenDenied, denied, done)).status, 403);
      assert.deepEqual(await versions(), before);
    });

    await t.test("a real completion resolves the final point, replays without writes and remains complete after a late repeat", async () => {
      const firstReply = await send(tokenA, a, { ...done, userId: b });
      assert.equal(firstReply.status, 200, await firstReply.clone().text());
      const firstStored = await storedRecord(a, alpha);
      assert.equal(firstStored.payload.totalSeconds, 17);
      assert.equal(firstStored.payload.knowledgePositions?.text?.contentId, first + "-end");
      assert.equal(await storedRecord(b, alpha), undefined);

      const beforeReplay = await versions();
      const retry = await send(tokenA, a, { ...done, seconds: 89 });
      assert.equal(retry.status, 200);
      assert.deepEqual((await retry.json()).record, firstStored.payload);
      assert.deepEqual(await versions(), beforeReplay);

      assert.equal((await send(tokenA, a, command(alpha, first, "resume-after-complete", { event: "text_progress" }))).status, 200);
      assert.equal((await send(tokenA, null, command(beta, second, "switch-course"))).status, 200);
      const newCourse = await storedRecord(a, beta);
      assert.equal(newCourse.payload.currentLessonId, second);
      const late = await send(tokenA, a, { ...done, clientEventId: "late-complete", seconds: 99 });
      assert.equal(late.status, 200);
      assert.equal((await storedRecord(a, alpha)).payload.totalSeconds, 17);
      assert.deepEqual(await storedRecord(a, beta), newCourse);
      assert.deepEqual((await events(a, alpha)).filter(event => event.event === "complete")
        .map(event => [event.clientEventId, event.seconds]), [["complete-once", 17], ["late-complete", 0]]);
      assert.deepEqual((await events(a, beta)).map(event => event.clientEventId), ["switch-course"]);
    });

    await t.test("concurrent first deliveries share one receipt across courses and keep the same key independent per learner", async () => {
      const matches = (await Promise.all([alpha, beta].map(courseId =>
        send(tokenA, a, command(courseId, second, "parallel-receipt"))))).map(reply => reply.status);
      assert.deepEqual(matches, [200, 200]);
      assert.equal([...(await events(a, alpha)), ...(await events(a, beta))]
        .filter(event => event.clientEventId === "parallel-receipt").length, 1);
      const other = await send(tokenB, b, command(beta, second, "parallel-receipt"));
      assert.equal(other.status, 200);
      assert.deepEqual((await events(b, beta)).map(event => event.clientEventId), ["parallel-receipt"]);
    });

    await t.test("a failed event insert rolls back the course record and leaves unrelated rows and aggregate untouched", async () => {
      await control.query(`ALTER TABLE ${schema}.orm_rows ADD CONSTRAINT fail_synthetic_event
        CHECK (table_name <> 'studyEvents' OR payload->>'clientEventId' IS DISTINCT FROM 'write-failure')`);
      const before = await versions();
      const failed = await send(tokenA, a, command(alpha, second, "write-failure", { event: "complete", seconds: 9 }));
      assert.equal(failed.status, 400);
      assert.match((await failed.json()).error, /fail_synthetic_event/);
      assert.deepEqual(await versions(), before);
      assert.deepEqual(await unrelated(), beforeUnrelated);
      assert.deepEqual(await marker(), beforeMarker);
      assert.equal(await snapshot(), beforeSnapshot);
    });

    await t.test("an event suppressed without a database error cannot commit the progress update", async () => {
      await control.query(`CREATE FUNCTION ${schema}.skip_event() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RETURN NULL; END $$;
        CREATE TRIGGER skip_event BEFORE INSERT ON ${schema}.orm_rows FOR EACH ROW
        WHEN (NEW.table_name='studyEvents' AND NEW.payload->>'clientEventId'='suppressed-event')
        EXECUTE FUNCTION ${schema}.skip_event()`);
      const before = await versions();
      const failed = await send(tokenA, a, command(alpha, second, "suppressed-event", { event: "text_progress", seconds: 9 }));
      assert.equal(failed.status, 400);
      assert.deepEqual(await versions(), before);
    });

    await control.query(`ALTER TABLE ${schema}.unavailable_app_files RENAME TO app_files`);
    snapshotOffline = false;
    await t.test("the existing lesson session reads back completion for just the original course", async () => {
      const older = await readLessonSession(alpha, a, "en-GB", first);
      const current = await readLessonSession(beta, a, "en-GB", second);
      assert.equal(older.status, "available");
      assert.equal(current.status, "available");
      assert.ok(older.status === "available" && current.status === "available");
      assert.deepEqual(older.completion, { completedLessonIds: [first],
        completedContentIds: [first + "-start", first + "-end"] });
      assert.deepEqual(current.completion, { completedLessonIds: [], completedContentIds: [] });
      assert.deepEqual(await getCourseCompletion(a, courses[0], "en-GB"), older.completion);
    });
  } finally {
    if (snapshotOffline) await control.query(`ALTER TABLE ${schema}.unavailable_app_files RENAME TO app_files`);
    if (poolStarted) await getPool().end();
    if (process.env.STUDY_EVENT_KEEP_FIXTURE !== "1") await control.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await control.end();
    process.env = originalEnv;
  }
});
