import test from "node:test";
import assert from "node:assert/strict";
import { sendReportingEvent, saveAnalyticsPreference } from "@/components/portal/reportingClient";

test("delivery retries only transient failures for the same opening and stops on consent or identity change", async t => {
  const storage = new Map<string, string>();
  const posts: string[] = [];
  const headers: Array<Headers> = [];
  const id = "3e96ceaa-497d-40ea-b593-d3b9722d5307";
  let statuses: number[] = [];
  let during: (() => void) | undefined;
  const stub = (key: string, value: unknown) => {
    const before = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => { if (before) Object.defineProperty(globalThis, key, before); else Reflect.deleteProperty(globalThis, key); });
  };
  stub("window", new EventTarget());
  // Exercise the same consent, cancellation and retry path in browsers with
  // AbortController but without AbortSignal.any or AbortSignal.timeout.
  stub("AbortSignal", {});
  stub("location", new URL("https://site.example/lesson"));
  stub("document", { cookie: "" });
  stub("localStorage", { getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) });
  stub("fetch", async (_url: string, init: RequestInit) => {
    if (init.method !== "POST") return Response.json({ enabled: true }, { headers: { "x-reporting-context": "scoped" } });
    posts.push(String(init.body));
    headers.push(new Headers(init.headers));
    during?.();
    const status = statuses.shift();
    if (!status) throw new Error("offline");
    return new Response(null, { status });
  });
  const send = () => sendReportingEvent(id, "lesson", "course", "lesson");
  saveAnalyticsPreference("optional");
  statuses = [503, 204];
  await Promise.all([send(), send()]);
  assert.equal(posts.length, 2);
  assert.equal(new Set(posts).size, 1);
  assert.equal(JSON.parse(posts[0]).id, id);
  assert.ok(headers.every(h => h.get("x-reporting-context") === "scoped"));
  for (const status of [400, 403, 409]) {
    posts.length = 0;
    statuses = [status, 204];
    await send();
    assert.equal(posts.length, 1);
  }
  posts.length = 0;
  statuses = [0, 429, 503, 204];
  await send();
  assert.equal(posts.length, 3);
  posts.length = 0;
  statuses = [503, 204];
  during = () => saveAnalyticsPreference("essential");
  await send();
  assert.equal(posts.length, 1);
  assert.equal(storage.has("learning-guide-analytics-id"), false);
  saveAnalyticsPreference("optional");
  statuses = [503, 204];
  during = () => storage.set("learning-guide-analytics-id", crypto.randomUUID());
  posts.length = 0;
  await send();
  assert.equal(posts.length, 1);
});
