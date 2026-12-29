import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { Agent, createServer, get } from "node:http";
import test from "node:test";
import access, { holdConnection } from "../../scripts/access-log.cjs";

async function drained(closed) {
  let timer;
  try {
    await Promise.race([closed, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("completed keep-alive responses still hold server.close open")), 2000);
    })]);
  } finally { clearTimeout(timer); }
}

async function fixture(t, output) {
  const pending = new Map();
  const server = createServer((req, res) => {
    if (req.url === "/warm") return res.end("ready");
    pending.get(req.url)(res);
  });
  holdConnection(server);
  const drainLog = output && access.batchAccess(server, output);
  const agents = [];
  t.after(() => {
    for (const agent of agents) agent.destroy();
    if (server.listening) server.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  assert.equal(server.keepAliveTimeout, 121000);
  const port = server.address().port;
  async function client() {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    agents.push(agent);
    function request(path) {
      const req = get({ host: "127.0.0.1", port, agent, path });
      const response = once(req, "response").then(async ([res]) => {
        let text = "";
        for await (const part of res) text += part;
        assert.equal(res.statusCode, 200);
        return text;
      });
      return { req, response };
    }
    const warm = request("/warm");
    assert.equal(await warm.response, "ready");
    const socket = warm.req.socket;
    const closed = once(socket, "close");
    return {
      socket, closed,
      async start(path) {
        const { promise, resolve } = Promise.withResolvers();
        pending.set(path, resolve);
        const { req, response } = request(path);
        const res = await promise;
        assert.equal(req.socket, socket, "the connection should be reused during normal service");
        return { res, response };
      }
    };
  }
  return { server, client, drainLog, stop() {
    const closed = once(server, "close");
    server.close();
    return closed;
  } };
}

test("an already idle keep-alive connection does not delay server shutdown", { timeout: 5000 }, async t => {
  const { client, stop } = await fixture(t);
  const idle = await client();
  await drained(Promise.all([stop(), idle.closed]));
});

for (const order of [[0, 1], [1, 0]]) {
  test("shutdown drains reused connections without truncating another response, order " + order, { timeout: 5000 }, async t => {
    const { client, stop } = await fixture(t);
    const clients = await Promise.all([client(), client()]);
    const requests = await Promise.all(clients.map((c, i) => c.start("/" + i)));
    // Cover both an already streaming reply and one still waiting for its first byte.
    requests[0].res.write("first-");
    const stopped = stop();
    for (const i of order) {
      const { res, response } = requests[i];
      assert.equal(clients[i].socket.destroyed, false);
      res.end("complete");
      assert.equal(await response, i ? "complete" : "first-complete");
      await new Promise(resolve => setImmediate(resolve));
    }
    await drained(Promise.all([stopped, ...clients.map(c => c.closed)]));
  });
}

test("a real keep-alive response finished during shutdown also reaches the worker log", { timeout: 5000 }, async t => {
  const entries = [];
  const output = Object.assign(new EventEmitter(), {
    write(chunk, done) {
      setImmediate(() => { entries.push(chunk); done(); });
      return true;
    }
  });
  const { client, stop, drainLog } = await fixture(t, output);
  const peer = await client();
  const { res, response } = await peer.start("/last");
  const closed = stop();
  res.end("done");
  assert.equal(await response, "done");
  await drained(Promise.all([closed, peer.closed]));
  assert.equal(await drainLog(), true);
  assert.deepEqual(entries.join("").trim().split("\n").map(line => JSON.parse(line).path), ["/warm", "/last"]);
});

function plainNext(t) {
  const previous = globalThis.__lgAssessmentShutdown;
  const env = process.env;
  process.env = { ...env, PORTAL_API_WORKERS: "", PORTAL_HTTP_PROCESSES: "1" };
  const runtime = globalThis.__lgAssessmentShutdown = { draining: false };
  t.after(() => {
    if (previous === undefined) delete globalThis.__lgAssessmentShutdown;
    else globalThis.__lgAssessmentShutdown = previous;
    process.env = env;
  });
  return runtime;
}

test("plain Next finishes its response before CLI cleanup and closes the listener once", { timeout: 5000 }, async t => {
  const runtime = plainNext(t);
  const { client, server } = await fixture(t);
  const peer = await client();
  const { res, response } = await peer.start("/in-flight");
  res.write("first-");
  let closes = 0;
  server.on("close", () => closes++);
  runtime.draining = true;
  const stopped = runtime.closeHTTP();
  assert.equal(server.listening, false);
  assert.equal(closes, 0);
  res.end("last");
  assert.equal(await response, "first-last");
  await drained(Promise.all([stopped, peer.closed]));
  // The launcher now sends SIGTERM. Next calls close(callback) before its own cleanup.
  const error = await new Promise(resolve => {
    assert.equal(server.close(resolve), server);
  });
  assert.ifError(error);
  assert.equal(closes, 1);
});

test("plain Next cleanup receives the original listener error", async t => {
  const runtime = plainNext(t);
  const failure = new Error("close failed");
  let calls = 0;
  const server = Object.assign(new EventEmitter(), {
    close(callback) { process.nextTick(callback, calls++ ? undefined : failure); return this; }
  });
  holdConnection(server);
  server.emit("listening");
  runtime.draining = true;
  await runtime.closeHTTP();
  assert.equal(await new Promise(resolve => server.close(resolve)), failure);
});

function accessFixture(write) {
  const server = new EventEmitter();
  server.listening = true;
  holdConnection(server);
  const output = Object.assign(new EventEmitter(), { write });
  const drain = access.batchAccess(server, output);
  function respond(path, aborted = false) {
    const res = Object.assign(new EventEmitter(), { statusCode: 200, writableFinished: !aborted });
    server.emit("request", { method: "GET", url: path + "?token=secret", headers: { cookie: "private" } }, res);
    res.emit(aborted ? "close" : "finish");
    res.emit(aborted ? "finish" : "close");
  }
  return { respond, drain, output };
}

test("worker access lines retain order, redaction and one outcome per response until write acknowledgement", async () => {
  const writes = [];
  const { respond, drain } = accessFixture((chunk, done) => { writes.push({ chunk, done }); return true; });
  respond("/one");
  respond("/two", true);
  assert.equal(writes.length, 0);
  let complete = false;
  const closed = drain().then(ok => { complete = true; return ok; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(complete, false);
  assert.equal(writes.length, 1);
  const { chunk, done } = writes[0];
  assert.doesNotMatch(chunk, /secret|private/);
  assert.equal(chunk.at(-1), "\n");
  const entries = chunk.trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(entries.map(row => [row.path, row.outcome]), [["/one", "finish"], ["/two", "aborted"]]);
  assert.deepEqual(Object.keys(entries[0]), ["type", "method", "host", "path", "status", "durationMs", "outcome", "ua"]);
  done();
  assert.equal(await closed, true);
});

test("slow stdout holds a partial batch until drain and does not lose a burst", { timeout: 3000 }, async () => {
  const writes = [];
  const { respond, drain, output } = accessFixture((chunk, done) => {
    writes.push(chunk);
    setImmediate(done);
    return false;
  });
  respond("/first");
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(writes.length, 1);
  respond("/second");
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(writes.length, 1);
  output.emit("drain");
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(writes.length, 2);
  const paths = Array.from({ length: 300 }, (_, i) => "/" + i + "中".repeat(100));
  for (const path of paths) respond(path);
  assert(writes.length > 2, "full batches must not accumulate while stdout is slow");
  assert.equal(output.listenerCount("drain"), 1);
  assert.equal(await drain(), true);
  assert(writes.every(chunk => Buffer.byteLength(chunk) <= 16384 && chunk.endsWith("\n")));
  assert.deepEqual(writes.join("").trim().split("\n").map(line => JSON.parse(line).path), ["/first", "/second", ...paths]);
  assert.equal(output.listenerCount("drain"), 0);
});

test("stdout write failures are isolated and reported at shutdown, without replay", async () => {
  for (const mode of ["throw", "callback"]) {
    let writes = 0;
    const { respond, drain, output } = accessFixture((chunk, done) => {
      writes++;
      const failure = new Error("do not echo this");
      if (mode === "throw") throw failure;
      setImmediate(() => { done(failure); output.emit("error", failure); });
      return false;
    });
    assert.doesNotThrow(() => respond("/finished"));
    assert.equal(await drain(), false);
    assert.equal(writes, 1);
  }
});
