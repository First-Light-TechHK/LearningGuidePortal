import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import type { Socket } from "node:net";
import test from "node:test";
import { Client } from "pg";
import { toProductCourseSummary } from "@/lib/adminCourseAdapter";
import { editProductData } from "@/repositories/productRepository";
import { resetAdminCatalogueForTests } from "@/services/adminCatalogue";
import { ensureSchema, getPool, postgresSsl, query } from "@/services/persistence/db";
import { defaultData } from "@/services/productDefaults";
import { checkEntitlement } from "@/services/productStore";

test("Admin entitlement checks read only the certified course and viewer and recheck the live projection", async t => {
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const original = { ...process.env };
  const fetchBefore = globalThis.fetch;
  const schema = "course_grants_" + randomUUID().replaceAll("-", "");
  const admin = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await admin.connect();
  await admin.query("CREATE SCHEMA " + schema);
  const scoped = new URL(db);
  scoped.searchParams.set("options", "-c search_path=" + schema + " -c lock_timeout=2000");
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), DATA_S3_BUCKET: "unused-local",
    STORAGE_BACKEND: "postgres", PORTAL_COURSE_SOURCE: "admin",
    ADMIN_PORTAL_BASE_URL: "https://course-authority.invalid", ADMIN_PORTAL_API_TOKEN: "fixture" });
  const sockets = new Set<Socket>();
  const connections = channel("net.client.socket");
  const track = (event: unknown) => sockets.add((event as { socket: Socket }).socket);
  const received = () => [...sockets].reduce((bytes, socket) => bytes + socket.bytesRead, 0);
  connections.subscribe(track);
  try {
    await ensureSchema();
    const first = defaultData().courses[0];
    const unrelated = { ...first, id: "unrelated-course", slug: "unrelated-course",
      description: "private chapter body ".repeat(18000) };
    const summary = { id: "remote-course", slug: "public-course", title: "Course",
      category: "Science", publishedVersionId: "v1", lessonCount: 1 };
    const validFrom = "2020-01-01T00:00:00Z", validTo = "2099-01-01T00:00:00Z";
    const mirror = toProductCourseSummary(summary, validFrom);
    const grant = { id: "viewer-grant", userId: "viewer", courseId: mirror.id, source: "purchase",
      state: "active", device: "pc", validTo } as const;
    await editProductData(data => {
      data.courses = [mirror, unrelated];
      for (const id of ["viewer", "stranger"]) data.users.push({ id, nickname: id, role: "student", status: "active",
        locale: "en-GB", email: null, passwordHash: null, emailVerifiedAt: null, createdAt: validFrom });
      data.entitlements.push(grant, { ...grant, userId: "stranger", id: "other-grant", courseId: unrelated.id });
    });

    let status = 200, version = "v1", category = "Science", revoke = false;
    const calls: string[] = [];
    globalThis.fetch = async input => {
      const url = new URL(String(input));
      assert.equal(url.origin, "https://course-authority.invalid");
      assert.equal(url.pathname, "/api/portal/v1/courses/remote-course");
      calls.push(url.pathname);
      if (revoke) await query("UPDATE orm_rows SET payload=jsonb_set(payload,'{state}',to_jsonb('revoked'::text)) WHERE table_name='entitlements' AND id='viewer-grant'");
      if (status !== 200) return new Response(null, { status });
      return Response.json({ success: true, data: {
        ...summary, category, publishedVersionId: version,
        sections: [{ id: "section", title: "Section", lessons: [{ id: "lesson", title: "Public",
          isPublic: true, durationSeconds: 60,
          contents: [{ id: "point", type: "text", mode: "lecture", html: "<p>One point</p>", nodes: [] }],
        }] }],
      } });
    };

    const allowed = { allowed: true, source: "purchase", validTo, device: "pc" };
    await t.test("known Admin IDs use the live endpoint without the aggregate or another viewer's grant", async t => {
      await admin.query("BEGIN");
      try {
        await admin.query(`LOCK TABLE ${schema}.app_files IN ACCESS EXCLUSIVE MODE`);
        const start = received();
        assert.deepEqual(await checkEntitlement("viewer", mirror.id), allowed);
        assert.equal((await checkEntitlement("stranger", mirror.id)).allowed, false);
        const bytes = received() - start;
        t.diagnostic("Two Admin entitlement reads received " + bytes + " PostgreSQL connection bytes");
        assert.ok(bytes < 64000);
        assert.equal(calls.length, 2);
      } finally {
        await admin.query("ROLLBACK");
      }
    });

    await t.test("a new edition is checked live and changed category, withdrawal and interruption deny access", async () => {
      version = "v2";
      assert.deepEqual(await checkEntitlement("viewer", mirror.id), allowed);
      category = "European Humanities";
      assert.equal((await checkEntitlement("viewer", mirror.id)).allowed, false);
      category = "Science";
      status = 404;
      assert.equal((await checkEntitlement("viewer", mirror.id)).allowed, false);
      status = 503;
      assert.equal((await checkEntitlement("viewer", mirror.id)).allowed, false);
      status = 200;
      assert.deepEqual(await checkEntitlement("viewer", mirror.id), allowed);
    });

    await t.test("revocation during the live response wins and Store never grants an Admin mirror", async () => {
      revoke = true;
      assert.equal((await checkEntitlement("viewer", mirror.id)).allowed, false);
      revoke = false;
      const { rows } = await admin.query<{ id: string; state: string }>(
        `SELECT id, payload->>'state' AS state FROM ${schema}.orm_rows WHERE table_name='entitlements' ORDER BY id`);
      assert.deepEqual(rows, [{ id: "other-grant", state: "active" }, { id: "viewer-grant", state: "revoked" }]);
      await query("UPDATE orm_rows SET payload=jsonb_set(payload,'{state}',to_jsonb('active'::text)) WHERE table_name='entitlements' AND id='viewer-grant'");
      process.env.PORTAL_COURSE_SOURCE = "store";
      const before = calls.length;
      assert.equal((await checkEntitlement("viewer", mirror.id)).allowed, false);
      assert.equal(calls.length, before);
      process.env.PORTAL_COURSE_SOURCE = "admin";
      assert.deepEqual(await checkEntitlement("viewer", mirror.id), allowed);
    });
  } finally {
    resetAdminCatalogueForTests();
    connections.unsubscribe(track);
    globalThis.fetch = fetchBefore;
    await getPool().end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
    process.env = original;
  }
});
