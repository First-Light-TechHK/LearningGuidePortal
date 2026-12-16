import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { resetRawCourseMediaCache } from "@/services/courseMediaRaw";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import test from "node:test";
import { Client } from "pg";
import { defaultData } from "@/services/productDefaults";
import { getPool, ensureSchema, postgresSsl, query } from "@/services/persistence/db";
import { serveCourseMedia, STORED_RANGE_CHUNK_BYTES } from "@/services/courseMedia";
import { s3MediaMetadata, s3OpenMediaRange } from "@/services/persistence/s3";

// Use the AWS SDK over a loopback HTTP connection. Never download a real object,
// allocate a whole movie or share a schema with another test worker.
const MiB = 1024 * 1024;
const size = 192 * MiB;
const id = randomUUID();
const rawId = randomUUID();
const thumbnailId = randomUUID();
const retryThumbnailId = randomUUID();
const unknownVideoId = randomUUID();
const thumbnailPng = readFileSync("public/courses/modeling-life/lesson1-exhibit-2-s.png");
const learnerId = "media-learner";
const unentitledId = "media-unentitled";
const thumbnailUrl = (asset: string) => `/api/course-media/${course.id}/${asset}`;
const product = defaultData();
const course = product.courses[0];
const author = { id: "media-teacher", role: "teacher", status: "active", email: "teacher@example.test",
  passwordHash: null, nickname: "Teacher", locale: "en-GB", emailVerifiedAt: "2026-01-01", createdAt: "2026-01-01" } as const;
course.authorIds = [author.id];
const url = "/api/course-media/" + course.id + "/" + id;
const header = Buffer.from(JSON.stringify({ id, courseId: course.id, url, size,
  mimeType: "video/mp4", extension: "mp4", fileType: "video" }));
const prefix = Buffer.concat([Buffer.alloc(4), header]);
prefix.writeUInt32BE(header.length);
const length = size + prefix.length;
const etag = '"media-v1"';
const chunk = Buffer.alloc(32768);
for (let i = 0; i < chunk.length; i++) chunk[i] = i % 256;

function objectStore() {
  let active = 0, peak = 0, cancelled = 0, requests = 0, sent = 0, maxRange = 0;
  let thumbnailAvailable = false;
  const heads: string[] = [];
  const faults: string[] = [];
  const server = createServer((request, response) => {
    const key = new URL(request.url!, "http://localhost").pathname;
    if (request.method === "HEAD") heads.push(key);
    if (key.includes("/" + thumbnailId + ".") || key.includes("/" + retryThumbnailId + ".")) {
      const isThumbnail = key.endsWith(".png");
      if (!isThumbnail) return response.writeHead(403).end();
      if (key.includes("/" + retryThumbnailId + ".") && !thumbnailAvailable) return response.writeHead(503).end();
      if (request.method !== "GET" && request.method !== "HEAD") return response.writeHead(405).end();
      return response.writeHead(200, { ETag: '"thumbnail-v1"', "Content-Type": "image/png", "Content-Length": thumbnailPng.length })
        .end(request.method === "HEAD" ? undefined : thumbnailPng);
    }
    if (key.includes("/" + unknownVideoId + ".")) {
      return response.writeHead(key.endsWith(".mov") ? 503 : 404).end();
    }
    const raw = key.endsWith("/" + rawId + ".mp4");
    if (!raw && !key.endsWith("/movie.bin")) return response.writeHead(404).end();
    if (request.method === "HEAD") return response.writeHead(200, { ETag: etag, "Content-Length": length }).end();
    const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range || "");
    if (!range || request.headers["if-match"] !== etag) {
      faults.push("missing byte range or version condition");
      return response.writeHead(400).end();
    }
    const start = Number(range[1]), end = Number(range[2]);
    const count = end - start + 1;
    if (start < 0 || count <= 0 || end >= length) return response.writeHead(416).end();
    maxRange = Math.max(maxRange, count);
    requests++;
    active++;
    peak = Math.max(peak, active);
    response.on("close", () => { active--; if (!response.writableFinished) cancelled++; });
    response.writeHead(key.includes("/ignored/") ? 200 : 206, {
      ETag: key.includes("/changed/") ? '"media-v2"' : etag,
      "Content-Length": count,
      "Content-Range": "bytes " + start + "-" + end + "/" + (key.includes("/wrong/") ? length + 1 : length),
    });
    if (key.includes("/truncated/")) {
      response.write(chunk.subarray(0, 2));
      setTimeout(() => response.destroy(), 20);
      return;
    }
    if (end < prefix.length) return response.end(prefix.subarray(start, end + 1));
    void writeRange(response, start - prefix.length, count).catch(error => {
      if (!response.destroyed) { faults.push(String(error)); response.destroy(); }
    });
  });
  async function writeRange(response: ServerResponse, offset: number, remaining: number) {
    while (!response.destroyed && remaining > 0) {
      const from = offset % chunk.length;
      const bytes = chunk.subarray(from, from + remaining);
      if (!response.write(bytes)) {
        await new Promise<void>(resolve => {
          const done = () => { response.off("close", done); response.off("drain", done); resolve(); };
          response.once("drain", done).once("close", done);
        });
      }
      offset += bytes.length;
      remaining -= bytes.length;
      sent += bytes.length;
      if (remaining) await wait(2);
    }
    if (!response.destroyed) response.end();
  }
  return { server, heads, enableThumbnail: () => { thumbnailAvailable = true; },
    stats: () => ({ active, peak, cancelled, requests, sent, maxRange, faults }) };
}

test("PostgreSQL index → AWS SDK → streaming media under contention and cancellation", { timeout: 60_000 }, async t => {
  const db = process.env.DATABASE_URL;
  assert.ok(db, "Requires a disposable PostgreSQL test database");
  const env = { ...process.env };
  const schema = "media_" + randomUUID().replaceAll("-", "");
  const client = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await client.connect();
  const { server, stats, heads, enableThumbnail } = objectStore();
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await getPool().end();
    await client.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    await client.end();
    process.env = env;
  });
  await client.query("CREATE SCHEMA " + schema);
  const scoped = new URL(db);
  scoped.searchParams.set("options", "-c search_path=" + schema);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = "http://127.0.0.1:" + address.port;
  Object.assign(process.env, {
    DATABASE_URL: scoped.toString(), STORAGE_BACKEND: "postgres", PORTAL_COURSE_SOURCE: "store",
    DATA_S3_BUCKET: "local-media", DATA_S3_PREFIX: "qa", AWS_REGION: "us-east-1",
    AWS_ACCESS_KEY_ID: "local-only", AWS_SECRET_ACCESS_KEY: "local-only", AWS_EC2_METADATA_DISABLED: "true",
    AWS_ENDPOINT_URL_S3: origin, AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: "false", AWS_MAX_ATTEMPTS: "1",
  });
  delete process.env.AWS_PROFILE;
  delete process.env.AWS_SESSION_TOKEN;
  // The thumbnail belongs to a paid lesson. Neither learner is an author,
  // and only one has an active course grant.
  const learner = { id: learnerId, role: "student", status: "active", email: "learner@example.test",
    passwordHash: null, nickname: "Learner", locale: "en-GB", emailVerifiedAt: "2026-01-01", createdAt: "2026-01-01" } as const;
  product.users.push(learner, { ...learner, id: unentitledId, email: "unentitled@example.test" });
  product.entitlements.push({ id: "media-grant", userId: learnerId, courseId: course.id,
    scope: "course", scopeId: course.id, device: "pc", source: "purchase", state: "active",
    validTo: new Date(Date.now() + 3600_000).toISOString() });
  course.sections[0].lessons[1].contents = [{
    id: "paid-video", title: "Paid video", type: "video", mode: "interactive",
    url: thumbnailUrl(id), nodes: [
      { id: "thumbnail", title: "Exhibit", type: "video", triggerTime: 1, url: thumbnailUrl(id), thumbnail: thumbnailUrl(thumbnailId) },
      { id: "retry", title: "Retry exhibit", type: "video", triggerTime: 2, url: thumbnailUrl(id), thumbnail: thumbnailUrl(retryThumbnailId) },
      { id: "unknown", title: "Unavailable video", type: "video", triggerTime: 3, url: thumbnailUrl(unknownVideoId) },
    ],
  }];
  await ensureSchema();
  await query("INSERT INTO app_files(path,storage,content) VALUES ('learning_guide/product.json','db',$1)", [JSON.stringify(product)]);
  await query("INSERT INTO app_files(path,storage,s3_key,byte_size) VALUES ($1,'s3','qa/movie.bin',$2)",
    ["course_media/" + course.id + "/" + id + ".bin", length]);
  const serve = (range: string, signal?: AbortSignal, method = "GET", asset = id) =>
    serveCourseMedia(new Request("http://localhost" + url.replace(id, asset), { method, headers: { range }, signal }),
      author, course.id, asset, true);

  await t.test("raw media redirects to the signed local object and HEAD does not stream video", async () => {
    const redirect = await serve("bytes=100-255", undefined, "GET", rawId);
    assert.equal(redirect.status, 307);
    const target = new URL(redirect.headers.get("location")!);
    assert.equal(target.origin, origin);
    assert.ok(target.pathname.endsWith("/" + rawId + ".mp4"));
    assert.ok(target.searchParams.has("X-Amz-Signature"));
    const head = await serve("bytes=1-2", undefined, "HEAD");
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-length"), String(size));
    assert.equal(head.body, null);
    assert.equal(stats().sent, 0);
    const invalid = await serve("bytes=" + size + "-");
    assert.equal(invalid.status, 416);
    assert.equal(invalid.headers.get("content-range"), "bytes */" + size);
    const tail = await serve("bytes=-17");
    assert.deepEqual(Buffer.from(await tail.arrayBuffer()), chunk.subarray(-17));
  });

  await t.test("24 slow and interrupted readers share a bounded transport, without truncating other readers", async () => {
    const baseline = process.memoryUsage().rss;
    let peakRss = baseline;
    const interval = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage().rss); }, 5);
    try {
      await Promise.all(Array.from({ length: 24 }, async (_, index) => {
        const controller = new AbortController();
        const start = index * 6151;
        const response = await serve("bytes=" + start + "-", controller.signal);
        assert.equal(response.status, 206);
        assert.equal(response.headers.get("content-range"), "bytes " + start + "-" + (start + STORED_RANGE_CHUNK_BYTES - 1) + "/" + size);
        const reader = response.body!.getReader();
        let consumed = 0;
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          for (let i = 0; i < value.length; i++) {
            if (value[i] !== (start + consumed + i) % 256) assert.fail("cross-reader data at " + (start + consumed + i));
          }
          consumed += value.length;
          if (index % 3 === 0) { await reader.cancel(); return; }
          if (index % 3 === 1) { controller.abort(); await assert.rejects(reader.closed); return; }
          await wait(3);
        }
        assert.equal(consumed, STORED_RANGE_CHUNK_BYTES);
      }));
    } finally { clearInterval(interval); }
    for (let i = 0; i < 100 && stats().active; i++) await wait(10);
    t.diagnostic(JSON.stringify({ ...stats(), rssGrowthMiB: (peakRss - baseline) / MiB }));
    assert.equal(stats().active, 0);
    assert.ok(stats().peak > 1);
    assert.equal(stats().cancelled, 16);
    assert.equal(stats().maxRange, STORED_RANGE_CHUNK_BYTES);
    assert.ok(stats().sent < 24 * STORED_RANGE_CHUNK_BYTES);
    assert.deepEqual(stats().faults, []);
  });

  await t.test("an interrupted response never succeeds as a partial buffer", async () => {
    const metadata = await s3MediaMetadata("truncated/movie.bin");
    assert.ok(metadata);
    await assert.rejects(async () => (await s3OpenMediaRange(metadata, 0, 3)).toArray(), /aborted|reset|closed/i);
  });

  await t.test("out-of-bounds and already cancelled requests perform no GET", async () => {
    const metadata = await s3MediaMetadata("qa/movie.bin");
    assert.ok(metadata);
    const before = stats().requests;
    for (const [start, end] of [[-1, 3], [2, 1], [0.5, 1], [0, length]]) {
      await assert.rejects(s3OpenMediaRange(metadata, start, end), RangeError);
    }
    await assert.rejects(s3OpenMediaRange(metadata, 0, 3, AbortSignal.abort()), { name: "AbortError" });
    assert.equal(stats().requests, before);
  });

  for (const problem of ["wrong", "changed", "ignored"]) {
    await t.test("reject " + problem + " representation before exposing bytes", async () => {
      const metadata = await s3MediaMetadata(problem + "/movie.bin");
      assert.ok(metadata);
      await assert.rejects(s3OpenMediaRange(metadata, 0, 3), /does not match/);
    });
  }

  await t.test("paid exhibit thumbnail uses its image object without probing the video representation", async () => {
    const { createSession } = await import("@/services/productStore");
    const route = await import("@/app/api/course-media/[courseId]/[assetId]/route");
    const authorised = await createSession(learnerId);
    const unentitled = await createSession(unentitledId);
    const request = (asset: string, method: "GET" | "HEAD", token?: string, range?: string) => route[method](
      new Request("http://localhost" + thumbnailUrl(asset), {
        method, headers: { host: "learner.media.test", ...(token ? { cookie: "learning_guide_session=" + token } : {}), ...(range ? { range } : {}) },
      }),
      { params: Promise.resolve({ courseId: course.id, assetId: asset }) },
    );
    const before = heads.length;
    const redirects: Array<{ method: "GET" | "HEAD"; target: URL }> = [];
    for (const method of ["GET", "HEAD"] as const) {
      const response = await request(thumbnailId, method, authorised.token);
      assert.equal(response.status, 307);
      const target = new URL(response.headers.get("location")!);
      assert.equal(target.origin, origin);
      assert.ok(target.pathname.endsWith("/" + thumbnailId + ".png"));
      assert.ok(target.searchParams.has("X-Amz-Signature"));
      assert.equal(target.searchParams.get("X-Amz-Algorithm"), "AWS4-HMAC-SHA256");
      redirects.push({ method, target });
    }
    assert.ok(heads.slice(before).every(key => !key.endsWith(".mp4") && !key.endsWith(".mov")),
      "thumbnail lookup must not probe video objects");
    assert.equal(heads.slice(before).filter(key => key.endsWith("/" + thumbnailId + ".png")).length, 1,
      "thumbnail must be resolved once across GET and HEAD");
    for (const { method, target } of redirects) {
      // The origin has been checked above. Follow the signed URL with its original method.
      const response = await fetch(target, { method, redirect: "error" });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "image/png");
      assert.equal(response.headers.get("content-length"), String(thumbnailPng.length));
      if (method === "GET") assert.deepEqual(Buffer.from(await response.arrayBuffer()), thumbnailPng);
      else { assert.equal(response.body, null); assert.equal((await response.arrayBuffer()).byteLength, 0); }
    }
    const beforeDenied = heads.length;
    for (const token of [undefined, unentitled.token]) {
      for (const method of ["GET", "HEAD"] as const) assert.equal((await request(thumbnailId, method, token)).status, 404);
    }
    assert.equal(heads.length, beforeDenied, "denied requests must not probe storage");

    // A transient storage failure is not a missing object or a cached miss.
    assert.equal((await request(retryThumbnailId, "GET", authorised.token)).status, 500);
    assert.equal((await request(unknownVideoId, "GET", authorised.token)).status, 500);
    enableThumbnail();
    const retried = await request(retryThumbnailId, "GET", authorised.token);
    assert.equal(retried.status, 307);
    assert.ok(new URL(retried.headers.get("location")!).pathname.endsWith("/" + retryThumbnailId + ".png"));

    // The same authorised learner may stream the referenced typed video container.
    // Run this after the contention test so its reads do not change its counters.
    resetRawCourseMediaCache();
    const coldVideo = heads.length;
    const head = await request(id, "HEAD", authorised.token);
    assert.deepEqual(heads.slice(coldVideo).filter(key => key.includes("/" + id + "."))
      .map(key => key.split(".").at(-1)).sort(), ["mov", "mp4", "webm"]);
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-type"), "video/mp4");
    assert.equal(head.headers.get("content-length"), String(size));
    assert.equal(head.body, null);
    const range = await request(id, "GET", authorised.token, "bytes=100-255");
    assert.equal(range.status, 206);
    assert.equal(range.headers.get("content-range"), `bytes 100-255/${size}`);
    assert.deepEqual(Buffer.from(await range.arrayBuffer()), chunk.subarray(100, 256));
  });
});
