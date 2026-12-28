import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import type { Socket } from "node:net";
import test from "node:test";
import { Client } from "pg";
import type { ProductUser } from "@/contracts/product";
import { toProductCourseDetail } from "@/lib/adminCourseAdapter";
import { editProductData } from "@/repositories/productRepository";
import { resetAdminCatalogueForTests } from "@/services/adminCatalogue";
import { proxyAdminCourseMedia } from "@/services/adminCourseMedia";
import { ensureSchema, getPool, postgresSsl, query } from "@/services/persistence/db";

test("Admin media reads the current grant and course without transferring unrelated histories", async t => {
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const env = { ...process.env }, fetch = globalThis.fetch;
  const schema = "media_" + randomUUID().replaceAll("-", "");
  const admin = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await admin.connect();
  await admin.query("CREATE SCHEMA " + schema);
  const scoped = new URL(db);
  scoped.searchParams.set("options", "-c search_path=" + schema + " -c lock_timeout=1500");
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), DATA_S3_BUCKET: "unused-local",
    STORAGE_BACKEND: "postgres", PORTAL_COURSE_SOURCE: "admin", ADMIN_PORTAL_BASE_URL: "https://projection.invalid",
    ADMIN_PORTAL_API_TOKEN: "fixture", ADMIN_PORTAL_CACHE_TTL_SECONDS: "0" });
  const sockets = new Set<Socket>(), connections = channel("net.client.socket");
  const track = (event: unknown) => {
    const { socket } = event as { socket: Socket };
    socket.once("connect", () => { if (!socket.remoteAddress) sockets.add(socket); });
  };
  const received = () => [...sockets].reduce((n, socket) => n + socket.bytesRead, 0);
  connections.subscribe(track);
  try {
    await ensureSchema();
    const at = "2025-01-01T00:00:00Z", until = "2099-01-01T00:00:00Z";
    const user: ProductUser = { id: "viewer", nickname: "viewer", email: null, passwordHash: null,
      createdAt: at, locale: "en-GB", role: "student", status: "active", emailVerifiedAt: null };
    const other = { ...user, id: "other" };
    const upstream = "4d22b6a5-c091-4fc1-90d5-1c16bf2cb1b2";
    const prefix = "/api/portal/v1/media/" + upstream;
    const edition = "edition-1";
    const detail = { id: upstream, publishedVersionId: edition, title: "Lessons", slug: "canonical", category: "Science",
      sections: [{ id: "section", lessons: [{ id: "unit", title: "Private", isPublic: false, durationSeconds: 120,
        contents: [{ id: "movie", type: "video", mode: "lecture", url: prefix + "/assets/movie", nodes: [] }] }] }] };
    const course = toProductCourseDetail(detail, at);
    const calls: string[] = [];
    let online = true, detailAvailable = true;
    globalThis.fetch = async (target, init) => {
      const url = new URL(String(target));
      assert.equal(url.origin, "https://projection.invalid");
      if (url.pathname === "/api/portal/v1/courses/" + upstream) {
        return detailAvailable ? Response.json({ success: true, data: detail }) : new Response(null, { status: 404 });
      }
      calls.push(url.pathname + url.search);
      if (!online) return new Response(null, { status: 404 });
      assert.equal(url.searchParams.get("publishedVersion"), edition);
      const version = { "X-LG-Published-Version": edition };
      if (url.pathname === prefix + "/cover") return new Response("cover", { headers: version });
      assert.equal(url.pathname, prefix + "/assets/movie");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("Range"), "bytes=1-2");
      assert.equal(headers.get("If-Range"), '"edition"');
      return new Response(init?.method === "HEAD" ? null : "bc", { status: 206, headers: { "Content-Range": "bytes 1-2/4", ...version } });
    };
    const media = (viewer: ProductUser | null, method = "GET") =>
      proxyAdminCourseMedia(new Request("https://portal.invalid/video", { method,
        headers: { Range: "bytes=1-2", "If-Range": '"edition"' } }), viewer, "asset", upstream, "movie");
    const cover = (viewer: ProductUser | null) => proxyAdminCourseMedia(new Request("https://portal.invalid/cover"), viewer, "cover", upstream);
    const denied = async (viewer: ProductUser | null, status: number) => {
      const before = calls.length;
      await assert.rejects(media(viewer), { status });
      assert.equal(calls.length, before);
    };
    const check = async () => {
      const samples: number[] = [];
      let before = received();
      assert.equal(await (await cover(null)).text(), "cover");
      samples.push(received() - before);
      before = received();
      const res = await media(user);
      assert.equal(res.status, 206);
      assert.equal(res.headers.get("content-range"), "bytes 1-2/4");
      assert.equal(res.headers.get("cache-control"), "private, no-store");
      assert.equal(await res.text(), "bc");
      samples.push(received() - before);
      before = received();
      await denied(other, 403);
      samples.push(received() - before);
      return samples;
    };
    await editProductData(data => {
      data.users.push(user, other);
      data.courses = [course];
      data.entitlements.push({ id: "grant", userId: user.id, courseId: course.id, source: "purchase", state: "active", validTo: until });
    });
    const before = await check();
    const initial = calls.length;
    const missing = new Request("https://portal.invalid/unknown");
    await assert.rejects(proxyAdminCourseMedia(missing, user, "cover", "unknown"), { status: 404 });
    await assert.rejects(proxyAdminCourseMedia(missing, user, "asset", "unknown", "movie"), { status: 404 });
    assert.equal(calls.length, initial);
    const filler = "x".repeat(256 * 1024);
    await editProductData(data => {
      data.courses.push({ ...course, id: "unrelated", adminCourseId: "other-course", slug: "other-course", description: filler });
      data.conversations.push({ id: "other-history", userId: other.id, courseId: course.id, lessonId: "unit", mode: "lecture",
        updatedAt: at, messages: [{ role: "user", content: filler, createdAt: at }] });
    });
    const after = await check();
    t.diagnostic("PostgreSQL bytes [cover, range, other-user refusal] " + JSON.stringify({ before, after }));
    await t.test("unrelated content stays outside the response to the proxy", () => {
      for (const [i, value] of after.entries()) assert.ok(value > 0 && value - before[i] < filler.length / 4);
    });
    // A byte-range request should not transfer the rest of the SAME course to the application.
    const sample = async () => {
      const bytes: number[] = [];
      for (const read of [
        () => media(user), () => media(user, "HEAD"), () => denied(other, 403), () => denied(null, 403)
      ]) {
        const start = received();
        const response = await read();
        if (response) {
          assert.equal(response.status, 206);
          if (response.body) assert.equal(await response.text(), "bc");
        }
        bytes.push(received() - start);
      }
      return bytes;
    };
    const base = await sample();
    await editProductData(data => {
      const lesson = data.courses.find(item => item.id === course.id)!.sections[0].lessons[0];
      lesson.contents!.push({ id: "other-text", type: "text", mode: "lecture", title: "Extra", html: filler, nodes: [] });
    });
    const large = await sample();
    t.diagnostic("Same course PostgreSQL bytes [range, HEAD, other, guest] " + JSON.stringify({ base, large }));
    await t.test("a private movie does not require the same course's unrequested text", () => {
      for (const [i, value] of large.entries()) assert.ok(value > 0 && value - base[i] < filler.length / 4);
    });
    await t.test("only a usable first-party reference avoids a live lookup", async () => {
      const movie = course.sections[0].lessons[0].contents![0];
      detailAvailable = false;
      const setMovie = async (fields: Partial<typeof movie>) => editProductData(data => {
        const lesson = data.courses.find(item => item.id === course.id)!.sections[0].lessons[0];
        lesson.contents = [{ ...movie, ...fields }];
      });
      await setMovie({ url: movie.url + "?language=zh-CN" });
      assert.equal(await (await media(user)).text(), "bc");
      for (const invalid of [
        { active: false }, { id: "bad/id" }, { type: "text" as const },
        { url: movie.url + "?language=xx" }, { url: movie.url!.replace(upstream, "another") }
      ]) {
        await setMovie(invalid);
        await denied(user, 404);
      }
      await setMovie({});
      assert.equal(await (await media(user)).text(), "bc");
      detailAvailable = true;
    });
    assert.equal((await media(user, "HEAD")).body, null);
    await denied(null, 403);
    online = false;
    await assert.rejects(media(user), { status: 404 });
    online = true;
    await t.test("each range observes committed grant changes and document precedence", async () => {
      await admin.query("BEGIN");
      try {
        await admin.query(`UPDATE ${schema}.orm_rows SET payload=jsonb_set(payload,'{state}','"revoked"')
          WHERE table_name='entitlements' AND id='grant'`);
        assert.equal(await (await media(user)).text(), "bc");
      } finally {
        await admin.query("COMMIT");
      }
      const state = await admin.query(`SELECT payload->>'state' AS state FROM ${schema}.orm_rows
        WHERE table_name='entitlements' AND id='grant'`);
      assert.deepEqual(state.rows, [{ state: "revoked" }]);
      await denied(user, 403);

      await query(`UPDATE orm_rows SET payload=jsonb_set(payload,'{state}','"active"')
        WHERE table_name='entitlements' AND id='grant'`);
      await query(`UPDATE orm_rows SET payload=jsonb_set(payload,'{userId}','"other"')
        WHERE table_name='entitlements' AND id='grant'`);
      await denied(user, 403);
      assert.equal(await (await media(other)).text(), "bc");

      await query(`UPDATE orm_rows SET payload=jsonb_set(payload,'{userId}','"viewer"')
        WHERE table_name='entitlements' AND id='grant'`);
      await query("INSERT INTO orm_rows(table_name,id,payload) VALUES ('doc:entitlements','entitlements','[]')");
      await denied(user, 403);
      await query("DELETE FROM orm_rows WHERE table_name='doc:entitlements'");
      assert.equal(await (await media(user)).text(), "bc");
    });
    await editProductData(data => { data.entitlements.find(row => row.id === "grant")!.state = "expired"; });
    await denied(user, 403);
    await editProductData(data => {
      data.courses.find(row => row.id === course.id)!.adminHidden = true;
      Object.assign(data.entitlements.find(row => row.id === "grant")!, { state: "active", scope: "category", scopeId: "Science" });
    });
    await denied(user, 404);
    await editProductData(data => {
      const trial = { id: "trial", courseId: course.id, userId: user.id, lessonId: "unit", event: "open",
        seconds: 1, createdAt: at, clientEventId: "trial", accessContext: "preview" } as const;
      data.studyEvents.push(trial,
        { ...trial, id: "another-user", clientEventId: "other", userId: other.id, accessContext: "entitled" },
        { ...trial, id: "another-course", clientEventId: "elsewhere", courseId: "unrelated", accessContext: "entitled" });
    });
    await denied(user, 404);
    await assert.rejects(cover(user), { status: 404 });
    await editProductData(data => {
      data.studyEvents.push({ id: "history", courseId: course.id, userId: user.id, lessonId: "unit", event: "open",
        seconds: 1, createdAt: at, clientEventId: "history", accessContext: "entitled" });
    });
    assert.equal((await media(user)).status, 206);
    assert.equal(new URL(calls.at(-1)!, "https://projection.invalid").searchParams.get("audience"), "enrolled");
    await assert.rejects(cover(other), { status: 404 });
    assert.equal(await (await cover(user)).text(), "cover");
    await query("INSERT INTO orm_rows(table_name,id,payload) VALUES ('doc:entitlements','entitlements','[]')");
    await denied(user, 404);
    await query("DELETE FROM orm_rows WHERE table_name='doc:entitlements'");
    // Hidden and historical records continue through the original enrollment rules.
    assert.equal((await media(user)).status, 206);
    await denied(other, 404);
  } finally {
    connections.unsubscribe(track);
    globalThis.fetch = fetch;
    resetAdminCatalogueForTests();
    await getPool().end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
    process.env = env;
  }
});
