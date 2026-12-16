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
