import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { GET, PUT } from "@/app/api/courses/[courseId]/lessons/[lessonId]/assessments/[kind]/route";
import { toProductCourseSummary } from "@/lib/adminCourseAdapter";
import { expectedUserHeaders } from "@/lib/expectedUser";
import { editProductData, persistDataMigrations } from "@/repositories/productRepository";
import { getPool } from "@/services/persistence/db";
import * as store from "@/services/productStore";
import { SESSION_COOKIE } from "../harness";
import { verifiedUser } from "../../unit/helpers/my-learning";

test("assessment reads scope course and grants, then recheck rights after live Admin detail", async t => {
  const database = process.env.DATABASE_URL;
  assert.ok(database);
  const schema = "m15_course_access_" + randomUUID().replaceAll("-", "");
  const scoped = new URL(database);
  scoped.searchParams.set("options", `-c search_path=${schema} -c lock_timeout=2000`);
  const setup = new Client({ connectionString: database });
  await setup.connect();
  try { await setup.query(`CREATE SCHEMA ${schema}`); }
  finally { await setup.end(); }
  Object.assign(process.env, {
    DATABASE_URL: scoped.toString(), APP_ENV: "DEV", STORAGE_BACKEND: "postgres",
    PORTAL_COURSE_SOURCE: "store", DATA_S3_BUCKET: "unused-local", EMAIL_VERIFICATION_REQUIRED: "0",
    SESSION_SECRET: "test-session-secret-with-at-least-32-characters",
    ADMIN_PORTAL_BASE_URL: "https://assessment-admin.invalid", ADMIN_PORTAL_API_TOKEN: "fixture",
  });
  const audit = new Client({ connectionString: scoped.toString() });
  await audit.connect();
  t.after(async () => {
    await audit.end();
    await getPool().end();
  });
  const learner = await verifiedUser(store, "m15-access-owner@example.test");
  const peer = await verifiedUser(store, "m15-access-peer@example.test");
  const learnerToken = (await store.createSession(learner.id)).token;
  const peerToken = (await store.createSession(peer.id)).token;
  await persistDataMigrations();
  const localId = "modeling-life", localSlug = "synthetic-store-assessment", localLesson = "modeling-life-lesson-2";
  const summary = { id: "remote-assessment-course", slug: "synthetic-admin-assessment", title: "Admin fixture",
    category: "Science", publishedVersionId: "v1", lessonCount: 1 };
  const mirror = toProductCourseSummary(summary, "2020-01-01T00:00:00Z");
  const adminLesson = "remote-lesson";
  const grant = { userId: learner.id, state: "active", scope: "course", source: "purchase", validTo: "2099-01-01T00:00:00Z" } as const;
  await editProductData(data => {
    const local = data.courses.find(row => row.id === localId);
    assert.ok(local);
    local.slug = localSlug;
    data.courses.push(mirror);
    data.entitlements.push(
      { ...grant, id: "store-grant", courseId: localId, scopeId: localId },
      { ...grant, id: "admin-grant", courseId: mirror.id, scopeId: mirror.id },
      { ...grant, id: "peer-grant", userId: peer.id, courseId: mirror.id, scopeId: mirror.id },
    );
  });

  const pool = getPool(), query = pool.query.bind(pool);
  const statements: string[] = [];
  t.mock.method(pool, "query", (...args: [string | { text: string }, ...unknown[]]) => {
    const [sql] = args;
    statements.push(typeof sql === "string" ? sql : sql.text);
    return Reflect.apply(query, pool, args);
  });
  const reads = () => statements.filter(sql => sql.includes("WITH candidates AS MATERIALIZED")).length;
  const attempts = async () => (await audit.query(`SELECT *, xmin::text AS row_commit FROM lesson_assessments
    ORDER BY user_id, course_id, lesson_id, kind`)).rows;

  let version = "v1", beforeAdminResponse: (() => Promise<void>) | undefined;
  const adminCalls: string[] = [];
  const questions = [{ id: "first", prompt: "One?", referenceAnswer: "One." }, { id: "second", prompt: "Two?", referenceAnswer: "Two." }];
  t.mock.method(globalThis, "fetch", async (input: string | URL) => {
    const url = new URL(input);
    assert.equal(url.origin, "https://assessment-admin.invalid");
    assert.equal(url.pathname, `/api/portal/v1/courses/${summary.id}`);
    adminCalls.push(url.pathname);
    await beforeAdminResponse?.();
    return Response.json({ success: true, data: {
      ...summary, publishedVersionId: version,
      sections: [{ id: "section", title: "Section", lessons: [{ id: adminLesson, title: "Quiz", isPublic: true,
        durationSeconds: 60, assessmentByLanguage: { "en-GB": { knowledge: version === "v1" ? questions : [...questions].reverse() } } }] }],
    } });
  });

  async function quiz(courseId: string, lessonId: string, status: number, body?: unknown, token = learnerToken) {
    const context = { params: Promise.resolve({ courseId, lessonId, kind: "knowledge" }) };
    const request = new Request(`http://localhost/api/courses/${courseId}/lessons/${lessonId}/assessments/knowledge`, {
      method: body ? "PUT" : "GET",
      headers: { origin: "http://localhost", host: "localhost", "content-type": "application/json",
        cookie: `${SESSION_COOKIE}=${token}`, ...expectedUserHeaders(learner.id) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const response = await (body ? PUT : GET)(request, context);
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  }

  await audit.query("BEGIN");
  try {
    // Any compatibility aggregate read hits the locked file and fails within lock_timeout.
    await audit.query("LOCK TABLE app_files IN ACCESS EXCLUSIVE MODE");
    assert.match((await quiz(localSlug, localLesson, 200)).knowledgeRevision, /^[0-9a-f]{64}$/);
    assert.equal(reads(), 1);
    assert.equal(adminCalls.length, 0);
    t.diagnostic("Store quiz GET used one scoped course/grant statement with app_files locked and no Admin fetch.");

    process.env.PORTAL_COURSE_SOURCE = "admin";
    let before = reads();
    const first = await quiz(summary.slug, adminLesson, 200);
    assert.equal(first.definition.knowledge[0].id, "first");
    assert.equal(reads() - before, 2);
    assert.equal(adminCalls.length, 1);
    t.diagnostic("Admin quiz GET made one detail call between two scoped course/grant statements with app_files locked.");
    const draft = { expectedVersion: 0, clientEventId: randomUUID(), knowledgeRevision: first.knowledgeRevision,
      attempt: { kind: "knowledge", phase: "answer", index: 0,
        responses: [{ answer: "Persisted original draft", rating: null }, { answer: "", rating: null }] } };
    await quiz(mirror.id, adminLesson, 200, draft);
    const original = await attempts();
    assert.equal(original.length, 1);
    assert.equal(original[0].user_id, learner.id);
    assert.equal(original[0].last_event_id, draft.clientEventId);
    assert.deepEqual(original[0].record.attempt, draft.attempt);

    version = "v2";
    const second = await quiz(mirror.id, adminLesson, 200);
    assert.equal(second.definition.knowledge[0].id, "second");
    assert.notEqual(second.knowledgeRevision, first.knowledgeRevision);
    const stale = { ...draft, expectedVersion: 1, clientEventId: randomUUID() };
    assert.equal((await quiz(mirror.id, adminLesson, 409, stale)).code, "ASSESSMENT_SOURCE_CHANGED");

    const fresh = { ...stale, knowledgeRevision: second.knowledgeRevision };
    const fetches = adminCalls.length;
    before = reads();
    const switched = await quiz(mirror.id, adminLesson, 403, fresh, peerToken);
    assert.equal(switched.code, "account_changed");
    assert.equal(switched.data, undefined);
    assert.equal(reads() - before, 0);
    assert.equal(adminCalls.length, fetches);

    beforeAdminResponse = async () => {
      const change = await query("UPDATE orm_rows SET payload=jsonb_set(payload,'{state}','\"revoked\"') WHERE table_name='entitlements' AND id='admin-grant'");
      assert.equal(change.rowCount, 1);
    };
    assert.equal((await quiz(mirror.id, adminLesson, 403, fresh)).code, "ASSESSMENT_FORBIDDEN");
    assert.equal(adminCalls.length, fetches + 1);
    assert.deepEqual((await audit.query(`SELECT id, payload->>'state' AS state FROM orm_rows
      WHERE table_name='entitlements' ORDER BY id`)).rows,
    [{ id: "admin-grant", state: "revoked" }, { id: "peer-grant", state: "active" }, { id: "store-grant", state: "active" }]);
    assert.deepEqual(await attempts(), original, "revision, account and in-flight revocation denials cannot rewrite the original row");
    t.diagnostic("New Admin edition rejected the old quiz revision. Account switch stopped before course access. In-flight revocation rejected the fresh write, leaving answer and xmin unchanged.");
  } finally {
    await audit.query("ROLLBACK");
  }
});
