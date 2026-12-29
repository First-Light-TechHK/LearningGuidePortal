"use strict";

function accessPath(url) {
  const path = String(url || "/").split("?")[0].split("#")[0];
  return path.startsWith("/") ? path : "/";
}

function headerValue(req, name) {
  const value = req && req.headers && req.headers[name];
  const text = Array.isArray(value) ? value[0] : value;
  return String(text || "").slice(0, 180);
}

function accessLogLine({ method, host, path, status, durationMs, outcome, ua }) {
  return JSON.stringify({ type: "access", method, host, path, status, durationMs, outcome, ua });
}

function logAccess(req, res, started, outcome, write = (line) => process.stdout.write(line)) {
  write(`${accessLogLine({
    method: (req && req.method) || "GET",
    host: headerValue(req, "host"),
    path: accessPath(req && req.url),
    status: res && typeof res.statusCode === "number" ? res.statusCode : null,
    durationMs: Date.now() - started,
    outcome,
    ua: headerValue(req, "user-agent")
  })}\n`);
}

function bindAccess(req, res, started, write) {
  let logged = false;
  const emit = (outcome) => {
    if (logged) return;
    logged = true;
    try { logAccess(req, res, started, outcome, write); } catch { /* An access line must not affect the response. */ }
  };
  res.on("finish", () => emit("finish"));
  res.on("close", () => emit(res.writableFinished ? "finish" : "aborted"));
}

// The preloaded HTTP hook and the worker server share this module. Only
// the explicitly selected server batches lines. Plain Next keeps its writer.
const accessWriter = Symbol("accessWriter");
function batchAccess(server, output = process.stdout) {
  const limit = 16 * 1024;
  let chunk = "", bytes = 0, timer;
  let blocked = false, failed = false, pending = 0, resolveDrain;

  function failedWrite() {
    if (failed) return;
    failed = true;
    // The sink may have written part of a batch. Never replay it or expose
    // the error object, which can contain request data.
    console.error("Portal access log output failed");
  }
  output.on("error", failedWrite);
  function written(error) {
    if (error) failedWrite();
    if (--pending === 0) resolveDrain?.();
  }
  function resume() {
    blocked = false;
    flush();
  }
  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (!bytes) return;
    const data = chunk;
    chunk = "";
    bytes = 0;
    pending++;
    try {
      if (!output.write(data, written) && !blocked) {
        blocked = true;
        output.once("drain", resume);
      }
    } catch (error) { written(error); }
  }
  server[accessWriter] = line => {
    const length = Buffer.byteLength(line);
    if (bytes + length > limit) flush();
    chunk += line;
    bytes += length;
    // During backpressure keep just one partial batch here. Full batches
    // still go to the stream's ordered queue without blocking responses.
    if (bytes >= limit) flush();
    else if (!blocked && !timer) timer = setTimeout(flush, 8);
  };
  return async function drain() {
    flush();
    if (pending) await new Promise(resolve => { resolveDrain = resolve; });
    // An error event can follow the final write callback on the next tick.
    await new Promise(resolve => setImmediate(resolve));
    output.off("drain", resume);
    output.off("error", failedWrite);
    return !failed;
  };
}

const KEEP_ALIVE_MS = 121000;
const HEADERS_TIMEOUT_MS = 122000;

// Only during terminal drain. Next's SIGTERM cleanup also closes this
// listener before running its own hooks. Share the native callback result,
// including failures, without closing the socket a second time.
function drainNext(server) {
  const closed = new Promise(resolve => server.close(resolve));
  server.close = callback => {
    if (callback) closed.then(error => callback.call(server, error));
    return server;
  };
  return closed;
}

function holdConnection(server) {
  const runtime = globalThis.__lgAssessmentShutdown;
  // In plain Next mode the CLI owns the listener and receives SIGTERM
  // after its existing requests and the background jobs have drained.
  if (runtime && !process.env.PORTAL_API_WORKERS && process.env.PORTAL_HTTP_PROCESSES !== "2") {
    server.once("listening", () => {
      if (runtime.draining) return drainNext(server);
      runtime.ready = true;
      runtime.startJobs?.();
      runtime.closeHTTP = () => drainNext(server);
    });
  }
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.keepAliveTimeout = KEEP_ALIVE_MS;
  // server.close() reaps connections that are idle when shutdown begins.
  // A response finishing later may leave another one idle for 121 seconds.
  let reapScheduled = false;
  function afterResponse() {
    if (server.listening || reapScheduled) return;
    reapScheduled = true;
    setImmediate(() => {
      reapScheduled = false;
      if (!server.listening) server.closeIdleConnections();
    });
  }
  server.on("request", (req, res) => {
    bindAccess(req, res, Date.now(), server[accessWriter]);
    res.once("finish", afterResponse);
  });
}

function patchCreateServer(mod) {
  if (!mod || typeof mod.createServer !== "function" || mod.createServer.accessLog) return;
  const original = mod.createServer;
  function createServer(...args) {
    const server = original.apply(this, args);
    holdConnection(server);
    return server;
  }
  createServer.accessLog = true;
  mod.createServer = createServer;
}

function installAccessLog() {
  patchCreateServer(require("http"));
  patchCreateServer(require("https"));
}

module.exports = { accessPath, accessLogLine, logAccess, bindAccess, batchAccess, holdConnection, KEEP_ALIVE_MS, HEADERS_TIMEOUT_MS, installAccessLog };
