import assert from "node:assert/strict";
import { once } from "node:events";
import { getEventListeners } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { s3Get } from "../../services/persistence/s3";

async function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<"timeout">(resolve => { timer = setTimeout(() => resolve("timeout"), ms); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

test("s3Get reads the object and honors AbortSignal cancellation", { timeout: 10_000 }, async t => {
  const environment = { ...process.env };
  const payload = Buffer.from("legacy product snapshot");
  let requests = 0;
  let slowStarted: () => void = () => {};
  let slowCancelled: () => void = () => {};
  const started = new Promise<void>(resolve => { slowStarted = resolve; });
  const cancelled = new Promise<void>(resolve => { slowCancelled = resolve; });
  const server = createServer((request, response) => {
    requests++;
    const key = new URL(request.url!, "http://localhost").pathname;
    if (key.endsWith("/small")) {
      response.writeHead(200, { "Content-Length": payload.length });
      response.end(payload);
      return;
    }
    if (key.endsWith("/slow")) {
      response.writeHead(200, { "Content-Length": 1024 * 1024 });
      response.write(Buffer.alloc(32, 1));
      slowStarted();
      response.on("close", () => { if (!response.writableFinished) slowCancelled(); });
      return;
    }
    response.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    process.env = environment;
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  Object.assign(process.env, {
    DATA_S3_BUCKET: "legacy-reporting",
    AWS_REGION: "us-east-1",
    AWS_ACCESS_KEY_ID: "local-only",
    AWS_SECRET_ACCESS_KEY: "local-only",
    AWS_EC2_METADATA_DISABLED: "true",
    AWS_ENDPOINT_URL_S3: "http://127.0.0.1:" + address.port,
    AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: "false",
    AWS_MAX_ATTEMPTS: "1",
  });
  delete process.env.AWS_PROFILE;
  delete process.env.AWS_SESSION_TOKEN;

  await t.test("reads the object and removes its abort listener", async () => {
    const controller = new AbortController();
    assert.deepEqual(await s3Get("legacy/small", controller.signal), payload);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  });

  await t.test("rejects before sending when already aborted", async () => {
    const before = requests;
    const controller = new AbortController();
    controller.abort();
    const outcome = await withDeadline(
      s3Get("legacy/small", controller.signal).then(value => ({ value }), error => ({ error })),
      1_000,
    );
    assert.ok(outcome !== "timeout", "a pre-aborted read must settle instead of sending");
    assert.ok("error" in outcome);
    assert.equal((outcome.error as Error).name, "AbortError");
    assert.equal(requests, before, "a pre-aborted read must not reach S3");
  });

  await t.test("aborts an in-flight body and destroys its stream", async () => {
    const controller = new AbortController();
    const read = s3Get("legacy/slow", controller.signal).then(value => ({ value }), error => ({ error }));
    await withDeadline(started, 2_000);
    controller.abort();
    const outcome = await withDeadline(read, 1_500);
    assert.ok(outcome !== "timeout", "an aborted S3 read must reject instead of waiting for the body");
    assert.ok("error" in outcome);
    assert.equal((outcome.error as Error).name, "AbortError");
    assert.notEqual(await withDeadline(cancelled, 1_500), "timeout", "the S3 body must be closed after abort");
  });
});
