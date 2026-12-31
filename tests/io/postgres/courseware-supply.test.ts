import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { Client } from "pg";
import type { CoursewareReference, TutorCoursewareEvent } from "@/contracts/courseware";
import type { ProductUser } from "@/contracts/product";
import { editProductData } from "@/repositories/productRepository";
import { createSession } from "@/services/loginSessions";
import { getPool, postgresSsl } from "@/services/persistence/db";
import { getProductCourse } from "@/services/productStore";
import { COURSE_ID, PREVIEW_LP } from "../../unit/helpers/my-learning";
import { clearCookies, installNextHeadersMock, SESSION_COOKIE, setCookie } from "../harness";

const portal = "http://portal.test";
const admin = "http://admin.test";
const agent = "http://agent.test";
const at = "2026-01-01T00:00:00Z";
const learner = (id: string): ProductUser => ({
  id, email: id + "@example.test", nickname: id, status: "active", role: "student",
  locale: "en-GB", createdAt: at, emailVerifiedAt: at, passwordHash: null,
});

test("real courseware and Tutor handlers isolate unsupported, corrupt and recovered interactive supply", async t => {
  const url = process.env.DATABASE_URL;
  assert.ok(url, "a private PostgreSQL database is required");
  const schema = "courseware_supply_" + randomUUID().replaceAll("-", "");
  const scoped = new URL(url);
  scoped.searchParams.set("options", "-c search_path=" + schema);
  const db = new Client({ connectionString: url, ssl: postgresSsl(url) });
  await db.connect();
  const env = process.env;
  t.after(async () => {
    clearCookies();
    await getPool().end();
    await db.end();
    process.env = env;
  });
  process.env = { ...env, DATABASE_URL: scoped.toString(), STORAGE_BACKEND: "postgres", DATA_S3_BUCKET: "unused-local",
    PORTAL_COURSE_SOURCE: "store", TUTOR_FEEDBACK_BACKOFFICE_URL: admin, KS_TUTOR_BASE_URL: agent,
    KS_TUTOR_API_KEY: "synthetic-service", SESSION_SECRET: "synthetic-ticket" };
  await db.query("CREATE SCHEMA " + schema + "; SET search_path TO " + schema);
  installNextHeadersMock();

  const { GET } = await import("@/app/api/courseware/route");
  const { GET: fileGet } = await import("@/app/api/courseware/files/[token]/[...path]/route");
  const { POST: previewPost } = await import("@/app/api/study/preview/route");
  const { POST: tutorPost } = await import("@/app/api/ai-tutor/route");
  const { lessonSupplements } = await import("@/services/lessonSupplements");
  const bytes = await readFile(new URL("../../fixtures/courseware/slider.html", import.meta.url), "utf8");
  const manifest = JSON.parse(bytes.match(/<script id="courseware-manifest" type="application\/json">([\s\S]*?)<\/script>/)![1]) as CoursewareReference["manifest"];
  const reference = {
    id: "slider-reference", releaseId: "source-publication", versionId: "source-version", coursewareId: "slider",
    label: "V1", recommend: true, scope: "lesson", position: "after", guide: "Observe the values",
    inputs: { initialSharks: 30 }, manifest,
  } satisfies CoursewareReference;
  const damaged = { ...reference, id: "damaged-reference", manifest: { ...manifest, teachingNotes: null } };

  const owner = learner("supply-owner"), visitor = learner("supply-preview");
  await editProductData(data => {
    data.users.push(owner, visitor);
    data.entitlements.push({
      id: "supply-grant", userId: owner.id, courseId: COURSE_ID, scope: "course", scopeId: COURSE_ID,
      state: "active", source: "purchase", validTo: "2099-01-01T00:00:00Z",
    });
  });
  const signedIn = await createSession(owner.id);
  const previewOnly = await createSession(visitor.id);
  const course = await getProductCourse(COURSE_ID);
  assert.ok(course);

  const upstreamPaths: string[] = [];
  const contexts: string[] = [];
  let listing: () => Response = () => new Response(null, { status: 404 });
  let assetAvailable = false;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const target = new URL(String(input));
    if (target.origin === admin) {
      upstreamPaths.push(target.pathname);
      assert.equal(init?.cache, "no-store");
      assert.equal(new Headers(init?.headers).get("X-API-Key"), "synthetic-service");
      const path = "/api/portal/v1/courseware/" + course.slug + "/" + PREVIEW_LP;
      if (target.pathname === path) return listing();
      assert.equal(target.pathname, path + "/" + reference.releaseId + "/" + reference.id + "/files/index.html");
      return assetAvailable ? new Response(bytes, { headers: { "Content-Type": "text/html; charset=utf-8" } })
        : new Response(null, { status: 503 });
    }
    assert.equal(target.origin, agent);
    if (target.pathname === "/api/user/ai-tutors") {
      return Response.json({ data: [{ externalId: COURSE_ID, courseRef: { source: "legacy", key: COURSE_ID },
        available: true, online: true }] });
    }
    assert.equal(target.pathname, "/api/user/ai/chat-stream");
    const turn = JSON.parse(String(init?.body)) as { coursewareContext?: string };
    contexts.push(turn.coursewareContext ?? "");
    const delta = turn.coursewareContext
      ? 'Try the experiment. <courseware>{"referenceId":"slider-reference"}</courseware>'
      : "Continue reading.";
    return new Response('data: ' + JSON.stringify({ delta }) + '\n\ndata: {"done":true}\n\n');
  });

  const request = (path: string, token: string, body?: object) => new Request(portal + path, {
    method: body ? "POST" : "GET",
    headers: { Cookie: SESSION_COOKIE + "=" + token, Origin: portal, "Content-Type": "application/json", Accept: "application/x-ndjson" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const referenceUrl = (id: string) => "/api/courseware?" + new URLSearchParams({
    courseId: COURSE_ID, lessonId: PREVIEW_LP, referenceId: id, releaseId: reference.releaseId,
  });
  const opens = (id = reference.id, token = signedIn.token) => GET(request(referenceUrl(id), token));
  const snapshot = async () => (await db.query(`
    SELECT
      (SELECT json_agg(json_build_array(path, xmin::text) ORDER BY path) FROM app_files) AS files,
      (SELECT json_agg(json_build_array(table_name, id, payload, xmin::text) ORDER BY table_name, id) FROM orm_rows) AS rows
  `)).rows[0];
  const before = await snapshot();
  setCookie(SESSION_COOKIE, previewOnly.token);
  try {
    assert.equal((await opens(reference.id, previewOnly.token)).status, 403);
    assert.equal(lessonSupplements(course, PREVIEW_LP, false).courseware, undefined);
    const result = await previewPost(request("/api/study/preview", previewOnly.token, {
      courseId: COURSE_ID, lessonId: PREVIEW_LP, event: "open",
    }));
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { record: null });
  } finally {
    clearCookies();
  }
  assert.deepEqual(upstreamPaths, []);
  assert.deepEqual(await snapshot(), before);

  assert.equal((await opens()).status, 503);
  listing = () => Response.json({ data: [] });
  assert.equal((await opens()).status, 404);
  listing = () => Response.json({ data: [null, damaged] });
  assert.equal((await opens(damaged.id)).status, 503);
  assert.deepEqual(await lessonSupplements(course, PREVIEW_LP, true).courseware, []);
  assert.deepEqual(await snapshot(), before);

  async function tutor(message: string) {
    const reply = await tutorPost(request("/api/ai-tutor", signedIn.token, { courseId: COURSE_ID, lessonId: PREVIEW_LP, message }));
    assert.equal(reply.status, 200);
    return (await reply.text()).trim().split("\n").map(line => JSON.parse(line) as TutorCoursewareEvent);
  }
  const degraded = await tutor("Read with the optional experiment unavailable.");
  assert.ok(degraded.some(event => "delta" in event && event.delta === "Continue reading."));
  assert.ok(degraded.every(event => !("courseware" in event)));
  assert.equal(contexts[0], "");

  listing = () => Response.json({ data: [null, damaged, reference] });
  assert.deepEqual(await lessonSupplements(course, PREVIEW_LP, true).courseware, [reference]);
  const missing = await opens(damaged.id);
  assert.equal(missing.status, 404);
  assert.equal(Object.hasOwn(await missing.json(), "url"), false);
  const opened = await opens();
  assert.equal(opened.status, 200);
  const { url: frame } = (await opened.json()) as { url: string };
  const token = frame.split("/")[4];
  assert.ok(token);
  const asset = () => fileGet(request(frame, signedIn.token), { params: Promise.resolve({ token, path: [manifest.entry] }) });
  assert.equal((await asset()).status, 503);
  assetAvailable = true;
  const recovered = await asset();
  assert.equal(recovered.status, 200);
  assert.match(recovered.headers.get("Cache-Control") ?? "", /no-store/);
  assert.equal(await recovered.text(), bytes);

  const refreshed = await tutor("Show the recovered experiment.");
  const cards = refreshed.flatMap(event => "courseware" in event ? [event.courseware] : []);
  assert.deepEqual(cards.map(card => card.reference), [reference]);
  assert.deepEqual(JSON.parse(contexts[1]).candidates.map((item: { referenceId: string }) => item.referenceId), [reference.id]);
  const { rows: [stored] } = await db.query(`
    SELECT
      (SELECT count(*)::int FROM orm_rows WHERE table_name IN ('studyRecords','studyEvents')) AS progress,
      (SELECT count(*)::int FROM orm_rows WHERE table_name='conversations' AND payload->>'userId'=$1) AS owner_threads,
      (SELECT count(*)::int FROM orm_rows WHERE table_name='conversations' AND payload->>'userId'=$2) AS visitor_threads
  `, [owner.id, visitor.id]);
  assert.deepEqual(stored, { progress: 0, owner_threads: 1, visitor_threads: 0 });
  t.diagnostic("missing API vs empty list, corrupt sibling, real fixture byte retry, Tutor fallback and preview physical isolation");
});
