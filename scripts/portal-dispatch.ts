import type { ServerResponse } from "node:http";
import type { Job } from "./portal-routes";

export type Lane = {
  available: boolean;
  active: Map<number, ServerResponse>;
  worker: { postMessage(job: Job): void };
};

export function readWorkerLimits(env: Record<string, string | undefined>) {
  function limit(key: string, fallback: number, min: number, max: number) {
    const value = Number(env[key] ?? fallback);
    if (!Number.isInteger(value) || value < min || value > max) throw new Error("Invalid " + key);
    return value;
  }
  return {
    perWorker: limit("PORTAL_API_IN_FLIGHT_PER_WORKER", 256, 1, 1024),
    queueLimit: limit("PORTAL_API_QUEUE_LIMIT", 256, 0, 4096),
    queueMs: limit("PORTAL_API_QUEUE_MS", 250, 1, 5000)
  };
}

// Once posted, a bookmark may already be committed. Never advertise a safe retry in that case.
export function unavailable(res: ServerResponse, beforeDispatch = false) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) return res.destroy();
  const code = beforeDispatch ? "portal_busy" : "portal_unavailable";
  res.writeHead(503, {
    "cache-control": "private, no-store", "content-type": "application/json",
    ...(beforeDispatch ? { "retry-after": "1" } : {})
  });
  res.end(JSON.stringify({ ok: false, code, error: code, retryable: beforeDispatch }));
}

type Waiter = { job: Job; res: ServerResponse; expires: number; remove(): void };

export class PortalDispatch {
  private readonly waiting = new Map<number, Waiter>();
  private onIdle?: () => void;

  constructor(private readonly lanes: Lane[], private readonly limits: ReturnType<typeof readWorkerLimits>) {}

  // Bound concurrent POST body reads as well as fully buffered requests.
  canReadBody(reading: number) {
    let free = this.limits.queueLimit - this.waiting.size;
    for (const lane of this.lanes) if (lane.available) free += this.limits.perWorker - lane.active.size;
    return !this.onIdle && reading < free;
  }

  submit(job: Job, res: ServerResponse) {
    if (res.destroyed) return;
    if (this.onIdle) return unavailable(res, true);
    if (!this.waiting.size && this.post(job, res)) return;
    if (this.waiting.size >= this.limits.queueLimit) return unavailable(res, true);

    const remove = () => {
      this.waiting.delete(job.id);
      clearTimeout(timer);
      res.off("close", remove);
    };
    const timer = setTimeout(() => { remove(); unavailable(res, true); }, this.limits.queueMs);
    res.once("close", remove);
    this.waiting.set(job.id, { job, res, expires: performance.now() + this.limits.queueMs, remove });
  }

  private post(job: Job, res: ServerResponse) {
    let lane: Lane | undefined;
    for (let i = 0; i < this.lanes.length; i++) {
      const next = this.lanes[(job.id + i) % this.lanes.length];
      if (next.available && (!lane || next.active.size < lane.active.size)) lane = next;
    }
    if (!lane || lane.active.size >= this.limits.perWorker) return false;
    lane.active.set(job.id, res);
    try { lane.worker.postMessage(job); }
    catch { lane.active.delete(job.id); unavailable(res); }
    return true;
  }

  private drain() {
    if (this.onIdle) {
      if (this.lanes.every(lane => !lane.active.size)) this.onIdle();
      return;
    }
    if (!this.waiting.size) return;
    for (const waiter of this.waiting.values()) {
      // A delayed timer may run after a worker reply. Check the deadline here too.
      if (performance.now() >= waiter.expires) unavailable(waiter.res, true);
      else if (!waiter.res.destroyed && !this.post(waiter.job, waiter.res)) break;
      waiter.remove();
    }
  }

  ready(lane: Lane) {
    lane.available = true;
    this.drain();
  }

  finish(lane: Lane, id: number) {
    // A disconnected client still occupies its slot until the worker actually completes.
    const res = lane.active.get(id);
    if (lane.active.delete(id)) this.drain();
    return res;
  }

  failed(lane: Lane) {
    lane.available = false;
    for (const res of lane.active.values()) unavailable(res);
    lane.active.clear();
    this.drain();
  }

  close() {
    for (const waiter of this.waiting.values()) {
      waiter.remove();
      unavailable(waiter.res, true);
    }
    return new Promise<void>(resolve => { this.onIdle = resolve; this.drain(); });
  }
}
