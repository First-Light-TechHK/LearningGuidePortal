import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Worker } from "node:worker_threads";
import next from "next";
import { portalRuntime } from "@/services/portalRuntime";
import { portalRoute, type Job, type Reply } from "./portal-routes";
import { type Lane, PortalDispatch, readWorkerLimits, unavailable } from "./portal-dispatch";
import { persistenceEnabled } from "@/services/persistence/config";

// Match the compression negotiation in the Next router on the same release.
const compress = createRequire(__filename)("next/dist/compiled/compression")();
let stopping = false;

function newWorker() {
  return new Worker(join(__dirname, "portal-worker.cjs"), { workerData: { portalApi: true } });
}

function newLane() {
  return { worker: newWorker(), active: new Map<number, ServerResponse>(), available: false };
}

async function closeLane({ worker, available }: ReturnType<typeof newLane>) {
  if (available && worker.threadId !== -1) {
    // Dispatch is already idle. End the pool in its owning JS runtime.
    await new Promise<void>((resolve, reject) => {
      worker.once("exit", () => reject(new Error("Worker exited during shutdown")));
      worker.once("message", reply => reply === "drained" ? resolve() : reject(new Error("Unexpected worker acknowledgement")));
      worker.postMessage("drain");
    });
  }
  await worker.terminate();
}

async function executor(lane: ReturnType<typeof newLane>, dispatch: PortalDispatch) {
  let backoff = 250;
  async function connect(worker: Worker) {
    await new Promise<void>((resolve, reject) => {
      worker.on("error", error => { console.error("API worker failed", error.name); reject(error); });
      worker.on("exit", () => {
        const started = lane.available;
        dispatch.failed(lane);
        if (started) replace();
        else reject(new Error("API worker stopped before startup"));
      });
      worker.on("message", (reply: "ready" | "drained" | Reply) => {
        if (reply === "drained") return;
        if (reply === "ready") {
          backoff = 250;
          dispatch.ready(lane);
          return resolve();
        }
        sendReply(dispatch, lane, reply);
      });
    });
  }
  function replace() {
    if (stopping) return;
    setTimeout(() => {
      if (stopping) return;
      // Only the failed worker is replaced. The other lanes keep serving.
      try { connect(lane.worker = newWorker()).catch(replace); }
      catch { replace(); }
    }, backoff).unref();
    backoff = Math.min(10000, backoff * 2);
  }
  await connect(lane.worker);
}

function sendReply(dispatch: PortalDispatch, lane: Lane, reply: Reply) {
  const res = dispatch.finish(lane, reply.id);
  if (!res || res.destroyed) return;
  const payload = Buffer.from(reply.body);
  res.writeHead(reply.status, {
    "cache-control": "private, no-store", ...reply.headers,
    "content-length": payload.length
  });
  res.end(payload);
}

async function directDispatch(limits: ReturnType<typeof readWorkerLimits>) {
  // Load the existing server bundle in this HTTP process. The same route
  // guards, bounded queue, authentication and response encoding apply.
  const api: typeof import("./portal-worker") = createRequire(__filename)("./portal-worker.cjs");
  await api.prepare();
  const lane: Lane = {
    available: true,
    active: new Map(),
    worker: { postMessage(job) {
      void api.execute(job).then(reply => sendReply(dispatch, lane, reply));
    } }
  };
  const dispatch = new PortalDispatch([lane], limits);
  return dispatch;
}

async function waitForPeer() {
  if (!process.send || !["0", "1"].includes(process.env.PORTAL_HTTP_SLOT ?? "")) {
    throw new Error("Two HTTP processes must start through the launcher");
  }
  await new Promise<void>(resolve => {
    function ready(message: unknown) {
      if (message !== "lg:listen") return;
      process.off("message", ready);
      resolve();
    }
    process.on("message", ready);
    process.channel?.ref();
    process.send?.("lg:prepared");
  });
}

async function main() {
  const { values } = parseArgs({ options: {
    port: { type: "string", short: "p" },
    hostname: { type: "string", short: "H" }
  } });
  const port = Number(values.port || process.env.PORT || 3000);
  const hostname = values.hostname || "0.0.0.0";
  const pair = process.env.PORTAL_HTTP_PROCESSES === "2";
  const count = pair ? 0 : Number(process.env.PORTAL_API_WORKERS);
  if ((!pair && (!Number.isInteger(count) || count < 1)) || !persistenceEnabled() || process.env.STUDY_GROUP_STORE !== "postgres") {
    throw new Error("API workers require PostgreSQL and a positive worker count");
  }
  const limits = readWorkerLimits(process.env);
  const app = next({ dev: false, hostname, port });
  const fallback = app.getRequestHandler();
  await app.prepare();
  const lanes = Array.from({ length: count }, newLane);
  const dispatch = pair ? await directDispatch(limits) : new PortalDispatch(lanes, limits);
  await Promise.all(lanes.map(lane => executor(lane, dispatch)));
  let id = 0, reading = 0;
  async function serve(req: IncomingMessage, res: ServerResponse) {
    const { method = "GET", url = "/" } = req;
    const route = portalRoute(method, url, req.headers);
    if (!route) return fallback(req, res);
    compress(req, res, () => {});
    let body: Buffer | undefined;
    if (method === "POST") {
      if (!dispatch.canReadBody(reading)) return unavailable(res, true);
      reading++;
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        body = Buffer.concat(chunks);
      } finally { reading--; }
    }
    const scheme = req.headers["x-forwarded-proto"] === "https" ? "https" : "http";
    // Use the transport's own origin, never a client-provided URL authority.
    const job: Job = { id: ++id, route, method, url: scheme + "://" + hostname + ":" + port + url, headers: req.headers, body };
    dispatch.submit(job, res);
  }
  const handlers = new Set<Promise<unknown>>();
  const server = createServer((req, res) => {
    if (stopping) {
      res.setHeader("connection", "close");
      return unavailable(res, true);
    }
    const handler = serve(req, res).catch(() => unavailable(res));
    handlers.add(handler);
    void handler.finally(() => handlers.delete(handler));
  });
  // Use the same unbundled hook installed by the launcher.
  const drainAccess: () => Promise<boolean> = createRequire(__filename)(
    join(process.cwd(), "scripts/access-log.cjs")
  ).batchAccess(server);
  const runtime = portalRuntime();
  const upgrade = app.getUpgradeHandler();
  const upgrades = new Set<import("node:stream").Duplex>();
  server.on("upgrade", (request, socket, head) => {
    if (stopping) return socket.destroy();
    upgrades.add(socket);
    socket.once("close", () => upgrades.delete(socket));
    return upgrade(request, socket, head);
  });

  function shutdown(deadline = now() + 10000) {
    if (stopping) return;
    stopping = true;
    if (runtime) runtime.draining = true;
    setTimeout(() => {
      console.error("Portal shutdown did not drain");
      process.exit(1);
    }, Math.max(1, deadline - now() - 100)).unref();
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    for (const socket of upgrades) socket.end();
    async function finish() {
      // A client disconnect can precede the actual end of its Next handler.
      await Promise.all([closed, dispatch.close(), ...handlers, runtime?.drain?.(deadline),
        ...Array.from(runtime?.stops ?? [], stop => stop())]);
      await Promise.all(lanes.map(closeLane));
      await app.close();
      await Promise.all(Array.from(runtime?.closePools ?? [], close => close()));
      process.exit((await drainAccess()) ? 0 : 1);
    }
    void finish().catch(() => {
      console.error("Portal shutdown failed");
      process.exit(1);
    });
  }
  function now() { return Number(process.hrtime.bigint()) / 1e6; }
  process.on("SIGTERM", () => shutdown());
  process.on("SIGINT", () => shutdown());
  if (runtime) runtime.stop = shutdown;
  if (runtime?.draining) return shutdown();
  if (pair) await waitForPeer();
  if (stopping) return;
  server.listen(port, hostname, () => {
    if (stopping) return server.close();
    if (runtime) {
      runtime.ready = true;
      runtime.startJobs?.();
    }
    console.info("Portal ready", port, "API workers", count);
  });
}

main().catch(error => {
  console.error("Portal startup failed", error instanceof Error ? error.message : "unexpected");
  process.exit(1);
});
