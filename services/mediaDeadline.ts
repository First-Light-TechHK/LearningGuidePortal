/** Bound the wait even when an SDK ignores abort. A late result never wins.
 * Cancellation belongs to the shared operation, not to any one subscriber. */
export async function mediaDeadline<T>(
  task: (signal: AbortSignal) => Promise<T>, milliseconds: number, parent?: AbortSignal,
): Promise<T> {
  parent?.throwIfAborted();
  const deadline = new AbortController();
  const signal = parent ? AbortSignal.any([parent, deadline.signal]) : deadline.signal;
  const timer = setTimeout(() => deadline.abort(new DOMException("Media deadline exceeded", "TimeoutError")), milliseconds);
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([task(signal), cancelled]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}

// A slot remains occupied until the underlying operation actually settles,
// even after its caller times out. Hung SDK calls cannot create new work.
const MAX_ACTIVE = 12;
const MAX_QUEUED = 128;
let active = 0;
let optionalActive = 0;
const queue: Array<() => void> = [];
export type MediaScope = { active: number; limit: number };
export const createMediaScope = (limit = 4): MediaScope => ({ active: 0, limit });
export const mediaWorkCounts = () => ({ active, queued: queue.length, optionalActive });
export function boundedMediaTask<T>(task: (signal: AbortSignal) => Promise<T>, milliseconds: number,
  parent?: AbortSignal, scope = createMediaScope(), optional = false): Promise<T> {
  return mediaDeadline(signal => new Promise<T>((resolve, reject) => {
    let started = false;
    const start = () => {
      if (signal.aborted || active >= MAX_ACTIVE || scope.active >= scope.limit || optional && optionalActive >= MAX_ACTIVE / 2) return;
      started = true;
      signal.removeEventListener("abort", remove);
      active++; scope.active++; if (optional) optionalActive++;
      Promise.resolve().then(() => task(signal)).then(resolve, reject).finally(() => {
        active--; scope.active--; if (optional) optionalActive--;
        for (const wake of [...queue]) wake();
      });
    };
    if (signal.aborted) return reject(signal.reason);
    if (queue.length >= MAX_QUEUED || optional && queue.length >= MAX_QUEUED - 16) return reject(new Error("Media queue full"));
    const wake = () => { start(); if (started) { const i = queue.indexOf(wake); if (i >= 0) queue.splice(i, 1); } };
    // Use the same callback for removal on cancellation.
    if (optional) queue.push(wake); else queue.unshift(wake);
    const remove = () => {
      const index = queue.indexOf(wake);
      if (index >= 0) queue.splice(index, 1);
      reject(signal.reason);
    };
    signal.addEventListener("abort", remove, { once: true });
    wake();
  }), milliseconds, parent);
}
