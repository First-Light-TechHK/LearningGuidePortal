import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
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
  const faults: string[] = [];
  const server = createServer((request, response) => {
    const key = new URL(request.url!, "http://localhost").pathname;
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
  return { server, stats: () => ({ active, peak, cancelled, requests, sent, maxRange, faults }) };
}

test("PostgreSQL index → AWS SDK → streaming media under contention and cancellation", { timeout: 60_000 }, async t => {
  const db = process.env.DATABASE_URL;
  assert.ok(db, "Requires a disposable PostgreSQL test database");
  const env = { ...process.env };
  const schema = "media_" + randomUUID().replaceAll("-", "");
  const client = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await client.connect();
  const { server, stats } = objectStore();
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
});
