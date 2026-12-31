import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import test from "node:test";
import { PortalDispatch, readWorkerLimits } from "../../scripts/portal-dispatch";
import type { Job } from "../../scripts/portal-routes";

function response() {
  const res = Object.assign(new EventEmitter(), {
    destroyed: false, status: 0, headers: {} as Record<string, string>, body: "",
    writeHead(status: number, headers: Record<string, string>) { res.status = status; res.headers = headers; },
    end(body: string) { res.body = body; }
  });
  return res;
}

function fixture(count = 1) {
  const posted: [number, number][] = [];
  const lanes = Array.from({ length: count }, (_, index) => ({
    available: true, active: new Map<number, ServerResponse>(),
    worker: { postMessage: (job: Job) => { posted.push([index, job.id]); } }
  }));
  const dispatch = new PortalDispatch(lanes, { perWorker: 1, queueLimit: 2, queueMs: 250 });
  function submit(id: number) {
    const res = response();
    dispatch.submit({ id, route: "bookmarks", method: "POST", url: "/api/study/bookmarks", headers: {} },
      res as unknown as ServerResponse);
    return res;
  }
  return { lanes, dispatch, submit, posted };
}

test("a short burst waits in order and follows the next free worker", () => {
  const { lanes, dispatch, submit, posted } = fixture(2);
  const responses = [1, 2, 3, 4].map(submit);
  assert.deepEqual(posted, [[1, 1], [0, 2]]);
  dispatch.finish(lanes[0], 2);
  dispatch.finish(lanes[1], 1);
  assert.deepEqual(posted, [[1, 1], [0, 2], [0, 3], [1, 4]]);
  assert.ok(responses.every(r => !r.status && !r.listenerCount("close")));
});

test("the global queue rejects only excess or expired requests before dispatch", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { lanes, dispatch, submit, posted } = fixture();
  submit(1);
  const first = submit(2), second = submit(3), overflow = submit(4);
  assert.equal(overflow.status, 503);
  assert.equal(overflow.headers["retry-after"], "1");
  assert.equal(JSON.parse(overflow.body).retryable, true);
  t.mock.timers.tick(249);
  assert.equal(first.status, 0);
  dispatch.finish(lanes[0], 1);
  t.mock.timers.tick(1);
  assert.equal(first.status, 0);
  assert.equal(second.status, 503);
  assert.equal(JSON.parse(second.body).code, "portal_busy");
  dispatch.finish(lanes[0], 2);
  assert.deepEqual(posted, [[0, 1], [0, 2]]);
});

test("disconnect cancels queued writes, but never frees a slot for unfinished work", () => {
  const { lanes, dispatch, submit, posted } = fixture();
  const active = submit(1), cancelled = submit(2);
  submit(3);
  for (const res of [active, cancelled]) { res.destroyed = true; res.emit("close"); }
  assert.equal(submit(4).status, 0);
  assert.deepEqual(posted, [[0, 1]]);
  dispatch.finish(lanes[0], 1);
  dispatch.finish(lanes[0], 3);
  assert.deepEqual(posted, [[0, 1], [0, 3], [0, 4]]);
  assert.equal(cancelled.status, 0);
});

test("a failed worker never replays a possibly committed POST on recovery", () => {
  const { lanes, dispatch, submit, posted } = fixture();
  const active = submit(1);
  submit(2);
  dispatch.failed(lanes[0]);
  assert.equal(active.status, 503);
  assert.equal(active.headers["retry-after"], undefined);
  assert.equal(JSON.parse(active.body).retryable, false);
  assert.deepEqual(posted, [[0, 1]]);
  dispatch.ready(lanes[0]);
  assert.deepEqual(posted, [[0, 1], [0, 2]]);
});

test("shutdown releases waiters, refuses new work and drains outstanding jobs", async () => {
  const { lanes, dispatch, submit, posted } = fixture();
  submit(1);
  const queued = submit(2);
  let drained = false;
  const idle = dispatch.close().then(() => { drained = true; });
  assert.equal(queued.status, 503);
  assert.equal(queued.listenerCount("close"), 0);
  assert.equal(submit(3).status, 503);
  await Promise.resolve();
  assert.equal(drained, false);
  dispatch.finish(lanes[0], 1);
  await idle;
  assert.deepEqual(posted, [[0, 1]]);
});

test("limits are finite, and a zero-size queue retains immediate rejection", () => {
  assert.deepEqual(readWorkerLimits({}), { perWorker: 256, queueLimit: 256, queueMs: 250 });
  const limits = readWorkerLimits({ PORTAL_API_IN_FLIGHT_PER_WORKER: "1", PORTAL_API_QUEUE_LIMIT: "0", PORTAL_API_QUEUE_MS: "50" });
  assert.deepEqual(limits, { perWorker: 1, queueLimit: 0, queueMs: 50 });
  const { lanes, posted } = fixture();
  const dispatch = new PortalDispatch(lanes, limits);
  const res = response();
  const job = { id: 1, route: "learning", method: "GET", url: "/api/my-learning", headers: {} } as const;
  dispatch.submit(job, response() as unknown as ServerResponse);
  dispatch.submit({ ...job, id: 2 }, res as unknown as ServerResponse);
  assert.equal(res.status, 503);
  assert.equal(posted.length, 1);
  for (const bad of ["-1", "0.1", "Infinity", "65536"]) {
    assert.throws(() => readWorkerLimits({ PORTAL_API_QUEUE_LIMIT: bad }));
  }
});

test("body intake has an independent bound and respects closed admission", async () => {
  const { lanes, dispatch, submit } = fixture();
  assert.equal(dispatch.canReadBody(2), true);
  assert.equal(dispatch.canReadBody(3), false);
  submit(1);
  submit(2);
  assert.equal(dispatch.canReadBody(1), false);
  assert.equal(dispatch.canReadBody(0), true);
  const done = dispatch.close();
  assert.equal(dispatch.canReadBody(0), false);
  dispatch.finish(lanes[0], 1);
  await done;
});

test("an overdue write cannot start when a worker reply beats a delayed timer", t => {
  const { lanes, dispatch, submit, posted } = fixture();
  submit(1);
  const queued = submit(2);
  t.mock.method(performance, "now", () => Number.MAX_SAFE_INTEGER);
  dispatch.finish(lanes[0], 1);
  assert.equal(queued.status, 503);
  assert.deepEqual(posted, [[0, 1]]);
});
