import { parentPort } from "node:worker_threads";
import { NextRequest } from "next/server";
import { GET as me } from "@/app/api/auth/me/route";
import { GET as learning } from "@/app/api/my-learning/route";
import { GET as inbox } from "@/app/api/my-learning/notifications/route";
import { POST as notificationRead } from "@/app/api/my-learning/notifications/read/route";
import { GET as detail } from "@/app/api/portal/courses/[slug]/route";
import { GET as groups } from "@/app/api/study-groups/route";
import * as bookmarks from "@/app/api/study/bookmarks/route";
import { adminHostDecision } from "@/services/adminHost";
import { ensureSchema, getPool } from "@/services/persistence/db";
import type { Job, Reply } from "./portal-routes";

// Use the application's actual handlers. No user, access or response cache.
export async function handle(job: Job): Promise<Response> {
  const headers = new Headers();
  for (const [name, value] of Object.entries(job.headers)) {
    if (Array.isArray(value)) for (const item of value) headers.append(name, item);
    else if (value !== undefined) headers.set(name, value);
  }
  const request = new NextRequest(job.url, { headers, method: job.method, body: job.body as BodyInit | undefined });
  const decision = adminHostDecision(request);
  if (decision.status === 404) return new Response("Not Found", { status: 404 });
  if (decision.status === 307 && decision.location) return new Response(null, { status: 307, headers: { location: decision.location } });
  switch (job.route) {
    case "me": return me(request);
    case "learning": return learning(request);
    case "inbox": return inbox(request);
    case "notificationRead": return notificationRead(request);
    case "groups": return groups(request);
    case "bookmarks": return job.method === "POST" ? bookmarks.POST(request) : bookmarks.GET(request);
    default: return detail(request, { params: Promise.resolve(job.route) });
  }
}

export async function prepare() {
  await ensureSchema();
}

export async function execute(job: Job): Promise<Reply> {
  try {
    const response = await handle(job);
    const body = await response.arrayBuffer();
    return { id: job.id, status: response.status, headers: Object.fromEntries(response.headers), body };
  } catch (error) {
    console.error("Portal request failed", error instanceof Error ? error.name : "unexpected");
    return { id: job.id, status: 500, headers: { "cache-control": "no-store" }, body: new ArrayBuffer(0) };
  }
}

async function start() {
  const port = parentPort;
  if (!port) return;
  await prepare();
  port.on("message", async (job: Job | "drain") => {
    if (job === "drain") {
      await getPool().end();
      port.postMessage("drained");
      return;
    }
    const reply = await execute(job);
    port.postMessage(reply, [reply.body]);
  });
  port.postMessage("ready");
}

if (parentPort) void start();
