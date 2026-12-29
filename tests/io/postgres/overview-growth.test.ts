import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { NextRequest } from "next/server";
import { GET } from "@/app/api/my-learning/overview/route";
import { editProductData } from "@/repositories/productRepository";
import { SESSION_COOKIE } from "@/services/productAuth";
import { createSession } from "@/services/productStore";
import { ensureSchema, getPool } from "@/services/persistence/db";
import { measurePoolBytes } from "./poolBytes";
import { openPrivateDatabase } from "./privateDatabase";

test("one learner's overview remains bounded as other histories and the catalogue grow", async t => {
  const connection = process.env.DATABASE_URL;
  assert.ok(connection);
  const db = await openPrivateDatabase(connection);
  const schema = "overview_growth_" + randomUUID().replaceAll("-", "");
  const previous = { ...process.env };
  t.after(async () => {
    try { await getPool().end(); } finally { await db.end(); process.env = previous; }
  });
  await db.query(`CREATE SCHEMA ${schema}; SET search_path TO ${schema}`);
  const scoped = new URL(connection);
  scoped.searchParams.set("options", "-c search_path=" + schema);
  Object.assign(process.env, {
    DATABASE_URL: scoped.toString(), STORAGE_BACKEND: "postgres", DATA_S3_BUCKET: "unused-local",
    PORTAL_COURSE_SOURCE: "admin", COURSE_SYNC_SOURCE: "fixture",
  });
  await ensureSchema();
  assert.equal((await db.query("SHOW track_counts")).rows[0].track_counts, "on");
  const at = "2025-01-01T00:00:00Z";
  await editProductData(data => {
    const course = data.courses[0];
    data.courses = [{ ...course, id: "first", slug: "first", origin: "admin",
      adminCourseId: "admin-first", adminDetailSyncedAt: at }];
    data.users.push({ id: "reader", role: "student", email: "reader@example.test", nickname: "Reader",
      locale: "en-GB", status: "active", createdAt: at, emailVerifiedAt: at, passwordHash: null });
    data.studyRecords.push({ id: "record", courseId: "first", userId: "reader",
      startedAt: at, updatedAt: at, currentLessonId: course.sections[0].lessons[0].id,
      accessContext: "entitled", totalSeconds: 12, progress: 0, completedAt: null });
    data.entitlements.push({ id: "access", courseId: "first", userId: "reader", scope: "course",
      scopeId: "first", state: "active", source: "purchase", validTo: "2099-01-01T00:00:00Z" });
  });
  const { token } = await createSession("reader");
  await db.query("INSERT INTO course_delivery_origin(source,ready) VALUES ('fixture',true)");
  const pool = getPool(), bytes = measurePoolBytes(t, pool);
  const read = async () => {
    const response = await GET(new NextRequest("http://localhost/api/my-learning/overview?locale=en-GB", {
      headers: { cookie: SESSION_COOKIE + "=" + token },
    }));
    assert.equal(response.status, 200);
    return response.json();
  };

  // Isolate relation statistics with a private schema. Flush each pool backend
  // before sampling, outside the measured interval. Works for TCP and Unix sockets.
  const tuples = async () => {
    const clients = await Promise.all(Array.from({ length: pool.idleCount }, () => pool.connect()));
    try {
      for (const client of clients) await client.query("SELECT pg_stat_force_next_flush()");
    } finally { for (const client of clients) client.release(); }
    await db.query("SELECT pg_stat_force_next_flush()");
    const { rows: [row] } = await db.query(`SELECT seq_tup_read + idx_tup_fetch AS n
      FROM pg_stat_user_tables WHERE schemaname=$1 AND relname='orm_rows'`, [schema]);
    return Number(row.n);
  };
  const measure = async () => {
    await db.query("ANALYZE orm_rows");
    await read(); // warm the route and its connection
    const before = await tuples(), start = bytes();
    let borrows = 0;
    const count = () => { borrows++; };
    pool.on("acquire", count);
    try {
      const body = await read();
      const received = bytes() - start;
      return { body, work: { received, borrows, tuples: await tuples() - before } };
    } finally { pool.off("acquire", count); }
  };
  const small = await measure();
  assert.equal(small.body.user.id, "reader");
  assert.equal(small.body.overview.courses.length, 1);
  assert.equal(small.body.overview.courses[0].courseId, "first");
  assert.equal(small.body.overview.entitlements[0].id, "access");

  const peers = 3000;
  const history = await db.query(`INSERT INTO orm_rows(table_name,id,payload)
    SELECT 'studyRecords','row-'||i,payload||jsonb_build_object('id','row-'||i,'userId','peer-'||i)
    FROM orm_rows CROSS JOIN generate_series(1,$1::int) i WHERE table_name='studyRecords' AND id='record'`, [peers]);
  assert.equal(history.rowCount, peers);
  // Unrelated local rows coexist with the protected Admin delivery revision.
  const catalogue = await db.query(`INSERT INTO orm_rows(table_name,id,payload)
    SELECT 'courses','course-'||i,(payload - 'origin' - 'adminCourseId')||jsonb_build_object('id','course-'||i,'slug','course-'||i)
    FROM orm_rows CROSS JOIN generate_series(1,99) i WHERE table_name='courses' AND id='first'`);
  assert.equal(catalogue.rowCount, 99);
  const large = await measure();
  assert.deepEqual(large.body, small.body);
  t.diagnostic(JSON.stringify({ small: small.work, large: large.work }));
  // Bounds allow fixed-cost query changes. No SQL text, chosen plan, elapsed
  // time or exact number of round trips is part of the contract.
  assert.ok(small.work.received > 0 && large.work.received > 0, "no pool traffic measured");
  assert.ok(large.work.received < small.work.received + 12 * 1024, "unrelated records crossed the pool");
  assert.ok(large.work.borrows <= small.work.borrows + 2, "borrowing grew with unrelated records");
  assert.ok(large.work.tuples < small.work.tuples + peers / 2, "overview visited unrelated learner rows");
});
