// A short-lived hint only. The authenticated record is always authoritative.
export type PendingSubmission = { event: string; version: number; until: number; resume?: string };
const volatile = new Map<string, PendingSubmission>();
const confirmationMs = 30_000;

export function submissionTracker(endpoint: string, owner: string | undefined, locale: string, question?: string) {
  const key = JSON.stringify(["assessment-submit", owner, endpoint, locale, question]);
  const storage = () => owner ? window.localStorage : window.sessionStorage;
  function current(): PendingSubmission | undefined {
    let item = volatile.get(key);
    try {
      const value = storage().getItem(key);
      if (value) item = JSON.parse(value);
    } catch { /* Storage may be unavailable in private browsing. */ }
    if (!item || typeof item.event !== "string" || !Number.isSafeInteger(item.version) ||
        !Number.isFinite(item.until) || item.until <= Date.now() || item.until > Date.now() + confirmationMs) {
      if (item) clear(item.event);
      return;
    }
    return item;
  }
  function clear(event: string) {
    if (volatile.get(key)?.event === event) volatile.delete(key);
    try {
      const raw = storage().getItem(key);
      if (raw && JSON.parse(raw)?.event === event) storage().removeItem(key);
    } catch { /* The in-memory copy was cleared above. */ }
  }
  function remember(event: string, version: number, resume?: string) {
    const item = { event, version, resume, until: Date.now() + confirmationMs };
    try { storage().setItem(key, JSON.stringify(item)); }
    catch { volatile.set(key, item); }
  }
  return { current, remember, clear };
}
