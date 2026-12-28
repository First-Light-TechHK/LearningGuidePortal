import assert from "node:assert/strict";
import { test } from "node:test";
import { createInbox } from "../../components/portal/notificationSync";

const query = { locale: "en-GB", filter: "unread", limit: 20 } as const;
const reply = (count: number, id?: string) => Response.json({
  ok: true, unreadCount: count, total: count, items: [], nextCursor: null,
  notification: id ? { id, read: true, readAt: "2026-11-20T12:00:00Z" } : undefined
});
function deferred() {
  let release!: (response: Response) => void;
  const promise = new Promise<Response>(resolve => { release = resolve; });
  return { release, promise };
}

test("a pre-write filter response cannot revive a read notification", async t => {
  const delayed = deferred();
  const inbox = createInbox(query.locale);
  const requests: string[] = [], counts: number[] = [];
  inbox.listeners.add(count => counts.push(count));
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    requests.push(url);
    if (init.method === "POST") return reply(0, "n1");
    return requests.length === 1 ? delayed.promise : reply(0);
  });
  const before = inbox.load(query);
  await inbox.mark("n1", true, true);
  delayed.release(reply(1));
  assert.equal((await before).unreadCount, 0);
  assert.deepEqual(counts, [0, 0]);
  assert.equal(requests.length, 3);
  assert.equal(requests[0], requests[2]);
});

test("failed, wrong-item and aborted responses do not publish a new state", async t => {
  const inbox = createInbox(query.locale), counts: number[] = [];
  inbox.listeners.add(count => counts.push(count));
  const replies = [new Response(null, { status: 500 }), reply(0, "other"), reply(99), reply(0, "n1")];
  t.mock.method(globalThis, "fetch", async () => replies.shift());
  await assert.rejects(inbox.mark("n1", true));
  await assert.rejects(inbox.mark("n1", true));
  await assert.rejects(inbox.load({ ...query, signal: AbortSignal.abort() }));
  assert.deepEqual(counts, []);
  await inbox.mark("n1", true);
  assert.deepEqual(counts, [0]);
});

test("late keepalive from a retired page never reaches a new user; duplicate intent sends once", async t => {
  const first = createInbox(query.locale), second = createInbox(query.locale);
  const counts: number[] = [];
  second.listeners.add(count => counts.push(count));
  const delayed = deferred();
  const stub = t.mock.method(globalThis, "fetch", async () => delayed.promise);
  const click = first.mark("n1", true, true);
  const duplicate = first.mark("n1", true);
  delayed.release(reply(0, "n1"));
  await Promise.all([click, duplicate]);
  assert.equal(stub.mock.callCount(), 1);
  assert.deepEqual(counts, []);
});

test("different rows finishing in reverse order reconcile count once without dropping either write", async t => {
  const inbox = createInbox(query.locale), ids: string[] = [], counts: number[] = [];
  const delayed = deferred();
  inbox.listeners.add((count, item) => { if (item) ids.push(item.id); counts.push(count); });
  const mock = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    if (init.method !== "POST") return reply(0);
    return String(init.body).includes("n1") ? delayed.promise : reply(0, "n2");
  });
  const first = inbox.mark("n1", true);
  await inbox.mark("n2", true);
  delayed.release(reply(1, "n1"));
  await first;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(ids.sort(), ["n1", "n2"]);
  assert.equal(counts.at(-1), 0);
  assert.equal(mock.mock.callCount(), 3);
});
