import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Worker } from "node:worker_threads";
import next from "next";
import { portalRoute, type Job, type Reply } from "./portal-routes";
import { PortalDispatch, readWorkerLimits, unavailable } from "./portal-dispatch";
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
      worker.on("message", (reply: "ready" | Reply) => {
        if (reply === "ready") {
          backoff = 250;
          dispatch.ready(lane);
          return resolve();
        }
        const res = dispatch.finish(lane, reply.id);
        if (!res || res.destroyed) return;
        const payload = Buffer.from(reply.body);
        res.writeHead(reply.status, {
          "cache-control": "private, no-store", ...reply.headers,
          "content-length": payload.length
        });
        res.end(payload);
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

async function main() {
  const { values } = parseArgs({ options: {
    port: { type: "string", short: "p" },
    hostname: { type: "string", short: "H" }
  } });
  const port = Number(values.port || process.env.PORT || 3000);
  const hostname = values.hostname || "0.0.0.0";
  const count = Number(process.env.PORTAL_API_WORKERS);
  if (!Number.isInteger(count) || count < 1 || !persistenceEnabled() || process.env.STUDY_GROUP_STORE !== "postgres") {
    throw new Error("API workers require PostgreSQL and a positive worker count");
  }
  const limits = readWorkerLimits(process.env);
  const app = next({ dev: false, hostname, port });
  const fallback = app.getRequestHandler();
  await app.prepare();
  const lanes = Array.from({ length: count }, newLane);
  const dispatch = new PortalDispatch(lanes, limits);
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
  const server = createServer((req, res) => {
    serve(req, res).catch(() => unavailable(res));
  });
  server.on("upgrade", app.getUpgradeHandler());
  server.listen(port, hostname, () => console.info("Portal ready", port, "API workers", count));
  function shutdown() {
    if (stopping) return;
    stopping = true;
    const idle = dispatch.close();
    // A stuck worker or incomplete upload must not hold the process forever on shutdown.
    setTimeout(() => { console.error("Portal shutdown did not drain"); process.exit(1); }, 10000).unref();
    server.close(async () => {
      await idle;
      await Promise.all(lanes.map(({ worker }) => worker.terminate()));
      await app.close();
      process.exit(0);
    });
  }
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

main().catch(error => {
  console.error("Portal startup failed", error instanceof Error ? error.message : "unexpected");
  process.exit(1);
});
