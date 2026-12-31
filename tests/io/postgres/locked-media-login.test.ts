import assert from "node:assert/strict";
import { randomUUID, scryptSync } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { ensureSchema, getPool, postgresSsl } from "@/services/persistence/db";

// Exercise both real route handlers. Only the upstream catalogue and video
// transport are simulated. A session stub would hide an aggregate login read.
test("login and a paid Admin video range do not depend on the locked product file", async t => {
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const schema = "video_login_" + randomUUID().replaceAll("-", "");
  const control = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await control.connect();
  const prior = { ...process.env };
  t.after(async () => {
    try {
      await getPool().end();
      await control.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    } finally {
      await control.end();
      process.env = prior;
    }
  });
  await control.query("CREATE SCHEMA " + schema + "; SET search_path TO " + schema);
  const scoped = new URL(db);
  scoped.searchParams.set("options", "-c search_path=" + schema + " -c lock_timeout=1800");
  const origin = "http://localhost:3100", base = "http://127.0.0.1:39888";
  const credential = randomUUID(), password = randomUUID();
  Object.assign(process.env, {
    DATABASE_URL: scoped.toString(), STORAGE_BACKEND: "postgres", DATA_S3_BUCKET: "unused-local",
    APP_ENV: "DEV", PORTAL_COURSE_SOURCE: "admin", ADMIN_PORTAL_BASE_URL: base,
    ADMIN_PORTAL_API_TOKEN: credential, NEXT_PUBLIC_APP_URL: origin, SESSION_SECRET: randomUUID(),
  });
  await ensureSchema();
  const adminId = randomUUID(), assetId = "video-private";
  const url = "/api/portal/v1/media/" + adminId + "/assets/" + assetId;
  const detail = {
    id: adminId, publishedVersionId: "fixture-v1", slug: "locked-video", title: "Video access",
    category: "Science", defaultContentLanguage: "en-GB", sections: [{
      id: "all", title: "Lessons", lessons: [
        { id: "first", title: "First", durationSeconds: 600, isPublic: true, contents: [
          { id: "intro", type: "video", mode: "lecture", url: url + "-free", nodes: [] }] },
        { id: "second", title: "Second", durationSeconds: 600, isPublic: false, contents: [
          { id: "movie", type: "video", mode: "lecture", url, nodes: [] }] },
      ],
    }],
  };
  const payload = Buffer.alloc(275, 73);
  const calls: string[] = [];
  let wholeHead = true;
  t.mock.method(globalThis, "fetch", async (input: string | URL, init: RequestInit = {}) => {
    const target = new URL(String(input));
    assert.equal(target.origin, base);
    assert.equal(new Headers(init.headers).get("x-api-key"), credential);
    if (target.pathname.endsWith("/courses")) return Response.json({ success: true, data: [detail] });
    if (target.pathname.endsWith("/courses/" + adminId)) return Response.json({ success: true, data: detail });
    assert.equal(target.pathname, url);
    assert.equal(target.searchParams.get("publishedVersion"), detail.publishedVersionId);
    assert.equal(new Headers(init.headers).get("range"), "bytes=137-411");
    calls.push(init.method ?? "GET");
    // The current catalogue ignores Range on HEAD. Also exercise transparent
    // forwarding of a partial HEAD from a range-aware upstream.
    if (init.method === "HEAD" && wholeHead) return new Response(null, { status: 200, headers: {
      "Content-Type": "video/webm", "Content-Length": "999", "Accept-Ranges": "bytes",
      "X-LG-Published-Version": detail.publishedVersionId,
    } });
    return new Response(init.method === "HEAD" ? null : payload, { status: 206, headers: {
      "Content-Type": "video/webm", "Content-Length": "275", "Content-Range": "bytes 137-411/999",
      "Accept-Ranges": "bytes", "X-LG-Published-Version": detail.publishedVersionId,
    } });
  });
  const store = await import("@/services/productStore");
  const { POST } = await import("@/app/api/auth/login/route");
  const media = await import("@/app/api/admin-course-media/[courseId]/assets/[assetId]/route");
  await store.listPublishedCourses();
  const course = await store.getProductCourse(detail.slug);
  assert.ok(course && course.adminPublishedVersionId === detail.publishedVersionId);
  const createdAt = "2025-01-01T00:00:00.000Z";
  await store.editProductData(data => {
    for (const id of ["owner", "peer"]) {
      const salt = randomUUID();
      data.users.push({ id, email: id + "@example.test", nickname: id, status: "active", locale: "en-GB", role: "student",
        passwordHash: ["scrypt", salt, scryptSync(password, salt, 64).toString("hex")].join("$"), emailVerifiedAt: createdAt, createdAt });
    }
    data.entitlements.push({ id: "video-grant", userId: "owner", courseId: course.id, scope: "course", scopeId: course.id,
      state: "active", source: "purchase", validTo: "2099-01-01T00:00:00.000Z" });
  });
  async function login(id: string) {
    const res = await POST(new Request(origin + "/api/auth/login", { method: "POST",
      headers: { "content-type": "application/json", origin, "user-agent": "Mozilla/5.0 Chrome/131.0" },
      body: JSON.stringify({ email: id + "@example.test", password }),
    }));
    assert.equal(res.status, 200);
    const cookie = res.headers.get("set-cookie");
    assert.ok(cookie && cookie.startsWith("learning_guide_session=") && /HttpOnly/i.test(cookie));
    return cookie.split(";")[0];
  }
  async function range(cookie: string, method: "GET" | "HEAD", expected: number) {
    const request = new Request(origin + "/api/admin-course-media/" + adminId + "/assets/" + assetId,
      { method, headers: { cookie, range: "bytes=137-411" } });
    const res = await media[method](request, { params: Promise.resolve({ courseId: adminId, assetId }) });
    assert.equal(res.status, expected);
    assert.equal(res.headers.get("cache-control"), "private, no-store");
    if (expected === 206) assert.equal(res.headers.get("content-range"), "bytes 137-411/999");
    return res;
  }
  const peer = await login("peer");
  let cookie: string, opened: Response;
  await control.query("BEGIN; LOCK TABLE app_files IN ACCESS EXCLUSIVE MODE");
  try {
    cookie = await login("owner");
    const head = await range(cookie, "HEAD", 200);
    assert.equal(head.headers.get("content-length"), "999");
    assert.equal(head.headers.get("content-range"), null);
    assert.equal((await head.arrayBuffer()).byteLength, 0);
    wholeHead = false;
    assert.equal((await (await range(cookie, "HEAD", 206)).arrayBuffer()).byteLength, 0);
    opened = await range(cookie, "GET", 206);
    assert.equal((await (await range(peer, "GET", 403)).arrayBuffer()).byteLength, 0);
    assert.deepEqual(calls, ["HEAD", "HEAD", "GET"]);
  } finally {
    await control.query("ROLLBACK");
  }
  await store.editProductData(data => { data.entitlements.find(grant => grant.id === "video-grant")!.state = "revoked"; });
  assert.deepEqual(Buffer.from(await opened.arrayBuffer()), payload);
  assert.equal((await (await range(cookie, "GET", 403)).arrayBuffer()).byteLength, 0);
  assert.deepEqual(calls, ["HEAD", "HEAD", "GET"]);
});
