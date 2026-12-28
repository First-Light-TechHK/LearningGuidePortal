import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import {
  ADMIN_FAQS_CACHE_ENTRIES,
  ADMIN_FAQS_RETRY_MS,
  ADMIN_FAQS_TTL_MS,
  ADMIN_FAQS_WAIT_MS,
  ADMIN_SEARCHES_PER_MINUTE,
  ADMIN_CHAT_SUGGEST_TIMEOUT_MS,
  ADMIN_SUGGEST_TIMEOUT_MS,
  clearFaqCache,
  faqCacheSizes,
  createAdminHelpdeskClient
} from "../../modules/helpdesk/adminClient";

const BASE = "http://admin.local:3100";
const TOKEN = "local-test-admin-helpdesk-token";
const env = { ...process.env };
// v5 Part A (contract v6): Admin sends signals on every published FAQ.
const QUESTION = { id: "0192d4f0-7b6a-7c3e-9a10-1234567890ab", category: "account_technical", popular: true, question: "How do I reset my password?", answer: "Open **Sign in**, then Forgot password.", signals: [], updatedAt: "2026-10-28T08:30:00.000Z" };
const SUGGESTION = { id: "0192d4f0-7b6a-7c3e-9a10-0000000000aa", faqId: QUESTION.id, question: QUESTION.question, answer: QUESTION.answer };
const POPULAR = { popular: true, limit: 3 };
const RUN_ID = "0192d4f0-7b6a-7c3e-9a10-0000000000b2";
const ROOT_ID = "0192d4f0-7b6a-7c3e-9a10-0000000000b1";

type Call = { url: string; method: string; headers: Headers; body: string | null };

function stubFetch(handler: (call: Call, signal: AbortSignal | undefined) => Promise<Response> | Response) {
  const calls: Call[] = [];
  const fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const call = { url: String(input), method: init.method || "GET", headers: new Headers(init.headers), body: typeof init.body === "string" ? init.body : null };
    calls.push(call);
    return handler(call, init.signal ?? undefined);
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const logs: Array<Record<string, unknown>> = [];

beforeEach(() => {
  process.env.ADMIN_HELPDESK_BASE_URL = `${BASE}/`;
  process.env.ADMIN_HELPDESK_TOKEN = TOKEN;
  clearFaqCache();
  logs.length = 0;
});

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
  Object.assign(process.env, env);
});

test("timeouts and cache lifetime match the addendum", () => {
  assert.equal(ADMIN_FAQS_TTL_MS, 60_000);
  assert.equal(ADMIN_SUGGEST_TIMEOUT_MS, 4_000);
  // Admin thinks before a chat answer with a 15 s deadline (Admin da5ea62): Portal waits a little longer for the chat.
  assert.equal(ADMIN_CHAT_SUGGEST_TIMEOUT_MS, 16_000);
});

test("FAQs: Bearer token, locale + popular + limit query, cached for 60 s, then revalidated with If-None-Match", async () => {
  let clock = 1_000_000;
  const stub = stubFetch((call) => call.headers.get("if-none-match") === '"v1"' ? new Response(null, { status: 304, headers: { etag: '"v1"' } }) : json({ faqs: [QUESTION], etag: '"v1"' }, 200, { etag: '"v1"' }));
  const client = createAdminHelpdeskClient({ fetch: stub.fetch, now: () => clock, log: (line) => logs.push(line) });
  assert.deepEqual(await client.faqs("en-GB", POPULAR), [QUESTION]);
  assert.equal(stub.calls.length, 1);
  assert.equal(stub.calls[0].url, `${BASE}/api/integration/helpdesk/faqs?locale=en-GB&popular=true&limit=3`);
  assert.equal(stub.calls[0].headers.get("authorization"), `Bearer ${TOKEN}`);
  assert.equal(stub.calls[0].headers.get("if-none-match"), null);
  clock += ADMIN_FAQS_TTL_MS - 1;
  assert.deepEqual(await client.faqs("en-GB", POPULAR), [QUESTION]);
  assert.equal(stub.calls.length, 1, "served from cache inside 60 s");
  clock += 1;
  assert.deepEqual(await client.faqs("en-GB", POPULAR), [QUESTION]);
  assert.equal(stub.calls.length, 2);
  assert.equal(stub.calls[1].headers.get("if-none-match"), '"v1"');
  clock += 1000;
  await client.faqs("en-GB", POPULAR);
  assert.equal(stub.calls.length, 2, "a 304 restarts the 60 s window");
  await client.faqs("zh-CN", POPULAR);
  assert.equal(stub.calls.length, 3, "each locale has its own entry");
  assert.match(stub.calls[2].url, /locale=zh-CN/);
});

test("FAQs: stale data on error, null when nothing is cached; malformed rows (and unknown categories) are dropped", async () => {
  let clock = 0;
  let mode: "ok" | "fail" | "throw" = "fail";
  const stub = stubFetch(() => {
    if (mode === "throw") throw new TypeError("fetch failed");
    if (mode === "fail") return json({ type: "x", code: "boom" }, 500);
    return json({ faqs: [QUESTION, { id: 5 }, { ...QUESTION, id: "0192d4f0-7b6a-7c3e-9a10-1234567890ac", answer: null }, { ...QUESTION, id: "0192d4f0-7b6a-7c3e-9a10-1234567890ad", category: "billing" }, { ...QUESTION, id: "q2" }] });
  });
  const client = createAdminHelpdeskClient({ fetch: stub.fetch, now: () => clock, log: (line) => logs.push(line) });
  assert.equal(await client.faqs("en-GB", POPULAR), null, "nothing cached: hide the column");
  clock += ADMIN_FAQS_RETRY_MS;
  mode = "ok";
  assert.deepEqual(await client.faqs("en-GB", POPULAR), [QUESTION]);
  clock += ADMIN_FAQS_TTL_MS;
  mode = "throw";
  assert.deepEqual(await client.faqs("en-GB", POPULAR), [QUESTION], "stale on error");
  mode = "fail";
  assert.deepEqual(await client.faqs("en-GB", POPULAR), [QUESTION]);
  assert.ok(logs.some((line) => line.event === "admin_faqs_failed"));
  assert.ok(!JSON.stringify(logs).includes(TOKEN), "the token is never logged");
});

test("v5 Part A: FAQ signals are read in chip priority order, unknown ones (and open_ticket_waiting, not an FAQ) dropped; an older Admin's FAQ has none", async () => {
  const { signals: _none, ...older } = QUESTION;
  void _none;
  const tagged = { ...QUESTION, id: "0192d4f0-7b6a-7c3e-9a10-1234567890ae", signals: ["recent_purchase", "nope", "open_ticket_waiting", "payment_failed", 7] };
  const stub = stubFetch(() => json({ faqs: [older, tagged] }));
  const client = createAdminHelpdeskClient({ fetch: stub.fetch, log: (line) => logs.push(line) });
  const read = await client.faqs("en-GB", POPULAR);
  assert.deepEqual(read?.map((faq) => faq.signals), [[], ["payment_failed", "recent_purchase"]]);
});

test("a hanging Admin never holds the page: nothing cached -> hidden within the wait budget; the late answer is cached for the next load", async () => {
  assert.ok(ADMIN_FAQS_WAIT_MS <= 500, "the page waits at most half a second for Admin");
  let release: (response: Response) => void = () => undefined;
  const stub = stubFetch(() => new Promise<Response>((resolve) => { release = resolve; }));
  const client = createAdminHelpdeskClient({ fetch: stub.fetch, log: (line) => logs.push(line), timeouts: { wait: 40, faqs: 5_000 } });
  const started = Date.now();
  assert.equal(await client.faqs("en-GB", POPULAR), null);
  assert.ok(Date.now() - started < 1_000, `waited ${Date.now() - started} ms`);
  assert.equal(await client.faqs("en-GB", POPULAR), null, "a second load while the first request is still out");
  assert.equal(stub.calls.length, 1, "one request in flight per locale");
  assert.equal(logs.filter((line) => line.event === "admin_faqs_slow" && line.waitMs === 40).length, 2, "each page that went on without the data is logged");
  release(json({ faqs: [QUESTION] }));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(await client.faqs("en-GB", POPULAR), [QUESTION]);
  assert.equal(stub.calls.length, 1);
});

test("stale FAQs are served at once while they are revalidated in the background", async () => {
  let clock = 0;
  let hang = false;
  let release: (response: Response) => void = () => undefined;
  const stub = stubFetch(() => hang ? new Promise<Response>((resolve) => { release = resolve; }) : json({ faqs: [QUESTION] }, 200, { etag: '"v1"' }));
  const client = createAdminHelpdeskClient({ fetch: stub.fetch, now: () => clock, log: (line) => logs.push(line), timeouts: { wait: 5_000, faqs: 10_000 } });
  assert.deepEqual(await client.faqs("en-GB", POPULAR), [QUESTION]);
  clock += ADMIN_FAQS_TTL_MS;
  hang = true;
  const started = Date.now();
  assert.deepEqual(await client.faqs("en-GB", POPULAR), [QUESTION]);
  assert.ok(Date.now() - started < 1_000, "the stale copy does not wait for Admin");
  assert.equal(stub.calls.length, 2);
  release(json({ faqs: [{ ...QUESTION, question: "Updated?" }] }));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal((await client.faqs("en-GB", POPULAR))?.[0].question, "Updated?");
});

test("an outage costs one request per retry window, not one per page load", async () => {
  let clock = 0;
  const stub = stubFetch(() => json({ code: "down" }, 503));
  const client = createAdminHelpdeskClient({ fetch: stub.fetch, now: () => clock, log: (line) => logs.push(line) });
  assert.equal(await client.faqs("en-GB", POPULAR), null);
  assert.equal(await client.faqs("en-GB", POPULAR), null);
  clock += ADMIN_FAQS_RETRY_MS - 1;
  assert.equal(await client.faqs("en-GB", POPULAR), null);
  assert.equal(stub.calls.length, 1);
  clock += 1;
  assert.equal(await client.faqs("en-GB", POPULAR), null);
  assert.equal(stub.calls.length, 2);
  assert.equal(logs.filter((line) => line.event === "admin_faqs_failed").length, 2);
});

test("not configured: no request, FAQs null, no suggestion, outcome not delivered; env is read on every call", async () => {
  const stub = stubFetch(() => json({ faqs: [QUESTION] }));
  const client = createAdminHelpdeskClient({ fetch: stub.fetch });
  delete process.env.ADMIN_HELPDESK_TOKEN;
  assert.equal(await client.faqs("en-GB", POPULAR), null);
  assert.equal(await client.faq(QUESTION.id, "en-GB"), null);
  assert.equal(await client.suggest({ learnerId: "u1", locale: "en-GB", source: "submit", category: "other", subject: "s", message: "m", runId: RUN_ID, parentRunId: null }), null);
  assert.equal(await client.reportOutcome(SUGGESTION.id, "solved"), false);
  process.env.ADMIN_HELPDESK_TOKEN = TOKEN;
  process.env.ADMIN_HELPDESK_BASE_URL = "ftp://admin.local";
  assert.equal(await client.faqs("en-GB", POPULAR), null, "only http(s) base URLs");
  assert.equal(stub.calls.length, 0);
  process.env.ADMIN_HELPDESK_BASE_URL = BASE;
  assert.deepEqual(await client.faqs("en-GB", POPULAR), [QUESTION]);
  process.env.ADMIN_HELPDESK_TOKEN = `${TOKEN}-rotated`;
  clearFaqCache();
  await client.faqs("en-GB", POPULAR);
  assert.equal(stub.calls.at(-1)?.headers.get("authorization"), `Bearer ${TOKEN}-rotated`);
});

test("suggest (source submit): posts the learner's enquiry and returns the stored answer", async () => {
  const stub = stubFetch(() => json({ suggestion: SUGGESTION }));
  const client = createAdminHelpdeskClient({ fetch: stub.fetch });
  const input = { learnerId: "u1", locale: "en-GB" as const, source: "submit" as const, category: "technical_support" as const, subject: "Cannot log in", message: "It says invalid password", runId: RUN_ID, parentRunId: ROOT_ID };
  assert.deepEqual(await client.suggest(input), SUGGESTION);
  assert.equal(stub.calls[0].method, "POST");
  assert.equal(stub.calls[0].url, `${BASE}/api/integration/helpdesk/suggest`);
  assert.equal(stub.calls[0].headers.get("authorization"), `Bearer ${TOKEN}`);
  assert.equal(stub.calls[0].headers.get("content-type"), "application/json");
  assert.deepEqual(JSON.parse(stub.calls[0].body || ""), input);
});

test("suggest returns null on no match, any error, a malformed body, or the timeout", async () => {
  const input = { learnerId: "u1", locale: "zh-CN" as const, source: "chat" as const, message: "m", runId: RUN_ID, parentRunId: null };
  for (const handler of [
    () => json({ suggestion: null }),
    () => json({ type: "x" }, 429),
    () => json({ suggestion: { id: "x" } }),
    () => json({ suggestion: { ...SUGGESTION, faqId: "not-a-uuid" } }),
    () => json({ suggestion: { id: SUGGESTION.id, qaId: QUESTION.id, question: "q", answer: "a" } }),
    () => new Response("not json", { status: 200 }),
    () => { throw new TypeError("fetch failed"); }
  ]) {
    assert.equal(await createAdminHelpdeskClient({ fetch: stubFetch(handler).fetch, log: (line) => logs.push(line) }).suggest(input), null);
  }
  const hanging = stubFetch((_call, signal) => new Promise<Response>((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason));
  }));
  const started = Date.now();
  assert.equal(await createAdminHelpdeskClient({ fetch: hanging.fetch, timeouts: { chat: 50 } }).suggest(input), null);
  assert.ok(Date.now() - started < 2_000, "the timeout aborts the request");
});

test("outcome: posts { outcome } to the suggestion and reports whether Admin accepted it", async () => {
  const ok = stubFetch(() => new Response(null, { status: 204 }));
  assert.equal(await createAdminHelpdeskClient({ fetch: ok.fetch }).reportOutcome(SUGGESTION.id, "declined"), true);
  assert.equal(ok.calls[0].url, `${BASE}/api/integration/helpdesk/suggestions/${SUGGESTION.id}/outcome`);
  assert.equal(ok.calls[0].method, "POST");
  assert.deepEqual(JSON.parse(ok.calls[0].body || ""), { outcome: "declined" });
  assert.equal(ok.calls[0].headers.get("authorization"), `Bearer ${TOKEN}`);
  assert.equal(await createAdminHelpdeskClient({ fetch: stubFetch(() => json({}, 404)).fetch }).reportOutcome(SUGGESTION.id, "solved"), false);
  assert.equal(await createAdminHelpdeskClient({ fetch: stubFetch(() => { throw new Error("down"); }).fetch }).reportOutcome(SUGGESTION.id, "edited"), false);
});

test("suggest (chat / chip): source, and faqId only for a chip; optional fields are left out, not sent empty; runId and parentRunId always go last", async () => {
  const stub = stubFetch(() => json({ suggestion: SUGGESTION }));
  const client = createAdminHelpdeskClient({ fetch: stub.fetch });
  await client.suggest({ learnerId: "u1", locale: "en-GB", source: "chat", message: "reset email never arrives", runId: ROOT_ID, parentRunId: null });
  await client.suggest({ learnerId: "u1", locale: "zh-CN", source: "chip", message: QUESTION.question, faqId: QUESTION.id, runId: RUN_ID, parentRunId: ROOT_ID });
  assert.equal(stub.calls[0].body, JSON.stringify({ learnerId: "u1", locale: "en-GB", source: "chat", message: "reset email never arrives", runId: ROOT_ID, parentRunId: null }));
  assert.equal(stub.calls[1].body, JSON.stringify({ learnerId: "u1", locale: "zh-CN", source: "chip", message: QUESTION.question, faqId: QUESTION.id, runId: RUN_ID, parentRunId: ROOT_ID }));
});

test("traceparent (W3C): every Admin call carries one; the incoming request's trace is continued with a new span per call", async () => {
  const incoming = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
  const stub = stubFetch((call) => call.url.includes("/suggest") ? json({ suggestion: SUGGESTION }) : call.url.includes("/outcome") ? new Response(null, { status: 204 }) : call.url.includes("/faqs/") ? json(QUESTION) : json({ faqs: [QUESTION] }));
  const client = createAdminHelpdeskClient({ fetch: stub.fetch, traceparent: incoming });
  await client.faqs("en-GB", POPULAR);
  await client.faq(QUESTION.id, "en-GB");
  await client.suggest({ learnerId: "u1", locale: "en-GB", source: "chat", message: "m", runId: RUN_ID, parentRunId: null });
  await client.reportOutcome(SUGGESTION.id, "helpful");
  assert.equal(stub.calls.length, 4);
  const sent = stub.calls.map((call) => call.headers.get("traceparent") ?? "");
  for (const value of sent) assert.match(value, /^00-4bf92f3577b34da6a3ce929d0e0e4736-[0-9a-f]{16}-01$/);
  assert.equal(new Set(sent.map((value) => value.split("-")[2])).size, 4, "a new span id per call");
  assert.ok(!sent.some((value) => value.includes("00f067aa0ba902b7")), "never our caller's span id");
});

test("traceparent (W3C): without a valid incoming header each call starts a valid new trace", async () => {
  for (const traceparent of [undefined, null, "garbage", "ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"]) {
    const stub = stubFetch(() => json({ suggestion: null }));
    await createAdminHelpdeskClient({ fetch: stub.fetch, traceparent }).suggest({ learnerId: "u1", locale: "en-GB", source: "chat", message: "m", runId: RUN_ID, parentRunId: null });
    const value = stub.calls[0].headers.get("traceparent") ?? "";
    assert.match(value, /^00-[0-9a-f]{32}-[0-9a-f]{16}-00$/);
    assert.notEqual(value.split("-")[1], "4bf92f3577b34da6a3ce929d0e0e4736");
  }
});

test("outcome: the chat's helpful / not_helpful go to the same endpoint", async () => {
  const ok = stubFetch(() => json({ id: SUGGESTION.id, outcome: "helpful", changed: true }));
  const client = createAdminHelpdeskClient({ fetch: ok.fetch });
  assert.equal(await client.reportOutcome(SUGGESTION.id, "helpful"), true);
  assert.equal(await client.reportOutcome(SUGGESTION.id, "not_helpful"), true);
  assert.deepEqual(ok.calls.map((call) => JSON.parse(call.body || "")), [{ outcome: "helpful" }, { outcome: "not_helpful" }]);
});

test("FAQ list filters: category, search text and limit in a fixed order; each query is cached on its own", async () => {
  const stub = stubFetch(() => json({ faqs: [QUESTION] }));
  const client = createAdminHelpdeskClient({ fetch: stub.fetch });
  await client.faqs("zh-CN", { category: "payments_subscriptions", q: "invoice", limit: 50 });
  await client.faqs("zh-CN", { category: "payments_subscriptions", q: "invoice", limit: 50 });
  await client.faqs("zh-CN", { q: "发票" });
  await client.faqs("en-GB", { limit: 500 });
  assert.deepEqual(stub.calls.map((call) => call.url.replace(BASE, "")), [
    "/api/integration/helpdesk/faqs?locale=zh-CN&category=payments_subscriptions&q=invoice&limit=50",
    `/api/integration/helpdesk/faqs?locale=zh-CN&q=${encodeURIComponent("发票")}`,
    "/api/integration/helpdesk/faqs?locale=en-GB&limit=100"
  ]);
});

test("FAQ cache keeps at most ADMIN_FAQS_CACHE_ENTRIES queries (searches cannot grow it without bound)", async () => {
  const stub = stubFetch(() => json({ faqs: [QUESTION] }));
  // One search a second stays inside the per-minute search budget.
  let clock = 5_000_000;
  const client = createAdminHelpdeskClient({ fetch: stub.fetch, now: () => (clock += 1_000) });
  for (let index = 0; index <= ADMIN_FAQS_CACHE_ENTRIES; index += 1) await client.faqs("en-GB", { q: `query ${index}` });
  await client.faqs("en-GB", { q: `query ${ADMIN_FAQS_CACHE_ENTRIES}` });
  assert.equal(stub.calls.length, ADMIN_FAQS_CACHE_ENTRIES + 1, "the newest entry is still cached");
  await client.faqs("en-GB", { q: "query 0" });
  assert.equal(stub.calls.length, ADMIN_FAQS_CACHE_ENTRIES + 2, "the oldest entry was evicted");
});

test("single FAQ: GET /faqs/{id}?locale=, bare or wrapped as { faq }; 404 and bad ids are null; cached", async () => {
  let mode: "bare" | "wrapped" | "missing" = "bare";
  const stub = stubFetch(() => mode === "missing" ? json({ code: "not_found" }, 404) : json(mode === "bare" ? QUESTION : { faq: QUESTION }));
  const client = createAdminHelpdeskClient({ fetch: stub.fetch });
  assert.deepEqual(await client.faq(QUESTION.id.toUpperCase(), "en-GB"), QUESTION);
  assert.equal(stub.calls[0].url, `${BASE}/api/integration/helpdesk/faqs/${QUESTION.id}?locale=en-GB`);
  assert.deepEqual(await client.faq(QUESTION.id, "en-GB"), QUESTION);
  assert.equal(stub.calls.length, 1, "cached");
  mode = "wrapped";
  assert.deepEqual(await client.faq(QUESTION.id, "zh-CN"), QUESTION);
  mode = "missing";
  const other = "0192d4f0-7b6a-7c3e-9a10-1234567890ff";
  assert.equal(await client.faq(other, "en-GB"), null);
  assert.equal(await client.faq("../../tickets", "en-GB"), null);
  assert.equal(stub.calls.length, 3, "a bad id never reaches Admin");
});

test("searches and deep links have their own bounded cache: unique ?q= values never evict the popular list", async () => {
  let clock = 9_000_000;
  let down = false;
  const stub = stubFetch(() => (down ? json({}, 503) : json({ faqs: [QUESTION] })));
  const client = createAdminHelpdeskClient({ fetch: stub.fetch, now: () => clock, log: () => undefined });
  await client.faqs("en-GB", POPULAR);
  for (let index = 0; index < ADMIN_FAQS_CACHE_ENTRIES + 20; index += 1) {
    clock += 600; // inside the per-minute search budget
    await client.faqs("en-GB", { q: `unique ${index}`, limit: 50 });
  }
  assert.deepEqual(faqCacheSizes(), { lists: 1, searches: ADMIN_FAQS_CACHE_ENTRIES, failed: 0 });
  // Admin goes down: the popular list is still there to serve stale.
  down = true;
  clock += 60_000;
  assert.deepEqual(await client.faqs("en-GB", POPULAR), [QUESTION]);
});

test("failed lookups are remembered in a bounded map: an outage plus unique ?q= values cannot grow memory", async () => {
  let clock = 20_000_000;
  const stub = stubFetch(() => json({}, 503));
  const client = createAdminHelpdeskClient({ fetch: stub.fetch, now: () => (clock += 1_000), log: () => undefined });
  for (let index = 0; index < ADMIN_FAQS_CACHE_ENTRIES * 3; index += 1) assert.equal(await client.faqs("en-GB", { q: `outage ${index}` }), null);
  assert.ok(faqCacheSizes().failed <= ADMIN_FAQS_CACHE_ENTRIES, `failed keys: ${faqCacheSizes().failed}`);
});

test("uncached searches and deep links are throttled per instance: over ADMIN_SEARCHES_PER_MINUTE Admin is not asked", async () => {
  let clock = 30_000_000;
  const stub = stubFetch(() => json({ faqs: [QUESTION] }));
  const client = createAdminHelpdeskClient({ fetch: stub.fetch, now: () => clock, log: (line) => logs.push(line) });
  assert.equal(ADMIN_SEARCHES_PER_MINUTE, 120);
  for (let index = 0; index < ADMIN_SEARCHES_PER_MINUTE; index += 1) assert.ok(await client.faqs("en-GB", { q: `burst ${index}` }));
  assert.equal(await client.faqs("en-GB", { q: "one too many" }), null);
  assert.equal(await client.faq("0192d4f0-7b6a-7c3e-9a10-00000000beef", "en-GB"), null);
  assert.equal(stub.calls.length, ADMIN_SEARCHES_PER_MINUTE, "Admin is not asked over the budget");
  assert.ok(logs.some((line) => line.event === "admin_faqs_throttled"));
  assert.ok(await client.faqs("en-GB", { q: "burst 3" }), "a cached search is still answered");
  assert.ok(await client.faqs("en-GB", POPULAR), "lists are never throttled");
  clock += 60_001;
  assert.ok(await client.faqs("en-GB", { q: "one too many" }), "the budget refills after a minute");
});

test("search text is normalised before it becomes a cache key: case and spacing do not make a new Admin call", async () => {
  const stub = stubFetch(() => json({ faqs: [QUESTION] }));
  const client = createAdminHelpdeskClient({ fetch: stub.fetch });
  await client.faqs("en-GB", { q: "  Invoice   PDF " });
  await client.faqs("en-GB", { q: "invoice pdf" });
  assert.equal(stub.calls.length, 1);
  assert.equal(stub.calls[0].url, `${BASE}/api/integration/helpdesk/faqs?locale=en-GB&q=invoice+pdf`);
});

// ---------------------------------------------------------------- v3: "You might be asking" alternatives (helpdesk-v3-alternatives-rating §1)

const ALT_A = { faqId: "0192d4f0-7b6a-7c3e-9a10-0000000000a1", question: "How do I reset my password?" };
const ALT_B = { faqId: "0192d4f0-7b6a-7c3e-9a10-0000000000a2", question: "Where can I find my invoice?" };
const ALT_C = { faqId: "0192d4f0-7b6a-7c3e-9a10-0000000000a3", question: "How do I change my subscription?" };

test("suggestReply: the answer and Admin's alternatives; suggest() still returns only the answer", async () => {
  const input = { learnerId: "u1", locale: "en-GB" as const, source: "submit" as const, category: "technical_support" as const, subject: "s", message: "m", runId: RUN_ID, parentRunId: null };
  const answered = stubFetch(() => json({ suggestion: SUGGESTION, alternatives: [] }));
  assert.deepEqual(await createAdminHelpdeskClient({ fetch: answered.fetch }).suggestReply(input), { suggestion: SUGGESTION, alternatives: [] });
  const offered = stubFetch(() => json({ suggestion: null, alternatives: [ALT_A, { faqId: ALT_B.faqId.toUpperCase(), question: ALT_B.question }] }));
  const client = createAdminHelpdeskClient({ fetch: offered.fetch });
  assert.deepEqual(await client.suggestReply(input), { suggestion: null, alternatives: [ALT_A, ALT_B] }, "ids are lower-cased");
  assert.equal(await client.suggest(input), null, "suggest() keeps its v2 meaning");
  assert.deepEqual(JSON.parse(offered.calls[0].body || ""), input, "the request is unchanged (no model is asked for alternatives; Portal sends nothing new)");
});

test("suggestReply: an older Admin without alternatives, malformed, duplicate or extra items, and alternatives next to an answer all read safely", async () => {
  const input = { learnerId: "u1", locale: "zh-CN" as const, source: "chat" as const, message: "m", runId: RUN_ID, parentRunId: null };
  const read = async (body: unknown) => createAdminHelpdeskClient({ fetch: stubFetch(() => json(body)).fetch, log: (line) => logs.push(line) }).suggestReply(input);
  assert.deepEqual(await read({ suggestion: null }), { suggestion: null, alternatives: [] }, "v2 Admin: no field");
  assert.deepEqual(await read({ suggestion: null, alternatives: "nope" }), { suggestion: null, alternatives: [] });
  assert.deepEqual(await read({ suggestion: null, alternatives: [ALT_A, { faqId: "x", question: "q" }, { faqId: ALT_B.faqId }, { faqId: ALT_C.faqId, question: "" }, null, ALT_A, ALT_B, ALT_C, { faqId: "0192d4f0-7b6a-7c3e-9a10-0000000000a4", question: "Fourth" }] }),
    { suggestion: null, alternatives: [ALT_A, ALT_B, ALT_C] }, "malformed dropped, duplicates once, at most 3");
  assert.deepEqual(await read({ suggestion: null, alternatives: [{ ...ALT_A, question: "Q".repeat(250) }] }), { suggestion: null, alternatives: [{ faqId: ALT_A.faqId, question: "Q".repeat(200) }] }, "a question is clipped to 200 code points as stored");
  assert.deepEqual(await read({ suggestion: SUGGESTION, alternatives: [ALT_A] }), { suggestion: SUGGESTION, alternatives: [] }, "alternatives only stand in for a missing answer");
  assert.deepEqual(await read({ suggestion: { ...SUGGESTION, faqId: "bad" }, alternatives: [ALT_A] }), { suggestion: null, alternatives: [] }, "a malformed body is a failure: nothing at all");
});

test("suggestReply: not configured, any error or the timeout is no answer and no alternatives", async () => {
  const input = { learnerId: "u1", locale: "en-GB" as const, source: "submit" as const, category: "other" as const, subject: "s", message: "m", runId: RUN_ID, parentRunId: null };
  for (const handler of [() => json({ type: "x" }, 429), () => new Response("not json", { status: 200 }), () => { throw new TypeError("fetch failed"); }]) {
    assert.deepEqual(await createAdminHelpdeskClient({ fetch: stubFetch(handler).fetch, log: () => undefined }).suggestReply(input), { suggestion: null, alternatives: [] });
  }
  const hanging = stubFetch((_call, signal) => new Promise<Response>((_resolve, reject) => { signal?.addEventListener("abort", () => reject(signal.reason)); }));
  assert.deepEqual(await createAdminHelpdeskClient({ fetch: hanging.fetch, timeouts: { suggest: 50 }, log: () => undefined }).suggestReply(input), { suggestion: null, alternatives: [] });
  delete process.env.ADMIN_HELPDESK_TOKEN;
  const unused = stubFetch(() => json({ suggestion: null, alternatives: [ALT_A] }));
  assert.deepEqual(await createAdminHelpdeskClient({ fetch: unused.fetch }).suggestReply(input), { suggestion: null, alternatives: [] });
  assert.equal(unused.calls.length, 0);
});

test("v3 shownFaqIds: the FAQs this conversation already showed go after faqId, before the run ids; only when there are some; lower-case UUIDs, at most 20", async () => {
  const stub = stubFetch(() => json({ suggestion: null, alternatives: [] }));
  const client = createAdminHelpdeskClient({ fetch: stub.fetch });
  const base = { learnerId: "u1", locale: "en-GB" as const, source: "chat" as const, message: "still locked", runId: RUN_ID, parentRunId: ROOT_ID };
  await client.suggestReply({ ...base, shownFaqIds: [ALT_A.faqId, ALT_B.faqId.toUpperCase()] });
  assert.equal(stub.calls[0].body, JSON.stringify({ learnerId: "u1", locale: "en-GB", source: "chat", message: "still locked", shownFaqIds: [ALT_A.faqId, ALT_B.faqId], runId: RUN_ID, parentRunId: ROOT_ID }));
  await client.suggestReply({ ...base, source: "chip", faqId: QUESTION.id, shownFaqIds: [ALT_A.faqId] });
  assert.equal(stub.calls[1].body, JSON.stringify({ learnerId: "u1", locale: "en-GB", source: "chip", message: "still locked", faqId: QUESTION.id, shownFaqIds: [ALT_A.faqId], runId: RUN_ID, parentRunId: ROOT_ID }));
  await client.suggestReply({ ...base, shownFaqIds: [] });
  assert.equal("shownFaqIds" in JSON.parse(stub.calls[2].body || ""), false, "none: left out, as an older Portal sent it");
  // Admin refuses a malformed id or more than 20 with 400 (which would lose the answer): drop bad ids, repeats, and keep the first 20.
  const many = Array.from({ length: 25 }, (_, index) => `0192d4f0-7b6a-7c3e-9a10-0000000001${String(index).padStart(2, "0")}`);
  await client.suggestReply({ ...base, shownFaqIds: ["faq-1", many[0], many[0], ...many.slice(1)] });
  assert.deepEqual(JSON.parse(stub.calls[3].body || "").shownFaqIds, many.slice(0, 20));
});

test("suggestReply waits by source: the submit-time suggestion gives up at its short timeout, the chat waits for a thinking Admin", async () => {
  const slow = () => stubFetch((_call, signal) => new Promise<Response>((resolve, reject) => {
    const timer = setTimeout(() => resolve(json({ suggestion: SUGGESTION, alternatives: [] })), 80);
    signal?.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); });
  }));
  const timeouts = { suggest: 20, chat: 400 };
  const base = { learnerId: "u1", locale: "en-GB" as const, message: "m", runId: RUN_ID, parentRunId: null };
  const submit = await createAdminHelpdeskClient({ fetch: slow().fetch, timeouts, log: (line) => logs.push(line) }).suggestReply({ ...base, source: "submit", category: "technical_support", subject: "s" });
  assert.deepEqual(submit, { suggestion: null, alternatives: [] }, "the form never waits long");
  for (const source of ["chat", "chip"] as const) {
    const chat = await createAdminHelpdeskClient({ fetch: slow().fetch, timeouts, log: (line) => logs.push(line) }).suggestReply({ ...base, source });
    assert.deepEqual(chat.suggestion, SUGGESTION, `${source}: answered after 80 ms`);
  }
});

test("M39 single FAQ: a confirmed update and withdrawal replace a previously cached article", async () => {
  let clock = 1_000_000;
  let version: "first" | "second" | "withdrawn" = "first";
  const updated = { ...QUESTION, answer: "This published answer was updated." };
  const stub = stubFetch(() => version === "withdrawn"
    ? json({ code: "not_found" }, 404)
    : json(version === "first" ? QUESTION : updated, 200, { etag: version === "first" ? '"v1"' : '"v2"' }));
  const client = createAdminHelpdeskClient({ fetch: stub.fetch, now: () => clock });
  assert.deepEqual(await client.faq(QUESTION.id, "en-GB"), QUESTION);

  version = "second";
  clock += ADMIN_FAQS_TTL_MS;
  assert.deepEqual(await client.faq(QUESTION.id, "en-GB"), QUESTION);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await client.faq(QUESTION.id, "en-GB"), updated);

  version = "withdrawn";
  clock += ADMIN_FAQS_TTL_MS;
  assert.deepEqual(await client.faq(QUESTION.id, "en-GB"), updated);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await client.faq(QUESTION.id, "en-GB"), null);
  assert.deepEqual(stub.calls.map((call) => call.headers.get("if-none-match")), [null, '"v1"', '"v2"']);
});
