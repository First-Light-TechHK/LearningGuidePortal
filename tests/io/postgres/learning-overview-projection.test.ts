import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { NextRequest } from "next/server";
import { Client } from "pg";
import type { ProductCourse } from "@/contracts/product";
import { GET } from "@/app/api/my-learning/overview/route";
import { readDeliveredLearningView } from "@/repositories/learnerReads";
import { editProductData } from "@/repositories/productRepository";
import { ensureSchema, getPool, postgresSsl, query } from "@/services/persistence/db";
import { currentProductUser, SESSION_COOKIE } from "@/services/productAuth";
import { createSession, getLearningDashboard, publicUser } from "@/services/productStore";

// Count decoded row data at the actual pool boundary, independent of statement names.
// These byte counts are comparable within this fixture, not network measurements.
async function measure<T>(read: () => Promise<T>) {
  const pool = getPool(), execute = pool.query;
  let bytes = 0;
  Object.assign(pool, { async query(...args: unknown[]) {
    const result = await Reflect.apply(execute, this, args);
    bytes += Buffer.byteLength(JSON.stringify(result.rows));
    return result;
  } });
  try {
    const value = await read();
    return { value, bytes };
  } finally {
    pool.query = execute;
  }
}

test("overview skips unrelated display data without losing course identities or learner history", async t => {
  const url = process.env.DATABASE_URL!;
  const db = new Client({ connectionString: url, ssl: postgresSsl(url) });
  const schema = "learning_cards_" + randomUUID().replaceAll("-", "");
  const scoped = new URL(url);
  scoped.searchParams.set("options", "-c search_path=" + schema + " -c lock_timeout=1500");
  const original = { ...process.env };
  await db.connect();
  await db.query("CREATE SCHEMA " + schema);
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), STORAGE_BACKEND: "postgres",
    DATA_S3_BUCKET: "fixture-only", PORTAL_COURSE_SOURCE: "admin", COURSE_SYNC_SOURCE: "fixture" });
  t.after(async () => {
    await getPool().end();
    await db.end();
    process.env = original;
  });
  await ensureSchema();
  const at = "2025-01-01T00:00:00.000Z";
  await editProductData(data => {
    const [sample] = data.courses;
    data.courses = Array.from({ length: 100 }, (_, n) => ({
      ...sample, id: "c" + n, slug: n === 21 ? "c20" : "c" + n,
      origin: n === 20 || n === 22 ? undefined : "admin",
      adminCourseId: "mirror-" + n, adminDetailSyncedAt: at, adminHidden: n === 0 || n === 9,
      status: n === 21 || n === 23 ? "archived" : "published",
      adminConflictedId: n === 23 ? "c22" : undefined, adminCatalogueUnavailable: n === 19,
      category: n === 7 ? "Science" : n === 8 ? "Society" : n === 9 ? "Chinese Humanities" : "European Humanities",
      categoryUnmapped: n === 8, title: "Course " + n,
      titlesByLanguage: { "zh-CN": "课程" + n, "en-GB": "Course " + n },
      thumbnailPath: "/thumb/" + n, cover: "/cover/" + n,
    }));
    for (const id of ["a", "b"]) {
      data.users.push({ id, email: id + "@example.test", nickname: id, role: "student", status: "active",
        locale: "en-GB", passwordHash: null, emailVerifiedAt: at, createdAt: at });
      data.studyRecords.push({ id: "record-" + id, courseId: id === "a" ? "c99" : "c50", userId: id,
        startedAt: at, updatedAt: at, currentLessonId: sample.sections[0].lessons[0].id,
        accessContext: "entitled", totalSeconds: 33, progress: 0, completedAt: null });
    }
    data.users.push({ ...data.users.find(user => user.id === "b")!, id: "all", email: "all@example.test" });
    for (const { id } of data.courses) {
      data.studyRecords.push({ ...data.studyRecords.find(record => record.id === "record-b")!,
        id: "all-" + id, courseId: id, userId: "all" });
    }
    const event = { userId: "a", lessonId: sample.sections[0].lessons[0].id, event: "open", seconds: 0, createdAt: at } as const;
    data.studyEvents.push({ ...event, id: "event", clientEventId: "first", courseId: "c0", accessContext: "entitled" },
      { ...event, id: "preview", clientEventId: "second", courseId: "c6", accessContext: "preview" });
    const grant = { userId: "a", state: "active", source: "purchase", validTo: "2099-01-01T00:00:00Z" } as const;
    for (const courseId of ["c0", "c99", "c1", "c19", "c20", "c22"]) {
      data.entitlements.push({ ...grant, id: courseId, courseId });
    }
    for (const scopeId of ["Science", "Society", "Chinese Humanities"]) {
      data.entitlements.push({ ...grant, id: scopeId, scope: "category", scopeId, courseId: "*" });
    }
    data.entitlements.push({ ...grant, userId: "b", id: "peer", courseId: "c50" });
  });
  const tokens = { a: (await createSession("a")).token, b: (await createSession("b")).token };
  await query("INSERT INTO course_delivery_origin(source,ready) VALUES ('fixture',true)");
  const request = (id: "a" | "b", locale: string) => new NextRequest("http://localhost/api/my-learning/overview?locale=" + locale,
    { headers: { cookie: SESSION_COOKIE + "=" + tokens[id] } });

  const guest = await GET(new NextRequest("http://localhost/api/my-learning/overview?locale=invalid"));
  assert.equal(guest.status, 401);
  assert.equal((await GET(request("a", "invalid"))).status, 400);

  await t.test("only unstudied display fields are omitted and all identity rows stay ordered", async () => {
    const compact = await readDeliveredLearningView("a", "fixture", false, true);
    const cards = await readDeliveredLearningView("a", "fixture", true);
    assert.ok(compact && cards);
    assert.equal(compact.courses.length, 100);
    assert.deepEqual(compact.courses.map(c => c.id), cards.courses.map(c => c.id));
    assert.equal(cards.courses.find(c => c.id === "c50")?.cover, "/cover/50");
    for (const [index, course] of compact.courses.entries()) {
      const originalCourse: ProductCourse = cards.courses[index];
      if (course.id === "c99" || course.id === "c0") {
        assert.deepEqual(course, originalCourse);
        assert.ok(course.sections.length);
      } else {
        const expected: Partial<ProductCourse> = { ...originalCourse };
        for (const field of ["title", "titlesByLanguage", "cover", "thumbnailPath"] as const) delete expected[field];
        assert.deepEqual(course, expected);
      }
    }
    assert.equal(await readDeliveredLearningView("a", "another-source", false, true), undefined);
  });

  for (const id of ["a", "b"] as const) {
    await t.test("full dashboard and API agree for learner " + id, async () => {
      const locale = id === "a" ? "zh-CN" : "en-GB";
      const full = await measure(async () => {
        const user = await currentProductUser(request(id, locale));
        assert.ok(user);
        const { courses, overview } = await getLearningDashboard(user.id, locale);
        const unrelated = courses.find(course => course.id === "c1");
        assert.equal(unrelated?.cover, "/cover/1");
        assert.equal(unrelated?.titlesByLanguage?.["zh-CN"], "课程1");
        return { ok: true, user: publicUser(user), overview };
      });
      const api = await measure(async () => {
        const response = await GET(request(id, locale));
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("cache-control"), "private, no-store");
        assert.equal(response.headers.get("vary"), "Cookie");
        return response.json();
      });
      if (id === "b") assert.equal(api.value.overview.courses[0]?.courseTitle, "Course 50");
      assert.deepEqual(api.value, JSON.parse(JSON.stringify(full.value)));
      assert.deepEqual(full.value.overview.courses.map(c => c.courseId), id === "a" ? ["c99", "c0"] : ["c50"]);
      assert.deepEqual(full.value.overview.entitlements.map(g => g.id), id === "a" ? ["c0", "c99", "c1", "Science"] : ["peer"]);
      t.diagnostic("100 courses, decoded JSON bytes for dashboard and API: " + full.bytes + " / " + api.bytes);
      assert.ok(api.bytes > 0 && api.bytes < full.bytes, "API should read less than the full dashboard");
    });
  }
  await t.test("direct access keeps its own targets and history without reading unrelated course cards", async () => {
    const read = async () => {
      const view = await readDeliveredLearningView("b", "fixture", false, true);
      assert.ok(view);
      const full = await getLearningDashboard("b", "zh-CN");
      assert.equal(full.courses.some(course => course.id === "c1"), true);
      const api = await GET(request("b", "zh-CN"));
      assert.equal(api.status, 200);
      assert.deepEqual((await api.json()).overview, JSON.parse(JSON.stringify(full.overview)));
      return { ids: view.courses.map(course => course.id), grants: full.overview.entitlements.map(g => g.id) };
    };
    const target = (scopeId: string) => query(`UPDATE orm_rows SET payload=payload ||
      jsonb_build_object('scope','course','scopeId',$1::text) WHERE table_name='entitlements' AND id='peer'`, [scopeId]);
    // Alias conflicts and tombstones remain authoritative for a local grant.
    for (const id of ["c20", "c22", "c19", "missing"]) {
      await target(id);
      assert.deepEqual((await read()).grants, []);
    }
    // A directly granted hidden course has no history. The earlier course still
    // has history after the grant moved. Neither may be dropped.
    await target("c9");
    const direct = await read();
    assert.deepEqual(direct.grants, ["peer"]);
    assert.deepEqual(direct.ids, ["c9", "c50"]);
    await query(`UPDATE orm_rows SET payload=payload - 'scope' - 'scopeId' WHERE table_name='entitlements' AND id='peer'`);
  });

  await t.test("a learner with all 100 histories keeps every edition in order and the dashboard result", async () => {
    const view = await readDeliveredLearningView("all", "fixture", false, true);
    assert.ok(view);
    assert.deepEqual(view.courses.map(course => course.id), Array.from({ length: 100 }, (_, n) => "c" + n));
    assert.ok(view.courses.every(course => course.sections.length > 0));
    const { token } = await createSession("all");
    const full = await getLearningDashboard("all", "en-GB");
    const response = await GET(new NextRequest("http://localhost/api/my-learning/overview?locale=en-GB",
      { headers: { cookie: SESSION_COOKIE + "=" + token } }));
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).overview, JSON.parse(JSON.stringify(full.overview)));
    assert.equal(full.overview.courses.some(course => ["c19", "c20", "c22"].includes(course.courseId)), false);
  });
  await query(`UPDATE orm_rows SET payload=payload || '{"state":"revoked"}'::jsonb WHERE table_name='entitlements' AND id='c0'`);
  assert.deepEqual((await (await GET(request("a", "en-GB"))).json()).overview.courses.map((c: { courseId: string }) => c.courseId), ["c99"]);
  await query("UPDATE course_delivery_origin SET ready=false");
  assert.deepEqual((await (await GET(request("a", "zh-CN"))).json()).overview.courses, []);

  await t.test("changing a stored course key invalidates the compact read", async () => {
    await query("UPDATE course_delivery_origin SET ready=true");
    assert.ok(await readDeliveredLearningView("b", "fixture", false, true));
    // A non-managed legacy row can shadow another course. Reuse the original fallback.
    await query("UPDATE orm_rows SET id='old-key-20' WHERE table_name='courses' AND id='c20'");
    assert.equal(await readDeliveredLearningView("b", "fixture", false, true), undefined);
    const full = (await getLearningDashboard("b", "en-GB")).overview;
    const api = await GET(request("b", "en-GB"));
    assert.equal(api.status, 200);
    assert.deepEqual((await api.json()).overview, JSON.parse(JSON.stringify(full)));
  });
});
